// 好友模型分享（二期）：好友机 D 上给本机 model-router 用的两个窄接口，挂在本机 friends/model-share@1 记录（key `local`）上。
// 只做 D 本机出站：不列进 friendStreams、不进空间目录、不进出借发现；调用方只认本机的 model-router 插件（caller.plugin 是 model-router、
// caller.machine 是这条记录的 owner，不是好友、不是委托好友、不是客户端），同空间别的机器、页面、别的插件一律 forbidden（effects none）。
// 链路：D 的 model-router → `catalog` 操作 / `call` 流 → D 的 coda/accord@1 `friend` 流 → 网关 B 的 friends/model-share@1 桥记录（ID 是通知里的
// `bridge`）的 `use` 流 → 持有机 X 上目标记录的 friend-use。
// - 来源：本机收到的有效发现通知（lib/model-share.mjs 的 list().received，已规范化成 v2 字段）。按需对齐：`catalog` 每次全量重读型号，
//   `call` 遇到目录里没有的型号当场对齐一次。只有完整（没截断）的通知列表里缺席的才当撤回；截断的列表只增改、不删。持有机明确答 `revoked` 的当场移除。
// - 叶子 ID：（签发人根身份, target.kind, target.id, target.holder, api）的 SHA-256 前 16 位十六进制，不用会变的显示名。
//   型号 ID：一律是 `<叶子 ID>/<上游原 ID>`。一个 ID 永远只指那一个目标：撤回后答 404，不会落到别的目标（哪怕那边有同名型号）。
// - 目录：逐个来源经好友通道读它的 GET /models；Anthropic 按游标翻页（`limit` 1000、`after_id`，至多 10 页），OpenAI 两种读一页（`has_more` 为真算未读全）。
//   每个来源有截止时间并把取消传下去，挂住的来源不拖住别的来源。读失败（非 2xx、形状不对、超时、通道不通）保留这个来源上一次确认的快照，
//   没有快照就暂不可用（不列）；翻到页数上限或游标异常是「未读全」：读到的加上快照里没再读到的一起留着。型号集合变了 revision 跟着变。
// - 调用：按叶子 ID 与型号找到通知，按签发人根身份选本机连到签通知那台网关的通道（已互认、个人证书、新的在前），没打通（not_found、peer_offline、
//   service_unavailable）换下一条；只把请求体顶层 `model` 的值改回上游原 ID，其余原文逐字节照发。只转 content-type、accept、anthropic-version、
//   anthropic-beta。应答（含 SSE、Retry-After）原样流式带回。
// - 错误（目标协议形状，见 model-share.mjs 的 failure）：持有机拒绝（forbidden、revoked）403；网关都不通或持有机连不上 503；未知叶子、型号或路径 404；
//   请求体不对、路径与叶子的协议不配 400；方法不对 405；别的失败 502。
import { createHash } from 'node:crypto';
import { MODEL_SHARE, MODEL_SOURCE, PASS_HEADERS, failure } from './model-share.mjs';
import { rootChannels } from './session-read.mjs';

const ROUTER = 'model-router';
const ACCORD = { kind: 'coda/accord@1', id: 'local' };
const ANTHROPIC = 'anthropic-messages';
// 调用流放行的协议路径 → 它属于的接口。型号列表只经 `catalog` 给。
const CALL_PATHS = { '/chat/completions': 'openai-completions', '/responses': 'openai-responses', '/messages': ANTHROPIC, '/messages/count_tokens': ANTHROPIC };
const LOCATORS = ['leaf', 'holder', 'source', 'kind', 'id', 'stream'];
// 开流时抛出的这几种是这条通道没打通，换下一条。
const UNROUTED = new Set(['not_found', 'peer_offline', 'service_unavailable']);
const DENIED = new Set(['forbidden', 'revoked']);
const UNREACHABLE = new Set(['gateway_unreachable', 'holder_offline', ...UNROUTED]);
const LEAF = /^[0-9a-f]{16}$/;

const keyOf = notice => `${notice.from}\u0000${notice.grantId}`;
const MODEL_PAGES = 10, PAGE_LIMIT = 1000;
export const MODELS_TIMEOUT_MS = 10_000;
/** 叶子 ID：签发人根身份 + 完整 target + api 派生。 */
export const leafOf = ({ issuerRoot, target, api }) => createHash('sha256').update([issuerRoot, target.kind, target.id, target.holder, api].join('\u0000')).digest('hex').slice(0, 16);
// 截止时间一到就不再等（下面的流即使不理会取消也一样）。
const within = (work, signal) => new Promise((resolve, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  work.then(resolve, reject);
});

// 原文里顶层 `model` 值的起止（UTF-16 下标）。只用在 JSON.parse 已验过、顶层是对象的原文上；重复的键与 JSON.parse 一样认最后一个。
function topModelSpan(text) {
  const ws = i => { while (' \t\n\r'.includes(text[i])) i++; return i; };
  const string = i => { for (i++; text[i] !== '"'; i++) if (text[i] === '\\') i++; return i + 1; };
  const value = i => {
    if (text[i] === '"') return string(i);
    if (text[i] !== '{' && text[i] !== '[') { while (!',}] \t\n\r'.includes(text[i])) i++; return i; }
    for (let depth = 0; ; i++) {
      if (text[i] === '"') i = string(i) - 1;
      else if (text[i] === '{' || text[i] === '[') depth++;
      else if ((text[i] === '}' || text[i] === ']') && --depth === 0) return i + 1;
    }
  };
  let span = null;
  for (let i = ws(ws(0) + 1); text[i] !== '}'; i = ws(i)) {
    const end = string(i), start = ws(ws(end) + 1), stop = value(start);
    if (JSON.parse(text.slice(i, end)) === 'model') span = [start, stop];
    i = ws(stop);
    if (text[i] === ',') i++;
  }
  return span;
}

/**
 * `list`：lib/model-share.mjs 的 list（用它的 received 与 truncated）。`owner`：本机 friends/model-share@1 记录的 owner（本机机器 ID）。
 * `modelsTimeoutMs`：每个来源一轮目录读取的截止时间。
 */
export function createModelProxy(coda, { list, owner, modelsTimeoutMs = MODELS_TIMEOUT_MS, log = text => console.error(text) }) {
  // 键（签发人根身份, 授权号）→ { notice, models }；models 是上一次确认的上游型号快照，从没读成是 null（暂不可用）。
  const sources = new Map(), revoked = new Set();
  // shelves：叶子 ID → 给出它的那条通知（只收已确认型号快照的，空快照也算）；catalog：型号 ID → 型号，只用来填叶子。
  let shelves = new Map(), catalog = new Map(), revision = null, truncated = false, queue = Promise.resolve();

  function admit(ctx) {
    const caller = ctx?.caller;
    if (caller?.plugin !== ROUTER || typeof owner !== 'string' || caller.machine !== owner || caller.friend || caller.delegatedFriend || caller.role === 'client')
      throw coda.error('forbidden', '收到的好友模型分享只给本机的模型管理与路由插件（model-router）用', { effects: 'none' });
  }

  // 经好友通道开 B 的桥：只试本机连到签发人、且正是签通知那台网关的个人证书通道。
  async function forward(notice, { method, path, search = new URLSearchParams(), headers, body, signal }) {
    const accord = await coda.get(ACCORD);
    const channels = rootChannels(Array.isArray(accord?.status?.friends) ? accord.status.friends : [], notice.from).filter(friend => friend.machine === notice.gateway);
    for (const name of LOCATORS) search.delete(name);
    const { kind, id, holder } = notice.target;
    // 来源记录目标沿用旧的 holder + source（签它的可能是还只认旧参数的网关）；原生目标用 holder + kind + id。
    const locate = kind === MODEL_SOURCE ? [['holder', holder], ['source', id]] : [['holder', holder], ['kind', kind], ['id', id]];
    const query = `?${new URLSearchParams([...locate, ...search])}`;
    for (const friend of channels) {
      const suffix = `/${[friend.node, friend.scope, MODEL_SHARE, notice.bridge].map(encodeURIComponent).join('/')}/streams/use${path}`;
      try { return await coda.openStream(ACCORD, 'friend', { method, suffix, search: query, headers, signal, ...(body === undefined ? {} : { body }) }); }
      catch (error) { if (!UNROUTED.has(error?.code)) throw error; }
    }
    throw coda.error('gateway_unreachable', '分享这个模型的好友网关此刻都连不上', { effects: 'none' });
  }

  function forget(key) {
    revoked.add(key);
    sources.delete(key);
  }

  // 读一个来源的型号：{ models, complete }；非 2xx、形状不对抛错（整轮算读失败）。Anthropic 按游标翻页，OpenAI 读一页。
  // 可选的显示名在这里规整：不是字符串就用型号 ID。
  async function readPages(notice, signal) {
    const paged = notice.api === ANTHROPIC, models = [];
    let after = null;
    for (let page = 0; page < MODEL_PAGES; page++) {
      const search = new URLSearchParams(paged ? { limit: String(PAGE_LIMIT), ...(after ? { after_id: after } : {}) } : {});
      const response = await forward(notice, { method: 'GET', path: '/models', search, headers: { accept: 'application/json' }, signal });
      if (!response.ok) throw new Error(`GET /models 答 ${response.status}`);
      const body = await response.json();
      if (!Array.isArray(body?.data) || !body.data.every(model => typeof model?.id === 'string' && model.id)) throw new Error('GET /models 的应答形状不对');
      models.push(...body.data.map(({ id, display_name }) => ({ id, display_name: typeof display_name === 'string' ? display_name : id })));
      if (body.has_more !== true) return { models, complete: true };
      if (!paged || typeof body.last_id !== 'string' || body.last_id === after) return { models, complete: false };
      after = body.last_id;
    }
    return { models, complete: false };
  }

  // 一个来源这一轮的目录：读成给新快照（未读全的并上旧快照里没再读到的），读失败给回旧快照（没有就 null）。
  async function readModels(key, notice, known) {
    try {
      const signal = AbortSignal.timeout(modelsTimeoutMs);
      const { models, complete } = await within(readPages(notice, signal), signal);
      if (complete) return models;
      log(`好友分享的模型没读全（${notice.displayName}）：保留读到的与上次的`);
      const seen = new Set(models.map(model => model.id));
      return [...models, ...(known ?? []).filter(model => !seen.has(model.id))];
    } catch (error) {
      if (error?.code === 'revoked') forget(key);
      else log(`读不出好友分享的模型（${notice.displayName}），${known ? '沿用上次的' : '暂不可用'}：${error?.message ?? error}`);
      return known;
    }
  }

  // 按叶子与型号 ID（见文件头）排型号；同一叶子有几条通知（不同授权号）时按键序只认第一条（叶子的显示名也取它）给出的同名型号。
  // 叶子按已确认的快照建（空列表也成叶子），从没读成的不建。叶子或型号集合变了才换 revision。
  function rebuild() {
    const next = new Map(), leaves = new Map();
    for (const [key, { notice, models }] of [...sources].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      if (revoked.has(key) || !models) continue;
      const leaf = leafOf(notice);
      if (!leaves.has(leaf)) leaves.set(leaf, notice);
      for (const model of models) {
        const id = `${leaf}/${model.id}`;
        if (!next.has(id)) next.set(id, { key, leaf, notice, upstream: model.id, model });
      }
    }
    shelves = leaves;
    catalog = next;
    revision = createHash('sha256').update([...leaves.keys(), ...[...next].map(([id, { key }]) => `${id}\u0000${key}`)].sort().join('\n')).digest('hex').slice(0, 16);
  }

  // 对齐收到的通知：完整列表里缺席的移除（截断的不删）；新来的（或 refetch 时全部）读一次型号。排成一条队。
  function sync({ refetch = false } = {}) {
    const run = queue.then(async () => {
      const read = await list();
      truncated = read.truncated;
      const live = new Map(read.received.map(notice => [keyOf(notice), notice]));
      if (!truncated) for (const key of [...sources.keys(), ...revoked]) if (!live.has(key)) { sources.delete(key); revoked.delete(key); }
      await Promise.all([...live].filter(([key]) => !revoked.has(key)).map(async ([key, notice]) => {
        const known = sources.get(key);
        if (known?.models && !refetch) { known.notice = notice; return; }
        const models = await readModels(key, notice, known?.models ?? null);
        if (!revoked.has(key)) sources.set(key, { notice, models });
      }));
      rebuild();
    });
    queue = run.catch(() => {});
    return run;
  }

  // `catalog` 操作（safe）：收到的分享，每项一个叶子。
  async function listLeaves(_input, ctx) {
    admit(ctx);
    await sync({ refetch: true });
    const leaves = new Map([...shelves].map(([leaf, notice]) => [leaf, { id: leaf, api: notice.api, displayName: notice.displayName, issuerRoot: notice.issuerRoot, models: [] }]));
    for (const [id, { leaf, upstream, model }] of catalog) leaves.get(leaf).models.push({ id, upstream, displayName: model.display_name });
    return { revision, truncated, leaves: [...leaves.values()] };
  }

  // `call` 流：`?leaf=<叶子 ID>`，后缀是协议路径（只 POST），请求体顶层 `model` 是目录里这片叶子的型号 ID。
  async function call(request, ctx) {
    admit(ctx);
    const url = new URL(request.url), api = Object.hasOwn(CALL_PATHS, url.pathname) ? CALL_PATHS[url.pathname] : null;
    if (!api) return failure(null, 404, `不支持的路径：${url.pathname}`);
    if (request.method !== 'POST') return failure(api, 405, `${url.pathname} 只接受 POST`);
    const leaf = url.searchParams.get('leaf');
    if (!LEAF.test(leaf ?? '')) return failure(api, 400, '需要有效的叶子 ID（leaf）', 'invalid_leaf');
    const raw = Buffer.from(await request.arrayBuffer());
    const text = raw.toString('utf8');
    let body;
    try { body = JSON.parse(text); } catch { return failure(api, 400, '请求体不是 JSON', 'invalid_body'); }
    if (typeof body?.model !== 'string') return failure(api, 400, '请求体缺 model', 'invalid_body');
    // 按需刷新失败也按协议答错误体（准入拒绝在上面 admit，仍是开流前抛出）。
    if (catalog.get(body.model)?.leaf !== leaf) {
      try { await sync(); }
      catch (error) { return failure(api, UNREACHABLE.has(error?.code) ? 503 : 502, `好友分享的模型目录没能刷新：${error?.message ?? error}`, error?.code ?? null); }
    }
    const entry = catalog.get(body.model);
    if (entry?.leaf !== leaf) return failure(api, 404, `没有好友分享的这个模型：${body.model}`, 'model_not_found');
    if (entry.notice.api !== api) return failure(api, 400, `这个模型走 ${entry.notice.api}，不接 ${url.pathname}`, 'wrong_api');
    const headers = Object.fromEntries(PASS_HEADERS.flatMap(name => { const value = request.headers.get(name); return value === null ? [] : [[name, value]]; }));
    const [start, stop] = topModelSpan(text);
    const sent = Buffer.concat([raw.subarray(0, Buffer.byteLength(text.slice(0, start))), Buffer.from(JSON.stringify(entry.upstream)), raw.subarray(Buffer.byteLength(text.slice(0, stop)))]);
    try {
      return await forward(entry.notice, { method: 'POST', path: url.pathname, search: url.searchParams, headers, body: sent, signal: ctx?.signal });
    } catch (error) {
      if (DENIED.has(error?.code)) {
        if (error.code === 'revoked') { forget(entry.key); rebuild(); }
        return failure(api, 403, '这个模型的分享已撤销或你无权使用', error.code);
      }
      if (UNREACHABLE.has(error?.code)) return failure(api, 503, `好友的网关或持有这个模型的电脑现在连不上：${error.message}`, error.code);
      return failure(api, 502, `好友分享的模型调用失败：${error?.message ?? error}`, error?.code ?? null);
    }
  }

  return { catalog: listLeaves, call, sync };
}

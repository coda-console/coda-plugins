// 好友模型分享（先导）：好友机 D 上的本机代理。只做 D 本机出站：不声明好友入站、不进空间目录、不进出借发现。
// 链路：D 的 Claude → 本机 127.0.0.1 随机端口（清单 contributes.modelProviders 的 `friend`，scope local、ownerOnly，经 coda.modelServices.registerLocal 登记）
// → D 的 coda/accord@1 `friend` 流 → 网关 B 的 friends/model-share@1 桥记录（ID 是通知里的 `bridge`）的 `use` 流 → 持有机 A 的 model-router/source@1 friend-use。
// - 来源：本机收到的有效发现通知（lib/model-share.mjs 的 list().received：签它的机器钥匙正是本机连到签发人的个人证书通道那一头）。
//   每 15 秒对齐一次（启动时不读，先按空集合登记），Claude 调 /models、或请求了列表里没有的型号时当场对齐。
//   只有完整（没截断）的通知列表里缺席的才当撤回；截断的列表只增改、不删。持有机明确答 `revoked` 的当场移除。不做额度与结算，准入全在持有机。
// - 路径（基址不含 /v1，与 model-router 的 Anthropic 服务一致）：`GET /v1/models`（也认 `/models`）、`POST /v1/messages`、`POST /v1/messages/count_tokens`。
// - 型号 ID：一律是 `<来源标识>/<上游原 ID>`，来源标识是（签发人根身份, 来源记录 ID）的 SHA-256 前 12 位十六进制，不用会变的显示名。
//   一个 ID 永远只指那一个来源：来源撤回后它的 ID 答 404，不会落到别的来源（哪怕那边有同名型号）。
// - GET /models：逐个来源经好友通道按 Anthropic 游标翻页读它的 GET /models（`limit` 1000、`after_id`，至多 10 页），每个来源有截止时间并把取消传下去，
//   挂住的来源不拖住别的来源与后续轮次。读失败（非 2xx、形状不对、超时、通道不通）保留这个来源上一次确认的快照，没有快照就暂不可用（不列）；
//   翻到页数上限或游标异常是「未读全」：读到的加上快照里没再读到的一起留着。型号集合变了 revision 跟着变（宿主据此让 Claude 刷新）。
// - POST：按请求体的 `model` 找到通知（签发人、B 桥记录、A 机器、来源记录），按签发人根身份选本机连到签通知那台网关的通道（已互认、个人证书、新的在前），
//   没打通（not_found、peer_offline、service_unavailable）换下一条；只把请求体顶层 `model` 的值改回上游原 ID，其余原文逐字节照发。只转 content-type、accept、anthropic-version、anthropic-beta：
//   本地鉴权头（Authorization、x-api-key 等）不出机。应答（含 SSE、Retry-After）原样流式带回。
// - 错误（Anthropic 形状）：持有机拒绝（forbidden、revoked）403；网关都不通或持有机连不上 503；未知型号 404。
// 边界：回环端口不设鉴权（与别的本机模型服务同一边界），本机任何能连到 127.0.0.1 的进程都能直连它，以 D 机主的好友身份调用。
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { POLL_MS } from './rpc-holder.mjs';
import { MODEL_SHARE } from './model-share.mjs';
import { rootChannels } from './session-read.mjs';

export const MODEL_PROVIDER = 'friend';
const ACCORD = { kind: 'coda/accord@1', id: 'local' };
const ROUTES = { '/v1/messages': ['POST', '/messages'], '/v1/messages/count_tokens': ['POST', '/messages/count_tokens'], '/v1/models': ['GET', '/models'], '/models': ['GET', '/models'] };
const PASS_HEADERS = ['content-type', 'accept', 'anthropic-version', 'anthropic-beta'];
const DROP_HEADERS = new Set(['connection', 'content-length', 'content-encoding', 'transfer-encoding', 'keep-alive']);
const LOCATORS = ['holder', 'source', 'kind', 'stream'];
// 开流时抛出的这几种是这条通道没打通，换下一条。
const UNROUTED = new Set(['not_found', 'peer_offline', 'service_unavailable']);
const DENIED = new Set(['forbidden', 'revoked']);
const UNREACHABLE = new Set(['gateway_unreachable', 'holder_offline', ...UNROUTED]);
const ERROR_TYPES = { 400: 'invalid_request_error', 403: 'permission_error', 404: 'not_found_error', 405: 'invalid_request_error' };

const failure = (status, message) => Response.json({ type: 'error', error: { type: ERROR_TYPES[status] ?? 'api_error', message } }, { status, headers: { 'cache-control': 'no-store' } });
const keyOf = notice => `${notice.from}\u0000${notice.grantId}`;
const MODEL_PAGES = 10, PAGE_LIMIT = 1000;
export const MODELS_TIMEOUT_MS = 10_000;
/** 来源标识：（签发人根身份, 来源记录 ID）派生，型号 ID 的前缀。 */
export const sourceTag = notice => createHash('sha256').update(`${notice.from}\u0000${notice.source}`).digest('hex').slice(0, 12);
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

/** `list`：lib/model-share.mjs 的 list（用它的 received 与 truncated）。`modelsTimeoutMs`：每个来源一轮目录读取的截止时间。 */
export function createModelProxy(coda, { list, timers = globalThis, pollMs = POLL_MS, modelsTimeoutMs = MODELS_TIMEOUT_MS, log = text => console.error(text) }) {
  // 键（签发人根身份, 授权号）→ { notice, models }；models 是上一次确认的上游型号快照，从没读成是 null（暂不可用）。
  const sources = new Map(), revoked = new Set();
  let catalog = new Map(), revision = null, service = null, server = null, timer = null, stopped = false, queue = Promise.resolve();

  // 经好友通道开 B 的桥：只试本机连到签发人、且正是签通知那台网关的个人证书通道。
  async function forward(notice, { method, path, search = new URLSearchParams(), headers, body, signal }) {
    const accord = await coda.get(ACCORD);
    const channels = rootChannels(Array.isArray(accord?.status?.friends) ? accord.status.friends : [], notice.from).filter(friend => friend.machine === notice.gateway);
    for (const name of LOCATORS) search.delete(name);
    const query = `?${new URLSearchParams([['holder', notice.holder], ['source', notice.source], ...search])}`;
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

  // 按游标翻页读一个来源的型号：{ models, complete }；非 2xx、形状不对抛错（整轮算读失败）。
  async function readPages(notice, signal) {
    const models = [];
    let after = null;
    for (let page = 0; page < MODEL_PAGES; page++) {
      const search = new URLSearchParams({ limit: String(PAGE_LIMIT), ...(after ? { after_id: after } : {}) });
      const response = await forward(notice, { method: 'GET', path: '/models', search, headers: { accept: 'application/json' }, signal });
      if (!response.ok) throw new Error(`GET /models 答 ${response.status}`);
      const body = await response.json();
      if (!Array.isArray(body?.data) || !body.data.every(model => typeof model?.id === 'string' && model.id)) throw new Error('GET /models 的应答形状不对');
      models.push(...body.data);
      if (body.has_more !== true) return { models, complete: true };
      if (typeof body.last_id !== 'string' || body.last_id === after) return { models, complete: false };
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
      log(`好友分享的模型没读全（${notice.sourceName}）：保留读到的与上次的`);
      const seen = new Set(models.map(model => model.id));
      return [...models, ...(known ?? []).filter(model => !seen.has(model.id))];
    } catch (error) {
      if (error?.code === 'revoked') forget(key);
      else log(`读不出好友分享的模型（${notice.sourceName}），${known ? '沿用上次的' : '暂不可用'}：${error?.message ?? error}`);
      return known;
    }
  }

  // 按来源标识（见文件头）排型号；集合变了才换 revision。同一来源有几条通知（不同授权号）时按键序只认第一条。
  function rebuild() {
    const next = new Map();
    for (const [key, { notice, models }] of [...sources].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      if (revoked.has(key) || !models) continue;
      const tag = sourceTag(notice);
      for (const model of models) {
        const id = `${tag}/${model.id}`;
        if (!next.has(id)) next.set(id, { key, notice, upstream: model.id, model });
      }
    }
    catalog = next;
    const digest = createHash('sha256').update([...next].map(([id, { key }]) => `${id}\u0000${key}`).sort().join('\n')).digest('hex').slice(0, 16);
    if (digest === revision) return;
    revision = digest;
    service?.update({ revision });
  }

  // 对齐收到的通知：完整列表里缺席的移除（截断的不删）；新来的（或 refetch 时全部）读一次型号。排成一条队。
  function sync({ refetch = false } = {}) {
    const run = queue.then(async () => {
      const { received, truncated } = await list();
      const live = new Map(received.map(notice => [keyOf(notice), notice]));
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
  const kick = () => { sync().catch(error => log(`好友分享的模型没能刷新：${error?.message ?? error}`)); };

  async function models() {
    await sync({ refetch: true });
    const data = [...catalog].map(([id, { notice, model }]) => ({
      type: 'model', id, display_name: `${model.display_name ?? model.id}（${notice.sourceName}）`, ...(model.created_at ? { created_at: model.created_at } : {}),
    }));
    return Response.json({ data, has_more: false, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null });
  }

  async function call(method, path, request, url, signal) {
    const raw = Buffer.concat(await Array.fromAsync(request));
    const text = raw.toString('utf8');
    let body;
    try { body = JSON.parse(text); } catch { return failure(400, '请求体不是 JSON'); }
    if (typeof body?.model !== 'string') return failure(400, '请求体缺 model');
    if (!catalog.has(body.model)) await sync();
    const entry = catalog.get(body.model);
    if (!entry) return failure(404, `没有好友分享的这个模型：${body.model}`);
    const headers = Object.fromEntries(PASS_HEADERS.flatMap(name => typeof request.headers[name] === 'string' ? [[name, request.headers[name]]] : []));
    const [start, stop] = topModelSpan(text);
    const sent = Buffer.concat([raw.subarray(0, Buffer.byteLength(text.slice(0, start))), Buffer.from(JSON.stringify(entry.upstream)), raw.subarray(Buffer.byteLength(text.slice(0, stop)))]);
    try {
      return await forward(entry.notice, { method, path, search: url.searchParams, headers, body: sent, signal });
    } catch (error) {
      if (DENIED.has(error?.code)) {
        if (error.code === 'revoked') { forget(entry.key); rebuild(); }
        return failure(403, '这个模型的分享已撤销或你无权使用');
      }
      if (UNREACHABLE.has(error?.code)) return failure(503, `好友的网关或持有这个模型的电脑现在连不上：${error.message}`);
      return failure(502, `好友分享的模型调用失败：${error?.message ?? error}`);
    }
  }

  async function respond(request, signal) {
    const url = new URL(request.url, 'http://127.0.0.1');
    const route = ROUTES[url.pathname];
    if (!route) return failure(404, `不支持的路径：${url.pathname}`);
    const [method, path] = route;
    if (request.method !== method) return failure(405, `${url.pathname} 只接受 ${method}`);
    return method === 'GET' ? models() : call(method, path, request, url, signal);
  }

  async function serve(request, reply) {
    const aborted = new AbortController();
    reply.on('close', () => { if (!reply.writableFinished) aborted.abort(); });
    const response = await respond(request, aborted.signal).catch(error => failure(502, String(error?.message ?? error)));
    reply.writeHead(response.status, [...response.headers].filter(([name]) => !DROP_HEADERS.has(name)).flat());
    if (!response.body) return reply.end();
    await pipeline(Readable.fromWeb(response.body), reply).catch(() => {});
  }

  return {
    sync,
    async start() {
      const http = createServer(serve);
      http.listen(0, '127.0.0.1');
      await once(http, 'listening');
      // 空闲的回环端口不拖住进程（与定时器同样 unref）；在途的连接照常保持。
      http.unref();
      // 端口还没开好就停了：close 在开好之前不生效，这里补关。
      if (stopped) return void http.close();
      server = http;
      rebuild();
      service = coda.modelServices.registerLocal(MODEL_PROVIDER, { url: `http://127.0.0.1:${server.address().port}`, revision });
      timer = timers.setInterval(kick, pollMs);
      timer?.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) timers.clearInterval(timer);
      timer = null;
      service?.dispose();
      service = null;
      server?.closeAllConnections();
      server?.close();
      server = null;
    },
  };
}

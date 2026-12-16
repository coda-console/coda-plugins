// 好友模型分享（二期，宿主原生）：网关 B 上的模型桥与定向发现通知。
// 下一版退役的只有二期原生接口的兼容路径：持有机支持按型号授权（Level 80）后，原生接口的发现与调用都由宿主原生处理（宿主自动发 coda/model-use-notice v3，好友机直接挂出模型服务），
// 桥（`use`）里原生接口的部分与原生接口的 v2 通知只保留给二期已发出的旧通知（旧版好友）；来源记录（model-router/source@1）的一期分享、桥与通知照旧。不做额度、结算，也不记账；准入全在持有机 X。
// 链路：好友机 D 的本机 model-router → D 上本插件 friends/model-share@1 的 `call` 流（lib/model-proxy.mjs）→ D 的 coda/accord@1 `friend` 流
// → B 的 friends/model-share@1 记录（key `local`）的 `use` 流 → 单跳委托（`delegateFriend: <X 的机器 ID>`）打开 X 上目标记录的 `friend-use` 流
// → X 的宿主按 coda/resource-grant@1（`{ kind, id, holder }`，能力 model-use）核好友的 rootAuthor → X 注入 Key 发上游。Key 不出 X。
// - 桥（`use`）：只收好友（caller.friend）的请求。目标只认两类：三种原生接口名（openai-completions、openai-responses、anthropic-messages，记录 ID 是 UUID）
//   与旧的 model-router/source@1。定位参数（查询串）`holder`（X 的机器 ID）、`kind`、`id`；旧请求的 `holder` + `source`（来源记录 ID，kind 只许缺省或
//   model-router/source@1）照认；`stream` 是保留的定位名，给了只许是 friend-use。都校验形状后剥离，其余查询参数照转。按目标协议预检路径（见 ROUTES），
//   最终白名单在 X 的宿主。不看 caller.friend.rootAuthor（普通好友入站不带它）：身份由宿主从已验证的入站上下文放进委托，X 侧硬性核验。只转内容与协商头
//   （content-type、accept、anthropic-version、anthropic-beta），调用方的鉴权头不转；请求体与应答（含 SSE）原样流式透传，应答头由宿主按白名单带回
//   （含 Retry-After）。桥不存授权、不记用量、不缓存任何正本。
// - 发现通知（保留种类 friends/model-use-notice）：本机机器钥匙直签，ID 是 X 上的授权号，受众恰是好友的根身份，
//   body `{ v: 2, issuerRoot, grantId, api, target: { kind, id, holder }, capability: "model-use", displayName, bridge }`。目标是 model-router/source@1 时
//   本机须装着带 friend-use 流的 model-router（0.6.0 及以上，宿主委托定位要认识它的协议定义；不够就报 model_router_missing）；原生接口宿主自己认识。
//   都要绑着个人证书、且和这位好友有带个人证书的已互认通道才发。撤回是同一 ID、保留原内容、受众为空的发布。它只是发现投影，任何准入都不读它。
//   旧版 v1 `{ v: 1, issuerRoot, grantId, holder, source, capability, sourceName, bridge }` 照认，列出时规范化成
//   `api: "anthropic-messages"`、`target: { kind: "model-router/source@1", id: source, holder }`、`displayName: sourceName`。只认 v1 的旧接收端见到 v2 就忽略。
// - 可分享的原生模型服务（targets）：coda.modelServices.listPhysical() 里三种接口的服务，只给好友页显示与定位的字段，不给地址与 Key。
// - 收到的通知（list 的 received）：签它的机器钥匙须正是本机连到 issuerRoot 的个人证书通道那一头，按（签发人根身份, 授权号）只列一次。
import { isAuthor, machineOf } from './rpc-format.mjs';
import { rootChannels } from './session-read.mjs';

export const MODEL_SHARE = 'friends/model-share@1';
export const MODEL_SOURCE = 'model-router/source@1';
export const KIND_MODEL_USE_NOTICE = 'friends/model-use-notice';
export const MODEL_CAPABILITY = 'model-use';
export const ROUTER_MISSING = 'model_router_missing';
const PLUGIN = 'coda/plugin@1';
// model-router 从 0.6.0 起在 model-router/source@1 里声明 friend-use 流。
const ROUTER_FRIEND_USE = [0, 6, 0];
const atLeast = (version, min) => {
  const parts = String(version).split(/[.+-]/).slice(0, 3).map(Number);
  const at = min.findIndex((one, i) => parts[i] !== one);
  return at < 0 || parts[at] > min[at];
};
const FRIEND_USE = 'friend-use';
const ACCORD = { kind: 'coda/accord@1', id: 'local' };
const ANTHROPIC = 'anthropic-messages';
export const MODEL_APIS = ['openai-completions', 'openai-responses', ANTHROPIC];
// 按目标协议放行的路径（基址不含 /v1）。model-router/source@1 只有 Anthropic 那三条。
const ANTHROPIC_ROUTES = { '/messages': 'POST', '/messages/count_tokens': 'POST', '/models': 'GET' };
export const ROUTES = {
  'openai-completions': { '/models': 'GET', '/chat/completions': 'POST' },
  'openai-responses': { '/models': 'GET', '/responses': 'POST' },
  [ANTHROPIC]: ANTHROPIC_ROUTES,
  [MODEL_SOURCE]: ANTHROPIC_ROUTES,
};
export const PASS_HEADERS = ['content-type', 'accept', 'anthropic-version', 'anthropic-beta'];
const UNREACHABLE = new Set(['peer_offline', 'service_unavailable']);
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const uuidOk = value => typeof value === 'string' && UUID.test(value);
const textOk = (value, max = 2048) => typeof value === 'string' && value.length > 0 && value.length <= max;

const invalid = message => Object.assign(new Error(message), { code: 'invalid_input', effects: 'none' });
const ERROR_TYPES = { 400: 'invalid_request_error', 403: 'permission_error', 404: 'not_found_error', 405: 'invalid_request_error' };
/** 目标协议形状的错误应答：OpenAI 两种 `{ error: { type, code, message } }`，其余（Anthropic、来源记录、认不出的）`{ type: "error", error: { type, message } }`。 */
export const failure = (api, status, message, code = null) => {
  const type = ERROR_TYPES[status] ?? 'api_error';
  const body = String(api).startsWith('openai-') ? { error: { type, code, message } } : { type: 'error', error: { type, message } };
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
};

/** 接口名与目标是否配得上：原生目标的 kind 就是接口名；model-router/source@1 只有 Anthropic。ID 与持有机都是 UUID。 */
export const targetOk = (api, target) => (target?.kind === api && MODEL_APIS.includes(api) || target?.kind === MODEL_SOURCE && api === ANTHROPIC)
  && uuidOk(target.id) && uuidOk(target.holder);

/** 一条发现通知的内容是否合规（v1 或 v2，ID 即授权号）。接收侧与本机列表共用。 */
export const noticeOk = record => {
  const body = record?.body;
  const shaped = body?.v === 2 ? textOk(body.displayName, 200) && targetOk(body.api, body.target)
    : body?.v === 1 && uuidOk(body.holder) && uuidOk(body.source) && textOk(body.sourceName, 200);
  return shaped && textOk(body.grantId) && body.grantId === record.id && body.capability === MODEL_CAPABILITY && isAuthor(body.issuerRoot) && uuidOk(body.bridge);
};

/** 把合规通知的内容规范化成 v2 的字段（v1 的来源记录当 model-router/source@1 目标）。 */
export const normalizeNotice = ({ v, issuerRoot, grantId, capability, bridge, ...body }) => v === 2
  ? { v, issuerRoot, grantId, api: body.api, target: { kind: body.target.kind, id: body.target.id, holder: body.target.holder }, capability, displayName: body.displayName, bridge }
  : { v, issuerRoot, grantId, api: ANTHROPIC, target: { kind: MODEL_SOURCE, id: body.source, holder: body.holder }, capability, displayName: body.sourceName, bridge };

/**
 * `signNotice`、`retractNotice`、`pages`：网关的机器钥匙直签、撤回入口与翻页读取（gateway.mjs 的 signSessionRead、retractSessionRead、pages）。
 */
export function createModelShare(coda, { signNotice, retractNotice, pages }) {
  let bridge = null;

  async function start() {
    bridge = await coda.put({ kind: MODEL_SHARE, key: 'local' }, { spec: {} });
    return bridge;
  }

  // ---- 桥 ----
  async function use(request, { caller, signal }) {
    if (!caller?.friend) throw coda.error('forbidden', '模型桥只收好友的请求', { effects: 'none' });
    const url = new URL(request.url), params = url.searchParams;
    const legacy = params.has('source'), holder = params.get('holder');
    const kind = params.get('kind') ?? (legacy ? MODEL_SOURCE : null), id = legacy ? params.get('source') : params.get('id');
    const routes = Object.hasOwn(ROUTES, kind) ? ROUTES[kind] : null;
    if (!routes || legacy && (kind !== MODEL_SOURCE || params.has('id')) || params.has('stream') && params.get('stream') !== FRIEND_USE)
      return failure(kind, 400, `模型桥只转发到 ${[...MODEL_APIS, MODEL_SOURCE].join('、')} 的 ${FRIEND_USE}`);
    if (!uuidOk(holder) || !uuidOk(id)) return failure(kind, 400, '需要有效的持有机（holder）与目标记录（id）');
    const method = Object.hasOwn(routes, url.pathname) ? routes[url.pathname] : null;
    if (!method) return failure(kind, 400, `不支持的路径：${url.pathname}`);
    if (request.method !== method) return failure(kind, 405, `${url.pathname} 只接受 ${method}`);
    for (const name of ['holder', 'source', 'kind', 'id', 'stream']) params.delete(name);
    const headers = Object.fromEntries(PASS_HEADERS.flatMap(name => { const value = request.headers.get(name); return value === null ? [] : [[name, value]]; }));
    const search = params.size ? `?${params}` : '';
    try {
      return await coda.openStream({ kind, id }, FRIEND_USE, {
        method, suffix: url.pathname, search, headers, signal, delegateFriend: holder, ...(method === 'POST' ? { body: request.body } : {}),
      });
    } catch (error) {
      if (UNREACHABLE.has(error?.code)) throw coda.error('holder_offline', `持有这个模型的电脑现在连不上：${error.message}`, { effects: 'none' });
      throw error;
    }
  }

  // ---- 发现通知 ----
  async function me() {
    const accord = await coda.get(ACCORD);
    return { accord, author: accord?.spec?.author ?? null, machine: machineOf(accord), friends: Array.isArray(accord?.status?.friends) ? accord.status.friends : [] };
  }

  // 把持有机 X 上已生效的授权 `grantId`（目标 `target`，接口 `api`）告诉好友 `friend`（根身份）。同一授权号再发是同一条（补发）。
  async function announce({ grantId, api, target, displayName, friend } = {}) {
    if (!textOk(grantId) || !targetOk(api, target) || !textOk(displayName, 200) || !isAuthor(friend))
      throw invalid('需要授权号、配得上的接口与目标（kind、id、holder）、显示名与好友的根身份');
    if (target.kind === MODEL_SOURCE) {
      const router = (await coda.list(PLUGIN, { scope: 'local' })).find(entry => entry.id === 'model-router');
      if (!router || !atLeast(router.spec?.version, ROUTER_FRIEND_USE))
        throw coda.error(ROUTER_MISSING, '这台电脑没装 0.6.0 及以上的模型管理与路由插件（model-router），认不出 friend-use 流，好友经它调用不了模型，没有发通知', { effects: 'none' });
    }
    const { accord, author, machine, friends } = await me();
    if (!accord?.status?.certificate || !isAuthor(author))
      throw coda.error('invalid_state', '这台电脑没有个人证书，发不了模型分享的发现通知', { effects: 'none' });
    if (!rootChannels(friends, friend).length) throw invalid('这台电脑和 TA 没有带个人证书的已互认通道');
    if (!bridge) throw coda.error('service_unavailable', '模型桥还没就绪', { effects: 'none' });
    const body = { v: 2, issuerRoot: author, grantId, api, target: { kind: target.kind, id: target.id, holder: target.holder }, capability: MODEL_CAPABILITY, displayName, bridge: bridge.id };
    await signNotice({ kind: KIND_MODEL_USE_NOTICE, id: grantId, body, audience: [friend], expectAuthor: machine });
    return { grantId, state: 'announced', bridge: bridge.id };
  }

  // 撤回本机发的那条通知（保留原内容、受众为空）；没有或已撤的给 absent，读不出机器钥匙报 invalid_state。
  async function unannounce({ grantId } = {}) {
    if (!textOk(grantId)) throw invalid('需要授权号');
    const { machine } = await me();
    if (!machine) throw coda.error('invalid_state', '读不出本机的机器钥匙，查不了这条发现通知，没有撤回', { effects: 'none' });
    const { records } = await pages({ kind: KIND_MODEL_USE_NOTICE, author: machine, id: grantId, includeAudience: true });
    const row = records.find(record => record?.local === true && record.author === machine && noticeOk(record) && record.audience?.length > 0);
    if (!row) return { grantId, state: 'absent' };
    await retractNotice({ kind: KIND_MODEL_USE_NOTICE, id: grantId, body: row.body, expectAuthor: machine });
    return { grantId, state: 'retracted' };
  }

  // 本机发出的（announced）与收到的（received）通知。读不出本机机器钥匙时本机发的按没读全（truncated）报。
  async function list() {
    const { author, machine, friends } = await me();
    const [own, theirs] = await Promise.all([
      machine ? pages({ kind: KIND_MODEL_USE_NOTICE, author: machine, includeAudience: true }) : { records: [], truncated: true },
      pages({ kind: KIND_MODEL_USE_NOTICE, includeAudience: true }),
    ]);
    const announced = own.records.filter(record => record?.local === true && record.author === machine && record.audience?.length === 1 && noticeOk(record))
      .map(record => ({ ...normalizeNotice(record.body), to: record.audience[0] }));
    const seen = new Set();
    const received = theirs.records.flatMap(record => {
      if (record?.local === true || record?.audience?.length !== 1 || record.audience[0] !== author || !noticeOk(record)) return [];
      const { issuerRoot } = record.body, key = `${issuerRoot}\u0000${record.id}`;
      const channel = rootChannels(friends, issuerRoot).find(friend => friend.machine === record.author);
      if (!channel || seen.has(key)) return [];
      seen.add(key);
      return [{ ...normalizeNotice(record.body), from: issuerRoot, gateway: record.author, channel: { node: channel.node, peerNode: channel.peerNode ?? null } }];
    });
    return { bridge: bridge?.id ?? null, announced, received, truncated: own.truncated || theirs.truncated };
  }

  // ---- 可分享的原生模型服务 ----
  // 空间里三种接口的模型服务（listPhysical），只给显示与定位：`holder` 是持有机 ID，不给地址（url、path）与 Key。
  async function targets() {
    return (await coda.modelServices.listPhysical()).filter(one => MODEL_APIS.includes(one.kind))
      .map(({ kind, id, name, owner, location, ref, title, local, offline }) => ({ kind, id, holder: owner, name, title, ref, location, local, offline }));
  }

  return { start, use, announce, unannounce, list, targets };
}

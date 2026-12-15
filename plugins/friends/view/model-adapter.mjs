// 模型分享的薄适配层（页面只经它读写模型授权，与 session-adapter.mjs 同样的分工），返回结构即 resource-model 的 `reads[成员]`：
// - 授权正本在服务所在的持有机 A 的 coda/resource-grant@1（记录 ID 就是 A 的机器 ID，A 不必装好友插件）：资源 `{ kind, id, holder }` 是空间里的原生模型服务
//   （kind 是接口名 openai-completions、openai-responses、anthropic-messages，id 是服务 UUID）或 model-router/source@1 的来源记录，能力 `model-use`，只授给经个人证书认证的好友（rootAuthor），裸机器绑定的一律拒绝。机主在页面里直接对 A 调 issue、update-scope、revoke（调用 id 就是 requestId），
//   结果待确认时按 lookup-request 查回（命中、明确查无、A 不可达照常抛错）。签发的三条路径（直接成功、原 requestId 重试、查回命中）共用一个收尾（settle）：
//   先按授权号向 A `get` 它此刻的状态，仍有效才发通知；已撤销、已过期或核对不了就不发，给回的结果带 `notice` 让表单如实写出。
// - 落盘后经一台己方在线的好友网关 B 发发现通知（models.announce，friends/model-use-notice）：没发出去不影响 A 上已生效的授权；
//   撤销确认生效后请各台在线网关尽力撤回（models.unannounce）。通知只是让好友看得见入口，准不准只看 A 上的正本。
//   例外：持有机支持按型号授权（Level 80 起）时，原生接口授权的签发、改范围、撤销由宿主自动发 coda/model-use-notice（v3）给被授权人，好友的宿主直接把服务挂进他的模型服务列表，
//   这里不再发 v2 通知、不撤回、也不补发（hostAnnounces，读到的授权带 conditions 即是；Level 79 或判断不了时照旧发 v2）。来源记录（model-router/source@1）的通知照旧。
//   签发的收尾一律先向持有机 get 核对现态，仍有效才显示成功说明。
//   持有机是 Level 79 时只服务旧版好友（friends 0.40.x + model-router）：这一版的好友机不再接收原生接口的 v2 通知，所以签发后表单写明这一点（OLD_HOST_NOTICE）。
//   friends/model-share@1 的网关桥 `use` 里原生接口的部分（二期兼容路径）下一版退役；来源记录（一期）照旧。
// - 可分享的模型：原生模型服务由一台在线、装了好友插件的电脑的模块经 coda.modelServices.listPhysical() 列出（models.targets，只要上面三种接口，
//   不带地址与 Key）：按空间里 coda/plugin@1 记下的好友插件版本，声明了 models.targets（0.40.0 起）的在前、本机优先，明确是旧版的不问，一台问不成就问下一台。
//   原生服务的持有机不在这一页的成员里（如只在网关上打开）时经空间机器目录找到它，`join` 补进成员（没装好友插件的成员），列出、签发、详情都直接对它。
//   另用 optionalUses 读空间里的 model-router/source@1，只列启用的 Anthropic Messages 来源（没装 model-router 就没有这部分）。
//   能不能签：载入时按条目的资源种类向持有机探一次授权簿（旧宿主不认原生种类），离线与否在绘制、提交时按此刻的机器状态重判（unavailable）；最终以持有机的答复为准。
// - 按型号授权（宿主 API Level 80 起）：原生服务的 model-use 带 conditions `{}`（全部型号）或 `{ models }`（只限这些上游型号 ID），改范围走 update-scope；
//   不带 conditions 的旧授权等同全部型号。来源记录的 model-use 没声明 conditions，一律不带。页面与插件模块都读不到持有机的 API Level，
//   支不支持只认只读信号（hostScopes）：Level 80 的授权簿读出的原生服务 model-use 授权都带 conditions（不带的旧授权读作 {}），Level 79 的都不带。
//   每次读到一台的原生模型授权（载入时按种类的探测、详情的列表、写的回执）就按此刻读到的记下；一份原生模型授权都没有的台不确定，照常按所选的范围签。
// - 型号列表：经空间里 model-router 的 model-router/policy@1 `models`（`{ leafId: 服务 ID }`，被问的节点替页面向服务要型号名），持有机那台的策略记录优先、
//   再本机、再别台；没装 model-router 或都问不成就退为手动填写型号 ID。
import { selectGatewayChannel } from '../lib/view-members.mjs';
import { RESOURCE_GRANT, lookup as lookupGrant, personRoot } from './session-adapter.mjs';

export const MODEL_SOURCE = 'model-router/source@1';
const CAPABILITY = 'model-use', PAGE = 100, MACHINE = 'coda/machine@1', PLUGIN = 'coda/plugin@1', POLICY = 'model-router/policy@1';
// conditions.models 的约束（宿主契约）：非空、去重，每项 1–200 字符，至多 100 项。
export const MODELS_MAX = 100, MODEL_ID_MAX = 200;
// 好友插件从 0.40.0 起答 models.targets。
const TARGETS_SINCE = [0, 40, 0];
const atLeast = (version, min) => {
  const parts = String(version).split(/[.+-]/).slice(0, 3).map(Number), at = min.findIndex((one, i) => parts[i] !== one);
  return at < 0 || parts[at] > min[at];
};
const sameId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
export const PERSON_REQUIRED = '模型只分享给经个人证书认证的好友：TA 在这里只是单机绑定，请先让 TA 完成个人证书';
export const NO_MODEL = '空间里还没有可分享的模型：先添加 OpenAI Chat、OpenAI Responses 或 Anthropic Messages 接口的模型服务，或在模型管理与路由里启用一条 Anthropic Messages 来源';
export const HOLDER_OFFLINE = '持有机离线，暂不能签发';
export const OLD_HOST = '持有机的宿主较旧（Coda API Level 79），不支持按型号授权：只能按全部型号签发';
export const SOURCE_ALL = '模型管理与路由的来源只能按全部型号授权';
// 原生模型服务的三种接口（与 lib/model-share.mjs 的 MODEL_APIS 同序）与给人看的协议名。
export const MODEL_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages'];
const API_TEXT = { 'openai-completions': 'OpenAI Chat', 'openai-responses': 'OpenAI Responses', 'anthropic-messages': 'Anthropic Messages' };
/** 一条可分享模型的协议名（来源记录一律是 Anthropic Messages）。 */
export const apiText = api => API_TEXT[api] ?? api;
export const NO_GATEWAY = '没有可用的网关：请在与该好友互认的机器上安装新版 model-router';
// 网关没装带 friend-use 流的 model-router 时 models.announce 的拒绝码（lib/model-share.mjs 的 ROUTER_MISSING）。
const ROUTER_MISSING = 'model_router_missing';
const HOST_NOTICE = '好友的 Coda 升级后，会在模型服务列表里直接看到这项服务，勾上就能用';
// Level 79 或判断不了的持有机：v2 通知只有旧版好友（friends 0.40.x + model-router）认。
const OLD_HOST_NOTICE = '好友用的是新版 Coda 时，要等这台持有机升级后才能直接使用；旧版好友仍可经 model-router 使用';
const STATE_TEXT = { revoked: '已撤销', expired: '已过期' };
/** 这份授权的发现通知由持有机的宿主自动发（Level 80 起的原生模型服务授权，读出来带 conditions）：页面不再发 v2 通知、不撤回、不补发。 */
export const hostAnnounces = grant => MODEL_APIS.includes(grant.resource?.kind) && grant.conditions !== undefined;
const book = holder => ({ kind: RESOURCE_GRANT, id: holder });
const memberById = (members, id) => (typeof id === 'string' ? members.find(m => m.id.toLowerCase() === id.toLowerCase()) : undefined);
const refusal = (message, code) => Object.assign(new Error(message), { code, refused: true });
// 各台 models.list 的通知规整成同一种内部形状（v2 字段）：好友插件 0.38.0 的顶层 holder、source、sourceName 换成 api、target、displayName。
const noticeShape = ({ holder, source, sourceName, ...notice }) => (notice.target ? notice
  : { ...notice, api: 'anthropic-messages', target: { kind: MODEL_SOURCE, id: source, holder }, displayName: sourceName });
const listShape = reply => ({ ...reply, announced: reply.announced?.map(noticeShape), received: reply.received?.map(noticeShape) });

// 持有机（小写 ID）→ 读到的信号：'scoped'（Level 80 起，按型号授权）或 'legacy'（Level 79）；没读到原生模型授权的不在这里（不确定）。
const hostScopes = new Map();
// 读到持有机 `holder` 的这些授权：其中有原生服务的 model-use 授权，就按它们带不带 conditions 记下这台的信号。
function learn(holder, grants) {
  const native = grants.filter(grant => grant.capability === CAPABILITY && MODEL_APIS.includes(grant.resource?.kind));
  if (native.length) hostScopes.set(holder.toLowerCase(), native.some(grant => grant.conditions !== undefined) ? 'scoped' : 'legacy');
}
// 页面直调持有机的写：持有机亲自答的，明确什么也没写（effects none）是拒绝。答回的授权也是信号。
async function write(coda, holder, operation, input, requestId) {
  let reply;
  try { reply = await coda.call(book(holder), operation, input, { id: requestId }); }
  catch (error) { throw Object.assign(error, { refused: error?.effects === 'none', remote: true }); }
  learn(holder, [reply]);
  return reply;
}

/** 持有机 `holder` 支不支持按型号授权的只读信号：'scoped'、'legacy'，没读到为 null（不确定）。 */
export const hostScope = holder => hostScopes.get(String(holder).toLowerCase()) ?? null;
/** 这条目标（`kind`）在持有机 `holder`（机器 ID）上能不能按型号授权：能（或不确定）给 null，不能给原因（来源记录不带条件；读到持有机是 Level 79）。 */
export const scopeBlocked = (kind, holder) => (!MODEL_APIS.includes(kind) ? SOURCE_ALL : hostScope(holder) === 'legacy' ? OLD_HOST : null);
/** 授权的型号范围：`{ models }` 限定型号的给回型号 ID 列表，全部型号（含不带 conditions 的旧授权）给 null。 */
export const scopedModels = grant => grant.conditions?.models ?? null;
/** 型号 ID 列表的问题（空、重复、长度、个数），没有给 null。 */
export function modelsProblem(ids) {
  if (!ids.length) return '至少选一个型号';
  if (ids.length > MODELS_MAX) return `至多 ${MODELS_MAX} 个型号，现在 ${ids.length} 个`;
  const bad = ids.find(id => id.length > MODEL_ID_MAX);
  if (bad) return `型号 ID 至多 ${MODEL_ID_MAX} 个字符：${bad.slice(0, 40)}…`;
  return new Set(ids).size === ids.length ? null : '型号有重复';
}

/**
 * 粘贴或输入的模型服务引用 `coda://<接口名>/<UUID>?model=<型号>`：给回 `{ kind, id, model? }`（id 小写，model 经 URL 解码）；不是三种接口的服务引用给 null。
 */
export function parseRef(text) {
  const match = /^coda:\/\/([a-z-]+)\/([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})\/?(?:\?([^#]*))?(?:#.*)?$/.exec(text.trim());
  if (!match || !MODEL_APIS.includes(match[1])) return null;
  const raw = (match[3] ?? '').split('&').find(part => part.startsWith('model='))?.slice(6);
  let model;
  try { model = raw ? decodeURIComponent(raw) : undefined; } catch { return null; }
  return { kind: match[1], id: match[2].toLowerCase(), ...(model ? { model } : {}) };
}

/**
 * 一个原生模型服务（`id`，持有机 `holder`）的型号 ID：问空间里 model-router 的策略记录（model-router/policy@1 `models`），持有机那台优先、再本机、再别台，
 * 一台问不成就问下一台；空间里没有、都问不成就抛最后一个错（页面退为手动填写）。
 */
export async function modelIds(coda, { id, holder }) {
  const rank = entry => (sameId(entry.owner, holder) ? 0 : sameId(entry.owner, coda.machine?.id) ? 1 : 2);
  const policies = (await coda.list(POLICY)).sort((a, b) => rank(a) - rank(b));
  let failure = new Error('空间里没有装模型管理与路由（model-router）的电脑');
  for (const entry of policies) {
    try { return (await coda.query({ kind: POLICY, id: entry.id }, 'models', { leafId: id })).ids; } catch (error) { failure = error; }
  }
  throw failure;
}

// 一台持有机上一种资源的模型授权（不论状态），翻页读全。
async function grantsOf(coda, holder, kind) {
  const grants = [];
  let cursor;
  do {
    const page = await coda.query(book(holder), 'list', { resource: { kind }, limit: PAGE, ...(cursor ? { cursor } : {}) });
    grants.push(...page.grants.filter(grant => grant.capability === CAPABILITY && grant.resource?.kind === kind));
    cursor = page.nextCursor;
  } while (cursor);
  learn(holder, grants);
  return grants;
}
// 一台持有机上的模型授权：三种接口与来源记录各读各的。旧宿主（API Level 78）的 list 不认原生种类（invalid_input），那几种当作没有，来源照读；
// 别的原因没读成的种类记进 `unread`（`[{ kind, error }]`），读成的照样给回；一种也没读成才抛错。
async function modelGrants(coda, holder) {
  const reads = await Promise.all([...MODEL_APIS, MODEL_SOURCE].map(kind => grantsOf(coda, holder, kind).then(grants => ({ kind, grants }), error => ({ kind, error }))));
  const unread = reads.filter(one => one.error && !(MODEL_APIS.includes(one.kind) && one.error.code === 'invalid_input'));
  if (!reads.some(one => one.grants)) throw (unread[0] ?? reads[0]).error;
  return { grants: reads.flatMap(one => one.grants ?? []), ...(unread.length ? { unread } : {}) };
}

// 空间里的原生模型服务（models.targets）：在线、装了好友插件的各台，按 coda/plugin@1 记下的好友插件版本排——声明了 models.targets 的在前、本机优先，
// 读不到版本的在后，明确是旧版的不问；一台问不成（出错、没有回应）就问下一台，都不成才抛最后一个错。
async function services(members, ask, coda) {
  const plugins = await coda.list(PLUGIN).catch(() => []);
  const rank = member => {
    const version = plugins.find(entry => entry.id === 'friends' && sameId(entry.owner, member.id))?.spec?.version;
    return version === undefined ? 1 : atLeast(version, TARGETS_SINCE) ? 0 : null;
  };
  const local = member => (sameId(member.id, coda.machine?.id) ? 0 : 1);
  const candidates = members.filter(m => m.loaded !== false && !m.offline && rank(m) !== null).sort((a, b) => rank(a) - rank(b) || local(a) - local(b));
  let failure = new Error('没有在线、装了新版好友插件的电脑');
  for (const member of candidates) {
    try { return await ask(member, 'models.targets'); } catch (error) { failure = error; }
  }
  throw failure;
}
// 原生服务的持有机不在成员里的：经空间机器目录找到它，给一台没装好友插件的成员 `{ id, name, offline, loaded: false }`（离线看机器记录与服务的离线标记）；
// 目录里没有的不给。
async function outsideHolders(members, native, coda) {
  const ids = [...new Set(native.map(one => one.holder).filter(id => !memberById(members, id)))];
  if (!ids.length) return [];
  const machines = await coda.list(MACHINE);
  return ids.flatMap(id => {
    const machine = machines.find(one => sameId(one.id, id));
    return machine ? [{ id: machine.id, name: machine.spec?.name || machine.id, loaded: false,
      offline: machine.status?.offline === true || native.some(one => sameId(one.holder, id) && one.offline === true) }] : [];
  });
}
// 空间里启用的 Anthropic Messages 来源；没装 model-router（not_found）就是没有。
const sources = coda => coda.list(MODEL_SOURCE).catch(error => (error?.code === 'not_found' ? [] : Promise.reject(error)));

/**
 * 空间里可分享的模型，每条 `{ kind, id, api, name, memberId }`，按持有机（成员顺序）、协议、名称排。原生服务的持有机不在成员里的，经空间机器目录找到后
 * `join(holder)` 补进成员（`members` 就是页面的那一份）。载入时在线的持有机按条目的资源种类探一次授权簿，签不了的带 `unsupported`（原因）；离线另看 unavailable。
 * 某一路读不到写进 `problems`（`{ message }`），一条也没有时 `hint` 是给人看的原因。
 */
export async function targets(members, ask, coda, join) {
  const problems = [];
  const [native, routed] = await Promise.all([
    services(members, ask, coda).then(list => list.filter(one => MODEL_APIS.includes(one.kind)))
      .catch(error => { problems.push({ message: `读不到空间里的模型服务：${error.message}` }); return []; }),
    sources(coda).catch(error => { problems.push({ message: `读不到模型来源：${error.message}` }); return []; }),
  ]);
  for (const holder of await outsideHolders(members, native, coda).catch(error => { problems.push({ message: `读不到空间里的机器：${error.message}` }); return []; })) join(holder);
  const found = [
    ...native.filter(one => memberById(members, one.holder))
      .map(one => ({ kind: one.kind, id: one.id, api: one.kind, name: one.title || one.id, memberId: memberById(members, one.holder).id })),
    ...routed.filter(entry => entry.spec?.protocol === 'anthropic-messages' && entry.spec.enabled === true && memberById(members, entry.owner))
      .map(entry => ({ kind: MODEL_SOURCE, id: entry.id, api: 'anthropic-messages', name: entry.spec.name || entry.spec.id || entry.id, memberId: memberById(members, entry.owner).id })),
  ];
  // 探的是这种资源能不能在它的授权簿里列：旧宿主不认原生种类，来源照常。读到的授权顺带记下持有机支不支持按型号授权（learn）。
  const probeKey = t => `${t.memberId}\u0000${t.kind}`;
  const probes = [...new Map(found.filter(t => !memberById(members, t.memberId).offline).map(t => [probeKey(t), t])).values()];
  const unsupported = new Map(await Promise.all(probes.map(async t => [probeKey(t), await coda.query(book(t.memberId), 'list', { resource: { kind: t.kind }, limit: 1 })
    .then(page => { learn(t.memberId, page.grants); return null; }, error => `持有机暂不能签发（宿主版本过旧或读不到授权簿：${error.message}）`)])));
  const at = t => members.indexOf(memberById(members, t.memberId));
  found.sort((x, y) => at(x) - at(y) || MODEL_APIS.indexOf(x.api) - MODEL_APIS.indexOf(y.api) || x.name.localeCompare(y.name));
  return { targets: found.map(t => (unsupported.get(probeKey(t)) ? { ...t, unsupported: unsupported.get(probeKey(t)) } : t)), hint: found.length ? null : NO_MODEL, problems };
}

/** 此刻能不能在持有机 `holder`（页面成员，离线跟着机器目录走）上签这一条：离线或载入时探过签不了的给原因，否则 null。绘制与提交时各判一次，最终以持有机的答复为准。 */
export const unavailable = (target, holder) => (holder.offline ? HOLDER_OFFLINE : target.unsupported ?? null);

/**
 * 各台的模型授权与通知，直接作 resource-model 的 `reads`：每台在线的（含没装好友插件的持有机）读它 coda/resource-grant@1 上的模型授权
 * （`modelGrants: { grants, titles, unread? }`，`titles` 是服务或来源记录 ID → 名称，`unread` 见 modelGrants），装了好友插件的另问 models.list（`models`，发出与收到的通知）；
 * 离线的标离线。原生服务的持有机不在成员里的，同 targets 经 `join` 补进成员后一起读。
 */
export async function list(members, ask, coda, join) {
  const [native, routed] = await Promise.all([services(members, ask, coda).catch(() => []), coda.list(MODEL_SOURCE).catch(() => [])]);
  for (const holder of await outsideHolders(members, native, coda).catch(() => [])) join(holder);
  const titles = Object.fromEntries([...native.map(one => [one.id, one.title || one.id]), ...routed.map(entry => [entry.id, entry.spec?.name ?? entry.id])]);
  const pairs = await Promise.all(members.map(async member => {
    const offline = code => ({ error: Object.assign(new Error(`${member.name} 离线`), { code }) });
    const [models, modelGrantsRead] = await Promise.all([
      member.loaded === false ? undefined : member.offline ? offline('peer_offline') : ask(member, 'models.list').then(listShape, error => ({ error })),
      member.offline ? offline('holder_offline') : modelGrants(coda, member.id).then(read => ({ ...read, titles }), error => ({ error })),
    ]);
    return [member.id, { ...(models === undefined ? {} : { models }), modelGrants: modelGrantsRead }];
  }));
  return Object.fromEntries(pairs);
}

/**
 * 经己方一台在线网关发发现通知：按 selectGatewayChannel 排好的各台依次试（哪台缺新版 model-router 就试下一台），给回 `{ announcedBy }`：
 * 发出去的那台的 ID；都明确拒发或没有可用网关为 null（确实没发），有一台没收到回执为 undefined（结果未知）。
 * 试过的各台都因缺新版 model-router 拒发时另带 `notice`（NO_GATEWAY）。`grant` 是持有机给的授权。
 */
export async function announce({ members, friend, grant, name }, ask) {
  const { channel, fallbacks } = selectGatewayChannel(friend), tried = channel ? [channel, ...fallbacks] : [];
  let unknown = false, missing = 0;
  for (const one of tried) {
    const gateway = memberById(members, one.memberId);
    try {
      await ask(gateway, 'models.announce', { grantId: grant.grantId, api: MODEL_APIS.includes(grant.resource.kind) ? grant.resource.kind : 'anthropic-messages',
        target: { kind: grant.resource.kind, id: grant.resource.id, holder: grant.resource.holder },
        displayName: name || grant.resource.id, friend: grant.subject.key });
      return { announcedBy: gateway.id };
    } catch (error) {
      if (error.code === ROUTER_MISSING) missing++;
      else if (!error.refused) unknown = true;
    }
  }
  return { announcedBy: unknown ? undefined : null, ...(tried.length && missing === tried.length ? { notice: NO_GATEWAY } : {}) };
}

// 签发的收尾：按授权号向持有机核对它此刻的状态，仍有效才往下走（见文件头）：宿主自动发通知的（hostAnnounces）不发 v2，带 `info` 告诉机主好友那边怎么看到；\n// 其余发 v2 通知，原生接口发出去了另带 `info`（OLD_HOST_NOTICE）。已撤销、已过期或核对不了的不发、不带 `info`，只带 `notice`。
async function settle({ member, members, friend, name, grant }, ask, coda) {
  const host = hostAnnounces(grant), skipped = host ? '' : '：没有发发现通知';
  let now;
  try { now = await coda.query(book(member.id), 'get', { grantId: grant.grantId }); }
  catch (error) { return { ...grant, announcedBy: undefined, notice: `授权已签发，但核对不了它此刻的状态（${error.message}）${skipped}${host ? '' : '，可在好友详情里补发'}` }; }
  if (now.state !== 'active') return { ...now, announcedBy: null, notice: `授权已签发，但它在持有机上此刻${STATE_TEXT[now.state]}${skipped}` };
  if (host || hostAnnounces(now)) return { ...now, info: HOST_NOTICE };
  const sent = await announce({ members, friend, grant: now, name }, ask);
  return { ...now, ...sent, ...(sent.announcedBy && MODEL_APIS.includes(now.resource.kind) ? { info: OLD_HOST_NOTICE } : {}) };
}

/**
 * 授出：在持有机 `member` 的 coda/resource-grant@1 上 issue（`target` 的 kind、id，能力 model-use；给了 `conditions` 就带上：`{}` 全部型号或 `{ models }`），
 * 再按 settle 收尾；给回持有机此刻的授权、`announcedBy` 与可能的 `notice`。
 */
export async function grant({ member, members, friend, target, conditions, requestId }, ask, coda) {
  const root = personRoot(friend);
  if (!root) throw refusal(PERSON_REQUIRED, 'invalid_input');
  const issued = await write(coda, member.id, 'issue', { resource: { kind: target.kind, id: target.id, holder: member.id }, subject: { kind: 'rootAuthor', key: root }, capability: CAPABILITY,
    ...(conditions ? { conditions } : {}) }, requestId);
  return settle({ member, members, friend, name: target.name, grant: issued }, ask, coda);
}

/** 改范围：只发给持有机 A 的 update-scope（只写 conditions），给回 A 改后的授权；结果以 A 的答复为准。 */
export const updateScope = ({ member, grant: held, conditions, requestId }, coda) => write(coda, member.id, 'update-scope', { grantId: held.grantId, conditions }, requestId);

/** 撤销：只发给持有机 A，A 答已撤即生效（撤回通知在撤销确认后由页面调 retract）。 */
export const revoke = ({ member, grant: held, requestId }, coda) => write(coda, member.id, 'revoke', { grantId: held.grantId }, requestId);

/** 撤销确认生效之后：请此刻在线、装了好友插件的各台尽力撤回这份授权的通知，不等、失败也不影响 A 上的结果；宿主自动发通知的（hostAnnounces）由宿主撤回，这里不动。 */
export function retract({ members, grant: held }, ask) {
  if (hostAnnounces(held)) return;
  for (const member of members) if (member.loaded !== false && !member.offline) ask(member, 'models.unannounce', { grantId: held.grantId }).catch(() => {});
}

/**
 * 查回带 requestId 的写：只读查持有机的 lookup-request；命中给 found，查无给 not-found，持有机不可达照常抛错（仍待确认）。
 * 查的是签发（给了 `issued`：`{ members, friend, name }`）且命中了授权的，按 settle 收尾后作为结果。
 */
export async function lookup({ member, requestId, issued }, ask, coda) {
  const found = await lookupGrant({ member, requestId, v2: true }, ask, coda);
  return issued && found?.outcome ? { ...found, outcome: await settle({ member, ...issued, grant: found.outcome }, ask, coda) } : found;
}

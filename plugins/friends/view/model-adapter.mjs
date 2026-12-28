// 模型分享的薄适配层（页面只经它读写模型授权，与 session-adapter.mjs 同样的分工），返回结构即 resource-model 的 `reads[成员]`。
// 好友模型分享只走宿主原生一条路：这里读收到的通知，负责授出的签发、改范围、撤销。发布发现通知（coda/model-use-notice v3）、接收端挂出 models/f-…、网关入站都由宿主做。
// - 授权正本在服务所在的持有机 A 的 coda/resource-grant@1（记录 ID 就是 A 的机器 ID，A 不必装好友插件）：资源 `{ kind, id, holder }` 是空间里的原生模型服务
//   （kind 是接口名 openai-completions、openai-responses、anthropic-messages、openai-speech，id 是服务 UUID），能力 `model-use`，只授给经个人证书认证的好友（rootAuthor），裸机器绑定的一律拒绝。
//   机主在页面里直接对 A 调 issue、update-scope、revoke（调用 id 就是 requestId），结果待确认时按 lookup-request 查回（命中、明确查无、A 不可达照常抛错）。
//   签发的三条路径（直接成功、原 requestId 重试、查回命中）共用一个收尾（settle）：按授权号向 A `get` 它此刻的状态，仍有效才给回成功说明（`info`），
//   已撤销、已过期或核对不了的带 `notice` 让表单如实写出。
// - 可分享的模型：原生模型服务由一台在线、装了好友插件的电脑的模块经 coda.modelServices.listPhysical() 列出（models.targets，只要上面几种接口，
//   不带地址与 Key）：按空间里 coda/plugin@1 记下的好友插件版本，四种接口都列（0.47.0 起）的在前、只列前三种（0.40.0 起）的其次、同档本机优先，明确是旧版的不问，一台问不成就问下一台。
//   原生服务的持有机不在这一页的成员里（如只在网关上打开）时经空间机器目录找到它，`join` 补进成员（没装好友插件的成员），列出、签发、详情都直接对它。
//   能不能签：载入时按条目的资源种类向持有机探一次授权簿，离线与否在绘制、提交时按此刻的机器状态重判（unavailable）；最终以持有机的答复为准。
// - 按型号授权：model-use 一律带 conditions `{}`（全部型号）或 `{ models }`（只限这些上游型号 ID），改范围走 update-scope。
//   持有机的宿主须是 API Level 80 起：页面与插件模块都读不到持有机的 API Level，只认只读信号（hostScopes）：Level 80 的授权簿读出的 model-use 授权都带 conditions
//   （不带的旧授权读作 {}），低于 80 的都不带。读到一台不带 conditions 的模型授权（载入时按种类的探测、详情的列表、写的回执）就判这台签不了（OLD_HOST）；
//   一份模型授权都没有的台不确定，照常签；持有机明确答不能附 conditions（conditionsUnsupported）时表单同样写 OLD_HOST。
// - 型号列表：经空间里 model-router 的 model-router/policy@1 `models`（`{ leafId: 服务 ID }`，被问的节点替页面向服务要型号名），持有机那台的策略记录优先、
//   再本机、再别台；没装 model-router 或都问不成就退为手动填写型号 ID。
import { RESOURCE_GRANT, lookup as lookupGrant, personRoot } from './session-adapter.mjs';

const CAPABILITY = 'model-use', PAGE = 100, MACHINE = 'coda/machine@1', PLUGIN = 'coda/plugin@1', POLICY = 'model-router/policy@1';
// conditions.models 的约束（宿主契约）：非空、去重，每项 1–200 字符，至多 100 项。
export const MODELS_MAX = 100, MODEL_ID_MAX = 200;
// 好友插件从 0.40.0 起答 models.targets。
const TARGETS_SINCE = [0, 40, 0];
// 从 0.47.0 起它也列 openai-speech；更早的照答，只是不列这一种。
const SPEECH_SINCE = [0, 47, 0];
const atLeast = (version, min) => {
  const parts = String(version).split(/[.+-]/).slice(0, 3).map(Number), at = min.findIndex((one, i) => parts[i] !== one);
  return at < 0 || parts[at] > min[at];
};
const sameId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
export const PERSON_REQUIRED = '模型只分享给经个人证书认证的好友：TA 在这里只是单机绑定，请先让 TA 完成个人证书';
export const NO_MODEL = '空间里还没有可分享的模型：先添加 OpenAI Chat、OpenAI Responses、Anthropic Messages 或 OpenAI Speech 接口的模型服务';
export const HOLDER_OFFLINE = '持有机离线，暂不能签发';
export const OLD_HOST = '这台机器的 Coda 版本太旧，不能签发';
/** 持有机明确答「这种能力没有声明条件，不能附 conditions」（低于 Level 80 的宿主）：签发不论全部还是指定型号都签不了。 */
export const conditionsUnsupported = error => error?.code === 'invalid_input' && /不能附 conditions/.test(error.message);
// 可分享的原生模型接口（与 lib/model-targets.mjs 的 MODEL_APIS 同序）与给人看的协议名。
export const MODEL_APIS = ['openai-completions', 'openai-responses', 'anthropic-messages', 'openai-speech'];
const API_TEXT = { 'openai-completions': 'OpenAI Chat', 'openai-responses': 'OpenAI Responses', 'anthropic-messages': 'Anthropic Messages', 'openai-speech': 'OpenAI Speech' };
/** 一条可分享模型的协议名。 */
export const apiText = api => API_TEXT[api] ?? api;
// 签发后告诉机主好友那边怎么用：语音服务没有插件可勾，靠会话里的 coda resources 查地址。
const HOST_NOTICE = '好友的 Coda 升级后，会在模型服务列表里直接看到这项服务，勾上就能用';
// 只有机主自己发起、用本机 Agent 的普通会话查得到（宿主规则）；借来的 Agent、封装 Agent 和访客的会话都列不出。
export const SPEECH_USE = '在自己发起、用本机 Agent 的普通会话里，让 Agent 用 coda resources list openai-speech 找到它，再用 coda resources explain 看地址和用法（借来的 Agent 查不到）';
const SPEECH_NOTICE = `好友的 Coda 升级后就能用：${SPEECH_USE}`;
const STATE_TEXT = { revoked: '已撤销', expired: '已过期' };
const book = holder => ({ kind: RESOURCE_GRANT, id: holder });
const memberById = (members, id) => (typeof id === 'string' ? members.find(m => m.id.toLowerCase() === id.toLowerCase()) : undefined);
const refusal = (message, code) => Object.assign(new Error(message), { code, refused: true });

// 持有机（小写 ID）→ 读到的信号：'scoped'（Level 80 起）或 'legacy'（低于 80，签不了）；没读到原生模型授权的不在这里（不确定）。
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

/** 持有机 `holder` 的只读信号：'scoped'（Level 80 起）、'legacy'（低于 80），没读到为 null（不确定）。 */
export const hostScope = holder => hostScopes.get(String(holder).toLowerCase()) ?? null;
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

// 新址的限制同 @coda-console/protocol/address：参数解码后不含控制字符与改变显示方向的字符，值至多 4096、整串至多 8192 个 UTF-8 字节（键只认 `model`，到不了 128 字节的上限）。
const HIDDEN = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const VALUE_BYTES_MAX = 4096, ADDRESS_BYTES_MAX = 8192;
const bytesOf = text => new TextEncoder().encode(text).length;

/**
 * 粘贴或输入的模型服务引用 `coda://<接口名>/<UUID>?model=<型号>`：给回 `{ kind, id, model? }`（id 小写，model 经 URL 解码）；不是这几种接口的服务引用给 null。
 * 也收对象地址 `coda://coda.model/source/<UUID>`：它不说接口，`kind` 给 null，由可分享的模型清单（findRef）定；参数只认一个写法规范的 `model`，有别的、含隐藏字符或超长就给 null。
 */
export function parseRef(text) {
  const source = /^coda:\/\/coda\.model\/source\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\?model=([^&#]*))?$/.exec(text.trim());
  if (source) {
    let named;
    try { named = decodeURIComponent(source[2] ?? ''); } catch { return null; }
    if (encodeURIComponent(named).replace(/[!'()*]/g, mark => `%${mark.charCodeAt(0).toString(16).toUpperCase()}`) !== (source[2] ?? '')) return null;
    if (HIDDEN.test(named) || bytesOf(named) > VALUE_BYTES_MAX || bytesOf(source[0]) > ADDRESS_BYTES_MAX) return null;
    return { kind: null, id: source[1], ...(named ? { model: named } : {}) };
  }
  const match = /^coda:\/\/([a-z-]+)\/([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})\/?(?:\?([^#]*))?(?:#.*)?$/.exec(text.trim());
  if (!match || !MODEL_APIS.includes(match[1])) return null;
  const raw = (match[3] ?? '').split('&').find(part => part.startsWith('model='))?.slice(6);
  let model;
  try { model = raw ? decodeURIComponent(raw) : undefined; } catch { return null; }
  return { kind: match[1], id: match[2].toLowerCase(), ...(model ? { model } : {}) };
}

/** 可分享的模型条目（`{ id, raw: { kind } }`）里引用 `ref` 指的那一条；引用没说接口（`kind` 为 null）时以清单里的接口为准，对上不止一条就不认。没有给 undefined。 */
export function findRef(items, { kind, id }) {
  const found = items.filter(one => one.id.toLowerCase() === id && MODEL_APIS.includes(one.raw.kind) && (kind === null || one.raw.kind === kind));
  return kind === null && found.length > 1 ? undefined : found[0];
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
// 一台持有机上的模型授权：各接口各读各的。旧宿主的 list 不认的种类（API Level 78 是全部，107 以前是 openai-speech）答 invalid_input，当作没有；
// 别的原因没读成的种类记进 `unread`（`[{ kind, error }]`），读成的照样给回；一种也没读成才抛错。
async function modelGrants(coda, holder) {
  const reads = await Promise.all(MODEL_APIS.map(kind => grantsOf(coda, holder, kind)
    .then(grants => ({ kind, grants }), error => (error?.code === 'invalid_input' ? { kind, grants: [] } : { kind, error }))));
  const unread = reads.filter(one => one.error);
  if (!reads.some(one => one.grants)) throw unread[0].error;
  return { grants: reads.flatMap(one => one.grants ?? []), ...(unread.length ? { unread } : {}) };
}

// 空间里的原生模型服务（models.targets）：在线、装了好友插件的各台，按 coda/plugin@1 记下的好友插件版本排——四种接口都列的在前，
// 只列前三种的其次（旧版答得成，但不说自己漏了语音），读不到版本的在后，同档本机优先，明确是旧版的不问；一台问不成（出错、没有回应）就问下一台，都不成才抛最后一个错。
async function services(members, ask, coda) {
  const plugins = await coda.list(PLUGIN).catch(() => []);
  const rank = member => {
    const version = plugins.find(entry => entry.id === 'friends' && sameId(entry.owner, member.id))?.spec?.version;
    return version === undefined ? 2 : atLeast(version, SPEECH_SINCE) ? 0 : atLeast(version, TARGETS_SINCE) ? 1 : null;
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

/**
 * 空间里可分享的模型，每条 `{ kind, id, api, name, memberId }`，按持有机（成员顺序）、协议、名称排。原生服务的持有机不在成员里的，经空间机器目录找到后
 * `join(holder)` 补进成员（`members` 就是页面的那一份）。载入时在线的持有机按条目的资源种类探一次授权簿，签不了的带 `unsupported`（原因）；离线另看 unavailable。
 * 某一路读不到写进 `problems`（`{ message }`），一条也没有时 `hint` 是给人看的原因。
 */
export async function targets(members, ask, coda, join) {
  const problems = [];
  const native = await services(members, ask, coda).then(list => list.filter(one => MODEL_APIS.includes(one.kind)))
    .catch(error => { problems.push({ message: `读不到空间里的模型服务：${error.message}` }); return []; });
  for (const holder of await outsideHolders(members, native, coda).catch(error => { problems.push({ message: `读不到空间里的机器：${error.message}` }); return []; })) join(holder);
  const found = native.filter(one => memberById(members, one.holder))
    .map(one => ({ kind: one.kind, id: one.id, api: one.kind, name: one.title || one.id, memberId: memberById(members, one.holder).id }));
  // 探的是这种资源能不能在它的授权簿里列：旧宿主不认原生种类。读到的授权顺带记下持有机是不是 Level 80 起（learn）。
  const probeKey = t => `${t.memberId}\u0000${t.kind}`;
  const probes = [...new Map(found.filter(t => !memberById(members, t.memberId).offline).map(t => [probeKey(t), t])).values()];
  const unsupported = new Map(await Promise.all(probes.map(async t => [probeKey(t), await coda.query(book(t.memberId), 'list', { resource: { kind: t.kind }, limit: 1 })
    .then(page => { learn(t.memberId, page.grants); return null; }, error => (error?.code === 'invalid_input' ? OLD_HOST : `持有机暂不能签发（读不到授权簿：${error.message}）`))])));
  const at = t => members.indexOf(memberById(members, t.memberId));
  found.sort((x, y) => at(x) - at(y) || MODEL_APIS.indexOf(x.api) - MODEL_APIS.indexOf(y.api) || x.name.localeCompare(y.name));
  return { targets: found.map(t => (unsupported.get(probeKey(t)) ? { ...t, unsupported: unsupported.get(probeKey(t)) } : t)), hint: found.length ? null : NO_MODEL, problems };
}

/**
 * 此刻能不能在持有机 `holder`（页面成员，离线跟着机器目录走）上签这一条：离线、读到持有机低于 Level 80（OLD_HOST）或载入时探过签不了的给原因，否则 null。
 * 绘制与提交时各判一次，最终以持有机的答复为准。
 */
export const unavailable = (target, holder) => (holder.offline ? HOLDER_OFFLINE : hostScope(holder.id) === 'legacy' ? OLD_HOST : target.unsupported ?? null);

/**
 * 各台的模型授权，直接作 resource-model 的 `reads`：每台在线的（含没装好友插件的持有机）读它 coda/resource-grant@1 上的模型授权
 * （`modelGrants: { grants, titles, unread? }`，`titles` 是服务 ID → 名称，`unread` 见 modelGrants）；离线的标离线。
 * 原生服务的持有机不在成员里的，同 targets 经 `join` 补进成员后一起读。
 */
export async function list(members, ask, coda, join) {
  const native = await services(members, ask, coda).catch(() => []);
  for (const holder of await outsideHolders(members, native, coda).catch(() => [])) join(holder);
  const titles = Object.fromEntries(native.map(one => [one.id, one.title || one.id]));
  const pairs = await Promise.all(members.map(async member => [member.id, {
    modelGrants: member.offline ? { error: Object.assign(new Error(`${member.name} 离线`), { code: 'holder_offline' }) }
      : await modelGrants(coda, member.id).then(read => ({ ...read, titles }), error => ({ error })),
  }]));
  return Object.fromEntries(pairs);
}

// 签发的收尾：按授权号向持有机核对它此刻的状态，仍有效才带 `info` 告诉机主好友那边怎么看到；已撤销、已过期或核对不了的只带 `notice`。
async function settle({ member, grant }, coda) {
  let now;
  try { now = await coda.query(book(member.id), 'get', { grantId: grant.grantId }); }
  catch (error) { return { ...grant, notice: `授权已签发，但核对不了它此刻的状态（${error.message}）` }; }
  if (now.state !== 'active') return { ...now, notice: `授权已签发，但它在持有机上此刻${STATE_TEXT[now.state]}` };
  return { ...now, info: now.resource.kind === 'openai-speech' ? SPEECH_NOTICE : HOST_NOTICE };
}

/**
 * 授出：在持有机 `member` 的 coda/resource-grant@1 上 issue（`target` 的 kind、id，能力 model-use，带 `conditions`：`{}` 全部型号或 `{ models }`），
 * 再按 settle 收尾；给回持有机此刻的授权与可能的 `info`、`notice`。
 */
export async function grant({ member, friend, target, conditions, requestId }, coda) {
  const root = personRoot(friend);
  if (!root) throw refusal(PERSON_REQUIRED, 'invalid_input');
  const issued = await write(coda, member.id, 'issue', { resource: { kind: target.kind, id: target.id, holder: member.id }, subject: { kind: 'rootAuthor', key: root }, capability: CAPABILITY,
    conditions }, requestId);
  return settle({ member, grant: issued }, coda);
}

/** 改范围：只发给持有机 A 的 update-scope（只写 conditions），给回 A 改后的授权；结果以 A 的答复为准。 */
export const updateScope = ({ member, grant: held, conditions, requestId }, coda) => write(coda, member.id, 'update-scope', { grantId: held.grantId, conditions }, requestId);

/** 撤销：只发给持有机 A，A 答已撤即生效（发现通知由 A 的宿主撤回）。 */
export const revoke = ({ member, grant: held, requestId }, coda) => write(coda, member.id, 'revoke', { grantId: held.grantId }, requestId);

/**
 * 查回带 requestId 的写：只读查持有机的 lookup-request；命中给 found，查无给 not-found，持有机不可达照常抛错（仍待确认）。
 * 查的是签发（`issued` 为真）且命中了授权的，按 settle 收尾后作为结果。
 */
export async function lookup({ member, requestId, issued = false }, ask, coda) {
  const found = await lookupGrant({ member, requestId, v2: true }, ask, coda);
  return issued && found?.outcome ? { ...found, outcome: await settle({ member, grant: found.outcome }, coda) } : found;
}

// 详情按好友和接收身份读通知。同一授权可能从几台传来，同一目标也可能有多份授权，按宿主的服务口径合并。
export function received(friend, members, cache, ask, redraw) {
  const services = new Map(), seen = new Set();
  let loading = false, incomplete = false;
  for (const channel of friend.connections) {
    if (!friend.rootAuthor || !channel.certified || channel.conflict || channel.status !== 'bound' || seen.has(channel.memberId)) continue;
    seen.add(channel.memberId);
    const member = memberById(members, channel.memberId);
    if (!member?.author || member.offline) { incomplete = true; continue; }
    const input = { author: friend.rootAuthor, recipient: member.author };
    const previous = cache.get(member.id);
    if (previous?.author !== input.author || previous.recipient !== input.recipient) {
      const read = { ...input, pending: true };
      cache.set(member.id, read);
      ask(member, 'models.received', input).then(value => { read.value = value; }, () => { read.value = null; }).finally(() => {
        read.pending = false;
        if (cache.get(member.id) === read) redraw();
      });
    }
    const { pending, value } = cache.get(member.id);
    if (pending) { loading = true; continue; }
    if (!Array.isArray(value?.services)) { incomplete = true; continue; }
    // 旧模块不说自己认哪几种接口，也不说漏了别的：没说全的当没读全，读到的照留。
    if (value.truncated !== false || !Array.isArray(value.apis) || !MODEL_APIS.every(api => value.apis.includes(api))) incomplete = true;
    for (const service of value.services) {
      const target = JSON.stringify([service.holder, service.api, service.id]);
      if (!services.has(target) || services.get(target).version < service.version) services.set(target, service);
    }
  }
  return { rows: [...services.values()], loading, incomplete: incomplete || !seen.size };
}

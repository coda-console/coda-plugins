// 会话共享的薄适配层（页面只经它读写会话授权），返回结构即 resource-model 的 `reads[成员]`。两代并存：
// - v2（新授出的一律走它）：授权正本在持有会话的那台 A 的 coda/resource-grant@1（记录 ID 就是 A 的机器 ID，A 不必装好友插件）。
//   机主在页面里直接对 A 调 issue、revoke（调用 id 就是 requestId），查 list、lookup-request；只授给经个人证书认证的好友（rootAuthor），
//   裸机器绑定的一律拒绝。同一（持有机, 会话, 好友根身份）的授出排成一条队，先查 A 上现有的有效授权，有就复用它（缺通知才补发），不签第二份。
//   A 落盘后再经一台己方在线的好友网关 B 发发现通知（sessions.announce）：B 离线或没发出去不影响 A 上已生效的授权（确实没发 `announcedBy` 为 null，
//   回执超时、网络出错而发没发出去不知道为 undefined），列表按各台的 `announced` 标出发现同步待补或未确认。撤销只发给 A，A 确认就生效（网关全离线也行），之后尽力让发过通知的各台在线网关逐台撤回它。
//   A 上的授权簿是每份授权各一条（A 对同一会话、同一好友原子地复用已有的有效授权时，issue 给回的就是那份的授权号），这里不按会话折叠。
//   收到的 v2 按（签发人根身份, 授权号）聚合，经在线的接收网关打开 `coda://shared-sessions/<授权号>?author=<签发人根身份>&holder=<A>&kind=<种类>&session=<会话>`。
// - v1（历史单机共享）：持有会话的那台单机签发、撤销与查回（sessions.*），收到的由接收它的那台打开 `coda://shared-sessions/<id>?author=<签发机>`。
// `ask(member, type, input)` 是页面发给那台模块的视图消息（app.mjs 的 ask）；`coda` 是页面的 window.coda；`openUrl(url, memberId)` 在那台上打开地址。
import { isAuthor } from 'coda-view://lib/v1/accord.js';
import { selectGatewayChannel } from '../lib/view-members.mjs';

export const RESOURCE_GRANT = 'coda/resource-grant@1';
const CAPABILITY = 'session-read', SESSION_KINDS = ['coda/thread@1', 'coda/session@1'], PAGE = 100, MACHINE = 'coda/machine@1';
const sameId = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const book = holder => ({ kind: RESOURCE_GRANT, id: holder });
const memberById = (members, id) => (typeof id === 'string' ? members.find(m => m.id.toLowerCase() === id.toLowerCase()) : undefined);
const offlineError = member => Object.assign(new Error(`${member.name} 离线`), { code: 'peer_offline' });
const refusal = (message, code) => Object.assign(new Error(message), { code, refused: true });
export const PERSON_REQUIRED = '会话只读授权只授给经个人证书认证的好友：TA 在这里只是单机绑定，请先让 TA 完成个人证书';

/** 分享会话的定位符（v1）：授权号与签发机的机器公钥。 */
export const sessionLocator = (id, issuer) => `coda://shared-sessions/${encodeURIComponent(id)}?author=${encodeURIComponent(issuer)}`;
/** 分享会话的定位符（v2）：授权号、签发人根身份、持有机与会话记录。 */
export const grantLocator = ({ grantId, issuerRoot, holder, kind, session }) => `coda://shared-sessions/${encodeURIComponent(grantId)}?author=${encodeURIComponent(issuerRoot)}`
  + `&holder=${encodeURIComponent(holder)}&kind=${encodeURIComponent(kind)}&session=${encodeURIComponent(session)}`;

// 逐台问（装了好友插件的才问），离线的不问；回 `{ [成员 ID]: { [name]: 回答或 { error } } }`。
async function each(members, ask, type, name) {
  const pairs = await Promise.all(members.filter(m => m.loaded !== false).map(async member => {
    if (member.offline) return [member.id, { [name]: { error: offlineError(member) } }];
    try { return [member.id, { [name]: await ask(member, type) }]; } catch (error) { return [member.id, { [name]: { error } }]; }
  }));
  return Object.fromEntries(pairs);
}

const failure = (error, more) => Object.assign(error instanceof Error ? error : new Error(String(error?.message ?? error)), more);
// 页面直调持有机的写：持有机亲自答的，明确什么也没写（effects none）是拒绝。
async function write(coda, holder, operation, input, requestId) {
  try { return await coda.call(book(holder), operation, input, { id: requestId }); }
  catch (error) { throw failure(error, { refused: error?.effects === 'none', remote: true }); }
}

// 一台持有机上的会话只读授权（`filter` 是 list 的筛选：资源、被授权人、状态；不给就是全部，含已撤、已过期的），翻页读全。
async function sessionGrants(coda, holder, filter = {}) {
  const grants = [];
  let cursor;
  do {
    const page = await coda.query(book(holder), 'list', { ...filter, limit: PAGE, ...(cursor ? { cursor } : {}) });
    grants.push(...page.grants.filter(grant => grant.capability === CAPABILITY && SESSION_KINDS.includes(grant.resource?.kind)));
    cursor = page.nextCursor;
  } while (cursor);
  return grants;
}

/**
 * 各台的授出与收到，直接作 resource-model 的 `reads`：装了好友插件的问 sessions.list（原样，含 `truncated`、`announced`），
 * 每台在线的（含没装好友插件的持有机）读它 coda/resource-grant@1 上的会话授权（`resourceGrants: { grants, titles }`），离线的标持有机离线。
 * 有授权没带会话标题（`display.resourceTitle`）的，从空间目录里那台自己的会话记录补标题（`titles`，键 `种类\u0000会话 ID`）；目录读不到就不补。
 * 每台的授权簿一读到（或读失败）就 `onHolderGrants(持有机 ID, 它的会话授权, 读失败的错误)`（读到时没有错误，读失败时授权为 null），不等别台的 sessions.list 与标题；离线没读的不回调。
 */
export async function list(members, ask, coda, onHolderGrants = () => {}) {
  const [reads, books] = await Promise.all([each(members, ask, 'sessions.list', 'sessions'), Promise.all(members.map(async member => {
    if (member.offline) return [member.id, { error: Object.assign(new Error('持有机离线'), { code: 'holder_offline' }) }];
    try { const grants = await sessionGrants(coda, member.id); onHolderGrants(member.id, grants); return [member.id, { grants }]; }
    catch (error) { onHolderGrants(member.id, null, error); return [member.id, { error }]; }
  }))]);
  const kinds = [...new Set(books.flatMap(([, book]) => (book.grants ?? []).filter(grant => !grant.display?.resourceTitle).map(grant => grant.resource.kind)))];
  const entries = (await Promise.all(kinds.map(kind => coda.list(kind).then(list => list.map(entry => ({ ...entry, kind })), () => [])))).flat();
  for (const [id, resourceGrants] of books) {
    if (resourceGrants.grants) resourceGrants.titles = Object.fromEntries(entries.filter(entry => sameId(entry.owner, id) && (entry.spec?.title || entry.status?.title))
      .map(entry => [`${entry.kind}\u0000${entry.id}`, entry.spec?.title || entry.status?.title]));
    (reads[id] ??= {}).resourceGrants = resourceGrants;
  }
  return reads;
}

// 页面读会话记录的条目（两种都读到才算读到）；`args` 是 coda.list 种类之后的参数。
const sessionEntries = async (coda, ...args) => (await Promise.all(SESSION_KINDS.map(async kind => (await coda.list(kind, ...args)).map(entry => ({ ...entry, kind }))))).flat();
// 一台的会话条目整理成可选的清单：Coda 自己的会话在两种记录里各有一条（ID 相同），只留 coda/thread@1 的（归档状态只有它有）；
// 没归档的在前（自己或所属的最上层会话归档了都算归档），其中 Coda 的会话在外部会话之前，各自新建的在前。
// 宿主给页面的条目不带创建时间：coda/thread@1 按 ID 列，coda/session@1 直接向持有机要的按创建先后列（先建的在前），新旧取自后者里的位置。
// 从空间目录读的那台，目录里没有 Coda 会话的 coda/session@1，看不出新旧，照目录给的顺序。
function pickable(entries) {
  const [THREAD, SESSION] = SESSION_KINDS, threads = new Set(entries.filter(entry => entry.kind === THREAD).map(entry => entry.id));
  const made = new Map(entries.filter(entry => entry.kind === SESSION).map((entry, i) => [entry.id, i]));
  return entries.filter(entry => entry.kind === THREAD || !threads.has(entry.id))
    .map(entry => ({ entry, archived: entry.status?.archived === true || entry.status?.familyArchived === true, outside: entry.kind !== THREAD, at: made.get(entry.id) ?? -1 }))
    .sort((a, b) => a.archived - b.archived || a.outside - b.outside || b.at - a.at);
}
/**
 * 全空间可授出的会话，每条带上它的持有机 `memberId`：装了好友插件的，页面直接向那台要它本机的会话记录（空间目录里别台的会话不含子会话）；
 * 在线却没装的只能从空间目录读。不问各台的模块（sessions.targets）：会话多的机器那一条回复会超过宿主给页面的消息上限（128 KiB），被丢掉后只能等到超时。
 * 每台的按 pickable 去重、排序，归档了的带 `archived: true`。
 * 只列此刻能经 coda/resource-grant@1 授出的持有机：读不了它的授权簿的、装了好友插件却离线的、会话读不到的写进 problems，不影响别台。
 */
export async function targets(members, coda) {
  const online = members.filter(m => !m.offline);
  let shared;
  const directory = () => (shared ??= sessionEntries(coda));
  const entriesOf = async m => (m.loaded === false ? (await directory()).filter(entry => sameId(entry.owner, m.id)) : sessionEntries(coda, { scope: 'local' }, { machine: m.id }));
  const reads = await Promise.all(online.map(async m => {
    const [grants, entries] = await Promise.allSettled([coda.query(book(m.id), 'list', { limit: 1 }), entriesOf(m)]);
    if (grants.status === 'rejected') return { problem: { memberId: m.id, message: `不能经它授出跨机会话：${grants.reason.message}` } };
    if (entries.status === 'rejected') return { problem: { memberId: m.id, message: entries.reason.message } };
    return { targets: pickable(entries.value).map(({ entry, archived }) => ({ kind: entry.kind, id: entry.id, title: entry.spec?.title || entry.status?.title || entry.id, memberId: m.id, ...(archived ? { archived } : {}) })) };
  }));
  return { targets: reads.flatMap(read => read.targets ?? []),
    problems: [...members.filter(m => m.offline && m.loaded !== false).map(m => ({ memberId: m.id, message: offlineError(m).message })), ...reads.flatMap(read => read.problem ?? [])] };
}

/**
 * 预填：按会话目标上明确给的持有机（`memberId`、`owner` 或 `machine`）找成员，不默认取第一台；只有一台时就是它。
 * 写明的持有机不在成员里（如在没装好友插件的 A 上打开网关 B 的单网关页面，成员只有 B）：不要求它装了好友插件，经空间机器目录找到它、
 * 核对目录里它确实持有这条会话记录，给一台没装好友插件的成员（`{ id, name, offline, loaded: false }`，页面把它补进成员）；
 * 它的 coda/resource-grant@1 由表单的核对（checkHeld）与授出直接对它读写。给 `{ member, target }`，找不到持有机时 member 为 null。
 */
export async function locate(members, target, coda) {
  const id = target?.memberId ?? target?.owner ?? target?.machine;
  const member = memberById(members, id) ?? (id === undefined && members.length === 1 ? members[0] : await outsideHolder(coda, id, target));
  return { member: member ?? null, target: target ? { kind: target.kind, id: target.id, ...(target.title ? { title: target.title } : {}) } : null };
}
async function outsideHolder(coda, id, target) {
  if (typeof id !== 'string' || !SESSION_KINDS.includes(target.kind)) return null;
  const [machines, entries] = await Promise.all([coda.list(MACHINE), coda.list(target.kind)]);
  const machine = machines.find(one => sameId(one.id, id));
  if (!machine || !entries.some(entry => entry.id === target.id && sameId(entry.owner, machine.id))) return null;
  return { id: machine.id, name: machine.spec?.name || machine.id, offline: machine.status?.offline === true, loaded: false };
}

/** 可授 v2 会话只读的好友根身份：只认全空间个人好友（经个人证书认证）的 rootAuthor，裸机器绑定、待互认的给 null。 */
export const personRoot = friend => (friend?.identityKind === 'person' && isAuthor(friend.rootAuthor) ? friend.rootAuthor : null);

const memberOf = (members, member) => (typeof member === 'string' ? memberById(members, member) : member);
// 同一（持有机, 会话, 好友根身份）的授出排成一条队：后到的等前一笔落定，再按持有机上的现状复用或签发。
const granting = new Map();
function serialized(key, work) {
  const run = (granting.get(key) ?? Promise.resolve()).then(work);
  const tail = run.then(() => {}, () => {});
  granting.set(key, tail);
  tail.then(() => { if (granting.get(key) === tail) granting.delete(key); });
  return run;
}
/** 持有机 `holder` 上此刻有效的会话只读授权（翻页读全）；读不到照常抛错。 */
export const activeGrants = (coda, holder) => sessionGrants(coda, holder, { state: 'active' });
/** 根身份 `root` 此刻在持有机 `holder` 上对这个会话（`{ kind, id }`）的有效只读授权，没有给 null；读不到照常抛错。 */
export async function liveGrant(coda, holder, { kind, id }, root) {
  const [held] = await sessionGrants(coda, holder, { resource: { kind, id }, subject: { kind: 'rootAuthor', key: root }, state: 'active' });
  return held ?? null;
}
// 在线的哪台网关发过这份授权的发现通知（各台 sessions.list 的 announced），没有给 null。
async function announcedOn(members, ask, grant) {
  const reads = await each(members.filter(m => !m.offline), ask, 'sessions.list', 'sessions');
  return Object.entries(reads).find(([, read]) => read.sessions?.announced?.some(one => one.holder === grant.resource.holder && one.grantId === grant.grantId))?.[0] ?? null;
}

/**
 * 经己方一台在线网关发 v2 发现通知：按 selectGatewayChannel 排好的（在线、个人证书）通道所在的各台依次试，发出去的那台给回它的 ID。
 * 一台都没发出去（授权照样已在持有机生效）：没有可用网关、或试过的各台都明确拒发（`refused`，effects none）给 null（确实没发）；
 * 有一台没收到回执（超时、网络错误，发没发出去不知道）给 undefined（结果未知）。`grant` 是持有机给的授权。
 */
export async function announce({ members, friend, grant, title }, ask) {
  const { channel, fallbacks } = selectGatewayChannel(friend);
  let unknown = false;
  for (const one of channel ? [channel, ...fallbacks] : []) {
    const gateway = memberById(members, one.memberId);
    try {
      await ask(gateway, 'sessions.announce', { grantId: grant.grantId, holder: grant.resource.holder, friend: grant.subject.key,
        target: { kind: grant.resource.kind, id: grant.resource.id, title: title || grant.resource.id } });
      return gateway.id;
    } catch (error) { if (!error.refused) unknown = true; }
  }
  return unknown ? undefined : null;
}

/**
 * 授出（v2）：在持有机 `member`（或其 ID，此时给 `members`）的 coda/resource-grant@1 上 issue，再发现通知；`friend` 须是全空间个人好友。
 * 同一（持有机, 会话, 好友根身份）串行：A 上已有这份有效授权就复用它（`reused: true`，在线网关都没发过通知才补发），不再签第二份。
 * 给回持有机的授权，另带发通知的网关 `announcedBy`（确实没发出去为 null，结果未知为 undefined，见 announce）。读不到 A 上的现状时什么也没写，按拒绝给出。
 * 签发后按授权号读 A 上它此刻的状态（get）：已撤或已过期（重试拿回的是早先签发、之后被撤的那份）给回此刻的状态、不发通知（`announcedBy` 为 null）；
 * 读不到就不发通知，`announcedBy` 为 undefined（发现状态未确认）。
 */
export async function grant({ member, members = [], friend, target, requestId }, ask, coda) {
  const at = memberOf(members, member);
  if (!at) throw refusal('找不到会话所在的电脑', 'not_found');
  const root = personRoot(friend);
  if (!root) throw refusal(PERSON_REQUIRED, 'invalid_input');
  return serialized([at.id, target.kind, target.id, root].join('\u0000'), async () => {
    const held = await liveGrant(coda, at.id, target, root).catch(error => { throw failure(error, { refused: true }); });
    if (held) return { ...held, reused: true, announcedBy: await announcedOn(members, ask, held) ?? await announce({ members, friend, grant: held, title: target.title }, ask) };
    const issued = await write(coda, at.id, 'issue', { resource: { kind: target.kind, id: target.id, holder: at.id }, subject: { kind: 'rootAuthor', key: root }, capability: CAPABILITY }, requestId);
    // 回执丢了、凭原 requestId 重试拿回的是首次签发的结果，其间可能已在 A 上被撤：发通知前按授权号向 A 核对它此刻的状态，
    // 确认仍有效才发；已撤、已过期的不发（null），核对不了的也不发、发现状态记为未确认（undefined）。
    const now = await coda.query(book(at.id), 'get', { grantId: issued.grantId }).catch(() => null);
    if (now?.state !== 'active') return now ? { ...now, announcedBy: null } : { ...issued, announcedBy: undefined };
    return { ...issued, announcedBy: await announce({ members, friend, grant: issued, title: target.title }, ask) };
  });
}

/**
 * 撤销：交给统一资源行的 revokeTargetMachine。v2（给了 `grant`，即那一行的 raw）只发给持有机 A，A 答已撤即生效
 * （发现通知的撤回不在这里：撤销确认生效后由页面统一调 retract，直接答了与查回确认走同一处）。v1 交给签发它的那台。
 */
export async function revoke({ member, members = [], id, grant: held, requestId }, ask, coda) {
  const at = memberOf(members, member);
  if (!at) throw refusal('找不到签发这份授权的电脑', 'not_found');
  if (!held) return ask(at, 'sessions.revoke', { id, ...(requestId ? { requestId } : {}) });
  return write(coda, at.id, 'revoke', { grantId: held.grantId }, requestId);
}

/**
 * v2 撤销确认生效之后（A 直接答已撤，或凭原 requestId 查回确认）：让发过通知的各台网关（`grant.noticeGateways` 里此刻在线的）逐台尽力撤回，
 * 不等它们、失败也不影响 A 上的结果；哪台撤回成了就 `onRetracted(它的 ID)`。
 */
export function retract({ members, grant, onRetracted = () => {} }, ask) {
  for (const gateway of (grant.noticeGateways ?? []).map(gatewayId => memberById(members, gatewayId)))
    if (gateway && !gateway.offline) ask(gateway, 'sessions.unannounce', { grantId: grant.grantId }).then(() => onRetracted(gateway.id), () => {});
}

/**
 * 查回带 requestId 的写：问原来写的那台。v2 凭原 requestId 只读查持有机的 lookup-request（不看保留窗口）：
 * 命中给 `{ status: 'found', operation, outcome }`（持有机记的是拒绝时给 `error`），查无给 not-found，持有机不可达照常抛错（仍待确认）。
 */
export async function lookup({ member, members = [], requestId, v2 = false }, ask, coda) {
  const at = memberOf(members, member);
  if (!at) throw Object.assign(new Error('找不到原来写入的电脑'), { code: 'not_found' });
  if (!v2) return ask(at, 'sessions.lookup', { requestId });
  const found = await coda.query(book(at.id), 'lookup-request', { requestId });
  if (found?.status !== 'found') return found;
  return found.outcome.error ? { status: 'found', operation: found.operation, error: found.outcome.error } : { status: 'found', operation: found.operation, outcome: found.outcome.result };
}

/**
 * 打开收到的会话：在接收它的那台上打开。`entry` 是统一资源行（type session、direction in；几台都收到的，选一条在线的接入路由）
 * 或 sessions.list 的 received 一条加 `memberId`；v2 的发 v2 定位符。
 */
export function open(entry, openUrl) {
  const route = entry.receiveRoutes?.find(one => !one.offline) ?? entry.receiveRoutes?.[0];
  const raw = route?.raw ?? entry.raw ?? entry, memberId = route?.memberId ?? entry.memberId;
  return openUrl(raw.v === 2 ? grantLocator({ grantId: raw.id, issuerRoot: raw.from, holder: raw.holder, kind: raw.target.kind, session: raw.target.id })
    : sessionLocator(raw.id, raw.from), memberId);
}

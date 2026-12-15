// 好友页的统一资源授权投影（纯函数，不碰页面与 Coda API；页面与单测都加载它）。
// 把各成员机读到的 grants.list / proxies.list（远程执行）、agents.list / borrowed.list / packets.list（Agent，含红包）、sessions.list 与持有机上
// coda/resource-grant@1 的会话授权（会话，见 session-adapter.mjs）与模型授权、models.list 的发现通知（模型，见 model-adapter.mjs）
// 投成「好友 → 方向（out 我授给 TA / in TA 授给我）→ 资源类型（session / agent / exec / model）→ 统一资源行」。好友取 Piece 1 的全空间好友读模型
// （lib/view-members.mjs 的 spaceFriends）：按接入那条授权的成员机与通道归入对应好友，归不进去的按那台机器单独成条，绝不跨机并入个人好友。
// 另有带 requestId 的写的恢复状态机：结果不明的写在重试窗口内只许按原路径、原 requestId 自动重写；查回（*.lookup）不看窗口，
// found → 终态，not-found → unconfirmed（结果无法确认，停止自动重发），传输或离线错误 → 仍是 pending（结果待确认，留着原 requestId 再查）。
// 重写到正本时已超窗（request_expired）不是拒绝：首发可能早已落盘，停止重写、留着原 requestId 只读查回。
import { shortAuthor } from 'coda-view://lib/v1/accord.js';
import { REQUEST_WINDOW_MS } from '../lib/request-log.mjs';
import { MODEL_APIS, hostAnnounces } from './model-adapter.mjs';

export { REQUEST_WINDOW_MS };
export const TYPES = Object.freeze(['session', 'agent', 'exec', 'model']);
// unavailable：远程执行停用（目标关了、不在了、读不出本机身份，收到的那边没开）；catalog_pending：Agent 授权已落盘、目录还没发布出去（照样能撤、能改名）；
// exhausted / paused_audit：授出的红包份额已用完、因待核算暂停；target_unreachable：网关读不到远程执行目标（持有机可能在线，不是持有机离线）；
// sign_unavailable：收到的远程执行在本机没有可用的签名证书（本机的问题，不是网关不可达）。
export const STATUSES = Object.freeze(['active', 'holder_offline', 'gateway_unreachable', 'target_unreachable', 'sign_unavailable', 'unavailable', 'catalog_pending', 'exhausted', 'paused_audit',
  'pending', 'unconfirmed', 'revoked', 'expired']);
export const REQUEST_LABELS = Object.freeze({ pending: '结果待确认', unconfirmed: '结果无法确认' });

const failed = value => value instanceof Error || (value !== null && typeof value === 'object' && value.error !== undefined);
const memberById = (members, id) => (typeof id === 'string' ? members.find(m => m.id.toLowerCase() === id.toLowerCase()) : undefined);

// ---- 好友归属 ----

/** 这台成员机上这个通道节点所属的全空间好友（spaceFriends 的一条）；没有是 null。 */
export const friendByChannel = (friends, memberId, node) => friends.find(f => f.connections.some(c => c.memberId === memberId && c.node === node)) ?? null;

// 成员机上按作者（或机器钥匙）找通道，再归入好友。
function friendOnMember(friends, member, { author, machine }) {
  const channel = member?.friends?.find(f => (author && f.author === author) || (machine && f.machine === machine));
  return channel ? friendByChannel(friends, member.id, channel.node) : null;
}

// 只能按单机归属的（裸机器旧授权、找不到通道的）：沿用 spaceFriends 里同一台、同一作者的那条，没有就合成一条。
function machineFriend(friends, memberId, author) {
  const key = `${memberId}:a:${author}`;
  return friends.find(f => f.key === key) ?? { key, identityKind: 'machine', rootAuthor: null, author, memberId, title: shortAuthor(author), connections: [], online: false, removal: [] };
}

const identityOf = friend => (friend.identityKind === 'person' ? { identityKind: 'person', subjectKey: friend.rootAuthor } : { identityKind: 'machine', subjectKey: friend.key });

// ---- 行 ----

// 收到的行另带接入路由：`receiveRoutes` 是收到它的各台成员机（`memberId`、`offline`、`status`、`actions`、`originNote`、那台读到的原样 `raw`），
// `gatewayMachines` 是它们的 ID；几台收到同一份授权的合成一行（见 mergeReceived），行的状态、动作、`gatewayMachine` 与说明取自选出的主路由。
// `key` 默认按（类型, 方向, 持有机或网关, 授权号）。
function row({ type, direction, grantId, resource, gatewayMachine, revokeTargetMachine, friend, scopeSummary, status, originNote, actions, raw, member, key }) {
  return { key: key ?? `${type}:${direction}:${resource.holder ?? gatewayMachine}:${grantId}`, type, direction, grantId, resource, gatewayMachine, revokeTargetMachine,
    ...identityOf(friend), friendKey: friend.key, scopeSummary, status, originNote, actions, raw,
    ...(direction === 'in' ? { gatewayMachines: [member.id], receiveRoutes: [{ memberId: member.id, offline: member.offline === true, status, actions, originNote, scopeSummary, raw }] } : {}) };
}

// 主路由的优先级：越能用越靠前；同级保留先来的那条。
const ROUTE_RANK = { active: 0, pending: 1, unconfirmed: 1, holder_offline: 2, unavailable: 2, gateway_unreachable: 3, sign_unavailable: 3, revoked: 4, expired: 4 };
const rankOf = route => ROUTE_RANK[route.status] ?? 4;

// 同一份收到的授权（行键相同）并成一行：路由收齐，按 ROUTE_RANK 选主路由，行的状态、动作、gatewayMachine、说明、范围摘要与 raw 都取自它
// （摘要与 raw 同出一条路由，成员遍历顺序不同，行与详情的范围也一样）；
// 有一台认得出是个人好友就归个人好友。
function mergeReceived(into, one) {
  into.receiveRoutes.push(...one.receiveRoutes);
  into.gatewayMachines.push(...one.gatewayMachines);
  const main = into.receiveRoutes.reduce((best, route) => (rankOf(route) < rankOf(best) ? route : best));
  Object.assign(into, { status: main.status, actions: main.actions, gatewayMachine: main.memberId, originNote: main.originNote, scopeSummary: main.scopeSummary, raw: main.raw });
  if (into.identityKind !== 'person' && one.identityKind === 'person')
    Object.assign(into, { identityKind: one.identityKind, subjectKey: one.subjectKey, friendKey: one.friendKey });
}
const liveActions = (status, more = []) => (['revoked', 'expired', 'pending', 'unconfirmed'].includes(status) ? [] : ['revoke', ...more]);
const offline = (members, id) => memberById(members, id)?.offline === true;
const execScope = restrict => (restrict ? `仅限目录：${(restrict.dirs ?? []).map(d => d.path).join('、')}` : '整台机器');

// 本机的机器钥匙变了、好友换了签名身份：授权已失效（不可用、不能改范围），与撤了的一样处理。
// 目标关了、不在了、读不出本机身份：停用（不是可用）。目标离线是持有机离线；网关读不到目标（如网关缺远程执行协议）另成一态，不说成持有机离线。
const EXEC_STATUS = { target_offline: 'holder_offline', target_unreachable: 'target_unreachable', target_off: 'unavailable', target_missing: 'unavailable', no_identity: 'unavailable',
  revoking: 'pending', machine_changed: 'revoked', grantee_changed: 'revoked' };
// 收到的：TA 那边没开远程执行是停用，不是持有机离线；本机没有可用的签名证书是本机签名不可用，不是网关不可达。
const PROXY_STATUS = { available: 'active', missing: 'revoked', author: 'revoked', off: 'unavailable', channel: 'gateway_unreachable', sign: 'sign_unavailable' };

// 远程执行授出：正本在网关机（读到它的成员机 B），撤权只能交给 B；目标实际所在的持有机是 target.owner。
// 个人好友（granteePerson 为 true）才归入全空间个人好友；false 或证实不了的 null 一律按 B 单机归属。
export function execGrantFriend(member, grant, friends) {
  const person = grant.granteePerson === true ? friendOnMember(friends, member, { author: grant.friend }) : null;
  return person?.identityKind === 'person' ? person : machineFriend(friends, member.id, grant.friend);
}

function execOut(member, grant, friends, members) {
  const friend = execGrantFriend(member, grant, friends);
  const status = grant.revokedAt !== undefined && grant.status !== 'revoking' ? 'revoked' : member.offline ? 'gateway_unreachable' : EXEC_STATUS[grant.status] ?? 'active';
  const holder = grant.target.owner ?? member.id;
  return row({ type: 'exec', direction: 'out', grantId: grant.grant, friend, status,
    resource: { kind: grant.target.kind, id: grant.target.id, name: grant.target.name ?? null, holder },
    gatewayMachine: member.id, revokeTargetMachine: member.id,
    scopeSummary: execScope(grant.restrict),
    originNote: holder === member.id ? `单机签发：授权正本在 ${member.name}` : `网关正本：经 ${member.name} 授出 ${memberById(members, holder)?.name ?? holder} 上的远程执行，撤权由 ${member.name} 办理`,
    actions: liveActions(status, ['restrict']), raw: grant });
}

export const UNSYNCED_SCOPE = '权限范围尚未同步（待连接同步后确认）';
/** 收到的远程执行的范围摘要：读回了授权记录才知道是整台机器还是仅限目录；只从本机代理记录读回的（`scope: 'unsynced'`）范围未知。 */
export const proxyScope = proxy => (proxy.scope === 'unsynced' ? UNSYNCED_SCOPE : execScope(proxy.restrict));

function execIn(member, proxy, friends) {
  const friend = friendOnMember(friends, member, { machine: proxy.holder }) ?? machineFriend(friends, member.id, proxy.ownerAuthor ?? proxy.holder);
  const status = member.offline ? 'gateway_unreachable' : PROXY_STATUS[proxy.status] ?? 'pending';
  return row({ type: 'exec', direction: 'in', grantId: proxy.grant, friend, status,
    resource: { kind: 'remote-exec/machine@1', id: proxy.key, name: proxy.name ?? null, holder: proxy.holder },
    gatewayMachine: member.id, revokeTargetMachine: null, scopeSummary: proxyScope(proxy),
    originNote: `好友授给 ${member.name}`, actions: ['details'], raw: proxy, member });
}

// Agent 授出：正本在持有机（行的 holder），任一成员机读到的都交给持有机撤；读到它的成员机是网关。
function agentOut(member, grant, friends, members) {
  const holderMember = memberById(members, grant.holder) ?? member;
  const subject = grant.subject ?? (grant.machine ? { kind: 'machine', key: grant.machine } : null);
  const found = subject?.kind === 'rootAuthor' ? friends.find(f => f.identityKind === 'person' && f.rootAuthor === subject.key)
    : friendOnMember(friends, holderMember, { machine: subject?.key });
  const friend = found ?? (subject?.kind === 'rootAuthor' ? { key: `person:${subject.key}`, identityKind: 'person', rootAuthor: subject.key, title: shortAuthor(subject.key), connections: [], online: false, removal: [] }
    : machineFriend(friends, holderMember.id, subject?.key ?? ''));
  const packet = grant.kind === 'packet' ? grant.packet : null;
  // 红包先看它自己的状态：过期的红包授权正本也补了 revokedAt，那不是撤权；用完、待核算暂停的不说可用。
  const status = packet?.status === 'expired' ? 'expired' : grant.revokedAt !== undefined || grant.status === 'revoked' || packet?.status === 'revoked' ? 'revoked'
    : offline(members, grant.holder) ? 'holder_offline' : member.offline ? 'gateway_unreachable'
      : ['exhausted', 'paused_audit'].includes(packet?.status) ? packet.status : grant.status === 'catalog_pending' ? 'catalog_pending' : 'active';
  return row({ type: 'agent', direction: 'out', grantId: grant.grant, friend, status,
    resource: { kind: 'coda/agent@1', id: grant.agent, name: grant.label || null, holder: grant.holder ?? member.id },
    gatewayMachine: member.id, revokeTargetMachine: grant.holder ?? member.id,
    scopeSummary: packet ? '红包' : grant.quota ? `限额 ${grant.quota.limit} 轮` : '不限额',
    originNote: `正本在持有机 ${holderMember.name}`, actions: packet ? [] : liveActions(status, ['edit']), raw: grant });
}

// 红包里已领的一份（agents.list 没列出时补上）：正本在发包的成员机。
function packetGrant(member, packet, grant, friends, members) {
  return agentOut(member, { grant: grant.grantId, agent: packet.sourceId, label: packet.agentName, holder: member.id, kind: 'packet',
    subject: { kind: 'rootAuthor', key: grant.granteeRoot }, packet: { packetId: packet.packetId, status: grant.status }, status: grant.status }, friends, members);
}

function agentIn(member, target, friends) {
  const channelFriend = target.channel ? friendByChannel(friends, member.id, target.channel) : null;
  const friend = channelFriend ?? friendOnMember(friends, member, { author: target.friend }) ?? friendOnMember(friends, member, { machine: target.friend })
    ?? machineFriend(friends, member.id, target.friend);
  const status = target.packet?.status === 'expired' ? 'expired' : target.state === 'denied' ? 'revoked' : member.offline ? 'gateway_unreachable'
    : target.available === false ? 'holder_offline' : 'active';
  // 持有机是实际出借机（托管出借时不是接入的那位好友的机器）；旧目录没带的退回接入通道对面那台。
  const holder = target.lender?.machine ?? target.gateway?.machine ?? null;
  return row({ type: 'agent', direction: 'in', grantId: target.grant, friend, status,
    resource: { kind: 'coda/agent@1', id: target.targetId, name: target.label ?? null, holder, ...(target.gateway ? { via: target.gateway.machine } : {}) },
    gatewayMachine: member.id, revokeTargetMachine: null, scopeSummary: target.grantKind === 'packet' ? '红包' : '借用',
    originNote: `好友借给 ${member.name}`, actions: [], raw: target, member });
}

// 会话授出（v2）：正本在持有机 `member`（读到 coda/resource-grant@1 的就是它自己，可以没装好友插件），撤权只发给它，网关全离线也能撤。
// `notice` 是这次读到发过发现通知的各台（`{ memberIds, target }`）；`gateways` 是已确认发过它的各台网关（trackNotices 跨刷新留着的，
// 含这次超时、截断没读到的），记在 raw.noticeGateways，撤权时逐台撤回。
// 这次看不到通知的从不算可用（同步已确认），一律是发现同步待补（catalog_pending，照样能撤、能补发）：
// `missing` 为真（此刻各台的通知读得全却没有，或这一页明确没发出去）是确实没发（raw.discovery 'missing'），否则是有网关读不到或只读到截断的一页、确认不了（'unknown'）。
// 会话名依次取授权上带的标题、通知里的标题、持有机上那条会话记录的标题（`title`，网关离线、还没有通知标题时也有名字）。
function sessionGrantOut(member, grant, friends, members, notice, missing, title, gateways) {
  const key = grant.subject.key;
  const friend = friends.find(f => f.identityKind === 'person' && f.rootAuthor === key)
    ?? { key: `person:${key}`, identityKind: 'person', rootAuthor: key, title: shortAuthor(key), connections: [], online: false, removal: [] };
  const status = grant.state === 'revoked' ? 'revoked' : grant.state === 'expired' ? 'expired' : member.offline ? 'holder_offline' : notice ? 'active' : 'catalog_pending';
  const via = notice ? `，经 ${notice.memberIds.map(id => memberById(members, id)?.name ?? id).join('、')} 通知 TA`
    : status === 'catalog_pending' ? (missing ? '，发现通知待补发' : '，发现通知是否已发出未确认（有网关读不到）') : '';
  return row({ type: 'session', direction: 'out', grantId: grant.grantId, friend, status,
    resource: { kind: grant.resource.kind, id: grant.resource.id, name: grant.display?.resourceTitle ?? notice?.target?.title ?? title ?? null, holder: member.id },
    gatewayMachine: notice?.memberIds[0] ?? member.id, revokeTargetMachine: member.id, scopeSummary: '只读', originNote: `正本在持有机 ${member.name}${via}`,
    actions: liveActions(status, status === 'catalog_pending' ? ['announce'] : []),
    raw: { ...grant, v: 2, ...(gateways.length ? { noticeGateways: gateways } : {}), ...(notice ? {} : { discovery: missing ? 'missing' : 'unknown' }) } });
}

// 模型授出：正本在服务所在的持有机 `member`（读到 coda/resource-grant@1 的就是它），撤权只发给它。`noticeBy` 是这次读到发过发现通知的各台，
// 没读到的是发现同步待补（catalog_pending，照样能撤、能补发；`raw.discovery` 说是确实没发 'missing' 还是有网关读不到 'unknown'）；
// 原生服务授权由持有机的宿主自动发通知（hostAnnounces）的不在此列：一律可用，不标待补、不能补发。
// `stale`：持有机这次读不到（整台，或只是这种资源），这是页面留着的上次已知的授权：没撤、没过期的按持有机离线、状态待核实（`raw.stale`）。
// 原生服务的授权可改型号范围（restrict，经持有机的 update-scope）；型号范围在 `raw.conditions`。读出来不带 conditions 的是 Level 79 持有机上的授权：
// 等同全部型号，改不了范围（Level 80 把不带的旧授权读作 {}）。
function modelGrantOut(member, grant, friends, members, noticeBy, known, title, stale) {
  const key = grant.subject.key;
  const friend = friends.find(f => f.identityKind === 'person' && f.rootAuthor === key)
    ?? { key: `person:${key}`, identityKind: 'person', rootAuthor: key, title: shortAuthor(key), connections: [], online: false, removal: [] };
  // 宿主自动发通知的（Level 80 起的原生服务授权）：不看页面发的 v2 通知，没有发现同步待补，也没有补发。
  const byHost = hostAnnounces(grant);
  const status = grant.state === 'revoked' ? 'revoked' : grant.state === 'expired' ? 'expired' : member.offline || stale ? 'holder_offline' : noticeBy.length || byHost ? 'active' : 'catalog_pending';
  const via = byHost ? '，好友的 Coda 升级后会在模型服务列表里直接看到' : noticeBy.length ? `，经 ${noticeBy.map(id => memberById(members, id)?.name ?? id).join('、')} 通知 TA` : status === 'catalog_pending' ? '，发现通知待补发' : '';
  return row({ type: 'model', direction: 'out', grantId: grant.grantId, friend, status,
    resource: { kind: grant.resource.kind, id: grant.resource.id, name: grant.display?.resourceTitle ?? title ?? null, holder: member.id },
    gatewayMachine: noticeBy[0] ?? member.id, revokeTargetMachine: member.id, scopeSummary: '调用模型', originNote: `正本在持有机 ${member.name}${via}`,
    actions: liveActions(status, [...status === 'catalog_pending' ? ['announce'] : [], ...MODEL_APIS.includes(grant.resource.kind) && grant.conditions !== undefined ? ['restrict'] : []]),
    raw: { ...grant, ...(noticeBy.length || byHost ? {} : { discovery: known ? 'missing' : 'unknown' }), ...(stale ? { stale: true } : {}) } });
}

// 模型收到：好友网关发来的发现通知（models.list 的 received，签名机器已核对属于签发人根身份，字段已规范化成 v2），按（签发人根身份, 授权号）成行。
function modelIn(member, notice, friends) {
  const friend = friendByChannel(friends, member.id, notice.channel?.node) ?? machineFriend(friends, member.id, notice.from);
  return row({ type: 'model', direction: 'in', grantId: notice.grantId, friend, status: member.offline ? 'gateway_unreachable' : 'active',
    resource: { kind: notice.target.kind, id: notice.target.id, name: notice.displayName, holder: notice.target.holder },
    gatewayMachine: member.id, revokeTargetMachine: null, scopeSummary: '调用模型',
    originNote: `好友分享给 ${member.name}（签发人 ${shortAuthor(notice.from)}，正本在 TA 的持有机上）`, actions: [], raw: notice, member, key: `model:in:${notice.from}:${notice.grantId}` });
}

// 会话授出（v1）：历史上由持有会话的那台单机签发，正本、撤权都在它。
function sessionOut(member, grant, friends) {
  const found = friendOnMember(friends, member, { author: grant.to });
  const friend = found ?? machineFriend(friends, member.id, grant.to);
  const status = member.offline ? 'holder_offline' : grant.state === 'revoked' ? 'revoked' : 'active';
  return row({ type: 'session', direction: 'out', grantId: grant.id, friend, status,
    resource: { kind: grant.target?.kind ?? null, id: grant.target?.id ?? null, name: grant.target?.title ?? null, holder: member.id },
    gatewayMachine: member.id, revokeTargetMachine: member.id, scopeSummary: '只读', originNote: `单机签发：由 ${member.name} 签发`,
    actions: liveActions(status), raw: grant });
}

// 会话收到：按接收机上那条已互认通道认人；通道归得进个人好友的才归入，否则按接收机单机归属。
// v2（`v: 2`，`from` 是签发人根身份、`holder` 是持有机）按（签发人根身份, 授权号）成行，几台接收网关收到同一份并成一行。
function sessionIn(member, grant, friends) {
  const friend = friendByChannel(friends, member.id, grant.channel?.node) ?? machineFriend(friends, member.id, grant.from), v2 = grant.v === 2;
  return row({ type: 'session', direction: 'in', grantId: grant.id, friend, status: member.offline ? 'gateway_unreachable' : 'active',
    resource: { kind: grant.target?.kind ?? null, id: grant.target?.id ?? null, name: grant.target?.title ?? null, holder: v2 ? grant.holder : grant.from },
    gatewayMachine: member.id, revokeTargetMachine: null, scopeSummary: '只读',
    originNote: v2 ? `好友分享给 ${member.name}（签发人 ${shortAuthor(grant.from)}，正本在 TA 的持有机上）` : `好友分享给 ${member.name}（签发机 ${shortAuthor(grant.from)}）`,
    actions: member.offline ? [] : ['open'], raw: grant, member, ...(v2 ? { key: `session:in:${grant.from}:${grant.id}` } : {}) });
}

// ---- 投影 ----

/**
 * `members`：页面的成员（view-members）；`friends`：spaceFriends(members)；`reads`：成员 ID → `{ grants, proxies, agents, borrowed, sessions, packets, resourceGrants, models, modelGrants }`，
 * 各项是那台对应读操作的原样回答（`resourceGrants` 是它 coda/resource-grant@1 上的会话授权 `{ grants, titles }`，`titles` 是它自己的会话记录标题，
 * 键 `种类\u0000会话 ID`），读失败的给 Error 或 `{ error }`，没读的省略。`requests`：startPendingRequest 起的、还没落到终态的写（显示为占位行）。
 * `unsettled`：撤销还没结案的那几行（页面提交撤销时记下的行）：这次没投出同键的行（持有机离线、读不到）就照原样补上，「撤销待确认」与查回不随读取失败消失。
 * `unannounced`：这一页明确没发出发现通知的跨机会话授权（`持有机\u0000授权号`，回执丢了、结果未知的不在内），网关离线、列表读不全时也按确实没发标出。
 * `noticeGateways`：已确认发过各份发现通知的网关（见 trackNotices，页面跨刷新留着的），不给就按这次的 `reads` 算。
 * 返回 `{ friends: [{ key, friend, nativeNotices, out: { session, agent, exec, model }, in: { session, agent, exec, model } }], issuances, problems, truncated, modelsUnread }`：
 * `nativeNotices` 是这位好友发来过原生接口的旧 v2 通知（不列成行，页面写一行说明）；
 * `modelsUnread` 是有装了好友插件的电脑的 models.list 读失败或只读到截断的一页（收到的模型分享可能没列全）；
 * Agent 行按 `{ holder, grant }` 跨机去重；红包已领的授权与 Agent 行按 grantId 去重，红包本身（发放记录）在 `issuances`；
 * 读失败或持有机离线读不到的（agents.list 的 memberErrors）在 `problems`。
 */
export function projectResources({ members, friends, reads = {}, requests = [], unsettled = [], unannounced = new Set(), noticeGateways = trackNotices(new Map(), members, reads) }) {
  const rows = [], problems = [], issuances = [], agentKeys = new Set(), agentGrants = new Set();
  let truncated = false;
  const read = (member, name) => {
    const value = reads[member.id]?.[name];
    if (value === undefined) return null;
    if (failed(value)) {
      const error = value instanceof Error ? value : value.error;
      problems.push({ memberId: member.id, source: name, code: error?.code ?? value.code ?? (member.offline ? 'peer_offline' : 'read_failed'), message: error?.message ?? String(error) });
      return null;
    }
    return value;
  };
  // 收到的行按行键合并：几台收到同一份授权只出一行，路由收齐。
  const received = new Map();
  const receive = one => {
    if (received.has(one.key)) return mergeReceived(received.get(one.key), one);
    received.set(one.key, one);
    rows.push(one);
  };
  // v2 会话授出先收（与 v1 同键的只留 v2）：发现通知取各台 sessions.list 报的 announced，同一份授权几台网关都发过的全记下；
  // 装了好友插件的有一台没读到、或读到的是截断的（truncated）一页，就说不准哪份还没通知。每份独立的授权号各成一行，同一会话授给同一位好友的几份也各列各的。
  const notices = new Map(), sessionKeys = new Set();
  let noticesKnown = true;
  for (const member of members.filter(m => m.loaded !== false)) {
    const value = reads[member.id]?.sessions;
    if (value === undefined || failed(value)) { noticesKnown = false; continue; }
    if (value.truncated) noticesKnown = false;
    for (const one of value.announced ?? []) {
      const key = `${one.holder}\u0000${one.grantId}`, notice = notices.get(key) ?? { memberIds: [], target: one.target };
      notice.memberIds.push(member.id);
      notices.set(key, notice);
    }
  }
  for (const member of members) {
    const book = read(member, 'resourceGrants');
    for (const grant of book?.grants ?? []) {
      const key = `${grant.resource.holder}\u0000${grant.grantId}`;
      const one = sessionGrantOut(member, grant, friends, members, notices.get(key), noticesKnown || unannounced.has(key), book.titles?.[`${grant.resource.kind}\u0000${grant.resource.id}`],
        [...noticeGateways.get(key) ?? []]);
      sessionKeys.add(one.key);
      rows.push(one);
    }
  }
  // 模型授出：发现通知取各台 models.list 的 announced（同一份几台都发过的全记下）；有一台没读到或读到截断的一页就说不准哪份还没通知。
  const modelNotices = new Map(), nativeNotices = new Set();
  let modelNoticesKnown = true, modelsUnread = false;
  for (const member of members.filter(m => m.loaded !== false)) {
    const value = reads[member.id]?.models;
    if (value === undefined || failed(value)) { modelNoticesKnown = false; modelsUnread ||= value !== undefined; continue; }
    if (value.truncated) { modelNoticesKnown = false; modelsUnread = true; }
    for (const one of value.announced ?? []) {
      const key = `${one.target.holder}\u0000${one.grantId}`;
      modelNotices.set(key, [...modelNotices.get(key) ?? [], member.id]);
    }
    // 原生接口的旧 v2 通知不再列为可用来源（宿主直接把服务挂进模型服务列表），只记下这位好友有，页面写一行说明。
    for (const one of value.received ?? []) {
      const entry = modelIn(member, one, friends);
      if (MODEL_APIS.includes(one.target.kind)) nativeNotices.add(entry.friendKey); else receive(entry);
    }
  }
  for (const member of members) {
    const book = read(member, 'modelGrants');
    // 只有几种资源没读成（book.unread）：照读成的列，没读成的按那台的读取故障报。
    for (const one of book?.unread ?? []) problems.push({ memberId: member.id, source: 'modelGrants', code: one.error.code ?? 'read_failed', message: one.error.message });
    for (const grant of book?.grants ?? [])
      rows.push(modelGrantOut(member, grant, friends, members, modelNotices.get(`${grant.resource.holder}\u0000${grant.grantId}`) ?? [], modelNoticesKnown, book.titles?.[grant.resource.id],
        book.stale || grant.stale === true));
  }
  const addAgent = (member, grant) => {
    const key = `${grant.holder ?? member.id}/${grant.grant}`;
    if (agentKeys.has(key)) return;
    agentKeys.add(key); agentGrants.add(grant.grant);
    rows.push(agentOut(member, grant, friends, members));
  };
  for (const member of members) {
    const execGrants = read(member, 'grants');
    // 授权表损坏（corrupt 是文件名）：那台已停止准入，读到的不全，按那台的读取故障报，不当成空列表。
    if (execGrants?.corrupt) problems.push({ memberId: member.id, source: 'grants', code: 'corrupt', file: execGrants.corrupt, message: `状态文件 ${execGrants.corrupt} 损坏，已停止准入` });
    for (const grant of execGrants?.grants ?? []) rows.push(execOut(member, grant, friends, members));
    for (const proxy of read(member, 'proxies') ?? []) receive(execIn(member, proxy, friends));
    const sessions = read(member, 'sessions');
    if (sessions?.truncated) truncated = true;
    for (const grant of sessions?.granted ?? []) { const one = sessionOut(member, grant, friends); if (!sessionKeys.has(one.key)) rows.push(one); }
    for (const grant of sessions?.received ?? []) receive(sessionIn(member, grant, friends));
    for (const target of read(member, 'borrowed')?.targets ?? []) receive(agentIn(member, target, friends));
  }
  // 持有机自己读到的 Agent 授权优先当这一行（网关即持有机），再收别的成员机经好友桥读到的。
  const agentReads = members.map(member => [member, read(member, 'agents')]);
  for (const [member, value] of agentReads) for (const grant of value?.grants ?? []) if ((grant.holder ?? member.id) === member.id) addAgent(member, grant);
  for (const [member, value] of agentReads) {
    for (const grant of value?.grants ?? []) addAgent(member, grant);
    for (const error of value?.memberErrors ?? []) problems.push({ memberId: member.id, source: 'agents', holder: error.holder, code: error.code, message: '' });
  }
  for (const member of members) {
    for (const packet of read(member, 'packets')?.packets ?? []) {
      issuances.push({ memberId: member.id, packetId: packet.packetId, agentName: packet.agentName, shares: packet.shares, remainingShares: packet.remainingShares,
        claimed: (packet.grants ?? []).length, status: packet.status, expiresAt: packet.expiresAt, raw: packet });
      for (const grant of packet.grants ?? []) {
        if (agentGrants.has(grant.grantId)) continue;
        agentGrants.add(grant.grantId); agentKeys.add(`${member.id}/${grant.grantId}`);
        rows.push(packetGrant(member, packet, grant, friends, members));
      }
    }
  }
  for (const request of requests) if (request.state === 'pending' || request.state === 'unconfirmed') rows.push(requestRow(request, friends, members));
  const shown = new Set(rows.map(one => one.key));
  for (const one of unsettled) if (!shown.has(one.key)) rows.push({ ...one });
  return { friends: group(rows, friends, nativeNotices), issuances, problems, truncated, modelsUnread };
}

/**
 * 已确认发过发现通知的网关：`known`（`持有机\u0000授权号` → 网关 ID 的 Set）按这次读到的各台 sessions.list 更新并给回。
 * 列出的加上；读全（没截断）却没列出的拿掉；只读到截断的一页、或这次读不到（超时、离线、出错）的那台，此前确认过的照旧留着，撤权时照样请它撤回。
 */
export function trackNotices(known, members, reads) {
  for (const member of members.filter(m => m.loaded !== false)) {
    const value = reads[member.id]?.sessions;
    if (value === undefined || failed(value)) continue;
    const listed = new Set((value.announced ?? []).map(one => `${one.holder}\u0000${one.grantId}`));
    if (!value.truncated) for (const [key, ids] of known) if (!listed.has(key)) ids.delete(member.id);
    for (const key of listed) known.set(key, (known.get(key) ?? new Set()).add(member.id));
  }
  return known;
}

// 结果不明的写（授出）在它的好友下占一行，状态是 pending / unconfirmed。
function requestRow(request, friends, members) {
  const member = memberById(members, request.member) ?? { id: request.member, name: request.member };
  const friend = friends.find(f => f.key === request.friendKey) ?? machineFriend(friends, member.id, request.friendKey ?? '');
  return row({ type: request.type, direction: 'out', grantId: request.outcome?.grant ?? request.outcome?.id ?? request.outcome?.packetId ?? `request:${request.requestId}`, friend,
    resource: { kind: request.input?.target?.kind ?? null, id: request.input?.target?.id ?? request.input?.agent ?? null, name: null, holder: request.holderMachine ?? member.id },
    gatewayMachine: member.id, revokeTargetMachine: request.holderMachine ?? member.id, scopeSummary: request.type === 'exec' ? execScope(request.input?.restrict) : '', status: request.state,
    originNote: REQUEST_LABELS[request.state], actions: request.state === 'pending' ? ['lookup'] : [], raw: request });
}

function group(rows, friends, nativeNotices) {
  const groups = new Map();
  const empty = () => ({ session: [], agent: [], exec: [], model: [] });
  for (const f of friends) groups.set(f.key, { key: f.key, friend: f, out: empty(), in: empty() });
  for (const key of nativeNotices) if (!groups.has(key)) groups.set(key, { key, friend: null, out: empty(), in: empty() });
  for (const one of rows) {
    if (!groups.has(one.friendKey)) groups.set(one.friendKey, { key: one.friendKey, friend: null, out: empty(), in: empty() });
    groups.get(one.friendKey)[one.direction][one.type].push(one);
  }
  for (const one of groups.values()) one.nativeNotices = nativeNotices.has(one.key);
  for (const one of groups.values()) for (const direction of ['out', 'in']) tagSessions(one[direction].session.filter(r => !r.raw.requestId));
  return [...groups.values()];
}

// 同一好友、同一方向下的会话行：没有标题或与别的行重名的，`tag` 带上会话 ID 的尾号；同一会话有几份授权的再带授权号的尾号。
// 尾号至少 6 位，撞了就加长到各不相同（必要时是整个 ID，这时不带省略号）：行的副标题与撤销据此分得清，网关离线直撤也不会撤错。
const tailLength = ids => {
  const distinct = [...new Set(ids.map(String))], longest = Math.max(...distinct.map(id => id.length));
  let n = 6;
  while (n < longest && new Set(distinct.map(id => id.slice(-n))).size < distinct.length) n++;
  return n;
};
const tailOf = (id, n) => (String(id).length > n ? `…${String(id).slice(-n)}` : String(id));
function tagSessions(rows) {
  const resourceOf = r => `${r.resource.holder}\u0000${r.resource.kind}\u0000${r.resource.id}`;
  const twinsOf = r => rows.filter(one => resourceOf(one) === resourceOf(r));
  const tagged = rows.filter(r => !r.resource.name || rows.filter(one => one.resource.name === r.resource.name).length > 1 || twinsOf(r).length > 1);
  const idLength = tailLength(tagged.map(r => r.resource.id));
  for (const r of tagged) {
    const twins = twinsOf(r);
    r.tag = `会话 ${tailOf(r.resource.id, idLength)}${twins.length > 1 ? ` · 授权 ${tailOf(r.grantId, tailLength(twins.map(one => one.grantId)))}` : ''}`;
  }
}

// ---- 写的恢复状态机 ----

const LOOKUPS = { grants: 'grants.lookup', agents: 'agents.lookup', sessions: 'sessions.lookup', packets: 'packets.lookup' };
/** 写操作对应的只读查回操作（`grants.grant` → `grants.lookup`）。 */
export const lookupOperation = operation => LOOKUPS[String(operation).split('.')[0]] ?? null;

/**
 * 起一笔带 requestId 的写：原路径（`member` 与 `operation`）、原 requestId 与正本持有机 `holderMachine`（Agent 写经网关投到的那台，
 * 写进 `input.holder`）固定下来，之后的自动重写与查回只认它们，不因 Agent 记录此刻的 owner 变了改投别台。
 */
// 没单独给 `holderMachine` 的，从 `input.holder` 取。
export function startPendingRequest({ requestId, operation, member, input = {}, type, friendKey, holderMachine = input.holder }, now) {
  return { requestId, operation, member, input: { ...input, requestId, ...(holderMachine ? { holder: holderMachine } : {}) }, type, friendKey,
    ...(holderMachine ? { holderMachine } : {}), startedAt: now, state: 'pending' };
}

/** 这次自动重写可不可以：只在 pending、窗口内、同一路径、同一 requestId、同一正本持有机。 */
export function canAutoRetryWrite(pending, attempt, now, windowMs = REQUEST_WINDOW_MS) {
  return pending.state === 'pending' && now - pending.startedAt < windowMs && attempt.member === pending.member
    && attempt.operation === pending.operation && attempt.requestId === pending.requestId && (attempt.holderMachine ?? null) === (pending.holderMachine ?? null);
}

/** 查回：问原来那台（`member`）的 `lookupOperation`，Agent 写带上正本持有机让网关转去问它。正本不可达的错误按 reconcilePendingRequest 仍是 pending。 */
export const lookupRequestOf = pending => ({ member: pending.member, operation: lookupOperation(pending.operation),
  input: { requestId: pending.requestId, ...(pending.holderMachine ? { holder: pending.holderMachine } : {}) } });

/** 下一步：窗口内的 pending 可原路重写（'retry-write'），窗口外的、正本已答超窗（`expired`）的只能查回（'lookup'）；其余（终态、unconfirmed）什么也不做（'none'）。 */
export function nextRecoveryStep(pending, now, windowMs = REQUEST_WINDOW_MS) {
  if (pending.state !== 'pending') return 'none';
  return !pending.expired && now - pending.startedAt < windowMs ? 'retry-write' : 'lookup';
}

/**
 * 按一次写或查回的结果推进（纯函数，返回新对象）：
 * - `{ kind: 'write', value }` 或查回 `found` → 'done'（带 `outcome`；查回命中的是正本记下的拒绝 `error` → 'failed'）；`{ kind: 'write', error }` 且 `refused`（明确什么也没写）→ 'failed'，别的写错误仍 pending；
 * - 写错误是 request_expired（正本说这个请求号已超出重试窗口，这次重写没做，首发做没做不知道）→ 仍 pending、记 `expired`，之后只查回；
 * - `{ kind: 'lookup', result: { status: 'not-found' } }` → 'unconfirmed'（结果无法确认），停止自动重发；
 * - `{ kind: 'lookup', error }`（传输或离线）→ 仍 'pending'（结果待确认），原 requestId 不变，恢复后再查。
 */
export function reconcilePendingRequest(pending, event) {
  if (pending.state !== 'pending') return pending;
  if (event.kind === 'write') {
    if (!event.error) return { ...pending, state: 'done', outcome: event.value };
    if (event.error.code === 'request_expired') return { ...pending, expired: true, lastError: event.error.message ?? String(event.error) };
    return event.error.refused ? { ...pending, state: 'failed', error: event.error.message ?? String(event.error) } : { ...pending, lastError: event.error.message ?? String(event.error) };
  }
  if (event.error) return { ...pending, lastError: event.error.message ?? String(event.error) };
  // 正本记下的是那次写被拒绝（coda/resource-grant@1 的 lookup-request 给 error）：明确没成。
  if (event.result?.status === 'found') return event.result.error ? { ...pending, state: 'failed', error: event.result.error.message ?? event.result.error.code }
    : { ...pending, state: 'done', outcome: event.result.outcome };
  // 写入端记了意图、正本还没生效（sessions.lookup 的 pending）：仍待确认。
  if (event.result?.status === 'pending') return pending;
  if (event.result?.status === 'not-found') return { ...pending, state: 'unconfirmed' };
  return pending;
}

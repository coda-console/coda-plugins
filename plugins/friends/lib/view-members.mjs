// 好友页按「视图里的每台电脑」显示数据的纯逻辑：成员列表、目录记录按 owner 对到成员、离线标记、按身份归组、按电脑分节。不碰 Coda 的 Node API；页面和单测都加载它。
// 页面不自己选机器：App 的全局视图里有哪几台，页面就显示哪几台；数据是目录里的 friends/machine@1，没有这条记录的成员（没装插件、旧版）不出节。

import { identityTitles, isAuthor, shortAuthor } from 'coda-view://lib/v1/accord.js';
import { certStateOf, mergeFriendRows, statusOf } from './friends.mjs';

/** 页面上全部成员的本人 author 与全部好友的 author 一起算的展示名（author → 标题）：跨电脑的同昵称同尾号撞号时向左加位。 */
const authorsOf = members => members.flatMap(m => [m.author, ...m.friends.map(friend => friend.author)]);
export const memberTitles = members => identityTitles(authorsOf(members));

/** 视图里的成员（去重、保持 coda.machines 的顺序）。`offline` 由 applyOffline 按机器记录填，读到它的记录之前不算离线。 */
export function listMembers(coda) {
  const list = Array.isArray(coda?.machines) ? coda.machines : [coda?.machine];
  const seen = new Set();
  return list.filter(m => typeof m?.id === 'string' && m.id && !seen.has(m.id) && seen.add(m.id))
    .map(m => ({ id: m.id, name: m.name || m.id, offline: false }));
}

/** 目录条目的 `owner`（机器 ID，不分大小写）对到的成员；不在视图里的机器没有。 */
export const memberOf = (members, owner) => typeof owner === 'string' ? members.find(m => m.id.toLowerCase() === owner.toLowerCase()) : undefined;

/** 把一条 friends/machine@1 条目放进它的成员（成员读到了）；`entry` 为 null 是这条记录没了。 */
export function applyEntry(member, entry) {
  member.entry = entry;
  member.author = entry?.spec?.author ?? null;
  member.friends = entry?.status?.friends ?? [];
  member.loaded = Boolean(entry);
}

/** 按 `coda/machine@1` 的条目（`status.offline`）标各成员是否离线；返回有没有变化。没有机器记录的成员不算离线。 */
export function applyOffline(members, machines) {
  let changed = false;
  for (const member of members) {
    const offline = machines.some(entry => entry?.id?.toLowerCase() === member.id.toLowerCase() && entry.status?.offline === true);
    if (offline !== member.offline) { member.offline = offline; changed = true; }
  }
  return changed;
}

/**
 * 按 `author` 把读到了的成员分组（没有身份的电脑归在 author 为 null 一组；没有记录的成员不参与），组的顺序是成员第一次出现的顺序。
 * `signer` 是代表这个身份证书状态的那一台：组里第一台能签名（证书可用）的，没有就是组里第一台。
 */
export function identities(members) {
  const groups = new Map();
  for (const member of members.filter(m => m.loaded)) {
    if (!groups.has(member.author)) groups.set(member.author, []);
    groups.get(member.author).push(member);
  }
  return [...groups].map(([author, group]) => ({ author, members: group, signer: group.find(m => certStateOf(m.entry) === 'active') ?? group[0] }));
}

/**
 * 好友按电脑分节：读到记录的成员一节，顺序同视图；没有记录的成员不出节。节里是这台自己的好友通道（行的内容见 mergeFriendRows，标题用 `titles`，默认按页面上所有身份一起算一次），不同电脑上的同一个好友各出现一次。
 * 只有一个成员时 `title` 为 null（不出节标题）；离线的成员照样出节，`offline` 为 true，内容是它最后写下的。
 */
export function friendSections(members, titles = memberTitles(members)) {
  return members.filter(member => member.loaded).map(member => ({
    member,
    title: members.length > 1 ? member.name : null,
    offline: member.offline,
    rows: mergeFriendRows(member.friends, { titles, shortAuthor }),
  }));
}

// ---- 全空间好友：按有效个人证书的 rootAuthor 聚合各成员机的通道 ----

const AUTHOR = /^ed25519:[0-9a-f]{64}$/;
const CHANNEL_RANK = { bound: 0, pending: 1, conflict: 2 };
const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** 已互认、带有效个人证书、作者是合法公钥的通道；其中无冲突的才能归入全空间个人好友，有冲突的只附在同作者的个人好友上。 */
const isCertifiedBinding = friend => friend.bound === true && friend.certified === true && AUTHOR.test(friend.author ?? '');
const isPersonChannel = friend => isCertifiedBinding(friend) && !friend.conflict;
/** 能当网关的通道（不看离线）：个人好友（合法 rootAuthor）上已互认、已认证、无冲突的通道；单机条目的一律不算。 */
const isGatewayChannel = (friend, c) => friend.identityKind === 'person' && AUTHOR.test(friend.rootAuthor ?? '') && c.status === 'bound' && c.certified && !c.conflict;

const channelFrom = (member, friend) => ({ memberId: member.id, memberTitle: member.name, offline: member.offline, selfAuthor: member.author,
  node: friend.node, scope: friend.scope, peerNode: friend.peerNode ?? null, peerMachine: typeof friend.machine === 'string' && friend.machine ? friend.machine : null,
  // 仅用于展示。旧摘要可能只有机器公钥，不能据此认定曾经通过个人证书互认。
  renewalPending: friend.bound === false && friend.certified === true && !friend.conflict &&
    isAuthor(friend.author) && isAuthor(friend.machine),
  status: statusOf(friend), certified: friend.certified === true, updatedAt: friend.updatedAt ?? 0, conflict: Boolean(friend.conflict) });

const byChannel = (a, b) => CHANNEL_RANK[a.status] - CHANNEL_RANK[b.status] || b.updatedAt - a.updatedAt || compareText(a.memberId, b.memberId) || compareText(a.node, b.node);

/** 移除用的成员通道清单：按成员（视图顺序）列出它上面这个好友的全部通道节点；单机移除取其中一项，全空间移除逐项去做。 */
const removalOf = (connections, members) => members.map(m => m.id)
  .map(memberId => ({ memberId, nodes: connections.filter(c => c.memberId === memberId).map(c => c.node).sort(compareText) }))
  .filter(item => item.nodes.length);

/**
 * 全空间好友读模型（读到记录的成员才参与，顺序是第一次出现的顺序）：
 * - 个人好友（`identityKind: 'person'`）：作者在任一成员机上有健康的已认证通道（见 isPersonChannel）就以它为 `rootAuthor` 合成一个，
 *   跨机收齐这些健康通道；同一作者已互认、已认证的冲突通道也收进 `connections`（`conflict: true`，不参与选路），不影响别的机器上的健康通道。
 * - 其余通道（裸机器绑定、待互认、证书失效、无作者公钥，未认证或未互认的冲突，以及没有健康通道可依附的冲突）绝不并入个人好友，按接入它的成员机各自成条：
 *   同一台上同一作者（无作者按节点）一条，`identityKind` 已互认或冲突为 'machine'、待互认为 'pending'，`memberId` 是那台机器。
 * 每条好友带 `connections`（通道的路由元数据，健康的在前、更新新的在前）、`online`（有在线的健康已认证通道）与 `removal`（见 removalOf）。
 */
export function spaceFriends(members, titles = memberTitles(members)) {
  const loaded = members.filter(m => m.loaded);
  const people = new Set(loaded.flatMap(m => m.friends.filter(isPersonChannel).map(f => f.author)));
  const entries = new Map();
  for (const member of loaded) {
    for (const friend of member.friends) {
      const person = people.has(friend.author) && isCertifiedBinding(friend);
      const key = person ? `person:${friend.author}` : `${member.id}:${friend.author ? `a:${friend.author}` : `n:${friend.node}`}`;
      if (!entries.has(key)) {
        entries.set(key, person ? { key, identityKind: 'person', rootAuthor: friend.author, memberId: null, title: titles.get(friend.author) ?? shortAuthor(friend.author), connections: [] }
          : { key, identityKind: 'pending', rootAuthor: null, author: friend.author ?? null, memberId: member.id, title: titles.get(friend.author) ?? friend.node, connections: [] });
      }
      entries.get(key).connections.push(channelFrom(member, friend));
    }
  }
  return [...entries.values()].map(entry => {
    entry.connections.sort(byChannel);
    if (entry.identityKind !== 'person' && entry.connections.some(c => c.status !== 'pending')) entry.identityKind = 'machine';
    entry.online = entry.connections.some(c => isGatewayChannel(entry, c) && !c.offline);
    entry.removal = removalOf(entry.connections, loaded);
    return entry;
  });
}

/**
 * 给一个全空间好友选网关通道（纯函数）：只用在线、无冲突、已互认且已认证的通道（`selfAuthor` 给了就只用这个本方身份的），
 * 排序是近期成功（`recentSuccessMemberIds` 越靠前越近）→ `preferMemberId` → 通道更新新的 → `memberId`、节点名稳定兜底。
 * 返回 `{ channel, fallbacks, reason }`：`fallbacks` 是其余可用通道（只供只读重试）；选不出时 `channel` 为 null，
 * `reason` 为 'no_online_gateway'（有可用通道但所在网关全部离线）或 'no_usable_channel'。
 */
export function selectGatewayChannel(friend, { recentSuccessMemberIds = [], preferMemberId, selfAuthor } = {}) {
  const usable = friend.connections.filter(c => isGatewayChannel(friend, c) && (!selfAuthor || c.selfAuthor === selfAuthor));
  const recent = c => { const i = recentSuccessMemberIds.indexOf(c.memberId); return i < 0 ? Infinity : i; };
  const ranked = usable.filter(c => !c.offline).sort((a, b) => recent(a) - recent(b) || (b.memberId === preferMemberId) - (a.memberId === preferMemberId)
    || b.updatedAt - a.updatedAt || compareText(a.memberId, b.memberId) || compareText(a.node, b.node));
  const [channel = null, ...fallbacks] = ranked;
  return { channel, fallbacks, reason: channel ? null : usable.length ? 'no_online_gateway' : 'no_usable_channel' };
}

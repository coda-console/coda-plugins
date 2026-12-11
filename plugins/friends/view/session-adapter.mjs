// 会话共享的薄适配层（页面只经它读写会话授权）：现阶段对接各台单机的 `sessions.*`（lib/session-read.mjs）——持有会话的那台签发、撤销与查回，
// 收到的由接收它的那台打开。持有机、签发与写入端、接收端与 `coda://shared-sessions/<id>?author=<签发机>` 定位符都收在这里；
// 以后换成跨机 coda/resource-grant@1 时只换这里的传输，返回结构不变（列表即 resource-model 的 `reads[成员].sessions`）。
// `ask(member, type, input)` 是页面发给那台模块的视图消息（app.mjs 的 ask）；`openUrl(url, memberId)` 在那台上打开地址。
import { statusOf } from '../lib/friends.mjs';

const memberById = (members, id) => (typeof id === 'string' ? members.find(m => m.id.toLowerCase() === id.toLowerCase()) : undefined);
const offlineError = member => Object.assign(new Error(`${member.name} 离线`), { code: 'peer_offline' });

/** 分享会话的定位符：授权号与签发机的机器公钥。 */
export const sessionLocator = (id, issuer) => `coda://shared-sessions/${encodeURIComponent(id)}?author=${encodeURIComponent(issuer)}`;

// 逐台问，离线的不问；回 `{ [成员 ID]: { [name]: 回答或 { error } } }`。
async function each(members, ask, type, name) {
  const pairs = await Promise.all(members.filter(m => m.loaded !== false).map(async member => {
    if (member.offline) return [member.id, { [name]: { error: offlineError(member) } }];
    try { return [member.id, { [name]: await ask(member, type) }]; } catch (error) { return [member.id, { [name]: { error } }]; }
  }));
  return Object.fromEntries(pairs);
}

/** 各台的授出与收到（原样，含 `truncated`），直接作 resource-model 的 `reads`。 */
export const list = (members, ask) => each(members, ask, 'sessions.list', 'sessions');

/** 各台可授出的本机会话，每条带上它的持有机 `memberId`。 */
export async function targets(members, ask) {
  const reads = await each(members, ask, 'sessions.targets', 'targets');
  return { targets: members.flatMap(m => (Array.isArray(reads[m.id]?.targets) ? reads[m.id].targets.map(t => ({ ...t, memberId: m.id })) : [])),
    problems: Object.entries(reads).filter(([, v]) => v.targets?.error).map(([memberId, v]) => ({ memberId, message: v.targets.error.message })) };
}

/**
 * 预填：按会话目标上明确给的持有机（`memberId`、`owner` 或 `machine`）找成员，不默认取第一台；只有一台时就是它。
 * 给 `{ member, target }`，找不到持有机时 member 为 null。
 */
export function locate(members, target) {
  const id = target?.memberId ?? target?.owner ?? target?.machine;
  const member = memberById(members, id) ?? (id === undefined && members.length === 1 ? members[0] : null);
  return { member: member ?? null, target: target ? { kind: target.kind, id: target.id, ...(target.title ? { title: target.title } : {}) } : null };
}

/**
 * 这位好友在这台持有机上可用来签发的身份（作者公钥）：`friend` 可以是公钥，或全空间好友（spaceFriends 的一条）；
 * 只认这台上已互认的通道，没有给 null。
 */
export function friendAuthorOn(member, friend) {
  const author = typeof friend === 'string' ? friend : friend?.rootAuthor ?? friend?.author;
  if (typeof friend === 'object' && friend && !friend.connections?.some(c => c.memberId === member.id && c.status === 'bound')) return null;
  return member.friends?.some(f => f.author === author && statusOf(f) === 'bound') ? author : null;
}

const memberOf = (members, member) => (typeof member === 'string' ? memberById(members, member) : member);

/** 在持有机上签发只读授权；`member` 是持有会话的成员（或其 ID，此时给 `members`）。 */
export async function grant({ member, members = [], friend, target, requestId }, ask) {
  const at = memberOf(members, member);
  if (!at) throw Object.assign(new Error('找不到会话所在的电脑'), { code: 'not_found', refused: true });
  const author = friendAuthorOn(at, friend);
  if (!author) throw Object.assign(new Error('这位好友在这台电脑上还没有已互认的通道'), { code: 'invalid_input', refused: true });
  return ask(at, 'sessions.grant', { friend: author, target: { kind: target.kind, id: target.id }, ...(requestId ? { requestId } : {}) });
}

/** 撤销：交给签发它的那台（统一资源行的 revokeTargetMachine）。 */
export async function revoke({ member, members = [], id, requestId }, ask) {
  const at = memberOf(members, member);
  if (!at) throw Object.assign(new Error('找不到签发这份授权的电脑'), { code: 'not_found', refused: true });
  return ask(at, 'sessions.revoke', { id, ...(requestId ? { requestId } : {}) });
}

/** 查回带 requestId 的写：问原来写的那台。 */
export async function lookup({ member, members = [], requestId }, ask) {
  const at = memberOf(members, member);
  if (!at) throw Object.assign(new Error('找不到原来写入的电脑'), { code: 'not_found' });
  return ask(at, 'sessions.lookup', { requestId });
}

/**
 * 打开收到的会话：在接收它的那台上打开。`entry` 是统一资源行（type session、direction in；几台都收到的，选一条在线的接入路由）
 * 或 sessions.list 的 received 一条加 `memberId`。
 */
export function open(entry, openUrl) {
  const route = entry.receiveRoutes?.find(one => !one.offline) ?? entry.receiveRoutes?.[0];
  const raw = route?.raw ?? entry.raw ?? entry, memberId = route?.memberId ?? entry.memberId;
  return openUrl(sessionLocator(raw.id, raw.from), memberId);
}

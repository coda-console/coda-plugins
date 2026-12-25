// 无群主群组的事件格式：保留种类、群 ID 派生、事件哈希与逐条原件的格式校验（只看单条记录本身，不看群状态）。
// 永久事件分两类，都是 kind GROUP_EVENT_KIND：
// - 资格事件（create/admit/join/leave）：每个作者一条只含资格事件的自签链，id `${group}/m/${seq}`，
//   body `{ v: 1, group, seq, prevHash, type, sentAt, ... }`，seq 从 1 起连续、prevHash 串起本人上一条；
// - 内容事件（text/profile，及加好友的 friend-request/friend-invite）：不进资格链，id `${group}/e/${termSeq}/${seq}`，body `{ v: 1, group, seq, termHash, type, sentAt, ... }`，
//   termHash 是签发者这一任期的 create/join 的 eventHash，termSeq 是它在资格链上的 seq，seq 是任期内递增的正整数。
//   text 可另带附件描述 `attachments`（与单聊同一种，构造与逐项校验都在 envelope.mjs），这里不因它不合规而拒收整条；
//   也可带 `replyTo`、`mentions`，或 `about: { message, change, value?, remove? }`（这条是撤回或回应，`text` 是给旧版看的一行字），以及 `call`（签发者那次 post 调用的标记，
//   重跑时认得出已签过），同样不在这里拒收；
//   friend-request 是封给目标收件公钥的申请原件，friend-invite 是回给申请人的 EnvelopeV1 邀请，都不是聊天内容，不进消息投影。
// 所以拉黑过滤掉任何 text，都不会让资格链或其他事件断开。易变邻居快照：kind GROUP_NEIGHBORS_KIND、id `${group}/neighbors`，可带本人的收件公钥 inboxPublicKey 与本机 Coda 机器 ID machineId。
import { createHash } from 'node:crypto';
import { isAuthor } from '@coda-console/protocol/accord';
import { canonicalJson } from './canonical-json.mjs';
import { REQUEST_LIFETIME_MS, friendInviteEnvelopeProblem, hasExactKeys, isExpiry, isRequestId, isX25519PublicKey, sealedRequestProblem } from './group-seal.mjs';

export const GROUP_EVENT_KIND = 'friend-chat/group-event';
export const GROUP_NEIGHBORS_KIND = 'friend-chat/group-neighbors';
export const MEMBERSHIP_TYPES = ['create', 'admit', 'join', 'leave'], CONTENT_TYPES = ['profile', 'text', 'friend-request', 'friend-invite'];
export const MAX_TITLE = 128, MAX_TEXT_BYTES = 16 * 1024, MAX_BODY_BYTES = 60000;

const GROUP = /^grp:[0-9a-f]{32}$/, NONCE = /^[0-9a-f]{16,64}$/, HASH = /^[0-9a-f]{64}$/, MAX_DATE = 8.64e15;
const MEMBERSHIP = new Set(MEMBERSHIP_TYPES), CONTENT = new Set(CONTENT_TYPES);
const isHash = value => typeof value === 'string' && HASH.test(value);
const COMMON_KEYS = ['v', 'group', 'seq', 'termHash', 'type', 'sentAt'];
const REQUEST_KEYS = [...COMMON_KEYS, 'to', 'toMachineKey', 'requestId', 'expires', 'sealedRequest'], INVITE_KEYS = [...COMMON_KEYS, 'to', 'requestId', 'expires', 'envelope'];

const sha256 = text => createHash('sha256').update(text).digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = value => Number.isSafeInteger(value) && value >= 1;
const isTime = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE;
const isTitle = value => typeof value === 'string' && value.length > 0 && value.isWellFormed()
  && (value.length <= MAX_TITLE || (value.length <= MAX_TITLE * 2 && [...value].length <= MAX_TITLE));
export const isGroupId = value => typeof value === 'string' && GROUP.test(value);

export { canonicalJson };

/** 群 ID：`grp:` 加 SHA-256(`friend-chat:group:1\n` + 规范化 `{ author, machine, nonce }`) 的前 32 位。 */
export function deriveGroupId(author, machine, nonce) {
  if (!isAuthor(author) || !isAuthor(machine)) throw new TypeError('author 与 machine 须为合法的 Accord 公钥');
  if (typeof nonce !== 'string' || !NONCE.test(nonce)) throw new TypeError('nonce 须为 16 到 64 位小写 hex');
  return `grp:${sha256(`friend-chat:group:1\n${canonicalJson({ author, machine, nonce })}`).slice(0, 32)}`;
}

/** 签名原件：Accord 记录里参与签名与哈希的键，去掉传输附带的其他字段。 */
export function originalOf(record) {
  const { author, kind, id, version, body, sig, cert } = record;
  return { author, kind, id, version, body, sig, ...(cert === undefined ? {} : { cert }) };
}

/** 事件哈希：签名原件规范化 JSON 的 SHA-256（64 位小写 hex）。 */
export const eventHash = record => sha256(canonicalJson(originalOf(record)));

/** 记录的签名者：带证书时是证书里的机器公钥，否则是作者本人。 */
export const signerOf = record => (record?.cert ? record.cert.key : record?.author);

/** 内容事件记录 ID 里的 termSeq（`${group}/e/${termSeq}/${seq}` 的第三段）。 */
export const termSeqOf = record => Number(record.id.split('/')[2]);

/** 校验永久群事件原件的格式：合规给 null，否则给原因。群状态相关的资格另由状态机判。 */
export function groupEventProblem(record, group) {
  if (record?.kind !== GROUP_EVENT_KIND) return '不是群事件';
  if (!isAuthor(record.author) || typeof record.id !== 'string') return '作者或记录 ID 不合法';
  const body = record.body;
  if (!isObject(body) || body.v !== 1) return '不支持的事件版本';
  if (body.group !== group || !isGroupId(group)) return '事件不属于本群';
  if (!MEMBERSHIP.has(body.type) && !CONTENT.has(body.type)) return '未知的事件类型';
  if (!isCount(body.seq)) return 'seq 不合法';
  if (!isTime(body.sentAt)) return 'sentAt 不合法';
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) return '事件太大';
  if (CONTENT.has(body.type)) {
    const [, t, seq] = (record.id.startsWith(`${group}/`) && /^e\/([1-9]\d{0,15})\/([1-9]\d{0,15})$/.exec(record.id.slice(group.length + 1))) || [];
    if (!isHash(body.termHash) || Number(seq) !== body.seq || !isCount(Number(t))) return '内容事件的记录 ID 或 termHash 不合法';
    if (body.type === 'profile') return isTitle(body.title) && isCount(body.revision) ? null : '群名或 revision 不合法';
    if (body.type === 'friend-request') return friendRequestProblem(record);
    if (body.type === 'friend-invite') return friendInviteProblem(record);
    return typeof body.text === 'string' && body.text.length > 0 && body.text.isWellFormed()
      && Buffer.byteLength(body.text) <= MAX_TEXT_BYTES ? null : '正文不合法';
  }
  if (record.id !== `${group}/m/${body.seq}`) return 'seq 与记录 ID 不一致';
  if (body.seq === 1 ? body.prevHash !== null : !isHash(body.prevHash)) return 'prevHash 不合法';
  switch (body.type) {
    case 'create':
      if (body.seq !== 1) return 'create 须是作者的第一条资格事件';
      if (typeof body.nonce !== 'string' || !NONCE.test(body.nonce)) return 'nonce 不合法';
      return isTitle(body.title) ? null : '群名不合法';
    case 'admit':
      if (!isAuthor(body.invitee) || !isAuthor(body.inviteeMachine)) return '受邀人或其机器公钥不合法';
      if (body.afterLeaveHash !== null && !isHash(body.afterLeaveHash)) return 'afterLeaveHash 不合法';
      return body.invitee === record.author ? '不能邀请自己' : null;
    case 'join': return isHash(body.admitHash) ? null : 'admitHash 不合法';
    default: return Number.isSafeInteger(body.lastEventSeq) && body.lastEventSeq >= 0 ? null : 'lastEventSeq 不合法';
  }
}

// friend-request：申请人把签好的 friend-invite-request 原件封给 `to` 的收件公钥，有效期不超过签发后 24 小时。
function friendRequestProblem({ author, version, body }) {
  if (!hasExactKeys(body, REQUEST_KEYS)) return 'friend-request 的字段不合规';
  if (!isAuthor(body.to) || !isAuthor(body.toMachineKey) || body.to === author) return 'friend-request 的 to 或 toMachineKey 不合法';
  if (!isRequestId(body.requestId)) return 'requestId 须为小写规范的 UUIDv4';
  if (!isExpiry(body.expires) || body.expires > version + REQUEST_LIFETIME_MS) return 'friend-request 的 expires 不合法或超过 24 小时';
  return sealedRequestProblem(body.sealedRequest);
}

// friend-invite：签发人把 EnvelopeV1 邀请回给申请人 `to`，封套 header 须与事件的申请人、签发人、requestId、expires 一致。
function friendInviteProblem({ author, body }) {
  if (!hasExactKeys(body, INVITE_KEYS)) return 'friend-invite 的字段不合规';
  if (!isAuthor(body.to) || body.to === author) return 'friend-invite 的 to 不合法';
  if (!isRequestId(body.requestId)) return 'requestId 须为小写规范的 UUIDv4';
  if (!isExpiry(body.expires)) return 'friend-invite 的 expires 不合法';
  const problem = friendInviteEnvelopeProblem(body.envelope);
  if (problem) return problem;
  const { header } = body.envelope;
  return header.requestId === body.requestId && header.expectedAuthor === body.to && header.issuerAuthor === author && header.expires === body.expires
    ? null : '邀请封套的 header 与事件不符';
}

/**
 * 校验邻居快照原件的格式：`body: { v: 1, group, type: 'neighbors', termHash, seq, updatedAt, peers, inboxPublicKey?, machineId? }`，peers 去重且不含自己；
 * inboxPublicKey（可无，旧快照没有）是签发者本机持群后端的 X25519 收件公钥，machineId（可无）是这台后端的 Coda 机器 ID（好友邀请 header 的 issuerMachine）。
 */
export function neighborsProblem(record, group) {
  if (record?.kind !== GROUP_NEIGHBORS_KIND || !isAuthor(record.author)) return '不是邻居快照';
  const body = record.body;
  if (!isObject(body) || body.v !== 1 || body.type !== 'neighbors') return '不支持的快照版本';
  if (body.group !== group || !isGroupId(group) || record.id !== `${group}/neighbors`) return '快照不属于本群';
  if (!isHash(body.termHash) || !isCount(body.seq) || !isTime(body.updatedAt)) return 'termHash、seq 或 updatedAt 不合法';
  if (!Array.isArray(body.peers) || !body.peers.every(isAuthor) || new Set(body.peers).size !== body.peers.length
    || body.peers.includes(record.author)) return 'peers 不合法';
  if (Object.hasOwn(body, 'inboxPublicKey') && !isX25519PublicKey(body.inboxPublicKey)) return 'inboxPublicKey 不合法';
  if (Object.hasOwn(body, 'machineId') && !(typeof body.machineId === 'string' && body.machineId.length > 0 && body.machineId.length <= MAX_TITLE)) return 'machineId 不合法';
  return Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES ? '快照太大' : null;
}

/**
 * 让 `author` 资格链前 `upTo` 条可验所需的资格事件（按 `records` 的入账顺序）：本人这一段链，加上其中每条 join 引用的 admit
 * 的签发人到那条 admit 为止的链，递归直到 create。
 */
export function qualification(records, author, upTo) {
  const byHash = new Map(), chains = new Map(), seen = new Map(), needed = new Set();
  for (const record of records) {
    if (!MEMBERSHIP.has(record.body.type)) continue;
    byHash.set(eventHash(record), record);
    if (!chains.has(record.author)) chains.set(record.author, []);
    chains.get(record.author)[record.body.seq - 1] = record;
  }
  const need = (who, seq) => {
    const done = seen.get(who) ?? 0;
    if (seq <= done) return;
    seen.set(who, seq);
    for (const record of (chains.get(who) ?? []).slice(done, seq)) {
      needed.add(record);
      const admit = record.body.type === 'join' ? byHash.get(record.body.admitHash) : null;
      if (admit) need(admit.author, admit.body.seq);
    }
  };
  need(author, upTo);
  return records.filter(record => needed.has(record));
}

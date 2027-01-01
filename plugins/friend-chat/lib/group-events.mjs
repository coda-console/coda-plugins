// 无群主群组的事件格式 v2：保留种类、群 ID 派生、事件哈希与逐条原件的格式校验（只看单条记录本身，不看群状态）。
// 一条事件就是一份签名的不可变记录：kind GROUP_EVENT_KIND，id `${group}/${hash}`，hash 是 `{ author, kind, version, body }` 规范化后的 SHA-256（不含签名与证书，
// 所以同一内容不论由本人哪台机器签都是同一条），version 是签发者写的签名时间（毫秒），body `{ v: 2, group, type, ... }`。没有编号，也不写设备。
// - 资格事件：create（`nonce`，写了群名才有 `title`）、admit（`invitee`，只写人）、join（`admitHash` 引用邀请）、leave（`entryHash` 引用本人那次 create 或 join）；
// - 内容事件（text/profile，及加好友的 friend-request/friend-invite）：`termHash` 引用本人这一期的 create 或 join。
//   text 可另带附件描述 `attachments`（构造与逐项校验见 attachmentContent、cleanAttachments），这里不因它不合规而拒收整条；
//   也可带 `replyTo`、`mentions`，或 `about: { message, change, value?, remove? }`（这条是撤回或回应，`text` 是一行说明），以及 `call`（签发者那次 post 调用的标记，
//   重跑时认得出已签过），同样不在这里拒收；
//   friend-request 是封给目标收件公钥的申请原件，friend-invite 是回给申请人的 EnvelopeV1 邀请，都不是聊天内容，不进消息投影。
// 易变邻居快照：kind GROUP_NEIGHBORS_KIND、id `${group}/neighbors/${签名机器}`，每台机器一条、version 最新者胜，可带这台的收件公钥 inboxPublicKey 与 Coda 机器 ID machineId。
// v1 的事件与快照一律不认。
import { createHash } from 'node:crypto';
import { isAuthor } from '@coda-console/protocol/accord';
import { canonicalJson } from './canonical-json.mjs';
import { invalidInput } from './errors.mjs';
import { REQUEST_LIFETIME_MS, friendInviteEnvelopeProblem, hasExactKeys, isExpiry, isRequestId, isX25519PublicKey, sealedRequestProblem } from './group-seal.mjs';

export const GROUP_EVENT_KIND = 'friend-chat/group-event';
export const GROUP_NEIGHBORS_KIND = 'friend-chat/group-neighbors';
export const MEMBERSHIP_TYPES = ['create', 'admit', 'join', 'leave'], CONTENT_TYPES = ['profile', 'text', 'friend-request', 'friend-invite'];
export const EVENT_VERSION = 2;
export const MAX_TITLE = 128, MAX_TEXT_BYTES = 16 * 1024, MAX_BODY_BYTES = 60000;

const GROUP = /^grp:[0-9a-f]{32}$/, NONCE = /^[0-9a-f]{16,64}$/, HASH = /^[0-9a-f]{64}$/, MAX_DATE = 8.64e15;
const MEMBERSHIP = new Set(MEMBERSHIP_TYPES), CONTENT = new Set(CONTENT_TYPES);
const ENTRY = new Set(['create', 'join']);
const isHash = value => typeof value === 'string' && HASH.test(value);
const COMMON_KEYS = ['v', 'group', 'termHash', 'type'];
const REQUEST_KEYS = [...COMMON_KEYS, 'to', 'toMachineKey', 'requestId', 'expires', 'sealedRequest'], INVITE_KEYS = [...COMMON_KEYS, 'to', 'requestId', 'expires', 'envelope'];

const sha256 = text => createHash('sha256').update(text).digest('hex');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isTime = value => Number.isSafeInteger(value) && value >= 0 && value <= MAX_DATE;
const isTitle = value => typeof value === 'string' && value.length > 0 && value.isWellFormed()
  && (value.length <= MAX_TITLE || (value.length <= MAX_TITLE * 2 && [...value].length <= MAX_TITLE));
const isMessageText = value => typeof value === 'string' && value.length > 0 && value.isWellFormed() && Buffer.byteLength(value) <= MAX_TEXT_BYTES;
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

/** 事件哈希：`{ author, kind, version, body }` 规范化 JSON 的 SHA-256（64 位小写 hex），不含签名与证书。 */
export const eventHash = ({ author, kind, version, body }) => sha256(canonicalJson({ author, kind, version, body }));

/** 事件的记录 ID。 */
export const eventId = record => `${record.body.group}/${eventHash(record)}`;

/** 事件先后：签名时间早的在前，同时间按哈希。`a`、`b` 是 `[version, hash]`。 */
export const compareOrder = (a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);

/** 记录的签名者：带证书时是证书里的机器公钥，否则是作者本人。 */
export const signerOf = record => (record?.cert ? record.cert.key : record?.author);

/** 校验永久群事件原件的格式：合规给 null，否则给原因。群状态相关的资格另由状态机判。 */
export function groupEventProblem(record, group) {
  if (record?.kind !== GROUP_EVENT_KIND) return '不是群事件';
  if (!isAuthor(record.author) || typeof record.id !== 'string') return '作者或记录 ID 不合法';
  const body = record.body;
  if (!isObject(body) || body.v !== EVENT_VERSION) return '不支持的事件版本';
  if (body.group !== group || !isGroupId(group)) return '事件不属于本群';
  if (!MEMBERSHIP.has(body.type) && !CONTENT.has(body.type)) return '未知的事件类型';
  if (!isTime(record.version)) return '签名时间不合法';
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES) return '事件太大';
  if (record.id !== eventId(record)) return '记录 ID 与内容哈希不符';
  if (CONTENT.has(body.type) && !isHash(body.termHash)) return 'termHash 不合法';
  switch (body.type) {
    case 'create':
      if (typeof body.nonce !== 'string' || !NONCE.test(body.nonce)) return 'nonce 不合法';
      return !Object.hasOwn(body, 'title') || isTitle(body.title) ? null : '群名不合法';
    case 'admit':
      if (!isAuthor(body.invitee)) return '受邀人公钥不合法';
      return body.invitee === record.author ? '不能邀请自己' : null;
    case 'join': return isHash(body.admitHash) ? null : 'admitHash 不合法';
    case 'leave': return isHash(body.entryHash) ? null : 'entryHash 不合法';
    case 'profile': return isTitle(body.title) ? null : '群名不合法';
    case 'friend-request': return friendRequestProblem(record);
    case 'friend-invite': return friendInviteProblem(record);
    default: return isMessageText(body.text) ? null : '正文不合法';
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

/** 代发前预检正文：与群消息的正文同一条规则，不合规抛 invalid_input。 */
export function checkPlainText(text) {
  if (!isMessageText(text)) throw invalidInput(`消息文本须为非空的合法 UTF-8 字符串，至多 ${MAX_TEXT_BYTES / 1024} KiB`);
}

/** 本机器的邻居快照记录 ID。 */
export const neighborsId = (group, machine) => `${group}/neighbors/${machine}`;

/**
 * 校验邻居快照原件的格式：`body: { v: 2, group, type: 'neighbors', termHash, peers: [{ author, machine }], inboxPublicKey?, machineId? }`，
 * peers 是这台机器直连的群友机器，去重、不含本人；inboxPublicKey 是这台后端的 X25519 收件公钥，machineId 是它的 Coda 机器 ID（好友邀请 header 的 issuerMachine）。
 */
export function neighborsProblem(record, group) {
  if (record?.kind !== GROUP_NEIGHBORS_KIND || !isAuthor(record.author)) return '不是邻居快照';
  const body = record.body;
  if (!isObject(body) || body.v !== EVENT_VERSION || body.type !== 'neighbors') return '不支持的快照版本';
  if (body.group !== group || !isGroupId(group) || record.id !== neighborsId(group, signerOf(record))) return '快照不属于本群或这台机器';
  if (!isHash(body.termHash) || !isTime(record.version)) return 'termHash 或签名时间不合法';
  if (!Array.isArray(body.peers) || !body.peers.every(peer => isObject(peer) && isAuthor(peer.author) && isAuthor(peer.machine) && peer.author !== record.author)
    || new Set(body.peers.map(nodeKey)).size !== body.peers.length) return 'peers 不合法';
  if (Object.hasOwn(body, 'inboxPublicKey') && !isX25519PublicKey(body.inboxPublicKey)) return 'inboxPublicKey 不合法';
  if (Object.hasOwn(body, 'machineId') && !(typeof body.machineId === 'string' && body.machineId.length > 0 && body.machineId.length <= MAX_TITLE)) return 'machineId 不合法';
  return Buffer.byteLength(JSON.stringify(body)) > MAX_BODY_BYTES ? '快照太大' : null;
}

/** 路由节点（一个人的一台机器）的键。 */
export const nodeKey = ({ author, machine }) => `${author}/${machine}`;

/**
 * 证明 `author` 群籍所需的资格事件（保持 `records` 的入账顺序）：本人的全部 create、join 与 leave，加上每条 join 引用的 admit，
 * 以及那位邀请人最早一次入群所需的，递归直到 create。`admits` 是另要带上的 admit 哈希（投邀请时）。
 */
export function qualification(records, author, admits = []) {
  const byHash = new Map(), first = new Map(), needed = new Set(), proven = new Set();
  for (const record of records) {
    if (!MEMBERSHIP.has(record.body.type)) continue;
    byHash.set(eventHash(record), record);
    if (ENTRY.has(record.body.type) && !first.has(record.author)) first.set(record.author, record);
  }
  const need = record => {
    if (!record || needed.has(record)) return;
    needed.add(record);
    if (record.body.type === 'join') need(byHash.get(record.body.admitHash));
    if (record.body.type === 'admit' && !proven.has(record.author)) { proven.add(record.author); need(first.get(record.author)); }
  };
  for (const record of byHash.values()) if (record.author === author && record.body.type !== 'admit') need(record);
  for (const hash of admits) need(byHash.get(hash));
  return records.filter(record => needed.has(record));
}

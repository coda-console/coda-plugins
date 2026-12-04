// 群组测试的夹具：公钥、自带资格链 seq / prevHash、当前任期与内容 seq 的签发人。
// 签名本身不验（状态机只收已验签的原件），sig 只是让原件可区分。
import { GROUP_EVENT_KIND, GROUP_NEIGHBORS_KIND, MEMBERSHIP_TYPES, deriveGroupId, eventHash, signerOf } from '../../../plugins/friend-chat/lib/group-events.mjs';

export const key = n => `ed25519:${n.toString(16).padStart(2, '0').repeat(32)}`;
export const NONCE = '0123456789abcdef0123456789abcdef';
export const [KA, KB, KC, KD, KX] = [0x0a, 0x0b, 0x0c, 0x0d, 0x0e].map(key);
export const [MA, MB, MC, MD, MX] = [0xa1, 0xb1, 0xc1, 0xd1, 0xe1].map(key);
export const MB2 = key(0xb2);
export const GROUP = deriveGroupId(KA, MA, NONCE);
const MEMBERSHIP = new Set(MEMBERSHIP_TYPES);

/**
 * 签发人：`draft` 只拼原件，`sign` 拼好并记进本人状态（资格链最新一条、当前任期、内容 seq）。
 * 资格事件的 `at` / `prevHash` 默认接着资格链；内容事件的 `at` 默认接着本任期的内容 seq，`term` 默认当前任期 `{ hash, seq }`。
 * admit 默认 `afterLeaveHash: null`，leave 默认 `lastEventSeq` 为本任期已发的最后一条内容 seq。
 */
export function actor(author, machine, group = GROUP) {
  let seq = 0, prev = null, term = null, contentSeq = 0, neighborSeq = 0;
  function draft(type, fields = {}, { by = machine, at, prevHash = prev, term: t = term } = {}) {
    const base = { author, kind: GROUP_EVENT_KIND, version: 1, cert: { key: by } };
    if (MEMBERSHIP.has(type)) {
      at ??= seq + 1;
      const defaults = type === 'admit' ? { afterLeaveHash: null } : type === 'leave' ? { lastEventSeq: contentSeq } : {};
      return { ...base, id: `${group}/m/${at}`, sig: `sig-${type}-${at}-${by.slice(8, 12)}`,
        body: { v: 1, group, seq: at, prevHash: at === 1 ? null : prevHash, type, sentAt: 1_700_000_000_000 + at, ...defaults, ...fields } };
    }
    at ??= contentSeq + 1;
    return { ...base, id: `${group}/e/${t?.seq ?? 1}/${at}`, sig: `sig-${type}-${t?.seq}-${at}-${by.slice(8, 12)}`,
      body: { v: 1, group, seq: at, termHash: t?.hash ?? '0'.repeat(64), type, sentAt: 1_700_000_100_000 + at, ...fields } };
  }
  return {
    author, machine, draft,
    get term() { return term; },
    sign(type, fields, options) {
      const record = draft(type, fields, options), hash = eventHash(record);
      if (!MEMBERSHIP.has(type)) { contentSeq = record.body.seq; return record; }
      seq = record.body.seq;
      prev = hash;
      if (type === 'create' || type === 'join') { term = { hash, seq }; contentSeq = 0; neighborSeq = 0; }
      if (type === 'leave') term = null;
      return record;
    },
    neighbors: (peers, { by = machine, at = ++neighborSeq, termHash = term?.hash ?? '0'.repeat(64) } = {}) => ({
      author, kind: GROUP_NEIGHBORS_KIND, id: `${group}/neighbors`, version: at,
      body: { v: 1, group, type: 'neighbors', termHash, seq: at, updatedAt: 1_700_000_000_000 + at, peers }, sig: `nb-${at}`, cert: { key: by },
    }),
  };
}

/** 依次喂给状态机，返回各自的 status。 */
export const feed = (state, ...records) => records.map(record => state.accept(record, signerOf(record)).status);

/** A 建群 → 拉 B → B 入群 → B 拉 C → C 入群 → C 拉 D → D 入群，每人再发一句：按签发顺序的原件与各签发人。 */
export function chain() {
  const a = actor(KA, MA), b = actor(KB, MB), c = actor(KC, MC), d = actor(KD, MD);
  const records = [];
  const push = record => { records.push(record); return record; };
  push(a.sign('create', { nonce: NONCE, title: '小组' }));
  const admitB = push(a.sign('admit', { invitee: KB, inviteeMachine: MB }));
  push(b.sign('join', { admitHash: eventHash(admitB) }));
  const admitC = push(b.sign('admit', { invitee: KC, inviteeMachine: MC }));
  push(c.sign('join', { admitHash: eventHash(admitC) }));
  const admitD = push(c.sign('admit', { invitee: KD, inviteeMachine: MD }));
  push(d.sign('join', { admitHash: eventHash(admitD) }));
  for (const [one, text] of [[a, 'a1'], [b, 'b1'], [c, 'c1'], [d, 'd1']]) push(one.sign('text', { text }));
  return { a, b, c, d, records, admitB, admitC, admitD };
}

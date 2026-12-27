// 群组测试的夹具：公钥、按 v2 格式拼原件的签发人。签名本身不验（状态机只收已验签的原件），sig 只是让原件可区分。
import { GROUP_EVENT_KIND, GROUP_NEIGHBORS_KIND, MEMBERSHIP_TYPES, deriveGroupId, eventHash, eventId, neighborsId, signerOf } from '../../../plugins/friend-chat/lib/v2/group-events.mjs';

export const key = n => `ed25519:${n.toString(16).padStart(2, '0').repeat(32)}`;
export const NONCE = '0123456789abcdef0123456789abcdef';
export const [KA, KB, KC, KD, KX] = [0x0a, 0x0b, 0x0c, 0x0d, 0x0e].map(key);
export const [MA, MB, MC, MD, MX] = [0xa1, 0xb1, 0xc1, 0xd1, 0xe1].map(key);
export const MB2 = key(0xb2);
export const GROUP = deriveGroupId(KA, MA, NONCE);
export const T0 = 1_700_000_000_000;
const MEMBERSHIP = new Set(MEMBERSHIP_TYPES);
let clock = T0;

/** 照正文拼一条原件，ID 由内容算；`id` 可覆写。 */
export function eventRecord({ author, machine, version, body, id }) {
  const record = { author, kind: GROUP_EVENT_KIND, version, body };
  return { ...record, id: id ?? eventId(record), sig: `sig-${body.type}-${version}-${machine.slice(8, 12)}`, cert: { key: machine } };
}

/**
 * 签发人：`draft` 只拼原件，`sign` 拼好并记进本人状态（当前一期）。选项 `by` 换机器，`at` 定签名时间（默认全局递增 1 毫秒），`term` 换引用的入群事件；
 * leave 默认结束当前一期。
 */
export function actor(author, machine, group = GROUP) {
  let term = null;
  function draft(type, fields = {}, { by = machine, at = ++clock, term: t = term } = {}) {
    const ref = type === 'leave' ? { entryHash: t ?? '0'.repeat(64) } : MEMBERSHIP.has(type) ? {} : { termHash: t ?? '0'.repeat(64) };
    return eventRecord({ author, machine: by, version: at, body: { v: 2, group, type, ...ref, ...fields } });
  }
  return {
    author, machine, draft,
    get term() { return term; },
    sign(type, fields, options) {
      const record = draft(type, fields, options);
      if (type === 'create' || type === 'join') term = eventHash(record);
      if (type === 'leave') term = null;
      return record;
    },
    /** 邻居快照；`peers` 是 `[{ author, machine }]`。 */
    neighbors: (peers, { by = machine, at = ++clock, termHash = term ?? '0'.repeat(64), ...more } = {}) => ({
      author, kind: GROUP_NEIGHBORS_KIND, id: neighborsId(group, by), version: at, body: { v: 2, group, type: 'neighbors', termHash, peers, ...more }, sig: `nb-${at}`, cert: { key: by },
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
  const admitB = push(a.sign('admit', { invitee: KB }));
  push(b.sign('join', { admitHash: eventHash(admitB) }));
  const admitC = push(b.sign('admit', { invitee: KC }));
  push(c.sign('join', { admitHash: eventHash(admitC) }));
  const admitD = push(c.sign('admit', { invitee: KD }));
  push(d.sign('join', { admitHash: eventHash(admitD) }));
  for (const [one, text] of [[a, 'a1'], [b, 'b1'], [c, 'c1'], [d, 'd1']]) push(one.sign('text', { text }));
  return { a, b, c, d, records, admitB, admitC, admitD };
}

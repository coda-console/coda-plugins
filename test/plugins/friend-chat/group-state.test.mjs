import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GROUP_EVENT_KIND, canonicalJson, deriveGroupId, eventHash } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { MAX_PENDING, createGroupState } from '../../../plugins/friend-chat/lib/group-state.mjs';
import { generateX25519KeyPair, sealFriendInviteEnvelope, sealFriendRequest } from '../../../plugins/friend-chat/lib/group-seal.mjs';
import { isConversationId } from '../../../plugins/friend-chat/lib/identity.mjs';
import { GROUP, KA, KB, KC, KD, KX, MA, MB, MB2, MC, MX, NONCE, actor, chain, feed } from './group-fixtures.mjs';

const fresh = () => createGroupState(GROUP);
const texts = (state, options) => state.readTexts(options).messages.map(m => m.text);
const membersOf = state => state.members().map(m => m.author).sort();
const FAKE_TERM = { hash: 'e'.repeat(64), seq: 1 };
// 建群并让 X 入群（A 拉 X）：返回状态与签发人。
function withX() {
  const state = fresh(), a = actor(KA, MA), x = actor(KX, MX);
  assert.deepEqual(feed(state, a.sign('create', { nonce: NONCE, title: '小组' })), ['accepted']);
  const admitX = a.sign('admit', { invitee: KX, inviteeMachine: MX });
  assert.deepEqual(feed(state, admitX, x.sign('join', { admitHash: eventHash(admitX) })), ['accepted', 'accepted']);
  return { state, a, x };
}
// A 建群、拉 B、B 入群：返回状态与签发人。
function withB() {
  const state = fresh(), a = actor(KA, MA), b = actor(KB, MB);
  feed(state, a.sign('create', { nonce: NONCE, title: 't' }));
  const admitB = a.sign('admit', { invitee: KB, inviteeMachine: MB });
  assert.deepEqual(feed(state, admitB, b.sign('join', { admitHash: eventHash(admitB) })), ['accepted', 'accepted']);
  return { state, a, b, admitB };
}

test('deriveGroupId：确定性、36 字符、满足会话 ID 规则；任一输入不同就不同；输入不合法抛错', () => {
  assert.equal(deriveGroupId(KA, MA, NONCE), GROUP);
  assert.match(GROUP, /^grp:[0-9a-f]{32}$/);
  assert.equal(GROUP.length, 36);
  assert.ok(isConversationId(GROUP));
  const others = [deriveGroupId(KB, MA, NONCE), deriveGroupId(KA, MB, NONCE), deriveGroupId(KA, MA, `${NONCE.slice(0, -1)}0`)];
  assert.equal(new Set([GROUP, ...others]).size, 4);
  for (const nonce of ['0123456789abcde', NONCE.toUpperCase(), 'g'.repeat(16), '0'.repeat(65), 7]) assert.throws(() => deriveGroupId(KA, MA, nonce), TypeError);
  assert.throws(() => deriveGroupId('ed25519:zz', MA, NONCE), TypeError);
  assert.throws(() => deriveGroupId(KA, 'nope', NONCE), TypeError);
});

test('eventHash：只看签名原件、与键序无关；canonicalJson 递归排序键', () => {
  const record = actor(KA, MA).draft('create', { nonce: NONCE, title: '小组' });
  const reordered = Object.fromEntries(Object.entries({ ...record, body: Object.fromEntries(Object.entries(record.body).reverse()) }).reverse());
  assert.equal(eventHash(reordered), eventHash(record));
  assert.equal(eventHash({ ...record, receivedAt: 1, from: KB }), eventHash(record));
  assert.notEqual(eventHash({ ...record, sig: 'other' }), eventHash(record));
  assert.match(eventHash(record), /^[0-9a-f]{64}$/);
  assert.equal(canonicalJson({ b: [{ d: 1, c: 2 }], a: 'x' }), '{"a":"x","b":[{"c":2,"d":1}]}');
});

test('create：群 ID 须由作者、签名机器与 nonce 派生，一个群只认一条', () => {
  const a = actor(KA, MA), b = actor(KB, MB);
  const state = fresh();
  assert.deepEqual(feed(state,
    a.draft('create', { nonce: `${NONCE.slice(0, -1)}0`, title: 't' }), // 篡改 nonce
    a.draft('create', { nonce: NONCE, title: 't' }, { by: MB }), // 换机器签
    b.draft('create', { nonce: NONCE, title: 't' }), // 换作者
    a.draft('create', { nonce: NONCE, title: '' }), // 群名为空
    a.draft('create', { nonce: NONCE, title: 'x'.repeat(129) }),
  ), ['rejected', 'rejected', 'rejected', 'rejected', 'rejected']);
  assert.equal(state.title(), null);
  assert.deepEqual(feed(state, a.draft('create', { nonce: NONCE, title: '😀'.repeat(128) })), ['accepted']);
  assert.deepEqual(feed(state, a.draft('create', { nonce: NONCE, title: '另一个' })), ['conflict']);
  assert.deepEqual(membersOf(state), [KA]);
  assert.equal(state.title(), '😀'.repeat(128));
});

test('格式：资格事件与内容事件的记录 ID、种类、版本、prevHash、termHash 与必填字段不合规一律拒收', () => {
  const state = fresh(), a = actor(KA, MA);
  const good = a.draft('create', { nonce: NONCE, title: 't' });
  const text = a.draft('text', { text: 'x' }, { term: FAKE_TERM });
  const bad = [
    { ...good, id: `${GROUP}/1` },
    { ...good, id: `${GROUP}/m/2` },
    { ...good, kind: 'friend-chat/event' },
    { ...good, body: { ...good.body, v: 2 } },
    { ...good, body: { ...good.body, prevHash: 'a'.repeat(64) } },
    { ...good, body: { ...good.body, sentAt: -1 } },
    { ...good, body: { ...good.body, type: 'kick' } },
    { ...text, id: `${GROUP}/m/1` },
    { ...text, id: `${GROUP}/e/1/2` },
    { ...text, id: `${deriveGroupId(KB, MB, NONCE)}/e/1/1` },
    { ...text, body: { ...text.body, termHash: null } },
    a.draft('admit', { invitee: KB, inviteeMachine: MB, afterLeaveHash: undefined }, { at: 2 }),
    a.draft('admit', { invitee: KB, inviteeMachine: MB, afterLeaveHash: 'x' }, { at: 2 }),
    a.draft('leave', { lastEventSeq: -1 }, { at: 2 }),
    a.draft('leave', { lastEventSeq: undefined }, { at: 2 }),
  ];
  for (const record of bad) assert.equal(state.accept(record, MA).status, 'rejected', JSON.stringify(record.id));
  assert.equal(createGroupState(deriveGroupId(KB, MB, NONCE)).accept(good, MA).status, 'rejected');
  assert.equal(state.accept(good, MB).status, 'rejected', '签名者与记录不符');
  assert.equal(state.accept(good, MA).status, 'accepted');
});

test('多跳链：A→B→C→D 依次邀请并入群，四人都能发言', () => {
  const state = fresh(), { records } = chain();
  assert.ok(feed(state, ...records).every(status => status === 'accepted'));
  assert.deepEqual(membersOf(state), [KA, KB, KC, KD].sort());
  assert.deepEqual(texts(state), ['a1', 'b1', 'c1', 'd1']);
  assert.equal(state.size(), records.length);
  assert.deepEqual(state.members().find(m => m.author === KC), { author: KC, machine: MC });
  assert.deepEqual(state.tip(KD), { seq: 1, hash: eventHash(records[6]) }, '资格链只含资格事件，发言不推进它');
  assert.equal(records.at(-1).id, `${GROUP}/e/1/1`);
});

test('admit 只是邀请：受邀人签 join 之前发言、拉人、改名、退群、发邻居一律不入账；签了 join 才成为成员', () => {
  const state = fresh(), a = actor(KA, MA), b = actor(KB, MB);
  feed(state, a.sign('create', { nonce: NONCE, title: 't' }));
  const admitB = a.sign('admit', { invitee: KB, inviteeMachine: MB });
  feed(state, admitB);
  const notMine = { hash: eventHash(admitB), seq: 1 };
  assert.deepEqual(feed(state,
    b.draft('text', { text: 'hi' }, { term: notMine }), // 任期指向的不是本人的入群事件
    b.draft('profile', { title: 'x', revision: 1 }, { term: notMine }),
    b.draft('admit', { invitee: KC, inviteeMachine: MC }),
    b.draft('leave'),
    b.neighbors([KA], { termHash: eventHash(admitB) }),
  ), ['rejected', 'rejected', 'rejected', 'rejected', 'rejected']);
  // 编造的任期只能一直待决，入群后也对不上，永远不会入账。
  assert.deepEqual(feed(state, b.draft('text', { text: '编的' }, { term: FAKE_TERM })), ['pending']);
  assert.deepEqual(membersOf(state), [KA]);
  assert.deepEqual(feed(state, a.draft('admit', { invitee: KA, inviteeMachine: MA })), ['rejected'], '不能邀请自己');
  assert.deepEqual(feed(state, b.sign('join', { admitHash: eventHash(admitB) }), b.sign('text', { text: 'hi' })), ['accepted', 'accepted']);
  assert.deepEqual(membersOf(state), [KA, KB].sort());
  assert.deepEqual(texts(state), ['hi']);
});

test('join 须对得上邀请：受邀人、受邀机器、指向的确是 admit', () => {
  const state = fresh(), a = actor(KA, MA), b = actor(KB, MB), c = actor(KC, MC);
  const create = a.sign('create', { nonce: NONCE, title: 't' }), admitB = a.sign('admit', { invitee: KB, inviteeMachine: MB });
  feed(state, create, admitB);
  assert.deepEqual(feed(state,
    c.draft('join', { admitHash: eventHash(admitB) }), // 邀的不是 C
    b.draft('join', { admitHash: eventHash(admitB) }, { by: MB2 }), // 邀的是 MB 这台
    b.draft('join', { admitHash: eventHash(create) }), // 指向的不是 admit
  ), ['rejected', 'rejected', 'rejected']);
  assert.deepEqual(feed(state, b.sign('join', { admitHash: eventHash(admitB) })), ['accepted']);
  assert.deepEqual(feed(state, b.draft('join', { admitHash: eventHash(admitB) })), ['rejected'], '已是成员不能再 join');
});

test('退群：不能再发言拉人；之前拉的人不连坐（先收 leave 后收 join 也一样）；旧邀请不能重入，新邀请沿原链重入', () => {
  const a = actor(KA, MA), b = actor(KB, MB), c = actor(KC, MC);
  const create = a.sign('create', { nonce: NONCE, title: 't' }), admitB = a.sign('admit', { invitee: KB, inviteeMachine: MB });
  const joinB = b.sign('join', { admitHash: eventHash(admitB) }), oldTerm = b.term, admitC = b.sign('admit', { invitee: KC, inviteeMachine: MC });
  const leaveB = b.sign('leave'), joinC = c.sign('join', { admitHash: eventHash(admitC) });
  assert.equal(leaveB.body.lastEventSeq, 0);
  const state = fresh();
  assert.ok(feed(state, create, admitB, joinB, admitC, leaveB, joinC).every(s => s === 'accepted'));
  assert.deepEqual(membersOf(state), [KA, KC].sort());
  assert.deepEqual(feed(state, b.draft('text', { text: 'x' }, { term: oldTerm }), b.draft('admit', { invitee: KD, inviteeMachine: MC }), b.draft('leave')),
    ['rejected', 'rejected', 'rejected']);
  assert.deepEqual(feed(state, c.sign('text', { text: 'c 照常发言' })), ['accepted']);
  // 旧邀请重放：被拒；把 seq 重置成 1 另起一条链：与已有的 seq 1 冲突。
  assert.deepEqual(feed(state, b.draft('join', { admitHash: eventHash(admitB) })), ['rejected']);
  assert.deepEqual(feed(state, b.draft('join', { admitHash: eventHash(admitC) }, { at: 1 })), ['conflict']);
  const again = a.sign('admit', { invitee: KB, inviteeMachine: MB, afterLeaveHash: eventHash(leaveB) });
  const rejoin = b.sign('join', { admitHash: eventHash(again) });
  assert.equal(rejoin.body.seq, 4);
  assert.deepEqual(feed(state, again, rejoin, b.sign('text', { text: '回来了' })), ['accepted', 'accepted', 'accepted']);
  assert.deepEqual(membersOf(state), [KA, KB, KC].sort());
  assert.deepEqual(texts(state), ['c 照常发言', '回来了']);
  assert.equal(state.readTexts().messages.at(-1).id, `${KB}/4/1`, '新任期的内容挂在新的 termSeq 下');
});

test('afterLeaveHash：在职时预签的邀请（null 或旧 leave 摘要）退群后都不能重入，两端收到 admit 与 leave 的先后不同结果也一样', () => {
  const a = actor(KA, MA), b = actor(KB, MB);
  const create = a.sign('create', { nonce: NONCE, title: 't' }), admit1 = a.sign('admit', { invitee: KB, inviteeMachine: MB });
  const join1 = b.sign('join', { admitHash: eventHash(admit1) }), leave1 = b.sign('leave');
  const admit2 = a.sign('admit', { invitee: KB, inviteeMachine: MB, afterLeaveHash: eventHash(leave1) });
  const join2 = b.sign('join', { admitHash: eventHash(admit2) });
  // B 在职期间 A 预签两条：afterLeaveHash 为 null、为上一次 leave 的摘要。
  const preNull = a.sign('admit', { invitee: KB, inviteeMachine: MB }), preOld = a.sign('admit', { invitee: KB, inviteeMachine: MB, afterLeaveHash: eventHash(leave1) });
  const leave2 = b.sign('leave');
  const tries = [b.draft('join', { admitHash: eventHash(preNull) }), b.draft('join', { admitHash: eventHash(preOld) }), b.draft('join', { admitHash: eventHash(admit1) })];
  const proper = a.sign('admit', { invitee: KB, inviteeMachine: MB, afterLeaveHash: eventHash(leave2) });
  const join3 = b.sign('join', { admitHash: eventHash(proper) });
  const base = [create, admit1, join1, leave1, admit2, join2];
  const outcomes = [[preNull, preOld, leave2], [leave2, preNull, preOld], [preNull, leave2, preOld]].map(order => {
    const state = fresh();
    assert.ok(feed(state, ...base, ...order).every(s => s === 'accepted'));
    return { statuses: feed(state, ...tries, proper, join3), members: membersOf(state), size: state.size() };
  });
  assert.deepEqual(outcomes[0].statuses, ['rejected', 'rejected', 'rejected', 'accepted', 'accepted']);
  assert.deepEqual(outcomes[1], outcomes[0]);
  assert.deepEqual(outcomes[2], outcomes[0]);
  assert.deepEqual(outcomes[0].members, [KA, KB].sort());
  // 首次入群的邀请 afterLeaveHash 须为 null。
  const c = actor(KC, MC), state = fresh();
  const withLeave = a.draft('admit', { invitee: KC, inviteeMachine: MC, afterLeaveHash: eventHash(leave1) }, { at: 2, prevHash: eventHash(create) });
  assert.deepEqual(feed(state, create, withLeave, c.draft('join', { admitHash: eventHash(withLeave) })), ['accepted', 'accepted', 'rejected']);
});

test('一人一机：同作者换机器签的发言、重入、邻居、admit 一律被拒', () => {
  const { state, a, b } = withB();
  assert.deepEqual(feed(state,
    b.draft('text', { text: 'x' }, { by: MB2 }),
    b.draft('admit', { invitee: KC, inviteeMachine: MC }, { by: MB2 }),
    b.neighbors([KA], { by: MB2 }),
    a.draft('text', { text: 'x' }, { by: MX }),
  ), ['rejected', 'rejected', 'rejected', 'rejected']);
  // 退群后拿到发给另一台机器的新邀请，也不能换机器重入。
  const leave = b.sign('leave');
  const toB2 = a.sign('admit', { invitee: KB, inviteeMachine: MB2, afterLeaveHash: eventHash(leave) });
  assert.deepEqual(feed(state, leave, toB2, b.draft('join', { admitHash: eventHash(toB2) }, { by: MB2 })), ['accepted', 'accepted', 'rejected']);
  assert.deepEqual(membersOf(state), [KA]);
});

test('分叉：同一资格 seq 或同一任期内容 seq，相同原件幂等，不同原件按首见为准拒收并记冲突', () => {
  const state = fresh(), a = actor(KA, MA);
  const create = a.sign('create', { nonce: NONCE, title: 't' }), first = a.draft('text', { text: '首见' }), fork = a.draft('text', { text: '分叉' });
  assert.deepEqual(feed(state, create, first, { ...first, receivedAt: 9 }, fork, first), ['accepted', 'accepted', 'duplicate', 'conflict', 'duplicate']);
  assert.equal(state.size(), 2);
  assert.deepEqual(texts(state), ['首见']);
  assert.deepEqual(state.conflicts(), [{ author: KA, id: first.id, hash: eventHash(fork) }]);
});

test('乱序到达：资格 seq 3 先于 2、join 先于 admit、admit 与内容先于 create，都经待决池级联收敛', () => {
  const { records } = chain();
  const inOrder = fresh();
  feed(inOrder, ...records);
  const reversed = fresh(), statuses = feed(reversed, ...records.toReversed());
  assert.equal(statuses.at(-1), 'accepted', '最后到的 create 落地后全部级联入账');
  assert.ok(statuses.slice(0, -1).every(s => s === 'pending'));
  assert.equal(reversed.pendingCount(), 0);
  assert.deepEqual(membersOf(reversed), membersOf(inOrder));
  assert.deepEqual(texts(reversed).sort(), texts(inOrder).sort());

  // 再打乱几次：成员、群名、入账集合都与按序一致。
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  for (let round = 0; round < 20; round++) {
    const shuffled = records.toSorted(() => random() - 0.5), state = fresh();
    feed(state, ...shuffled);
    assert.deepEqual(membersOf(state), membersOf(inOrder));
    assert.equal(state.size(), records.length);
    assert.equal(state.pendingCount(), 0);
  }

  const a = actor(KA, MA), state = fresh();
  const create = a.sign('create', { nonce: NONCE, title: 't' }), hello = a.sign('text', { text: 'hello' });
  const two = a.sign('admit', { invitee: KB, inviteeMachine: MB }), three = a.sign('admit', { invitee: KC, inviteeMachine: MC });
  assert.deepEqual(feed(state, three, three, hello), ['pending', 'pending', 'pending']);
  assert.equal(state.pendingCount(), 2);
  assert.equal(state.accept(create, MA).appended.length, 2, 'create 落地带出 hello；缺资格 seq 2 时 3 仍待决');
  assert.equal(state.accept(two, MA).appended.length, 2);
  assert.deepEqual(texts(state), ['hello']);
  assert.equal(state.pendingCount(), 0);
});

test('待决池：级联中判定为非法的移出；池子有界，超出淘汰最旧', () => {
  const a = actor(KA, MA), b = actor(KB, MB), state = fresh();
  const create = a.sign('create', { nonce: NONCE, title: 't' });
  const forged = b.draft('text', { text: 'x' }, { term: FAKE_TERM });
  assert.deepEqual(feed(state, a.draft('admit', { invitee: KB, inviteeMachine: MB }, { at: 2, prevHash: 'f'.repeat(64) }), forged), ['pending', 'pending']);
  feed(state, create);
  assert.equal(state.pendingCount(), 1, 'A 的资格 seq 2 prevHash 不符，判定后移出；B 的任期仍未知');
  const flood = fresh();
  for (let seq = 1; seq < MAX_PENDING + 12; seq++) flood.accept(a.draft('text', { text: `${seq}` }, { at: seq, term: FAKE_TERM }), MA);
  assert.equal(flood.pendingCount(), MAX_PENDING);
});

test('profile：最高 revision 胜，同 revision 按 eventHash 字典序，不看 sentAt 与到达顺序', () => {
  const { records, b, c, d } = chain();
  const p1 = b.sign('profile', { title: 'B 改名', revision: 2, sentAt: 9e12 });
  const p2 = c.sign('profile', { title: 'C 改名', revision: 2, sentAt: 1 });
  const p3 = d.sign('profile', { title: 'D 旧版', revision: 1, sentAt: 9.9e12 });
  const winner = eventHash(p1) > eventHash(p2) ? 'B 改名' : 'C 改名';
  for (const order of [[p1, p2, p3], [p3, p2, p1], [p2, p3, p1]]) {
    const state = fresh();
    feed(state, ...records);
    assert.equal(state.title(), '小组');
    assert.ok(feed(state, ...order).every(s => s === 'accepted'));
    assert.equal(state.title(), winner);
  }
  const state = fresh(), later = chain();
  feed(state, ...later.records, later.d.sign('profile', { title: 'D 新版', revision: 3 }), later.d.sign('leave'));
  assert.equal(state.title(), 'D 新版', '退群不撤销封存范围内已生效的改名');
});

test('lastEventSeq：退群封存本任期内容上限，之后补到的历史照收、越界的拒收；越界的先到则作废，两种顺序可见结果一样', () => {
  const a = actor(KA, MA), b = actor(KB, MB);
  const create = a.sign('create', { nonce: NONCE, title: 't' }), admitB = a.sign('admit', { invitee: KB, inviteeMachine: MB });
  const joinB = b.sign('join', { admitHash: eventHash(admitB) }), term = b.term;
  const t1 = b.sign('text', { text: 'b1' }), t2 = b.sign('text', { text: 'b2' }), p = b.draft('profile', { title: '越界改名', revision: 5 }, { at: 3 });
  const leave = b.sign('leave'), forged = b.draft('text', { text: '退群后' }, { at: 4, term });
  assert.equal(leave.body.lastEventSeq, 2);
  const base = [create, admitB, joinB];
  const early = fresh();
  assert.ok(feed(early, ...base, t1, p, forged, leave, t2).every(s => s === 'accepted'), '越界的先于 leave 到：先入账，leave 落地后作废');
  const late = fresh();
  assert.deepEqual(feed(late, ...base, t1, leave, t2, p, forged), ['accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'accepted', 'rejected', 'rejected']);
  for (const state of [early, late]) {
    assert.deepEqual(texts(state), ['b1', 'b2'], '封存范围内晚到的 b2 照收');
    assert.equal(state.title(), 't', '越界的改名不算');
    assert.ok(!state.exportEvents({ limit: 100 }).events.some(e => e.body.text === '退群后' || e.body.title === '越界改名'));
  }
});

test('neighbors：绑定当前任期、只留最高 seq、不进永久日志；换机器、非成员、旧任期一律被拒，退群后清除', () => {
  const state = fresh(), { records, a, b } = chain();
  feed(state, ...records);
  const size = state.size();
  assert.equal(state.accept(b.neighbors([KA, KC]), MB).neighbors, true);
  const newer = b.neighbors([KC]);
  assert.deepEqual(feed(state, newer, b.neighbors([KD], { at: 1 }), b.neighbors([KD], { at: 2 })), ['accepted', 'stale', 'stale']);
  assert.deepEqual(state.neighbors(), { [KB]: newer });
  assert.deepEqual(feed(state, b.neighbors([KB]), b.neighbors([KA, KA]), actor(KX, MX).neighbors([KA]), b.neighbors([KA], { termHash: 'e'.repeat(64) })),
    ['rejected', 'rejected', 'rejected', 'rejected']);
  assert.equal(state.size(), size);
  assert.ok(state.exportEvents({ limit: 100 }).events.every(e => e.kind === GROUP_EVENT_KIND));
  const oldTerm = b.term.hash, leave = b.sign('leave');
  assert.equal(state.accept(leave, MB).neighbors, true);
  assert.deepEqual(state.neighbors(), {});
  assert.deepEqual(feed(state, b.neighbors([KA], { termHash: oldTerm })), ['rejected']);
  // 重入后旧任期的快照（哪怕 seq 更高）仍被拒，新任期的照收。
  const again = a.sign('admit', { invitee: KB, inviteeMachine: MB, afterLeaveHash: eventHash(leave) });
  feed(state, again, b.sign('join', { admitHash: eventHash(again) }));
  assert.deepEqual(feed(state, b.neighbors([KA], { termHash: oldTerm, at: 99 }), b.neighbors([KC])), ['rejected', 'accepted']);
  assert.equal(state.neighbors()[KB].body.termHash, b.term.hash);
});

test('拉黑：X 先发言再邀请 C，过滤掉 X 发言的导出页灌进空白接收端，X 的 admit 与 C 的 join 照样入账', () => {
  const { state, x } = withX(), c = actor(KC, MC);
  feed(state, x.sign('text', { text: 'x 先说一句' }));
  const admitC = x.sign('admit', { invitee: KC, inviteeMachine: MC });
  assert.deepEqual(feed(state, admitC, c.sign('join', { admitHash: eventHash(admitC) }), c.sign('text', { text: 'c' })), ['accepted', 'accepted', 'accepted']);
  const blocked = new Set([KX]);
  assert.deepEqual(texts(state, { blocked }), ['c']);
  const page = state.exportEvents({ blocked, limit: 100 });
  assert.ok(!page.events.some(e => e.author === KX && e.body.type === 'text'));
  const peer = fresh();
  assert.ok(feed(peer, ...page.events).every(s => s === 'accepted'));
  assert.equal(peer.pendingCount(), 0);
  assert.deepEqual(membersOf(peer), [KA, KC, KX].sort());
  assert.deepEqual(texts(peer), ['c']);
});

test('拉黑后读消息：跨连续空洞凑满一页、不空页中断，解除拉黑立即可见', () => {
  const { state, a, x } = withX();
  const says = (who, text) => feed(state, who.sign('text', { text }));
  says(a, 'm1'); says(a, 'm2');
  for (let i = 1; i <= 5; i++) says(x, `x${i}`);
  says(a, 'm3');
  says(x, 'x6');
  const blocked = new Set([KX]);
  let page = state.readTexts({ limit: 2, blocked });
  assert.deepEqual(page.messages.map(m => m.text), ['m2', 'm3']);
  assert.equal(page.more, true);
  page = state.readTexts({ before: page.messages[0].cursor, limit: 2, blocked });
  assert.deepEqual(page.messages.map(m => m.text), ['m1']);
  assert.equal(page.more, false);
  page = state.readTexts({ after: '2', limit: 1, blocked });
  assert.deepEqual(page.messages.map(m => m.text), ['m3'], '跳过 5 条被拉黑的');
  assert.equal(page.more, false, '其后只剩被拉黑的 x6');
  assert.deepEqual(state.readTexts({ after: page.cursor, blocked }), { messages: [], cursor: null, more: false });
  assert.deepEqual(state.readTexts({ before: '3', limit: 1, blocked }).messages.map(m => m.cursor), ['2']);
  // 游标就是 localSeq：拉黑与否不变。
  assert.equal(page.messages[0].cursor, '8');
  assert.equal(page.messages[0].id, `${KA}/1/3`);
  assert.equal(state.readTexts({ limit: 100 }).messages.length, 9);
  assert.deepEqual(texts(state, { blocked: new Set() }).slice(-2), ['m3', 'x6']);
});

test('对外导出同步页：跳过被拉黑者的 text、保留资格事件，游标推进过跳过项', () => {
  const { state, a, x } = withX();
  const c = actor(KC, MC), admitC = x.sign('admit', { invitee: KC, inviteeMachine: MC });
  feed(state, x.sign('text', { text: 'x1' }), x.sign('text', { text: 'x2' }), admitC, c.sign('join', { admitHash: eventHash(admitC) }),
    x.sign('text', { text: 'x3' }), a.sign('text', { text: 'm1' }), x.sign('text', { text: 'x4' }), x.sign('text', { text: 'x5' }));
  const blocked = new Set([KX]), all = state.exportEvents({ limit: 100 });
  assert.equal(all.events.length, state.size());
  assert.deepEqual(all, { events: all.events, nextCursor: String(state.size()), more: false });
  const shown = [];
  let cursor, page;
  do {
    page = state.exportEvents({ after: cursor, limit: 2, blocked });
    shown.push(...page.events);
    assert.ok(cursor === undefined || Number(page.nextCursor) > Number(cursor), '游标严格前进');
    cursor = page.nextCursor;
  } while (page.more);
  assert.equal(cursor, String(state.size()), '末尾被跳过的也推进到底');
  assert.deepEqual(shown.map(e => e.body.type), ['create', 'admit', 'join', 'admit', 'join', 'text']);
  assert.equal(shown.at(-1).body.text, 'm1');
  assert.deepEqual(state.exportEvents({ after: cursor, blocked }), { events: [], nextCursor: cursor, more: false });
  assert.deepEqual(fresh().exportEvents(), { events: [], nextCursor: null, more: false });
  const peer = fresh();
  feed(peer, ...shown);
  assert.deepEqual(membersOf(peer), [KA, KC, KX].sort());
});

test('不可变隔离：改提交后的输入、导出页、邻居查询与验收结果，都改不动状态机内部数据', () => {
  const { state, a, x } = withX();
  const text = a.sign('text', { text: '原文' }), nb = x.neighbors([KA]);
  const result = state.accept(text, MA);
  feed(state, nb);
  const hash = eventHash(text);
  text.body.text = '篡改输入';
  nb.body.peers.push(KB);
  result.appended[0].record.body.text = '篡改结果';
  const page = state.exportEvents({ limit: 100 });
  page.events.at(-1).body.text = '篡改导出';
  page.events[0].body.title = '篡改群名';
  state.neighbors()[KX].body.peers.push(KC);
  assert.deepEqual(texts(state), ['原文']);
  assert.equal(state.title(), '小组');
  assert.deepEqual(state.neighbors()[KX].body.peers, [KA]);
  const again = state.exportEvents({ limit: 100 }).events.at(-1);
  assert.equal(again.body.text, '原文');
  assert.equal(eventHash(again), hash);
  assert.deepEqual(feed(state, again), ['duplicate']);
});

test('读与导出的参数：游标、limit 不合法抛 invalid_input', () => {
  const state = fresh();
  for (const options of [{ after: '0' }, { after: 'x' }, { before: '1', after: '1' }, { limit: 0 }, { limit: 101 }]) {
    assert.throws(() => state.readTexts(options), { code: 'invalid_input' });
  }
  assert.throws(() => state.exportEvents({ after: '01' }), { code: 'invalid_input' });
  assert.throws(() => state.exportEvents({ limit: 1.5 }), { code: 'invalid_input' });
});

// 加好友事件：fixtures 的 version 是 1，有效期上限即 1 + 24h。
const EXPIRES = 1 + 86_400_000, REQUEST_ID = 'aaaaaaaa-2222-4333-8444-555555555555';
const INVITE = { control: 'https://control.invalid', authKey: 'k', scope: 'coda-tailnet/https://test.invalid', peerNode: 'n', bindingToken: 't' };
const requestFields = (from, to, toMachineKey, inbox = generateX25519KeyPair()) => ({
  to, toMachineKey, requestId: REQUEST_ID, expires: EXPIRES,
  sealedRequest: sealFriendRequest({ id: REQUEST_ID, author: from.author }, { group: GROUP, termHash: from.term.hash, requester: from.author, target: to, requestId: REQUEST_ID, inboxPublicKey: inbox.publicKey }),
});
const inviteFields = (from, to, header = {}) => ({
  to, requestId: REQUEST_ID, expires: EXPIRES,
  envelope: sealFriendInviteEnvelope(INVITE, { requestId: REQUEST_ID, expectedAuthor: to, issuerAuthor: from.author, issuerMachine: 'machine-1', scope: INVITE.scope,
    expires: EXPIRES, recipientPublicKey: generateX25519KeyPair().publicKey, ...header }),
});
const types = list => list.map(one => one.record.body.type);

test('neighbors.inboxPublicKey：合规才收、按当前任期最新快照给出；旧快照不带也照收；换机器签、非法公钥、退群后都不认', () => {
  const { state, b } = withB(), first = generateX25519KeyPair().publicKey, second = generateX25519KeyPair().publicKey;
  const withKey = (record, inboxPublicKey) => ({ ...record, body: { ...record.body, inboxPublicKey } });
  assert.deepEqual(feed(state, b.neighbors([KA])), ['accepted'], '历史快照不带 inboxPublicKey');
  assert.equal(state.inboxPublicKey(KB), null);
  assert.deepEqual(feed(state, withKey(b.neighbors([KA]), first)), ['accepted']);
  assert.equal(state.inboxPublicKey(KB), first);
  const zero = Buffer.alloc(32).toString('base64url');
  assert.deepEqual(feed(state, withKey(b.neighbors([KA]), zero), withKey(b.neighbors([KA]), `${first}=`), withKey(b.neighbors([KA]), first.slice(1)),
    withKey(b.neighbors([KA]), 7), withKey(b.neighbors([KA], { by: MB2 }), second)), ['rejected', 'rejected', 'rejected', 'rejected', 'rejected']);
  assert.equal(state.inboxPublicKey(KB), first);
  assert.deepEqual(feed(state, withKey(b.neighbors([KA]), second)), ['accepted'], '轮换后的新公钥');
  assert.equal(state.inboxPublicKey(KB), second);
  assert.equal(state.inboxPublicKey(KA), null);
  feed(state, b.sign('leave'));
  assert.equal(state.inboxPublicKey(KB), null);
});

test('friend-request / friend-invite：合规的入账进只读索引，绝不进消息、localSeq 与 text 计数；同步页照常转发', () => {
  const { state, a, b } = withB();
  feed(state, a.sign('text', { text: 'hi' }));
  const request = b.sign('friend-request', requestFields(b, KA, MA)), invite = a.sign('friend-invite', inviteFields(a, KB));
  const results = [request, invite].map(record => state.accept(record, MB === record.cert.key ? MB : MA));
  assert.deepEqual(results.map(r => r.status), ['accepted', 'accepted']);
  assert.deepEqual(results.flatMap(r => r.appended.map(one => one.record.body.type)), ['friend-request', 'friend-invite']);
  assert.deepEqual(texts(state), ['hi']);
  assert.equal(state.textCount(), 1);
  assert.equal(state.localSeqOf(eventHash(request)), null);
  assert.equal(state.localSeqOf(eventHash(invite)), null);
  assert.deepEqual(state.friendEvents(), [{ record: request, hash: eventHash(request) }, { record: invite, hash: eventHash(invite) }]);
  assert.deepEqual(feed(state, request), ['duplicate']);
  assert.deepEqual(types(state.exportEvents({ limit: 100 }).events.map(record => ({ record }))).slice(-3), ['text', 'friend-request', 'friend-invite']);
  // 拉黑签发人：索引与同步页都不出，消息不受影响；解除立即可见。
  const blocked = new Set([MB]);
  assert.deepEqual(types(state.friendEvents({ blocked })), ['friend-invite']);
  assert.ok(!state.exportEvents({ limit: 100, blocked }).events.some(e => e.body.type === 'friend-request'));
  assert.deepEqual(texts(state, { blocked }), ['hi']);
  assert.deepEqual(types(state.friendEvents()), ['friend-request', 'friend-invite']);
  // 拿到的是拷贝。
  state.friendEvents()[0].record.body.to = KX;
  assert.equal(state.friendEvents()[0].record.body.to, KA);
});

test('friend-request / friend-invite：字段多少、目标、requestId、有效期、密封件、封套 header 不合规一律拒收，不落入 text/profile 校验', () => {
  const { state, a, b } = withB(), good = requestFields(b, KA, MA), invite = inviteFields(a, KB);
  const header = invite.envelope.header;
  const bad = [
    b.draft('friend-request', { ...good, extra: 1 }),
    b.draft('friend-request', { ...good, text: 'x' }),
    (({ sealedRequest, ...rest }) => b.draft('friend-request', rest))(good),
    b.draft('friend-request', { ...good, to: KB }),
    b.draft('friend-request', { ...good, to: 'x' }),
    b.draft('friend-request', { ...good, toMachineKey: 'x' }),
    b.draft('friend-request', { ...good, requestId: REQUEST_ID.toUpperCase() }),
    b.draft('friend-request', { ...good, expires: EXPIRES + 1 }),
    b.draft('friend-request', { ...good, expires: 0 }),
    b.draft('friend-request', { ...good, sealedRequest: { ...good.sealedRequest, v: 2 } }),
    b.draft('friend-request', { ...good, sealedRequest: { ...good.sealedRequest, extra: 1 } }),
    b.draft('friend-request', { ...good, sealedRequest: { ...good.sealedRequest, tag: `${good.sealedRequest.tag}=` } }),
    a.draft('friend-invite', { ...invite, extra: 1 }),
    a.draft('friend-invite', { ...invite, toMachineKey: MB }),
    a.draft('friend-invite', { ...invite, to: KA }),
    a.draft('friend-invite', { ...invite, requestId: 'aaaaaaaa-2222-4333-8444-666666666666' }),
    a.draft('friend-invite', { ...invite, expires: EXPIRES - 1 }),
    a.draft('friend-invite', inviteFields(a, KB, { issuerAuthor: KC })),
    a.draft('friend-invite', inviteFields(a, KB, { expectedAuthor: KC })),
    a.draft('friend-invite', { ...invite, envelope: { ...invite.envelope, header: { ...header, extra: 1 } } }),
    a.draft('friend-invite', { ...invite, envelope: { ...invite.envelope, tag: invite.envelope.tag.slice(1) } }),
    a.draft('friend-invite', { ...invite, envelope: { ...invite.envelope, header: { ...header, requestId: REQUEST_ID.toUpperCase() } }, requestId: REQUEST_ID.toUpperCase() }),
  ];
  assert.deepEqual(feed(state, ...bad), bad.map(() => 'rejected'));
  assert.deepEqual(state.friendEvents(), []);
  // 别人代发（作者是 B、却以 A 的身份做 issuer）同样被拒：issuerAuthor 须是事件作者。
  assert.deepEqual(feed(state, b.draft('friend-invite', inviteFields(a, KA))), ['rejected']);
  assert.deepEqual(feed(state, b.sign('friend-request', good), a.sign('friend-invite', invite)), ['accepted', 'accepted']);
});

test('friend-request：退群封存上限之外的作废，不进只读索引', () => {
  const { state, b } = withB();
  const kept = b.sign('friend-request', requestFields(b, KA, MA)), beyond = b.draft('friend-request', requestFields(b, KA, MA), { at: 2 });
  const leave = b.sign('leave');
  assert.equal(leave.body.lastEventSeq, 1);
  assert.deepEqual(feed(state, kept, beyond, leave), ['accepted', 'accepted', 'accepted']);
  assert.deepEqual(state.friendEvents().map(one => one.hash), [eventHash(kept)]);
  assert.ok(!state.exportEvents({ limit: 100 }).events.some(e => eventHash(e) === eventHash(beyond)));
});

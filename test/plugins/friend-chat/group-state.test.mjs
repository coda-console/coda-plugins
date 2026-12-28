import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventHash, signerOf } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { LATE_MS, MAX_NODES, MAX_PENDING, createGroupState } from '../../../plugins/friend-chat/lib/group-state.mjs';
import { GROUP, KA, KB, KC, KD, KX, MA, MB, MB2, MC, MX, NONCE, T0, actor, chain, feed, key } from './group-fixtures.mjs';

const fresh = () => createGroupState(GROUP);
const texts = (state, options) => state.readTexts(options).messages.map(m => m.text);
const membersOf = state => state.members().map(m => m.author).sort();
function withB() {
  const state = fresh(), a = actor(KA, MA), b = actor(KB, MB);
  const create = a.sign('create', { nonce: NONCE, title: '小组' });
  const admit = a.sign('admit', { invitee: KB });
  feed(state, create, admit, b.sign('join', { admitHash: eventHash(admit) }));
  return { state, a, b };
}
const outcome = state => ({ members: membersOf(state), title: state.title(), texts: state.readTexts({ limit: 100 }).messages.map(m => m.id).sort(), pending: state.pendingCount() });
// 固定种子的洗牌，失败了能重现。
function shuffler(seed) {
  let seedState = seed;
  return records => {
    const order = [...records];
    for (let i = order.length - 1; i > 0; i--) {
      seedState = (Math.imul(seedState, 1664525) + 1013904223) >>> 0;
      const j = Math.floor(seedState / 2 ** 32 * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    return order;
  };
}

test('乱序收敛：同一批事件任意顺序到达，名单、群名与可见内容都一样（固定种子）', () => {
  const { records, a, b, c, d } = chain(), push = record => { records.push(record); return record; };
  // 退群、退群后的邀请与重入、两台同时入群、改名撞同一时刻、另一台的发言。
  const old = c.term;
  push(c.sign('text', { text: 'c2' }));
  push(c.sign('leave'));
  const again = push(d.sign('admit', { invitee: KC }));
  push(c.sign('join', { admitHash: eventHash(again) }));
  push(c.draft('join', { admitHash: eventHash(again) }, { by: key(0xc9) }));
  push(c.sign('text', { text: 'c3' }));
  push(c.draft('text', { text: '旧的一期里补签' }, { term: old, at: T0 + 99_000_000 }));
  push(a.sign('profile', { title: '甲' }, { at: T0 + 50_000_000 }));
  push(b.sign('profile', { title: '乙' }, { at: T0 + 50_000_000 }));
  push(b.sign('leave', {}, { at: T0 + 60_000_000 }));
  const admitX = push(b.draft('admit', { invitee: KX }, { at: T0 + 60_000_001 }));
  push(actor(KX, MX).sign('join', { admitHash: eventHash(admitX) }));
  push(d.draft('text', { text: 'd2' }, { by: key(0xd9) }));
  const first = fresh();
  feed(first, ...records);
  const expected = outcome(first), shuffle = shuffler(20261227);
  assert.deepEqual([expected.members, expected.pending], [[KA, KC, KD, KX], 0]);
  assert.ok(['甲', '乙'].includes(expected.title));
  for (let i = 0; i < 30; i++) {
    const state = fresh(), order = shuffle(records);
    feed(state, ...order);
    assert.deepEqual(outcome(state), expected, `第 ${i} 种：${order.map(one => records.indexOf(one))}`);
  }
});

test('迟到：签名时间比已见最新的早 5 分钟以上才标', () => {
  const { state, a } = withB();
  feed(state, a.draft('text', { text: '新' }, { at: T0 + 80_000_000 }), a.draft('text', { text: '刚好' }, { at: T0 + 80_000_000 - LATE_MS }), a.draft('text', { text: '迟到' }, { at: T0 + 80_000_000 - LATE_MS - 1 }));
  assert.deepEqual(state.readTexts().messages.map(one => [one.text, one.late ?? false]), [['新', false], ['刚好', false], ['迟到', true]]);
});

test('neighbors：一个人至多留 MAX_NODES 台，挤掉最久没更新的', () => {
  const { state, b } = withB();
  for (let i = 0; i <= MAX_NODES; i++) feed(state, b.neighbors([], { by: key(0x40 + i) }));
  assert.deepEqual(state.neighbors().map(one => one.cert.key), Array.from({ length: MAX_NODES }, (_, i) => key(0x41 + i)));
});

const a = actor(KA, MA), b = actor(KB, MB), c = actor(KC, MC);
const create = a.sign('create', { nonce: NONCE, title: '小组' });
const admit = a.sign('admit', { invitee: KB });
const join = b.sign('join', { admitHash: eventHash(admit) });
const joinOtherMachine = b.draft('join', { admitHash: eventHash(admit) }, { by: MB2 });
const admitC = b.sign('admit', { invitee: KC });
const joinC = c.sign('join', { admitHash: eventHash(admitC) });
const before = b.draft('text', { text: '退群前' }, { at: T0 + 100_000 });
const leave = b.draft('leave', {}, { at: T0 + 100_010 });
const after = b.draft('text', { text: '退群后' }, { at: T0 + 100_020 });
const earlierLeave = b.draft('leave', {}, { at: T0 + 99_999 });
const lateRename = b.draft('profile', { title: '退群后的群名' }, { at: T0 + 100_020 });
const clonedTerm = { by: MB2, term: eventHash(joinOtherMachine) };
const fromOtherMachine = b.draft('text', { text: '另一台说' }, clonedTerm);
const leaveOtherMachine = b.draft('leave', {}, clonedTerm);
const again = a.sign('admit', { invitee: KB });
const rejoin = b.draft('join', { admitHash: eventHash(again) });
const reentered = b.draft('text', { text: '重入后' }, { term: eventHash(rejoin), at: rejoin.version - 1 });
const wrongCreate = a.draft('create', { nonce: NONCE, title: '冒称建群' }, { by: MB });
const wrongJoin = c.draft('join', { admitHash: eventHash(admit) });
const notInvite = b.draft('join', { admitHash: eventHash(create) });
const foreignLeave = a.draft('leave', {}, { term: eventHash(join) });
const wrongRef = b.draft('leave', {}, { term: eventHash(admit) });
const prefix = [create, admit, join];

for (const { name, order, members, visible = [], voided = [], refused = [], waiting = 0 } of [
  { name: '建群 ID 必须与签名机器匹配', order: [wrongCreate, create], members: [KA],
    refused: [[wrongCreate, '群 ID 与创建者、机器、nonce 不符']] },
  { name: '签 join 之前，邀请和发言缺前置仍待决', order: [create, admit, admitC, joinC, before],
    members: [KA], waiting: 3 },
  { name: '待决的下游群籍随上游入群补齐', order: [joinC, admitC, join, admit, create, before],
    members: [KA, KB, KC], visible: ['退群前'] },
  { name: 'join 要由受邀者签且引用邀请', order: [...prefix, wrongJoin, notInvite], members: [KA, KB],
    refused: [[wrongJoin, '邀请不是发给这位作者的'], [notInvite, '邀请不是发给这位作者的']] },
  { name: 'leave 只能引用本人的入群事件', order: [...prefix, foreignLeave, wrongRef], members: [KA, KB],
    refused: [[foreignLeave, '引用的不是签发者本人的入群事件'], [wrongRef, '引用的不是入群事件']] },
  { name: '另一台可直接发言，同一封邀请开的一期退一次就全退', order: [...prefix, joinOtherMachine, fromOtherMachine, leaveOtherMachine],
    members: [KA], visible: ['另一台说'] },
  { name: '两封邀请开的两期各自结束，签名早于该期 join 的正文仍可补收', order: [...prefix, again, rejoin, leave, reentered],
    members: [KA, KB], visible: ['重入后'] },
  { name: '退群不影响下游，旧邀请的另一条 join 也不能重开一期', order: [...prefix, admitC, joinC, leave, joinOtherMachine],
    members: [KA, KC] },
  { name: '新邀请可重入', order: [...prefix, leave, again, rejoin, reentered], members: [KA, KB], visible: ['重入后'] },
  { name: '先到的退群后正文和改名作废，合法正文迟到仍收', order: [...prefix, after, lateRename, leave, before],
    members: [KA], visible: ['退群前'], voided: [after, lateRename] },
  { name: '先收到 leave 就拒收退群后的正文', order: [...prefix, leave, before, after], members: [KA], visible: ['退群前'],
    refused: [[after, '签于退群之后']] },
  { name: '多条 leave 取最早的签名时间', order: [...prefix, leave, before, earlierLeave],
    members: [KA], voided: [before] },
]) {
  test(`群籍：${name}`, () => {
    const state = fresh();
    const rejections = [], accepted = [];
    for (const event of order) {
      const result = state.accept(event, signerOf(event));
      if (result.status === 'rejected') rejections.push([event, result.reason]);
      accepted.push(...(result.appended ?? []).map(one => one.hash));
    }
    assert.deepEqual(membersOf(state), members);
    assert.deepEqual(texts(state), visible);
    assert.equal(state.title(), '小组');
    assert.equal(state.pendingCount(), waiting);
    const exported = new Set(state.exportEvents({ limit: 100 }).events.map(eventHash));
    assert.deepEqual(accepted.filter(hash => !exported.has(hash)).sort(), voided.map(eventHash).sort());
    assert.deepEqual(rejections, refused);
  });
}

test('改名按签名时间，时间相同时按哈希决胜', () => {
  const { state, a, b } = withB();
  const at = T0 + 60_000;
  const left = a.draft('profile', { title: '甲' }, { at });
  const right = b.draft('profile', { title: '乙' }, { at });
  const [winner, loser] = eventHash(left) > eventHash(right) ? [left, right] : [right, left];
  feed(state, winner, loser, a.draft('profile', { title: '更早' }, { at: at - 1 }));
  assert.equal(state.title(), winner.body.title);
});

test('待决池有界，未满足资格的事件不会提前入群', () => {
  const state = fresh();
  const outsider = actor(KX, MX);
  feed(state, ...Array.from({ length: MAX_PENDING + 1 }, (_, i) => outsider.draft('text', { text: String(i) })));
  assert.equal(state.pendingCount(), MAX_PENDING);
  assert.deepEqual(membersOf(state), []);
});

test('邻居按机器保留最新快照，退群撤下快照且不收旧期重投', () => {
  const { state, b } = withB();
  const older = b.neighbors([]), latest = b.neighbors([{ author: KA, machine: MA }]);
  const second = b.neighbors([], { by: MB2 });
  assert.deepEqual(feed(state, latest, older, second), ['accepted', 'stale', 'accepted']);
  assert.deepEqual(state.neighbors(), [latest, second]);
  const staleTerm = b.neighbors([]);
  feed(state, b.sign('leave'));
  assert.deepEqual(state.neighbors(), []);
  const { status, reason } = state.accept(staleTerm, MB);
  assert.deepEqual([status, reason], ['rejected', '快照不属于签发者在籍的一期']);
});

for (const [rule, blockedKey] of [['个人', KB], ['机器', MB]]) {
  test(`拉黑${rule}公钥：阅读与导出都跨过隐藏正文，资格事件仍可供自证`, () => {
    const { state, a, b } = withB();
    const c = actor(KC, MC);
    const admit = b.sign('admit', { invitee: KC });
    feed(state, a.sign('text', { text: '开头' }), b.sign('text', { text: '隐藏一' }),
      admit, c.sign('join', { admitHash: eventHash(admit) }), b.sign('text', { text: '隐藏二' }),
      c.sign('text', { text: '可见' }), b.sign('text', { text: '隐藏三' }));
    const blocked = new Set([blockedKey]);
    const { messages, more } = state.readTexts({ after: '1', limit: 1, blocked });
    assert.deepEqual([messages.map(one => [one.text, one.cursor]), more], [[['可见', '4']], false]);

    const peer = fresh();
    let after;
    for (;;) {
      const page = state.exportEvents({ after, limit: 2, blocked });
      feed(peer, ...page.events);
      if (!page.more) break;
      assert.ok(after === undefined || Number(page.nextCursor) > Number(after));
      after = page.nextCursor;
    }
    assert.deepEqual(membersOf(peer), [KA, KB, KC]);
    assert.deepEqual(texts(peer), ['开头', '可见']);
    assert.deepEqual(texts(state), ['开头', '隐藏一', '隐藏二', '可见', '隐藏三']);
  });
}

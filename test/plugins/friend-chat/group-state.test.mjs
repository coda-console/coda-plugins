import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventHash, signerOf } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { MAX_NODES, MAX_PENDING, createGroupState } from '../../../plugins/friend-chat/lib/group-state.mjs';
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
const outcome = state => ({ members: membersOf(state), title: state.title(), texts: state.readTexts({ limit: 100 }).messages, pending: state.pendingCount() });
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

test('消息按签名时间和哈希翻页，锚点隐藏后仍可双向读，节点同步仍按追加顺序', () => {
  const { state, a, b } = withB(), at = T0 + 500;
  const pair = ['甲', '乙'].map(text => a.draft('text', { text }, { at })).sort((x, y) => eventHash(x).localeCompare(eventHash(y)));
  const middle = b.draft('text', { text: '隐藏' }, { at: at + 1 }), end = a.draft('text', { text: '末尾', call: 'post' }, { at: at + 2 });
  const cursor = record => `${record.version}/${eventHash(record)}`;
  feed(state, end, middle);
  const after = state.exportEvents().nextCursor;
  feed(state, ...pair.toReversed());
  assert.deepEqual(state.exportEvents({ after }).events, pair.toReversed());
  assert.deepEqual(state.readTexts().messages.map(m => m.cursor), [...pair, middle, end].map(cursor));
  assert.equal(state.posted(KA, 'post').cursor, cursor(end));
  const blocked = new Set([KB]), page = state.readTexts({ before: cursor(middle), limit: 1, blocked });
  assert.deepEqual([page.cursor, page.more], [cursor(pair[1]), true]);
  assert.deepEqual(texts(state, { after: cursor(middle), blocked }), ['末尾']);
  assert.deepEqual(texts(state, { after: cursor(pair[0]), limit: 1 }), [pair[1].body.text]);
  assert.equal(state.head({ blocked: new Set([KA, KB]) }), null);
  assert.throws(() => state.readTexts({ before: '1' }), { code: 'invalid_input' });
});

test('同一组撤回与回应任意先后入账，读出的每一行和重复撤回回执一致', () => {
  const { records, a, b, c } = chain(), target = records.find(one => one.body.type === 'text');
  const message = `${target.author}/${eventHash(target)}`, reaction = value => ({ text: '回应', about: { message, change: 'reaction', value } });
  const events = [...records, b.sign('text', reaction('👍')), c.sign('text', reaction('❤️')), c.sign('text', reaction('👍'))];
  const recall = { message, change: 'recall' }, first = a.sign('text', { text: '撤回', about: recall }), second = a.sign('text', { text: '撤回', about: recall });
  const x = fresh(), y = fresh();
  feed(x, ...events);
  feed(y, ...events.toReversed());
  assert.deepEqual(x.readTexts(), y.readTexts());
  feed(x, first, second);
  feed(y, second, first);
  assert.deepEqual(x.readTexts(), y.readTexts());
  assert.equal(y.check(KA, { about: recall }).sent.cursor, `${first.version}/${eventHash(first)}`);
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
    const [first, last] = state.readTexts({ blocked }).messages;
    const { messages, more } = state.readTexts({ after: first.cursor, limit: 1, blocked });
    assert.deepEqual([messages.map(one => [one.text, one.cursor]), more], [[['可见', last.cursor]], false]);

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

// A 邀请 B 的几封与 B 的进出，版本依次递增；每行是入账的事件与此刻「已邀请」里 B 的那封。
{
  const a = actor(KA, MA), b = actor(KB, MB), x = actor(KX, MX), join = (who, admit) => who.sign('join', { admitHash: eventHash(admit) });
  const create = a.sign('create', { nonce: NONCE }), admitX = a.sign('admit', { invitee: KX }), joinX = join(x, admitX), prefix = [create, admitX, joinX];
  const unused = a.sign('admit', { invitee: KB }), used = a.draft('admit', { invitee: KB }, { by: MB2 }), joinB = join(b, used), during = a.sign('admit', { invitee: KB }), leaveB = b.sign('leave');
  const again = a.sign('admit', { invitee: KB }), latest = a.draft('admit', { invitee: KB }, { by: MB2 }), byOther = x.sign('admit', { invitee: KB });
  const leaveAgain = b.draft('leave', {}, { by: MB2, term: eventHash(joinB) }), rejoinB = join(b, latest), leaveLast = b.sign('leave');
  for (const [name, events, expected] of [
    ['没用过的算', [unused], unused],
    ['同一人几封只取最新的，本人哪台签的都算，不看到达先后', [used, unused], used],
    ['已在籍的不算，哪怕另有一封没用过', [unused, used, joinB], null],
    ['用过的、入群之前签的、入群之后退群之前签的，退群后都不算', [unused, used, joinB, during, leaveB], null],
    ['退群后重新邀请的算', [unused, used, joinB, leaveB, again], again],
    ['退群后又邀请几次，取最新的', [used, joinB, leaveB, latest, again], latest],
    ['退群之前入账的作废，哪怕签名时间比退群晚', [used, joinB, again, leaveB], null],
    ['退群之后入账的算，哪怕签名时间比退群早', [used, joinB, leaveB, during], during],
    ['新邀请之后又晚到同一期的一条 leave，仍算数', [used, joinB, leaveB, again, leaveAgain], again],
    ['进出过两期，按后一次退群算', [used, joinB, leaveB, again, latest, rejoinB, leaveLast], null],
    ['别人签的不算', [byOther], null],
  ]) test(`已邀请：${name}`, () => {
    const state = fresh();
    feed(state, ...prefix, ...events);
    assert.deepEqual(state.invited(KA), expected ? [{ author: KB, hash: eventHash(expected) }] : []);
  });
  for (const [name, events, probe, expected] of [
    ['用过的邀请算已用过，没用过的不算', [unused, used, joinB], state => [used, unused].map(admit => state.consumed(eventHash(admit))), [true, false]],
    ['leftAt 没退过为 0', [used, joinB], state => state.leftAt(KB), 0],
    ['leftAt 是最近一次退群的签名时间', [used, joinB, leaveB, again, latest, rejoinB, leaveLast], state => state.leftAt(KB), leaveLast.version],
  ]) test(`邀请的效力：${name}`, () => {
    const state = fresh();
    feed(state, ...prefix, ...events);
    assert.deepEqual(probe(state), expected);
  });
}

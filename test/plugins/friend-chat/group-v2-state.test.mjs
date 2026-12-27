// 群资格状态机与事件格式 v2：没有编号与链，资格只看「有哪些事件」，不看到达顺序。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GROUP_EVENT_KIND, canonicalJson, deriveGroupId, eventHash, eventId, qualification } from '../../../plugins/friend-chat/lib/v2/group-events.mjs';
import { LATE_MS, MAX_NODES, MAX_PENDING, createGroupState } from '../../../plugins/friend-chat/lib/v2/group-state.mjs';
import { generateX25519KeyPair, sealFriendInviteEnvelope, sealFriendRequest } from '../../../plugins/friend-chat/lib/group-seal.mjs';
import { isConversationId } from '../../../plugins/friend-chat/lib/identity.mjs';
import { GROUP, KA, KB, KC, KD, KX, MA, MB, MB2, MC, MX, NONCE, T0, actor, chain, eventRecord, feed, key } from './group-v2-fixtures.mjs';

const fresh = () => createGroupState(GROUP);
const texts = (state, options) => state.readTexts(options).messages.map(m => m.text);
const membersOf = state => state.members().map(m => m.author).sort();
const node = (author, machine) => ({ author, machine });
function withMember(author, machine) {
  const state = fresh(), a = actor(KA, MA), one = actor(author, machine), create = a.sign('create', { nonce: NONCE, title: '小组' }), admit = a.sign('admit', { invitee: author });
  assert.deepEqual(feed(state, create, admit, one.sign('join', { admitHash: eventHash(admit) })), ['accepted', 'accepted', 'accepted']);
  return { state, a, one, create, admit };
}
// 建群并让 X（或 B）入群：返回状态与签发人。
const withX = () => { const { one: x, ...rest } = withMember(KX, MX); return { ...rest, x }; };
const withB = () => { const { one: b, ...rest } = withMember(KB, MB); return { ...rest, b }; };
// 看得到的全部：在籍的人、群名、可见内容（按哈希）、加好友索引。
const outcome = state => ({ members: membersOf(state), title: state.title(), texts: state.readTexts({ limit: 100 }).messages.map(m => m.id).sort(), pending: state.pendingCount() });
// 固定种子的洗牌，失败了能重现。
function shuffler(seed) {
  let x = seed;
  const next = n => { x = (x * 1103515245 + 12345) % 2147483648; return x % n; };
  return list => { const out = [...list]; for (let i = out.length - 1; i > 0; i--) { const j = next(i + 1); [out[i], out[j]] = [out[j], out[i]]; } return out; };
}

test('deriveGroupId：确定性、36 字符、满足会话 ID 规则；任一输入不同就不同；输入不合法抛错', () => {
  assert.equal(deriveGroupId(KA, MA, NONCE), GROUP);
  assert.match(GROUP, /^grp:[0-9a-f]{32}$/);
  assert.ok(isConversationId(GROUP));
  for (const other of [[KB, MA, NONCE], [KA, MB, NONCE], [KA, MA, `${NONCE.slice(1)}0`]]) assert.notEqual(deriveGroupId(...other), GROUP);
  for (const bad of [['x', MA, NONCE], [KA, 'x', NONCE], [KA, MA, 'XYZ'], [KA, MA, undefined]]) assert.throws(() => deriveGroupId(...bad), TypeError);
});

test('eventHash：只看作者、种类、签名时间与正文，与签名、证书、键序无关；记录 ID 就是它', () => {
  const record = actor(KA, MA).sign('create', { nonce: NONCE, title: 't' }), hash = eventHash(record);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(record.id, `${GROUP}/${hash}`);
  assert.equal(eventHash({ ...record, sig: '别的', cert: { key: MB } }), hash);
  assert.equal(eventHash({ ...record, body: Object.fromEntries(Object.entries(record.body).reverse()) }), hash);
  for (const change of [{ author: KB }, { version: record.version + 1 }, { body: { ...record.body, title: 'u' } }]) assert.notEqual(eventHash({ ...record, ...change }), hash);
  assert.equal(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: null } }), '{"a":{"c":null,"d":[2,{"y":2,"z":1}]},"b":1}');
});

test('create：群 ID 须由作者、签名机器与 nonce 派生', () => {
  assert.deepEqual(feed(fresh(), actor(KA, MA).draft('create', { nonce: NONCE, title: 't' }, { by: MB })), ['rejected']);
  assert.deepEqual(feed(fresh(), actor(KB, MA).draft('create', { nonce: NONCE, title: 't' })), ['rejected']);
  const state = fresh(), create = actor(KA, MA).sign('create', { nonce: NONCE, title: 't' });
  assert.deepEqual(feed(state, create, create), ['accepted', 'duplicate']);
  assert.deepEqual([membersOf(state), state.title()], [[KA], 't']);
});

test('格式：v1 事件、种类、记录 ID、签名时间、引用与必填字段不合规一律拒收', () => {
  const { state, a, admit } = withB(), good = a.draft('text', { text: '好' });
  const re = change => { const record = { ...good, ...change, body: { ...good.body, ...change.body } }; return { ...record, id: change.id ?? eventId(record) }; };
  const bad = [
    re({ body: { v: 1 } }), re({ body: { v: 3 } }), re({ kind: `${GROUP_EVENT_KIND}x` }), re({ id: `${GROUP}/e/1/1` }), re({ id: `${GROUP}/${'0'.repeat(64)}` }),
    { ...good, body: { ...good.body, text: '改了正文、没改 ID' } }, { ...good, version: good.version + 1 },
    re({ version: -1 }), re({ version: 1.5 }), re({ body: { group: `grp:${'0'.repeat(32)}` } }), re({ body: { type: 'nope' } }), re({ body: { termHash: 'x' } }),
    re({ body: { text: '' } }), re({ body: { text: '\ud800' } }), re({ body: { text: 'a'.repeat(16 * 1024 + 1) } }),
    a.draft('admit', { invitee: 'x' }), a.draft('admit', { invitee: KA }), a.draft('join', { admitHash: 'x' }), a.draft('leave', { entryHash: null }),
    a.draft('profile', { title: '' }), a.draft('profile', { title: 'x'.repeat(129) }), a.draft('create', { nonce: 'zz', title: 't' }), a.draft('create', { nonce: NONCE, title: '' }),
  ];
  assert.deepEqual(feed(state, ...bad), bad.map(() => 'rejected'));
  assert.equal(state.accept(good, MB).status, 'rejected', '签名者与证书不符');
  assert.equal(state.accept(good, undefined).status, 'rejected');
  assert.deepEqual(feed(state, good, admit), ['accepted', 'duplicate']);
});

test('多跳链：A→B→C→D 依次邀请并入群，四人都能发言', () => {
  const state = fresh(), { records } = chain();
  assert.ok(feed(state, ...records).every(status => status === 'accepted'));
  assert.deepEqual(membersOf(state), [KA, KB, KC, KD]);
  assert.deepEqual(texts(state), ['a1', 'b1', 'c1', 'd1']);
});

test('admit 只是邀请：签 join 之前不在籍，邻居快照不收；没入过群的人签的邀请一直待决', () => {
  const state = fresh(), a = actor(KA, MA), b = actor(KB, MB), c = actor(KC, MC), admitB = a.draft('admit', { invitee: KB });
  feed(state, a.sign('create', { nonce: NONCE, title: 't' }), admitB);
  assert.deepEqual(membersOf(state), [KA]);
  const admitC = b.draft('admit', { invitee: KC }), joinC = c.sign('join', { admitHash: eventHash(admitC) });
  assert.deepEqual(feed(state, b.draft('text', { text: '早了' }), b.neighbors([]), admitC, joinC), ['pending', 'rejected', 'pending', 'pending']);
  assert.deepEqual(membersOf(state), [KA]);
  assert.deepEqual(feed(state, b.sign('join', { admitHash: eventHash(admitB) })), ['accepted']);
  assert.deepEqual(membersOf(state), [KA, KB, KC], 'B 入群后，等着的 C 一起生效');
});

test('join 须对得上邀请：受邀人本人、指向的确是 admit；从哪台机器签都行', () => {
  const { state, a, create } = withB(), c = actor(KC, MC), admitC = a.sign('admit', { invitee: KC });
  feed(state, admitC);
  assert.deepEqual(feed(state, actor(KD, MC).draft('join', { admitHash: eventHash(admitC) }), c.draft('join', { admitHash: eventHash(create) }), c.draft('join', { admitHash: 'f'.repeat(64) })), ['rejected', 'rejected', 'pending']);
  assert.deepEqual(feed(state, c.draft('join', { admitHash: eventHash(admitC) }, { by: key(0xc9) })), ['accepted']);
  assert.deepEqual(membersOf(state), [KA, KB, KC]);
});

test('一人多台：另一台不用再入群，直接签发言、改名、邀请、退群；两台同时用同一封邀请只算一期', () => {
  const state = fresh(), a = actor(KA, MA), b = actor(KB, MB), admitB = a.draft('admit', { invitee: KB });
  const j1 = b.sign('join', { admitHash: eventHash(admitB) }), j2 = b.draft('join', { admitHash: eventHash(admitB) }, { by: MB2 });
  feed(state, a.sign('create', { nonce: NONCE, title: 't' }), admitB);
  assert.deepEqual(feed(state, j1, j2, b.draft('text', { text: '另一台说' }, { by: MB2 }), b.draft('text', { text: '引用第二条 join' }, { by: MB2, term: eventHash(j2) }),
    b.draft('admit', { invitee: KC }, { by: MB2 }), b.draft('profile', { title: '新名' }, { by: MB2 })), Array(6).fill('accepted'));
  assert.deepEqual([membersOf(state), state.openEntries(KB)], [[KA, KB], [eventHash(j1)]]);
  assert.deepEqual(state.term(KB), { hash: eventHash(j1) });
  assert.deepEqual(feed(state, b.draft('leave', {}, { by: MB2, term: eventHash(j2) })), ['accepted']);
  assert.deepEqual([membersOf(state), state.openEntries(KB)], [[KA], []], '引用哪条 join 都结束整一期');
});

test('同时用了两封邀请：两期都要结束才算退群', () => {
  const { state, a, b } = withB(), again = a.sign('admit', { invitee: KB }), first = b.term, join = b.sign('join', { admitHash: eventHash(again) });
  feed(state, again, join);
  assert.deepEqual(state.openEntries(KB), [first, eventHash(join)]);
  feed(state, b.draft('leave', {}, { term: first }));
  assert.ok(state.isActive(KB));
  feed(state, b.draft('leave'));
  assert.ok(!state.isActive(KB));
});

test('退群：只能本人签、引用本人的入群；之前拉的人不连坐；旧邀请不能重入，新邀请可以', () => {
  const { state, a, b, admit } = withB(), c = actor(KC, MC), admitC = b.sign('admit', { invitee: KC }), joinB = b.term;
  assert.deepEqual(feed(state, a.draft('leave', {}, { term: joinB }), b.draft('leave', {}, { term: eventHash(admit) }), b.draft('leave', {}, { term: 'e'.repeat(64) })), ['rejected', 'rejected', 'pending']);
  assert.deepEqual(feed(state, b.sign('leave'), admitC, c.sign('join', { admitHash: eventHash(admitC) })), ['accepted', 'accepted', 'accepted']);
  assert.deepEqual(membersOf(state), [KA, KC]);
  assert.deepEqual([state.entered(KB), state.term(KB)], [true, null]);
  // 再签一条 join 引用用过的邀请：同一期，已经结束了。
  assert.deepEqual(feed(state, b.draft('join', { admitHash: eventHash(admit) })), ['accepted']);
  assert.deepEqual(membersOf(state), [KA, KC]);
  assert.ok(state.consumed(eventHash(admit)));
  const again = a.sign('admit', { invitee: KB });
  assert.deepEqual(feed(state, again, b.sign('join', { admitHash: eventHash(again) }), b.sign('text', { text: '回来了' })), ['accepted', 'accepted', 'accepted']);
  assert.deepEqual([membersOf(state), texts(state)], [[KA, KB, KC], ['回来了']]);
});

test('退群封存内容：签名时间晚于退群的不收，先到的作废；早于退群的历史后补照收；几条退群取最早的', () => {
  const build = () => { const one = withB(), { b } = one, term = b.term;
    return { ...one, before: b.draft('text', { text: '退群前' }, { at: T0 + 9_000_000 }), after: b.draft('text', { text: '退群后' }, { at: T0 + 9_000_020 }),
      leave: b.draft('leave', {}, { at: T0 + 9_000_010, term }), earlier: b.draft('leave', {}, { at: T0 + 8_999_999, term }) }; };
  const x = build();
  assert.deepEqual(feed(x.state, x.leave, x.before, x.after), ['accepted', 'accepted', 'rejected']);
  assert.deepEqual(texts(x.state), ['退群前']);
  const y = build();
  assert.deepEqual(feed(y.state, y.after, y.before, y.leave), ['accepted', 'accepted', 'accepted']);
  assert.deepEqual(texts(y.state), ['退群前']);
  assert.ok(!y.state.exportEvents({ limit: 100 }).events.some(e => e.body.text === '退群后'), '作废的不导出');
  feed(y.state, y.earlier);
  assert.deepEqual(texts(y.state), []);
});

test('乱序收敛：同一批事件任意顺序到达，名单、群名与可见内容都一样（300 种洗牌）', () => {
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
  for (let i = 0; i < 300; i++) {
    const state = fresh(), order = shuffle(records);
    feed(state, ...order);
    assert.deepEqual(outcome(state), expected, `第 ${i} 种：${order.map(one => records.indexOf(one))}`);
  }
});

test('待决池：前置落地后级联；判定为非法的移出；池子有界，超出淘汰最旧', () => {
  const state = fresh(), { records } = chain();
  assert.deepEqual(new Set(feed(state, ...records.slice(1).toReversed())), new Set(['pending']));
  assert.equal(state.accept(records[1], MA).status, 'pending', '重复送来仍是待决');
  const { status, appended } = state.accept(records[0], MA);
  assert.deepEqual([status, appended.length, state.pendingCount()], ['accepted', records.length, 0]);

  const other = fresh(), a = actor(KA, MA), admit = a.draft('admit', { invitee: KB });
  feed(other, actor(KC, MC).draft('join', { admitHash: eventHash(admit) }), admit, a.sign('create', { nonce: NONCE, title: 't' }));
  assert.deepEqual([other.pendingCount(), membersOf(other)], [0, [KA]]);

  const full = fresh(), stranger = actor(KX, MX), early = stranger.draft('text', { text: '最早' });
  feed(full, early, ...Array.from({ length: MAX_PENDING }, (_, i) => stranger.draft('text', { text: `${i}` })));
  assert.equal(full.pendingCount(), MAX_PENDING);
});

test('profile：签名时间最新者胜，同时间按哈希，不看到达顺序；退群后改的作废', () => {
  const { a, b, create, admit } = withB(), join = eventRecord({ author: KB, machine: MB, version: T0, body: { v: 2, group: GROUP, type: 'join', admitHash: eventHash(admit) } });
  const base = [create, admit, join], term = eventHash(join), at = T0 + 70_000_000;
  const [x, y] = [a.draft('profile', { title: '甲' }, { at }), b.draft('profile', { title: '乙' }, { at, term })], older = a.draft('profile', { title: '更早' }, { at: at - 1 });
  const winner = eventHash(x) > eventHash(y) ? '甲' : '乙';
  for (const order of [[x, y, older], [older, y, x], [y, older, x]]) { const state = fresh(); feed(state, ...base, ...order); assert.equal(state.title(), winner); }
  const state = fresh();
  feed(state, ...base, b.draft('profile', { title: '走了还改' }, { at: at + 5, term }), b.draft('leave', {}, { at, term }));
  assert.equal(state.title(), '小组');
});

test('迟到：签名时间比已见最新的早 5 分钟以上才标', () => {
  const { state, a } = withB();
  feed(state, a.draft('text', { text: '新' }, { at: T0 + 80_000_000 }), a.draft('text', { text: '刚好' }, { at: T0 + 80_000_000 - LATE_MS }), a.draft('text', { text: '迟到' }, { at: T0 + 80_000_000 - LATE_MS - 1 }));
  assert.deepEqual(state.readTexts().messages.map(one => [one.text, one.late ?? false]), [['新', false], ['刚好', false], ['迟到', true]]);
});

test('neighbors：每台机器一条、最新者胜、不进永久日志；非成员、已结束的一期、别台的记录 ID 被拒，退群后清除', () => {
  const { state, a, b } = withB(), size = state.size();
  const first = b.neighbors([node(KA, MA)]), newer = b.neighbors([]), second = b.neighbors([node(KA, MA)], { by: MB2 });
  assert.deepEqual(feed(state, newer, first, newer, second), ['accepted', 'stale', 'stale', 'accepted']);
  assert.deepEqual(state.neighbors(), [newer, second]);
  assert.equal(state.size(), size);
  assert.deepEqual(feed(state, actor(KC, MC).neighbors([]), b.neighbors([], { termHash: a.term }), { ...b.neighbors([]), id: `${GROUP}/neighbors` }, { ...b.neighbors([]), cert: { key: MB2 } },
    b.neighbors([node(KB, MB2)]), b.neighbors([node(KA, MA), node(KA, MA)]), b.neighbors([KA]), b.neighbors([], { machineId: '' }), b.neighbors([], { inboxPublicKey: 'AAAA' })), Array(9).fill('rejected'));
  const term = b.term;
  feed(state, b.sign('leave'));
  assert.deepEqual(state.neighbors(), []);
  assert.deepEqual(feed(state, b.neighbors([], { termHash: term })), ['rejected']);
});

test('neighbors：一个人至多留 MAX_NODES 台，挤掉最久没更新的', () => {
  const { state, b } = withB();
  for (let i = 0; i <= MAX_NODES; i++) feed(state, b.neighbors([], { by: key(0x40 + i) }));
  assert.deepEqual(state.neighbors().map(one => one.cert.key), Array.from({ length: MAX_NODES }, (_, i) => key(0x41 + i)));
});

test('qualification：只带证明群籍所需的资格事件，灌进空白状态就能认出本人；投邀请时带上那封 admit', () => {
  const { records, admitB, admitC, admitD } = chain();
  const proof = qualification(records, KC);
  assert.deepEqual(proof.map(one => one.body.type), ['create', 'admit', 'join', 'admit', 'join']);
  const state = fresh();
  feed(state, ...proof);
  assert.deepEqual(membersOf(state), [KA, KB, KC]);
  assert.deepEqual(qualification(records, KA).map(eventHash), [eventHash(records[0])]);
  assert.deepEqual(qualification(records, KC, [eventHash(admitD)]).at(-1), admitD);
  assert.ok([admitB, admitC].every(one => proof.includes(one)));
});

test('拉黑：X 先发言再邀请 C，过滤掉 X 发言的导出页灌进空白接收端，X 的 admit 与 C 的 join 照样入账', () => {
  const { state, x } = withX(), c = actor(KC, MC);
  feed(state, x.sign('text', { text: 'x 先说一句' }));
  const admitC = x.sign('admit', { invitee: KC });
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
  assert.match(page.messages[0].id, new RegExp(`^${KA}/[0-9a-f]{64}$`));
  assert.equal(state.readTexts({ limit: 100 }).messages.length, 9);
  assert.deepEqual(texts(state, { blocked: new Set() }).slice(-2), ['m3', 'x6']);
});

test('对外导出同步页：跳过被拉黑者的 text、保留资格事件，游标推进过跳过项', () => {
  const { state, a, x } = withX();
  const c = actor(KC, MC), admitC = x.sign('admit', { invitee: KC });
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
  const text = a.sign('text', { text: '原文' }), nb = x.neighbors([node(KA, MA)]);
  const result = state.accept(text, MA);
  feed(state, nb);
  const hash = eventHash(text);
  text.body.text = '篡改输入';
  nb.body.peers.push(node(KB, MB));
  result.appended[0].record.body.text = '篡改结果';
  const page = state.exportEvents({ limit: 100 });
  page.events.at(-1).body.text = '篡改导出';
  page.events[0].body.title = '篡改群名';
  state.neighbors()[0].body.peers.push(node(KC, MC));
  assert.deepEqual(texts(state), ['原文']);
  assert.equal(state.title(), '小组');
  assert.deepEqual(state.neighbors()[0].body.peers, [node(KA, MA)]);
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

// 加好友事件：有效期上限是签名时间 + 24h，fixtures 的签名时间都在 T0 之后。
const EXPIRES = T0 + 86_400_000, REQUEST_ID = 'aaaaaaaa-2222-4333-8444-555555555555';
const INVITE = { control: 'https://control.invalid', authKey: 'k', scope: 'coda-tailnet/https://test.invalid', peerNode: 'n', bindingToken: 't' };
const requestFields = (from, to, toMachineKey, inbox = generateX25519KeyPair()) => ({
  to, toMachineKey, requestId: REQUEST_ID, expires: EXPIRES,
  sealedRequest: sealFriendRequest({ id: REQUEST_ID, author: from.author }, { group: GROUP, termHash: from.term, requester: from.author, target: to, requestId: REQUEST_ID, inboxPublicKey: inbox.publicKey }),
});
const inviteFields = (from, to, header = {}) => ({
  to, requestId: REQUEST_ID, expires: EXPIRES,
  envelope: sealFriendInviteEnvelope(INVITE, { requestId: REQUEST_ID, expectedAuthor: to, issuerAuthor: from.author, issuerMachine: 'machine-1', scope: INVITE.scope,
    expires: EXPIRES, recipientPublicKey: generateX25519KeyPair().publicKey, ...header }),
});
const types = list => list.map(one => one.record.body.type);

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
    b.draft('friend-request', { ...good, expires: EXPIRES + 86_400_000 }),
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

test('friend-request：签于退群之后的作废，不进只读索引', () => {
  const { state, b } = withB(), at = T0 + 5_000_000;
  const kept = b.draft('friend-request', requestFields(b, KA, MA), { at }), beyond = b.draft('friend-request', requestFields(b, KA, MA), { at: at + 9 });
  assert.deepEqual(feed(state, kept, beyond, b.sign('leave', {}, { at: at + 5 })), ['accepted', 'accepted', 'accepted']);
  assert.deepEqual(state.friendEvents().map(one => one.hash), [eventHash(kept)]);
  assert.ok(!state.exportEvents({ limit: 100 }).events.some(e => eventHash(e) === eventHash(beyond)));
});

// 群事件的签名时间（超前的拒收，迟到的照收并打标，回复排在所回的后面）与旧版插件的识别，在多端测试宿主里整段跑。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deriveGroupId, eventHash, eventId, GROUP_EVENT_KIND, GROUP_NEIGHBORS_KIND, neighborsId, signerOf } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { ACCORD, groupNetwork, invite, SCOPE, until } from './group-network-host.mjs';

const MINUTE = 60_000;
const names = async (node, group) => (await node.engine.getGroup(group)).members.map(one => one.author).sort();
const keyOf = (node, group) => `${node.root}:${group}`;
// 绕过引擎的取时，按给定时间签名。
async function signEvent(node, group, type, fields, version) {
  const body = { v: 2, group, type, ...fields }, event = { author: node.root, kind: GROUP_EVENT_KIND, version, body };
  return (await node.coda.call({ kind: ACCORD, id: 'local' }, 'sign', { kind: event.kind, id: eventId(event), body, version, expectAuthor: node.root })).record;
}
const forge = (node, group, text, version) => signEvent(node, group, 'text', { termHash: node.termHash, text }, version);
const post = (from, to, stream, body) => from.open({ suffix: `/${[`link:${to.name}`, SCOPE, 'friend-chat/group-sync@1', to.syncRecordId].map(encodeURIComponent).join('/')}/streams/${stream}`,
  body: JSON.stringify(body) });
const push = (from, to, group, events) => post(from, to, 'sync', { op: 'push', group, events }).then(async response => (await response.json()).results);
async function pair(t) {
  const net = groupNetwork(t), a = await net.node('A', { sessions: true }), b = await net.node('B', { sessions: true });
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '群' });
  await invite(a, b, group);
  await b.engine.sendText(group, '先说一句');
  await until(async () => (await a.texts(group)).length === 1, 'A 收到');
  b.termHash = b.signs.findLast(one => one.body.type === 'text').body.termHash;
  return { net, a, b, group };
}

test('成员混推时逐条拒收超前的事件，恰好快五分钟照收，时钟追上也不自动入账', async t => {
  const { net, a, b, group } = await pair(t), at = net.clock.now();
  const boundary = await forge(b, group, '快五分钟', at + 5 * MINUTE);
  const future = await forge(b, group, '快过五分钟', at + 5 * MINUTE + 1);
  assert.deepEqual(await push(b, a, group, [future, boundary]), ['rejected', 'accepted']);
  assert.deepEqual(await a.texts(group), ['先说一句', '快五分钟']);

  await net.clock.advance(MINUTE);
  await a.stop();
  await a.start();
  const store = createGroupStore(a.dir, a.root);
  assert.equal(await store.has(group, eventHash(future)), false);
  assert.deepEqual(await a.texts(group), ['先说一句', '快五分钟']);
});

test('非成员自证先剔除超前事件，证明不了整批不写，能证明时逐条回执', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '群' }), at = net.clock.now();
  const store = createGroupStore(a.dir, a.root), [created] = (await store.exportEvents(group, { limit: 10 })).events;
  const admit = await signEvent(a, group, 'admit', { invitee: b.root }, at);
  const join = await signEvent(b, group, 'join', { admitHash: eventHash(admit) }, at);
  const futureJoin = await signEvent(b, group, 'join', { admitHash: eventHash(admit) }, at + 6 * MINUTE);
  const futureLeave = await signEvent(b, group, 'leave', { entryHash: eventHash(join) }, at + 6 * MINUTE);
  const extraAdmit = await signEvent(a, group, 'admit', { invitee: b.machine }, at);
  const { record: futureNeighbors } = await b.coda.call({ kind: ACCORD, id: 'local' }, 'sign', {
    kind: GROUP_NEIGHBORS_KIND, id: neighborsId(group, b.machine), expectAuthor: b.root, version: at + 6 * MINUTE,
    body: { v: 2, group, type: 'neighbors', termHash: eventHash(join), peers: [] },
  });

  for (const events of [[created, futureJoin], [created, admit, futureJoin]]) {
    const response = await post(b, a, 'sync', { op: 'push', group, events });
    assert.equal(response.status, 403);
    await response.json();
  }
  assert.equal((await a.engine.getGroup(group)).size, 1, '证明失败时连正常的邀请也不写');

  const response = await post(b, a, 'sync', {
    op: 'push', group, events: [created, futureLeave, join, admit, extraAdmit], neighbors: [futureNeighbors],
  });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).results, ['duplicate', 'rejected', 'accepted', 'accepted', 'rejected', 'rejected']);
  assert.deepEqual(await names(a, group), [a.root, b.root].sort());
  assert.equal((await a.engine.getGroup(group)).size, 3);
  assert.equal((await createGroupStore(a.dir, a.root).info(group)).neighbors.some(record => record.author === b.root), false);
});

test('回复排在它所回的后面：本机钟慢 3 分钟时，签名时间取已见最新的 + 1 毫秒', async t => {
  const { net, a, b, group } = await pair(t), at = net.clock.now(), ahead = await forge(b, group, '钟快的人说', at + 3 * MINUTE);
  await push(b, a, group, [ahead]);
  await a.engine.sendText(group, '回他');
  assert.equal(a.signs.at(-1).version, ahead.version + 1);
});

test('迟到的照收：标成迟到、照推进 head（算未读）；同一批补来的按签名时间排', async t => {
  const { net, a, b, group } = await pair(t), head = async () => (await a.sessions())[keyOf(a, group)].status.head, at = net.clock.now();
  await until(async () => await head() === '1', '第一条已发布');
  const early = [await forge(b, group, '丙', at + 3), await forge(b, group, '甲', at + 1), await forge(b, group, '乙', at + 2)];
  await net.clock.advance(60 * MINUTE);
  await a.engine.sendText(group, '一小时后');
  assert.deepEqual(await push(b, a, group, early), ['accepted', 'accepted', 'accepted']);
  const { messages } = await a.engine.readMessages(group);
  assert.deepEqual(messages.map(one => [one.text, one.late === true]), [['先说一句', false], ['一小时后', false], ['甲', true], ['乙', true], ['丙', true]]);
  await until(async () => await head() === '5', 'head 照推进');
  assert.deepEqual((await a.read(keyOf(a, group))).messages.filter(one => 'late' in one), [], '会话协议没有这个字段，不带出去');
});

test('签名时间早于入群或远早于现在的不拒收；晚于本人退群的不收', async t => {
  const { a, b, group } = await pair(t);
  const term = b.termHash;
  await b.engine.leaveGroup(group);
  await until(async () => (await names(a, group)).length === 1, 'A 看到退群');
  const left = b.signs.at(-1).version;
  b.termHash = term;
  assert.deepEqual([signerOf(await forge(b, group, 'x', left)), eventHash(await forge(b, group, 'x', left)).length], [b.machine, 64]);
  // 退群后本人推不进内容，由在籍的人补来的才看时间。
  const late = await forge(b, group, '退群后补的', left + 1);
  const answer = await push(b, a, group, [late]);
  assert.equal(answer, undefined, '非成员夹带正文整批 403');
});

for (const aheadType of ['create', 'admit']) {
  test(`同意邀请时拒绝超前的 ${aheadType} 并提示重发，未签 join`, async t => {
    const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
    net.befriend(a, b);
    const at = net.clock.now(), ahead = at + 10 * MINUTE, nonce = 'a'.repeat(32);
    const group = deriveGroupId(a.root, a.machine, nonce);
    const first = await signEvent(a, group, 'create', { nonce, title: '群' }, aheadType === 'create' ? ahead : at);
    const admit = await signEvent(a, group, 'admit', { invitee: b.root }, aheadType === 'admit' ? ahead : at);
    const response = await post(a, b, 'invite', { group, events: [first, admit], admitHash: eventHash(admit) });
    assert.equal(response.status, 200);
    await response.json();

    await assert.rejects(b.engine.acceptInvite(group), { code: 'invalid_state', message: '对方时钟快了，请校准后重发邀请' });
    assert.equal(b.signs.some(input => input.body.type === 'join'), false);
    await net.clock.advance(6 * MINUTE);
    const store = createGroupStore(b.dir, b.root);
    assert.equal(await store.has(group, eventHash(aheadType === 'create' ? first : admit)), false);
    assert.equal(await store.term(group, b.root), null);
  });
}

test('对方是旧版插件：名片没有版本标记，邀请直接说明要升级，不签发；升级后照常', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B'), { group } = await a.engine.createGroup({ title: '群' });
  const card = net.cards.get('B'), { groups, ...old } = card.body;
  assert.equal(groups, 2);
  card.body = old;
  net.befriend(a, b);
  await a.settled();
  await until(() => a.engine.listInvitees()[0].outdated, '认出旧版');
  const before = a.signs.length;
  await assert.rejects(a.engine.inviteFriend(group, { author: b.root }), error => error.code === 'invalid_state' && /升级/.test(error.message));
  assert.equal(a.signs.length, before);
  card.body = { ...old, groups };
  net.touch(a);
  await a.settled();
  await invite(a, b, group);
});

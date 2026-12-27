// 一个人几台机器（group-carry.mjs、group-presence.mjs）：群籍按人算，事件经搬运记录在本人各台之间补齐，会话只由一台在线机器发布。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CARRY_KIND } from '../../../plugins/friend-chat/lib/group-carry.mjs';
import { GROUP_SYNC } from '../../../plugins/friend-chat/lib/group-engine.mjs';
import { deriveGroupId, eventHash, eventId, GROUP_EVENT_KIND } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { electPublisher } from '../../../plugins/friend-chat/lib/group-presence.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { groupNetwork, invite, until, ACCORD } from './group-network-host.mjs';

const MINUTE = 60_000;
const names = async (node, group) => (await node.engine.getGroup(group)).members.map(one => one.author).sort();
const keyOf = (node, group) => `${node.root}:${group}`;
const publishes = async (node, group) => Object.hasOwn(await node.sessions(), keyOf(node, group));
const ledger = node => createGroupStore(node.dir, node.root);

async function signEvent(node, fields, version) {
  const body = { v: 2, ...fields }, event = { author: node.root, kind: GROUP_EVENT_KIND, version, body };
  const { record } = await node.coda.call({ kind: ACCORD, id: 'local' }, 'sign', { kind: event.kind, id: eventId(event), body, version, expectAuthor: node.root });
  return record;
}

const carryEvent = (node, record) => node.coda.call({ kind: ACCORD, id: 'local' }, 'publish',
  { kind: CARRY_KIND, id: record.id, body: { v: 1, record }, audience: [], expectAuthor: node.root });

/** 小明有 air、mini 两台；好友 bob 只和 mini 直连。 */
async function people(t, options = {}) {
  const net = groupNetwork(t), air = await net.node('air', options), mini = await net.node('mini', { sameRoot: air, ...options }), bob = await net.node('bob', options);
  net.befriend(mini, bob);
  return { net, air, mini, bob };
}

test('在 Air 上建群，好友通道只在 mini：mini 补齐群后签发邀请，bob 入群，两台都能收发', async t => {
  const { net, air, mini, bob } = await people(t), { group } = await air.engine.createGroup({ title: '小组' });
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === group && one.active), 'mini 补齐了群');
  assert.deepEqual(air.engine.listInvitees(), []);
  assert.deepEqual(mini.engine.listInvitees(), [{ author: bob.root, outdated: false }]);
  await invite(mini, bob, group);
  await until(async () => (await names(air, group)).length === 2, 'Air 看到 bob 入群');
  assert.deepEqual(await names(air, group), [air.root, bob.root].sort(), '本人两台只算一个人');

  await bob.engine.sendText(group, 'bob 说');
  await until(async () => (await air.texts(group)).includes('bob 说'), 'Air 经 mini 收到');
  await air.engine.sendText(group, 'Air 说');
  await until(async () => (await bob.texts(group)).includes('Air 说'), 'bob 经 mini 收到');
  await mini.engine.sendText(group, 'mini 说');
  for (const node of [air, bob, mini]) await until(async () => (await node.texts(group)).length === 3, `${node.name} 收齐`);
  // 好友读不到搬运记录：每条都只写给自己。
  assert.ok(net.carries.size > 0 && [...net.carries.values()].every(({ record }) => record.author === air.root));
});

test('邀请只认人：bob 的两台都能收到同一封，两台同时同意也只算一期，退一次就全退', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b1 = await net.node('B1'), b2 = await net.node('B2', { sameRoot: b1 });
  net.befriend(a, b1);
  net.befriend(a, b2);
  const { group } = await a.engine.createGroup({ title: '群' });
  // B2 先离线，第一封落在 B1；再放 B2 上线后手工投同一封。
  net.offline(b2);
  await a.engine.inviteFriend(group, { author: b1.root });
  await until(async () => (await b1.engine.listPendingInvites()).length === 1, 'B1 收到');
  net.offline(b1);
  net.online(b2);
  await b1.engine.acceptInvite(group);
  const sent = net.log.findLast(one => one.stream === 'invite' && one.to === 'B1').body;
  const answer = await a.open({ suffix: `/${['link:B2', 'coda-tailnet/test', 'friend-chat/group-sync@1', b2.syncRecordId].map(encodeURIComponent).join('/')}/streams/invite`, body: JSON.stringify(sent) });
  assert.equal(answer.status, 200);
  net.clock.pass(5);
  await b2.engine.acceptInvite(group);
  net.online(b1);
  for (const node of [a, b1, b2]) await until(async () => (await node.engine.getGroup(group)).size === 4, `${node.name} 有建群、邀请和两条 join`);
  assert.deepEqual(await names(a, group), [a.root, b1.root].sort());

  await b1.engine.leaveGroup(group);
  for (const node of [a, b2]) await until(async () => !(await names(node, group)).includes(b1.root), `${node.name} 看到退群`);
  assert.equal((await b2.engine.getGroup(group)).active, false);
  await assert.rejects(b2.engine.sendText(group, '还在？'), { code: 'invalid_state' });
});

test('在没有好友通道的那台上退群：另一台随之停下，并替它告诉群友', async t => {
  const { net, air, mini, bob } = await people(t), { group } = await mini.engine.createGroup({ title: '群' });
  await invite(mini, bob, group);
  await until(async () => (await air.engine.listGroups()).some(one => one.active), 'Air 补齐');
  await until(() => net.pipes(mini, bob) > 0, '在同步');
  await air.engine.leaveGroup(group);
  await until(async () => (await names(bob, group)).join() === bob.root, 'bob 看到退群');
  await until(() => net.pipes(mini, bob) === 0, 'mini 与 bob 的长读断开');
});

test('离线期间的群消息：Air 上线后全部补齐；重启不重复、不重读成新消息', async t => {
  const { net, air, mini, bob } = await people(t, { sessions: true }), { group } = await mini.engine.createGroup({ title: '群' });
  await invite(mini, bob, group);
  await until(async () => (await air.engine.listGroups()).length === 1, 'Air 补齐群');
  net.offline(air);
  for (const text of ['一', '二', '三']) await bob.engine.sendText(group, text);
  await until(async () => (await mini.texts(group)).length === 3, 'mini 收齐');
  assert.deepEqual(await air.texts(group), []);
  net.online(air);
  await until(async () => (await air.texts(group)).length === 3, 'Air 补齐');
  assert.deepEqual(await air.texts(group), ['一', '二', '三']);
  const size = (await air.engine.getGroup(group)).size, carried = net.carries.size;
  await air.stop();
  await air.start();
  await air.settled();
  assert.equal((await air.engine.getGroup(group)).size, size);
  assert.equal(net.carries.size, carried);
});

test('搬运记录平时只读新来的；别的机器离线很久后补上来的，整份核对时补齐', async t => {
  const { net, air, mini } = await people(t), { group } = await mini.engine.createGroup({ title: '群' });
  net.carryPage = 3;
  await until(async () => (await air.engine.listGroups()).length === 1, 'Air 补齐群');
  net.offline(air);
  await air.engine.sendText(group, 'Air 离线时说的');
  await until(() => [...net.carries.values()].some(({ from }) => from === air), 'Air 写了搬运记录');
  for (let i = 0; i < 8; i++) { net.clock.pass(10); await mini.engine.sendText(group, `第 ${i} 条`); }
  await mini.settled();
  await until(() => net.carries.size === 10, 'mini 都写了');
  mini.carryReads.length = 0;
  net.touch(mini);
  await mini.settled();
  assert.deepEqual(mini.carryReads, [0], '整页都见过，不往后翻');
  net.online(air);
  await until(async () => (await mini.texts(group)).includes('Air 离线时说的'), 'Air 回来，mini 整份核对后补齐');
});

test('只有一台机器时不写搬运记录；后来多了一台，从头补写', async t => {
  const net = groupNetwork(t), a = await net.node('A'), { group } = await a.engine.createGroup({ title: '群' });
  await a.engine.sendText(group, '早先说的');
  await a.settled();
  assert.equal(net.carries.size, 0);
  const a2 = await net.node('A2', { sameRoot: a });
  net.touch(a);
  await until(async () => (await a2.texts(group).catch(() => [])).includes('早先说的'), '新机器补齐');
});

test('会话只由一台在线机器发布；那台离线换另一台，回来后不抢回去；关了显示的不参选', async t => {
  const { net, air, mini } = await people(t, { sessions: true }), { group } = await mini.engine.createGroup({ title: '群' });
  await until(async () => await publishes(mini, group), 'mini 发布');
  await until(async () => (await air.engine.listGroups()).length === 1, 'Air 有群');
  const only = async node => { const other = node === air ? mini : air; await until(async () => await publishes(node, group) && !await publishes(other, group), `只有 ${node.name} 发布`); };
  await only(mini);
  net.offline(mini);
  await until(async () => await publishes(air, group), 'Air 接手');
  net.online(mini);
  await only(air);
  await air.host.setSettings({ 'friend-chat.provideSessions': false });
  await only(mini);
});

test('electPublisher：有在发布的取最晚开始的，没有取 ID 最小的，都没有给 null', () => {
  assert.equal(electPublisher([]), null);
  assert.equal(electPublisher([{ owner: 'b', since: 0 }, { owner: 'a', since: 0 }]).owner, 'a');
  assert.equal(electPublisher([{ owner: 'a', since: 5 }, { owner: 'b', since: 9 }, { owner: 'c', since: 0 }]).owner, 'b');
  assert.equal(electPublisher([{ owner: 'b', since: 9 }, { owner: 'a', since: 9 }]).owner, 'a');
});

test('发布机器解绑身份后，同一空间的另一台接手群会话', async t => {
  const net = groupNetwork(t), a = await net.node('A', { sessions: true });
  const { group } = await a.engine.createGroup({ title: '群' });
  await until(() => publishes(a, group), 'A 发布群会话');
  const b = await net.node('B', { sameRoot: a, sessions: true });
  net.touch(a);
  await until(async () => (await b.engine.listGroups()).some(one => one.group === group), 'B 补齐群');
  await b.service.settled();
  assert.equal(await publishes(b, group), false);

  a.root = null;
  net.touch(a);
  await a.settled();
  await until(() => publishes(b, group), 'B 接手群会话');
  const [entry] = await a.coda.list(GROUP_SYNC, { scope: 'local' });
  assert.deepEqual(entry.status, { publishes: false, groups: {} });
  assert.equal(Object.hasOwn(await a.sessions(), keyOf(b, group)), false);
});

test('只搬来一条超前六分钟的 create，到点后新群出现', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B', { sameRoot: a });
  const nonce = 'a'.repeat(32), group = deriveGroupId(a.root, a.machine, nonce), at = net.clock.now();
  await carryEvent(a, await signEvent(a, { group, type: 'create', nonce, title: '未来的群' }, at + 6 * MINUTE));
  await b.settled();
  assert.equal(await ledger(b).heldUntil(group), at + MINUTE);
  assert.deepEqual(await b.engine.listGroups(), []);

  await net.clock.advance(MINUTE);
  await until(async () => (await b.engine.listGroups()).some(one => one.group === group && one.active), 'B 到点放出建群事件');
});

test('只有另一台能投递的超前邀请，到点后由它投出', async t => {
  const { net, air, mini, bob } = await people(t);
  const { group } = await air.engine.createGroup({ title: '群' });
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === group), 'mini 补齐群');
  assert.deepEqual(air.engine.listInvitees(), []);
  const at = net.clock.now(), record = await signEvent(air, { group, type: 'admit', invitee: bob.root }, at + 6 * MINUTE);
  await carryEvent(air, record);
  await mini.settled();
  assert.equal(await ledger(mini).heldUntil(group), at + MINUTE);
  assert.deepEqual(await bob.engine.listPendingInvites(), []);

  await net.clock.advance(MINUTE);
  await until(async () => (await bob.engine.listPendingInvites()).some(one => one.admitHash === eventHash(record)), 'bob 到点收到 mini 投递的邀请');
});

test('搬运验签期间换绑身份，旧群事件不写进新身份账本', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B', { sameRoot: a });
  net.touch(b);
  await b.settled();
  const nonce = 'b'.repeat(32), group = deriveGroupId(a.root, a.machine, nonce);
  const original = await signEvent(a, { group, type: 'create', nonce, title: '原身份的群' }, net.clock.now());
  // 旧记录由定时扫描读到，这时没有一轮 Accord 通知在等扫描结束。
  const record = { kind: CARRY_KIND, author: a.root, id: original.id, version: net.clock.now(), body: { v: 1, record: original } };
  net.carries.set(`${a.root}\n${record.id}`, { record, from: a });
  const release = Promise.withResolvers(), query = b.coda.query;
  let verifying = false;
  t.mock.method(b.coda, 'query', async (ref, operation, input) => {
    if (operation === 'verify' && input.record.id === original.id) {
      verifying = true;
      await release.promise;
    }
    return query(ref, operation, input);
  });
  try {
    await net.clock.advance(10 * MINUTE);
    await until(() => verifying, 'B 已开始验签');
    b.rebind();
    net.touch(b);
    await until(() => b.engine.selfRoot() === b.root, 'B 已载入新身份账本');
  } finally {
    release.resolve();
  }
  await b.settled();
  assert.deepEqual(await ledger(b).groups(), []);
});

test('在线机器的每分钟会话复核不翻页，十分钟才整份读取搬运记录', async t => {
  const net = groupNetwork(t), a = await net.node('A', { sessions: true }), b = await net.node('B', { sameRoot: a, sessions: true });
  const { group } = await a.engine.createGroup({ title: '群' });
  await a.engine.sendText(group, '第二条记录');
  await until(async () => (await b.texts(group)).length === 1, 'B 已补齐建群事件和消息');
  await b.settled();
  await Promise.all([a.service.settled(), b.service.settled()]);
  net.carryPage = 1;
  b.carryReads.length = 0;
  let rechecked = false;
  b.engine.onChange(({ group }) => { if (group === null) rechecked = true; });

  await net.clock.advance(MINUTE);
  assert.equal(rechecked, true, '会话已经触发复核');
  // 等已经触发的扫描跑完，同时确认增量读取只到第一页。
  net.touch(b);
  await b.settled();
  assert.equal(b.carryReads.includes(1), false, '一分钟时没有读第二页');

  b.carryReads.length = 0;
  await net.clock.advance(9 * MINUTE);
  await until(() => b.carryReads.includes(1), '十分钟时读完后续搬运记录');
});

test('别台起停触发整份读取后，十分钟再整份读一次', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B', { sameRoot: a });
  const { group } = await a.engine.createGroup({ title: '群' });
  await a.engine.sendText(group, '第二条记录');
  await until(async () => (await b.texts(group)).length === 1, 'B 已补齐建群事件和消息');
  await a.settled();
  net.carryPage = 1;
  a.carryReads.length = 0;

  await net.clock.advance(MINUTE);
  net.offline(b);
  await until(() => a.carryReads.includes(1), '第一分钟 B 离线后 A 整份读取');
  net.online(b);
  await a.settled();
  a.carryReads.length = 0;

  await net.clock.advance(9 * MINUTE);
  net.touch(a);
  await a.settled();
  assert.equal(a.carryReads.includes(1), false, '第十分钟没有读第二页');

  a.carryReads.length = 0;
  await net.clock.advance(MINUTE);
  await until(() => a.carryReads.includes(1), '第十一分钟 A 再读完整份');
});

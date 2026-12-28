import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CARRY_KIND } from '../../../plugins/friend-chat/lib/group-carry.mjs';
import { deriveGroupId, eventHash } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { ACCORD, groupNetwork, invite, until, signGroupEvent } from './group-network-host.mjs';

const names = async (node, group) => (await node.engine.getGroup(group)).members.map(one => one.author).sort();
const keyOf = (node, group) => `${node.root}:${group}`;
const publishes = async (node, group) => Object.hasOwn(await node.sessions(), keyOf(node, group));
const ledger = node => createGroupStore(node.dir, node.root);

const carryEvent = (node, record) => node.coda.call({ kind: ACCORD, id: 'local' }, 'publish',
  { kind: CARRY_KIND, id: record.id, body: { v: 1, record }, audience: [], expectAuthor: node.root });

/** 小明有 air、mini 两台；好友 bob 只和 mini 直连。 */
async function people(t, options = {}) {
  const net = groupNetwork(t), air = await net.node('air', options), mini = await net.node('mini', { sameRoot: air, ...options }), bob = await net.node('bob', options);
  net.befriend(mini, bob);
  return { net, air, mini, bob };
}

test('在 Air 上建群，好友通道只在 mini：mini 补齐群后签发邀请，bob 入群，两台都能收发', async t => {
  const { air, mini, bob } = await people(t), { group } = await air.engine.createGroup({ title: '小组' });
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
  const filter = { kind: CARRY_KIND, author: air.root };
  assert.ok((await mini.coda.query({ kind: ACCORD, id: 'local' }, 'records', filter)).records.length > 0);
  assert.deepEqual((await bob.coda.query({ kind: ACCORD, id: 'local' }, 'records', filter)).records, []);
  const carries = [...air.publishes, ...mini.publishes].filter(one => one.kind === CARRY_KIND);
  assert.ok(carries.length > 0 && carries.every(record => record.audience.length === 0));
});

test('搬运来的建群事件落盘，源端离线后重启仍能恢复群', async t => {
  const net = groupNetwork(t), air = await net.node('air'), mini = await net.node('mini', { sameRoot: air });
  const title = '小组', { group } = await air.engine.createGroup({ title });
  await until(async () => (await mini.engine.listGroups()).some(one => one.group === group && one.active), 'mini 补齐建群');

  const { events: [create] } = await ledger(air).exportEvents(group);
  assert.equal(create.body.type, 'create');
  const { events } = await ledger(mini).exportEvents(group);
  assert.deepEqual(events, [create], 'mini 磁盘保留了 Air 的签名建群原件');

  net.offline(air);
  await mini.stop();
  const { records } = await mini.coda.query({ kind: ACCORD, id: 'local' }, 'records', { kind: CARRY_KIND, author: mini.root });
  assert.deepEqual(records, [], '重启时没有可重新搬运的记录');
  await mini.start();
  const restored = (await mini.engine.listGroups()).find(one => one.group === group);
  assert.deepEqual(restored && { title: restored.title, active: restored.active }, { title, active: true });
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

test('收到本人搬运记录仍验签，坏签名不入账', async t => {
  const { net, air, mini } = await people(t);
  const { group } = await air.engine.createGroup({ title: '群' });
  await until(async () => (await mini.engine.getGroup(group)).active, 'mini 已补齐建群');
  const store = ledger(air);
  const termHash = (await store.term(group, air.root)).hash;
  const version = net.clock.now() + 10;
  const tampered = await signGroupEvent(air, { group, type: 'text', termHash, text: '坏签名' }, version);
  const genuine = await signGroupEvent(air, { group, type: 'text', termHash, text: '合法搬运' }, version + 1);
  net.offline(mini);
  await carryEvent(air, { ...tampered, sig: 'invalid' });
  await carryEvent(air, genuine);
  net.online(mini);
  await until(async () => (await mini.texts(group)).includes('合法搬运'), 'mini 已读到同批的有效记录');
  await mini.settled();
  assert.deepEqual(await mini.texts(group), ['合法搬运']);
  assert.equal(await ledger(mini).has(group, eventHash(tampered)), false);
});

test('验收搬运记录期间换绑，旧身份的群不进入新账本', async t => {
  const { net, air, mini } = await people(t);
  await mini.settled();
  const nonce = 'b'.repeat(32), group = deriveGroupId(air.root, air.machine, nonce);
  const record = await signGroupEvent(air, { group, type: 'create', nonce, title: '旧身份的群' }, net.clock.now());
  // 定时扫描读到这条记录，换绑通知可在验签结束前处理。
  net.carries.set(`${air.root}\n${record.id}`, {
    record: { kind: CARRY_KIND, author: air.root, id: record.id, version: net.clock.now(), body: { v: 1, record } },
    from: air,
  });
  const query = mini.coda.query, release = Promise.withResolvers();
  let verifying = false;
  t.mock.method(mini.coda, 'query', async (ref, operation, input) => {
    if (operation === 'verify' && input.record.id === record.id) {
      verifying = true;
      await release.promise;
    }
    return query(ref, operation, input);
  });
  try {
    await net.clock.advance(10 * 60_000);
    await until(() => verifying, '旧身份的记录进入验签');
    mini.rebind();
    net.touch(mini);
    await until(() => mini.engine.selfRoot() === mini.root, '新身份载入');
  } finally {
    release.resolve();
  }
  await mini.settled();
  assert.deepEqual(await mini.engine.listGroups(), []);
  assert.equal(await ledger(mini).has(group, eventHash(record)), false);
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

// 邀请：对方收到就入群，不用同意；邀请方看得到还没入群的人与投递状态。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inviteState } from '../../../plugins/friend-chat/lib/group-delivery.mjs';
import { deriveGroupId, eventHash } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { groupNetwork, openGroupStream, signWithMachine, until } from './group-network-host.mjs';

const groupOf = (node, group) => node.engine.membership.getGroup(group);
const names = async (node, group) => (await groupOf(node, group)).members.map(one => one.author).sort();
const admits = async (node, group) => (await createGroupStore(node.dir, node.root).exportEvents(group, { limit: 100 })).events.filter(one => one.body.type === 'admit');
/** 走时间，直到 `node` 入了群。 */
const joins = (net, node, group) => until(async () => { await net.clock.advance(1000); return (await groupOf(node, group)).active; }, `${node.name} 入群`);

async function pair(t) {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  return { net, a, b, group };
}

for (const [input, state] of [
  [{ outdated: true, answered: true }, 'outdated'],
  [{ outdated: true, answered: false }, 'outdated'],
  [{ outdated: false, answered: true }, 'delivered'],
  [{ outdated: false, answered: false }, 'waiting'],
]) test(`已邀请的状态：${JSON.stringify(input)} 是 ${state}`, () => assert.equal(inviteState(input), state));

test('邀请送到就入群，对方不用做任何事：双方名单一致，「已邀请」随之为空', async t => {
  const { net, a, b, group } = await pair(t);
  net.offline(b);
  await a.engine.membership.inviteFriend(group, { author: b.root });
  assert.deepEqual((await groupOf(a, group)).invited, [{ author: b.root, state: 'waiting' }]);
  net.online(b);
  await joins(net, b, group);
  await until(async () => (await names(a, group)).length === 2, 'A 看到 B 入群');
  assert.deepEqual(await names(a, group), await names(b, group));
  assert.deepEqual((await groupOf(a, group)).invited, []);
});

test('对方是旧版：第一次邀请就先读到名片、拒签，日志里没有 admit', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B'), card = Promise.withResolvers();
  net.cards.get('B').body.groups = 2;
  // 互加好友时那次后台读名片还没回来，就发起邀请。
  a.holdQuery = card.promise;
  net.befriend(a, b);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  await a.settled();
  const held = a.held, refused = assert.rejects(a.engine.membership.inviteFriend(group, { author: b.root }),
    error => error.code === 'invalid_state' && error.effects === 'none' && /升级到 0\.13\.0/.test(error.message));
  await until(() => a.held > held, '邀请自己去读名片');
  card.resolve();
  await refused;
  assert.deepEqual(await admits(a, group), []);
});

test('只绑了机器钥匙的好友投来签名有效的邀请：答 403，不入群、不签 join、什么都不记', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  a.certified = false;
  net.befriend(a, b);
  await b.settled();
  const nonce = '0123456789abcdef', group = deriveGroupId(a.machine, a.machine, nonce), at = net.clock.now();
  const create = signWithMachine(a, { group, type: 'create', nonce, title: '小组' }, at);
  const admit = signWithMachine(a, { group, type: 'admit', invitee: b.root }, at + 1);
  const { status } = await openGroupStream(a, b, 'invite', { group, events: [create, admit], admitHash: eventHash(admit) });
  const { active, size } = await groupOf(b, group);
  assert.deepEqual({ status, active, size, groups: await b.engine.membership.listGroups(), joins: b.signs.filter(one => one.body.type === 'join').length },
    { status: 403, active: false, size: 0, groups: [], joins: 0 });
});

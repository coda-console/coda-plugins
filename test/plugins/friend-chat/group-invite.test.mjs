// 邀请：对方收到就入群，不用同意；邀请方看得到还没入群的人与投递状态，没看到入群就一直投。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inviteState } from '../../../plugins/friend-chat/lib/group-delivery.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { groupNetwork, invite, openGroupStream, until } from './group-network-host.mjs';

const groupOf = (node, group) => node.engine.membership.getGroup(group);
const names = async (node, group) => (await groupOf(node, group)).members.map(one => one.author).sort();
const admits = async (node, group) => (await createGroupStore(node.dir, node.root).exportEvents(group, { limit: 100 })).events.filter(one => one.body.type === 'admit');
const sentTo = (net, to) => net.log.filter(one => one.stream === 'invite' && one.to === to.name);
/** 走时间，直到 `node` 入了群。 */
const joins = (net, node, group) => until(async () => { await net.clock.advance(1000); return (await groupOf(node, group)).active; }, `${node.name} 入群`);

async function pair(t, options) {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B', options);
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

test('对方答了 200 却没入群（旧版在等人点同意）：显示已送达，照样重投，升级后自动入群', async t => {
  const { net, a, b, group } = await pair(t);
  b.gate = ({ stream }) => (stream === 'invite' ? Response.json({ ok: true }) : undefined);
  await a.engine.membership.inviteFriend(group, { author: b.root });
  await until(async () => (await groupOf(a, group)).invited[0].state === 'delivered', 'A 看到已送达');
  b.gate = null;
  await joins(net, b, group);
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

test('退群之后，入群前签的另一封邀请才送到也不再入群；马上重新邀请可以，哪怕对方时钟快一分钟', async t => {
  const { net, a, b, group } = await pair(t, { skew: 60_000 }), c = await net.node('C');
  net.befriend(a, c);
  net.befriend(b, c);
  await invite(a, c, group);
  b.gate = ({ from, stream }) => (from === 'C' && stream === 'invite' ? new Response(null, { status: 503 }) : undefined);
  await c.engine.membership.inviteFriend(group, { author: b.root });
  await until(() => sentTo(net, b).some(one => one.status === 503), 'C 的邀请没送到');
  const late = sentTo(net, b)[0].body;
  net.clock.pass(1000);
  await invite(a, b, group);
  await b.engine.membership.leaveGroup(group);
  b.gate = null;
  assert.equal((await openGroupStream(c, b, 'invite', late)).status, 409);
  assert.equal((await groupOf(b, group)).active, false);
  await until(async () => !(await names(a, group)).includes(b.root), 'A 看到 B 退群');
  await invite(a, b, group);
});

test('邀请人时钟快一分钟：入群前签的那封时间落在入群之后，退群后才送到也不再入群；他重新邀请可以', async t => {
  const { net, a, b, group } = await pair(t), c = await net.node('C', { skew: 60_000 });
  net.befriend(a, c);
  net.befriend(b, c);
  await invite(a, c, group);
  b.gate = ({ from, stream }) => (from === 'C' && stream === 'invite' ? new Response(null, { status: 503 }) : undefined);
  await c.engine.membership.inviteFriend(group, { author: b.root });
  await until(() => sentTo(net, b).some(one => one.status === 503), 'C 的邀请没送到');
  const late = sentTo(net, b)[0].body;
  await invite(a, b, group);
  net.clock.pass(120_000);
  await b.engine.membership.leaveGroup(group);
  b.gate = null;
  assert.equal((await openGroupStream(c, b, 'invite', late)).status, 409);
  assert.equal((await groupOf(b, group)).active, false);
  // 名单里没有 B 也可能是还没收到他入群，那时旧邀请还列在「已邀请」里。
  await until(async () => { const { members, invited } = await groupOf(c, group); return members.length === 2 && !invited.length; }, 'C 知道 B 退群');
  assert.notEqual((await c.engine.membership.inviteFriend(group, { author: b.root })).admitHash, late.admitHash);
  await until(async () => (await groupOf(b, group)).active && (await names(c, group)).includes(b.root), 'B 重新入群，C 也看到');
});

test('入群记录没推到邀请人、人又退了群：恢复后补收进退群记录，「已邀请」为空，重新邀请可以入群', async t => {
  const { net, a, b, group } = await pair(t);
  a.gate = () => new Response(null, { status: 503 });
  await a.engine.membership.inviteFriend(group, { author: b.root });
  await joins(net, b, group);
  await b.engine.membership.leaveGroup(group);
  assert.equal((await groupOf(a, group)).invited.length, 1);
  a.gate = null;
  await until(async () => { await net.clock.advance(1000); return !(await groupOf(a, group)).invited.length; }, 'A 补收 B 的进退群记录');
  assert.deepEqual(await names(a, group), [a.root]);
  await until(async () => !(await createGroupStore(b.dir, b.root).meta(group)).pendingLeavePeers.length, 'B 的退群通知结案');
  await invite(a, b, group);
  assert.equal((await admits(a, group)).length, 2);
});

test('对方证书过期签不了：答 503、什么都不记，续期后由邀请方重投入群', async t => {
  const { net, a, b, group } = await pair(t, { certHours: 1 });
  net.clock.pass(2 * 3_600_000);
  await a.engine.membership.inviteFriend(group, { author: b.root });
  await until(() => sentTo(net, b)[0]?.status === 503, 'B 答 503');
  assert.equal((await groupOf(b, group)).size, 0);
  b.renew(24);
  await joins(net, b, group);
});

test('明确拒收的停投、仍显示等对方上线；再邀请一次给回原来那封并立即再投，日志里只有一封 admit', async t => {
  const { net, a, b, group } = await pair(t);
  b.gate = ({ stream }) => (stream === 'invite' ? new Response(null, { status: 403 }) : undefined);
  const first = await a.engine.membership.inviteFriend(group, { author: b.root });
  await until(() => sentTo(net, b)[0]?.status === 403, 'B 拒收');
  net.touch(a);
  await a.settled();
  await net.clock.advance(60_000);
  await a.settled();
  assert.equal(sentTo(net, b).length, 1);
  assert.deepEqual((await groupOf(a, group)).invited, [{ author: b.root, state: 'waiting' }]);
  b.gate = null;
  assert.deepEqual(await a.engine.membership.inviteFriend(group, { author: b.root }), first);
  await until(async () => (await groupOf(b, group)).active, 'B 入群');
  assert.equal((await admits(a, group)).length, 1);
});

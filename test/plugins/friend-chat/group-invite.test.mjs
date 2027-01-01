// 邀请：对方收到就入群，不用同意；邀请方看得到还没入群的人与投递状态；没送到的一直投，答过 200 的不再投。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inviteState } from '../../../plugins/friend-chat/lib/group-delivery.mjs';
import { deriveGroupId, eventHash } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { groupNetwork, invite, openGroupStream, signWithMachine, until } from './group-network-host.mjs';

const groupOf = (node, group) => node.engine.membership.getGroup(group);
const names = async (node, group) => (await groupOf(node, group)).members.map(one => one.author).sort();
const admits = async (node, group) => (await createGroupStore(node.dir, node.root).exportEvents(group, { limit: 100 })).events.filter(one => one.body.type === 'admit');
const sentTo = (net, to) => net.log.filter(one => one.stream === 'invite' && one.to === to.name);
/** 走时间，直到 `node` 入了群。 */
const joins = (net, node, group) => until(async () => { await net.clock.advance(1000); return (await groupOf(node, group)).active; }, `${node.name} 入群`);
/** 让 `node` 因 Accord 变化对齐一轮，再走过 60 秒的重试。 */
async function realign(net, node) {
  net.touch(node);
  await node.settled();
  await net.clock.advance(60_000);
  net.touch(node);
  await node.settled();
}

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

test('对方答过 200：显示已送达，不再投；人却不在群里，再邀请就签新的一封，入群', async t => {
  const { net, a, b, group } = await pair(t);
  b.gate = ({ stream }) => (stream === 'invite' ? Response.json({ ok: true }) : undefined);
  const first = await a.engine.membership.inviteFriend(group, { author: b.root });
  await until(async () => (await groupOf(a, group)).invited[0].state === 'delivered', 'A 看到已送达');
  await realign(net, a);
  assert.equal(sentTo(net, b).length, 1);
  b.gate = null;
  assert.notDeepEqual(await a.engine.membership.inviteFriend(group, { author: b.root }), first);
  await until(async () => (await groupOf(b, group)).active, 'B 入群');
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

test('邀请没送到，对方经别人入群又退群：看到退群后不再投旧的，硬送过去也答 409、不入群；重新邀请可以', async t => {
  const { net, a, b, group } = await pair(t), c = await net.node('C');
  net.befriend(a, c);
  net.befriend(b, c);
  await invite(a, c, group);
  b.gate = ({ from, stream }) => (from === 'C' && stream === 'invite' ? new Response(null, { status: 503 }) : undefined);
  const first = await c.engine.membership.inviteFriend(group, { author: b.root });
  await until(() => sentTo(net, b).some(one => one.status === 503), 'C 的邀请没送到');
  const late = sentTo(net, b)[0].body;
  await invite(a, b, group);
  await until(async () => (await names(c, group)).includes(b.root), 'C 看到 B 入群');
  net.clock.pass(1000);
  await b.engine.membership.leaveGroup(group);
  await until(async () => !(await names(c, group)).includes(b.root), 'C 看到 B 退群');
  b.gate = null;
  const sent = sentTo(net, b).length;
  await realign(net, c);
  assert.equal(sentTo(net, b).length, sent);
  assert.deepEqual((await groupOf(c, group)).invited, []);
  assert.equal((await openGroupStream(c, b, 'invite', late)).status, 409);
  assert.equal((await groupOf(b, group)).active, false);
  assert.notDeepEqual(await c.engine.membership.inviteFriend(group, { author: b.root }), first);
  await until(async () => (await groupOf(b, group)).active && (await names(c, group)).includes(b.root), 'B 重新入群，C 也看到');
});

test('对方一台答 409、另一台离线：再邀请签新的一封；这封第一台也答 409，照旧等另一台，上线后收到它并入群', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b1 = await net.node('B1'), b2 = await net.node('B2', { sameRoot: b1 });
  net.befriend(a, b1);
  net.befriend(a, b2);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  b1.gate = ({ stream }) => (stream === 'invite' ? new Response(null, { status: 409 }) : undefined);
  net.offline(b2);
  const refused = hash => until(() => sentTo(net, b1).some(one => one.body.admitHash === hash && one.status === 409), 'B1 答 409');
  const first = await a.engine.membership.inviteFriend(group, { author: b1.root });
  await refused(first.admitHash);
  await realign(net, a);
  const second = await a.engine.membership.inviteFriend(group, { author: b1.root });
  assert.notDeepEqual(second, first);
  await refused(second.admitHash);
  net.online(b2);
  await joins(net, b2, group);
  assert.deepEqual(sentTo(net, b2).map(one => one.body.admitHash), [second.admitHash]);
});

// 邀请人一直不知道对方进过又退了：手里那封看着还没作废，其实对方早用掉了。
for (const [status, name] of [[200, '他收下时答过 200'], [409, '邀请人重启后重投，他答 409']]) {
  test(`对方拉黑邀请人后退群，进退群记录都没到：${name}，再邀请签新的一封，入群后双方名单一致`, async t => {
    const { net, a, b, group } = await pair(t);
    a.gate = () => new Response(null, { status: 503 });
    const first = await a.engine.membership.inviteFriend(group, { author: b.root });
    await until(async () => (await groupOf(a, group)).invited[0].state === 'delivered', 'A 看到已送达');
    await b.engine.membership.blockAuthor(a.root);
    await b.engine.membership.leaveGroup(group);
    await b.engine.membership.unblockAuthor(a.root);
    a.gate = null;
    net.clock.pass(1000);
    if (status === 409) {
      await a.stop();
      await a.start();
      await until(() => sentTo(net, b).at(-1).status === 409, 'B 答 409');
      const sent = sentTo(net, b).length;
      await realign(net, a);
      assert.equal(sentTo(net, b).length, sent);
    }
    assert.equal(sentTo(net, b).at(-1).status, status);
    assert.equal((await groupOf(a, group)).invited.length, 1);
    assert.notDeepEqual(await a.engine.membership.inviteFriend(group, { author: b.root }), first);
    await until(async () => (await names(a, group)).length === 2 && (await groupOf(b, group)).active, 'B 入群，A 也看到');
    assert.deepEqual(await names(a, group), await names(b, group));
  });
}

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
  await realign(net, a);
  assert.equal(sentTo(net, b).length, 1);
  assert.deepEqual((await groupOf(a, group)).invited, [{ author: b.root, state: 'waiting' }]);
  b.gate = null;
  assert.deepEqual(await a.engine.membership.inviteFriend(group, { author: b.root }), first);
  await until(async () => (await groupOf(b, group)).active, 'B 入群');
  assert.equal((await admits(a, group)).length, 1);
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

test('绑了个人身份的好友证书此刻已过期，投来有效期内签的邀请：照常入群', async t => {
  const net = groupNetwork(t), a = await net.node('A', { certHours: 1 }), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  net.offline(b);
  await a.engine.membership.inviteFriend(group, { author: b.root });
  net.clock.pass(2 * 3_600_000);
  net.online(b);
  await joins(net, b, group);
  await until(() => sentTo(net, b).at(-1).status === 200, 'B 答 200');
  const { author, bindingAuthor } = sentTo(net, b).at(-1);
  assert.deepEqual({ author, bindingAuthor }, { author: null, bindingAuthor: a.root });
});

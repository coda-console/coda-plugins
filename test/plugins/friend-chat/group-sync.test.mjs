import assert from 'node:assert/strict';
import { test } from 'node:test';
import { eventHash } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { GROUP_SYNC } from '../../../plugins/friend-chat/lib/group-constants.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { SCOPE, groupNetwork, invite, until, pushGroupEvents, signGroupEvent } from './group-network-host.mjs';

const has = (node, group, text) => async () => (await node.texts(group)).includes(text);

// `from` 直接经好友通道开 `to` 的一条群流（记录 ID 是 `to` 那台后端派生的）。
function open(from, to, stream, body) {
  const suffix = `/${[`link:${to.name}`, SCOPE, GROUP_SYNC, to.syncRecordId].map(encodeURIComponent).join('/')}/streams/${stream}`;
  return from.open({ suffix, body: JSON.stringify(body) });
}
// 回答的状态码。
async function ask(from, to, stream, options) {
  const opened = await open(from, to, stream, options);
  await opened.body?.cancel().catch(() => {});
  return opened.status;
}

const memberOf = async (node, group, who) => (await node.engine.membership.getGroup(group)).members.some(member => member.author === who.root);

async function switchRoot(net, node, key) {
  node.rebind(key);
  for (const one of net.nodes.values()) net.touch(one);
  await node.settled();
  assert.equal(node.engine.selfRoot(), node.root);
}

const eventsOf = async (node, owner, group) => (await createGroupStore(node.dir, owner).exportEvents(group, { limit: 100 })).events;

test('多跳群同步来回传递新消息，后来入群的人补齐历史', async t => {
  const net = groupNetwork(t);
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(name => net.node(name)));
  net.befriend(a, b);
  net.befriend(b, c);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  await invite(a, b, group);
  await a.engine.messages.sendText(group, '入群前的历史');
  await until(has(b, group, '入群前的历史'), 'B 收到历史');
  await invite(b, c, group);
  await until(has(c, group, '入群前的历史'), 'C 经 B 补齐历史');
  await c.engine.messages.sendText(group, 'C 的回音');
  await until(has(a, group, 'C 的回音'), 'A 经 B 收到回音');
  await a.engine.messages.sendText(group, 'A 的回复');
  await until(has(c, group, 'A 的回复'), 'C 经 B 收到回复');
});

test('非成员推送的入群证明无效或夹带正文时整批零写入', async t => {
  const net = groupNetwork(t);
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(name => net.node(name)));
  net.befriend(a, b);
  net.befriend(a, c);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  const time = net.clock.now();
  const admit = await signGroupEvent(a, { group, type: 'admit', invitee: b.root }, time);
  const join = await signGroupEvent(b, { group, type: 'join', admitHash: eventHash(admit) }, time + 300_001);
  const text = await signGroupEvent(b, { group, type: 'text', termHash: eventHash(join), text: '夹带正文' }, time);
  const journal = () => eventsOf(a, a.root, group);
  const before = await journal();
  for (const [from, events, error] of [
    [b, [admit, { ...join, sig: 'invalid' }], '推来的事件验签不过'],
    [c, [admit, join], '这些资格事件不能让来访者入群'],
    [b, [admit, join, text], '非成员只能推资格事件'],
  ]) {
    const response = await pushGroupEvents(from, a, group, events);
    assert.equal(response.status, 403, error);
    assert.equal((await response.json()).error, error);
    assert.deepEqual(await journal(), before, error);
    assert.equal((await a.engine.membership.getGroup(group)).size, before.length, error);
    assert.equal(await memberOf(a, group, b), false, error);
  }
  const allowed = await pushGroupEvents(b, a, group, [admit, join]);
  assert.equal(allowed.status, 200);
  assert.deepEqual((await allowed.json()).results, ['accepted', 'accepted']);
  assert.equal(await memberOf(a, group, b), true);
});

for (const [label, key] of [['个人', 'root'], ['机器', 'machine']]) {
  test(`拉黑${label}后断开同步，不显示、不转发正文和邻居快照，保留群籍证明`, async t => {
    const net = groupNetwork(t);
    const [a, b, c, d] = await Promise.all(['A', 'B', 'C', 'D'].map(name => net.node(name)));
    for (const [from, to] of [[a, b], [a, c], [a, d], [b, c]]) net.befriend(from, to);
    const { group } = await a.engine.membership.createGroup({ title: '小组' });
    for (const node of [b, c, d]) await invite(a, node, group);
    await b.engine.messages.sendText(group, '拉黑之前');
    await until(has(d, group, '拉黑之前'), 'D 经 A 收到 B 的发言');
    await until(() => net.pipes(a, b) > 0, 'A 与 B 正在同步');

    await until(async () => b.root in (await a.engine.membership.getGroup(group)).neighbors, 'A 收到 B 的邻居快照');
    await a.engine.membership.blockAuthor(b[key]);
    assert.equal(net.pipes(a, b), 0);
    assert.deepEqual(await a.texts(group), []);
    const { hash } = await b.engine.messages.sendText(group, '拉黑之后');
    await until(async () => (await eventsOf(a, a.root, group)).some(one => eventHash(one) === hash), 'A 经 C 收到 B 的新发言');
    assert.deepEqual(await a.texts(group), []);
    const response = await open(d, a, 'sync', { op: 'pull', group, limit: 100 });
    assert.equal(response.status, 200);
    const page = await response.json();
    assert.ok(!page.events.some(record => record.author === b.root && record.body.type === 'text'));
    assert.ok(page.events.some(record => record.author === b.root && record.body.type === 'join'));
    assert.ok(!page.neighbors.some(record => record.author === b.root));
    await a.engine.messages.sendText(group, '正常转发');
    await until(has(d, group, '正常转发'), 'D 仍从 A 收到新消息');
    assert.deepEqual(await d.texts(group), ['拉黑之前', '正常转发']);
  });
}

test('退群断开同步，已用邀请不可重投，新邀请可重入', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  await invite(a, b, group);
  const old = net.log.find(one => one.stream === 'invite' && one.to === 'B').body;
  await until(() => net.pipes(a, b) > 0, '双方正在同步');
  await b.engine.membership.leaveGroup(group);
  await until(async () => !(await memberOf(a, group, b)), 'A 收到退群');
  await until(() => net.pipes(a, b) === 0, '退群后双方的同步流结束');
  assert.equal(await ask(b, a, 'sync', { op: 'pull', group }), 403);
  assert.equal(await ask(a, b, 'invite', old), 409);
  assert.deepEqual(await b.engine.membership.listPendingInvites(), []);
  await assert.rejects(b.engine.membership.acceptInvite(group), { code: 'invalid_state' });

  await invite(a, b, group);
  await a.engine.messages.sendText(group, '重新入群');
  await until(has(b, group, '重新入群'), 'B 恢复同步');
});

test('群同步接收证书期内的未来消息，本机签发只按本机时钟单调递增、不跟随他人时间', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  await invite(a, b, group);
  await until(async () => (await a.engine.membership.getGroup(group)).neighbors[a.root]?.includes(b.root), 'A 确认 B 在籍并更新邻居快照');
  net.clock.pass(10_000);
  const termHash = (await createGroupStore(b.dir, b.root).term(group, b.root)).hash;
  const at = net.clock.now();
  const ahead = await signGroupEvent(b, { group, type: 'text', termHash, text: '快两秒' }, at + 2000);
  const farFuture = await signGroupEvent(b, { group, type: 'text', termHash, text: '远未来十分钟' }, at + 10 * 60_000);
  const pushed = await pushGroupEvents(b, a, group, [ahead, farFuture]);
  assert.deepEqual((await pushed.json()).results, ['accepted', 'accepted']);
  assert.ok((await a.texts(group)).includes('远未来十分钟'));

  const first = await a.engine.messages.sendText(group, '本机第一条');
  const second = await a.engine.messages.sendText(group, '本机第二条');
  assert.equal(first.cursor, `${at}/${first.hash}`);
  assert.equal(second.cursor, `${at + 1}/${second.hash}`);
  net.clock.pass(50);
  const third = await a.engine.messages.sendText(group, '本机第三条');
  assert.equal(third.cursor, `${at + 50}/${third.hash}`);
});

test('换绑身份时旧身份正在签的群名不落盘、不发给群友', async t => {
  const net = groupNetwork(t), peer = await net.node('P'), node = await net.node('N');
  net.befriend(peer, node);
  const { group } = await peer.engine.membership.createGroup({ title: '原名' });
  const second = node.keys.root;
  await invite(peer, node, group);
  await switchRoot(net, node);
  await invite(peer, node, group);
  const first = node.root;
  const signed = Promise.withResolvers(), release = Promise.withResolvers(), call = node.coda.call;
  t.mock.method(node.coda, 'call', async (ref, op, input) => {
    const result = await call(ref, op, input);
    if (op === 'sign' && input.body.type === 'profile' && input.expectAuthor === first) {
      signed.resolve();
      await release.promise;
    }
    return result;
  });
  const held = node.engine.membership.updateTitle(group, '旧身份的稿子', first);
  const rejected = assert.rejects(held, { effects: 'none', message: /核对.*身份/ });
  try {
    await Promise.race([signed.promise, held]);
    await switchRoot(net, node, second);
  } finally {
    release.resolve();
    await rejected;
  }
  const { hash } = await node.engine.membership.updateTitle(group, '新身份的群名', node.root);
  await until(async () => (await peer.engine.membership.getGroup(group)).title === '新身份的群名', '新身份可以改名');
  for (const [owner, expected] of [[first, []], [node.root, [hash]]]) {
    const records = await eventsOf(node, owner, group);
    assert.deepEqual(records.filter(one => one.body.type === 'profile').map(eventHash), expected);
  }
  assert.ok(!(await eventsOf(peer, peer.root, group)).some(one => one.body.title === '旧身份的稿子'));
});

test('离线时退群，重启后补送退出记录，确认后停止重试并拒绝旧成员拉取', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  await invite(a, b, group);
  await until(() => memberOf(a, group, b), 'A 确认 B 在籍');
  net.offline(a);
  const { hash } = await b.engine.membership.leaveGroup(group);
  await b.stop();
  const pending = async () => (await createGroupStore(b.dir, b.root).meta(group)).pendingLeavePeers;
  assert.deepEqual(await pending(), [{ author: a.root, machine: a.machine, leaveHash: hash }]);
  await b.start();
  assert.ok(await memberOf(a, group, b));
  net.online(a);
  await until(async () => {
    await net.clock.advance(1000);
    return !(await memberOf(a, group, b));
  }, 'A 收到补送的退出记录');
  await until(async () => (await pending()).length === 0, '确认后移除待投记录');
  assert.equal(await ask(b, a, 'sync', { op: 'pull', group }), 403);
});

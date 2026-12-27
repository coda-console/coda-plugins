// 群同步引擎在多端测试宿主里整段跑（./group-network-host.mjs）：A—B—C—D 各一台，只经相邻好友的三条窄流同步。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { GROUP_EVENT_KIND, eventHash } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { ENDPOINT_KIND, GROUP_SYNC } from '../../../plugins/friend-chat/lib/group-engine.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { HOUR, SCOPE, groupNetwork, invite, until } from './group-network-host.mjs';

const has = (node, group, text) => async () => (await node.texts(group)).includes(text);
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
// `from` 直接经好友通道开 `to` 的一条群流（记录 ID 是 `to` 那台后端派生的）。
function open(from, to, stream, { body, search } = {}) {
  const suffix = `/${[`link:${to.name}`, SCOPE, GROUP_SYNC, to.syncRecordId].map(encodeURIComponent).join('/')}/streams/${stream}`;
  return from.open({ suffix, ...(search ? { search } : {}), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
// 回答的状态码。
async function ask(from, to, stream, options) {
  const opened = await open(from, to, stream, options);
  await opened.body?.cancel().catch(() => {});
  return opened.status;
}
// `node` 的群日志里有没有这条事件（经成员 `via` 向它 pull 一页看）。
async function logged(node, via, group, hash) {
  const page = await (await open(via, node, 'sync', { body: { op: 'pull', group, limit: 100 } })).json();
  return page.events.some(record => eventHash(record) === hash);
}
const memberOf = async (node, group, who) => (await node.engine.getGroup(group)).members.some(member => member.author === who.root);

// 推进时钟让退避的重连到点，直到 `check()` 成立。
const reconnect = (net, check, what) => until(async () => { await net.clock.advance(1000); return check(); }, what);

async function chain(t, edges = []) {
  const net = groupNetwork(t);
  const [a, b, c, d] = await Promise.all(['A', 'B', 'C', 'D'].map(name => net.node(name)));
  for (const [x, y] of [[a, b], [b, c], [c, d], ...edges.map(([x, y]) => [{ a, b, c, d }[x], { a, b, c, d }[y]])]) net.befriend(x, y);
  return { net, a, b, c, d };
}

test('A—B—C—D 逐级拉人：A 的消息经 B、C 到 D，D 的回传到 A；新成员补齐邻居已有的历史；多条好友边并行抵达只入账一次', async t => {
  const { net, a, b, c, d } = await chain(t, [['b', 'd']]);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await a.engine.sendText(group, '早期 a');
  await b.engine.sendText(group, '早期 b');
  await until(has(b, group, '早期 a'), 'B 收到早期 a');
  await invite(b, c, group);
  await until(has(c, group, '早期 b'), 'C 补齐历史');
  await invite(c, d, group);
  await until(has(d, group, '早期 a'), 'D 补齐历史');

  await a.engine.sendText(group, 'a1');
  await until(has(d, group, 'a1'), 'a1 经 B、C 到 D');
  await d.engine.sendText(group, 'd1');
  await until(has(a, group, 'd1'), 'd1 回传到 A');
  // B—D 也是好友：D 从 B、C 两条边都收得到同一条，只入账一次。
  await b.engine.sendText(group, 'b1');
  // 四台各自收敛到同一份消息、成员与邻居快照（每人只列同群的直连好友）之后再整体断言。
  const texts = ['a1', 'b1', 'd1', '早期 a', '早期 b'];
  const neighbors = { [a.root]: [b.root], [b.root]: [a.root, c.root, d.root].sort(), [c.root]: [b.root, d.root].sort(), [d.root]: [b.root, c.root].sort() };
  for (const node of [a, b, c, d]) {
    await until(async () => {
      const info = await node.engine.getGroup(group);
      return isDeepStrictEqual((await node.texts(group)).sort(), texts) && info.members.length === 4 && isDeepStrictEqual(info.neighbors, neighbors);
    }, `${node.name} 收敛`);
  }
  for (const node of [a, b, c, d]) {
    const info = await node.engine.getGroup(group);
    assert.deepEqual((await node.texts(group)).sort(), texts, `${node.name} 每条一次`);
    assert.deepEqual(info.members.map(member => member.author).sort(), [a.root, b.root, c.root, d.root].sort());
    assert.deepEqual(info.neighbors, neighbors);
  }
  assert.equal((await a.engine.listGroups())[0].title, '小组');
  // 寻址：每台的同步记录 ID 是各自后端派生的、互不相同，经机器钥匙签的公开名片告诉好友，所有拨号都打到对端那条记录。
  assert.equal(new Set([a, b, c, d].map(node => node.syncRecordId)).size, 4);
  for (const node of [a, b, c, d]) {
    assert.deepEqual(node.publishes, [{ kind: ENDPOINT_KIND, id: 'local', signer: 'machine', audience: ['public'], body: { v: 1, syncRecordId: node.syncRecordId, groups: 2 } }]);
  }
  assert.ok(net.log.length && net.log.every(one => one.id === net.nodes.get(one.to).syncRecordId));
  // 全程签发都带 expectAuthor、从不带 signer: 'machine'。
  for (const node of [a, b, c, d]) assert.ok(node.signs.every(input => input.expectAuthor === node.root && !('signer' in input)));
});

test('未签 join 严禁生效：C 收到 B 的邀请后只有待处理邀请，不公布邻居、不转发，任何同步请求一律 403；拒绝后再投也不再列出', async t => {
  const { net, a, b, c, d } = await chain(t);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  const { admitHash } = await b.engine.inviteFriend(group, b.friend(c));
  await until(async () => (await c.engine.listPendingInvites()).length === 1, 'C 收到邀请');
  const pending = await c.engine.listPendingInvites();
  assert.deepEqual(pending.map(one => [one.group, one.admitHash, one.title, one.from.author]), [[group, admitHash, '小组', b.root]]);
  await a.engine.sendText(group, '还没进来');
  await until(has(b, group, '还没进来'), 'B 收到');
  // C 没签 join：不在任何人的成员与邻居里，本机也没有群事件、不出邻居快照、不发起同步。
  assert.deepEqual(await c.texts(group), []);
  assert.equal((await c.engine.getGroup(group)).size, 0);
  assert.deepEqual(await c.engine.listGroups(), []);
  for (const node of [a, b]) {
    const info = await node.engine.getGroup(group);
    assert.ok(!info.members.some(member => member.author === c.root));
    assert.ok(!(c.root in info.neighbors));
  }
  assert.ok(!c.signs.length, 'C 什么都没签');
  // B、D 直接问 C：pull、push、长读都是 403。
  for (const from of [b, d]) {
    assert.equal(await ask(from, c, 'sync', { body: { op: 'pull', group, limit: 10 } }), 403);
    assert.equal(await ask(from, c, 'sync', { body: { op: 'push', group, events: [] } }), 403);
    assert.equal(await ask(from, c, 'events', { search: `?group=${group}` }), 403);
  }
  // B 也不与 C 同步：C 问 B 被拒。
  assert.equal(await ask(c, b, 'sync', { body: { op: 'pull', group, limit: 10 } }), 403);
  assert.equal(await ask(c, b, 'events', { search: `?group=${group}` }), 403);
  // 拿别人的邀请冒充：D 把 B 发给 C 的邀请原样转投给 C，邀请人不是来访的好友，拒收；改了 admitHash 指向别的事件也拒收。
  const sent = net.log.find(one => one.stream === 'invite' && one.to === 'C').body;
  assert.equal(await ask(d, c, 'invite', { body: sent }), 403);
  const create = sent.events.find(record => record.body.type === 'create');
  assert.equal(await ask(b, c, 'invite', { body: { ...sent, admitHash: eventHash(create) } }), 403);
  // 混进内容事件、或篡改一条的签名：整份拒收。
  assert.equal(await ask(b, c, 'invite', { body: { ...sent, events: [...sent.events, { ...create, kind: GROUP_EVENT_KIND, body: { ...create.body, type: 'text' } }] } }), 400);
  assert.equal(await ask(b, c, 'invite', { body: { ...sent, events: sent.events.map(record => (record === create ? { ...record, sig: create.sig.replace(/^./, x => (x === 'A' ? 'B' : 'A')) } : record)) } }), 400);
  assert.equal((await c.engine.listPendingInvites()).length, 1);
  // 拒绝：不再列出；B 重启后补投同一条也不复活。
  await c.engine.declineInvite(group);
  assert.deepEqual(await c.engine.listPendingInvites(), []);
  const invites = () => net.log.filter(one => one.stream === 'invite' && one.to === 'C').length, before = invites();
  await b.stop();
  await b.start();
  await until(() => invites() === before + 1, 'B 重启后补投');
  assert.deepEqual(await c.engine.listPendingInvites(), []);
  await assert.rejects(c.engine.acceptInvite(group), error => error.code === 'invalid_state');
});

test('B 退群不连坐：B 签 leave 后立即停止同步，C、D 照常聊天；A 经另一条好友边与 C 照常同步', async t => {
  const { net, a, b, c, d } = await chain(t, [['a', 'c']]);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(b, c, group);
  await invite(c, d, group);
  await b.engine.sendText(group, 'b 走前');
  await until(has(d, group, 'b 走前'), 'D 收到 b 走前');
  await b.engine.leaveGroup(group);
  for (const node of [a, c, d]) await until(async () => !(await node.engine.getGroup(group)).members.some(member => member.author === b.root), `${node.name} 看到 B 退群`);
  // B 停了全部出入站：与谁都没有开着的流，也不再被谁连上。
  await until(() => [a, c, d].every(node => net.pipes(b, node) === 0), 'B 的流都断了');
  assert.equal((await b.engine.getGroup(group)).active, false);
  assert.ok(!((await b.engine.getGroup(group)).neighbors[b.root]), 'B 的邻居快照随退群清掉');
  await c.engine.sendText(group, 'c 在');
  await until(has(d, group, 'c 在'), 'D 收到');
  await until(has(a, group, 'c 在'), 'A 经 A—C 收到');
  await d.engine.sendText(group, 'd 在');
  await a.engine.sendText(group, 'a 在');
  await until(has(a, group, 'd 在'), 'A 收到 d');
  await until(has(d, group, 'a 在'), 'D 收到 a');
  // B 退群前说的话照旧可见；退群后的一律收不到。
  assert.ok((await d.texts(group)).includes('b 走前'));
  assert.deepEqual((await b.texts(group)).filter(text => text === 'c 在' || text === 'a 在'), []);
  assert.equal(await ask(b, c, 'sync', { body: { op: 'pull', group, limit: 10 } }), 403);
  await assert.rejects(b.engine.sendText(group, '走了还说'), error => error.code === 'invalid_state');
  assert.deepEqual((await c.engine.getGroup(group)).members.map(member => member.author).sort(), [a.root, c.root, d.root].sort());
});

test('A 拉黑 B 不破坏 C：A—B 长读立即断开，B 之后的发言 A 不显示也不传播；B 拉入的 C 仍能向 A 自证群籍并正常收发', async t => {
  const net = groupNetwork(t);
  const [a, b, c, e] = await Promise.all(['A', 'B', 'C', 'E'].map(name => net.node(name)));
  for (const [x, y] of [[a, b], [b, c], [a, c], [a, e]]) net.befriend(x, y);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(a, e, group);
  // B 先发言、后拉 C：B 的 admit 拉黑前已随 A—B 同步到 A。
  await b.engine.sendText(group, 'b 拉黑前');
  await until(has(e, group, 'b 拉黑前'), 'E 经 A 收到');
  const { admitHash } = await b.engine.inviteFriend(group, b.friend(c));
  await until(() => logged(a, e, group, admitHash), 'A 收到 B 邀请 C 的 admit');
  await until(() => net.pipes(a, b) > 0, 'A—B 连着');
  await a.engine.blockAuthor(b.root);
  assert.equal(net.pipes(a, b), 0, 'A—B 的流立即断开');
  assert.deepEqual(await a.texts(group), [], 'A 不再显示 B 的发言');
  // 拉黑后 C 才签 join：A 不与 B 同步，只能从 C 那里拿到 C 的 join，引用的 B 的 admit 在 A 已入账，C 自证群籍。
  await b.engine.sendText(group, 'b 拉黑后');
  await until(async () => (await c.engine.listPendingInvites()).some(one => one.admitHash === admitHash), 'C 收到邀请');
  await c.engine.acceptInvite(group);
  await until(() => memberOf(a, group, c), 'A 认下 C');
  await c.engine.sendText(group, 'c1');
  await until(has(a, group, 'c1'), 'A 收到 c1');
  await a.engine.sendText(group, 'a1');
  await until(has(c, group, 'a1'), 'C 收到 a1');
  await until(has(e, group, 'c1'), 'E 经 A 收到 c1');
  await until(has(c, group, 'b 拉黑后'), 'C 自己照常收 B 的');
  assert.ok(!(await a.texts(group)).includes('b 拉黑后'));
  assert.ok(!(await e.texts(group)).includes('b 拉黑后'), 'A 不替 B 传播');
  assert.equal(net.pipes(a, b), 0);
  assert.equal(await ask(b, a, 'sync', { body: { op: 'pull', group, limit: 10 } }).catch(error => error.code), 'not_found');
  // A 的邻居快照剔除了 B；取消拉黑后 B 的发言回来。
  await until(async () => JSON.stringify((await c.engine.getGroup(group)).neighbors[a.root]) === JSON.stringify([c.root, e.root].sort()), 'C 看到 A 的邻居快照已剔除 B');
  await a.engine.unblockAuthor(b.root);
  await until(async () => (await a.texts(group)).includes('b 拉黑前'), '取消拉黑后可见');
  await until(() => net.pipes(a, b) > 0, 'A—B 重新连上');
});

test('好友通道移除：已建的 events 长读流立即终止，之后的新消息不再经它推送', async t => {
  const net = groupNetwork(t);
  const [a, b] = await Promise.all(['A', 'B'].map(name => net.node(name)));
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await until(() => net.pipes(a, b) > 0, 'A—B 连着');
  const opened = await open(b, a, 'events', { search: `?group=${group}` });
  assert.equal(opened.status, 200);
  const reader = opened.body.getReader();
  net.unfriend(a, b);
  await a.engine.sendText(group, '移除后');
  const ended = await Promise.race([
    (async () => { for (;;) { const { done, value } = await reader.read(); if (done) return 'done'; if (new TextDecoder().decode(value).includes('移除后')) return 'leaked'; } })(),
    new Promise(resolve => setTimeout(() => resolve('hung'), 3000)),
  ]);
  assert.equal(ended, 'done');
});

test('24h 个人证书过期：中间人 B 照常搬运 A 的新消息到 C，B 自己签发发言与邀请都被 invalid_state 拒绝', async t => {
  const net = groupNetwork(t);
  const [a, b, c, d] = await Promise.all([net.node('A'), net.node('B', { certHours: 1 }), net.node('C'), net.node('D')]);
  for (const [x, y] of [[a, b], [b, c], [b, d]]) net.befriend(x, y);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(b, c, group);
  await b.engine.sendText(group, 'b 过期前');
  await until(has(c, group, 'b 过期前'), 'C 收到');
  await net.clock.advance(2 * HOUR);
  // B 的证书已过期：别人眼里 bound: false，打进来的 author 为 null，机器钥匙与绑定作者照旧。
  assert.deepEqual(a.accord().status.friends.map(one => [one.author, one.bound, one.machine]), [[b.root, false, b.machine]]);
  // 断一下网再连回：过期后各条同步重新拨号，B 的来访全凭机器钥匙与绑定作者放行。
  const mark = net.log.length;
  net.offline(b);
  await until(() => net.pipes(a, b) + net.pipes(b, c) === 0, '断开');
  net.online(b);
  await reconnect(net, () => net.pipes(a, b) >= 2 && net.pipes(b, c) >= 2, '过期后重新连上');
  await a.engine.sendText(group, 'a 过期后');
  await until(has(c, group, 'a 过期后'), 'A 的新消息经 B 搬到 C');
  await c.engine.sendText(group, 'c 过期后');
  await until(has(a, group, 'c 过期后'), 'C 的新消息经 B 搬到 A');
  const carried = net.log.slice(mark).filter(one => one.from === 'B');
  assert.ok(carried.length && carried.every(one => one.author === null && one.bindingAuthor === b.root), 'B 打出去的流 author 为 null、绑定作者照旧');
  await assert.rejects(b.engine.sendText(group, 'b 过期后'), error => error.code === 'invalid_state');
  await assert.rejects(b.engine.inviteFriend(group, b.friend(d)), error => error.code === 'invalid_state');
  assert.deepEqual(await d.engine.listPendingInvites(), []);
  assert.ok(b.signs.every(input => !('signer' in input)), '从不退回机器钥匙签');
});

test('离线断流与重启：C 离线期间的消息重连后从 peerCursors 续读补齐，重启重载磁盘后也不漏不重', async t => {
  const { net, a, b, c } = await chain(t);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(b, c, group);
  await a.engine.sendText(group, 'o0');
  await until(has(c, group, 'o0'), 'C 收到 o0');
  net.offline(c);
  for (const text of ['o1', 'o2']) await a.engine.sendText(group, text);
  await b.engine.sendText(group, 'o3');
  await until(has(b, group, 'o2'), 'B 收到');
  assert.ok(!(await c.texts(group)).includes('o1'));
  net.online(c);
  await reconnect(net, has(c, group, 'o3'), 'C 重连补齐');
  assert.deepEqual((await c.texts(group)).sort(), ['o0', 'o1', 'o2', 'o3']);

  await c.stop();
  for (const text of ['o4', 'o5']) await a.engine.sendText(group, text);
  await until(has(b, group, 'o5'), 'B 收到');
  const pulls = () => net.log.filter(one => one.from === 'C' && one.to === 'B' && one.stream === 'sync' && one.body.op === 'pull');
  const before = pulls().length;
  await c.start();
  await until(has(c, group, 'o5'), 'C 重启后补齐');
  assert.deepEqual((await c.texts(group)).sort(), ['o0', 'o1', 'o2', 'o3', 'o4', 'o5']);
  const resumed = pulls()[before];
  assert.match(resumed.body.after, /^[1-9]\d*$/, '重启后从持久化的游标续读');
  assert.ok(Number(resumed.body.after) >= 9, '不从头读');
  // 补齐的消息在 C 上的 localSeq 连续，没有重复入账。
  assert.deepEqual((await c.engine.readMessages(group, { limit: 100 })).messages.map(message => message.cursor), ['1', '2', '3', '4', '5', '6']);
});

test('A 拉黑 B 时还没收到 B 给 C 的 admit：C 经 A—C 推入群证明自证，A 验真接纳 C、双方正常收发，B 的正文仍隐藏；夹带正文、激活不了自己或验签不过的一律 403、零写入', async t => {
  const net = groupNetwork(t);
  const [a, b, c, e] = await Promise.all(['A', 'B', 'C', 'E'].map(name => net.node(name)));
  for (const [x, y] of [[a, b], [b, c], [a, c], [a, e]]) net.befriend(x, y);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await invite(a, e, group);
  await b.engine.sendText(group, 'b 拉黑前');
  await until(has(e, group, 'b 拉黑前'), 'E 经 A 收到');
  await a.engine.blockAuthor(b.root);
  // 先挡住 C 推给 A 的一切：拿到 C 的自证包，逐个试反例。
  let guard = true;
  a.gate = sent => (guard && sent.from === 'C' && sent.body?.op === 'push' ? Response.json({ error: '测试挡住' }, { status: 503 }) : undefined);
  // A 拉黑 B 之后 B 才拉 C：B 的 admit 从没到过 A。
  await invite(b, c, group);
  await c.engine.sendText(group, 'c 自证前');
  await until(() => net.log.some(one => one.from === 'C' && one.to === 'A' && one.body?.op === 'push' && one.body.events.some(record => record.author === c.root && record.body.type === 'join')), 'C 向 A 推入群证明');
  const proof = net.log.find(one => one.from === 'C' && one.to === 'A' && one.body?.op === 'push' && one.body.events.some(record => record.body.type === 'join' && record.author === c.root)).body;
  const admit = proof.events.find(record => record.author === b.root && record.body.type === 'admit');
  assert.ok(admit, '自证包里有 B 的 admit');
  const text = net.log.find(one => one.from === 'C' && one.body?.op === 'push' && one.body.events.some(record => record.body.type === 'text')).body.events[0];
  const offered = net.log.find(one => one.stream === 'invite' && one.to === 'C').body.events;
  const { group: other } = await c.engine.createGroup({ title: '别的群' });
  const [foreign] = (await createGroupStore(c.dir, c.root).exportEvents(other, { limit: 10 })).events;
  guard = false;
  const size = (await a.engine.getGroup(group)).size, seen = (await e.engine.getGroup(group)).size;
  const join = proof.events.find(record => record.author === c.root && record.body.type === 'join');
  for (const events of [
    [...proof.events, text], // 夹带正文
    offered, // B 的入群证明本身有效，但激活不了 C
    [...proof.events, foreign], // 夹带验签通过、但属于别的群的资格事件
    proof.events.map(record => (record === join ? { ...record, sig: record.sig.replace(/^./, x => (x === 'A' ? 'B' : 'A')) } : record)), // 验签不过
  ]) {
    assert.equal(await ask(c, a, 'sync', { body: { op: 'push', group, events } }), 403);
    assert.equal((await a.engine.getGroup(group)).size, size, 'A 一条没写');
    assert.equal(await memberOf(a, group, c), false);
  }
  assert.equal(await logged(a, e, group, eventHash(admit)), false, 'B 的 admit 也没写');
  assert.equal((await e.engine.getGroup(group)).size, seen, '也没转发给 E');
  // 放行：C 的同步重连后自证成功，A 写入 B 的 admit 与 C 的 join，随后照常同步。
  await reconnect(net, () => memberOf(a, group, c), 'A 认下 C');
  assert.ok(await logged(a, e, group, eventHash(admit)));
  await until(has(a, group, 'c 自证前'), 'A 补齐 C 之前的发言');
  await c.engine.sendText(group, 'c1');
  await until(has(a, group, 'c1'), 'A 收到 c1');
  await a.engine.sendText(group, 'a1');
  await until(has(c, group, 'a1'), 'C 收到 a1');
  await until(has(e, group, 'c1'), 'E 经 A 收到 c1');
  await b.engine.sendText(group, 'b 拉黑后');
  await until(has(c, group, 'b 拉黑后'), 'C 自己照常收 B 的');
  await a.engine.sendText(group, 'a2');
  await until(has(e, group, 'a2'), 'E 收到 a2');
  assert.ok(!(await a.texts(group)).some(one => one.startsWith('b ')), 'A 不显示 B 的正文');
  assert.ok(!(await e.texts(group)).includes('b 拉黑后'), 'A 不替 B 传播');
});

test('拉黑机器钥匙：被拉黑机器签的正文与邻居快照不显示、不对外导出，资格事件照常给', async t => {
  const net = groupNetwork(t);
  const [a, b, c, e] = await Promise.all(['A', 'B', 'C', 'E'].map(name => net.node(name)));
  for (const [x, y] of [[a, b], [b, c], [a, c], [a, e]]) net.befriend(x, y);
  const { group } = await a.engine.createGroup({ title: '小组' });
  for (const one of [b, c, e]) await invite(a, one, group);
  await b.engine.sendText(group, 'b 前');
  await until(has(e, group, 'b 前'), 'E 收到');
  await until(async () => b.root in (await a.engine.getGroup(group)).neighbors, 'A 有 B 的邻居快照');
  await a.engine.blockAuthor(b.machine);
  assert.deepEqual(await a.texts(group), []);
  assert.ok(!(b.root in (await a.engine.getGroup(group)).neighbors));
  // B 再说一句：经 C 到 A，A 入账但不显示、不给 E。
  const size = (await a.engine.getGroup(group)).size;
  await b.engine.sendText(group, 'b 后');
  await until(async () => (await a.engine.getGroup(group)).size === size + 1, 'A 经 C 收到 b 后');
  await a.engine.sendText(group, 'a 后');
  await until(has(e, group, 'a 后'), 'E 收到 a 后');
  assert.ok(!(await a.texts(group)).includes('b 后'));
  assert.ok(!(await e.texts(group)).includes('b 后'), 'A 不替 B 的机器传播');
  const response = await open(e, a, 'sync', { body: { op: 'pull', group, limit: 100 } }), page = await response.json();
  assert.equal(response.status, 200);
  assert.ok(!page.events.some(record => record.author === b.root && record.body.type === 'text'), '同步页不出 B 的正文');
  assert.ok(page.events.some(record => record.author === b.root && record.body.type === 'join'), '资格事件照给');
  assert.ok(!page.neighbors.some(record => record.author === b.root), '同步页不出 B 的邻居快照');
});

test('退过群的人拒收旧邀请：重投旧 admit 不记入待处理，残留的用过的邀请不再列出、同意时清掉；新邀请照常重入', async t => {
  const { net, a, b } = await chain(t);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  const old = net.log.find(one => one.stream === 'invite' && one.to === 'B').body;
  await b.engine.leaveGroup(group);
  await until(async () => !(await memberOf(a, group, b)), 'A 看到 B 退群');
  assert.equal(await ask(a, b, 'invite', { body: old }), 409);
  assert.deepEqual(await b.engine.listPendingInvites(), []);
  // 磁盘上残留一条失效的待处理邀请：同意时复核、清掉并拒绝。
  await b.stop();
  await createGroupStore(b.dir, b.root).setMeta(group, { pendingInvites: { [old.admitHash]: { from: b.friend(a), title: '小组', events: old.events, receivedAt: 0 } } });
  await b.start();
  assert.deepEqual(await b.engine.listPendingInvites(), []);
  await assert.rejects(b.engine.acceptInvite(group), error => error.code === 'invalid_state');
  assert.deepEqual((await createGroupStore(b.dir, b.root).meta(group)).pendingInvites, {});
  await invite(a, b, group);
  await a.engine.sendText(group, '回来了');
  await until(has(b, group, '回来了'), 'B 重入后收到');
});

test('建群落盘后中断：只剩 events.ndjson、没有 state.json，重启后 listGroups 照样列出', async t => {
  const net = groupNetwork(t), a = await net.node('A');
  const { group } = await a.engine.createGroup({ title: '断电' });
  await a.stop();
  const dir = join(a.dir, 'roots', digest(a.root), 'groups-v2', digest(group));
  await rm(join(dir, 'state.json'));
  assert.ok((await stat(join(dir, 'events.ndjson'))).size > 0);
  await a.start();
  assert.deepEqual((await a.engine.listGroups()).map(one => [one.group, one.title, one.active]), [[group, '断电', true]]);
  await a.engine.sendText(group, '还在');
  assert.deepEqual(await a.texts(group), ['还在']);
});

test('名片晚到：好友还没公布同步名片时投不出邀请，名片一到（Accord 变化）自动补投', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B', { holdCard: true });
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '小组' });
  assert.match((await a.engine.inviteFriend(group, a.friend(b))).admitHash, /^[0-9a-f]{64}$/, '签发落盘后立即返回，不等投递');
  assert.ok(!net.log.some(one => one.to === 'B'), '没有名片就不拨');
  b.holdCard = false;
  net.touch(b);
  await until(async () => (await b.engine.listPendingInvites()).length === 1, 'B 收到补投的邀请');
  await b.engine.acceptInvite(group);
  await until(() => memberOf(a, group, b), 'A 看到 B 入群');
});

test('投邀请：第一台机器挂起，30 秒后投给同一人的第二台机器', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b1 = await net.node('B1'), b2 = await net.node('B2', { sameRoot: b1 });
  net.befriend(a, b1);
  net.befriend(a, b2);
  await a.settled();
  const { group } = await a.engine.createGroup({ title: '小组' });
  const hung = Promise.withResolvers();
  b1.gate = (sent, signal) => {
    if (sent.stream !== 'invite') return;
    signal.addEventListener('abort', () => hung.reject(signal.reason), { once: true });
    return hung.promise;
  };
  const targets = () => net.log.filter(one => one.from === 'A' && one.stream === 'invite').map(one => one.to);
  try {
    await a.engine.inviteFriend(group, a.friend(b1));
    await until(() => targets().length > 0, '开始投邀请');
    await net.clock.advance(29_999);
    assert.deepEqual(targets(), ['B1']);
    await net.clock.advance(1);
    await until(async () => (await b2.engine.listPendingInvites()).some(invite => invite.group === group), 'B2 收到邀请');
    assert.deepEqual(targets(), ['B1', 'B2']);
  } finally {
    hung.resolve(new Response(null, { status: 503 }));
  }
});

test('名片首次发不出去：不等 Accord 变化，退避重试自动发出，对端随即发现并拨通', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B', { holdCard: true });
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '小组' });
  assert.match((await a.engine.inviteFriend(group, a.friend(b))).admitHash, /^[0-9a-f]{64}$/, '签发落盘后立即返回，不等投递');
  const failed = b.publishes.length;
  assert.ok(failed >= 1 && !net.cards.has('B'), '名片还没发出去');
  // 恢复后不碰 Accord，只推进时钟：B 的重试定时器到点把名片发出去，A 随即补投邀请。
  b.holdCard = false;
  await reconnect(net, async () => (await b.engine.listPendingInvites()).length === 1, 'B 重发名片后收到邀请');
  assert.equal(b.publishes.length, failed + 1, '重试一次就发出');
  assert.equal(net.cards.get('B').body.syncRecordId, b.syncRecordId);
  await b.engine.acceptInvite(group);
  await until(() => memberOf(a, group, b), 'A 看到 B 入群');
  await a.engine.sendText(group, '通了');
  await until(has(b, group, '通了'), 'B 收到');
  assert.ok(net.log.filter(one => one.to === 'B').every(one => one.id === b.syncRecordId));
});

test('所有邻居离线时退群：leave 记进待投清单，双方重启、A 上线后 B 自动补送，A 确认 B 不在籍后可再邀请 B 重入', async t => {
  const { net, a, b } = await chain(t);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  net.offline(a);
  const { hash } = await b.engine.leaveGroup(group);
  assert.equal(await ask(b, a, 'sync', { body: { op: 'pull', group, limit: 10 } }).catch(error => error.code), 'peer_offline');
  await a.stop();
  await b.stop();
  const pending = async () => (await createGroupStore(b.dir, b.root).meta(group)).pendingLeavePeers;
  assert.deepEqual(await pending(), [{ author: a.root, machine: a.machine, leaveHash: hash }], '待投清单落盘');
  await b.start();
  await a.start();
  assert.equal(await memberOf(a, group, b), true, 'A 还不知道 B 退了');
  net.online(a);
  await reconnect(net, async () => !(await memberOf(a, group, b)), 'B 补送 leave，A 看到 B 退群');
  await until(async () => (await pending()).length === 0, 'B 划掉已确认的 A');
  assert.ok(net.log.some(one => one.from === 'B' && one.to === 'A' && one.body?.op === 'push' && one.body.events.some(record => eventHash(record) === hash) && one.status === 200));
  // 退了的人照旧读不到、也同步不了。
  assert.equal(await ask(b, a, 'sync', { body: { op: 'pull', group, limit: 10 } }), 403);
  assert.equal(await ask(a, b, 'events', { search: `?group=${group}` }), 403);
  await invite(a, b, group);
  await a.engine.sendText(group, '回来了');
  await until(has(b, group, '回来了'), 'B 重入后收到');
});

test('同意邀请不等远端：邀请人的 push 挂起时 acceptInvite 立即返回、本机已入群且邀请清掉，放开后同步照常完成', async t => {
  const { a, b } = await chain(t);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await a.engine.inviteFriend(group, a.friend(b));
  await until(async () => (await b.engine.listPendingInvites()).length === 1, 'B 收到邀请');
  let release;
  const held = new Promise(resolve => { release = resolve; });
  a.gate = sent => (sent.from === 'B' && sent.stream === 'sync' ? held : undefined);
  let done = false;
  const accepted = b.engine.acceptInvite(group).then(result => { done = true; return result; });
  await until(() => done, 'acceptInvite 不等远端就返回');
  assert.deepEqual(await accepted, { group });
  assert.equal((await b.engine.getGroup(group)).active, true);
  assert.deepEqual(await b.engine.listPendingInvites(), []);
  assert.equal(await memberOf(a, group, b), false, 'A 还没收到');
  release();
  await until(() => memberOf(a, group, b), 'A 看到 B 入群');
  await a.engine.sendText(group, '通了');
  await until(has(b, group, '通了'), 'B 收到');
});

test('邀请被对端确定性拒收（400）：不再重试，Accord 变化与 60 秒定时都不再投', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '小组' });
  b.gate = sent => (sent.stream === 'invite' ? Response.json({ error: '邀请不合法' }, { status: 400 }) : undefined);
  const invites = () => net.log.filter(one => one.stream === 'invite' && one.to === 'B');
  await a.engine.inviteFriend(group, a.friend(b));
  await until(() => invites().length === 1 && invites()[0].status === 400, '投出一次、被拒');
  for (let i = 0; i < 3; i++) {
    net.touch(a);
    await net.clock.advance(60_000);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(invites().length, 1, '没有再投');
});

test('首次载入群目录失败：启动报错而不是给一张空列表；修好后重启照常列出', async t => {
  const net = groupNetwork(t), a = await net.node('A');
  const { group } = await a.engine.createGroup({ title: '小组' });
  await a.stop();
  const groups = join(a.dir, 'roots', digest(a.root), 'groups-v2');
  await rename(groups, `${groups}.bak`);
  await writeFile(groups, '');
  await assert.rejects(a.start(), error => error.code === 'ENOTDIR');
  assert.equal(a.engine, null);
  await rm(groups);
  await rename(`${groups}.bak`, groups);
  await a.start();
  assert.deepEqual((await a.engine.listGroups()).map(one => one.group), [group]);
});

test('离群补投带本人入群证明：A 离线期间 B 先签 admit(C) 再退群，A 重连后照样当场收下 leave，B 清空待投清单', async t => {
  const { net, a, b, c } = await chain(t);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  net.offline(a);
  await b.engine.inviteFriend(group, b.friend(c));
  const { hash } = await b.engine.leaveGroup(group);
  const pending = async () => (await createGroupStore(b.dir, b.root).meta(group)).pendingLeavePeers;
  assert.deepEqual(await pending(), [{ author: a.root, machine: a.machine, leaveHash: hash }]);
  net.online(a);
  await reconnect(net, async () => !(await memberOf(a, group, b)), 'A 收下 B 的 leave');
  await until(async () => (await pending()).length === 0, 'B 清空待投清单');
  const notice = net.log.find(one => one.from === 'B' && one.to === 'A' && one.status === 200 && one.body?.events?.some(record => eventHash(record) === hash)).body;
  assert.deepEqual(notice.events.map(record => record.body.type), ['create', 'admit', 'join', 'leave'], '只带证明本人在过、现已退群的资格事件');
});

test('切换个人身份时新身份的群目录载入失败：引擎整套保留旧身份与旧 Accord 快照，修好后再变化才一并换上', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '小组' });
  await invite(a, b, group);
  await b.engine.sendText(group, 'b 说');
  await until(has(a, group, 'b 说'), 'A 收到');
  const before = a.root;
  a.rebind();
  const groups = join(a.dir, 'roots', digest(a.root), 'groups-v2');
  await mkdir(join(groups, '..'), { recursive: true });
  await writeFile(groups, '');
  // 同一份新 Accord 快照里还拉黑了 B：载入失败时这一份不生效，B 的话照常显示，不出现旧群列表配新快照。
  await a.engine.blockAuthor(b.root);
  assert.equal(a.engine.selfRoot(), before);
  assert.deepEqual((await a.engine.listGroups()).map(one => [one.group, one.active]), [[group, true]]);
  assert.deepEqual(await a.texts(group), ['b 说']);
  await rm(groups);
  await a.engine.unblockAuthor(b.root);
  assert.equal(a.engine.selfRoot(), a.root);
  assert.deepEqual(await a.engine.listGroups(), []);
});

async function switchRoot(net, node, key) {
  node.rebind(key);
  for (const one of net.nodes.values()) net.touch(one);
  await node.settled();
  assert.equal(node.engine.selfRoot(), node.root);
}

const eventsOf = async (node, owner, group) => (await createGroupStore(node.dir, owner).exportEvents(group, { limit: 100 })).events;

test('同机两身份同群：签完扣住回包、排队中及送达前切换身份，旧稿均不入账或推送', async t => {
  const net = groupNetwork(t), peer = await net.node('P'), node = await net.node('N');
  net.befriend(peer, node);
  const { group } = await peer.engine.createGroup({ title: '原名' });
  const second = node.keys.root;
  await invite(peer, node, group);
  await switchRoot(net, node);
  await invite(peer, node, group);
  const first = node.root;
  const signed = Promise.withResolvers(), release = Promise.withResolvers(), call = node.coda.call;
  node.coda.call = async (ref, op, input) => {
    const result = await call(ref, op, input);
    if (op === 'sign' && input.body.type === 'profile') {
      signed.resolve();
      await release.promise;
    }
    return result;
  };
  const held = node.engine.updateTitle(group, '签名中', first);
  await signed.promise;
  const queued = node.engine.updateTitle(group, '排队中', first);
  await switchRoot(net, node, second);
  release.resolve();
  const results = await Promise.allSettled([held, queued, node.engine.updateTitle(group, '晚送达', first)]);
  const profiles = items => items.filter(one => one.body.type === 'profile');
  assert.deepEqual(profiles(node.signs).map(one => one.expectAuthor === first), [true]);
  for (const owner of [first, node.root]) assert.equal(profiles(await eventsOf(node, owner, group)).length, 0);
  assert.equal(profiles(net.log.flatMap(one => one.body?.events ?? [])).length, 0);
  for (const { reason } of results) {
    assert.equal(reason?.effects, 'none');
    assert.match(reason.message, /核对.*身份/);
  }
  const { hash } = await node.engine.updateTitle(group, '本人的群名', node.root);
  await until(async () => (await peer.engine.getGroup(group)).title === '本人的群名', '同身份改名送达');
  assert.deepEqual(profiles(await eventsOf(node, node.root, group)).map(eventHash), [hash]);
  assert.equal(profiles(node.signs).length, 2);
});

test('接受邀请导入入群证明后换根：保留原身份待办，不能换人签 join 或报零副作用', async t => {
  const net = groupNetwork(t), peer = await net.node('P'), node = await net.node('N');
  net.befriend(peer, node);
  const { group } = await peer.engine.createGroup({ title: '原名' }), first = node.root;
  await peer.engine.inviteFriend(group, peer.friend(node));
  await until(async () => (await node.engine.listPendingInvites()).length === 1, '收到邀请');
  const imported = Promise.withResolvers(), release = Promise.withResolvers(), get = node.coda.get;
  let ready = false;
  node.engine.onChange(change => { if (change.group === group) ready = true; });
  node.coda.get = async ref => {
    if (ready && ref.kind === 'coda/accord@1') {
      imported.resolve();
      await release.promise;
    }
    return get(ref);
  };
  const accepting = node.engine.acceptInvite(group, first);
  await imported.promise;
  const declining = node.engine.declineInvite(group, first);
  assert.deepEqual((await eventsOf(node, first, group)).map(one => one.body.type), ['create', 'admit']);
  await switchRoot(net, node);
  release.resolve();
  await Promise.all([
    assert.rejects(accepting, error => /核对.*身份/.test(error.message) && ['some', 'unknown'].includes(error.effects)),
    assert.rejects(declining, error => /核对.*身份/.test(error.message) && error.effects === 'none'),
  ]);
  const pending = Object.values((await createGroupStore(node.dir, first).meta(group)).pendingInvites);
  assert.deepEqual(pending.map(one => one.declined === true), [false]);
  assert.deepEqual(await createGroupStore(node.dir, node.root).groups(), []);
  assert.equal(node.signs.length, 0);
  assert.equal(net.log.filter(one => one.from === node.name && one.body?.op === 'push').length, 0);
});

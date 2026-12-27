// 群内多跳隧道的多端集成验收：几台真实的 startGroupEngine 经 group-network-host.mjs 模拟的 Level 43 隧道（严格逐跳的绑定核对与中继放行、
// 终点独立认证、半关闭双工、任期信号与拉黑即断、传输断边与传输故障注入）互相取附件；页面桥接经强制消息上限的包装通道分块收发。
// 基本拓扑是菱形 A—B—C、A—D—C（A 与 C 不是直连好友），B 的个人公钥小于 D 的，所以 A 到 C 的首选路是 A-B-C。
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { createGroupViewBridge } from '../../../plugins/friend-chat/lib/group-view-bridge.mjs';
import { HOUR, groupNetwork, invite, until } from './group-network-host.mjs';

const ENDPOINT = { plugin: 'friend-chat', name: 'attachment' }, POLICY = 'friend-chat';
// 真实宿主的上限：页面消息（请求与回复）128 KiB，coda.self 的返回值 1 MiB。
const PAGE_LIMIT = 128 * 1024, SELF_LIMIT = 1024 * 1024, CHUNK = 48 * 1024;
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const pinned = node => ({ author: node.root, machine: node.machine });
const sorted = (...nodes) => nodes.map(node => node.root).sort();
const tunnelsOf = (net, from = 0) => net.tunnels.slice(from).map(({ route, result, edge }) => ({ route, result, ...(edge === undefined ? {} : { edge }) }));

/** 菱形群：A 建群邀 B、D，B 邀 C；等到 A 看到四人的邻居快照都齐、首选路是 A-B-C。`extra` 给另外几端的名字（不入群）。 */
async function diamond(t, { extra = [] } = {}) {
  const net = groupNetwork(t);
  const [a, c, p, q, ...others] = await Promise.all(['A', 'C', 'P', 'Q', ...extra].map(name => net.node(name)));
  const [b, d] = p.root < q.root ? [p, q] : [q, p];
  for (const [x, y] of [[a, b], [a, d], [b, c], [d, c]]) net.befriend(x, y);
  const { group } = await a.engine.createGroup({ title: '菱形' });
  await invite(a, b, group);
  await invite(a, d, group);
  await invite(b, c, group);
  const expected = { [a.root]: sorted(b, d), [b.root]: sorted(a, c), [c.root]: sorted(b, d), [d.root]: sorted(a, c) };
  const settled = neighbors => Object.keys(expected).every(author => JSON.stringify(neighbors[author]) === JSON.stringify(expected[author]));
  await until(async () => settled((await a.engine.getGroup(group)).neighbors), 'A 看到四人的双向邻居快照');
  const { routes } = await a.engine.listGroupRoutes(group, c.root);
  assert.deepEqual(routes, [{ target: pinned(c), route: [pinned(a), pinned(b), pinned(c)] }]);
  return { net, a, b, c, d, others, group };
}

/**
 * 群管理页的动作经页面消息 / coda.self 调用的包装通道：请求与回复都按 JSON 过一道，超过 128 KiB 页面消息上限或 1 MiB self 返回上限即判失败。
 * 给 `call(type, input)`。
 */
function channel(node) {
  const bridge = createGroupViewBridge(node.coda, node.engine);
  let rid = 0;
  return async (type, input) => {
    const request = JSON.stringify({ type, rid: `r${++rid}`, ...input });
    assert.ok(Buffer.byteLength(request) <= PAGE_LIMIT, `${type} 请求 ${Buffer.byteLength(request)} 字节超过页面消息上限`);
    const value = await bridge[type](JSON.parse(request));
    assert.ok(Buffer.byteLength(JSON.stringify(value)) <= SELF_LIMIT, `${type} 返回超过 coda.self 上限`);
    const reply = JSON.stringify({ type: 'reply', rid: `r${rid}`, ok: true, value });
    assert.ok(Buffer.byteLength(reply) <= PAGE_LIMIT, `${type} 回复 ${Buffer.byteLength(reply)} 字节超过页面消息上限`);
    return JSON.parse(reply).value;
  };
}

/** 回传方向到 `at` 字节时挂起：`reached` 在挂起时兑现，`release()` 放行。 */
function holdAt(net, at) {
  let reached, release;
  const hold = { reached: new Promise(resolve => { reached = resolve; }), release: null };
  const gate = new Promise(resolve => { release = resolve; });
  hold.release = release;
  net.wire = async ({ from, offset, chunk }) => {
    if (from === 'target' && offset + chunk.length >= at) { reached(); await gate; }
    return chunk;
  };
  return hold;
}

/** 等下载 `fetching` 到达挂起点 `hold`：两者谁先有结论以谁为准；下载先结束就让测试失败，先失败就带着它的原错误失败。 */
async function reach(hold, fetching) {
  await Promise.race([hold.reached, fetching.then(() => assert.fail('下载在到达挂起点之前就结束了'))]);
}

const DEADLINE = 10_000;
/** `node` 带 10 秒期限取附件；到期没结束就以 `what`（哪一次）加模拟隧道这次的收发与 FIN 轨迹失败。 */
async function fetchWithin(net, node, what, options) {
  const cancel = new AbortController(), from = net.tunnels.length;
  const expired = new Promise((resolve, reject) => cancel.signal.addEventListener('abort', () => reject(cancel.signal.reason), { once: true }));
  const timer = setTimeout(() => cancel.abort(), DEADLINE);
  try {
    return await Promise.race([node.engine.fetchGroupAttachment({ ...options, signal: cancel.signal }), expired]);
  } catch (error) {
    if (!cancel.signal.aborted) throw error;
    const tunnels = net.tunnels.slice(from).map(({ route, result, trace, events }) => ({ route, result, trace, events }));
    assert.fail(`${what}超过 ${DEADLINE / 1000} 秒没结束；模拟隧道轨迹：${JSON.stringify(tunnels)}`);
  } finally { clearTimeout(timer); }
}

test('菱形多跳：A 经 B 取 C 的 256 KiB 以上随机附件，请求半关闭后 C 完整回传、摘要一致；中继只见开通票据不见明文；B 证书过期仍按绑定转发', async t => {
  const { net, a, b, c, d, group } = await diamond(t);
  // A 与 C 没有直连好友边。
  assert.equal(a.friends.has(c.name), false);
  assert.equal(a.accord().status.friends.some(f => f.author === c.root), false);

  const bytes = randomBytes(256 * 1024 + 4099);
  const saved = await c.engine.registerGroupAttachment({ group, bytes, name: 'blob.bin', mime: 'application/octet-stream' });
  assert.deepEqual(saved, { sha256: sha(bytes), size: bytes.length, name: 'blob.bin', mime: 'application/octet-stream' });

  const fetched = await fetchWithin(net, a, '首次下载', { group, fromAuthor: c.root, sha256: saved.sha256 });
  assert.equal(fetched.size, bytes.length);
  assert.equal(sha(fetched.bytes), saved.sha256);
  assert.ok(fetched.bytes.equals(bytes));
  assert.deepEqual(tunnelsOf(net), [{ route: [b.name, c.name], result: 'ok' }]);

  // 半关闭：A 的请求行写完就结束写半边，C 读到 EOF 后才开始回写，回完再结束。
  const { trace } = net.tunnels[0];
  const sourceFin = trace.findIndex(([from, what]) => from === 'source' && what === 'fin');
  const firstReply = trace.findIndex(([from, what]) => from === 'target' && what === 'data');
  assert.ok(sourceFin >= 1 && sourceFin < firstReply, JSON.stringify(trace.slice(0, 4)));
  assert.equal(trace.filter(([from]) => from === 'source').length, sourceFin + 1);
  assert.deepEqual(trace.at(-1), ['target', 'fin']);
  const replied = trace.filter(([from, what]) => from === 'target' && what === 'data').reduce((sum, [, , size]) => sum + size, 0);
  const headLine = `${JSON.stringify({ ok: true, sha256: saved.sha256, size: bytes.length })}\n`;
  assert.equal(replied, Buffer.byteLength(headLine) + bytes.length);
  await until(() => net.active.size === 0, '隧道干净关闭');

  // 中继 B：只被问过一次放行，拿到的是开通票据，没有任何附件内容；D 不在路上。
  assert.equal(b.tunnelSeen.relay.length, 1);
  const [opening] = b.tunnelSeen.relay;
  assert.deepEqual(Object.keys(opening).sort(), ['context', 'endpoint', 'hopIndex', 'nextHop', 'policy', 'prevHop', 'route', 'source', 'target', 'tunnelId']);
  assert.deepEqual([opening.source, opening.prevHop, opening.nextHop, opening.target, opening.hopIndex, opening.policy, opening.context],
    [pinned(a), pinned(a), pinned(c), pinned(c), 1, POLICY, group]);
  assert.deepEqual(opening.route, [pinned(a), pinned(b), pinned(c)]);
  const seen = JSON.stringify(b.tunnelSeen);
  for (const sample of [bytes.subarray(1000, 1032).toString('hex'), bytes.subarray(1000, 1032).toString('base64')]) assert.equal(seen.includes(sample), false);
  assert.equal(d.tunnelSeen.relay.length, 0);
  // 终点认到的是端到端的源 A，不是中继 B。
  assert.deepEqual(c.tunnelSeen.authorize, [{ author: a.root, machine: a.machine, endpoint: 'attachment', policy: POLICY, context: group, tunnelId: net.tunnels[0].id }]);
  assert.equal(c.tunnelSeen.handle.length, 1);

  // B 的 24h 个人证书过期（A、C 的仍有效）：中继按绑定放行，照样经 B 取到。
  b.renew(1);
  await net.clock.advance(2 * HOUR);
  assert.equal(b.accord().status.certificate.active, false);
  assert.equal(a.accord().status.friends.find(f => f.author === b.root).bound, false);
  const again = await fetchWithin(net, a, '证书过期后下载', { group, fromAuthor: c.root, sha256: saved.sha256 });
  assert.ok(again.bytes.equals(bytes));
  assert.deepEqual(tunnelsOf(net, 1), [{ route: [b.name, c.name], result: 'ok' }]);
  assert.equal(b.tunnelSeen.relay.length, 2);
});

test('断边换路：B—C 传输断边（好友绑定与邻居快照都在），首选路 A-B-C 逐跳到 B、B 放行后拨 C 回 next_unavailable（edge 1），排除断边经 A-D-C 取到；真解除 B—C 好友绑定后 B 的 relay 拒放行，A 收到 denied、不换路', async t => {
  const { net, a, b, c, d, group } = await diamond(t);
  const bytes = randomBytes(300_000);
  const { sha256 } = await c.engine.registerGroupAttachment({ group, bytes });
  net.failEdge(b, c);
  const fetched = await a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256 });
  assert.ok(fetched.bytes.equals(bytes));
  assert.deepEqual(tunnelsOf(net), [{ route: [b.name, c.name], result: 'next_unavailable', edge: 1 }, { route: [d.name, c.name], result: 'ok' }]);
  // 严格逐跳：B 先放行了，才去拨 C；断边那次没到终点，C 只认证、处理过一次（经 D 那次）。
  assert.equal(b.tunnelSeen.relay.length, 1);
  assert.equal(d.tunnelSeen.relay.length, 1);
  assert.equal(c.tunnelSeen.authorize.length, 1);
  assert.equal(c.tunnelSeen.handle.length, 1);

  // 真解除 B—C 好友绑定，B、C 下一次重签邻居快照失败：A 手里还是旧图（首选仍是 A-B-C）。
  for (const node of [b, c]) node.faults.sign.push(Object.assign(new Error('暂不签'), { code: 'unavailable' }));
  net.unfriend(b, c);
  await until(() => b.engine.reachability(group, pinned(c)) === 'none', 'B 看到 C 不再是直连好友');
  assert.deepEqual((await a.engine.listGroupRoutes(group, c.root)).routes[0].route, [pinned(a), pinned(b), pinned(c)]);
  const from = net.tunnels.length;
  await assert.rejects(a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256 }), { code: 'denied', effects: 'none' });
  assert.deepEqual(tunnelsOf(net, from), [{ route: [b.name, c.name], result: 'denied' }]);
  assert.equal(b.tunnelSeen.relay.length, 2);
  assert.equal(d.tunnelSeen.relay.length, 1);
  assert.equal(c.tunnelSeen.authorize.length, 1);
});

test('不放行：错机器公钥的跳中继拒绝；非成员、已退群成员不被选路、不能当中继，也不能作为源被终点放行', async t => {
  const { net, a, b, c, d, group, others: [x, e] } = await diamond(t, { extra: ['X', 'E'] });
  const { sha256 } = await c.engine.registerGroupAttachment({ group, bytes: randomBytes(4096) });

  // 目标写成 C 本人、但机器公钥是群里没公布过的：B 的中继策略拒绝。
  await assert.rejects(a.dial({ route: [pinned(b), { author: c.root, machine: x.machine }], endpoint: ENDPOINT, policy: POLICY, context: group }), { code: 'denied', effects: 'none' });
  assert.deepEqual(b.tunnelSeen.relay.at(-1).target, { author: c.root, machine: x.machine });
  // 把中继那跳换成别人（X）的机器公钥：宿主逐跳核对绑定，第一条边就不通。
  await assert.rejects(a.dial({ route: [{ author: b.root, machine: x.machine }, pinned(c)], endpoint: ENDPOINT, policy: POLICY, context: group }),
    { code: 'next_unavailable', edge: 0, effects: 'none' });

  // E 是 A、C 的直连好友但不在群里：不被选路、不能被拨，也不能当中继。
  net.befriend(a, e);
  net.befriend(e, c);
  assert.deepEqual((await a.engine.listGroupRoutes(group)).routes.map(one => one.target.author).sort(), sorted(b, c, d));
  await assert.rejects(a.engine.fetchGroupAttachment({ group, fromAuthor: e.root, sha256 }), { code: 'invalid_state' });
  await assert.rejects(a.dial({ route: [pinned(e), pinned(c)], endpoint: ENDPOINT, policy: POLICY, context: group }), { code: 'denied', effects: 'none' });
  assert.equal(e.tunnelSeen.relay.length, 1);

  // D 退群：A 不再选它（也不选路经过它），它不能当中继，也不能作为源被 C 放行。
  await d.engine.leaveGroup(group);
  await until(async () => !(await a.engine.getGroup(group)).members.some(member => member.author === d.root), 'A 看到 D 退群');
  assert.deepEqual((await a.engine.listGroupRoutes(group)).routes.map(one => one.target.author).sort(), sorted(b, c));
  await assert.rejects(a.dial({ route: [pinned(d), pinned(c)], endpoint: ENDPOINT, policy: POLICY, context: group }), { code: 'denied', effects: 'none' });
  // C 本机也已把 D 移出成员，才拨 C（不靠节点间收敛的先后）。
  await until(async () => !(await c.engine.getGroup(group)).members.some(member => member.author === d.root), 'C 看到 D 退群');
  const authorized = c.tunnelSeen.authorize.length;
  await assert.rejects(d.dial({ route: [pinned(c)], endpoint: ENDPOINT, context: group }), { code: 'denied', effects: 'none' });
  assert.deepEqual(c.tunnelSeen.authorize.slice(authorized).map(peer => peer.author), [d.root]);
  assert.equal(c.tunnelSeen.handle.length, 0);
});

test('一人多台取附件：从签发那条消息的那台取；另一台没有这份，答没有', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B'), c1 = await net.node('C1'), c2 = await net.node('C2', { sameRoot: c1 });
  for (const other of [a, c1, c2]) net.befriend(b, other);
  const { group } = await a.engine.createGroup({ title: '群' }), bytes = randomBytes(4096);
  await invite(a, b, group);
  await invite(b, c1, group);
  await until(async () => (await a.engine.listGroupRoutes(group, c1.root)).routes.filter(one => one.route).length === 2, 'A 到 C 的两台都有路');
  const { sha256 } = await c2.engine.registerGroupAttachment({ group, bytes });
  const { size } = await a.engine.cacheGroupAttachment({ group, fromAuthor: c1.root, fromMachine: c2.machine, sha256 });
  assert.equal(size, bytes.length);
  assert.deepEqual(net.tunnels.at(-1).route, ['B', 'C2']);
  await assert.rejects(a.engine.fetchGroupAttachment({ group, fromAuthor: c1.root, fromMachine: c1.machine, sha256 }), { code: 'not_found' });
});

test('单边公布：C 入群后只有 C 的快照列了 B（B 重签快照失败），A 的图里没有 B—C 边，listGroupRoutes 与取附件都不成路、不拨号', async t => {
  const net = groupNetwork(t);
  const [a, b, c] = await Promise.all(['A', 'B', 'C'].map(name => net.node(name)));
  net.befriend(a, b);
  net.befriend(b, c);
  const { group } = await a.engine.createGroup({ title: '链' });
  await invite(a, b, group);
  await b.engine.inviteFriend(group, b.friend(c));
  await until(async () => (await c.engine.listPendingInvites()).some(one => one.group === group), 'C 收到邀请');
  // B 签完 admit 之后的下一次签名（把 C 加进自己的邻居快照）失败：B 的快照仍只列 A。
  b.faults.sign.push(Object.assign(new Error('暂不签'), { code: 'unavailable' }));
  await c.engine.acceptInvite(group);
  await until(async () => JSON.stringify((await a.engine.getGroup(group)).neighbors[c.root]) === JSON.stringify([b.root]), 'A 收到 C 的快照');
  assert.equal(b.faults.sign.length, 0);
  assert.deepEqual((await a.engine.getGroup(group)).neighbors[b.root], [a.root]);
  const { sha256 } = await c.engine.registerGroupAttachment({ group, bytes: randomBytes(4096) });

  assert.deepEqual((await a.engine.listGroupRoutes(group, c.root)).routes, [{ target: pinned(c), route: null }]);
  await assert.rejects(a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256 }), { code: 'no_route', effects: 'none' });
  assert.deepEqual(net.tunnels, []);
});

test('中继传输中退群：A 经 B 取 C 的大附件挂在半路，B 退群即撤销任期信号、强拆转运流，A 以中断错误失败、拿不到半截数据', async t => {
  const { net, a, b, c, group } = await diamond(t);
  const bytes = randomBytes(1024 * 1024);
  const { sha256 } = await c.engine.registerGroupAttachment({ group, bytes });
  const hold = holdAt(net, 256 * 1024), cancel = new AbortController();
  const fetching = a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256, signal: cancel.signal });
  try {
    await reach(hold, fetching);
    assert.equal(net.active.size, 1);

    // 退群一返回，转运流就已强拆（不等回传放行）。
    await b.engine.leaveGroup(group);
    assert.equal(net.active.size, 0);
    hold.release();
    await assert.rejects(fetching, { code: 'interrupted' });
    assert.deepEqual(tunnelsOf(net), [{ route: [b.name, c.name], result: 'ok' }]);
    // 没有正常结束：回传方向没有 FIN。
    assert.equal(net.tunnels[0].trace.some(([from, what]) => from === 'target' && what === 'fin'), false);
  } finally { hold.release(); cancel.abort(); net.wire = null; }
});

test('发起端退群：A 经 B 取 C 的大附件正文传到半路，A 退群即中断下载与隧道，取附件以中断错误失败、不返回数据', async t => {
  const { net, a, c, group } = await diamond(t);
  const bytes = randomBytes(1024 * 1024);
  const { sha256 } = await c.engine.registerGroupAttachment({ group, bytes });
  const hold = holdAt(net, 256 * 1024), cancel = new AbortController();
  let result;
  const fetching = a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256, signal: cancel.signal }).then(value => { result = value; });
  try {
    await reach(hold, fetching);
    assert.equal(net.active.size, 1);

    // 退群一返回，隧道就已强拆；不等回传放行，下载就已失败。
    await a.engine.leaveGroup(group);
    assert.equal(net.active.size, 0);
    await assert.rejects(fetching, { code: 'interrupted' });
    hold.release();
    assert.equal(result, undefined);
    assert.equal(net.tunnels[0].trace.some(([from, what]) => from === 'target' && what === 'fin'), false);
  } finally { hold.release(); cancel.abort(); net.wire = null; }
});

test('拉黑即断：A 经 B 取 C 的附件挂在半路，C 拉黑 A 即强拆存量流；A 再取被拒，不绕路', async t => {
  const { net, a, b, c, d, group } = await diamond(t);
  const bytes = randomBytes(1024 * 1024);
  const { sha256 } = await c.engine.registerGroupAttachment({ group, bytes });
  const hold = holdAt(net, 256 * 1024), cancel = new AbortController();
  const fetching = a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256, signal: cancel.signal });
  try {
    await reach(hold, fetching);

    await c.engine.blockAuthor(a.root);
    assert.equal(net.active.size, 0);
    hold.release();
    await assert.rejects(fetching, { code: 'interrupted' });
  } finally { hold.release(); cancel.abort(); net.wire = null; }

  const authorized = c.tunnelSeen.authorize.length;
  await assert.rejects(a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256 }), { code: 'denied', effects: 'none' });
  assert.deepEqual(tunnelsOf(net, 1), [{ route: [b.name, c.name], result: 'denied' }]);
  assert.equal(c.tunnelSeen.authorize.length, authorized);
  assert.equal(d.tunnelSeen.relay.length, 0);
});

test('越权反例：持有别的群的附件摘要也取不到（not_found）；不在群里的 E 经 B 借道或绕过 B 直通 C，C 认到的始终是 E、拒绝且从不调用 handle', async t => {
  const { net, a, b, c, group, others: [e] } = await diamond(t, { extra: ['E'] });
  net.befriend(b, e);
  const inG1 = await c.engine.registerGroupAttachment({ group, bytes: randomBytes(8192) });

  // E 是 B 的直连好友、不在 G1：经 B 借道，B 的中继策略不放行，C 根本没被问。
  await assert.rejects(e.dial({ route: [pinned(b), pinned(c)], endpoint: ENDPOINT, policy: POLICY, context: group }), { code: 'denied', effects: 'none' });
  assert.equal(c.tunnelSeen.authorize.length, 0);
  // 仿真层绕过 B 的策略直通 C（context 仍是 G1）：C 只拿端到端的源身份认证，认到的是 E 而不是 B，拒绝。
  await assert.rejects(e.dial({ route: [pinned(b), pinned(c)], endpoint: ENDPOINT, policy: POLICY, context: group }, { skipRelays: true }), { code: 'denied', effects: 'none' });
  assert.equal(c.tunnelSeen.authorize.length, 1);
  const [peer] = c.tunnelSeen.authorize;
  assert.deepEqual([peer.author, peer.machine, peer.context], [e.root, e.machine, group]);
  assert.notEqual(peer.author, b.root);
  assert.equal(c.tunnelSeen.handle.length, 0);
  // E 自己的引擎也不让它在不在籍的群里取附件。
  await assert.rejects(e.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256: inG1.sha256 }), { code: 'invalid_state' });

  // 跨群摘要隔离：C 只把这份登记在自己的 G2，A 拿着摘要在 G1 取，C 认证 A 通过、但回 not_found。
  const { group: g2 } = await c.engine.createGroup({ title: 'G2' });
  const onlyG2 = await c.engine.registerGroupAttachment({ group: g2, bytes: randomBytes(8192) });
  await assert.rejects(a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256: onlyG2.sha256 }), { code: 'not_found' });
  assert.deepEqual(c.tunnelSeen.authorize.at(-1).author, a.root);
  // 同一隧道路径上取登记在 G1 的照常成功。
  assert.equal((await a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256: inG1.sha256 })).size, 8192);
});

test('完整性：回传中途篡改 1 字节、提前结束、未发 FIN 就截断，取附件都失败并丢弃结果；故障撤掉后照常取到', async t => {
  const { net, a, c, group } = await diamond(t);
  const bytes = randomBytes(300_000);
  const { sha256 } = await c.engine.registerGroupAttachment({ group, bytes });
  const AT = 100_000;
  const fault = action => {
    let done = false;
    net.wire = ({ from, offset, chunk }) => {
      if (done || from !== 'target' || offset + chunk.length <= AT) return chunk;
      done = true;
      if (action !== 'flip') return action;
      const copy = Buffer.from(chunk);
      copy[AT - offset] ^= 0xff;
      return copy;
    };
  };
  const fetch = () => a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256 });

  fault('flip');
  await assert.rejects(fetch(), { code: 'integrity_error' });
  // 提前结束（正常 FIN，但短了）。
  fault('fin');
  await assert.rejects(fetch(), { code: 'integrity_error' });
  // 中途截断、没有 FIN：隧道强拆。
  fault('cut');
  await assert.rejects(fetch(), { code: 'interrupted' });
  await until(() => net.active.size === 0, '故障隧道都已关闭');

  net.wire = null;
  assert.ok((await fetch()).bytes.equals(bytes));
});

test('拨号途中失效：C 的 authorize 挂起期间 C 拉黑 A 或 A 取消拨号，authorize 放行返回后宿主复查即拒绝，handle 零调用、不交出流', async t => {
  const { net, a, c, group } = await diamond(t);
  const { sha256 } = await c.engine.registerGroupAttachment({ group, bytes: randomBytes(4096) });
  const endpoint = c.tunnel.endpoints.attachment;
  // 把 C 的 authorize 换成：挂起到放行，之后不论情况一律放行（模拟一个过时的放行结论）。
  function holdAuthorize() {
    let reached, release;
    const hold = { reached: new Promise(resolve => { reached = resolve; }), release: null };
    const gate = new Promise(resolve => { release = resolve; });
    hold.release = release;
    endpoint.authorize = async () => { reached(); await gate; return true; };
    return hold;
  }

  // 挂起期间 C 拉黑 A。
  let hold = holdAuthorize(), cancel = new AbortController();
  const blocked = a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256, signal: cancel.signal });
  try {
    await reach(hold, blocked);
    assert.equal(net.active.size, 1);
    await c.engine.blockAuthor(a.root);
    assert.equal(net.active.size, 0);
    hold.release();
    // 先等拨号有结论、断言 handle 没被调用，再看拨号报错（宿主若交出已强拆的流，取附件会一直挂着）。
    await until(() => net.tunnels[0].result, '第一次拨号有结论');
    assert.equal(c.tunnelSeen.handle.length, 0);
    await assert.rejects(blocked, { code: 'denied', effects: 'none' });
  } finally { hold.release(); cancel.abort(); }
  await c.engine.unblockAuthor(a.root);

  // 挂起期间 A 取消拨号。
  hold = holdAuthorize();
  cancel = new AbortController();
  const cancelled = a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256, signal: cancel.signal });
  try {
    await reach(hold, cancelled);
    cancel.abort();
    assert.equal(net.active.size, 0);
    hold.release();
    await until(() => net.tunnels[1].result, '第二次拨号有结论');
    assert.equal(c.tunnelSeen.handle.length, 0);
    await assert.rejects(cancelled, { code: 'aborted', effects: 'none' });
  } finally { hold.release(); cancel.abort(); }
  assert.deepEqual(tunnelsOf(net), [{ route: [net.tunnels[0].route[0], c.name], result: 'denied' }, { route: [net.tunnels[1].route[0], c.name], result: 'aborted' }]);
});

test('撤回 serveTunnel 登记：中继 B 撤回即强拆经它转运的隧道、之后不再放行；终点 C 撤回即强拆它在服务的端点交换', async t => {
  const { net, a, b, c, group } = await diamond(t);
  const bytes = randomBytes(1024 * 1024);
  const { sha256 } = await c.engine.registerGroupAttachment({ group, bytes });
  const cancel = new AbortController();
  let hold, fetching;
  const fetchHeld = async () => {
    hold = holdAt(net, 256 * 1024);
    fetching = a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256, signal: cancel.signal });
    await reach(hold, fetching);
    assert.equal(net.active.size, 1);
  };

  // 中继 B 撤回登记：经 B 的转运立即强拆，之后经 B 的拨号不放行。
  const relayHandlers = b.tunnel;
  let handled;
  try {
    await fetchHeld();
    await b.tunnelReg.dispose();
    assert.equal(net.active.size, 0);
    hold.release();
    await assert.rejects(fetching, { code: 'interrupted' });
    assert.equal(b.tunnel, null);
    net.wire = null;
    await assert.rejects(a.dial({ route: [pinned(b), pinned(c)], endpoint: ENDPOINT, policy: POLICY, context: group }), { code: 'denied', effects: 'none' });

    // B 重新登记；终点 C 撤回登记：它在服务的端点交换立即强拆，之后没有这个端点。
    await b.coda.serveTunnel(relayHandlers);
    await fetchHeld();
    handled = c.tunnelSeen.handle.length;
    await c.tunnelReg.dispose();
    assert.equal(net.active.size, 0);
    hold.release();
    await assert.rejects(fetching, { code: 'interrupted' });
  } finally { hold?.release(); cancel.abort(); net.wire = null; }
  await assert.rejects(a.engine.fetchGroupAttachment({ group, fromAuthor: c.root, sha256 }), { code: 'endpoint_unavailable', effects: 'none' });
  assert.equal(c.tunnelSeen.handle.length, handled);
});

test('开通回调出错：中继 relay 同步抛错、终点 authorize 返回 rejected Promise，拨号原样抛出该错误，在途隧道不残留、handle 零调用', async t => {
  const { net, a, b, c, group } = await diamond(t);
  const opening = { route: [pinned(b), pinned(c)], endpoint: ENDPOINT, policy: POLICY, context: group };
  const relayError = new Error('relay 坏了'), authorizeError = new Error('authorize 坏了');
  const { relay } = b.tunnel, { authorize } = c.tunnel.endpoints.attachment;
  b.tunnel.relay = () => { throw relayError; };
  await assert.rejects(a.dial(opening), thrown => thrown === relayError);
  assert.equal(net.active.size, 0);
  b.tunnel.relay = relay;
  c.tunnel.endpoints.attachment.authorize = () => Promise.reject(authorizeError);
  await assert.rejects(a.dial(opening), thrown => thrown === authorizeError);
  assert.equal(net.active.size, 0);
  c.tunnel.endpoints.attachment.authorize = authorize;
  assert.equal(c.tunnelSeen.handle.length, 0);
});

test('同机双身份：X 上先后绑定的个人身份 A、B 同在群 G，A 登记附件后切到 B 退群，切回 A 仍能把附件提供给群友', async t => {
  const net = groupNetwork(t);
  const [x, y] = await Promise.all(['X', 'Y'].map(name => net.node(name)));
  net.befriend(x, y);
  const { group } = await y.engine.createGroup({ title: '双身份' });
  await invite(y, x, group);
  const rootA = x.keys.root, a = x.root, bytes = randomBytes(64 * 1024);
  const { sha256 } = await x.engine.registerGroupAttachment({ group, bytes });
  const switchTo = async root => {
    x.rebind(root);
    net.touch(x);
    net.touch(y);
    // 等 X 的身份切换与对齐（装上新身份的隧道任期）和 Y 的对齐都做完，再有人拨号。
    await Promise.all([x.settled(), y.settled()]);
    assert.equal(x.engine.selfRoot(), x.root);
  };

  // 切到 B：Y 邀 B（同一台机器）入群，B 再退群。
  await switchTo();
  const b = x.root;
  await invite(y, x, group);
  await x.engine.leaveGroup(group);
  await until(async () => !(await y.engine.getGroup(group)).members.some(member => member.author === b), 'Y 看到 B 退群');

  // 切回 A：A 仍在群里，Y 经直连隧道照样取到 A 登记的附件。
  await switchTo(rootA);
  assert.equal(x.root, a);
  await until(async () => (await y.engine.listGroupRoutes(group, a)).routes[0]?.route, 'Y 重新有到 A 的路');
  assert.ok((await y.engine.fetchGroupAttachment({ group, fromAuthor: a, sha256 })).bytes.equals(bytes));
});

test('页面桥接：经强制 128 KiB 页面消息与 1 MiB self 返回上限的通道，C 分块登记 256 KiB 以上与恰好 16 MiB 的附件，A 多跳取回存进本机、分段读回逐字节一致', async t => {
  const { net, a, b, c, group } = await diamond(t);
  const callA = channel(a), callC = channel(c);
  async function upload(bytes, extra = {}) {
    const { uploadId, chunkBytes } = await callC('beginGroupAttachment', { group, size: bytes.length, sha256: sha(bytes), ...extra });
    assert.equal(chunkBytes, CHUNK);
    for (let offset = 0; offset < bytes.length; offset += chunkBytes) {
      const part = bytes.subarray(offset, offset + chunkBytes);
      assert.deepEqual(await callC('appendGroupAttachment', { uploadId, offset, bytesBase64: part.toString('base64') }), { received: offset + part.length });
    }
    return callC('commitGroupAttachment', { uploadId });
  }
  async function download(sha256, size) {
    const head = await callA('fetchGroupAttachment', { group, fromAuthor: c.root, sha256 });
    assert.deepEqual(head, { sha256, size, chunkBytes: CHUNK });
    const parts = [];
    for (let offset = 0, eof = false; !eof;) {
      const chunk = await callA('readGroupAttachmentChunk', { group, sha256, offset, length: head.chunkBytes });
      assert.deepEqual([chunk.offset, chunk.size], [offset, size]);
      const part = Buffer.from(chunk.bytesBase64, 'base64');
      parts.push(part);
      offset += part.length;
      ({ eof } = chunk);
    }
    return Buffer.concat(parts);
  }

  const bytes = randomBytes(256 * 1024 + 4099);
  assert.deepEqual(await upload(bytes, { name: 'blob.bin', mime: 'application/octet-stream' }), { sha256: sha(bytes), size: bytes.length, name: 'blob.bin', mime: 'application/octet-stream' });
  assert.ok((await download(sha(bytes), bytes.length)).equals(bytes));
  assert.deepEqual(tunnelsOf(net), [{ route: [b.name, c.name], result: 'ok' }]);

  // 边界：16 MiB（旧版的上限）照常分块登记、多跳取回、分段读回；超过 100 MiB 或为空的拒收；一步直传至多 48 KiB。
  const max = randomBytes(16 * 1024 * 1024);
  assert.equal((await upload(max)).size, max.length);
  assert.ok((await download(sha(max), max.length)).equals(max));
  for (const size of [100 * 1024 * 1024 + 1, 0]) await assert.rejects(callC('beginGroupAttachment', { group, size }), { code: 'invalid_input' });
  const small = randomBytes(CHUNK);
  assert.deepEqual(await callC('registerGroupAttachment', { group, bytesBase64: small.toString('base64') }), { sha256: sha(small), size: small.length });
  await assert.rejects(callC('registerGroupAttachment', { group, bytesBase64: randomBytes(CHUNK + 1).toString('base64') }), { code: 'invalid_input' });
  // 本机没为这个群取回过的读不到。
  await assert.rejects(callA('readGroupAttachmentChunk', { group, sha256: sha(small), offset: 0, length: 1 }), { code: 'not_found' });
});

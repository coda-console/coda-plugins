import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { groupNetwork, invite, until } from './group-network-host.mjs';

const ENDPOINT = { plugin: 'friend-chat', name: 'attachment' }, POLICY = 'friend-chat';

const pinned = node => ({ author: node.root, machine: node.machine });
const sorted = (...nodes) => nodes.map(node => node.root).sort();

/** 菱形群：A 建群邀 B、D，B 邀 C；等到 A 看到四人的邻居快照都齐、首选路是 A-B-C。`extra` 给另外几端的名字（不入群）。 */
async function diamond(t, { extra = [] } = {}) {
  const net = groupNetwork(t);
  const [a, c, p, q, ...others] = await Promise.all(['A', 'C', 'P', 'Q', ...extra].map(name => net.node(name)));
  const [b, d] = p.root < q.root ? [p, q] : [q, p];
  for (const [x, y] of [[a, b], [a, d], [b, c], [d, c]]) net.befriend(x, y);
  const { group } = await a.engine.membership.createGroup({ title: '菱形' });
  await invite(a, b, group);
  await invite(a, d, group);
  await invite(b, c, group);
  const expected = { [a.root]: sorted(b, d), [b.root]: sorted(a, c), [c.root]: sorted(b, d), [d.root]: sorted(a, c) };
  const settled = neighbors => Object.keys(expected).every(author => JSON.stringify(neighbors[author]) === JSON.stringify(expected[author]));
  await until(async () => settled((await a.engine.membership.getGroup(group)).neighbors), 'A 看到四人的双向邻居快照');
  return { net, a, b, c, d, others, group };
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

test('拉黑即断：中止已开的附件流并拒绝下一次请求', async t => {
  const { net, a, c, group } = await diamond(t);
  const bytes = randomBytes(1024 * 1024);
  const { sha256 } = await c.engine.attachments.registerGroupAttachment({ group, bytes });
  const hold = holdAt(net, 256 * 1024), cancel = new AbortController();
  const fetching = a.engine.attachments.fetchGroupAttachment({ group, fromAuthor: c.root, sha256, signal: cancel.signal });
  try {
    await reach(hold, fetching);

    await c.engine.membership.blockAuthor(a.root);
    assert.equal(net.active.size, 0);
    hold.release();
    await assert.rejects(fetching, { code: 'interrupted' });
  } finally { hold.release(); cancel.abort(); net.wire = null; }
  await assert.rejects(a.engine.attachments.fetchGroupAttachment({ group, fromAuthor: c.root, sha256 }), { code: 'denied', effects: 'none' });
});

test('中继和终点拒绝非成员，附件摘要不能跨群读取', async t => {
  const { net, a, b, c, group, others: [e] } = await diamond(t, { extra: ['E'] });
  net.befriend(b, e);
  net.befriend(a, e);
  net.befriend(e, c);
  const inG1 = await c.engine.attachments.registerGroupAttachment({ group, bytes: randomBytes(8192) });

  await assert.rejects(a.dial({ route: [pinned(e), pinned(c)], endpoint: ENDPOINT, policy: POLICY, context: group }), { code: 'denied', effects: 'none' });
  await assert.rejects(e.dial({ route: [pinned(b), pinned(c)], endpoint: ENDPOINT, policy: POLICY, context: group }), {
    code: 'denied', message: '中继不放行', effects: 'none',
  });
  // 仿真层绕过 B 的策略直通 C（context 仍是 G1）：C 只拿端到端的源身份认证，认到的是 E 而不是 B，拒绝。
  await assert.rejects(e.dial({ route: [pinned(b), pinned(c)], endpoint: ENDPOINT, policy: POLICY, context: group }, { skipRelays: true }), { code: 'denied', effects: 'none' });

  // 跨群摘要隔离：C 只把这份登记在自己的 G2，A 拿着摘要在 G1 取，C 认证 A 通过、但回 not_found。
  const { group: g2 } = await c.engine.membership.createGroup({ title: 'G2' });
  const onlyG2 = await c.engine.attachments.registerGroupAttachment({ group: g2, bytes: randomBytes(8192) });
  await assert.rejects(a.engine.attachments.fetchGroupAttachment({ group, fromAuthor: c.root, sha256: onlyG2.sha256 }), { code: 'not_found' });
  // 同一隧道路径上取登记在 G1 的照常成功。
  assert.equal((await a.engine.attachments.fetchGroupAttachment({ group, fromAuthor: c.root, sha256: inG1.sha256 })).size, 8192);
});

test('多跳取得附件，首选传输断边后经另一条在籍路径取得同一正文', async t => {
  const { net, a, b, c, group } = await diamond(t);
  const bytes = randomBytes(256 * 1024 + 4099);
  const { sha256 } = await c.engine.attachments.registerGroupAttachment({ group, bytes });
  const fetch = () => a.engine.attachments.fetchGroupAttachment({ group, fromAuthor: c.root, sha256 });
  assert.deepEqual((await fetch()).bytes, bytes);
  net.failEdge(b, c);
  assert.deepEqual((await fetch()).bytes, bytes);
});

test('供应端退群即中止正在传的附件，重入也不再供应旧任期的附件', async t => {
  const net = groupNetwork(t), a = await net.node('A'), b = await net.node('B');
  net.befriend(a, b);
  const { group } = await a.engine.membership.createGroup({ title: '附件' });
  await invite(a, b, group);
  const routeReady = async () => (await a.engine.attachments.listGroupRoutes(group, b.root)).routes.some(one => one.route);
  await until(routeReady, '双方在籍且能取附件');
  const bytes = randomBytes(512 * 1024);
  const { sha256 } = await b.engine.attachments.registerGroupAttachment({ group, bytes });
  const options = { group, fromAuthor: b.root, sha256 };
  const hold = holdAt(net, 128 * 1024);
  const fetching = a.engine.attachments.fetchGroupAttachment(options);
  try {
    await reach(hold, fetching);
    const interrupted = assert.rejects(fetching, { code: 'interrupted' });
    await b.engine.membership.leaveGroup(group);
    assert.equal(net.active.size, 0);
    hold.release();
    await interrupted;
  } finally {
    hold.release();
    net.wire = null;
  }
  await until(async () => !(await a.engine.membership.getGroup(group)).members.some(one => one.author === b.root), 'A 收到退群');
  await invite(a, b, group);
  await until(routeReady, '重入后路由已恢复');
  await assert.rejects(a.engine.attachments.fetchGroupAttachment(options), { code: 'not_found' });
  const replacement = await b.engine.attachments.registerGroupAttachment({ group, bytes });
  assert.deepEqual((await a.engine.attachments.fetchGroupAttachment({ ...options, sha256: replacement.sha256 })).bytes, bytes);
});

test('附件被改写或不完整时不交付，恢复后可重新下载', async t => {
  const { net, a, c, group } = await diamond(t);
  const bytes = randomBytes(300_000);
  const { sha256 } = await c.engine.attachments.registerGroupAttachment({ group, bytes });
  const fetch = () => a.engine.attachments.fetchGroupAttachment({ group, fromAuthor: c.root, sha256 });
  const at = 100_000;
  for (const [fault, code] of [['flip', 'integrity_error'], ['fin', 'integrity_error'], ['cut', 'interrupted']]) {
    net.wire = ({ from, offset, chunk }) => {
      if (from !== 'target' || offset > at || offset + chunk.length <= at) return chunk;
      if (fault !== 'flip') return fault;
      const copy = Buffer.from(chunk);
      copy[at - offset] ^= 1;
      return copy;
    };
    await assert.rejects(fetch(), { code }, fault);
  }
  net.wire = null;
  assert.ok((await fetch()).bytes.equals(bytes));
});

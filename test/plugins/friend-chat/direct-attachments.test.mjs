// 单聊附件取件：几台真实的 startGroupEngine 经 group-network-host.mjs 的隧道直连，验证放行的三个条件、续传、断开与旧版对端。
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { EVENT_KIND, buildMessageEvent, parseEventRecord } from '../../../plugins/friend-chat/lib/envelope.mjs';
import { dmConversationId } from '../../../plugins/friend-chat/lib/identity.mjs';
import { groupNetwork, invite, until } from './group-network-host.mjs';

const ENDPOINT = { plugin: 'friend-chat', name: 'attachment' };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const convOf = (a, b) => dmConversationId(a.root, b.root);

async function network(t, names) {
  const net = groupNetwork(t), nodes = await Promise.all(names.map(name => net.node(name)));
  for (const other of nodes.slice(1)) net.befriend(nodes[0], other);
  await Promise.all(nodes.map(node => node.settled()));
  return [net, ...nodes];
}
// `from` 把 `bytes` 接管成发给 `to`（好友或群）的附件。
async function takeIn(from, to, bytes) {
  const path = join(from.dir, `upload-${sha(bytes).slice(0, 8)}`);
  await writeFile(path, bytes);
  return from.engine.attachments.takeInAttachment({ ...(to.group ? to : { conv: dmConversationId(from.root, to.peer) }), path });
}
const fetchFrom = (by, from, sha256, options) => by.engine.attachments.cacheDirectAttachment({ peer: from.root, machine: from.machine, sha256, ...options });
const heldBy = async (node, sha256) => (await stat(join(node.dir, 'group-attachments', 'partial', sha256)).catch(() => null))?.size ?? 0;
// 正文给到约 40 万字节、`node` 把前面的都写进没取完的下载之后，断开隧道。
const cutHalfway = (node, sha256) => async ({ from, offset, chunk }) => {
  if (from !== 'target' || offset < 400_000) return chunk;
  await until(async () => await heldBy(node, sha256) > offset - 1024, '前面的都写下了');
  return 'cut';
};
const sentIn = tunnel => tunnel.trace.filter(([from, kind]) => from === 'target' && kind === 'data').reduce((sum, [, , n]) => sum + n, 0);
const local = async (node, context, sha256) => {
  const found = await node.engine.attachments.openAttachment({ context, sha256 });
  return found && Buffer.concat(await found.createReadStream().toArray());
};
/** 直接按 `peer` 问 `node` 的端点（宿主已认证过的对端），给响应头与正文。 */
async function ask(node, { from, context, ...request }) {
  const [mine, theirs] = duplexPair(), chunks = [], peer = { author: from.root, machine: from.machine, endpoint: 'attachment', context, tunnelId: 't' };
  const served = node.tunnel.endpoints.attachment.handle(peer, theirs, { signal: new AbortController().signal });
  mine.end(`${JSON.stringify({ v: 1, ...request })}\n`);
  try { for await (const chunk of mine) chunks.push(chunk); } catch {}
  await served;
  const got = Buffer.concat(chunks), at = got.indexOf('\n');
  return { head: JSON.parse(got.subarray(0, at).toString('utf8')), body: got.subarray(at + 1) };
}
const NOT_FOUND = { ok: false, code: 'not_found', message: '附件不存在' };

test('单聊取件：从消息里写的机器直连取到，摘要一致；一跳、不带中继策略，context 是单聊会话 ID', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), bytes = randomBytes(300_000), conv = convOf(a, b);
  const { sha256, size } = await takeIn(a, { peer: b.root }, bytes);
  const { recordId, body } = buildMessageEvent({ conv, id: 'm1', sentAt: 1, text: '[图片] a.jpg', attachments: [{ type: 'image', name: 'a.jpg', size, sha256 }], machine: a.machine });
  const { attachments: [one], machine, author } = parseEventRecord({ kind: EVENT_KIND, author: a.root, id: recordId, body }, { selfRoot: b.root, peerAuthor: a.root });
  assert.deepEqual(await b.engine.attachments.cacheDirectAttachment({ peer: author, machine, sha256: one.sha256 }), { sha256, size });
  assert.deepEqual(await local(b, conv, sha256), bytes);
  assert.deepEqual(net.tunnels.map(({ route, result }) => [route, result]), [[['A'], 'ok']]);
  const [peer] = a.tunnelSeen.handle;
  assert.deepEqual([peer.author, peer.machine, peer.context, 'policy' in peer], [b.root, b.machine, conv, false]);
});

test('放行缺一不可：别的好友、没发过的摘要、只收到的、只发在群里的、冒用别人的会话 ID、已解除的好友，一律 not_found', async t => {
  const [net, a, b, c] = await network(t, ['A', 'B', 'C']), bytes = randomBytes(1000), conv = convOf(a, b);
  const { sha256 } = await takeIn(a, { peer: b.root }, bytes);
  await assert.rejects(fetchFrom(c, a, sha256), { code: 'not_found' });
  await assert.rejects(fetchFrom(b, a, 'a'.repeat(64)), { code: 'not_found' });
  await fetchFrom(b, a, sha256);
  await assert.rejects(a.engine.attachments.cacheDirectAttachment({ peer: b.root, machine: b.machine, sha256: sha('B 没有的') }), { code: 'not_found' });
  assert.deepEqual((await ask(b, { from: a, context: conv, sha256 })).head, NOT_FOUND, 'B 只是收到的，不供应');

  const { group } = await a.engine.membership.createGroup({ title: '群' });
  await invite(a, b, group);
  const shared = await takeIn(a, { group }, randomBytes(500));
  await assert.rejects(fetchFrom(b, a, shared.sha256), { code: 'not_found' });
  assert.equal((await b.engine.attachments.fetchGroupAttachment({ group, fromAuthor: a.root, sha256: shared.sha256 })).size, 500);
  await assert.rejects(b.engine.attachments.fetchGroupAttachment({ group, fromAuthor: a.root, sha256 }), { code: 'not_found' });

  // C 拿着 A 与 B 的会话 ID 来问。
  assert.deepEqual((await ask(a, { from: c, context: conv, sha256 })).head, NOT_FOUND);
  assert.equal((await ask(a, { from: b, context: conv, sha256 })).head.ok, true);
  net.unfriend(a, b);
  await a.settled();
  assert.deepEqual((await ask(a, { from: b, context: conv, sha256 })).head, NOT_FOUND);
  // 本机自己照样能看。
  assert.deepEqual([await local(a, conv, sha256), await local(b, conv, sha256)], [bytes, bytes]);
});

test('只拨这位好友此刻绑定着的机器：别的机器、已解除的好友都不拨，算还没取到', async t => {
  const [net, a, b, c] = await network(t, ['A', 'B', 'C']), { sha256 } = await takeIn(a, { peer: b.root }, randomBytes(100));
  await assert.rejects(b.engine.attachments.cacheDirectAttachment({ peer: a.root, machine: c.machine, sha256 }), { code: 'invalid_state' });
  await assert.rejects(b.engine.attachments.cacheDirectAttachment({ peer: a.root, machine: undefined, sha256 }), { code: 'invalid_state' });
  net.unfriend(a, b);
  await b.settled();
  await assert.rejects(fetchFrom(b, a, sha256), { code: 'invalid_state' });
  assert.equal(net.tunnels.length, 0);
});

test('续传：断在半路留下已收的，下次从那里接着取；offset 不合法给 invalid_request，超过总长从 0 给', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), bytes = randomBytes(1_000_000), conv = convOf(a, b);
  const { sha256, size } = await takeIn(a, { peer: b.root }, bytes);
  net.wire = cutHalfway(b, sha256);
  await assert.rejects(fetchFrom(b, a, sha256), { code: 'interrupted' });
  net.wire = null;
  assert.equal(await local(b, conv, sha256), null);
  const held = await heldBy(b, sha256);
  await fetchFrom(b, a, sha256);
  assert.deepEqual(await local(b, conv, sha256), bytes);
  assert.ok(sentIn(net.tunnels.at(-1)) < size - held + 1024, '第二次只补了剩下的');

  const at = offset => ask(a, { from: b, context: conv, sha256, offset });
  assert.deepEqual(await at(999_990), { head: { ok: true, sha256, size, offset: 999_990 }, body: bytes.subarray(999_990) });
  assert.deepEqual(await at(size), { head: { ok: true, sha256, size, offset: size }, body: Buffer.alloc(0) });
  assert.deepEqual((await at(size + 1)).head, { ok: true, sha256, size });
  assert.deepEqual((await at(undefined)).head, { ok: true, sha256, size });
  for (const bad of [-1, 1.5, '3', null]) assert.equal((await at(bad)).head.code, 'invalid_request');
});

test('群附件同样续传：断在半路后接着取；退群后本机照样读回', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), bytes = randomBytes(1_000_000);
  const { group } = await a.engine.membership.createGroup({ title: '群' });
  await invite(a, b, group);
  const { sha256, size } = await takeIn(a, { group }, bytes);
  const get = () => b.engine.attachments.cacheGroupAttachment({ group, fromAuthor: a.root, sha256 });
  net.wire = cutHalfway(b, sha256);
  await assert.rejects(get(), { code: 'interrupted' });
  net.wire = null;
  assert.deepEqual(await get(), { sha256, size });
  assert.deepEqual(await local(b, group, sha256), bytes);
  assert.ok(sentIn(net.tunnels.at(-1)) < 650_000);
  await b.engine.membership.leaveGroup(group);
  assert.deepEqual((await b.engine.attachments.readGroupAttachmentChunk({ group, sha256, offset: 10, length: 20 })).bytes, bytes.subarray(10, 30));
});

test('不再可对话：正在供应的、正在取的单聊流都由本插件立即断开，别的好友不受影响', async t => {
  const [net, a, b, c] = await network(t, ['A', 'B', 'C']), bytes = randomBytes(2_000_000);
  const { sha256 } = await takeIn(a, { peer: b.root }, bytes);
  await takeIn(a, { peer: c.root }, bytes);
  // 供应一侧：B、C 各开着一条没读完的流（不经模拟宿主，只看本插件断不断）。
  const serve = from => {
    const [mine, theirs] = duplexPair();
    mine.on('error', () => {});
    a.tunnel.endpoints.attachment.handle({ author: from.root, machine: from.machine, endpoint: 'attachment', context: convOf(a, from), tunnelId: 't' }, theirs, { signal: new AbortController().signal });
    mine.end(`${JSON.stringify({ v: 1, sha256 })}\n`);
    return [mine, theirs];
  };
  const [[toB, servedB], [toC, servedC]] = [serve(b), serve(c)];
  await until(() => toB.readableLength > 0 && toC.readableLength > 0, '两条流都开始给正文');
  // 取的一侧：B 拨出去的流挂着不动。
  let hanging;
  b.coda.openTunnel = async () => { [hanging] = duplexPair(); return hanging; };
  const pulling = assert.rejects(fetchFrom(b, a, sha256), { code: 'interrupted' });
  await until(() => hanging, 'B 拨出去了');
  net.unfriend(a, b);
  const cut = [servedB, hanging, servedC].map(stream => stream.destroyed);
  for (const stream of [hanging, toC, servedC]) stream.destroy();
  assert.deepEqual(cut, [true, true, false]);
  await pulling;
});

test('旧版对端：不认单聊回 denied，算还没取到；群里不认 offset 从 0 给，照样从头收全', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), bytes = randomBytes(600_000), { sha256, size } = await takeIn(a, { peer: b.root }, bytes);
  const { group } = await a.engine.membership.createGroup({ title: '群' });
  await invite(a, b, group);
  await takeIn(a, { group }, bytes);
  const { authorize, handle } = a.tunnel.endpoints.attachment;
  a.tunnel.endpoints.attachment = {
    authorize: async (peer, options) => peer.context.startsWith('grp:') && authorize(peer, options),
    // 旧版只看 v 与 sha256：把请求里的 offset 去掉再交给端点。
    async handle(peer, stream, options) {
      const [mine, theirs] = duplexPair(), chunks = [];
      for await (const chunk of stream.iterator({ destroyOnReturn: false })) chunks.push(chunk);
      const { v, sha256 } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const served = handle(peer, theirs, options);
      mine.end(`${JSON.stringify({ v, sha256 })}\n`);
      await pipeline(mine, stream).catch(() => {});
      await served;
    },
  };
  await assert.rejects(fetchFrom(b, a, sha256), { code: 'denied' });
  net.wire = cutHalfway(b, sha256);
  const get = () => b.engine.attachments.cacheGroupAttachment({ group, fromAuthor: a.root, sha256 });
  await assert.rejects(get(), { code: 'interrupted' });
  net.wire = null;
  assert.ok(await heldBy(b, sha256) > 0);
  assert.deepEqual(await get(), { sha256, size });
  assert.deepEqual(await readFile(join(b.dir, 'group-attachments', 'blobs', sha256)), bytes);
});

test('群里发带附件的消息：正文带代写文字、附言与描述，群友照样读到文字', async t => {
  const [, a, b] = await network(t, ['A', 'B']);
  const { group } = await a.engine.membership.createGroup({ title: '群' });
  await invite(a, b, group);
  const { sha256, size } = await takeIn(a, { group }, randomBytes(100));
  await a.engine.messages.sendText(group, '[图片] a.jpg\n看这个', undefined, { attachments: [{ type: 'image', name: 'a.jpg', size, sha256 }], caption: '看这个' });
  await until(async () => (await b.texts(group)).includes('[图片] a.jpg\n看这个'), 'B 读到');
  await assert.rejects(a.engine.messages.sendText(group, 'x', [{ type: 'text', text: 'x' }], { attachments: [{ type: 'image', name: 'a.jpg', size, sha256 }] }), { code: 'invalid_input' });
});

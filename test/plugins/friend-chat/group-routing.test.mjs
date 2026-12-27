// 群内多跳隧道的纯路由（group-routing.mjs）、本机附件存储（attachments.mjs，另见 attachments.test.mjs），以及 group-tunnel.mjs 在假宿主上的选路换路与附件收发。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, duplexPair } from 'node:stream';
import { after, before, test } from 'node:test';
import { CHUNK_BYTES, createAttachments } from '../../../plugins/friend-chat/lib/attachments.mjs';
import { MAX_ATTACHMENT_BYTES } from '../../../plugins/friend-chat/lib/envelope.mjs';
import { startGroupEngine } from '../../../plugins/friend-chat/lib/group-engine.mjs';
import { GROUP_NEIGHBORS_KIND, deriveGroupId, nodeKey } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { buildGroupGraph, edgeKey, findShortestGroupRoute, isReroutableTunnelError, routeKey } from '../../../plugins/friend-chat/lib/group-routing.mjs';
import { createGroupTunnels } from '../../../plugins/friend-chat/lib/group-tunnel.mjs';
import { createGroupViewBridge } from '../../../plugins/friend-chat/lib/group-view-bridge.mjs';
import { GROUP, NONCE, key } from './group-fixtures.mjs';
import { groupNetwork, invite, until } from './group-network-host.mjs';

const GROUP2 = deriveGroupId(key(0x0b), key(0xb1), NONCE);
const TERM = '1'.repeat(64), OLD_TERM = '2'.repeat(64), NEW_TERM = '3'.repeat(64);
// 名字 → 节点 { author, machine }；作者的字典序就是名字表里的顺序。
const NAMES = ['S', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'T'];
const N = Object.fromEntries(NAMES.map((name, i) => [name, { author: key(0x10 + i), machine: key(0x90 + i) }]));
const names = route => route?.map(node => NAMES.find(name => N[name].author === node.author)), keyOf = name => nodeKey(N[name]);

/** 群状态：`peers` 是 名字 → 它当前快照里列出的邻居名；`left` 是已不在籍的，`records` 覆写快照字段。 */
function groupState(peers, { left = [], records = {} } = {}) {
  const all = [...new Set([...Object.keys(peers), ...Object.values(peers).flat()])];
  return {
    members: all.filter(name => !left.includes(name)).map(name => ({ author: N[name].author })),
    neighbors: Object.entries(peers).map(([name, list]) => ({
      author: N[name].author, kind: GROUP_NEIGHBORS_KIND, id: `${GROUP}/neighbors/${N[name].machine}`, cert: { key: N[name].machine },
      body: { v: 2, group: GROUP, type: 'neighbors', termHash: TERM, peers: list.map(one => N[one]) }, ...records[name] })),
  };
}
const friend = (name, extra) => ({ node: `link:${name}`, author: N[name].author, machine: N[name].machine, bound: true, certified: true, ...extra });
const graphOf = (peers, { friends = ['A', 'B', 'C', 'T'].map(name => friend(name)), blocked = new Set(), ...options } = {}) =>
  buildGroupGraph({ groupState: groupState(peers, options), selfAuthor: N.S.author, selfMachine: N.S.machine, friends, blocked });
const edgesOf = graph => [...graph.adjacency].flatMap(([u, list]) => list.filter(v => u < v).map(v => names([graph.nodes.get(u), graph.nodes.get(v)]).join('-'))).sort();
const routeOf = (graph, target, options) => names(findShortestGroupRoute({ graph, targetAuthor: N[target].author, ...options })?.fullRoute);

test('建图：只认双向邻居；单边公布不建边；拉黑、不在籍、机器公钥不合法的不进图；一人多台就是多个节点', () => {
  const graph = graphOf({ S: ['A', 'B'], A: ['S', 'B', 'C'], B: ['S'], C: ['A', 'D'], D: ['C', 'E'], E: ['D'] });
  // A 列了 B、B 没列 A：不建边。
  assert.deepEqual(edgesOf(graph), ['A-C', 'C-D', 'D-E', 'S-A', 'S-B']);
  assert.deepEqual(graph.self, N.S);
  // C 被拉黑个人公钥、D 被拉黑机器钥匙、E 不在籍、F 的机器公钥不合法：都不进图，连带的边也没有。
  const peers = { S: ['A'], A: ['S', 'C', 'D', 'E', 'F'], C: ['A'], D: ['A'], E: ['A'], F: ['A'] };
  const pruned = graphOf(peers, { blocked: new Set([N.C.author, N.D.machine]), left: ['E'], records: { F: { cert: { key: 'nope' } } } });
  assert.deepEqual(names([...pruned.nodes.values()]).sort(), ['A', 'S']);
  assert.deepEqual(edgesOf(pruned), ['S-A']);
  // 本人不在籍：没有 self，到不了任何人。本机还没签出快照时只有自己这个节点。
  assert.equal(graphOf({ S: ['A'], A: ['S'] }, { left: ['S'] }).self, null);
  const bare = buildGroupGraph({ groupState: groupState({ S: ['A'], A: ['S'] }), selfAuthor: N.S.author, selfMachine: key(0xfe), friends: [friend('A')] });
  assert.deepEqual([bare.self.machine, bare.adjacency.get(nodeKey(bare.self))], [key(0xfe), []]);

  // T 另有一台 T2 只和 B 相连：到 T 取最近的一台，指明机器就只到那台。
  const T2 = { author: N.T.author, machine: key(0xee) }, state = groupState({ S: ['A', 'B'], A: ['S', 'C'], B: ['S'], C: ['A', 'T'], T: ['C'] });
  state.neighbors.find(one => one.author === N.B.author).body.peers.push(T2);
  state.neighbors.push({ ...state.neighbors.at(-1), author: T2.author, cert: { key: T2.machine }, body: { peers: [N.B] } });
  const two = buildGroupGraph({ groupState: state, selfAuthor: N.S.author, selfMachine: N.S.machine, friends: [friend('A'), friend('B')] });
  assert.deepEqual(findShortestGroupRoute({ graph: two, targetAuthor: N.T.author }).route, [N.B, T2]);
  assert.deepEqual(findShortestGroupRoute({ graph: two, targetAuthor: N.T.author, targetMachine: N.T.machine }).route, [N.A, N.C, N.T]);
  assert.equal(findShortestGroupRoute({ graph: two, targetAuthor: N.T.author, targetMachine: key(0xef) }), null);
});

test('第一跳：须是实际绑定的直连好友；对方 24h 证书过期照样能当中继，冲突、换了机器、拉黑或不是好友的不行', () => {
  const peers = { S: ['A', 'B', 'C', 'D'], A: ['S'], B: ['S'], C: ['S'], D: ['S'] };
  const friends = [
    // A：证书过期（bound: false），绑定作者照给。
    friend('A', { bound: false }),
    // B：绑定冲突。
    friend('B', { conflict: true }),
    // C：好友表里是另一台机器。
    friend('C', { machine: key(0xfd) }),
    // D：只给 bindingAuthor。
    { node: 'link:D', bindingAuthor: N.D.author, author: null, machine: N.D.machine, bound: false },
  ];
  assert.deepEqual(edgesOf(graphOf(peers, { friends })), ['S-A', 'S-D']);
  // 好友条目的机器钥匙被拉黑：不当第一跳。
  assert.deepEqual(edgesOf(graphOf(peers, { friends, blocked: new Set([key(0xfd), N.D.machine]) })), ['S-A']);
  // 不是好友：互为邻居也不连。
  assert.deepEqual(edgesOf(graphOf(peers, { friends: [] })), []);
  // 非本机的边不看本机好友表。
  assert.deepEqual(edgesOf(graphOf({ S: ['A'], A: ['S', 'E'], E: ['A'] }, { friends: [friend('A')] })), ['A-E', 'S-A']);
});

test('确定性 BFS：最短路优先、直连优先、同长按作者字典序；至多 6 条边，7 条边不可达', () => {
  const diamond = graphOf({ S: ['B', 'A'], A: ['S', 'T'], B: ['S', 'T'], T: ['A', 'B'] });
  assert.deepEqual(routeOf(diamond, 'T'), ['S', 'A', 'T']);
  const found = findShortestGroupRoute({ graph: diamond, targetAuthor: N.T.author });
  assert.deepEqual(found.route, [N.A, N.T]);
  assert.deepEqual(found.fullRoute, [N.S, N.A, N.T]);
  // 直连 1 跳优先于经 A。
  assert.deepEqual(routeOf(graphOf({ S: ['A', 'T'], A: ['S', 'T'], T: ['A', 'S'] }), 'T'), ['S', 'T']);
  // 短路优先于字典序小的长路：S-A-C-T 与 S-B-T。
  assert.deepEqual(routeOf(graphOf({ S: ['A', 'B'], A: ['S', 'C'], C: ['A', 'T'], B: ['S', 'T'], T: ['B', 'C'] }), 'T'), ['S', 'B', 'T']);

  // 一条链 S-A-B-C-D-E-F-G：到 F 是 6 条边，到 G 是 7 条边。
  const line = ['S', 'A', 'B', 'C', 'D', 'E', 'F', 'G'];
  const chain = graphOf(Object.fromEntries(line.map((name, i) => [name, [line[i - 1], line[i + 1]].filter(Boolean)])));
  assert.deepEqual(routeOf(chain, 'F'), ['S', 'A', 'B', 'C', 'D', 'E', 'F']);
  assert.equal(routeOf(chain, 'G'), undefined);
  assert.equal(routeOf(chain, 'C', { maxEdges: 2 }), undefined);
  // 到自己、到不在图里的：null。
  assert.equal(findShortestGroupRoute({ graph: chain, targetAuthor: N.S.author }), null);
  assert.equal(findShortestGroupRoute({ graph: chain, targetAuthor: N.H.author }), null);
});

test('排除断边后重选下一条路；可换路与不可换路的错误', () => {
  const graph = graphOf({ S: ['A', 'B'], A: ['S', 'T'], B: ['S', 'T'], T: ['A', 'B'] });
  assert.deepEqual(routeOf(graph, 'T', { excludedEdges: new Set([edgeKey(keyOf('T'), keyOf('A'))]) }), ['S', 'B', 'T']);
  assert.equal(routeOf(graph, 'T', { excludedEdges: new Set([edgeKey(keyOf('A'), keyOf('T')), edgeKey(keyOf('S'), keyOf('B'))]) }), undefined);
  // 排除整条已试过的路径：S-A-B-T 与 S-C-B-T 共用健康边 B-T，跳过前者就选后者；两条都跳过且没有更长的路就不可达。
  const shared = graphOf({ S: ['A', 'C'], A: ['S', 'B'], C: ['S', 'B'], B: ['A', 'C', 'T'], T: ['B'] }, { friends: ['A', 'C'].map(name => friend(name)) });
  const first = findShortestGroupRoute({ graph: shared, targetAuthor: N.T.author });
  assert.deepEqual(names(first.fullRoute), ['S', 'A', 'B', 'T']);
  assert.deepEqual(routeOf(shared, 'T', { excludedRoutes: new Set([routeKey(first.fullRoute)]) }), ['S', 'C', 'B', 'T']);
  const both = new Set([routeKey(first.fullRoute), routeKey([N.S, N.C, N.B, N.T])]);
  assert.equal(routeOf(shared, 'T', { excludedRoutes: both }), undefined);
  // 跳过最短的那条后，更长的简单路径也照样按长度、字典序选出（至多 6 条边）。
  const longer = graphOf({ S: ['A', 'C'], A: ['S', 'T', 'D'], D: ['A', 'C'], C: ['S', 'D'], T: ['A'] }, { friends: ['A', 'C'].map(name => friend(name)) });
  assert.deepEqual(routeOf(longer, 'T', { excludedRoutes: new Set([routeKey([N.S, N.A, N.T])]) }), ['S', 'C', 'D', 'A', 'T']);
  for (const code of ['next_unavailable', 'opening_timeout', 'hop_error', 'busy']) {
    assert.equal(isReroutableTunnelError({ code, effects: 'none' }), true, code);
    // 没明确 effects: 'none'（目标可能已被触发）的一律不换路。
    for (const effects of ['unknown', 'some', undefined]) assert.equal(isReroutableTunnelError({ code, effects }), false, `${code} ${effects}`);
  }
  for (const code of ['denied', 'blocked', 'endpoint_unavailable', 'invalid_opening', 'no_cert', 'aborted', 'forbidden', undefined]) assert.equal(isReroutableTunnelError({ code, effects: 'none' }), false, code);
  assert.equal(isReroutableTunnelError(null), false);
});

let dir;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'friend-chat-routing-')); });
after(() => rm(dir, { recursive: true, force: true }));

test('附件存储：只授权给登记的群与任期，跨群、别的任期不可读；退群撤销后不再供应、正文留着；空的、超过 100 MiB 的、非二进制的拒收', async () => {
  const base = join(dir, 'store'), store = createAttachments(base), bytes = Buffer.from('hello group');
  const saved = await store.register({ group: GROUP, termHash: TERM, bytes, name: 'a.txt', mime: 'text/plain' });
  assert.deepEqual(saved, { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, name: 'a.txt', mime: 'text/plain' });
  assert.equal((await stat(base)).mode & 0o777, 0o700);
  assert.equal((await stat(join(base, 'blobs'))).mode & 0o777, 0o700);
  assert.equal((await stat(join(base, 'blobs', saved.sha256))).mode & 0o777, 0o600);
  assert.equal((await stat(join(base, 'index.json'))).mode & 0o777, 0o600);

  const opened = await store.openShared({ group: GROUP, termHash: TERM, sha256: saved.sha256 });
  assert.deepEqual([opened.size, opened.sha256], [bytes.length, saved.sha256]);
  const chunks = [];
  for await (const chunk of opened.createReadStream()) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), bytes);
  // 持有摘要不授予别的群下载权，也不授予同群别的任期（退群再重入）；摘要不合法也是 null。
  assert.equal(await store.openShared({ group: GROUP2, termHash: TERM, sha256: saved.sha256 }), null);
  assert.equal(await store.openShared({ group: GROUP, termHash: NEW_TERM, sha256: saved.sha256 }), null);
  assert.equal(await store.openShared({ group: GROUP, termHash: TERM, sha256: saved.sha256.toUpperCase() }), null);
  assert.equal(await store.openShared({ group: GROUP, termHash: TERM, sha256: 'f'.repeat(64) }), null);

  // 同机另一个人身份（同群另一任期）也登记了：它的任期结束只撤它那份，本任期照样能读。
  await store.register({ group: GROUP, termHash: OLD_TERM, bytes });
  await store.revokeGroup(GROUP, OLD_TERM);
  assert.ok(await store.openShared({ group: GROUP, termHash: TERM, sha256: saved.sha256 }));
  assert.equal(await store.openShared({ group: GROUP, termHash: OLD_TERM, sha256: saved.sha256 }), null);
  // 同一附件也分享给 G2：G1 退群后 G2 照样能取；G2 也退群就谁都取不到，正文留在本机、历史照样能看。
  await store.register({ group: GROUP2, termHash: TERM, bytes });
  await store.revokeGroup(GROUP, TERM);
  assert.equal(await store.openShared({ group: GROUP, termHash: TERM, sha256: saved.sha256 }), null);
  assert.ok(await store.openShared({ group: GROUP2, termHash: TERM, sha256: saved.sha256 }));
  await store.revokeGroup(GROUP2, TERM);
  assert.equal(await store.openShared({ group: GROUP2, termHash: TERM, sha256: saved.sha256 }), null);
  assert.deepEqual(await readdir(join(base, 'blobs')), [saved.sha256]);
  assert.equal((await store.openLocal({ context: GROUP, sha256: saved.sha256 })).size, bytes.length);

  const refuse = input => assert.rejects(store.register(input), { code: 'invalid_input' });
  await refuse({ group: GROUP, termHash: TERM, bytes: Buffer.alloc(0) });
  await refuse({ group: GROUP, termHash: TERM, bytes: Buffer.alloc(MAX_ATTACHMENT_BYTES + 1) });
  await refuse({ group: GROUP, termHash: TERM, bytes: 'text' });
  await refuse({ group: 'nope', termHash: TERM, bytes });
  await refuse({ group: GROUP, bytes });
  assert.equal((await store.register({ group: GROUP, termHash: TERM, bytes: Buffer.alloc(MAX_ATTACHMENT_BYTES, 1) })).size, MAX_ATTACHMENT_BYTES);
});

test('附件存储：分块上传校验总大小、连续偏移、块大小与摘要，限并发、任期变了作废；取回的按群分段读回，退群后照样能读；关闭清空临时文件', async () => {
  let clock = 0;
  const base = join(dir, 'chunks'), store = createAttachments(base, { now: () => clock }), bytes = Buffer.alloc(CHUNK_BYTES * 2 + 5, 9);
  const sha256 = createHash('sha256').update(bytes).digest('hex'), current = async () => TERM;
  for (const size of [0, MAX_ATTACHMENT_BYTES + 1, 1.5, '10']) await assert.rejects(store.beginUpload({ group: GROUP, termHash: TERM, size }), { code: 'invalid_input' });
  await assert.rejects(store.beginUpload({ group: GROUP, termHash: TERM, size: 1, sha256: 'nope' }), { code: 'invalid_input' });
  const { uploadId, chunkBytes } = await store.beginUpload({ group: GROUP, termHash: TERM, size: bytes.length, sha256, name: 'big.bin' });
  assert.equal(chunkBytes, CHUNK_BYTES);
  const append = (offset, part) => store.appendUpload({ uploadId, offset, bytes: part });
  await assert.rejects(append(0, Buffer.alloc(CHUNK_BYTES + 1)), { code: 'invalid_input' });
  await assert.rejects(append(1, bytes.subarray(0, 10)), { code: 'invalid_input' });
  assert.deepEqual(await append(0, bytes.subarray(0, CHUNK_BYTES)), { received: CHUNK_BYTES });
  // 没收满不能提交，上传还在。
  await assert.rejects(store.commitUpload({ uploadId, termOf: current }), { code: 'invalid_input' });
  await append(CHUNK_BYTES, bytes.subarray(CHUNK_BYTES, CHUNK_BYTES * 2));
  await assert.rejects(append(CHUNK_BYTES * 2, Buffer.alloc(6)), { code: 'invalid_input' });
  await append(CHUNK_BYTES * 2, bytes.subarray(CHUNK_BYTES * 2));
  assert.deepEqual(await store.commitUpload({ uploadId, termOf: current }), { sha256, size: bytes.length, name: 'big.bin' });
  await assert.rejects(store.commitUpload({ uploadId, termOf: current }), { code: 'not_found' });
  assert.equal((await store.openShared({ group: GROUP, termHash: TERM, sha256 })).size, bytes.length);

  // 声明的摘要不符、任期变了：提交失败、上传作废。
  const wrong = await store.beginUpload({ group: GROUP, termHash: TERM, size: 3, sha256: 'f'.repeat(64) });
  await store.appendUpload({ uploadId: wrong.uploadId, offset: 0, bytes: Buffer.from('abc') });
  await assert.rejects(store.commitUpload({ uploadId: wrong.uploadId, termOf: current }), { code: 'integrity_error' });
  const moved = await store.beginUpload({ group: GROUP, termHash: TERM, size: 3 });
  await store.appendUpload({ uploadId: moved.uploadId, offset: 0, bytes: Buffer.from('abc') });
  await assert.rejects(store.commitUpload({ uploadId: moved.uploadId, termOf: async () => NEW_TERM }), { code: 'invalid_state' });
  await assert.rejects(store.appendUpload({ uploadId: moved.uploadId, offset: 3, bytes: Buffer.from('d') }), { code: 'not_found' });

  // 至多 4 个同时在传；闲置超过 10 分钟的给新的让位。
  const held = [];
  for (let i = 0; i < 4; i++) held.push(await store.beginUpload({ group: GROUP, termHash: TERM, size: MAX_ATTACHMENT_BYTES }));
  await assert.rejects(store.beginUpload({ group: GROUP, termHash: TERM, size: 1 }), { code: 'busy' });
  clock += 11 * 60 * 1000;
  await store.beginUpload({ group: GROUP, termHash: TERM, size: 1 });
  await assert.rejects(store.appendUpload({ uploadId: held[0].uploadId, offset: 0, bytes: Buffer.from('x') }), { code: 'not_found' });

  // 取回：校验过的正文收下，只给取过它的群分段读回；中途失败的读不到。
  const got = Buffer.alloc(CHUNK_BYTES * 2 + 5, 8), gotSha = createHash('sha256').update(got).digest('hex');
  const pull = (...parts) => async (offset, { start, write }) => { await start(0); for (const part of parts) await write(part); };
  assert.deepEqual(await store.receive({ group: GROUP, termHash: TERM, sha256: gotSha }, pull(got.subarray(0, 100), got.subarray(100))), { sha256: gotSha, size: got.length });
  const read = (offset, length, group = GROUP, of = gotSha) => store.readChunk({ context: group, sha256: of, offset, length });
  const head = await read(0, CHUNK_BYTES);
  assert.deepEqual([head.offset, head.size, head.eof, head.bytes.equals(got.subarray(0, CHUNK_BYTES))], [0, bytes.length, false, true]);
  const tail = await read(CHUNK_BYTES * 2, CHUNK_BYTES);
  assert.deepEqual([tail.eof, tail.bytes.equals(got.subarray(CHUNK_BYTES * 2))], [true, true]);
  for (const [offset, length] of [[0, 0], [0, CHUNK_BYTES + 1], [-1, 1], [bytes.length, 1]]) await assert.rejects(read(offset, length), { code: 'invalid_input' });
  await assert.rejects(read(0, 1, GROUP2), { code: 'not_found' });
  const half = createHash('sha256').update('half and more').digest('hex');
  await assert.rejects(store.receive({ group: GROUP, termHash: TERM, sha256: half }, async (offset, sink) => {
    await pull(Buffer.from('half'))(offset, sink);
    throw codaError('interrupted', '断了');
  }), { code: 'interrupted' });
  await assert.rejects(read(0, 1, GROUP, half), { code: 'not_found' });
  // 取回的不对外供应；任期结束（退群）后本机照样读回。
  assert.equal(await store.openShared({ group: GROUP, termHash: TERM, sha256: gotSha }), null);
  await store.revokeGroup(GROUP, OLD_TERM);
  await store.revokeGroup(GROUP, TERM);
  assert.equal((await read(0, 1)).size, got.length);

  // 关闭：在传的上传作废、临时文件清空，之后不再接受。
  assert.ok((await readdir(join(base, 'incoming'))).length > 0);
  await store.close();
  await assert.rejects(stat(join(base, 'incoming')), { code: 'ENOENT' });
  await assert.rejects(store.beginUpload({ group: GROUP, termHash: TERM, size: 1 }), { code: 'invalid_state' });
  await assert.rejects(store.receive({ group: GROUP, termHash: TERM, sha256: 'e'.repeat(64) }, pull(bytes)), { code: 'invalid_state' });
});

// ---- group-tunnel.mjs 在假宿主上：S 拨 T，图同上面的菱形 ----
const codaError = (code, message, effects = 'none') => Object.assign(new Error(message), { code, effects });
function tunnelSide(group, peers, { attachments, openTunnel, term = TERM } = {}) {
  const side = { opened: [] };
  side.coda = {
    error: codaError,
    async openTunnel(options) { side.opened.push(options); return openTunnel(options); },
    async serveTunnel(handlers) { side.handlers = handlers; return { dispose: async () => {} }; },
  };
  side.tunnels = createGroupTunnels(side.coda, {
    snapshot: async () => ({ selfAuthor: N.S.author, selfMachine: N.S.machine, friends: ['A', 'B', 'C', 'T'].map(name => friend(name)), blocked: new Set(), groupState: groupState(peers) }),
    attachments, reclaim: async () => {},
  });
  // 本机在这个群的任期（拨号要它）；给 null 就先不设。
  if (term) side.tunnels.setTerms(new Map([[group, term]]));
  return side;
}

test('群内拨号：可换路的失败按 err.edge 排除断边重选，不可换路的立即抛出；无路可达给 no_route', async () => {
  const peers = { S: ['A', 'B'], A: ['S', 'T'], B: ['S', 'T'], T: ['A', 'B'] }, endpoint = { plugin: 'friend-chat', name: 'attachment' };
  const fails = [Object.assign(codaError('next_unavailable', 'A 到 T 断了'), { edge: 1 })], stream = new PassThrough();
  const one = tunnelSide(GROUP, peers, { openTunnel: async () => { if (fails.length) throw fails.shift(); return stream; } });
  assert.equal(await one.tunnels.openGroupTunnel({ group: GROUP, targetAuthor: N.T.author, endpoint }), stream);
  assert.deepEqual(one.opened.map(options => [names(options.route), options.policy, options.context]), [[['A', 'T'], 'friend-chat', GROUP], [['B', 'T'], 'friend-chat', GROUP]]);

  const denied = tunnelSide(GROUP, peers, { openTunnel: async () => { throw codaError('denied', '不放行'); } });
  await assert.rejects(denied.tunnels.openGroupTunnel({ group: GROUP, targetAuthor: N.T.author, endpoint }), { code: 'denied' });
  assert.equal(denied.opened.length, 1);

  // 每次都断在 edge 0：两条路的第一跳都排除后无路可走。
  const down = tunnelSide(GROUP, peers, { openTunnel: async () => { throw Object.assign(codaError('hop_error', '断了'), { edge: 0 }); } });
  await assert.rejects(down.tunnels.openGroupTunnel({ group: GROUP, targetAuthor: N.T.author, endpoint }), { code: 'no_route' });
  assert.equal(down.opened.length, 2);

  // 直连不带 policy；对方不是群成员：invalid_state，不拨。
  const direct = tunnelSide(GROUP, { S: ['T'], T: ['S'] }, { openTunnel: async () => new PassThrough() });
  await direct.tunnels.openGroupTunnel({ group: GROUP, targetAuthor: N.T.author, endpoint });
  assert.equal(Object.hasOwn(direct.opened[0], 'policy'), false);
  await assert.rejects(direct.tunnels.openGroupTunnel({ group: GROUP, targetAuthor: N.H.author, endpoint }), { code: 'invalid_state' });
  // 本机在这个群没有任期（不在籍）：invalid_state，不拨。
  const outside = tunnelSide(GROUP, { S: ['T'], T: ['S'] }, { openTunnel: async () => new PassThrough(), term: null });
  await assert.rejects(outside.tunnels.openGroupTunnel({ group: GROUP, targetAuthor: N.T.author, endpoint }), { code: 'invalid_state' });
  assert.equal(outside.opened.length, 0);
});

test('群内拨号：没带 edge 的可换路失败只排除试过的整条路，不误伤共享的健康边：S-A-B-T 回 busy 后改走 S-C-B-T；maxAttempts 须为 1 到 3', async () => {
  const peers = { S: ['A', 'C'], A: ['S', 'B'], C: ['S', 'B'], B: ['A', 'C', 'T'], T: ['B'] }, endpoint = { plugin: 'friend-chat', name: 'attachment' };
  const stream = new PassThrough(), fails = [codaError('busy', 'A 忙')];
  const side = tunnelSide(GROUP, peers, { openTunnel: async () => { if (fails.length) throw fails.shift(); return stream; } });
  assert.equal(await side.tunnels.openGroupTunnel({ group: GROUP, targetAuthor: N.T.author, endpoint }), stream);
  assert.deepEqual(side.opened.map(options => names(options.route)), [['A', 'B', 'T'], ['C', 'B', 'T']]);

  // 两条都忙、第三次已无别的路：抛 busy，不说没有路。
  const busy = tunnelSide(GROUP, peers, { openTunnel: async () => { throw codaError('busy', '忙'); } });
  await assert.rejects(busy.tunnels.openGroupTunnel({ group: GROUP, targetAuthor: N.T.author, endpoint }), { code: 'busy' });
  assert.equal(busy.opened.length, 2);
  // 一条忙、另一条断了，也是 busy；拨满次数时同样。
  for (const maxAttempts of [2, 3]) {
    const errors = [codaError('busy', '忙'), codaError('hop_error', '断了')];
    const mixed = tunnelSide(GROUP, peers, { openTunnel: async () => { throw errors.shift(); } });
    await assert.rejects(mixed.tunnels.openGroupTunnel({ group: GROUP, targetAuthor: N.T.author, endpoint, maxAttempts }), { code: 'busy' });
  }
  // maxAttempts 1 只拨一次，原样抛出最后的失败。
  const once = tunnelSide(GROUP, peers, { openTunnel: async () => { throw codaError('busy', '忙'); } });
  await assert.rejects(once.tunnels.openGroupTunnel({ group: GROUP, targetAuthor: N.T.author, endpoint, maxAttempts: 1 }), { code: 'busy' });
  assert.equal(once.opened.length, 1);
  for (const maxAttempts of [4, 0, -1, 2.5, '3', null]) {
    await assert.rejects(side.tunnels.openGroupTunnel({ group: GROUP, targetAuthor: N.T.author, endpoint, maxAttempts }), { code: 'invalid_input' }, String(maxAttempts));
  }
  assert.equal(side.opened.length, 2);
});

test('群内拨号：可换路的 hop_error 但 effects 不是 none（目标可能已被触发）：只拨 1 次，原样抛出，不换路', async () => {
  const peers = { S: ['A', 'B'], A: ['S', 'T'], B: ['S', 'T'], T: ['A', 'B'] }, endpoint = { plugin: 'friend-chat', name: 'attachment' };
  const error = Object.assign(codaError('hop_error', 'A 到 T 断了', 'unknown'), { edge: 1 });
  const side = tunnelSide(GROUP, peers, { openTunnel: async () => { throw error; } });
  await assert.rejects(side.tunnels.openGroupTunnel({ group: GROUP, targetAuthor: N.T.author, endpoint }), thrown => thrown === error);
  assert.deepEqual(side.opened.map(options => names(options.route)), [['A', 'T']]);
});

test('中继放行与附件端点：在籍且前后跳是双向邻接的好友才放行并交出任期信号；附件按群授权、完整收下，退群（任期结束）即不放行', async () => {
  const peers = { S: ['A', 'T'], A: ['S', 'T'], T: ['A', 'S'] };
  const attachments = createAttachments(join(dir, 'tunnel')), bytes = Buffer.alloc(200_000, 7);
  const { sha256 } = await attachments.register({ group: GROUP, termHash: TERM, bytes });
  // S 是服务端（附件在 S），也被问是否中继 A→S→T。
  const server = tunnelSide(GROUP, peers, { attachments, term: null });
  await server.tunnels.serve();
  const opening = { tunnelId: 't1', policy: 'friend-chat', context: GROUP, source: N.A, target: N.T, prevHop: N.A, nextHop: N.T, route: [N.A, N.S, N.T], hopIndex: 1,
    endpoint: { plugin: 'friend-chat', name: 'attachment' } };
  const signal = new AbortController().signal;
  // 还没有任期控制器：不放行。
  assert.equal(await server.handlers.relay(opening, { signal }), false);
  server.tunnels.setTerms(new Map([[GROUP, TERM]]));
  const decision = await server.handlers.relay(opening, { signal });
  assert.equal(decision.allow, true);
  for (const bad of [{ policy: 'other' }, { context: GROUP2 }, { hopIndex: 0 }, { target: { ...N.T, machine: key(0xfe) } }, { nextHop: N.H }]) {
    assert.equal(await server.handlers.relay({ ...opening, ...bad }, { signal }), false, JSON.stringify(Object.keys(bad)));
  }
  const peer = { author: N.T.author, machine: N.T.machine, endpoint: 'attachment', context: GROUP, tunnelId: 't2' };
  const { authorize, handle } = server.handlers.endpoints.attachment;
  assert.equal(await authorize(peer, { signal }), true);
  assert.equal(await authorize({ ...peer, context: GROUP2 }, { signal }), false);
  assert.equal(await authorize({ ...peer, machine: key(0xfe) }, { signal }), false);

  // T 经直连隧道向 S 取附件：端点那头接 handle。
  const client = tunnelSide(GROUP, { S: ['T'], T: ['S'] }, {
    openTunnel: async () => {
      const [mine, theirs] = duplexPair();
      handle(peer, theirs, { signal });
      return mine;
    },
  });
  // 客户端的图以 S 为本机：这里只借它的拨号，目标随便指一个群友（T）。
  const fetched = await client.tunnels.fetchGroupAttachment({ group: GROUP, fromAuthor: N.T.author, sha256 });
  assert.deepEqual([fetched.size, fetched.sha256, fetched.bytes.equals(bytes)], [bytes.length, sha256, true]);
  await assert.rejects(client.tunnels.fetchGroupAttachment({ group: GROUP, fromAuthor: N.T.author, sha256: 'a'.repeat(64) }), { code: 'not_found' });

  // 请求超过 1 KiB（正常结束写半边）：读完回 invalid_request 并结束；超过 8 KiB 直接强拆、不回。
  async function raw(body) {
    const [mine, theirs] = duplexPair(), served = handle(peer, theirs, { signal }), chunks = [];
    mine.end(body);
    try { for await (const chunk of mine) chunks.push(chunk); } catch {}
    await served;
    return Buffer.concat(chunks).toString('utf8');
  }
  assert.deepEqual(JSON.parse(await raw(Buffer.alloc(1025, 0x61))), { ok: false, code: 'invalid_request', message: '请求不合法' });
  assert.deepEqual(JSON.parse(await raw(`${JSON.stringify({ v: 1, sha256 })}\n{}`)), { ok: false, code: 'invalid_request', message: '请求不合法' });
  assert.equal(await raw(Buffer.alloc(8 * 1024 + 1, 0x61)), '');

  // 退群：任期信号 abort，中继不再放行，端点不再授权。
  server.tunnels.endGroup(GROUP);
  assert.equal(decision.signal.aborted, true);
  assert.equal(await server.handlers.relay(opening, { signal }), false);
  assert.equal(await authorize(peer, { signal }), false);
  // 重新入群（新任期）：旧任期登记的附件即使授权没撤掉也不可再读。
  server.tunnels.setTerms(new Map([[GROUP, NEW_TERM]]));
  assert.equal(await authorize(peer, { signal }), true);
  await assert.rejects(client.tunnels.fetchGroupAttachment({ group: GROUP, fromAuthor: N.T.author, sha256 }), { code: 'not_found' });
});

test('引擎：退群立即断掉旧任期在服务的端点流；退群并重新入群后旧任期的附件不可再读（撤销授权落盘失败也一样）', async t => {
  const net = groupNetwork(t);
  const [a, b] = await Promise.all(['A', 'B'].map(name => net.node(name)));
  net.befriend(a, b);
  const { group } = await a.engine.createGroup({ title: '附件' });
  await invite(a, b, group);
  const { sha256 } = await b.engine.registerGroupAttachment({ group, bytes: Buffer.from('旧任期的附件') });
  const peer = { author: a.root, machine: a.machine, endpoint: 'attachment', context: group, tunnelId: 't' }, signal = new AbortController().signal;
  const { authorize, handle } = b.tunnel.endpoints.attachment;
  // A 向 B 要附件，给响应头。
  async function ask() {
    const [mine, theirs] = duplexPair(), served = handle(peer, theirs, { signal }), chunks = [];
    mine.end(`${JSON.stringify({ v: 1, sha256 })}\n`);
    for await (const chunk of mine) chunks.push(chunk);
    await served;
    const text = Buffer.concat(chunks).toString('utf8');
    return JSON.parse(text.slice(0, text.indexOf('\n')));
  }
  await until(() => authorize(peer, { signal }), 'B 的任期控制器就绪');
  assert.equal((await ask()).ok, true);

  // 一条还在读请求的端点流：B 一退群就被销毁。附件目录只读，让撤销授权写不进去。
  const [, open] = duplexPair(), serving = handle(peer, open, { signal }), attachmentsDir = join(b.dir, 'group-attachments');
  await chmod(attachmentsDir, 0o500);
  try {
    await b.engine.leaveGroup(group);
    assert.equal(open.destroyed, true);
    await serving;
    await until(async () => !(await a.engine.getGroup(group)).members.some(member => member.author === b.root), 'A 看到 B 退群');
  } finally { await chmod(attachmentsDir, 0o700); }

  await invite(a, b, group);
  await until(() => authorize(peer, { signal }), 'B 重入后的任期控制器就绪');
  assert.deepEqual(await ask(), { ok: false, code: 'not_found', message: '附件不存在或未授权给本群' });
});

test('页面桥接：一步直传至多 48 KiB（base64 至多 64 KiB），更大的、长度不是 4 的倍数的、空的拒收；不收磁盘路径', async () => {
  const received = [];
  const bridge = createGroupViewBridge({ error: codaError }, { registerGroupAttachment: async ({ bytes, ...rest }) => { received.push([bytes.length, Object.keys(rest).sort()]); return { size: bytes.length }; } });
  const bytesBase64 = Buffer.alloc(CHUNK_BYTES, 0xab).toString('base64');
  assert.equal(bytesBase64.length, 64 * 1024);
  assert.deepEqual(await bridge.registerGroupAttachment({ group: GROUP, bytesBase64, path: '/etc/passwd' }), { size: CHUNK_BYTES });
  assert.deepEqual(received, [[CHUNK_BYTES, ['group', 'mime', 'name']]]);
  for (const bad of [bytesBase64.slice(1), Buffer.alloc(CHUNK_BYTES + 1).toString('base64'), 'ab=c', '', undefined]) {
    await assert.rejects(bridge.registerGroupAttachment({ group: GROUP, bytesBase64: bad }), { code: 'invalid_input' });
  }
  await assert.rejects(bridge.registerGroupAttachment({ group: GROUP, path: '/etc/passwd' }), { code: 'invalid_input' });
  assert.equal(received.length, 1);
});

test('引擎启动：登记隧道失败回滚时，之前已登记的三条群同步流都撤回', async t => {
  const net = groupNetwork(t);
  const node = await net.node('A');
  await node.stop();
  const disposed = [];
  const coda = {
    ...node.coda,
    async stream(kind, name, fn) {
      const handle = await node.coda.stream(kind, name, fn);
      return { dispose: async () => { disposed.push(name); await handle.dispose(); } };
    },
    serveTunnel: async () => { throw codaError('unavailable', '隧道登记失败'); },
  };
  await assert.rejects(startGroupEngine(coda), { code: 'unavailable' });
  assert.deepEqual(disposed, ['invite', 'sync', 'events']);
});

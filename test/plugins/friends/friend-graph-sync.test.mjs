// 好友事实同步 friends/graph-sync@1（lib/graph-sync.mjs）：原生客户端的具名服务 graph-sync、存量 joinLink 好友的待补签候选、
// 同空间多台之间的协议对齐，以及跨空间直连好友的单跳隧道对齐与范围隔离。宿主是内存里的假宿主：同空间的记录与协议调用按空间分隔，
// 隧道是两对 node:stream duplexPair 之间的中继（服务端须用 iterator({ destroyOnReturn: false }) 读完再写回），中继记下每条隧道上的请求，
// 也能按测试的需要扣住应答（gate）。
import assert from 'node:assert/strict';
import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, duplexPair } from 'node:stream';
import { test } from 'node:test';
import { foldFriendPair, signingBytes } from '../../../plugins/friends/lib/friend-graph.mjs';
import { GRAPH_SYNC, MAX_FRAME, TUNNEL_CONTEXT, createGraphSync } from '../../../plugins/friends/lib/graph-sync.mjs';
import { gatewayCandidate } from '../../../plugins/friends/lib/packaged-address.mjs';
import locations from '@coda-console/protocol/vectors/friend-packaged-location-v1.json' with { type: 'json' };
import access from '@coda-console/protocol/vectors/friend-packaged-access-v1.json' with { type: 'json' };
import { pointProblem } from '@coda-console/protocol/validate';

const error = (code, message, options) => Object.assign(new Error(message), { code, ...options });

const v = JSON.parse(readFileSync(new URL('./fixtures/friend-graph-v1.json', import.meta.url), 'utf8'));
const { A, B, C } = v.authors;
const privateKeys = new Map(Object.entries(v.seeds).map(([name, seed]) => [v.authors[name], createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'hex')]), format: 'der', type: 'pkcs8' })]));
const signed = record => ({ ...record, sig: sign(null, signingBytes(record), privateKeys.get(record.author)).toString('hex') });
const claim = (author, peer, version, roundId = null, role = 'init') =>
  signed({ author, kind: 'coda/friend-claim', id: peer, version, body: roundId === null ? { roundId: null } : { roundId, role } });
const closeOf = (author, peer, roundId, version = 1) => signed({ author, kind: 'coda/friend-close', id: `${peer}/${roundId}`, version, body: { roundId } });
const item = record => ({ lane: record.kind === 'coda/friend-close' ? 'close' : 'claim', record });
const key = n => `ed25519:${n.toString(16).padStart(64, '0')}`;
const machineKey = tag => `ed25519:${tag.repeat(64 / tag.length)}`;
const D = key(0xd);
const [X, Y, Z] = [v.rounds.x, v.rounds.y, v.rounds.z];
const manifest = JSON.parse(readFileSync(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
const candidatesSchema = manifest.contributes.protocols.find(one => one.name === GRAPH_SYNC).operations['legacy-candidates'].result;
// 加入方一侧的好友行（mode: link，带 linkId）；邀请方一侧是 mode: node、没有 linkId（见 inviter）。
const link = (author, machine, more = {}) => ({ mode: 'link', bound: true, certified: true, author, machine, node: `node-${machine.slice(8, 12)}`, linkId: `link-${machine.slice(8, 12)}`, ...more });
const inviter = (author, machine, more = {}) => ({ mode: 'node', bound: true, certified: true, author, machine, node: `node-${machine.slice(8, 12)}`, ...more });
const headText = head => `${head.lane}|${head.author}|${head.id}|${head.version}|${head.sig}`;
const owner = node => ({ machine: node.machine, principal: { owner: true, subject: node.root } });
const unsignedEnvelope = (op, input, id = `req-${op}`) => ({ v: 1, id, op, input });

async function eventually(check, what) {
  for (const end = performance.now() + 8000; ;) {
    if (await check()) return;
    if (performance.now() > end) assert.fail(`等不到：${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

async function readAll(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

// 假宿主：每个节点一台机器；graph-sync 记录与协议调用只在同一空间里通，隧道按路由上的机器找节点。
function world(t) {
  const records = new Map(), watchers = new Set(), nodes = new Map(), tunnels = [];
  // 外拨隧道计数：每台机器此刻开着的、历史峰值；tunnelLimit 模拟宿主的单作者外拨上限，超了就拒绝拨号。
  const dialing = new Map(), peaks = new Map();
  let tunnelLimit = Infinity, remoteGate = null, replyGate = null;
  // 隧道中继上扣住应答：gate(text) 返回 Promise 时等它再转给拨号方。honorSignal 为 false 时宿主不理拨号方的 signal
  // （模拟应答与中止赛跑、应答先到），只剩插件自己在 await 之后的核验挡着。
  let gate = null, honorSignal = true;
  const viewOf = (record, machine) => ({ ...structuredClone(record), local: record.owner === machine });
  const reachable = (watcher, record) => watcher.node.space === record.space && watcher.node.online && nodes.get(record.owner).online;
  const notify = (record, type) => { for (const w of watchers) if (reachable(w, record)) w.cb({ type, id: record.id, entry: viewOf(record, w.node.machine) }); };

  async function remote(from, target, op, input, options) {
    from.calls.push([target.kind, op]);
    from.remotes.push({ op, target: target.id, input: structuredClone(input), options });
    await remoteGate?.(from, op);
    const record = records.get(target.id), holder = nodes.get(record?.owner);
    if (!record) throw error('not_found', '没有这条记录');
    if (record.space !== from.space || !from.online || !holder.online) throw error('service_unavailable', '连不上', { effects: 'none' });
    const result = structuredClone(await holder.handlers.get(op)(structuredClone(input), { caller: { plugin: 'friends', machine: from.machine } }));
    await replyGate?.(from, op);
    return result;
  }
  // 同真实宿主：authorize 与交付给的是同一份带 tunnelId 的来访信息。
  async function open(target, visitor, signal) {
    const peer = { ...visitor, tunnelId: randomUUID() };
    if (!(await target.endpoint.authorize(peer))) throw error('forbidden', '终点不放行', { effects: 'none' });
    const [client, clientEnd] = duplexPair(), [serverEnd, server] = duplexPair(), ops = [];
    tunnels.push({ from: peer.machine, to: target.machine, ops });
    let toClient = Promise.resolve();
    clientEnd.on('data', chunk => {
      for (const line of chunk.toString('utf8').split('\n').filter(Boolean)) { try { ops.push(JSON.parse(line).op); } catch { ops.push(null); } }
      serverEnd.write(chunk);
    });
    clientEnd.on('end', () => serverEnd.end());
    serverEnd.on('data', chunk => { toClient = toClient.then(async () => { await gate?.(chunk.toString('utf8')); if (!clientEnd.destroyed) clientEnd.write(chunk); }); });
    serverEnd.on('end', () => { toClient = toClient.then(() => { if (!clientEnd.destroyed) clientEnd.end(); }); });
    const teardown = () => { for (const one of [client, clientEnd, serverEnd, server]) one.destroy(); };
    client.on('close', teardown);
    // 服务端正常写完（end）时让中继把应答转完；被销毁才拆掉整条隧道。
    server.on('close', () => { if (!server.writableFinished) teardown(); });
    if (signal && honorSignal) signal.addEventListener('abort', () => client.destroy(), { once: true });
    target.endpoint.handle(peer, server, { signal: new AbortController().signal });
    return client;
  }
  async function dial(from, { route, endpoint, context, signal }) {
    assert.ok(signal instanceof AbortSignal);
    assert.equal(route.length, 1);
    from.calls.push(['tunnel', route[0].author]);
    const target = nodes.get(route[0].machine);
    if (!from.online || !target?.online || target.root !== route[0].author) throw error('next_unavailable', '对方不在线', { effects: 'none' });
    if (endpoint.plugin !== 'friends' || endpoint.name !== 'graph-sync' || !target.endpoint) throw error('endpoint_unavailable', '对方没有这个端点', { effects: 'none' });
    const busy = dialing.get(from.machine) ?? 0;
    if (busy >= tunnelLimit) throw error('rate_limited', '外拨隧道太多', { effects: 'none' });
    dialing.set(from.machine, busy + 1);
    peaks.set(from.machine, Math.max(peaks.get(from.machine) ?? 0, busy + 1));
    const release = () => dialing.set(from.machine, dialing.get(from.machine) - 1);
    let client;
    try { client = await open(target, { author: from.root, machine: from.machine, context }, signal); } catch (e) { release(); throw e; }
    client.once('close', release);
    return client;
  }

  async function node({ space, machine, root = null, friends = [], active = true, dir = true, online = true, debounceMs = 5, replicaTimeoutMs, maxPositionPages, maxResumePeers }) {
    const self = { space, machine, root, friends, active, online, handlers: new Map(), service: null, endpoint: null, calls: [], remotes: [] };
    const coda = {
      plugin: { id: 'friends' },
      error,
      handle(kind, op, fn) { assert.equal(kind, GRAPH_SYNC); self.handlers.set(op, fn); return { dispose: () => self.handlers.delete(op) }; },
      async serve(name, fn) { assert.equal(name, 'graph-sync'); self.service = fn; return { dispose: () => { self.service = null; } }; },
      async serveTunnel({ endpoints, relay }) {
        assert.equal(relay, undefined, '只做直连单跳，不登记中继');
        assert.deepEqual(Object.keys(endpoints), ['graph-sync']);
        self.endpoint = endpoints['graph-sync'];
        return { dispose: () => { self.endpoint = null; } };
      },
      async put({ kind, key: recordKey }, { spec }) {
        assert.equal(kind, GRAPH_SYNC);
        assert.equal(recordKey, 'local');
        const id = `gs-${machine}`, type = records.has(id) ? 'MODIFIED' : 'ADDED';
        const record = { id, owner: machine, space, plugin: 'friends', spec: structuredClone(spec) };
        records.set(id, record);
        notify(record, type);
        return record;
      },
      async delete() { records.delete(`gs-${machine}`); },
      async watch(kind, cb) {
        assert.equal(kind, GRAPH_SYNC);
        const w = { node: self, cb };
        watchers.add(w);
        for (const record of records.values()) if (reachable(w, record)) cb({ type: 'ADDED', id: record.id, entry: viewOf(record, machine) });
        return { dispose: () => watchers.delete(w) };
      },
      query: (target, op, input, options) => remote(self, target, op, input, options),
      call: (target, op, input, options) => remote(self, target, op, input, options),
      openTunnel: options => dial(self, options),
    };
    const path = dir ? mkdtempSync(join(tmpdir(), 'graph-sync-')) : undefined;
    const sync = createGraphSync(coda, { dir: path, debounceMs, intervalMs: 3_600_000, ...(replicaTimeoutMs === undefined ? {} : { replicaTimeoutMs }),
      ...(maxPositionPages === undefined ? {} : { maxPositionPages }), ...(maxResumePeers === undefined ? {} : { maxResumePeers }) });
    t.after(() => { sync.stop(); if (path) rmSync(path, { recursive: true, force: true }); });
    nodes.set(machine, self);
    Object.assign(self, { coda, sync });
    // 本机 Accord 记录变了（网关转来的事件）：patch 改 root、friends、active。同宿主：绑了个人根时证书的 key 是本机机器钥匙，
    // 没绑时 spec.author 就是机器钥匙、certificate 为 null。
    self.setAccord = (patch = {}) => {
      Object.assign(self, patch);
      sync.onAccord({ type: 'MODIFIED', entry: { spec: { author: self.root ?? machine },
        status: { certificate: self.root ? { key: machine, root: self.root, active: self.active, from: 0, until: 1 } : null, friends: self.friends } } });
    };
    await sync.start();
    self.setAccord();
    // 具名服务：原生客户端的一次 POST /v1。
    self.request = async (envelope, { caller = owner(self), method = 'POST', path: at = '/v1', raw } = {}) =>
      self.service(new Request(`http://graph-sync.invalid${at}`, method === 'GET' ? { method } : { method, body: raw ?? JSON.stringify(envelope) }), { caller });
    self.native = async (op, input, options) => (await self.request(unsignedEnvelope(op, input), options)).json();
    self.push = async records => {
      const results = [];
      for (let at = 0; at < records.length; at += 32) {
        const reply = await self.native('push', { peer: null, items: records.slice(at, at + 32).map(item) });
        assert.equal(reply.ok, true, JSON.stringify(reply));
        results.push(...reply.result.results);
      }
      return results;
    };
    // 全部 Head：翻页途中库变了（reset）就从头再扫，同客户端的做法。
    self.heads = async () => {
      for (;;) {
        const heads = [];
        let cursor = null, reply;
        do {
          reply = await self.native('scan', { peer: null, cursor, limit: 32 });
          assert.equal(reply.ok, true, JSON.stringify(reply));
          if (reply.result.reset) break;
          heads.push(...reply.result.heads);
          cursor = reply.result.nextCursor;
        } while (cursor);
        if (!reply.result.reset) return heads;
      }
    };
    // 全部记录：取的时候 Head 已被更新的（给 null）就整份重取。
    self.facts = async () => {
      for (;;) {
        const heads = await self.heads(), out = [];
        const { result: { epoch } } = await self.native('scan', { peer: null, cursor: null, limit: 1 });
        for (let at = 0; at < heads.length; at += 32) {
          const reply = await self.native('fetch', { peer: null, epoch, heads: heads.slice(at, at + 32) });
          out.push(...reply.result.items);
        }
        if (out.every(Boolean)) return out.map(one => one.record);
      }
    };
    return self;
  }

  return {
    node,
    tunnels,
    setGate(fn) { gate = fn; },
    setHonorSignal(on) { honorSignal = on; },
    setTunnelLimit(n) { tunnelLimit = n; },
    peakTunnels: machine => peaks.get(machine) ?? 0,
    resetPeaks() { peaks.clear(); },
    // 同空间的 query / call 先过这一关（返回 Promise 时等它）。
    setRemoteGate(fn) { remoteGate = fn; },
    // 对方已经处理完、应答还在路上：返回 Promise 时等它再交回调用方。
    setReplyGate(fn) { replyGate = fn; },
    // 某台的 graph-sync 记录被删：同空间各个 watch 收到 DELETED。
    remove(target) {
      const id = `gs-${target.machine}`, record = records.get(id);
      for (const w of watchers) if (reachable(w, record)) w.cb({ type: 'DELETED', id });
      records.delete(id);
    },
    // 节点上下线：上线时同空间的记录重新推给各个 watch（宿主看到可用性变化）。
    setOnline(target, on) {
      target.online = on;
      if (!on) return;
      for (const w of watchers) for (const record of records.values()) if (reachable(w, record)) w.cb({ type: 'MODIFIED', id: record.id, entry: viewOf(record, w.node.machine) });
    },
    // 以任意来访身份直接问某台的隧道端点（写完即结束写半边）；终点不放行给 'refused'，一行应答给它本身，多行给数组。
    async ask(target, peer, text) {
      let stream;
      try { stream = await open(target, peer); } catch (e) { if (e.code === 'forbidden') return 'refused'; throw e; }
      stream.end(text);
      const replies = (await readAll(stream)).split('\n').filter(Boolean).map(line => JSON.parse(line));
      return replies.length === 1 ? replies[0] : replies;
    },
  };
}

const sameHeads = async (a, b) => {
  const [x, y] = await Promise.all([a.heads(), b.heads()]);
  return JSON.stringify(x.map(headText).sort()) === JSON.stringify(y.map(headText).sort());
};

for (const supported of [true, false]) test('direct write with graph-intake ' + (supported ? 'present' : 'absent'), async t => {
  const node = await world(t).node({ space: 'S', machine: machineKey('a1') });
  const call = t.mock.method(node.coda, 'call', async (_, op, input) => {
    assert.equal(op, 'commit-friend-facts');
    if (!supported) throw error('unsupported', '没有这项操作', { effects: 'none' });
    return { tx: input.tx, seq: input.seq, state: input.phase === 'begin' ? 'blocked' : 'ready' };
  });
  node.setAccord({ root: A });
  const record = claim(A, B, 1, X);
  assert.deepEqual(await node.push([record, record]), ['stored', 'known']);
  assert.deepEqual(await node.facts(), [record, record]);
  assert.equal(call.mock.callCount(), 0);
});

// The holder's read of a pair: no machine, the current round as the rounds feed gives it, both claims with it.
function heldPair(sync, root, peer) {
  const plain = sync.rounds.current(root, peer), pair = sync.rounds.pairs().pairs.find(one => one.claims[1].author === peer);
  return plain && pair ? { ...plain, closed: false, provider: pair.claims[0], receiver: pair.claims[1] } : null;
}

test('graph-sync returns 404 for /pair', async t => {
  const node = await world(t).node({ space: 'S', machine: machineKey('a1'), root: A });
  const response = await node.request(unsignedEnvelope('scan', { expectedRoot: A, peer: B, cursor: null, limit: 32 }), { path: '/pair' });
  assert.equal(response.status, 404);
});

test('native graph-sync: the owner pushes as author (quota and own records only), scans, fetches; responses carry the wire envelope and headers', async t => {
  const w = world(t);
  const a1 = await w.node({ space: 'S', machine: machineKey('a1'), root: A });
  const recordAB = claim(A, B, 1, X), recordAC = claim(A, C, 1, Y);
  const response = await a1.request(unsignedEnvelope('push', { peer: null, items: [item(recordAB), item(recordAC), item(claim(B, A, 1, X, 'accept')),
    { lane: 'reserve', record: recordAB }, item({ ...recordAB, version: 5 }), item({ ...recordAB, cert: null })] }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  // 原生客户端按本人提交：B 的记录越界、reserve 层不收、改过的验不过、带 cert 的拒收。
  assert.deepEqual(await response.json(), { v: 1, id: 'req-push', ok: true, result: { results: ['stored', 'stored', 'out_of_scope', 'bad_record', 'bad_signature', 'cert_forbidden'] } });

  const heads = await a1.heads();
  assert.deepEqual(heads.map(head => `${head.lane}:${head.id === B || head.id.startsWith(B) ? 'B' : 'C'}`).sort(), ['claim:B', 'claim:C', 'reserve:B', 'reserve:C']);
  const scan = await a1.native('scan', { peer: null, cursor: null, limit: 32 });
  const fetched = await a1.native('fetch', { peer: null, epoch: scan.result.epoch, heads: scan.result.heads });
  assert.equal(fetched.ok, true);
  assert.equal(fetched.result.reset, false);
  assert.deepEqual(fetched.result.items.filter(one => one.lane === 'claim').map(one => one.record).sort((p, q) => (p.id < q.id ? -1 : 1)),
    [recordAB, recordAC].sort((p, q) => (p.id < q.id ? -1 : 1)));
  assert.deepEqual(await a1.native('fetch', { peer: null, epoch: '0'.repeat(32), heads: scan.result.heads }), { v: 1, id: 'req-fetch', ok: true, result: { reset: true } });

  // 配额：本人提交的新键到 1024 为止（已用 4），再多一个就是 quota；同一条重推是 known。
  const fill = Array.from({ length: 1020 }, (_, i) => claim(A, key(0x1000 + i), 1));
  assert.ok((await a1.push(fill)).every(outcome => outcome === 'stored'));
  assert.deepEqual(await a1.push([claim(A, key(0x9999), 1), fill[0]]), ['quota', 'known']);
  // 关轮的墓碑不受配额限制，并消去本人那一轮的 reserve。
  assert.deepEqual(await a1.push([closeOf(A, B, X)]), ['stored']);
  assert.ok(!(await a1.heads()).some(head => head.lane === 'reserve' && head.id === `${B}/${X}`));
});

test('native graph-sync refuses everyone but this machine\'s owner, wrong paths and methods, oversize and malformed requests', async t => {
  const w = world(t);
  const a1 = await w.node({ space: 'S', machine: machineKey('a1'), root: A });
  const scan = unsignedEnvelope('scan', { peer: null, cursor: null, limit: 32 });
  const refusal = code => ({ v: 1, id: 'req-scan', ok: false, error: { code, effects: 'none' } });
  for (const caller of [null, {}, { principal: { owner: false, subject: A } }, { principal: { owner: true, subject: C } }, { principal: { owner: true } },
    { plugin: 'friends', principal: { owner: true, subject: A } }, { plugin: 'other', principal: { owner: true, subject: A } },
    { friend: { author: B }, principal: { owner: true, subject: A } }]) {
    assert.deepEqual(await (await a1.request(scan, { caller })).json(), refusal('forbidden'), JSON.stringify(caller));
  }
  assert.equal((await a1.request(scan, { path: '/v2' })).status, 404);
  assert.equal((await a1.request(scan, { path: '/' })).status, 404);
  assert.equal((await a1.request(scan, { method: 'GET' })).status, 405);
  assert.equal((await a1.request(scan, { method: 'PUT' })).status, 405);
  assert.equal((await a1.request(null, { raw: `{"v":1,"id":"x","op":"scan","input":{},"pad":"${'x'.repeat(MAX_FRAME)}"}` })).status, 413);
  assert.equal((await a1.request(null, { raw: 'not json' })).status, 400);
  assert.equal((await a1.request({ v: 1, op: 'scan', input: {} })).status, 400);
  assert.equal((await a1.request({ v: 1, id: '', op: 'scan', input: {} })).status, 400);
  const invalid = { v: 1, id: 'req-scan', ok: false, error: { code: 'invalid_input', effects: 'none' } };
  for (const envelope of [{ ...scan, v: 2 }, { ...scan, extra: 1 }, { ...scan, op: 'drop' }, { ...scan, input: [] }, { v: 1, id: 'req-scan', op: 'scan' },
    { ...scan, input: { peer: B, cursor: null, limit: 32 } }, { ...scan, input: { peer: null, cursor: null, limit: 33 } }, { ...scan, input: { peer: null, cursor: null, limit: 1, more: 1 } },
    { ...scan, input: { peer: null, items: [] } }, { ...scan, op: 'push', input: { peer: null, items: [] } }, { ...scan, op: 'fetch', input: { peer: null, epoch: 'x', heads: [] } },
    { ...scan, op: 'legacy-candidates', input: { peer: null, after: 'nope', limit: 1 } }]) {
    assert.deepEqual(await (await a1.request(envelope)).json(), invalid, JSON.stringify(envelope));
  }

  // 没绑个人身份、或没有状态目录：一律 unavailable。
  const bare = await w.node({ space: 'S', machine: machineKey('a2') });
  assert.deepEqual(await (await bare.request(scan, { caller: { principal: { owner: true, subject: A } } })).json(), refusal('unavailable'));
  const stateless = await w.node({ space: 'S', machine: machineKey('a3'), root: A, dir: false });
  assert.deepEqual(await (await stateless.request(scan)).json(), refusal('unavailable'));
  // 证书换成别的根身份：本机不再锚定 A。
  assert.equal((await a1.native('scan', scan.input)).ok, true);
  a1.sync.onAccord({ type: 'MODIFIED', entry: { spec: { author: A }, status: { certificate: { root: B, active: true }, friends: [] } } });
  assert.deepEqual(await (await a1.request(scan)).json(), refusal('unavailable'));
});

test('legacy-candidates projects certified friend channels of both joinLink sides per root, pages by peerRoot, and never writes or signs', async t => {
  const w = world(t);
  const [MB1, MB2, MC1, MD1, MF1] = ['b1', 'b2', 'c1', 'd1', 'f1'].map(machineKey);
  const F = key(0xf);
  const friends = [
    link(B, MB1, { node: 'n1', linkId: 'l1' }),
    link(B, MB2, { node: 'n0', linkId: 'l2' }),
    link(B, MB1, { node: 'n1', linkId: 'l1' }),
    link(machineKey('cc'), MC1, { bindingAuthor: C, node: 'n3', linkId: 'l3' }),
    // 邀请方一侧：mode 为 node，没有 linkId 字段。
    inviter(F, MF1, { node: 'nf' }),
    link(D, MD1, { bound: false }),
    link(D, MD1, { conflict: true }),
    link(A, machineKey('a9')),
    link(key(0xe), machineKey('e1'), { node: '' }),
    link(key(0x10), 'not-a-key'),
    // 裸机器绑定：对方没用个人根认证（certified 不是 true），或作者就是对方机器本身。
    link(key(0x12), machineKey('12'), { certified: false }),
    link(key(0x13), machineKey('13'), { certified: undefined }),
    link(machineKey('14'), machineKey('14'), { certified: false }),
    inviter(machineKey('15'), machineKey('15')),
  ];
  const a1 = await w.node({ space: 'S', machine: machineKey('a1'), root: A, friends });
  const expected = {
    [B]: { selfRoot: A, peerRoot: B, links: [{ node: 'n0', linkId: 'l2', machine: MB2 }, { node: 'n1', linkId: 'l1', machine: MB1 }] },
    [C]: { selfRoot: A, peerRoot: C, links: [{ node: 'n3', linkId: 'l3', machine: MC1 }] },
    [F]: { selfRoot: A, peerRoot: F, links: [{ node: 'nf', linkId: '', machine: MF1 }] },
  };
  const order = [B, C, F].sort();
  const all = (await a1.native('legacy-candidates', { peer: null, after: null, limit: 32 })).result;
  assert.deepEqual(all, { candidates: order.map(root => expected[root]), nextAfter: null });
  assert.equal(pointProblem(candidatesSchema, all, 'result'), null, '空 linkId 也合清单的 schema');
  const pages = [];
  for (let after = null; ;) {
    const page = (await a1.native('legacy-candidates', { peer: null, after, limit: 1 })).result;
    pages.push(page);
    if (page.nextAfter === null) break;
    after = page.nextAfter;
  }
  assert.deepEqual(pages, order.map((root, i) => ({ candidates: [expected[root]], nextAfter: i < order.length - 1 ? root : null })));
  assert.deepEqual((await a1.native('legacy-candidates', { peer: null, after: order.at(-1), limit: 1 })).result, { candidates: [], nextAfter: null });
  // 同空间的本插件也能读，别的插件、好友不行；非 null 的 peer 不收。
  const handler = a1.handlers.get('legacy-candidates');
  assert.deepEqual(await handler({ peer: null, after: null, limit: 32 }, { caller: { plugin: 'friends', machine: machineKey('a2') } }), { candidates: order.map(root => expected[root]), nextAfter: null });
  assert.throws(() => handler({ peer: null, after: null, limit: 32 }, { caller: { plugin: 'other' } }), { code: 'forbidden' });
  assert.throws(() => handler({ peer: null, after: null, limit: 32 }, { caller: { plugin: 'friends', friend: { author: B } } }), { code: 'forbidden' });
  assert.throws(() => handler({ peer: B, after: null, limit: 32 }, { caller: { plugin: 'friends' } }), { code: 'invalid_input' });
  assert.throws(() => handler({ peer: null, after: null, limit: 0 }, { caller: { plugin: 'friends' } }), { code: 'invalid_input' });
  // 纯投影：事实库仍是空的，也没碰过 Accord（没签、没发布）。
  assert.deepEqual(await a1.heads(), []);
  assert.ok(a1.calls.every(([kind]) => kind !== 'coda/accord@1'), JSON.stringify(a1.calls));
});

test('two machines of one space reconcile claim, reserve and close both ways after an offline partition, beyond the author quota', async t => {
  const w = world(t);
  const a1 = await w.node({ space: 'S', machine: machineKey('a1'), root: A });
  const a2 = await w.node({ space: 'S', machine: machineKey('a2'), root: A, online: false });
  // 别的空间里同名同根的机器不参与。
  const elsewhere = await w.node({ space: 'T', machine: machineKey('a3'), root: A });
  // 分区一：A1 上本人提交到配额用满，另有同空间副本转来的 B 的 claim。
  assert.deepEqual(await a1.push([claim(A, B, 1, X), claim(A, C, 1, Y)]), ['stored', 'stored']);
  assert.ok((await a1.push(Array.from({ length: 1020 }, (_, i) => claim(A, key(0x1000 + i), 1)))).every(outcome => outcome === 'stored'));
  assert.deepEqual(await a1.push([claim(A, key(0x9999), 1)]), ['quota']);
  assert.deepEqual((await a1.handlers.get('push')({ peer: null, items: [item(claim(B, A, 1, X, 'accept'))] }, { caller: { plugin: 'friends' } })).results, ['stored']);
  assert.throws(() => a1.handlers.get('push')({ peer: null, items: [item(claim(B, A, 1, X, 'accept'))] }, { caller: { plugin: 'other' } }), { code: 'forbidden' });
  // 分区二：A2 关掉 x 轮，另起一轮给 D。
  assert.deepEqual(await a2.push([closeOf(A, B, X), claim(A, D, 1, Z)]), ['stored', 'stored']);

  w.setOnline(a2, true);
  await eventually(() => sameHeads(a1, a2), '两台的三层 Head 一致');
  const heads = await a1.heads();
  const ofA = heads.filter(head => head.author === A);
  // 1024 + 墓碑 1 - 被墓碑消去的 reserve 1 + D 的 claim 与 reserve 2：副本照收，超出配额也收敛。
  assert.equal(ofA.length, 1026);
  assert.ok(ofA.some(head => head.lane === 'close' && head.id === `${B}/${X}`));
  assert.ok(!ofA.some(head => head.lane === 'reserve' && head.id === `${B}/${X}`));
  assert.ok(heads.some(head => head.lane === 'reserve' && head.author === B && head.id === `${A}/${X}`));
  const [facts1, facts2] = await Promise.all([a1.facts(), a2.facts()]);
  assert.deepEqual(foldFriendPair(facts1, A, B), { state: 'none', closed: [X] });
  assert.deepEqual(foldFriendPair(facts2, A, B), foldFriendPair(facts1, A, B));
  assert.deepEqual(foldFriendPair(facts2, A, D), { state: 'pending', candidateRound: { roundId: Z, initiator: A }, closed: [] });
  // 本人提交在两台上都仍受配额。
  assert.deepEqual(await a2.push([claim(A, key(0x9998), 1)]), ['quota']);
  assert.deepEqual(await elsewhere.heads(), []);

  // 之后任一台的新事实自动带到另一台。
  assert.deepEqual(await a2.push([claim(A, C, 2, null)]), ['stored']);
  await eventually(async () => (await a1.heads()).some(head => head.lane === 'claim' && head.id === C && head.version === 2), 'A2 的新 claim 到 A1');
  await eventually(() => sameHeads(a1, a2), '再次一致');
});

test('direct friends across spaces reconcile their pair over one-hop tunnels, and the tunnel never leaks or takes another friend\'s facts', async t => {
  const w = world(t);
  const [MA1, MB1, MB2, MC1, MD1] = ['a1', 'b1', 'b2', 'c1', 'd1'].map(machineKey);
  // A 与 B、C 各绑定一条直连；D 绑着但它的机器不在线（未升级、离线都静默跳过）。
  const a1 = await w.node({ space: 'SA', machine: MA1, root: A, friends: [link(B, MB1), link(C, MC1), link(D, MD1)] });
  const b1 = await w.node({ space: 'SB', machine: MB1, root: B, friends: [link(A, MA1), link(C, MC1)] });
  const c1 = await w.node({ space: 'SC', machine: MC1, root: C, friends: [link(A, MA1)] });

  assert.deepEqual(await a1.push([claim(A, B, 1, X), claim(A, C, 1, Y)]), ['stored', 'stored']);
  assert.deepEqual(await b1.push([claim(B, A, 1, X, 'accept'), closeOf(B, A, Z), claim(B, C, 1, Z)]), ['stored', 'stored', 'stored']);
  assert.deepEqual(await c1.push([claim(C, A, 1, Y, 'accept')]), ['stored']);

  await eventually(async () => {
    const [a, b, c] = await Promise.all([a1.facts(), b1.facts(), c1.facts()]);
    return foldFriendPair(a, A, B).state === 'active' && foldFriendPair(b, A, B).state === 'active'
      && foldFriendPair(a, A, C).state === 'active' && foldFriendPair(c, A, C).state === 'active';
  }, 'A–B 与 A–C 两边都折叠成 active');
  const [a, b, c] = await Promise.all([a1.facts(), b1.facts(), c1.facts()]);
  assert.deepEqual(foldFriendPair(a, A, B), { state: 'active', roundId: X, closed: [Z] });
  assert.deepEqual(foldFriendPair(b, A, B), foldFriendPair(a, A, B));
  // 隔离：B 那里没有任何 A–C 的事实，C 那里没有 A–B 的，A 也没收到 B–C 的。
  const involves = (record, x, y) => [record.author, record.kind === 'coda/friend-claim' ? record.id : record.id.split('/')[0]].sort().join() === [x, y].sort().join();
  assert.ok(!b.some(record => involves(record, A, C)), 'B 收到了 A–C 的事实');
  assert.ok(!c.some(record => involves(record, A, B)), 'C 收到了 A–B 的事实');
  assert.ok(!a.some(record => involves(record, B, C)), 'A 收到了 B–C 的事实');
  assert.ok(a1.calls.some(([kind, to]) => kind === 'tunnel' && to === D), '拨过 D，失败静默跳过');

  // 以 B 的直连机器来访：只看得见 {A, B} 这一对。
  const fromB = { author: B, machine: MB1, context: TUNNEL_CONTEXT };
  const line = (op, input, id = 'q') => `${JSON.stringify({ v: 1, id, op, input })}\n`;
  const scan = await w.ask(a1, fromB, line('scan', { peer: null, cursor: null, limit: 32 }));
  assert.equal(scan.ok, true);
  assert.ok(scan.result.heads.length > 0);
  assert.ok(scan.result.heads.every(head => (head.author === A && head.id.startsWith(B)) || (head.author === B && head.id.startsWith(A))), JSON.stringify(scan.result.heads));
  assert.equal((await w.ask(a1, fromB, line('scan', { peer: B, cursor: null, limit: 32 }))).ok, true);
  assert.equal((await w.ask(a1, fromB, line('scan', { peer: A, cursor: null, limit: 32 }))).ok, true);
  assert.deepEqual(await w.ask(a1, fromB, line('scan', { peer: C, cursor: null, limit: 32 })), { v: 1, id: 'q', ok: false, error: { code: 'invalid_input', effects: 'none' } });
  // 别的好友的事实（哪怕签名有效）经 B 的隧道推不进来。
  const pushed = await w.ask(a1, fromB, line('push', { peer: null, items: [item(claim(C, A, 2, null)), item(claim(A, C, 2, null)), item(claim(B, C, 2, null)), item(claim(B, A, 2, null))] }));
  assert.deepEqual(pushed.result.results, ['out_of_scope', 'out_of_scope', 'out_of_scope', 'stored']);
  // 不给待补签候选；坏帧给 invalid_input。
  assert.deepEqual(await w.ask(a1, fromB, line('legacy-candidates', { peer: null, after: null, limit: 32 })), { v: 1, id: 'q', ok: false, error: { code: 'forbidden', effects: 'none' } });
  assert.deepEqual(await w.ask(a1, fromB, JSON.stringify({ v: 1, id: 'q', op: 'scan', input: { peer: null, cursor: null, limit: 1 } })),
    { v: 1, id: null, ok: false, error: { code: 'invalid_input', effects: 'none' } });
  // 一条隧道上可以顺序多帧：每行请求各回一行；结尾不成帧的残余回 invalid_input。
  const two = await w.ask(a1, fromB, `${line('scan', { peer: null, cursor: null, limit: 1 }, 'q1')}${line('scan', { peer: null, cursor: null, limit: 1 }, 'q2')}{"v":1`);
  assert.deepEqual(two.map(reply => [reply.id, reply.ok]), [['q1', true], ['q2', true], [null, false]]);
  // 多跳、别的上下文、没绑定的机器、借别的好友的机器、冒充本人：终点一律不放行。
  for (const peer of [{ ...fromB, hops: 2 }, { ...fromB, policy: 'friend-chat' }, { ...fromB, policy: 'friends' }, { ...fromB, context: 'other' }, { ...fromB, machine: MB2 }, { ...fromB, machine: MC1 }, { author: A, machine: MA1, context: TUNNEL_CONTEXT },
    { author: D, machine: MB1, context: TUNNEL_CONTEXT }, { ...fromB, author: 'nope' }]) {
    assert.equal(await w.ask(a1, peer, line('scan', { peer: null, cursor: null, limit: 1 })), 'refused', JSON.stringify(peer));
  }
  assert.equal((await w.ask(a1, { ...fromB, hops: 1 }, line('scan', { peer: null, cursor: null, limit: 1 }))).ok, true);
  // 解除绑定后同一台机器也不再放行。
  a1.setAccord({ friends: [link(B, MB1, { bound: false }), link(C, MC1)] });
  assert.equal(await w.ask(a1, fromB, line('scan', { peer: null, cursor: null, limit: 1 })), 'refused');
  // 个人证书不在有效期：不主动拨号（照样能答原生客户端）。
  const lapsed = await w.node({ space: 'SX', machine: machineKey('a5'), root: A, friends: [link(B, MB1)], active: false });
  assert.deepEqual(await lapsed.push([claim(A, B, 3, null)]), ['stored']);
  await lapsed.sync.sync();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(lapsed.calls.filter(([kind]) => kind === 'tunnel'), []);
  const close = closeOf(B, A, X);
  const incoming = await w.ask(lapsed, fromB, line('push', { peer: null, items: [item(close)] }));
  assert.deepEqual(incoming.result.results, ['stored']);
  assert.ok((await lapsed.facts()).some(record => record.sig === close.sig));
});

test('authorize refuses a relayed tunnel: the host marks it with policy and gives no hops', async t => {
  const w = world(t);
  const MB1 = machineKey('b1');
  const a1 = await w.node({ space: 'SA', machine: machineKey('a1'), root: A, friends: [link(B, MB1)], active: false });
  // 宿主交给 authorize 的形状：{ author, machine, endpoint, policy?, context?, tunnelId }。
  const peer = { author: B, machine: MB1, endpoint: { plugin: 'friends', name: 'graph-sync' }, context: TUNNEL_CONTEXT, tunnelId: 't-1' };
  assert.equal(await a1.endpoint.authorize(peer), true);
  assert.equal(await a1.endpoint.authorize({ ...peer, policy: 'friend-chat' }), false);
});

for (const honor of [true, false]) {
  test(`unbinding the friend while a fetch is in flight stops the round: nothing fetched is stored, nothing is pushed (host ${honor ? 'cuts the tunnel' : 'lets the reply through'})`, async t => {
    const w = world(t);
    w.setHonorSignal(honor);
    const [MA1, MB1] = ['a1', 'b1'].map(machineKey);
    const a1 = await w.node({ space: 'SA', machine: MA1, root: A, friends: [link(B, MB1)], active: false });
    const b1 = await w.node({ space: 'SB', machine: MB1, root: B, friends: [link(A, MA1)], active: false });
    assert.deepEqual(await a1.push([claim(A, B, 1, X)]), ['stored']);
    assert.deepEqual(await b1.push([claim(B, A, 1, X, 'accept')]), ['stored']);
    let reach, release;
    const reached = new Promise(resolve => { reach = resolve; }), released = new Promise(resolve => { release = resolve; });
    w.setGate(async text => { if (text.includes('"items"')) { reach(); await released; } });
    a1.setAccord({ active: true });
    await reached;
    a1.setAccord({ friends: [] });
    release();
    await new Promise(resolve => setTimeout(resolve, 50));
    w.setGate(null);
    assert.ok(!(await a1.facts()).some(record => record.author === B), 'fetch 回来的 B 的事实落库了');
    assert.ok(!(await b1.facts()).some(record => record.author === A), 'A 的事实被续推到 B');
    assert.deepEqual(w.tunnels.filter(one => one.from === MA1).map(one => one.ops), [['scan', 'fetch']]);
  });
}

test('one reconcile round with a direct friend runs every page of scan, fetch and push over a single tunnel', async t => {
  const w = world(t);
  const [MA1, MB1] = ['a1', 'b1'].map(machineKey);
  const a1 = await w.node({ space: 'SA', machine: MA1, root: A, friends: [link(B, MB1)], active: false, debounceMs: 3_600_000 });
  const b1 = await w.node({ space: 'SB', machine: MB1, root: B, friends: [link(A, MA1)], active: false, debounceMs: 3_600_000 });
  // B 关掉 340 轮（11 页）：每页都重拨就会撞上宿主的拨号限流（rate 4、burst 8）。
  const closes = Array.from({ length: 340 }, (_, i) => closeOf(B, A, (0x1000 + i).toString(16).padStart(32, '0')));
  assert.ok((await b1.push(closes)).every(outcome => outcome === 'stored'));
  assert.deepEqual(await a1.push([claim(A, B, 1, X)]), ['stored']);
  a1.setAccord({ active: true });
  await eventually(async () => (await a1.heads()).length === 342 && (await b1.heads()).length === 342, '两边都是 340 个墓碑加 A 的 claim 与 reserve');
  assert.deepEqual(JSON.stringify((await a1.heads()).map(headText).sort()), JSON.stringify((await b1.heads()).map(headText).sort()));
  assert.equal(a1.calls.filter(([kind]) => kind === 'tunnel').length, 1);
  // 每扫一页就拉回这一页缺的，扫完再推。
  assert.deepEqual(w.tunnels.map(one => [one.from, one.ops]), [[MA1, [...Array(11).fill(['scan', 'fetch']).flat(), 'push']]]);
});

test('a start that fails part way closes what it opened and never publishes, even when Accord changes afterwards', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'graph-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const puts = [], disposed = [];
  const coda = {
    plugin: { id: 'friends' },
    error,
    handle: (kind, op) => ({ dispose: () => disposed.push(op) }),
    serve: async name => ({ dispose: () => disposed.push(name) }),
    serveTunnel: async () => { throw error('forbidden', '清单没有声明这个隧道端点', { effects: 'none' }); },
    watch: async () => assert.fail('serveTunnel 失败后不该再 watch'),
    put: async (...args) => { puts.push(args); return {}; },
    openTunnel: async () => assert.fail('没启动成功不该拨号'),
  };
  const sync = createGraphSync(coda, { dir, debounceMs: 5 });
  t.after(() => sync.stop());
  await assert.rejects(sync.start(), { code: 'forbidden' });
  sync.onAccord({ type: 'MODIFIED', entry: { spec: { author: A }, status: { certificate: { root: A, active: true }, friends: [link(B, machineKey('b1'))] } } });
  await sync.sync();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.deepEqual(puts, []);
  assert.deepEqual(disposed.sort(), ['fetch', 'graph-sync', 'legacy-candidates', 'push', 'scan']);
});

test('a tunnel admitted under one root is destroyed on delivery once the root changed, even for the same friend machine', async t => {
  const w = world(t);
  const MB1 = machineKey('b1');
  const a1 = await w.node({ space: 'SA', machine: machineKey('a1'), root: A, friends: [link(B, MB1)], active: false });
  const peer = { author: B, machine: MB1, endpoint: { plugin: 'friends', name: 'graph-sync' }, context: TUNNEL_CONTEXT, tunnelId: 'old' };
  assert.equal(await a1.endpoint.authorize(peer), true);
  // 放行之后、交付之前换了根身份，B 那台仍是已绑定的直连好友。
  a1.setAccord({ root: C });
  assert.equal(await a1.endpoint.authorize({ ...peer, tunnelId: 'new' }), true);
  const [client, server] = duplexPair();
  a1.endpoint.handle(peer, server, { signal: new AbortController().signal });
  client.end(`${JSON.stringify({ v: 1, id: 'q', op: 'scan', input: { peer: null, cursor: null, limit: 1 } })}\n`);
  const chunks = [];
  client.on('data', chunk => chunks.push(chunk));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(server.destroyed);
  assert.equal(Buffer.concat(chunks).length, 0, '旧任期的隧道不该处理任何请求');
});

test('a full write buffer holds the next request until drain, then the tunnel finishes normally', async t => {
  const w = world(t);
  const MB1 = machineKey('b1');
  const a1 = await w.node({ space: 'SA', machine: machineKey('a1'), root: A, friends: [link(B, MB1)], active: false });
  const replies = [];
  let hold = true, pending = null, ended;
  const finished = new Promise(resolve => { ended = resolve; });
  // 写缓冲上限 1 字节：第一行应答一写就返回 false；hold 期间不回调，缓冲排不空。
  const stream = new Duplex({ allowHalfOpen: true, writableHighWaterMark: 1, read() {},
    write(chunk, _encoding, callback) { replies.push(JSON.parse(chunk)); if (hold) pending = callback; else callback(); },
    final(callback) { callback(); ended(); } });
  const line = (id, op, input) => `${JSON.stringify({ v: 1, id, op, input })}\n`;
  stream.push(line('q1', 'scan', { peer: null, cursor: null, limit: 1 }) + line('q2', 'push', { peer: null, items: [item(claim(B, A, 1, X, 'accept'))] }));
  stream.push(null);
  a1.endpoint.handle({ author: B, machine: MB1, context: TUNNEL_CONTEXT }, stream, { signal: new AbortController().signal });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(replies.map(reply => reply.id), ['q1']);
  assert.deepEqual(await a1.heads(), [], '没排空之前就处理了下一条请求');
  hold = false;
  pending();
  await finished;
  assert.deepEqual(replies.map(reply => [reply.id, reply.ok]), [['q1', true], ['q2', true]]);
  assert.deepEqual(replies[1].result.results, ['stored']);
  assert.ok((await a1.heads()).some(head => head.author === B));
});

test('the same tunnelId from two friend machines keeps two admissions: unbinding one destroys only its delivery', async t => {
  const w = world(t);
  const [MB1, MC1] = ['b1', 'c1'].map(machineKey);
  const a1 = await w.node({ space: 'SA', machine: machineKey('a1'), root: A, friends: [link(B, MB1), link(C, MC1)], active: false });
  const fromB = { author: B, machine: MB1, context: TUNNEL_CONTEXT, tunnelId: 't-1' }, fromC = { author: C, machine: MC1, context: TUNNEL_CONTEXT, tunnelId: 't-1' };
  // tunnelId 只在来源机器内唯一：两台同号各自放行，同一来源同号在等交付时不再放行。
  assert.equal(await a1.endpoint.authorize(fromB), true);
  assert.equal(await a1.endpoint.authorize(fromC), true);
  assert.equal(await a1.endpoint.authorize(fromB), false);
  a1.setAccord({ friends: [link(C, MC1)] });
  const deliver = async peer => {
    const [client, server] = duplexPair(), chunks = [];
    client.on('data', chunk => chunks.push(chunk));
    a1.endpoint.handle(peer, server, { signal: new AbortController().signal });
    client.end(`${JSON.stringify({ v: 1, id: 'q', op: 'scan', input: { peer: null, cursor: null, limit: 1 } })}\n`);
    await new Promise(resolve => setTimeout(resolve, 30));
    return { server, text: Buffer.concat(chunks).toString('utf8') };
  };
  const b = await deliver(fromB);
  assert.ok(b.server.destroyed);
  assert.equal(b.text, '', '已解绑的 B 借到了 C 的准入任期');
  const c = await deliver(fromC);
  assert.equal(JSON.parse(c.text).ok, true);
});

test('the inviter-side node channel (no linkId) and the joiner-side link channel are one tunnel pair: each side dials the other and both reconcile', async t => {
  const w = world(t);
  const [MA1, MB1] = ['a1', 'b1'].map(machineKey);
  // 宿主 joinLink：发邀请的 A 一侧是 mode: node 且没有 linkId，扫码加入的 B 一侧是 mode: link 带 linkId。
  const a1 = await w.node({ space: 'SA', machine: MA1, root: A, friends: [inviter(B, MB1, { node: 'nb' })], active: false });
  const b1 = await w.node({ space: 'SB', machine: MB1, root: B, friends: [link(A, MA1)], active: false });
  assert.deepEqual(await a1.push([claim(A, B, 1, X)]), ['stored']);
  assert.deepEqual(await b1.push([claim(B, A, 1, X, 'accept')]), ['stored']);
  // 邀请方拨加入方。
  a1.setAccord({ active: true });
  await eventually(async () => foldFriendPair(await a1.facts(), A, B).state === 'active' && foldFriendPair(await b1.facts(), A, B).state === 'active', 'A 拨 B 后两边都 active');
  // 加入方拨邀请方：邀请方按 node 通道放行。
  a1.setAccord({ active: false });
  assert.deepEqual(await b1.push([closeOf(B, A, Z)]), ['stored']);
  b1.setAccord({ active: true });
  await eventually(async () => (await a1.heads()).some(head => head.lane === 'close' && head.author === B), 'B 拨 A 后 A 收到 B 的墓碑');
  assert.ok(w.tunnels.some(one => one.from === MA1 && one.to === MB1) && w.tunnels.some(one => one.from === MB1 && one.to === MA1));
  const candidates = (await a1.native('legacy-candidates', { peer: null, after: null, limit: 32 })).result;
  assert.deepEqual(candidates, { candidates: [{ selfRoot: A, peerRoot: B, links: [{ node: 'nb', linkId: '', machine: MB1 }] }], nextAfter: null });
  assert.equal(pointProblem(candidatesSchema, candidates, 'result'), null);
});

test('bare machine bindings never get a personal-root tunnel: uncertified rows and rows whose author is the machine are neither admitted nor dialed, and a local accord without a personal root serves nothing', async t => {
  const w = world(t);
  const [MA1, MB1, MC1] = ['a1', 'b1', 'c1'].map(machineKey);
  const a1 = await w.node({ space: 'SA', machine: MA1, root: A, friends: [link(B, MB1, { certified: false }), link(MC1, MC1, { certified: false }), inviter(MC1, MC1)] });
  await w.node({ space: 'SB', machine: MB1, root: B, friends: [link(A, MA1)], active: false });
  await a1.sync.sync();
  assert.deepEqual(a1.calls.filter(([kind]) => kind === 'tunnel'), []);
  assert.deepEqual((await a1.native('legacy-candidates', { peer: null, after: null, limit: 32 })).result, { candidates: [], nextAfter: null });
  for (const peer of [{ author: B, machine: MB1 }, { author: MC1, machine: MC1 }]) {
    assert.equal(await a1.endpoint.authorize({ ...peer, context: TUNNEL_CONTEXT, tunnelId: randomUUID() }), false, JSON.stringify(peer));
  }

  // 本机没绑个人根：spec.author 是机器钥匙、certificate 为 null。
  const bare = await w.node({ space: 'SC', machine: MC1, friends: [link(A, MA1)] });
  assert.throws(() => bare.handlers.get('scan')({ peer: null, cursor: null, limit: 1 }, { caller: { plugin: 'friends' } }), { code: 'unavailable' });
  assert.equal(await bare.endpoint.authorize({ author: A, machine: MA1, context: TUNNEL_CONTEXT, tunnelId: randomUUID() }), false);
  await bare.sync.sync();
  assert.deepEqual(bare.calls.filter(([kind]) => kind === 'tunnel'), []);

  // 证书的 key 就是 root（机器钥匙充当个人根）也不算。
  a1.sync.onAccord({ type: 'MODIFIED', entry: { spec: { author: A }, status: { certificate: { key: A, root: A, active: true, from: 0, until: 1 }, friends: [link(B, MB1)] } } });
  assert.deepEqual((await a1.native('scan', { peer: null, cursor: null, limit: 1 })).error, { code: 'unavailable', effects: 'none' });
  assert.equal(await a1.endpoint.authorize({ author: B, machine: MB1, context: TUNNEL_CONTEXT, tunnelId: randomUUID() }), false);
});

test('six certified friend links all converge in one sync under a host cap of two outbound tunnels, at most two at a time', async t => {
  const w = world(t);
  const MA1 = machineKey('a1');
  const peers = Array.from({ length: 6 }, (_, i) => ({ root: key(0x20 + i), machine: machineKey(`e${i}`) }));
  const a1 = await w.node({ space: 'SA', machine: MA1, root: A, friends: peers.map(peer => link(peer.root, peer.machine)), debounceMs: 3_600_000 });
  assert.ok((await a1.push(peers.map(peer => claim(A, peer.root, 1)))).every(outcome => outcome === 'stored'));
  await a1.sync.sync();
  const nodes = await Promise.all(peers.map((peer, i) => w.node({ space: `S${i}`, machine: peer.machine, root: peer.root, friends: [link(A, MA1)], active: false })));
  w.setTunnelLimit(2);
  w.resetPeaks();
  const before = w.tunnels.length;
  await a1.sync.sync();
  for (const [i, one] of nodes.entries()) {
    assert.ok((await one.heads()).some(head => head.lane === 'claim' && head.author === A && head.id === peers[i].root), `好友 ${i} 没收到`);
  }
  assert.equal(w.peakTunnels(MA1), 2);
  assert.deepEqual(w.tunnels.slice(before).map(one => one.to).sort(), peers.map(peer => peer.machine).sort());
});

// 只有一台同空间副本的假宿主：query 由测试给；call（push）只计数。`local`：本机事先有的事实（一轮正常走完就会推给副本）。
async function replicaOnly(t, query, local = []) {
  const dir = mkdtempSync(join(tmpdir(), 'graph-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let watcher;
  const pushes = [], handlers = new Map();
  const coda = {
    plugin: { id: 'friends' },
    error,
    handle: (kind, op, fn) => { handlers.set(op, fn); return { dispose() {} }; },
    serve: async () => ({ dispose() {} }),
    serveTunnel: async () => ({ dispose() {} }),
    put: async () => ({}),
    watch: async (kind, cb) => { watcher = cb; return { dispose() {} }; },
    query,
    call: async (...args) => {
      pushes.push(args);
      return { results: args[2].items.map(() => 'stored') };
    },
    openTunnel: async () => assert.fail('不该拨号'),
  };
  const sync = createGraphSync(coda, { dir, debounceMs: 3_600_000, intervalMs: 3_600_000 });
  t.after(() => sync.stop());
  sync.onAccord({ type: 'MODIFIED', entry: { spec: { author: A }, status: { certificate: { key: machineKey('a1'), root: A, active: true }, friends: [] } } });
  await sync.start();
  if (local.length) assert.ok((await handlers.get('push')({ peer: null, items: local.map(item) }, { caller: { plugin: 'friends' } })).results.every(one => one === 'stored'));
  watcher({ type: 'ADDED', id: 'r1', entry: { id: 'r1', plugin: 'friends', spec: { wire: 1, author: A } } });
  return { sync, pushes };
}

test('a replica answering scan with a repeated cursor, a stalled or empty page or a malformed page or fetch ends the round at once instead of looping', async t => {
  // 分页用本机范围内的合法墓碑，以便走到下一页。
  const epoch = 'e'.repeat(32), head = (n, author = A) => {
    const { id, version, sig } = closeOf(author, B, roundOf(n));
    return { lane: 'close', author, id, version, sig };
  };
  const reserve = { lane: 'reserve', author: A, id: `${B}/${X}`, version: 1, sig: '0'.repeat(128) };
  // 原样给回所要的 Head。
  const record = h => ({ author: h.author, kind: 'coda/friend-close', id: h.id, version: h.version, body: { roundId: h.id.split('/')[1] }, sig: h.sig });
  const echo = input => ({ reset: false, items: input.heads.map(h => ({ lane: h.lane, record: record(h) })) });
  const one = { scan: () => ({ reset: false, epoch, heads: [head(0)], nextCursor: null }), pages: 1, fetches: 1 };
  const cases = {
    'repeated nextCursor': { scan: (_, n) => ({ reset: false, epoch, heads: [head(n)], nextCursor: 'same' }), pages: 2, fetch: echo, fetches: 1 },
    'cursor moves but the heads do not': { scan: (_, n) => ({ reset: false, epoch, heads: [head(Math.floor(n / 2))], nextCursor: `c${n}` }), pages: 2, fetch: echo, fetches: 1 },
    'empty page with a cursor': { scan: (_, n) => ({ reset: false, epoch, heads: [], nextCursor: `c${n}` }), pages: 1 },
    'heads not an array': { scan: () => ({ reset: false, epoch, heads: 'x', nextCursor: null }), pages: 1 },
    'empty nextCursor': { scan: () => ({ reset: false, epoch, heads: [], nextCursor: '' }), pages: 1 },
    'page not an object': { scan: () => null, pages: 1 },
    'fetch items not an array': { ...one, fetch: () => ({ reset: false, items: 'x' }) },
    // 条数不符、或某项不是所要的那个 Head（版本、签名、层、键对不上），都不收、立即结束这一轮。
    'fetch answers fewer items than asked': { ...one, fetch: () => ({ reset: false, items: [] }) },
    'fetch answers more items than asked': { ...one, fetch: input => ({ reset: false, items: [...echo(input).items, null] }) },
    'fetch answers another version': { ...one, fetch: input => ({ reset: false, items: input.heads.map(h => ({ lane: h.lane, record: record({ ...h, version: 2 }) })) }) },
    'fetch answers another signature': { ...one, fetch: input => ({ reset: false, items: input.heads.map(h => ({ lane: h.lane, record: record({ ...h, sig: '1'.repeat(128) }) })) }) },
    'fetch answers another lane': { ...one, fetch: input => ({ reset: false, items: input.heads.map(h => ({ lane: 'reserve', record: record(h) })) }) },
    'fetch answers another key': { ...one, fetch: input => ({ reset: false, items: input.heads.map(h => ({ lane: h.lane, record: record({ ...h, id: `${B}/${'f'.repeat(32)}` }) })) }) },
    // 应答项与 Head 一致，但入库时被拒收：不再外推给这个对方。
    'fetch answers an out-of-scope record': { ...one, scan: () => ({ reset: false, epoch, heads: [head(0, C)], nextCursor: null }), fetch: echo },
    'fetch answers a record whose signature fails': { ...one, scan: () => ({ reset: false, epoch, heads: [{ ...head(0), sig: '0'.repeat(128) }], nextCursor: null }), fetch: echo },
    // reserve 的 roundId 是数组：模板字符串会把 [X] 拼成同一个键，须先要求是字符串。
    'fetch answers a reserve whose roundId is an array': { ...one, scan: () => ({ reset: false, epoch, heads: [reserve], nextCursor: null }),
      fetch: () => ({ reset: false, items: [{ lane: 'reserve', record: { author: A, kind: 'coda/friend-claim', id: B, version: 1, body: { roundId: [X], role: 'init' }, sig: reserve.sig } }] }) },
    // 每次 fetch 都给 null（对方一直在改这个键）：从头重扫，3 次重试用完就抛错，不按过期的视图推过去。
    'fetch keeps answering null': { ...one, fetch: input => ({ reset: false, items: input.heads.map(() => null) }), attempts: 4 },
  };
  for (const [name, { scan, fetch, pages, fetches: fetchesPerRound = 0, attempts = 1 }] of Object.entries(cases)) {
    const scans = [], fetches = [];
    let n = 0;
    const { sync, pushes } = await replicaOnly(t, async (target, op, input) => {
      if (op === 'fetch') { fetches.push(input); return fetch(input); }
      scans.push(input.cursor);
      return scan(input, n++);
    }, [claim(A, C, 1, Y)]);
    await sync.sync();
    const rounds = scans.filter(cursor => cursor === null).length;
    assert.ok(rounds >= 1, name);
    assert.equal(rounds % attempts, 0, name);
    assert.equal(scans.length, rounds * pages, name);
    assert.equal(fetches.length, rounds * fetchesPerRound, name);
    assert.deepEqual(pushes, [], name);
    assert.equal(sync.resumeStates().size, 0, name);
  }
});

test('a round over a replica beyond maxPositionPages pulls page by page, keeps its place without pushing, and the next round resumes from the cursor and converges', async t => {
  const w = world(t);
  const [MA1, MA2] = ['a1', 'a2'].map(machineKey);
  let hang = true;
  // A2 问别台一律挂起（它不会主动把事实推过来），A1 在 hang 期间问 A2 挂起。
  w.setRemoteGate(from => (from.machine === MA2 || hang ? new Promise(() => {}) : undefined));
  const a2 = await w.node({ space: 'S', machine: MA2, root: A, replicaTimeoutMs: 30 });
  // 160 个墓碑：每页 32 条，正好 5 页。
  const closes = Array.from({ length: 160 }, (_, i) => closeOf(A, B, (0x1000 + i).toString(16).padStart(32, '0')));
  assert.ok((await a2.push(closes)).every(outcome => outcome === 'stored'));
  const a1 = await w.node({ space: 'S', machine: MA1, root: A, replicaTimeoutMs: 30, maxPositionPages: 3, debounceMs: 3_600_000 });
  assert.deepEqual(await a1.push([claim(A, C, 1, Y)]), ['stored']);
  await a1.sync.sync();
  hang = false;

  // 第 1 轮：扫 3 页、每页拉回入库，不外推。
  a1.remotes.length = 0;
  await a1.sync.sync();
  assert.deepEqual(a1.remotes.map(one => one.op), ['scan', 'fetch', 'scan', 'fetch', 'scan', 'fetch']);
  assert.equal((await a1.heads()).filter(head => head.lane === 'close').length, 96);
  assert.equal((await a2.heads()).some(head => head.lane === 'claim' && head.id === C), false);

  // 第 2 轮：从续扫游标接着扫完余下 2 页，再把 A1 独有的推过去。
  const cursor = a1.remotes[4].input.cursor;
  a1.remotes.length = 0;
  await a1.sync.sync();
  assert.deepEqual(a1.remotes.map(one => one.op), ['scan', 'fetch', 'scan', 'fetch', 'push']);
  assert.notEqual(a1.remotes[0].input.cursor, null);
  assert.notEqual(a1.remotes[0].input.cursor, cursor);
  assert.ok(await sameHeads(a1, a2), '两台三层 Head 一致');
  assert.equal((await a1.heads()).filter(head => head.lane === 'close').length, 160);
});

test('a same-space replica that never answers times out, or is cut by a root change or stop, and frees its flight; the next sync succeeds', async t => {
  const w = world(t);
  const [MA1, MA2, MA3, MA4] = ['a1', 'a2', 'a3', 'a4'].map(machineKey);
  let hang = true;
  // A2 问别台一律挂起（它不会主动把事实推过来），别台问 A2 在 hang 期间挂起。
  w.setRemoteGate((from, op) => (from.machine === MA2 || hang || (from.machine === MA4 && op === 'push') ? new Promise(() => {}) : undefined));
  const a2 = await w.node({ space: 'S', machine: MA2, root: A, replicaTimeoutMs: 30 });
  assert.deepEqual(await a2.push([claim(A, B, 1, X)]), ['stored']);
  const has = async one => (await one.heads()).some(head => head.lane === 'claim' && head.id === B);

  // 短超时：挂起的 query 30ms 后失败，sync 返回，单飞让出来。
  const a1 = await w.node({ space: 'S', machine: MA1, root: A, replicaTimeoutMs: 30 });
  assert.deepEqual(await a1.push([claim(A, C, 1, Y)]), ['stored']);
  let at = performance.now();
  await a1.sync.sync();
  assert.ok(performance.now() - at < 2000);
  assert.equal(await has(a1), false);
  hang = false;
  await a1.sync.sync();
  assert.ok(await has(a1), '恢复后再同步拿到 A2 的事实');

  // 宿主拿到的是任期 signal 与 timeout；A1 推过去的也一样。
  assert.ok(a1.remotes.some(one => one.op === 'push'));
  for (const { options } of a1.remotes) {
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.timeout, 30);
  }

  // 默认 15 秒超时：换根让在途的 query 立即中止（交给宿主的 signal 随之 aborted），之后不再外推；换回来后同步成功。
  hang = true;
  const a3 = await w.node({ space: 'S', machine: MA3, root: A });
  assert.deepEqual(await a3.push([claim(A, D, 1, Z)]), ['stored']);
  let pending = a3.sync.sync();
  await new Promise(resolve => setTimeout(resolve, 20));
  at = performance.now();
  a3.setAccord({ root: C });
  await pending;
  assert.ok(performance.now() - at < 2000);
  const hung = a3.remotes.at(-1);
  assert.equal(hung.op, 'scan');
  assert.equal(hung.options.timeout, 15_000);
  assert.equal(hung.options.signal.aborted, true);
  assert.ok(!a3.remotes.some(one => one.op === 'push'));
  hang = false;
  a3.setAccord({ root: A });
  await a3.sync.sync();
  assert.ok(await has(a3), '换回根身份后同步成功');

  // stop 同样立即中止在途的 call（push：A4 推给同空间的另外三台各挂一次），交给宿主的 signal 随之 aborted，不再有后续 push。
  const a4 = await w.node({ space: 'S', machine: MA4, root: A });
  assert.deepEqual(await a4.push([claim(A, key(0x77), 1)]), ['stored']);
  pending = a4.sync.sync();
  await eventually(() => a4.remotes.some(one => one.op === 'push'), 'A4 推到 A2 时挂起');
  at = performance.now();
  a4.sync.stop();
  await pending;
  assert.ok(performance.now() - at < 2000);
  await new Promise(resolve => setTimeout(resolve, 30));
  const pushes = a4.remotes.filter(one => one.op === 'push');
  assert.equal(new Set(pushes.map(one => one.target)).size, pushes.length, '每台至多一次 push');
  assert.ok(pushes.every(one => one.options.signal.aborted && one.options.timeout === 15_000));
});

const roundOf = n => n.toString(16).padStart(32, '0');
const closeCount = async one => (await one.heads()).filter(head => head.lane === 'close').length;

test('resuming across rounds keeps only { epoch, cursor, lastKey, pendingPushKeys }: interleaved facts on both sides converge over several budgeted rounds', async t => {
  const w = world(t);
  const [MA1, MA2] = ['a1', 'a2'].map(machineKey);
  let hang = true;
  w.setRemoteGate(from => (from.machine === MA2 || hang ? new Promise(() => {}) : undefined));
  const a2 = await w.node({ space: 'S', machine: MA2, root: A, replicaTimeoutMs: 30 });
  // 对方 160 个墓碑（偶数轮次，5 页），本机 40 个（奇数轮次），交错落在对方前 3 页的区间里。
  assert.ok((await a2.push(Array.from({ length: 160 }, (_, i) => closeOf(A, B, roundOf(0x1000 + 2 * i))))).every(outcome => outcome === 'stored'));
  const a1 = await w.node({ space: 'S', machine: MA1, root: A, replicaTimeoutMs: 30, maxPositionPages: 2, debounceMs: 3_600_000 });
  assert.ok((await a1.push(Array.from({ length: 40 }, (_, i) => closeOf(A, B, roundOf(0x1001 + 2 * i))))).every(outcome => outcome === 'stored'));
  await a1.sync.sync();
  hang = false;
  const key = `replica\ngs-${MA2}`;

  for (const [round, closes] of [[1, 40 + 64], [2, 40 + 128]]) {
    a1.remotes.length = 0;
    await a1.sync.sync();
    assert.deepEqual(a1.remotes.map(one => one.op), ['scan', 'fetch', 'scan', 'fetch'], `第 ${round} 轮`);
    const state = a1.sync.resumeStates().get(key);
    assert.deepEqual(Object.keys(state).sort(), ['cursor', 'epoch', 'lastKey', 'pendingPushKeys'], '续扫状态里没有远端全量 Head 或游标集合');
    assert.equal(typeof state.lastKey, 'string');
    assert.equal(state.pendingPushKeys.length, 40, '只记本机待推的键');
    assert.equal(await closeCount(a1), closes);
    assert.equal(await closeCount(a2), 160, '扫完之前不外推');
  }
  a1.remotes.length = 0;
  await a1.sync.sync();
  assert.deepEqual(a1.remotes.map(one => one.op), ['scan', 'fetch', 'push', 'push']);
  assert.equal(a1.sync.resumeStates().has(key), false);
  assert.ok(await sameHeads(a1, a2));
  assert.equal(await closeCount(a1), 200);
});

test('local facts missing on the replica are pushed in a bounded batch of 1024 mid-scan, and the next round finishes the rest', async t => {
  const w = world(t);
  const [MA1, MA2] = ['a1', 'a2'].map(machineKey);
  let hang = true;
  w.setRemoteGate(from => (from.machine === MA2 || hang ? new Promise(() => {}) : undefined));
  const a2 = await w.node({ space: 'S', machine: MA2, root: A, replicaTimeoutMs: 30 });
  assert.ok((await a2.push(Array.from({ length: 96 }, (_, i) => closeOf(A, B, roundOf(0x2000 + i))))).every(outcome => outcome === 'stored'));
  const a1 = await w.node({ space: 'S', machine: MA1, root: A, replicaTimeoutMs: 30, debounceMs: 3_600_000 });
  // 本机 1100 个墓碑，键都排在对方第一页之前。
  assert.ok((await a1.push(Array.from({ length: 1100 }, (_, i) => closeOf(A, B, roundOf(i))))).every(outcome => outcome === 'stored'));
  await a1.sync.sync();
  hang = false;

  a1.remotes.length = 0;
  await a1.sync.sync();
  assert.deepEqual(a1.remotes.map(one => one.op), ['scan', 'fetch', ...Array(32).fill('push')]);
  assert.equal(await closeCount(a2), 96 + 1024);
  assert.equal(a1.sync.resumeStates().size, 0);

  a1.remotes.length = 0;
  await a1.sync.sync();
  assert.deepEqual(a1.remotes.filter(one => one.op === 'push').length, 3);
  assert.equal(a1.remotes[0].input.cursor, null, '推过一批后从头扫');
  assert.ok(await sameHeads(a1, a2));
  assert.equal(await closeCount(a1), 1196);
});

test('resume positions are dropped at once when the friend is unbound, the replica changes or is removed, the root changes, or sync stops', async t => {
  const w = world(t);
  const many = n => Array.from({ length: n }, (_, i) => closeOf(A, B, roundOf(0x3000 + i)));

  // 直连好友：B 那边 2 页，A1 每轮只扫 1 页。
  const [MA1, MB1] = ['a1', 'b1'].map(machineKey);
  const a1 = await w.node({ space: 'SA', machine: MA1, root: A, friends: [link(B, MB1)], active: false, debounceMs: 3_600_000, maxPositionPages: 1 });
  const b1 = await w.node({ space: 'SB', machine: MB1, root: B, friends: [link(A, MA1)], active: false });
  assert.ok((await b1.push(Array.from({ length: 64 }, (_, i) => closeOf(B, A, roundOf(0x4000 + i))))).every(outcome => outcome === 'stored'));
  a1.setAccord({ active: true });
  const tunnelKey = `tunnel\n${B}\n${MB1}`;
  await eventually(() => a1.sync.resumeStates().has(tunnelKey), '直连好友的续扫位置');
  a1.setAccord({ active: false });
  assert.equal(a1.sync.resumeStates().has(tunnelKey), false, '证书失效后续扫位置还在');
  a1.setAccord({ active: true });
  await eventually(() => a1.sync.resumeStates().has(tunnelKey), '恢复后从头扫完第一页');
  a1.setAccord({ friends: [] });
  assert.equal(a1.sync.resumeStates().has(tunnelKey), false, '解绑后续扫位置还在');

  // 同空间副本。
  const [MA2, MA3] = ['a2', 'a3'].map(machineKey);
  w.setRemoteGate(from => (from.machine === MA2 ? new Promise(() => {}) : undefined));
  const a2 = await w.node({ space: 'S', machine: MA2, root: A, replicaTimeoutMs: 30 });
  assert.ok((await a2.push(many(64))).every(outcome => outcome === 'stored'));
  const a3 = await w.node({ space: 'S', machine: MA3, root: A, debounceMs: 3_600_000, maxPositionPages: 1 });
  const replicaKey = `replica\ngs-${MA2}`, resumed = () => a3.sync.resumeStates().has(replicaKey);
  await eventually(resumed, '副本的续扫位置');
  // 副本改绑别的根身份（不再可同步）。
  a2.setAccord({ root: C });
  await eventually(() => !resumed(), '副本变更后清掉');
  a2.setAccord({ root: A });
  await eventually(resumed, '副本恢复后再记下');
  w.remove(a2);
  assert.equal(resumed(), false, '副本移除后续扫位置还在');

  // 换根与停用（另一个空间）。
  const MA4 = machineKey('a4');
  w.setRemoteGate(from => (from.machine === MA2 || from.machine === MA4 ? new Promise(() => {}) : undefined));
  const a4 = await w.node({ space: 'S2', machine: MA4, root: A, replicaTimeoutMs: 30 });
  assert.ok((await a4.push(many(64))).every(outcome => outcome === 'stored'));
  const a5 = await w.node({ space: 'S2', machine: machineKey('a5'), root: A, debounceMs: 3_600_000, maxPositionPages: 1 });
  await eventually(() => a5.sync.resumeStates().size > 0, '换根前的续扫位置');
  a5.setAccord({ root: C });
  assert.equal(a5.sync.resumeStates().size, 0, '换根后续扫位置还在');
  a5.setAccord({ root: A });
  await eventually(() => a5.sync.resumeStates().size > 0, '换回后再记下');
  a5.sync.stop();
  assert.equal(a5.sync.resumeStates().size, 0, '停用后续扫位置还在');
});

test('a scan reply still in flight when sync stops, the root changes or the replica is removed never writes a resume position back', async t => {
  for (const cut of ['none', 'stop', 'root', 'remove']) {
    const w = world(t);
    const [MA1, MA2] = ['a1', 'a2'].map(machineKey);
    w.setRemoteGate(from => (from.machine === MA2 ? new Promise(() => {}) : undefined));
    const a2 = await w.node({ space: 'S', machine: MA2, root: A, replicaTimeoutMs: 30 });
    const closes = Array.from({ length: 64 }, (_, i) => closeOf(A, B, roundOf(0x5000 + i)));
    assert.ok((await a2.push(closes)).every(outcome => outcome === 'stored'));
    let release = null;
    w.setReplyGate((from, op) => (from.machine === MA1 && op === 'scan' && !release ? new Promise(resolve => { release = resolve; }) : undefined));
    // A1 已有这页的全部内容：扫描应答回来后不再 fetch，紧接着就是写回续扫位置。
    const a1 = await w.node({ space: 'S', machine: MA1, root: A, debounceMs: 3_600_000, maxPositionPages: 1, online: false });
    assert.ok((await a1.push(closes)).every(outcome => outcome === 'stored'));
    w.setOnline(a1, true);
    await eventually(() => release, `${cut}：扫描应答被扣住`);
    if (cut === 'stop') a1.sync.stop();
    if (cut === 'root') a1.setAccord({ root: C });
    if (cut === 'remove') w.remove(a2);
    release();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(a1.sync.resumeStates().size, cut === 'none' ? 1 : 0, cut);
  }
});

test('with room for two resume positions, four links over the page budget never evict each other and all converge in three syncs', async t => {
  const w = world(t);
  const MA1 = machineKey('a1');
  const peers = Array.from({ length: 4 }, (_, i) => ({ root: key(0x30 + i), machine: machineKey(`f${i}`) }));
  const a1 = await w.node({ space: 'SA', machine: MA1, root: A, friends: peers.map(peer => link(peer.root, peer.machine)), debounceMs: 3_600_000,
    maxPositionPages: 1, maxResumePeers: 2 });
  assert.ok((await a1.push(peers.map(peer => claim(A, peer.root, 1)))).every(outcome => outcome === 'stored'));
  await a1.sync.sync();
  // 每位好友那边有 A 关掉的 64 轮（2 页，按副本收进去），A1 每轮只扫 1 页。
  const nodes = [];
  for (const [i, peer] of peers.entries()) {
    const one = await w.node({ space: `S${i}`, machine: peer.machine, root: peer.root, friends: [link(A, MA1)], active: false });
    const closes = Array.from({ length: 64 }, (_, n) => item(closeOf(A, peer.root, roundOf(0x6000 + n))));
    for (const batch of [closes.slice(0, 32), closes.slice(32)]) {
      assert.ok((await one.handlers.get('push')({ peer: null, items: batch }, { caller: { plugin: 'friends' } })).results.every(outcome => outcome === 'stored'));
    }
    nodes.push(one);
  }
  const keyOf = machine => `tunnel\n${peers.find(peer => peer.machine === machine).root}\n${machine}`;
  const firstTwo = from => new Set(w.tunnels.slice(from, from + 2).map(one => keyOf(one.to)));
  // 第 1 轮：先进槽的两条记下续扫位置，后两条记满了不挤掉它们。
  let at = w.tunnels.length;
  await a1.sync.sync();
  const kept = new Set(a1.sync.resumeStates().keys());
  assert.deepEqual(kept, firstTwo(at));
  // 第 2 轮：记着续扫位置的两条排在最前面。
  at = w.tunnels.length;
  await a1.sync.sync();
  assert.deepEqual(firstTwo(at), kept);
  assert.ok(a1.sync.resumeStates().size <= 2);
  await a1.sync.sync();
  assert.equal(await closeCount(a1), 4 * 64);
  for (const [i, one] of nodes.entries()) {
    assert.ok((await one.heads()).some(head => head.lane === 'claim' && head.author === A && head.id === peers[i].root), `好友 ${i} 没收到 A 的 claim`);
  }
});

// 对方在末页 scan 与 fetch 之间把 claim 更新成更高版本：首轮 fetch 给 null，本轮从头重扫拿到新 Head 再拉，最终拉齐最新声明。
test('a replica that updates a claim between the last scan page and its fetch answers null; the round rescans and pulls the newer claim', async t => {
  const w = world(t);
  const [MA1, MA2] = ['a1', 'a2'].map(machineKey);
  let hang = true, armed = false;
  // A2 问别台一律挂起（它不会主动把事实推过来）；A1 第一次 fetch 之前，A2 本人把 B 的 claim 从 x 轮改到 y 轮。
  w.setRemoteGate(async (from, op) => {
    if (from.machine === MA2 || hang) return new Promise(() => {});
    if (armed && op === 'fetch') {
      armed = false;
      assert.deepEqual(await a2.push([claim(A, B, 2, Y)]), ['stored']);
    }
  });
  const a2 = await w.node({ space: 'S', machine: MA2, root: A, replicaTimeoutMs: 30, debounceMs: 3_600_000 });
  assert.deepEqual(await a2.push([claim(A, B, 1, X)]), ['stored']);
  const a1 = await w.node({ space: 'S', machine: MA1, root: A, replicaTimeoutMs: 30, debounceMs: 3_600_000 });
  await a1.sync.sync();
  hang = false;
  armed = true;
  a1.remotes.length = 0;
  await a1.sync.sync();
  assert.equal(armed, false);
  assert.deepEqual(a1.remotes.map(one => one.op), ['scan', 'fetch', 'scan', 'fetch']);
  assert.ok(await sameHeads(a1, a2), '两台三层 Head 一致');
  assert.ok((await a1.heads()).some(head => head.lane === 'claim' && head.id === B && head.version === 2));
});

test('a direct friend that updates its claim between the last scan page and the fetch makes the tunnel round rescan and pull the newer claim', async t => {
  const w = world(t);
  const [MA1, MB1] = ['a1', 'b1'].map(machineKey);
  const a1 = await w.node({ space: 'SA', machine: MA1, root: A, friends: [link(B, MB1)], active: false, debounceMs: 3_600_000 });
  const b1 = await w.node({ space: 'SB', machine: MB1, root: B, friends: [link(A, MA1)], active: false, debounceMs: 3_600_000 });
  assert.deepEqual(await b1.push([claim(B, A, 1, X, 'accept')]), ['stored']);
  // 第一页 scan 的应答转给 A1 之前，B1 本人把 claim 改到 y 轮。
  let armed = true;
  w.setGate(async text => {
    if (!armed || !text.includes('"heads"')) return;
    armed = false;
    assert.deepEqual(await b1.push([claim(B, A, 2, Y)]), ['stored']);
  });
  a1.setAccord({ active: true });
  await eventually(() => sameHeads(a1, b1), '两边 Head 一致');
  assert.ok((await a1.heads()).some(head => head.lane === 'claim' && head.author === B && head.version === 2));
  assert.deepEqual(w.tunnels.map(one => [one.from, one.ops]), [[MA1, ['scan', 'fetch', 'scan', 'fetch']]]);
});

// 宿主跨重启保留上次发布的 local 记录：再启动时没有状态目录、开库失败或登记失败，都要撤回它。
test('a restart without a state directory, with a database that will not open or with a failing registration retracts the local record kept from the last run', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'graph-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const kept = new Map();
  const host = ({ tunnel = true } = {}) => ({
    plugin: { id: 'friends' },
    error,
    handle: () => ({ dispose() {} }),
    serve: async () => ({ dispose() {} }),
    serveTunnel: async () => { if (!tunnel) throw error('forbidden', '清单没有声明这个隧道端点', { effects: 'none' }); return { dispose() {} }; },
    watch: async () => ({ dispose() {} }),
    put: async ({ kind, key: recordKey }, { spec }) => { kept.set(`${kind}/${recordKey}`, spec); return {}; },
    delete: async ({ kind, key: recordKey }) => { kept.delete(`${kind}/${recordKey}`); },
    openTunnel: async () => assert.fail('不该拨号'),
  });
  const accord = { type: 'MODIFIED', entry: { spec: { author: A }, status: { certificate: { key: machineKey('a1'), root: A, active: true }, friends: [] } } };
  const publishOnce = async () => {
    const sync = createGraphSync(host(), { dir, intervalMs: 3_600_000 });
    await sync.start();
    sync.onAccord(accord);
    await eventually(() => kept.has(`${GRAPH_SYNC}/local`), '发布了 local 记录');
    sync.stop();
  };
  const notADirectory = join(dir, 'file');
  writeFileSync(notADirectory, '');
  const restarts = {
    'no state directory': { options: {}, ok: true },
    'database does not open': { options: { dir: notADirectory } },
    'registration throws': { options: { dir }, host: { tunnel: false } },
  };
  for (const [name, { options, host: hostOptions, ok }] of Object.entries(restarts)) {
    await publishOnce();
    const sync = createGraphSync(host(hostOptions), { ...options, intervalMs: 3_600_000 });
    t.after(() => sync.stop());
    if (ok) await sync.start(); else await assert.rejects(sync.start(), name);
    sync.onAccord(accord);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(kept.has(`${GRAPH_SYNC}/local`), false, name);
  }
});

test('same-space dispatch finds an unbound holder but not a holder without a state directory', async t => {
  const w = world(t);
  const client = await w.node({ space: 'S', machine: machineKey('a1'), root: A });
  const query = node => client.coda.query({ kind: GRAPH_SYNC, id: `gs-${node.machine}` }, 'scan', { peer: null, cursor: null, limit: 1 });
  await assert.rejects(query(await w.node({ space: 'S', machine: machineKey('a2') })), { code: 'unavailable' });
  await assert.rejects(query(await w.node({ space: 'S', machine: machineKey('a3'), dir: false, root: A })), { code: 'not_found' });
  const readme = readFileSync(new URL('../../../plugins/friends/README.md', import.meta.url), 'utf8');
  assert.match(readme.split('## 好友事实同步')[1].split('## 已下线')[0], /没有状态目录.*撤回.*not_found/);
});

for (const dir of [false, true]) {
  test(`retraction retries after host recovery (${dir ? 'failed registration' : 'no state directory'})`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const path = mkdtempSync(join(tmpdir(), 'graph-sync-'));
    t.after(() => rmSync(path, { recursive: true, force: true }));
    let attempts = 0, kept = true;
    const sync = createGraphSync({
      handle: () => ({ dispose() {} }), serve: async () => ({}), watch: async () => ({}),
      serveTunnel: async () => { if (dir) throw error('forbidden'); return {}; },
      async delete() {
        if (++attempts === 1) throw error('service_unavailable');
        kept = false;
      },
    }, { dir: dir ? path : undefined, intervalMs: 10 });
    t.after(() => sync.stop());
    if (dir) await assert.rejects(sync.start(), { code: 'forbidden' }); else await sync.start();
    assert.equal(kept, true);
    t.mock.timers.tick(10);
    await Promise.resolve();
    assert.equal(kept, false);
    t.mock.timers.tick(20);
    assert.equal(attempts, 2);
  });
}

test('a stale directory cannot sync with a holder that changed its root', async t => {
  const w = world(t);
  const a = await w.node({ space: 'S', machine: machineKey('a1'), root: A, debounceMs: 3_600_000 });
  const holder = await w.node({ space: 'S', machine: machineKey('a2'), root: A, debounceMs: 3_600_000 });
  await Promise.all([a.sync.sync(), holder.sync.sync()]);
  holder.coda.put = async () => { throw error('service_unavailable'); };
  await a.push([claim(A, B, 1), claim(A, C, 1)]);
  a.remotes.length = 0;
  w.setRemoteGate((from, op) => { if (from === a && op === 'push') holder.setAccord({ root: B }); });
  await a.sync.sync();
  assert.deepEqual(await holder.heads(), []);
  await a.sync.sync();
  assert.deepEqual(a.remotes.map(one => one.op), ['scan', 'push', 'scan']);
  assert.ok(a.remotes.every(one => one.input.expectedRoot === A));
  const operations = manifest.contributes.protocols.find(one => one.name === GRAPH_SYNC).operations;
  const inputs = { scan: { cursor: null, limit: 1 }, fetch: { epoch: 'e'.repeat(32), heads: await a.heads() },
    push: { items: [item(claim(A, B, 2))] }, 'legacy-candidates': { after: null, limit: 1 } };
  for (const [op, fields] of Object.entries(inputs)) {
    const input = { ...fields, expectedRoot: A, peer: null };
    assert.equal(pointProblem(operations[op].input, input, 'input'), null);
    assert.throws(() => holder.handlers.get(op)(input, { caller: { plugin: 'friends' } }), { code: 'forbidden' });
  }
});

test('interrupted resume retries page three without duplicating the interleaved tombstone', async t => {
  const w = world(t);
  const remote = await w.node({ space: 'S', machine: machineKey('a2'), root: A, debounceMs: 3_600_000 });
  const local = await w.node({ space: 'S', machine: machineKey('a1'), root: A, debounceMs: 3_600_000, maxPositionPages: 2 });
  await Promise.all([remote.sync.sync(), local.sync.sync()]);
  await remote.push(Array.from({ length: 128 }, (_, i) => closeOf(A, B, roundOf(2 * i))));
  const extra = closeOf(A, B, roundOf(133));
  await local.push([extra]);
  let page = 0;
  w.setRemoteGate((from, op) => { if (op === 'scan' && ++page === 4) throw error('service_unavailable'); });
  for (let i = 0; i < 3; i++) await local.sync.sync();
  assert.deepEqual(local.remotes.filter(one => one.op === 'push').flatMap(one => one.input.items), [item(extra)]);
});

test('an oversized tunnel response closes the stream before writing any bytes', async t => {
  const machine = machineKey('b1');
  const a = await world(t).node({ space: 'SA', machine: machineKey('a1'), root: A, friends: [link(B, machine)], active: false });
  await a.push([claim(A, B, 1, X)]);
  const request = id => JSON.stringify(unsignedEnvelope('scan', { peer: null, cursor: null, limit: 32 }, id)) + '\n';
  const line = request('长'.repeat(Math.floor((MAX_FRAME - Buffer.byteLength(request(''))) / 3)));
  const send = async text => {
    let bytes = 0;
    const stream = new Duplex({ read() {}, write(chunk, encoding, done) { bytes += chunk.length; done(); } });
    stream.push(text);
    stream.push(null);
    await a.endpoint.handle({ author: B, machine, context: TUNNEL_CONTEXT }, stream, { signal: new AbortController().signal });
    return { bytes, stream };
  };
  const overhead = (await send(request('a'))).bytes - 1;
  assert.equal((await send(request('a'.repeat(MAX_FRAME - overhead)))).bytes, MAX_FRAME);
  const { bytes, stream } = await send(line);
  assert.equal(bytes, 0);
  assert.equal(stream.destroyed, true);
});

test('malformed tunnel replies stop the round before fetch or push', async t => {
  const w = world(t);
  const a = await w.node({ space: 'SA', machine: machineKey('a1'), root: A, debounceMs: 3_600_000 });
  await a.push([claim(A, B, 1)]);
  const [head] = await a.heads();
  const epoch = 'e'.repeat(32), page = { reset: false, epoch, heads: [], nextCursor: null };
  const peerClaim = claim(B, A, 1);
  const peerHead = { ...head, author: B, id: A, sig: peerClaim.sig };
  const ops = [];
  let respond;
  a.coda.openTunnel = async () => new Duplex({ read() {}, write(chunk, encoding, done) {
    const { id, op } = JSON.parse(chunk);
    ops.push(op);
    const answer = respond(op);
    this.push(JSON.stringify({ v: 1, id, ok: true, ...answer }) + '\n');
    done();
  } });
  respond = op => ({ result: op === 'scan' ? page : { results: ['known'] } });
  a.setAccord({ friends: [link(B, machineKey('b1'))] });
  await a.sync.sync();
  assert.ok(ops.includes('push'));
  for (const answer of [
    { result: { epoch, heads: [], nextCursor: null } }, { result: { ...page, epoch: 'not-an-epoch' } },
    { result: { ...page, heads: [{ ...head, sig: 'x' }] } }, { result: { ...page, heads: [head], nextCursor: '?' } },
    { result: { ...page, heads: Array.from({ length: 33 }, (_, i) => ({ ...head, id: key(i) })) } },
    { result: { reset: true, heads: [] } }, { result: page, error: {} },
  ]) {
    ops.length = 0;
    respond = () => answer;
    await a.sync.sync();
    assert.deepEqual(ops, ['scan']);
  }
  for (const result of [{ items: [item(peerClaim)] }, { reset: true, items: [] }, { reset: false, items: [{ ...item(peerClaim), extra: true }] }]) {
    ops.length = 0;
    respond = op => ({ result: op === 'scan' ? { ...page, heads: [peerHead] } : result });
    await a.sync.sync();
    assert.deepEqual(ops, ['scan', 'fetch']);
    assert.deepEqual(await a.heads(), [head]);
  }
});

test('partial rejection or an invalid push reply stops before the second batch', async t => {
  const w = world(t);
  const a = await w.node({ space: 'S', machine: machineKey('a1'), root: A, debounceMs: 3_600_000 });
  const b = await w.node({ space: 'S', machine: machineKey('a2'), root: A, debounceMs: 3_600_000 });
  await Promise.all([a.sync.sync(), b.sync.sync()]);
  await a.push(Array.from({ length: 36 }, (_, i) => closeOf(A, B, roundOf(i))));
  for (const outcome of ['out_of_scope', 'quota', 'bad_signature', 'unknown', null, 'known']) {
    const sizes = [];
    a.coda.call = async (target, op, { items }) => {
      sizes.push(items.length);
      const results = items.map(() => 'stored');
      if (outcome === null) results.pop(); else results[2] = outcome;
      return { results };
    };
    await a.sync.sync();
    assert.deepEqual(sizes, outcome === 'known' ? [32, 4] : [32], outcome);
  }
});

test('提供方入站只核当下本机锚、机证任期和涉及的封禁，删除后旧投影无效', async t => {
  const machine = machineKey('b1'), peer = machineKey('a1');
  const { sync } = await world(t).node({ space: 'B', machine });
  const local = { root: B, key: machine, cert: { from: 1, until: 10 } };
  const certificate = { root: B, key: machine, active: true, ...local.cert };
  const row = inviter(A, peer, { node: 'node:c', peerNode: 'c', scope: 'friends' });
  const entry = { spec: { author: B }, status: { certificate, friends: [row], blocked: [{ author: C }] } };
  const binding = { node: row.node, check: () => true };
  const allowed = supplied => sync.rounds.allowsIncoming(local, A, peer, supplied, binding);
  assert.equal(allowed(), false);
  sync.onAccord({ entry });
  assert.equal(allowed(), true);
  for (const patch of [{ key: peer }, { active: false }, { from: 2 }, { until: 11 }]) {
    sync.onAccord({ entry: { ...entry, status: { friends: [row], blocked: [], certificate: { ...certificate, ...patch } } } });
    assert.equal(allowed(), false);
  }
  sync.onAccord({ entry: { ...entry, status: { certificate, friends: [row], blocked: [{ author: peer }] } } });
  assert.equal(allowed(), false);
  sync.onAccord({ type: 'DELETED', entry });
  assert.equal(allowed(entry), false);
});

test('提供方入站只核当前来机的唯一通道，附加投影不能补缺或覆盖', async t => {
  const machine = machineKey('b1'), peer = machineKey('a1');
  const { sync } = await world(t).node({ space: 'B', machine });
  const local = { root: B, key: machine, cert: { from: 1, until: 10 } };
  const certificate = { root: B, key: machine, active: true, ...local.cert };
  const row = inviter(A, peer, { node: 'node:c', peerNode: 'c', scope: 'friends' });
  const entry = { spec: { author: B }, status: { certificate, friends: [row], blocked: [] } };
  const binding = { node: row.node, check: channel => channel.scope === row.scope };
  const allowed = supplied => sync.rounds.allowsIncoming(local, A, peer, supplied, binding);
  sync.onAccord({ entry });
  assert.equal(allowed(), true);
  for (const patch of [
    { blocked: [{ author: peer }] }, { certificate: { ...certificate, until: 11 } },
    { friends: [row, row] }, { friends: [{ ...row, bindingAuthor: C }] },
    { friends: [{ ...row, scope: 'other' }] }, { friends: [] },
  ]) {
    const changed = { ...entry, status: { ...entry.status, ...patch } };
    assert.equal(allowed(changed), false);
    sync.onAccord({ entry: changed });
    assert.equal(allowed(entry), false);
    sync.onAccord({ entry });
  }
  const sender = machineKey('d1');
  const denied = { ...entry, status: { ...entry.status, blocked: [{ author: sender }] } };
  sync.onAccord({ entry: denied });
  assert.equal(allowed(), true);
  binding.sender = sender;
  assert.equal(allowed(entry), false);
  sync.onAccord({ entry });
  assert.equal(allowed(denied), false);
  assert.equal(allowed(), true);
  sync.onAccord({ type: 'DELETED', entry });
  assert.equal(allowed(entry), false);
});

for (const role of ['init', 'accept']) test(`使用方签 ${role} 时两端指定绑定和持有机读到的轮次均按根方向重读同轮双签，任一方关轮均失效`, async t => {
  const w = world(t);
  const [ma, mb] = ['a1', 'b1'].map(machineKey);
  const base = { debounceMs: 3_600_000, active: false };
  const a = await w.node({ ...base, space: 'A', machine: ma, root: A, friends: [link(B, mb)] });
  const b = await w.node({ ...base, space: 'B', machine: mb, root: B, friends: [link(A, ma)] });
  const current = () => a.sync.receiverRounds.current(A, B, mb);
  const receiver = claim(A, B, 1, X, role);
  const provider = claim(B, A, 1, X, role === 'init' ? 'accept' : 'init');
  await a.push([receiver]);
  a.setAccord({ active: true });
  await a.sync.sync();
  assert.equal(current(), null);
  const bound = () => b.sync.providerRounds.current(B, A, ma);
  const hint = () => heldPair(b.sync, B, A);
  b.setAccord({ active: true });
  await b.sync.sync();
  assert.equal(hint(), null);
  assert.equal(bound(), null);
  await b.push([provider]);
  await b.sync.sync();
  await a.sync.sync();
  const first = current();
  const plain = a.sync.rounds.current(A, B, mb);
  assert.deepEqual(Object.keys(plain).sort(), ['roundId', 'signal']);
  assert.equal(first.signal, plain.signal);
  assert.deepEqual(first, { ...plain, closed: false, receiver, provider });
  assert.equal(a.sync.receiverRounds.current(A, B, ma), null);
  a.online = false;
  const pair = b.sync.rounds.current(B, A);
  assert.deepEqual(Object.keys(pair).sort(), ['roundId', 'signal']);
  assert.deepEqual(b.sync.receiverRounds.current(B, A), pair);
  assert.equal(b.sync.providerRounds.current(B, A), null);
  assert.equal(b.sync.providerRounds.current(B, A, mb), null);
  assert.equal(b.sync.providerRounds.current(A, B, ma), null);
  const incoming = bound();
  assert.equal(incoming.signal, b.sync.rounds.current(B, A, ma).signal);
  assert.notEqual(incoming.signal, pair.signal);
  assert.deepEqual(incoming, { roundId: X, signal: incoming.signal, closed: false, receiver, provider });
  const initial = hint();
  assert.deepEqual(initial, { ...pair, closed: false, provider, receiver });
  assert.equal(initial.signal, pair.signal);
  assert.equal(initial.signal.aborted, false);
  const renewed = signed({ ...provider, version: 2, body: { ...provider.body, endpoints: [{ root: B, machine: mb }] } });
  await b.push([renewed, claim(B, C, 1, Y)]);
  const local = bound();
  assert.equal(local.signal, incoming.signal);
  assert.deepEqual(local.provider, renewed);
  local.provider.body.endpoints.length = 0;
  local.receiver.sig = '';
  assert.deepEqual(bound(), { ...incoming, provider: renewed });
  const reread = hint();
  assert.equal(reread.signal, initial.signal);
  assert.deepEqual(reread.provider, renewed);
  reread.provider.body.endpoints.length = 0;
  reread.receiver.sig = '';
  assert.deepEqual(hint(), { ...pair, closed: false, provider: renewed, receiver });
  const updated = signed({ ...receiver, version: 2, body: { ...receiver.body, endpoints: [{ root: A, machine: ma }] } });
  await a.push([updated, claim(A, C, 1, Y)]);
  const next = current();
  assert.equal(next.signal, first.signal);
  assert.deepEqual(next.receiver, updated);
  next.receiver.body.endpoints.length = 0;
  next.provider.sig = '';
  assert.deepEqual(current(), { ...plain, closed: false, receiver: updated, provider });
  a.online = true;
  await b.sync.sync();
  assert.equal(hint().signal, initial.signal);
  assert.equal(initial.signal.aborted, false);
  assert.deepEqual(hint().receiver, updated);
  assert.equal(bound().signal, incoming.signal);
  assert.deepEqual(bound(), { ...incoming, provider: renewed, receiver: updated });
  if (role === 'init') await a.push([closeOf(A, B, X)]);
  else await b.push([closeOf(B, A, X)]);
  await b.sync.sync();
  assert.equal(initial.signal.aborted, true);
  assert.equal(incoming.signal.aborted, true);
  assert.equal(bound(), null);
  assert.equal(hint(), null);
  await a.sync.sync();
  assert.equal(first.signal.aborted, true);
  assert.equal(current(), null);
});

test('当前轮次只取本机锚与指定好友，提交、换根、解绑和停止同步废止旧操作', async t => {
  const w = world(t);
  const [ma, mb, mc] = ['a1', 'b1', 'c1'].map(machineKey);
  const friends = [link(B, mb), link(C, mc)];
  const base = { debounceMs: 3_600_000, active: false };
  const a = await w.node({ ...base, space: 'A', machine: ma, root: A, friends });
  const b = await w.node({ ...base, space: 'B', machine: mb, root: B, friends: [link(A, ma)] });
  const c = await w.node({ ...base, space: 'C', machine: mc, root: C, friends: [link(A, ma)] });
  const { rounds } = a.sync;
  const hint = () => heldPair(a.sync, A, B);
  const current = () => {
    const receiver = a.sync.receiverRounds.current(A, B, mb);
    const provider = a.sync.providerRounds.current(A, B, mb);
    if (receiver) assert.equal(provider.signal, receiver.signal);
    else assert.equal(provider, null);
    return receiver;
  };
  await a.push([claim(A, B, 1, X), claim(A, C, 1, Z)]);
  await b.push([claim(B, A, 1, Y, 'accept')]);
  await c.push([claim(C, A, 1, Z, 'accept')]);
  a.setAccord({ active: true });
  await a.sync.sync();
  assert.equal(current(), null);
  assert.equal(hint(), null);
  const other = rounds.current(A, C, mc);
  assert.equal(other.roundId, Z);
  await b.push([claim(B, A, 2, X, 'accept')]);
  await a.sync.sync();
  const first = current();
  assert.equal(first.roundId, X);
  assert.equal(rounds.current(B, A), null);
  assert.equal(rounds.current(A, B, mc), null);
  const pair = hint().signal;
  a.setAccord();
  assert.equal(current().signal, first.signal);
  assert.equal(rounds.current(A, B).signal, pair);
  await a.push([closeOf(A, B, Y), claim(A, C, 2, Z)]);
  assert.equal(current().signal, first.signal);
  assert.equal(rounds.current(A, B).signal, pair);
  assert.equal(first.signal.aborted, false);
  await a.push([claim(A, B, 2)]);
  assert.ok((await a.heads()).some(head => head.lane === 'reserve' && head.id === `${B}/${X}`));
  assert.equal(first.signal.aborted, true);
  assert.equal(pair.aborted, true);
  assert.equal(current(), null);
  assert.equal(hint(), null);
  await a.push([claim(A, B, 3, X)]);
  await a.sync.sync();
  const restored = current();
  assert.equal(restored.roundId, X);
  assert.equal(hint().provider.version, 3);
  assert.equal(pair.aborted, true);
  assert.equal(first.signal.aborted, true);
  await a.push([claim(A, B, 4, Z)]);
  assert.equal(restored.signal.aborted, true);
  await b.push([claim(B, A, 3, Z, 'accept')]);
  await a.sync.sync();
  const next = current();
  assert.equal(next.roundId, Z);
  const second = link(B, machineKey('b2'));
  a.setAccord({ friends: [...friends, second] });
  const sibling = rounds.current(A, B, second.machine).signal;
  const shared = rounds.current(A, B).signal;
  a.setAccord({ friends: [friends[1], second] });
  assert.equal(next.signal.aborted, true);
  assert.equal(current(), null);
  assert.equal(hint().signal, shared);
  a.setAccord({ friends: [...friends, second] });
  assert.equal(current().signal.aborted, false);
  assert.equal(next.signal.aborted, true);
  assert.equal(rounds.current(A, B, second.machine).signal, sibling);
  assert.equal(rounds.current(A, B).signal, shared);
  assert.equal(sibling.aborted, false);
  assert.equal(shared.aborted, false);
  a.setAccord({ friends: [friends[1]] });
  assert.equal(sibling.aborted, true);
  assert.equal(shared.aborted, true);
  assert.equal(rounds.current(A, C, mc).signal, other.signal);
  assert.equal(other.signal.aborted, false);
  b.online = false;
  a.setAccord({ friends });
  await a.sync.sync();
  assert.equal(current(), null);
  assert.equal(hint(), null);
  b.online = true;
  await a.sync.sync();
  const old = current(), identity = rounds.signal, oldHint = hint();
  a.setAccord({ root: D });
  assert.equal(old.signal.aborted, true);
  assert.equal(identity.aborted, true);
  assert.equal(oldHint.signal.aborted, true);
  assert.equal(other.signal.aborted, true);
  b.online = false;
  a.setAccord({ root: A });
  await a.sync.sync();
  assert.equal(current(), null);
  assert.equal(hint(), null);
  b.online = true;
  await a.sync.sync();
  const last = current();
  assert.equal(last.roundId, Z);
  assert.notEqual(hint().signal, oldHint.signal);
  assert.equal(oldHint.signal.aborted, true);
  assert.equal(old.signal.aborted, true);
  a.sync.stop();
  assert.equal(last.signal.aborted, true);
  assert.equal(current(), null);
  assert.equal(hint(), null);
});

for (const field of ['active', 'key', 'from', 'until']) {
  test(`同根本机证书变化 ${field} 废止旧轮次和网关候选，恢复后须重新对齐`, async t => {
    const w = world(t);
    const { receiver, provider, addresses: { b: record } } = locations;
    const { root, audience: key, iat } = receiver.query, { root: author, senderCert: { key: machine } } = provider.query;
    t.mock.method(Date, 'now', () => iat);
    const node = 'node:provider';
    const base = { debounceMs: 3_600_000, active: false };
    const c = await w.node({ ...base, space: 'C', root, machine: key, friends: [inviter(author, machine, { node })] });
    const b = await w.node({ ...base, space: 'B', root: author, machine, friends: [link(root, key)] });
    await c.push([access.manage.receiver]);
    await b.push([access.manage.provider]);
    const { from, until } = receiver.proof.cert;
    const cert = { root, key, active: true, from, until };
    const notify = certificate => c.sync.onAccord({ entry: { spec: { author: root }, status: { certificate, friends: c.friends } } });
    notify(cert);
    await c.sync.sync();
    b.setAccord({ active: true });
    await b.sync.sync();
    const providerRound = b.sync.rounds.current(author, root, key);
    const { rounds } = c.sync;
    const evidence = { local: { root, key, cert: receiver.proof.cert }, current: true, supported: true,
      peer: { author, rootAuthor: author, bindingAuthor: author, machine, channel: node, scope: locations.channel.scope, cert: provider.query.senderCert },
      signal: new AbortController().signal, version: record.version };
    const read = () => gatewayCandidate({ node, record }, evidence, rounds);
    const candidate = read();
    assert.equal(candidate.id, record.body.id);
    const hint = () => heldPair(c.sync, root, author);
    const bound = () => c.sync.providerRounds.current(root, author, machine);
    assert.equal(bound().signal, rounds.current(root, author, machine).signal);
    const signals = [rounds.signal, rounds.current(root, author, machine).signal, rounds.current(root, author).signal, candidate.signal];
    assert.equal(hint().signal, rounds.current(root, author).signal);
    assert.equal(providerRound.roundId, candidate.roundId);
    notify({ ...cert });
    assert.ok(signals.every(signal => !signal.aborted));
    b.online = false;
    const changes = { active: false, key: machineKey('a2'), from: from - 1, until: until + 1 };
    notify({ ...cert, [field]: changes[field] });
    assert.ok(signals.every(signal => signal.aborted));
    assert.equal(rounds.current(root, author), null);
    assert.equal(bound(), null);
    assert.equal(hint(), null);
    assert.equal(providerRound.signal.aborted, false);
    notify(cert);
    await c.sync.sync();
    assert.equal(rounds.current(root, author), null);
    assert.equal(bound(), null);
    assert.equal(hint(), null);
    assert.equal(rounds.current(root, author, machine), null);
    assert.throws(read, /forbidden/);
    b.online = true;
    await c.sync.sync();
    assert.equal(read().roundId, candidate.roundId);
    assert.equal(hint().roundId, candidate.roundId);
    assert.equal(bound().signal.aborted, false);
    assert.ok(signals.every(signal => signal.aborted));
    assert.equal(evidence.signal.aborted, false);
  });
}

test('直连首批已有双签仍须扫到末页，推送应答迟到不能跨根任期', t => latePush(t, { root: null }, { root: A }));
test('同根本机证书恢复后才收到旧推送确认，不能沿用旧对齐', t => latePush(t, { active: false }, { active: true }));

async function latePush(t, lost, restored) {
  const w = world(t);
  const [ma, mb] = ['a1', 'b1'].map(machineKey);
  const base = { debounceMs: 3_600_000, active: false };
  const a = await w.node({ ...base, space: 'A', machine: ma, root: A, friends: [link(B, mb)], maxPositionPages: 1 });
  const b = await w.node({ ...base, space: 'B', machine: mb, root: B, friends: [link(A, ma)] });
  const current = () => a.sync.rounds.current(A, B);
  await a.push([claim(A, B, 1, X)]);
  await b.push([claim(B, A, 1, X, 'accept'), ...Array.from({ length: 32 }, (_, i) => closeOf(B, A, roundOf(0x3000 + i)))]);
  a.setAccord({ active: true });
  await eventually(() => a.sync.resumeStates().size, '第一页已提交');
  assert.equal(foldFriendPair(await a.facts(), A, B).state, 'active');
  assert.equal(current(), null);
  assert.equal(a.sync.receiverRounds.current(A, B, mb), null);
  assert.equal(heldPair(a.sync, A, B), null);
  assert.equal(a.sync.providerRounds.current(A, B, mb), null);
  const reached = Promise.withResolvers(), release = Promise.withResolvers();
  w.setHonorSignal(false);
  w.setGate(text => {
    if (text.includes('"results"')) {
      reached.resolve();
      return release.promise;
    }
  });
  const pending = a.sync.sync();
  await reached.promise;
  assert.equal(current(), null);
  b.online = false;
  a.setAccord(lost);
  a.setAccord(restored);
  release.resolve();
  await pending;
  assert.equal(current(), null);
  assert.equal(a.sync.receiverRounds.current(A, B, mb), null);
  assert.equal(heldPair(a.sync, A, B), null);
  assert.equal(a.sync.providerRounds.current(A, B, mb), null);
  b.online = true;
  await a.sync.sync();
  assert.equal(current(), null);
  await a.sync.sync();
  const ready = current();
  assert.equal(ready.roundId, X);
  await b.push([closeOf(B, A, X)]);
  await a.sync.sync();
  await a.sync.sync(); // 关轮在第二页。
  assert.equal(ready.signal.aborted, true);
  assert.equal(current(), null);
}

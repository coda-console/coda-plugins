// 好友事实同步 friends/graph-sync@1（lib/graph-sync.mjs）：原生客户端的具名服务 graph-sync、存量 joinLink 好友的待补签候选、
// 同空间多台之间的协议对齐，以及跨空间直连好友的单跳隧道对齐与范围隔离。宿主是内存里的假宿主：同空间的记录与协议调用按空间分隔，
// 隧道是两对 node:stream duplexPair 之间的中继（服务端须用 iterator({ destroyOnReturn: false }) 读完再写回），中继记下每条隧道上的请求，
// 也能按测试的需要扣住应答（gate）。
import assert from 'node:assert/strict';
import { createPrivateKey, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, duplexPair } from 'node:stream';
import { test } from 'node:test';
import { foldFriendPair, signingBytes } from '../../../plugins/friends/lib/friend-graph.mjs';
import { GRAPH_SYNC, MAX_FRAME, TUNNEL_CONTEXT, createGraphSync } from '../../../plugins/friends/lib/graph-sync.mjs';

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
const link = (author, machine, more = {}) => ({ mode: 'link', bound: true, author, machine, node: `node-${machine.slice(8, 12)}`, linkId: `link-${machine.slice(8, 12)}`, ...more });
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
  // 隧道中继上扣住应答：gate(text) 返回 Promise 时等它再转给拨号方。honorSignal 为 false 时宿主不理拨号方的 signal
  // （模拟应答与中止赛跑、应答先到），只剩插件自己在 await 之后的核验挡着。
  let gate = null, honorSignal = true;
  const viewOf = (record, machine) => ({ ...structuredClone(record), local: record.owner === machine });
  const reachable = (watcher, record) => watcher.node.space === record.space && watcher.node.online && nodes.get(record.owner).online;
  const notify = (record, type) => { for (const w of watchers) if (reachable(w, record)) w.cb({ type, id: record.id, entry: viewOf(record, w.node.machine) }); };

  async function remote(from, target, op, input) {
    from.calls.push([target.kind, op]);
    const record = records.get(target.id), holder = nodes.get(record?.owner);
    if (!record || record.space !== from.space || !from.online || !holder.online) throw error('service_unavailable', '连不上', { effects: 'none' });
    return structuredClone(await holder.handlers.get(op)(structuredClone(input), { caller: { plugin: 'friends', machine: from.machine } }));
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
    return open(target, { author: from.root, machine: from.machine, context }, signal);
  }

  async function node({ space, machine, root = null, friends = [], active = true, dir = true, online = true, debounceMs = 5 }) {
    const self = { space, machine, root, friends, active, online, handlers: new Map(), service: null, endpoint: null, calls: [] };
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
      async watch(kind, cb) {
        assert.equal(kind, GRAPH_SYNC);
        const w = { node: self, cb };
        watchers.add(w);
        for (const record of records.values()) if (reachable(w, record)) cb({ type: 'ADDED', id: record.id, entry: viewOf(record, machine) });
        return { dispose: () => watchers.delete(w) };
      },
      query: (target, op, input) => remote(self, target, op, input),
      call: (target, op, input) => remote(self, target, op, input),
      openTunnel: options => dial(self, options),
    };
    const path = dir ? mkdtempSync(join(tmpdir(), 'graph-sync-')) : undefined;
    const sync = createGraphSync(coda, { dir: path, debounceMs, intervalMs: 3_600_000 });
    t.after(() => { sync.stop(); if (path) rmSync(path, { recursive: true, force: true }); });
    nodes.set(machine, self);
    Object.assign(self, { coda, sync });
    // 本机 Accord 记录变了（网关转来的事件）：patch 改 root、friends、active。
    self.setAccord = (patch = {}) => {
      Object.assign(self, patch);
      sync.onAccord({ type: 'MODIFIED', entry: { spec: { author: self.root },
        status: { certificate: self.root ? { root: self.root, active: self.active } : null, friends: self.friends } } });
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

test('legacy-candidates projects bound joinLink friends per root, pages by peerRoot, and never writes or signs', async t => {
  const w = world(t);
  const [MB1, MB2, MC1, MD1] = ['b1', 'b2', 'c1', 'd1'].map(machineKey);
  const friends = [
    link(B, MB1, { node: 'n1', linkId: 'l1' }),
    link(B, MB2, { node: 'n0', linkId: 'l2' }),
    link(B, MB1, { node: 'n1', linkId: 'l1' }),
    link(machineKey('cc'), MC1, { bindingAuthor: C, node: 'n3', linkId: 'l3' }),
    link(D, MD1, { bound: false }),
    link(D, MD1, { conflict: true }),
    link(A, machineKey('a9')),
    link(key(0xe), machineKey('e1'), { node: '' }),
    link(key(0xf), machineKey('f1'), { linkId: undefined }),
    link(key(0x10), 'not-a-key'),
    { ...link(key(0x11), machineKey('11')), mode: 'join' },
  ];
  const a1 = await w.node({ space: 'S', machine: machineKey('a1'), root: A, friends });
  const expected = {
    [B]: { selfRoot: A, peerRoot: B, links: [{ node: 'n0', linkId: 'l2', machine: MB2 }, { node: 'n1', linkId: 'l1', machine: MB1 }] },
    [C]: { selfRoot: A, peerRoot: C, links: [{ node: 'n3', linkId: 'l3', machine: MC1 }] },
  };
  const order = [B, C].sort();
  assert.deepEqual((await a1.native('legacy-candidates', { peer: null, after: null, limit: 32 })).result, { candidates: order.map(root => expected[root]), nextAfter: null });
  const first = (await a1.native('legacy-candidates', { peer: null, after: null, limit: 1 })).result;
  assert.deepEqual(first, { candidates: [expected[order[0]]], nextAfter: order[0] });
  assert.deepEqual((await a1.native('legacy-candidates', { peer: null, after: first.nextAfter, limit: 1 })).result, { candidates: [expected[order[1]]], nextAfter: null });
  assert.deepEqual((await a1.native('legacy-candidates', { peer: null, after: order[1], limit: 1 })).result, { candidates: [], nextAfter: null });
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
  assert.deepEqual(w.tunnels.map(one => [one.from, one.ops]), [[MA1, [...Array(11).fill('scan'), ...Array(11).fill('fetch'), 'push']]]);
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

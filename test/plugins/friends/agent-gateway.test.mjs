// 好友借给本机的 Agent 的借用端（lib/agent-gateway.mjs），连着出借端（lib/agent-lending.mjs）整段跑：持有机 H 把 Claude 借给好友机器 B、C，D 也是 H 的好友但没受授。
// 每台各一个测试宿主、各一个真实的社交网关（签名、撤回、翻页读取都经它）；Accord 是几台共用的替身网络：发布按（作者, kind, id）存最新一版，
// 读的时候给出全部记录连同受众（不替读的一方筛受众，筛选由被测代码做）。好友流（coda/accord@1 的 friend）的替身按后缀里的通道找到那台，
// 以宿主核过的好友身份（ctx.caller.friend）开那台记录的流，拒绝照它的码抛回；H 上 Coda 出借端那一半（lend 下开 coda/agent@1 的六条流、forget）是替身。
// 本机组件调用时宿主给的 caller（查询 `{ machine, parent: 网关记录 }`、开流 `{ machine }`）是照 Coda 主仓 protocols/calls.mjs 的拼法手写的，
// 后端真实怎样拼、会话配置组件怎样读目录与开流，只能在主仓验。
import { TEST_OWNER, createMockCoda } from '../../helpers/mock-coda.mjs';
import { ZYV, titleOf } from '../../helpers/accord-keys.mjs';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { AGENT_GATEWAY_PROTOCOL } from '@coda-console/protocol/protocol';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { test } from 'node:test';
import { GATEWAY, MAX_TARGETS, createAgentGateway, targetId } from '../../../plugins/friends/lib/agent-gateway.mjs';
import { AGENT, BRIDGE, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
import { createGateway } from '../../../plugins/friends/lib/gateway.mjs';
import { KIND_AGENTS, agentsRecord } from '../../../plugins/friends/lib/rpc-format.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';
import { ADAPTER, frameOf, replay } from '../../../plugins/friends/lib/workspace-transfer.mjs';
import { WorkspaceCache } from '../../../plugins/friends/lib/workspace-cache.mjs';
import { IncomingWorkspaceRelay } from '../../../plugins/friends/lib/workspace-relay-in.mjs';
import { apply, baseline, decode, digestOf, packageFor } from '../../../plugins/friends/agent-workspace/directory-mirror.mjs';
import { rememberOrigin } from '../../../plugins/friends/agent-workspace/relay-origin.mjs';
import { fileResponse, pushedBody, ranged } from './agent-streams.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
const ACCORD = 'coda/accord@1';
const key = c => `ed25519:${c.repeat(64)}`;
// 各台的机器钥匙；H 绑了个人身份 ZYV（好友表里它的作者），另几台没绑，作者就是机器钥匙。
const H = key('a'), B = key('b'), C = key('c'), D = key('d'), STRANGER = key('9');
const CLAUDE = 'agent-claude', AGY = 'agent-antigravity';
const PARTICIPANT = '11111111-1111-4111-8111-111111111111', CONNECTION = '22222222-2222-4222-8222-222222222222', TURN = '33333333-3333-4333-8333-333333333333';
const NOWHERE = '55555555-5555-4555-8555-555555555555';
const SCOPE = 'coda-tailnet/https://controlplane.tailscale.com';
const claudeSpec = () => ({ agent: 'claude-sdk', title: 'Claude', plugin: 'claude', defaultModel: 'opus', models: [{ id: 'opus', name: 'Opus', efforts: [], options: [] }], modes: [{ id: 'default' }], tiers: null });
const antigravitySpec = () => ({ agent: 'antigravity', title: 'Antigravity', plugin: 'antigravity', defaultModel: 'gemini', models: [{ id: 'gemini', name: 'Gemini', efforts: [], options: [] }], modes: [{ id: 'default' }, { id: 'auto' }], tiers: null });
const fail = (code, message, effects = 'none') => Object.assign(new Error(message), { code, effects });
const until = async (check, what = '条件') => {
  for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error(`等不到：${what}`);
};
const read = async reader => new TextDecoder().decode((await reader.read()).value);
// 各台好友表里的一项：`node` 是通道身份，`peerNode` 是好友详情里那条连接的名字。
const friendOf = (machine, { author = machine, node, peerNode, bound = true } = {}) => ({ node, mode: 'node', scope: SCOPE, author: bound ? author : null, bound, machine: bound ? machine : null, certified: author !== machine, ...(peerNode ? { peerNode } : {}) });

// 一台后端的记录流入口（照 test/plugins/git/helpers.mjs 的 gateway）：真实的 HTTP 服务，`/<流名>?<参数>` 交给测试宿主上 `ref` 那条记录的流，
// 以 `caller` 来访，照它的应答（状态、头、正文）回；开流前的拒绝回 JSON 错误，带 x-test-error。`seen` 记下每个请求行的 URL。
const STATUS = { invalid_input: 400, forbidden: 403, not_found: 404, conflict: 409 };
const answer = async (res, response) => {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) await pipeline(Readable.fromWeb(response.body), res); else res.end();
};
async function serveStreams(t, host, ref, caller) {
  const seen = [];
  const server = createServer(async (req, res) => {
    seen.push(req.url);
    const at = req.url.indexOf('?'), gone = new AbortController();
    res.once('close', () => gone.abort());
    try {
      const response = await host.stream(ref, req.url.slice(1, at), new Request(`http://stream${req.url.slice(at)}`, { method: req.method, headers: req.headers, signal: gone.signal,
        ...(req.method === 'GET' ? {} : { body: Readable.toWeb(req), duplex: 'half' }) }), { caller });
      await answer(res, response);
    } catch (error) {
      if (res.headersSent) return void res.destroy();
      res.writeHead(STATUS[error.code] ?? 500, { 'content-type': 'application/json', 'x-test-error': '1' });
      res.end(JSON.stringify({ error: { code: error.code, message: error.message } }));
    }
  });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { base: `http://127.0.0.1:${server.address().port}`, seen };
}
// 经真实 HTTP 开一条流：拒绝（x-test-error）照它的码抛出，同 coda.openStream 开流前的拒绝。
async function fetchStream(url, { body, headers, signal } = {}) {
  const response = await fetch(url, { method: body === undefined ? 'GET' : 'POST', headers, signal, ...(body === undefined ? {} : { body, duplex: 'half' }) });
  if (response.headers.get('x-test-error')) { const { error } = await response.json(); throw fail(error.code, error.message); }
  return response;
}

// 几台共用的 Accord：records 是全部已发布的记录（撤回的删掉）；channels 是通道身份 → 那台的测试宿主（好友流按它找）。
function network() {
  return { records: [], channels: new Map() };
}
// 一台的 Accord 替身：本机作者 `me`（没绑个人身份，机器钥匙就是它），好友表 `friends`；本机的发布写进网络，读给出网络里的全部。
function accordOf(net, me, friends) {
  const fake = { friends, listeners: new Set() };
  const entry = () => ({ kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true, spec: { author: me }, status: { friends: structuredClone(fake.friends), certificate: null } });
  Object.assign(fake, {
    get: async () => entry(),
    query: async (ref, operation, input) => {
      assert.deepEqual([ref.kind, operation], [ACCORD, 'records']);
      const rows = net.records.filter(r => r.kind === input.kind && (input.author === undefined || r.author === input.author) && (input.id === undefined || r.id === input.id));
      return { records: structuredClone(rows.map(({ audience, ...rest }) => ({ ...rest, local: rest.author === me, ...(input.includeAudience ? { audience } : {}) }))), truncated: false };
    },
    call: async (ref, operation, input) => {
      assert.deepEqual([ref.kind, operation, input.signer, input.expectAuthor], [ACCORD, 'publish', 'machine', me]);
      const at = net.records.findIndex(r => r.author === me && r.kind === input.kind && r.id === input.id), version = (at < 0 ? 0 : net.records[at].version) + 1;
      if (at >= 0) net.records.splice(at, 1);
      if (input.audience.length) net.records.push({ author: me, kind: input.kind, id: input.id, version, body: structuredClone(input.body), audience: [...input.audience] });
      return { author: me, kind: input.kind, id: input.id, version, audience: input.audience };
    },
    watch: async (_kind, listener) => {
      fake.listeners.add(listener);
      await listener({ type: 'ADDED', id: 'local', entry: entry() });
      return { dispose: () => fake.listeners.delete(listener) };
    },
    // 好友表变了（互认、拉黑、移除）：告诉监听。
    setFriends(next) {
      fake.friends = next;
      for (const listener of fake.listeners) listener({ type: 'MODIFIED', id: 'local', entry: entry() });
    },
  });
  return fake;
}

async function tempDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'friends-agent-gateway-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// 持有机 H：真实的出借端，Coda 出借端那一半是替身（开流记下记录、流名、参数、请求体、带了的 Range；read 形状的响应体由测试推送；
// `respond` 给了就由它给出应答，拿到开流的参数，请求体由它读）。
async function holder(t, net, relay = null) {
  const dir = await tempDir(t), store = createRpcStore(dir);
  const accord = accordOf(net, H, [friendOf(B, { node: 'node:nb' }), friendOf(C, { node: 'node:nc' }), friendOf(D, { node: 'node:nd' })]);
  const lend = { opened: [], refuse: null, forgetError: null };
  const host = createMockCoda({ plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols } });
  const agents = new Map([[CLAUDE, { kind: AGENT, id: CLAUDE, owner: TEST_OWNER, location: 'local', plugin: 'coda', local: true, spec: claudeSpec(), status: {}, version: '1' }],
    [AGY, { kind: AGENT, id: AGY, owner: TEST_OWNER, location: 'local', plugin: 'coda', local: true, spec: antigravitySpec(), status: {}, version: '1' }]]);
  const coda = { ...host.coda,
    get: async ref => {
      if (ref.kind === ACCORD) return accord.get();
      if (ref.kind !== AGENT) return host.coda.get(ref);
      if (!agents.has(ref.id)) throw fail('not_found', `没有记录 ${AGENT}/${ref.id}`);
      return structuredClone(agents.get(ref.id));
    },
    list: async (kind, filter) => (kind === AGENT ? [...agents.values()].map(one => structuredClone(one)) : host.coda.list(kind, filter)),
    query: accord.query,
    call: async (ref, operation, input) => {
      if (ref.kind === ACCORD) return accord.call(ref, operation, input);
      assert.deepEqual([ref.kind, operation], [AGENT, 'forget']);
      if (lend.forgetError) throw lend.forgetError;
      return {};
    },
    watch: async (kind, listener, options) => (kind === ACCORD ? accord.watch(kind, listener) : kind === AGENT ? { dispose() {} } : host.coda.watch(kind, listener, options)),
    openStream: async (ref, name, { search, body, headers, signal } = {}) => {
      const call = { ref: structuredClone(ref), name, params: Object.fromEntries(new URLSearchParams(search)), contentType: headers?.['content-type'],
        ...(headers?.range ? { range: headers.range } : {}) };
      lend.opened.push(call);
      if (lend.refuse) throw lend.refuse;
      signal?.addEventListener('abort', () => { call.aborted = true; }, { once: true });
      if (lend.respond) return lend.respond(call, { search, body, headers, signal });
      if (body !== undefined) { call.body = await new Response(body).text(); return new Response(null, { status: 204 }); }
      let controller;
      const stream = new ReadableStream({ start(c) { controller = c; }, cancel() { call.canceled = true; } });
      Object.assign(call, { push: text => controller.enqueue(new TextEncoder().encode(text)), close: () => controller.close(), fail: e => controller.error(e) });
      return new Response(stream, { status: 200, headers: { 'content-type': name === 'acp-out' ? 'application/x-ndjson' : 'application/octet-stream' } });
    } };
  const gw = createGateway(coda, dir);
  await gw.start();
  const workspace = relay ? new IncomingWorkspaceRelay(new WorkspaceCache(dir), relay) : null;
  const lending = createLending(coda, { store, signRpc: gw.signRpc, retractRpc: gw.retractRpc, onAccord: gw.onAccord, onError: () => {}, platform: 'darwin', workspace });
  t.after(async () => { lending.stop(); gw.stop(); await host.close(); });
  await lending.start();
  const [bridge] = await host.coda.list(BRIDGE, { scope: 'local' });
  // H 的节点经它的通道身份可拨：来访者是哪台，宿主核过的身份就是哪台。
  net.channels.set('node:nh', { host, machine: H });
  return { host, lending, lend, bridge, accord, self: lending.self, agents, workspace };
}

// 借用的一台 `me`：真实的社交网关与借用端网关；它的好友流开到网络里对应通道那台，以宿主核过的好友身份进去（那台给了 `base` 的，经真实 HTTP 到它）。
// `friends`：这台的好友表。
async function borrower(t, net, me, friends, adapter = null, { adapterConfigured = true } = {}) {
  const accord = accordOf(net, me, friends), opened = [];
  const host = createMockCoda({ plugin: { id: 'friends', state: null, protocols: manifest.contributes.protocols }, protocols: [AGENT_GATEWAY_PROTOCOL] });
  const coda = { ...host.coda, get: async ref => (ref.kind === ACCORD ? accord.get() : host.coda.get(ref)), query: accord.query, call: accord.call,
    list: async (kind, options) => kind === ADAPTER && adapter ? [{ id: 'adapter', local: true, status: { available: adapterConfigured } }] : host.coda.list(kind, options),
    watch: async (kind, listener, options) => (kind === ACCORD ? accord.watch(kind, listener) : host.coda.watch(kind, listener, options)),
    openStream: async (ref, name, { suffix, search, body, headers, signal }) => {
      if (ref.kind === ADAPTER && adapter) return adapter(name, body, signal, headers);
      assert.deepEqual([ref, name], [{ kind: ACCORD, id: 'local' }, 'friend']);
      const [channel, scope, kind, id, streams, stream] = suffix.slice(1).split('/').map(decodeURIComponent);
      opened.push({ channel, scope, kind, id, stream, params: Object.fromEntries(new URLSearchParams(search)), contentType: headers?.['content-type'], ...(headers?.range ? { range: headers.range } : {}) });
      assert.equal(streams, 'streams');
      const peer = net.channels.get(channel);
      if (!peer || scope !== SCOPE) throw fail('not_found', '没有此刻绑定着的这位好友');
      if (peer.base) return fetchStream(`${peer.base}/${stream}${search}`, { body, headers, signal });
      return peer.host.stream({ kind, id }, stream, new Request(`http://stream${search}`, { method: body ? 'POST' : 'GET', signal, headers, ...(body ? { body, duplex: 'half' } : {}) }),
        { caller: { friend: { author: me, machine: me, bindingAuthor: me, channel: `node:${me}`, scope: SCOPE } } });
    } };
  const gw = createGateway(coda, null), logs = [];
  await gw.start();
  const gateway = createAgentGateway(coda, { pages: gw.pages, onAccord: gw.onAccord, pollMs: 10, log: text => logs.push(text) });
  t.after(async () => { gateway.stop(); gw.stop(); await host.close(); });
  await gateway.start();
  const record = async () => (await host.coda.list(GATEWAY, { scope: 'local' }))[0];
  const { id } = await record();
  // 本机 Coda 的会话配置组件：查询带本网关记录作 parent，开流什么也不带（宿主补上本机 ID）。
  const LOCAL_QUERY = { machine: TEST_OWNER, parent: { kind: GATEWAY, id } }, LOCAL_STREAM = { machine: TEST_OWNER };
  const catalog = (caller = LOCAL_QUERY) => host.call({ kind: GATEWAY, id }, 'catalog', {}, { caller });
  const open = (name, params, { body, signal, caller = LOCAL_STREAM, headers = {} } = {}) => host.stream({ kind: GATEWAY, id }, name,
    new Request(`http://stream?${new URLSearchParams(params)}`, { method: body === undefined ? 'GET' : 'POST', signal,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/x-ndjson' }), ...headers }, ...(body === undefined ? {} : { body, duplex: 'half' }) }), { caller });
  return { host, coda, accord, gateway, opened, logs, id, record, catalog, open, LOCAL_QUERY, LOCAL_STREAM };
}

// H 与 B、C、D 互为好友；H 在 B、C 的好友表里是绑了个人身份 ZYV 的「studio」。
async function setup(t) {
  const net = network(), h = await holder(t, net);
  const fromH = friendOf(H, { author: ZYV, node: 'node:nh', peerNode: 'studio' });
  const [b, c, d] = await Promise.all([B, C, D].map(me => borrower(t, net, me, [fromH])));
  return { net, h, b, c, d, fromH };
}
const targetsOf = async side => (await side.catalog()).targets;

test('52 MiB Claude workspace travels as one encrypted object, restores from cache, applies a delta and clears on revoke', { timeout: 60_000 }, async t => {
  const objects = new Map(), logs = [], sent = [], fetched = [], net = network();
  const origin = 'https://release-assets.githubusercontent.com';
  const h = await holder(t, net, { log: line => logs.push(line), fetchFile: async url => {
    fetched.push(url.pathname);
    return new Response(objects.get(url.pathname.slice(1)));
  } });
  const b = await borrower(t, net, B, [friendOf(H, { node: 'node:nh' })], async (operation, body, _signal, headers) => {
    if (operation === 'drop') {
      objects.delete(JSON.parse(body).id);
      return new Response(null, { status: 204 });
    }
    assert.equal(operation, 'put');
    assert.equal(headers['x-coda-workspace-repository'], 'project/private');
    const id = randomUUID();
    sent.push(body.length);
    objects.set(id, body);
    assert.throws(() => decode(Buffer.from(body).toString()));
    return Response.json({ id, url: origin + '/' + id });
  }, { adapterConfigured: false });
  const source = await tempDir(t), size = 52 * 1024 * 1024, count = 2320;
  for (let i = 0; i < count; i += 20) {
    const d = join(source, 'files-' + i);
    await mkdir(d);
    await Promise.all(Array.from({ length: 20 }, (_, j) => {
      const length = Math.floor(size / count) + (i + j < size % count ? 1 : 0);
      return writeFile(join(d, 'item-' + j), j % 2 ? Buffer.alloc(length, j) : randomBytes(length));
    }));
  }
  await writeFile(join(source, '.env'), 'must not reach the mirror');
  const { grant } = await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1, 'directory reached borrower');
  const target = (await targetsOf(b))[0].id, project = '1'.repeat(64);
  const trial = async () => {
    const work = await tempDir(t), connection = randomUUID(), stop = new AbortController();
    let channel, current;
    h.lend.respond = async (call, { body }) => {
      if (call.name === 'acp-out') return new Response(new ReadableStream({ start(out) { channel = out; } }));
      assert.equal(call.name, 'acp-in');
      const frame = frameOf(await new Response(body).text());
      if (frame.type === 'request') current = [];
      if (frame.type === 'files') current.push(Buffer.from(frame.bytes, 'base64'));
      if (frame.type === 'ready') {
        const plain = Buffer.concat(current).toString();
        assert.equal(plain.includes('project/private'), false);
        assert.equal(Object.hasOwn(JSON.parse(plain), 'relayOrigin'), false);
        assert.equal(apply(work, decode(plain), []).applied, true);
        channel.enqueue(Buffer.from(JSON.stringify({ method: 'coda/shell', codaShell: { type: 'end', id: frame.id } }) + '\n'));
      }
      return new Response(null, { status: 204 });
    };
    const out = await b.open('acp-out', { target, participant: PARTICIPANT, connection }, { signal: stop.signal });
    const reader = out.body.getReader();
    const ack = reader.read();
    const relayOrigin = rememberOrigin(await tempDir(t), project, 'project/private');
    assert.ok(relayOrigin);
    const text = packageFor(source, []).slice(0, -1) + `,"relayProject":"${project}","relayOrigin":"${relayOrigin}"}`;
    await replay(line => b.open('acp-in', { target, connection }, { body: line, signal: stop.signal }), randomUUID(), text, stop.signal);
    assert.equal(frameOf(Buffer.from((await ack).value)).type, 'end');
    assert.equal(digestOf(baseline(work)), digestOf(baseline(source)));
    assert.equal(h.workspace.cache.get(grant, project).version, digestOf(baseline(source)));
    await reader.cancel();
    stop.abort();
  };
  await trial();
  assert.equal(sent.length, 1);
  assert.equal(fetched.length, 1);
  assert.ok(sent[0] < size);
  await until(() => objects.size === 0, 'ciphertext cleanup');
  const before = b.opened.length;
  await trial();
  assert.equal(sent.length, 1);
  assert.equal(fetched.length, 1);
  assert.ok(!b.opened.slice(before).some(call => call.stream === 'acp-in'), 'no data frames on the friend network when cached');
  await writeFile(join(source, 'files-0', 'item-0'), 'single small delta');
  await trial();
  assert.equal(sent.length, 1, 'the small update stayed on the friend connection');
  assert.equal(fetched.length, 1);
  assert.equal(logs.filter(line => line.includes('镜像已确认')).length, 3);
  const openBridge = (friend, action) => h.host.stream({ kind: BRIDGE, id: h.bridge.id }, 'workspace-relay',
    new Request(`http://stream?grant=${grant}&connection=${randomUUID()}`, { method: 'POST', body: JSON.stringify(action) }),
    { caller: { friend: { machine: friend } } });
  await assert.rejects(openBridge(D, { phase: 'hello' }), { code: 'forbidden' });
  await h.self['agents.revoke']({ grant });
  assert.equal(h.workspace.cache.get(grant, project), null);
  await assert.rejects(openBridge(B, { phase: 'hello' }), { code: 'forbidden' });
});

test('an older Claude lender gets direct mirror frames without the local repository candidate', async t => {
  const net = network(), h = await holder(t, net);
  const b = await borrower(t, net, B, [friendOf(H, { node: 'node:nh' })], () => assert.fail('old peers must not call an adapter'));
  await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1, 'directory reached borrower');
  const target = (await targetsOf(b))[0].id, connection = randomUUID();
  const out = await b.open('acp-out', { target, participant: PARTICIPANT, connection });
  const abort = new AbortController();
  const project = '1'.repeat(64);
  const relayOrigin = rememberOrigin(await tempDir(t), project, 'project/private');
  assert.ok(relayOrigin);
  const text = JSON.stringify({ relayProject: project, relayOrigin });
  await replay(line => b.open('acp-in', { target, connection }, { body: line, signal: abort.signal }), randomUUID(),
    text, abort.signal);
  assert.deepEqual(h.lend.opened.map(call => call.name), ['acp-out', 'acp-in', 'acp-in', 'acp-in']);
  assert.deepEqual(h.lend.opened.slice(1).map(call => frameOf(call.body).type), ['request', 'files', 'ready']);
  assert.deepEqual(JSON.parse(Buffer.from(frameOf(h.lend.opened[2].body).bytes, 'base64')), { relayProject: project });
  await out.body.cancel();
});

test('unavailable GitHub routing falls back directly and keeps the candidate on the borrower', async t => {
  const workspace = await tempDir(t), project = '2'.repeat(64);
  await writeFile(join(workspace, 'file'), Buffer.alloc(4 * 1024 * 1024, 42));
  const change = packageFor(workspace, []);
  for (const status of [null, 422, 503]) {
    const net = network(), h = await holder(t, net, { fetchFile: () => assert.fail('direct fallback never downloads') });
    let puts = 0;
    const b = await borrower(t, net, B, [friendOf(H, { node: 'node:nh' })], status ? (operation, _body, _signal, headers) => {
      puts++;
      assert.equal(operation, 'put');
      assert.equal(headers['x-coda-workspace-repository'], 'project/private');
      return new Response(null, { status });
    } : null, { adapterConfigured: false });
    await h.self['agents.grant']({ machine: B, agent: CLAUDE });
    await until(async () => (await targetsOf(b)).length === 1, 'directory reached borrower');
    const target = (await targetsOf(b))[0].id, connection = randomUUID(), stop = new AbortController();
    const out = await b.open('acp-out', { target, participant: PARTICIPANT, connection }, { signal: stop.signal });
    const relayOrigin = rememberOrigin(await tempDir(t), project, 'project/private');
    assert.ok(relayOrigin);
    const initial = change.slice(0, -1) + `,"relayProject":"${project}","relayOrigin":"${relayOrigin}"}`;
    try {
      await replay(line => b.open('acp-in', { target, connection }, { body: line, signal: stop.signal }), randomUUID(), initial, stop.signal);
      const frames = h.lend.opened.slice(1).map(call => frameOf(call.body));
      assert.equal(frames[0].type, 'request');
      assert.equal(frames.at(-1).type, 'ready');
      const text = Buffer.concat(frames.slice(1, -1).map(frame => Buffer.from(frame.bytes, 'base64'))).toString();
      assert.equal(Object.hasOwn(JSON.parse(text), 'relayOrigin'), false);
      assert.equal(text.includes('project/private'), false);
      assert.equal(decode(text).puts[0].path, 'file');
      assert.equal(puts, Number(Boolean(status)));
      assert.ok(b.logs.some(line => line.includes('使用好友直传') && !line.includes('project/private')));
    } finally {
      await out.body.cancel();
      stop.abort();
    }
  }
});

test('an expired download clears the uploaded ciphertext and leaves no lender cache or local ACP frames', { timeout: 15_000 }, async t => {
  const net = network(), object = randomUUID(), events = [];
  const h = await holder(t, net, { fetchFile: async () => {
    events.push('download');
    return new Response(null, { status: 403 });
  } });
  const b = await borrower(t, net, B, [friendOf(H, { node: 'node:nh' })], (op, body) => {
    events.push(op);
    if (op === 'drop') {
      assert.equal(JSON.parse(body).id, object);
      return new Response(null, { status: 204 });
    }
    return Response.json({ id: object, url: 'https://release-assets.githubusercontent.com/expired' });
  });
  const { grant } = await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1, 'directory reached borrower');
  const target = (await targetsOf(b))[0].id, connection = randomUUID(), stop = new AbortController();
  const out = await b.open('acp-out', { target, participant: PARTICIPANT, connection }, { signal: stop.signal });
  const workspace = await tempDir(t), project = '2'.repeat(64);
  await writeFile(join(workspace, 'file'), randomBytes(4 * 1024 * 1024));
  const initial = packageFor(workspace, []).slice(0, -1) + `,"relayProject":"${project}"}`;
  try {
    await assert.rejects(replay(line => b.open('acp-in', { target, connection }, { body: line, signal: stop.signal }),
      randomUUID(), initial, stop.signal), /好友目录中转失败/);
    await until(() => events.includes('drop'), 'orphan ciphertext removed');
    assert.deepEqual(events, ['put', 'download', 'drop']);
    assert.deepEqual(h.lend.opened.map(call => call.name), ['acp-out']);
    assert.equal(h.workspace.cache.get(grant, project), null);
  } finally {
    await out.body.cancel();
    stop.abort();
  }
});

test('the manifest implements the agent gateway and may open friend streams; its record is this machine\'s, with an empty spec and a revision that is no catalog', async t => {
  assert.ok(manifest.contributes.protocolImplementations.includes(GATEWAY));
  assert.ok(manifest.uses[ACCORD].includes('friend-streams'));
  const { b } = await setup(t);
  const record = await b.record();
  assert.deepEqual([record.local, record.key, record.spec, Object.keys(record.status)], [true, 'local', {}, ['catalogRevision']]);
  assert.match(record.status.catalogRevision, /^[0-9a-f]{32}$/);
  assert.deepEqual(await targetsOf(b), []);
});

test('granted, the granted machines\' catalogs list the target with a stable id, the friend\'s name and the Agent\'s name, and the spec as given; an ungranted friend sees nothing; revoked, it goes and the revision changes', async t => {
  const { h, b, c, d } = await setup(t);
  const before = (await b.record()).status.catalogRevision;
  const { grant } = await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  const { grant: theirs } = await h.self['agents.grant']({ machine: C, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1 && (await targetsOf(c)).length === 1, '目录到了 B、C');
  const [target] = await targetsOf(b);
  // 展示只有好友昵称与 Agent 名：好友表里的 node（node:nh）与 peerNode（studio）不进 location。
  assert.deepEqual(target, { id: targetId(H, grant), location: `好友 · ${titleOf(ZYV)} · Claude`, spec: claudeSpec() });
  assert.match(target.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal((await targetsOf(c))[0].id, targetId(H, theirs));
  assert.notEqual(targetId(H, theirs), target.id);
  const granted = (await b.record()).status.catalogRevision;
  assert.notEqual(granted, before);
  // 再算一遍还是同一个目标、同一个 revision。
  await b.gateway.refresh();
  assert.deepEqual([(await targetsOf(b))[0].id, (await b.record()).status.catalogRevision], [target.id, granted]);
  // D 读得到 H 发给 B、C 的记录，但受众不是它：一个也不列。
  await d.gateway.refresh();
  assert.deepEqual(await targetsOf(d), []);
  // 撤掉给 B 的：B 的目标没了、revision 换了；C 的不动。重新授予是新的授权号、新的目标。
  await h.self['agents.revoke']({ grant });
  await until(async () => (await targetsOf(b)).length === 0, 'B 的目标没了');
  assert.notEqual((await b.record()).status.catalogRevision, granted);
  assert.equal((await targetsOf(c)).length, 1);
  const again = await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1, '重新授予到了 B');
  assert.equal((await targetsOf(b))[0].id, targetId(H, again.grant));
  assert.notEqual(targetId(H, again.grant), target.id);
});

test('only records signed by a friend bound now count: blocking or removing the holder takes its targets away, binding again brings them back', async t => {
  const { h, b, fromH } = await setup(t);
  await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const listed = (await b.record()).status.catalogRevision;
  // 拉黑：通道还在，但不再有机器钥匙、不再算已互认。Accord 的变化通知当场重算。
  b.accord.setFriends([{ ...fromH, bound: false, author: null, machine: null }]);
  await until(async () => (await targetsOf(b)).length === 0, '拉黑后目标没了');
  assert.notEqual((await b.record()).status.catalogRevision, listed);
  b.accord.setFriends([fromH]);
  await until(async () => (await targetsOf(b)).length === 1, '解除后目标回来');
  assert.equal((await b.record()).status.catalogRevision, listed, 'the same catalog is the same revision');
  b.accord.setFriends([]);
  await until(async () => (await targetsOf(b)).length === 0, '移除后目标没了');
});

test('a record that does not verify is left out: another machine\'s audience, a grantee that is not this machine, a holder that is not its signer, one by no friend', async t => {
  const { net, b } = await setup(t);
  const forged = (author, body, audience) => net.records.push({ author, kind: KIND_AGENTS, id: agentsRecord(body).id, version: 1, body, audience });
  const agents = [{ grant: '66666666-6666-4666-8666-666666666666', spec: claudeSpec() }];
  forged(H, { v: 1, holder: H, grantee: C, bridge: 'x', agents }, [B]);
  forged(H, { v: 1, holder: H, grantee: B, bridge: 'x', agents }, [B, C]);
  forged(STRANGER, { v: 1, holder: STRANGER, grantee: B, bridge: 'x', agents }, [B]);
  forged(H, { v: 1, holder: STRANGER, grantee: B, bridge: 'x', agents }, [B]);
  await b.gateway.refresh();
  assert.deepEqual(await targetsOf(b), []);
  // 合格的一条列出来，作对照。
  forged(H, { v: 1, holder: H, grantee: B, bridge: 'x', agents }, [B]);
  await b.gateway.refresh();
  assert.deepEqual((await targetsOf(b)).map(one => one.id), [targetId(H, agents[0].grant)]);
});

test('past 500 targets the rest is cut and said in the log', async t => {
  const { net, b } = await setup(t);
  const agents = Array.from({ length: MAX_TARGETS + 2 }, (_, i) => ({ grant: `66666666-6666-4666-8666-${String(i).padStart(12, '0')}`, spec: claudeSpec() }));
  const body = { v: 1, holder: H, grantee: B, bridge: 'x', agents };
  net.records.push({ author: H, kind: KIND_AGENTS, id: agentsRecord(body).id, version: 1, body, audience: [B] });
  await b.gateway.refresh();
  assert.equal((await targetsOf(b)).length, MAX_TARGETS);
  assert.match(b.logs.at(-1), /502 个，超过上限 500，后 2 个/);
});

test('through the gateway each of the four streams goes over the friend stream to the holder\'s bridge with the right grant and reaches its agent record; bodies go both ways as they are, refusals come back as they are', async t => {
  const { h, b, c } = await setup(t);
  const { grant } = await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await h.self['agents.grant']({ machine: C, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const [{ id: target }] = await targetsOf(b);
  // 路由按目标号（只由持有机钥匙与授权号算出），不看 location：开流用的就是这个号。
  assert.equal(target, targetId(H, grant));
  const out = await b.open('acp-out', { target, participant: PARTICIPANT, connection: CONNECTION });
  assert.deepEqual([out.status, out.headers.get('content-type')], [200, 'application/x-ndjson']);
  // B 拨的是 H 的通道与范围、H 的桥记录，查询串没有 target、填的是这份授权的 grant。
  assert.deepEqual(b.opened.at(-1), { channel: 'node:nh', scope: SCOPE, kind: BRIDGE, id: h.bridge.id, stream: 'acp-out', params: { participant: PARTICIPANT, connection: CONNECTION, grant }, contentType: undefined });
  const upstream = h.lend.opened.at(-1);
  assert.deepEqual([upstream.ref, upstream.name, upstream.params], [{ kind: AGENT, id: CLAUDE }, 'acp-out', { participant: PARTICIPANT, connection: CONNECTION, grant }]);
  const reader = out.body.getReader();
  upstream.push('{"cwd":"/w"}\n');
  assert.equal(await read(reader), '{"cwd":"/w"}\n');
  const frame = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n';
  assert.equal((await b.open('acp-in', { target, connection: CONNECTION }, { body: frame })).status, 204);
  assert.deepEqual([b.opened.at(-1).stream, b.opened.at(-1).params, b.opened.at(-1).contentType], ['acp-in', { connection: CONNECTION, grant }, 'application/x-ndjson']);
  assert.deepEqual(h.lend.opened.at(-1), { ref: { kind: AGENT, id: CLAUDE }, name: 'acp-in', params: { connection: CONNECTION, grant }, contentType: 'application/x-ndjson', body: frame });
  upstream.push('{"jsonrpc":"2.0","id":1,"result":{}}\n');
  assert.equal(await read(reader), '{"jsonrpc":"2.0","id":1,"result":{}}\n');
  assert.equal((await b.open('project-in', { target, participant: PARTICIPANT, turn: TURN }, { body: 'bundle-bytes' })).status, 204);
  assert.deepEqual([h.lend.opened.at(-1).name, h.lend.opened.at(-1).params, h.lend.opened.at(-1).body], ['project-in', { participant: PARTICIPANT, turn: TURN, grant }, 'bundle-bytes']);
  const results = await b.open('project-out', { target, participant: PARTICIPANT, turn: TURN });
  const given = h.lend.opened.at(-1);
  assert.deepEqual([given.name, given.params], ['project-out', { participant: PARTICIPANT, turn: TURN, grant }]);
  given.push('result-');
  given.push('bundle');
  given.close();
  assert.equal(await results.text(), 'result-bundle');
  // 出借端的拒绝原样交回：被别的好友占着是 conflict。
  h.lend.refuse = fail('conflict', '这台的 Agent 正借给别人用');
  await assert.rejects(b.open('acp-out', { target, participant: PARTICIPANT, connection: CONNECTION }), { code: 'conflict' });
  h.lend.refuse = null;
  await reader.cancel();
  await until(() => h.lending.streams() === 0, '流都放手');
});

test('cancel and disconnect pass both ways through the gateway: the reader cancelling, the caller leaving, the agent\'s stream breaking', async t => {
  const { h, b } = await setup(t);
  await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const [{ id: target }] = await targetsOf(b), params = { target, participant: PARTICIPANT, connection: CONNECTION };
  const first = (await b.open('acp-out', params)).body.getReader();
  const one = h.lend.opened.at(-1);
  await first.cancel();
  await until(() => one.canceled, '持有机上的流被取消');
  const leaving = new AbortController();
  await b.open('acp-out', params, { signal: leaving.signal });
  const two = h.lend.opened.at(-1);
  leaving.abort();
  await until(() => two.aborted, '持有机上的流被中止');
  const third = (await b.open('acp-out', params)).body.getReader();
  h.lend.opened.at(-1).fail(fail('interrupted', 'Agent 退出了', 'unknown'));
  await assert.rejects(third.read());
  await until(() => h.lending.streams() === 0, '流都放手');
});

const ATTACHMENT = '66666666-6666-4666-8666-666666666666';
// H 借给 B 的那个目标。
async function lentToB({ h, b }) {
  const { grant } = await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const [{ id: target }] = await targetsOf(b);
  return { grant, target };
}

test('attachment-in through the gateway: the bytes go to the holder\'s agent record as they come, not read whole first, and its answer — 200 with its path, or a refusal — comes back as it is', async t => {
  const { h, b } = await setup(t);
  const { grant, target } = await lentToB({ h, b });
  h.lend.respond = async (call, { body }) => {
    call.body = new Uint8Array(await new Response(body).arrayBuffer());
    return Response.json({ path: '/tmp/coda/attachments/图.png' });
  };
  const upload = pushedBody();
  upload.push(new Uint8Array([0, 1, 2]));
  const params = { target, participant: PARTICIPANT, attachment: ATTACHMENT, name: '图.png' };
  const answered = b.open('attachment-in', params, { body: upload.stream, headers: { 'content-type': 'application/octet-stream' } });
  // 持有机上的流已经开了，请求体还没收尾：两跳都没有整块读进来再转。
  await until(() => h.lend.opened.length === 1, '持有机上的流开了');
  const upstream = h.lend.opened[0];
  assert.deepEqual(b.opened.at(-1), { channel: 'node:nh', scope: SCOPE, kind: BRIDGE, id: h.bridge.id, stream: 'attachment-in',
    params: { participant: PARTICIPANT, attachment: ATTACHMENT, name: '图.png', grant }, contentType: 'application/octet-stream' });
  assert.deepEqual([upstream.ref, upstream.name, upstream.params, upstream.contentType, upstream.body], [{ kind: AGENT, id: CLAUDE }, 'attachment-in',
    { participant: PARTICIPANT, attachment: ATTACHMENT, name: '图.png', grant }, 'application/octet-stream', undefined]);
  upload.push(new Uint8Array([255, 254]));
  upload.close();
  const response = await answered;
  assert.deepEqual([response.status, response.headers.get('content-type')], [200, 'application/json']);
  assert.deepEqual(await response.json(), { path: '/tmp/coda/attachments/图.png' });
  assert.deepEqual([...upstream.body], [0, 1, 2, 255, 254]);
  for (const code of ['invalid_input', 'conflict']) {
    h.lend.refuse = fail(code, `拒绝：${code}`);
    await assert.rejects(b.open('attachment-in', params, { body: 'x' }), error => error.code === code && error.message === `拒绝：${code}`);
  }
  h.lend.refuse = null;
  await until(() => h.lending.streams() === 0, '流都放手');
});

test('file-out through the gateway: the caller\'s Range reaches the holder over both hops, and 200, 206 and 416 come back with Content-Range, Content-Length and Accept-Ranges; refusals come back as they are; the old streams still pass only Content-Type', async t => {
  const { h, b } = await setup(t);
  const { grant, target } = await lentToB({ h, b });
  const params = { target, participant: PARTICIPANT, path: '/project/src/a b.txt' };
  h.lend.respond = call => fileResponse(call.range);
  const whole = await b.open('file-out', params);
  assert.deepEqual([...ranged(whole), await whole.text()], [200, 'application/octet-stream', null, '16', 'bytes', '0123456789abcdef']);
  assert.deepEqual([b.opened.at(-1).stream, b.opened.at(-1).params, b.opened.at(-1).range], ['file-out', { participant: PARTICIPANT, path: '/project/src/a b.txt', grant }, undefined]);
  assert.deepEqual([h.lend.opened.at(-1).name, h.lend.opened.at(-1).params, h.lend.opened.at(-1).range], ['file-out', { participant: PARTICIPANT, path: '/project/src/a b.txt', grant }, undefined]);
  const part = await b.open('file-out', params, { headers: { range: 'bytes=2-5' } });
  assert.deepEqual([b.opened.at(-1).range, h.lend.opened.at(-1).range], ['bytes=2-5', 'bytes=2-5']);
  assert.deepEqual([...ranged(part), await part.text()], [206, 'application/octet-stream', 'bytes 2-5/16', '4', 'bytes', '2345']);
  const past = await b.open('file-out', params, { headers: { range: 'bytes=99-' } });
  assert.deepEqual([...ranged(past), await past.text()], [416, null, 'bytes */16', null, null, '']);
  for (const code of ['invalid_input', 'forbidden', 'not_found', 'conflict']) {
    h.lend.refuse = fail(code, `拒绝：${code}`);
    await assert.rejects(b.open('file-out', params), error => error.code === code && error.message === `拒绝：${code}`);
  }
  h.lend.refuse = null;
  // 老的流照旧：Range 不带过去，应答只带回 Content-Type。
  h.lend.respond = () => fileResponse('bytes=0-1');
  const results = await b.open('project-out', { target, participant: PARTICIPANT, turn: TURN }, { headers: { range: 'bytes=0-1' } });
  assert.deepEqual([b.opened.at(-1).range, h.lend.opened.at(-1).range], [undefined, undefined]);
  assert.deepEqual(ranged(results), [206, 'application/octet-stream', null, null, null]);
  await results.text();
  await until(() => h.lending.streams() === 0, '流都放手');
});

test('cancel passes to the holder on the new streams through the gateway: the reader of file-out cancelling, the sender of attachment-in leaving', async t => {
  const { h, b } = await setup(t);
  const { target } = await lentToB({ h, b });
  const reader = (await b.open('file-out', { target, participant: PARTICIPANT, path: '/project/big' })).body.getReader();
  const reading = h.lend.opened.at(-1);
  reading.push('first');
  assert.equal(await read(reader), 'first');
  await reader.cancel();
  await until(() => reading.canceled, '持有机上的 file-out 被取消');
  // 持有机一直收着，直到开流的 signal 响了才以它的原因结束（同 coda.openStream）。
  h.lend.respond = (_call, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  const leaving = new AbortController(), upload = pushedBody();
  upload.push(new Uint8Array([1]));
  const sending = b.open('attachment-in', { target, participant: PARTICIPANT, attachment: ATTACHMENT, name: 'a' }, { body: upload.stream, signal: leaving.signal });
  await until(() => h.lend.opened.at(-1).name === 'attachment-in', '持有机上的 attachment-in 开了');
  leaving.abort();
  await until(() => h.lend.opened.at(-1).aborted, '持有机上的 attachment-in 被中止');
  await sending.catch(() => {});
  await until(() => h.lending.streams() === 0, '流都放手');
});

test('over real HTTP at each hop (caller → gateway, gateway → bridge, bridge → agent record) the longest path, about 12 KiB percent-encoded, goes through, Range goes there and back, and an attachment\'s bytes and answer pass', async t => {
  const { net, h, b } = await setup(t);
  const { grant, target } = await lentToB({ h, b });
  // 持有机后端上的 coda/agent@1：file-out 按 Range 回那个文件，attachment-in 收下请求体回路径；记下收到的 URL、path、Range 与字节。
  const reached = [];
  const agent = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://agent'), seen = { url: req.url, params: Object.fromEntries(url.searchParams), range: req.headers.range };
    reached.push(seen);
    if (url.pathname === '/file-out') return answer(res, fileResponse(req.headers.range));
    seen.bytes = [...new Uint8Array(await new Response(Readable.toWeb(req)).arrayBuffer())];
    return answer(res, Response.json({ path: `/tmp/coda/attachments/${url.searchParams.get('name')}` }));
  });
  t.after(async () => { agent.closeAllConnections(); await new Promise(resolve => agent.close(resolve)); });
  agent.listen(0, '127.0.0.1'); await once(agent, 'listening');
  h.lend.respond = (call, { search, body, headers, signal }) => fetchStream(`http://127.0.0.1:${agent.address().port}/${call.name}${search}`, { body, headers, signal });
  const bridge = await serveStreams(t, h.host, { kind: BRIDGE, id: h.bridge.id }, { friend: { author: B, machine: B, bindingAuthor: B, channel: 'node:nb', scope: SCOPE } });
  net.channels.set('node:nh', { ...net.channels.get('node:nh'), base: bridge.base });
  const front = await serveStreams(t, b.host, { kind: GATEWAY, id: b.id }, b.LOCAL_STREAM);
  // 4096 字节的 path，每个字节都要百分号编码。
  const path = `/${'é'.repeat(2047)}a`;
  assert.equal(Buffer.byteLength(path), 4096);
  const url = `${front.base}/file-out?${new URLSearchParams({ target, participant: PARTICIPANT, path })}`;
  const part = await fetch(url, { headers: { range: 'bytes=2-5' } });
  assert.deepEqual([...ranged(part), await part.text()], [206, 'application/octet-stream', 'bytes 2-5/16', '4', 'bytes', '2345']);
  assert.deepEqual(reached.at(-1).params, { participant: PARTICIPANT, path, grant });
  assert.equal(reached.at(-1).range, 'bytes=2-5');
  const lengths = [front.seen.at(-1), bridge.seen.at(-1), reached.at(-1).url].map(one => one.length);
  t.diagnostic(`请求行 URL 长度（调用方→网关、网关→好友桥、好友桥→Agent 记录）：${lengths.join('、')}`);
  assert.ok(lengths.every(one => one > 12_000), String(lengths));
  const whole = await fetch(url);
  assert.deepEqual([...ranged(whole), await whole.text()], [200, 'application/octet-stream', null, '16', 'bytes', '0123456789abcdef']);
  const past = await fetch(url, { headers: { range: 'bytes=99-' } });
  assert.deepEqual([...ranged(past), await past.text()], [416, null, 'bytes */16', null, null, '']);
  // 附件：字节原样到，路径原样回。
  const sent = await fetch(`${front.base}/attachment-in?${new URLSearchParams({ target, participant: PARTICIPANT, attachment: ATTACHMENT, name: '图.png' })}`,
    { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array([0, 1, 255]) });
  assert.deepEqual([sent.status, sent.headers.get('content-type'), await sent.json()], [200, 'application/json', { path: '/tmp/coda/attachments/图.png' }]);
  assert.deepEqual([reached.at(-1).params, reached.at(-1).bytes], [{ participant: PARTICIPANT, attachment: ATTACHMENT, name: '图.png', grant }, [0, 1, 255]]);
  await until(() => h.lending.streams() === 0, '流都放手');
});

test('a target that is not in this catalog — none at all, or another machine\'s — is not_found, and nothing is opened; a grant the caller brings is refused by the parameters', async t => {
  const { h, b, c } = await setup(t);
  await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await h.self['agents.grant']({ machine: C, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1 && (await targetsOf(c)).length === 1, '目录到了 B、C');
  const [{ id: mine }] = await targetsOf(b), [{ id: theirs }] = await targetsOf(c);
  for (const target of [NOWHERE, theirs]) {
    for (const [name, more, body] of [['acp-out', { participant: PARTICIPANT, connection: CONNECTION }], ['acp-in', { connection: CONNECTION }, 'x'],
      ['project-in', { participant: PARTICIPANT, turn: TURN }, 'x'], ['project-out', { participant: PARTICIPANT, turn: TURN }]]) {
      await assert.rejects(b.open(name, { target, ...more }, { body }), error => error.code === 'not_found' && error.effects === 'none', `${target} ${name}`);
    }
  }
  await assert.rejects(b.open('acp-out', { target: mine, participant: PARTICIPANT, connection: CONNECTION, grant: NOWHERE }), { code: 'invalid_input' });
  assert.deepEqual(b.opened, [], 'no friend stream was opened');
  assert.deepEqual(h.lend.opened, [], 'nothing reached the agent record');
});

test('only this machine\'s Coda may call it: a plugin, a client here or a device, another backend, a friend, a session\'s tool, or a query without the gateway as its parent are forbidden, and nothing is opened', async t => {
  const { h, b } = await setup(t);
  await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const [{ id: target }] = await targetsOf(b), OTHER = '0ther000-0000-4000-8000-000000000000';
  const friend = { friend: { author: H, machine: H, bindingAuthor: H, channel: 'node:nh', scope: SCOPE } };
  const queries = [
    { machine: TEST_OWNER, plugin: 'other' },
    { machine: TEST_OWNER, parent: { kind: 'coda/thread@1', id: 't1' } },
    { machine: TEST_OWNER },
    { machine: TEST_OWNER, parent: { kind: GATEWAY, id: 'another' } },
    { machine: OTHER, parent: b.LOCAL_QUERY.parent },
    { machine: TEST_OWNER, parent: b.LOCAL_QUERY.parent, local: true },
    { local: true }, { device: 'phone', role: 'client' }, friend,
  ];
  for (const caller of queries) await assert.rejects(b.catalog(caller), error => error.code === 'forbidden' && error.effects === 'none', JSON.stringify(caller));
  const streams = [
    { machine: TEST_OWNER, plugin: 'other' },
    { machine: TEST_OWNER, plugin: 'other', parent: { kind: 'coda/thread@1', id: 't1' } },
    { machine: TEST_OWNER, local: true },
    { device: 'phone', role: 'client' },
    { device: 'space:n2', role: 'backend', machine: OTHER },
    { machine: OTHER },
    friend,
  ];
  for (const caller of streams) {
    await assert.rejects(b.open('acp-out', { target, participant: PARTICIPANT, connection: CONNECTION }, { caller }), error => error.code === 'forbidden' && error.effects === 'none', JSON.stringify(caller));
    await assert.rejects(b.open('acp-in', { target, connection: CONNECTION }, { caller, body: 'x' }), { code: 'forbidden' });
  }
  assert.deepEqual([b.opened, h.lend.opened], [[], []], 'nothing was opened');
  // 本机 Coda 照常。
  assert.equal((await b.catalog()).targets.length, 1);
});

test('the lending rows say in use while a connection is open on the bridge for that grant and stop saying it as it closes; catalog pending and unfinished cleanup are said with their reasons', async t => {
  const { h, b } = await setup(t);
  const { grant } = await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const row = async () => (await h.self['agents.list']()).grants.find(one => one.grant === grant);
  assert.equal((await row()).inUse, undefined);
  assert.deepEqual(await h.self['agents.targets'](), [{ id: CLAUDE, title: 'Claude' }, { id: AGY, title: 'Antigravity' }]);
  const [{ id: target }] = await targetsOf(b);
  const reader = (await b.open('acp-out', { target, participant: PARTICIPANT, connection: CONNECTION })).body.getReader();
  assert.deepEqual([(await row()).status, (await row()).inUse], ['available', true]);
  // 写一条消息不算多一条连接。
  await b.open('acp-in', { target, connection: CONNECTION }, { body: '{}\n' });
  await reader.cancel();
  await until(async () => (await row()).inUse === undefined, '连接关了不再是使用中');
  // 目录发不出去：列出来是待同步与原因。
  const publish = h.accord.call;
  h.accord.call = async () => { throw fail('service_unavailable', 'Accord 暂时不可用'); };
  await h.self['agents.grant']({ machine: C, agent: CLAUDE });
  const pending = (await h.self['agents.list']()).grants.find(one => one.machine === C);
  assert.deepEqual([pending.status, pending.catalogError], ['catalog_pending', 'Accord 暂时不可用']);
  h.accord.call = publish;
  // forget 没做成：撤了的这一行带着清理没完成与原因。
  h.lend.forgetError = fail('service_unavailable', '后端正在停止');
  await h.self['agents.revoke']({ grant });
  const revoked = await row();
  assert.deepEqual([revoked.status, revoked.cleanup], ['revoked', 'incomplete']);
  assert.match(revoked.cleanupError, /后端正在停止/);
});

test('a revision that could not be written is written on a later round, even with the catalog unchanged since', async t => {
  const { h, b } = await setup(t);
  const before = (await b.record()).status.catalogRevision, put = b.coda.put;
  b.coda.put = async () => { throw fail('service_unavailable', '写不进去'); };
  await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await until(() => b.gateway.catalog().targets.length === 1, '目录算出来了');
  await b.gateway.refresh();
  assert.equal((await b.record()).status.catalogRevision, before);
  assert.match(b.logs.at(-1), /网关记录没写进去：写不进去/);
  b.coda.put = put;
  await until(async () => (await b.record()).status.catalogRevision === b.gateway.catalog().revision, '下一轮写进去');
  assert.notEqual(b.gateway.catalog().revision, before);
});

test('a target whose spec does not fit the catalog schema is left out and said in the log with the friend, the grant and what is wrong; the others in the same catalog are listed as ever', async t => {
  const { net, b } = await setup(t);
  const GOOD = '77777777-7777-4777-8777-777777777777', BAD = '88888888-8888-4888-8888-888888888888', ODD = '99999999-9999-4999-8999-999999999999';
  const body = { v: 1, holder: H, grantee: B, bridge: 'x', agents: [{ grant: BAD, spec: { agent: 'claude-sdk', title: 'Claude' } }, { grant: GOOD, spec: claudeSpec() },
    { grant: ODD, spec: { ...claudeSpec(), models: [{ id: 'opus' }] } }] };
  net.records.push({ author: H, kind: KIND_AGENTS, id: agentsRecord(body).id, version: 1, body, audience: [B] });
  await b.gateway.refresh();
  // 经宿主按协议定义校验结果：合规的那个照常列出，整个目录不被拒。
  assert.deepEqual((await targetsOf(b)).map(one => one.id), [targetId(H, GOOD)]);
  const said = b.logs.filter(line => line.includes('不合目录的格式'));
  assert.equal(said.length, 2);
  assert.ok(said[0].includes(titleOf(ZYV)) && said[0].includes(H) && said[0].includes(BAD), said[0]);
  assert.ok(said[1].includes(ODD), said[1]);
  // 不合规的没有去向：拿它的目标开流是 not_found。
  await assert.rejects(b.open('acp-out', { target: targetId(H, BAD), participant: PARTICIPANT, connection: CONNECTION }), { code: 'not_found' });
});

test('reading Accord failing for a moment keeps the catalog, its routes and its revision, says so in the log, and the next round reads again; only no Accord record at all is an empty catalog', async t => {
  const { h, b } = await setup(t);
  await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const [{ id: target }] = await targetsOf(b), revision = (await b.record()).status.catalogRevision, get = b.accord.get;
  b.accord.get = async () => { throw fail('service_unavailable', 'Accord 正在重启'); };
  await b.gateway.refresh();
  assert.deepEqual([(await targetsOf(b)).map(one => one.id), (await b.record()).status.catalogRevision], [[target], revision]);
  assert.match(b.logs.at(-1), /目录没读出来：Accord 正在重启/);
  const reader = (await b.open('acp-out', { target, participant: PARTICIPANT, connection: CONNECTION })).body.getReader();
  h.lend.opened.at(-1).push('{"cwd":"/w"}\n');
  assert.equal(await read(reader), '{"cwd":"/w"}\n');
  assert.equal((await b.open('acp-in', { target, connection: CONNECTION }, { body: '{}\n' })).status, 204);
  assert.equal((await b.open('project-in', { target, participant: PARTICIPANT, turn: TURN }, { body: 'b' })).status, 204);
  const results = await b.open('project-out', { target, participant: PARTICIPANT, turn: TURN });
  h.lend.opened.at(-1).close();
  assert.equal(await results.text(), '');
  await reader.cancel();
  // 确认没有 Accord 记录：空目录，revision 换掉。
  b.accord.get = async () => { throw fail('not_found', '没有记录 coda/accord@1/local'); };
  await b.gateway.refresh();
  assert.deepEqual(await targetsOf(b), []);
  assert.notEqual((await b.record()).status.catalogRevision, revision);
  b.accord.get = get;
  await until(async () => (await targetsOf(b)).length === 1, '回来后再算出来');
});

// 目录里的一项：location 按协议（200 个字符，按码点计）上限，`spec` 原样；标题与好友的名字都可以很长、或不是字符串。
test('a long agent name keeps its target listed and routed: the location is cut to the protocol\'s 200 characters, the spec keeps its title whole, and the stream opens', async t => {
  const { h, b } = await setup(t);
  const LONG = '🤖'.repeat(200);
  h.agents.set('agent-long', { kind: AGENT, id: 'agent-long', owner: TEST_OWNER, location: 'local', plugin: 'coda', local: true, spec: { ...claudeSpec(), title: LONG }, status: {}, version: '1' });
  const { grant } = await h.self['agents.grant']({ machine: B, agent: 'agent-long' });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const [target] = await targetsOf(b);
  assert.equal(target.id, targetId(H, grant));
  assert.ok([...target.location].length <= 200, `location 超过 200 个字符：${[...target.location].length}`);
  assert.ok(target.location.startsWith(`好友 · ${titleOf(ZYV)} · `), target.location);
  assert.deepEqual(target.spec, { ...claudeSpec(), title: LONG });
  const out = await b.open('acp-out', { target: target.id, participant: PARTICIPANT, connection: CONNECTION });
  assert.equal(out.status, 200);
  assert.equal(h.lend.opened.at(-1).ref.id, 'agent-long');
  assert.equal(b.opened.at(-1).params.grant, grant);
  await out.body.cancel();
});

// 畸形的名字：title 是对象（toString 为 null，拼进字符串会抛）、title 是数字；title 为空串时用 agent 回退。
// 坏项各自被跳过、写日志，同一轮的合法授权与撤权照常刷新目录与去向，不会整个目录读不出来。
test('malformed agent names are skipped one by one: a non-string title never throws, and the legitimate grants and revokes in the same round still refresh the catalog and its routes', async t => {
  const { h, b } = await setup(t);
  const { grant: first } = await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const record = (id, spec) => h.agents.set(id, { kind: AGENT, id, owner: TEST_OWNER, location: 'local', plugin: 'coda', local: true, spec, status: {}, version: '1' });
  record('agent-object', { ...claudeSpec(), title: { toString: null } });
  record('agent-number', { ...claudeSpec(), title: 7 });
  record('agent-empty', { ...claudeSpec(), title: '' });
  const bad = [];
  for (const id of ['agent-object', 'agent-number']) bad.push((await h.self['agents.grant']({ machine: B, agent: id })).grant);
  const { grant: empty } = await h.self['agents.grant']({ machine: B, agent: 'agent-empty' });
  // 同一轮：撤掉第一份，再授一份新的 Claude（同一台、同一个 agent 重授要先撤，否则还是那份授权号）。
  await h.self['agents.revoke']({ grant: first });
  const { grant: second } = await h.self['agents.grant']({ machine: B, agent: CLAUDE });
  assert.notEqual(second, first);
  const want = [targetId(H, second), targetId(H, empty)].sort();
  await until(async () => JSON.stringify((await targetsOf(b)).map(one => one.id).sort()) === JSON.stringify(want), '目录换成了合法的两项');
  const byId = new Map((await targetsOf(b)).map(one => [one.id, one]));
  assert.equal(byId.get(targetId(H, second)).location, `好友 · ${titleOf(ZYV)} · Claude`);
  assert.equal(byId.get(targetId(H, empty)).location, `好友 · ${titleOf(ZYV)} · claude-sdk`);
  // 每个坏项都在日志里点名（哪位好友、哪份授权），目录没有它们的去向。
  for (const grant of bad) assert.ok(b.logs.some(line => line.includes('不合目录的格式') && line.includes(grant)), grant);
  for (const grant of bad) await assert.rejects(b.open('acp-out', { target: targetId(H, grant), participant: PARTICIPANT, connection: CONNECTION }), { code: 'not_found' });
  // 合法的那份照常开流。
  const out = await b.open('acp-out', { target: targetId(H, second), participant: PARTICIPANT, connection: CONNECTION });
  assert.equal(out.status, 200);
  assert.equal(h.lend.opened.at(-1).ref.id, CLAUDE);
  await out.body.cancel();
});

// title 与 agent 都不是字符串：没有可拼的名字，也不能抛错；这一项被 spec 校验逐项拒掉、写日志，同一份目录里合法的照常列出。
test('a spec with no string name at all is refused by the schema, said in the log, and the legitimate item beside it stays listed', async t => {
  const { net, b } = await setup(t);
  const GOOD = '77777777-7777-4777-8777-777777777777', NAMELESS = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', OBJECTS = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const body = { v: 1, holder: H, grantee: B, bridge: 'x', agents: [{ grant: NAMELESS, spec: { ...claudeSpec(), title: null, agent: 7 } }, { grant: GOOD, spec: claudeSpec() },
    { grant: OBJECTS, spec: { ...claudeSpec(), title: { toString: null }, agent: { toString: null } } }] };
  net.records.push({ author: H, kind: KIND_AGENTS, id: agentsRecord(body).id, version: 1, body, audience: [B] });
  await b.gateway.refresh();
  assert.deepEqual((await targetsOf(b)).map(one => one.id), [targetId(H, GOOD)]);
  for (const grant of [NAMELESS, OBJECTS]) assert.ok(b.logs.some(line => line.includes('不合目录的格式') && line.includes(grant)), grant);
});

test('Antigravity is lent through the gateway like Claude: the granted machine lists it with the Antigravity name and its spec as given, and acp-out reaches its agent record', async t => {
  const { h, b } = await setup(t);
  const { grant } = await h.self['agents.grant']({ machine: B, agent: AGY });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const [target] = await targetsOf(b);
  assert.deepEqual(target, { id: targetId(H, grant), location: `好友 · ${titleOf(ZYV)} · Antigravity`, spec: antigravitySpec() });
  const out = await b.open('acp-out', { target: target.id, participant: PARTICIPANT, connection: CONNECTION });
  assert.deepEqual([out.status, out.headers.get('content-type')], [200, 'application/x-ndjson']);
  const upstream = h.lend.opened.at(-1);
  assert.deepEqual([upstream.ref, upstream.name, upstream.params], [{ kind: AGENT, id: AGY }, 'acp-out', { participant: PARTICIPANT, connection: CONNECTION, grant }]);
  await out.body.cancel();
  await until(() => h.lending.streams() === 0, '流都放手');
});

// 用测试宿主验证旧机器授权经隔离运行时的借用路径。
import { TEST_OWNER, createMockCoda } from '../../helpers/mock-coda.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { Readable } from 'node:stream';
import { readFrames } from '@coda-console/protocol/frames';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { createAgentGateway, targetId, RUNTIME_GATEWAY } from '../../../plugins/friends/lib/agent-gateway.mjs';
import { AGENT, BRIDGE, RUNTIME, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
import { createGateway } from '../../../plugins/friends/lib/gateway.mjs';
import { KIND_AGENTS, agentsRecord } from '../../../plugins/friends/lib/rpc-format.mjs';
import { activate as activateAntigravity, deactivate as deactivateAntigravity, start as startAntigravity } from '../../../plugins/antigravity/friend-runtime.mjs';
import { registerRuntime } from '../../../plugins/antigravity/isolated-runtime.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
// Optional pinned Core 57 source for the legacy isolation fixtures.
const corePath = process.env.FRIENDS_CORE57_BACKEND;
const agy = process.env.CODA_TEST_AGY;
const load = (root, relative) => import(pathToFileURL(join(root, relative)).href);
const core = corePath && await load(corePath, 'src/application/agent-runtime-protocols.mjs');
const ACCORD = 'coda/accord@1';
const key = c => `ed25519:${c.repeat(64)}`;
// 各台的机器钥匙。
const H = key('a'), B = key('b'), C = key('c'), D = key('d');
const PRIMARY = '00000000-0000-4000-8000-020000000001', AGY = '00000000-0000-4000-8000-020000000002';
const PARTICIPANT = '11111111-1111-4111-8111-111111111111', CONNECTION = '22222222-2222-4222-8222-222222222222', TURN = '33333333-3333-4333-8333-333333333333';
const NOWHERE = '55555555-5555-4555-8555-555555555555';
const SCOPE = 'coda-tailnet/https://controlplane.tailscale.com';
const primarySpec = () => ({ agent: 'antigravity', title: 'Antigravity 测试实例', plugin: 'antigravity', defaultModel: 'opus', models: [{ id: 'opus', name: 'Opus', efforts: [], options: [] }], modes: [{ id: 'default' }], tiers: null });
const genericSpec = () => ({ ...primarySpec(), agent: 'example', plugin: 'example' });
const antigravitySpec = () => ({ agent: 'antigravity', title: 'Antigravity', plugin: 'antigravity', defaultModel: 'gemini', models: [{ id: 'gemini', name: 'Gemini', efforts: [], options: [] }], modes: [{ id: 'default' }, { id: 'auto' }], tiers: null });
const AGY_RUNTIME = 'antigravity/friend-runtime@1';
const fail = (code, message, effects = 'none') => Object.assign(new Error(message), { code, effects });
const until = async (check, what = '条件') => {
  for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error(`等不到：${what}`);
};
// 各台好友表里的一项：`node` 是通道身份，`peerNode` 是好友详情里那条连接的名字。
const friendOf = (machine, { author = machine, node, peerNode, bound = true } = {}) => ({ node, mode: 'node', scope: SCOPE, author: bound ? author : null, bound, machine: bound ? machine : null, certified: author !== machine, ...(peerNode ? { peerNode } : {}) });

// 几台共用的 Accord：records 是全部已发布的记录（撤回的删掉）；channels 是通道身份 → 那台的测试宿主（好友流按它找）。
function network() {
  return { records: [], channels: new Map() };
}
// 一台的 Accord 替身：本机作者 `me`（没绑个人身份，机器钥匙就是它），好友表 `friends`；本机的发布写进网络，读给出网络里的全部。
function accordOf(net, me, friends) {
  const fake = { friends, listeners: new Set() };
  const entry = () => ({ kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true, spec: { author: fake.rootAuthor ?? me },
    status: { friends: structuredClone(fake.friends), certificate: fake.rootAuthor ? { active: true, key: me } : null } });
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
async function holder(t, net, { nativeOpen, nativeLaunch } = {}) {
  const dir = await tempDir(t), store = createRpcStore(dir);
  const accord = accordOf(net, H, [friendOf(B, { node: 'node:nb' }), friendOf(C, { node: 'node:nc' }), friendOf(D, { node: 'node:nd' })]);
  const lend = { opened: [], refuse: null, forgetError: null, forgotten: [], forgetCount: 0 };
  const state = nativeLaunch ? join(dir, 'state-link') : dir;
  if (nativeLaunch) await symlink(dir, state);
  const provider = (nativeOpen || nativeLaunch) && createMockCoda({ plugin: { id: 'antigravity', state }, protocols: [{ ...core.AGENT_RUNTIME_PROTOCOL, name: RUNTIME }] });
  if (provider) {
    if (nativeLaunch) await activateAntigravity(provider.coda, { launch: nativeLaunch });
    const dispose = nativeLaunch ? deactivateAntigravity : await registerRuntime(provider.coda, { agent: 'antigravity', title: 'Antigravity',
      open: nativeOpen, async remove(directory) {
        lend.forgetCount++;
        if (lend.forgetError) throw lend.forgetError;
        lend.forgotten.push(directory);
      } });
    lend.provider = (await provider.coda.list(RUNTIME))[0];
    t.after(async () => { dispose(); await provider.close(); });
  }
  const friendsCaller = { plugin: 'friends', machine: TEST_OWNER };

  const host = createMockCoda({ plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols } });
  const agents = new Map([[PRIMARY, { kind: AGENT, id: PRIMARY, owner: TEST_OWNER, location: 'local', plugin: 'coda', local: true, spec: primarySpec(), status: {}, version: '1' }],
    [AGY, { kind: AGENT, id: AGY, owner: TEST_OWNER, location: 'local', plugin: 'coda', local: true, spec: antigravitySpec(), status: {}, version: '1' }]]);
  const coda = { ...host.coda,
    get: async ref => {
      if (ref.kind === ACCORD) return accord.get();
      if (ref.kind !== AGENT) return host.coda.get(ref);
      if (!agents.has(ref.id)) throw fail('not_found', `没有记录 ${AGENT}/${ref.id}`);
      return structuredClone(agents.get(ref.id));
    },
    list: async (kind, filter) => (kind === AGENT ? [...agents.values()].map(one => structuredClone(one)) : kind === RUNTIME && lend.provider ? [lend.provider] : kind === AGY_RUNTIME ? [{ kind, id: 'agy-native', local: true, plugin: 'antigravity' }] : host.coda.list(kind, filter)),
    query: accord.query,
    call: async (ref, operation, input) => {
      if (ref.kind === ACCORD) return accord.call(ref, operation, input);
      if (ref.kind === RUNTIME) return provider.call(ref, operation, input, { caller: friendsCaller });
      assert.ok([AGENT, AGY_RUNTIME].includes(ref.kind));
      assert.equal(operation, 'forget');
      if (lend.forgetError) throw lend.forgetError;
      return {};
    },
    watch: async (kind, listener, options) => (kind === ACCORD ? accord.watch(kind, listener) : kind === AGENT ? { dispose() {} } : host.coda.watch(kind, listener, options)),
    openStream: async (ref, name, { suffix, search, body, headers, signal } = {}) => {
      if (ref.kind === ACCORD && name === 'friend') {
        const [channel, scope, kind, id, , stream] = suffix.slice(1).split('/').map(decodeURIComponent);
        const peer = net.channels.get(channel);
        assert.equal(scope, SCOPE);
        return peer.host.stream({ kind, id }, stream, new Request('http://stream' + search, {
          method: 'POST', signal, body, duplex: 'half',
        }), { caller: { friend: { machine: H } } });
      }
      const call = { ref: structuredClone(ref), name, params: Object.fromEntries(new URLSearchParams(search)), contentType: headers?.['content-type'],
        ...(headers?.range ? { range: headers.range } : {}) };
      lend.opened.push(call);
      if (lend.refuse) throw lend.refuse;
      signal?.addEventListener('abort', () => { call.aborted = true; }, { once: true });
      if (lend.respond) return lend.respond(call, { search, body, headers, signal });
      if (ref.kind === RUNTIME) {
        assert.equal(ref.id, lend.provider.id);
        return provider.stream(ref, name, new Request(`http://runtime${search}`, {
          signal, headers, ...(body ? { method: 'POST', body, duplex: 'half' } : {}),
        }), { caller: friendsCaller });
      }
      if (body !== undefined) { call.body = await new Response(body).text(); return new Response(null, { status: 204 }); }
      let controller;
      const stream = new ReadableStream({ start(c) { controller = c; }, cancel() { call.canceled = true; } });
      Object.assign(call, { push: text => controller.enqueue(new TextEncoder().encode(text)), close: () => controller.close(), fail: e => controller.error(e) });
      return new Response(stream, { status: 200, headers: { 'content-type': name === 'acp-out' ? 'application/x-ndjson' : 'application/octet-stream' } });
    } };
  const gw = createGateway(coda, dir);
  await gw.start();
  const ticks = [];
  const timers = { setInterval: fn => (ticks.push(fn), ticks.length), clearInterval() {} };
  const startLending = () => createLending(coda, { store, runtimeGateway: () => NOWHERE, signRpc: gw.signRpc, retractRpc: gw.retractRpc, onAccord: gw.onAccord, onError: () => {}, platform: 'darwin', timers });
  let lending = startLending();
  t.after(async () => { lending.stop(); gw.stop(); await host.close(); });
  await lending.start();
  const [bridge] = await host.coda.list(BRIDGE, { scope: 'local' });
  // H 的节点经它的通道身份可拨：来访者是哪台，宿主核过的身份就是哪台。
  net.channels.set('node:nh', { host, machine: H, bridge: bridge.id });
  return { host, lending, lend, bridge, accord, self: lending.self, agents, store, dir, tick: () => ticks.at(-1)(),
    async restart() { lending.stop(); lending = startLending(); await lending.start(); } };
}

// 新授权只授给根身份；这些旧隔离桥用例走的是升级前已落盘的单机授权，所以预置 grants.json 里的旧行，再让出借端补发目录。
async function legacyGrant(h, net, machine, agent) {
  const { entry } = await h.store.addAgentGrant({ holder: { machine: H }, grantee: machine, agent, createdAt: 0 });
  h.tick();
  await until(() => net.records.some(r => r.kind === KIND_AGENTS && r.author === H && r.audience.includes(machine) && r.body.agents.some(one => one.grant === entry.id)), '旧单机授权的目录');
  return { grant: entry.id };
}

// 借用的一台 `me`：真实的社交网关与借用端网关；它的好友流开到网络里对应通道那台，以宿主核过的好友身份进去（那台给了 `base` 的，经真实 HTTP 到它）。
// `friends`：这台的好友表。
async function borrower(t, net, me, friends) {
  const accord = accordOf(net, me, friends), opened = [];
  const host = createMockCoda({ plugin: { id: 'friends', state: null, protocols: manifest.contributes.protocols }, protocols: [{ ...core.AGENT_RUNTIME_GATEWAY_PROTOCOL, name: RUNTIME_GATEWAY }] });
  const coda = { ...host.coda, get: async ref => (ref.kind === ACCORD ? accord.get() : host.coda.get(ref)), query: accord.query, call: accord.call,
    watch: async (kind, listener, options) => (kind === ACCORD ? accord.watch(kind, listener) : host.coda.watch(kind, listener, options)),
    openStream: async (ref, name, { suffix, search, body, headers, signal }) => {
      assert.deepEqual([ref, name], [{ kind: ACCORD, id: 'local' }, 'friend']);
      const [channel, scope, kind, id, streams, stream, ...path] = suffix.slice(1).split('/').map(decodeURIComponent);
      opened.push({ channel, scope, kind, id, stream, params: Object.fromEntries(new URLSearchParams(search)), contentType: headers?.['content-type'], ...(headers?.range ? { range: headers.range } : {}) });
      assert.equal(streams, 'streams');
      const peer = net.channels.get(channel);
      if (!peer || scope !== SCOPE) throw fail('not_found', '没有此刻绑定着的这位好友');
      // The older native plugin runs behind the isolated holder bridge in this compatibility fixture.
      const address = { kind, id }, params = new URLSearchParams(search);
      if (kind === RUNTIME) {
        const offer = net.records.find(row => row.kind === KIND_AGENTS && row.author === peer.machine && row.audience.includes(me))
          ?.body.agents.find(row => row.spec.isolatedRuntime?.target === id);
        if (!offer) throw fail('not_found', '没有这份 Agent 授权');
        Object.assign(address, { kind: BRIDGE, id: peer.bridge });
        params.set('grant', offer.grant);
        params.set('target', id);
      }
      const endpoint = path.length ? '/' + path.join('/') : '';
      return peer.host.stream(address, stream, new Request(`http://stream${endpoint}?${params}`, { method: body === undefined ? 'GET' : 'POST', signal, headers, ...(body === undefined ? {} : { body, duplex: 'half' }) }),
        { caller: { friend: { author: me, machine: me, bindingAuthor: me, channel: `node:${me}`, scope: SCOPE } } });
    } };
  const gw = createGateway(coda, null), logs = [];
  await gw.start();
  const gateway = createAgentGateway(coda, { pages: gw.pages, onAccord: gw.onAccord, pollMs: 10, log: text => logs.push(text) });
  t.after(async () => { gateway.stop(); gw.stop(); await host.close(); });
  await gateway.start();
  return { host, coda, accord, gateway, opened, logs,
    async runtimeRecord() { return (await host.coda.list(RUNTIME_GATEWAY, { scope: 'local' }))[0]; },
    async runtimeCatalog() {
      const record = { kind: RUNTIME_GATEWAY, id: (await this.runtimeRecord()).id };
      return host.call(record, 'catalog', {}, { caller: { machine: TEST_OWNER, parent: record } });
    } };
}

test('legacy isolated holder bridge with a fixture host: workspace round trips, cancellation, resume and revoke replay',
  { skip: !corePath && '需要固定 Core 57 源码目录' }, async t => {
    const { openRuntime } = await load(corePath, 'src/components/session-config/remote-runtime.mjs');
    const { openRemoteMcp } = await load(corePath, 'src/components/session-config/remote-mcp.mjs');
    const checkout = await tempDir(t), net = network(), directories = [], saved = new Set();
    const pendingApproval = Promise.withResolvers(), approvalCancelled = Promise.withResolvers();
    const rpc = { jsonrpc: '2.0' }, clock = { now: () => performance.now(), after: (ms, fn) => {
      const timer = setTimeout(fn, ms);
      return () => clearTimeout(timer);
    } };
    const h = await holder(t, net, { async nativeOpen({ directory, signal, forward, stop }) {
      directories.push(directory);
      let out;
      const output = new ReadableStream({ start(controller) { out = controller; } });
      signal.addEventListener('abort', () => out.close(), { once: true });
      const call = (method, id, params) => forward({ method: 'POST', server: 'workspace',
        body: JSON.stringify({ ...rpc, method, id, params }) }, signal);
      const reply = (id, result) => out.enqueue({ ...rpc, id, result });
      async function respond(message) {
        const { id, method } = message;
        if (method === 'session/cancel') return;
        if (method === 'initialize') assert.deepEqual(message.params._meta.coda.friendMcpNames, ['workspace']);
        if (method === 'session/new') saved.add(directory);
        if (method === 'session/load') assert.ok(saved.has(directory));
        if (method === 'session/prompt' && id === 'sample') {
          const result = async (step, params) => {
            const response = await call(params ? 'tools/call' : 'tools/list', step, params);
            assert.equal(response.status, 200);
            const parsed = JSON.parse(response.body);
            assert.equal(parsed.error, undefined);
            return parsed.result;
          };
          assert.ok((await result(1)).tools.some(tool => tool.name === 'workspace__write_file'));
          await result(2, { name: 'workspace__write_file', arguments: { path: 'result.txt', text: 'sample output' } });
          const read = await result(3, { name: 'workspace__read_file', arguments: { path: 'result.txt' } });
          assert.match(JSON.stringify(read), /sample output/);
        }
        if (method === 'session/prompt' && id === 'missing') {
          const response = await call('tools/call', 4, { name: 'workspace__missing' });
          assert.equal(JSON.parse(response.body).error.code, -32601);
        }
        if (method === 'session/prompt' && id === 'cancel') {
          await call('tools/call', 4, { name: 'workspace__write_file', arguments: { path: 'cancel.txt', text: 'cancel' } })
            .catch(() => {});
        }
        if (!signal.aborted) reply(id, { sessionId: 'native' });
      }
      return { output, send(message) { void respond(message).catch(error => stop.abort(error)); },
        done: new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })) };
    } });
    const b = await borrower(t, net, B, [friendOf(H, { node: 'node:nh' })]);
    const c = await borrower(t, net, C, [friendOf(H, { node: 'node:nh' })]);
    const { grant } = await legacyGrant(h, net, B, PRIMARY);
    const { grant: otherGrant } = await legacyGrant(h, net, C, PRIMARY);
    await Promise.all([b.gateway.refresh(), c.gateway.refresh()]);
    const [target] = (await b.runtimeCatalog()).targets, [otherTarget] = (await c.runtimeCatalog()).targets;
    const gateway = (await b.runtimeRecord()).id;
    const binding = { mode: 'remote-mcp', agent: target.agent, provider: { kind: 'gateway', gateway }, target: target.id };
    const metrics = [], exchanges = [];
    const open = async (side, record, name, req, caller = { machine: TEST_OWNER }) => side.host.stream(record, name,
      new Request(`http://gateway${req.search}`, { method: req.method,
        headers: req.headers, signal: req.signal, ...(req.body ? { body: req.body, duplex: 'half' } : {}) }),
      { caller });
    const calls = { async open(record, name, req) {
      const started = performance.now();
      const response = await open(b, record, name, req);
      exchanges.push({ stream: name, status: response.status, ms: performance.now() - started });
      return response;
    } };
    const connect = () => openRuntime({ calls, binding, participant: PARTICIPANT, signal: new AbortController().signal,
      authorize() {}, clock, report: metric => metrics.push(metric),
      openMcp: connectionGeneration => openRemoteMcp({ binding, participant: PARTICIPANT, connectionGeneration, checkout, clock,
        current: () => ({ active: true, participant: PARTICIPANT, connectionGeneration, checkout, selected: 'manual',
          parent: ['manual'], policy: ['manual'], grant: ['manual'], supported: ['manual'], epoch: 0, allows: () => true }),
        async approve({ path }, signal) {
          if (!path.endsWith('cancel.txt')) return 'allow';
          pendingApproval.resolve();
          await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          approvalCancelled.resolve();
          return 'deny';
        },
      }),
    });
    const session = link => {
      const pending = new Map();
      link.start({ onEntry({ message }) { pending.get(message.id)?.resolve(message); }, onClose() {} });
      return (method, id) => {
        const answer = Promise.withResolvers();
        pending.set(id, answer);
        link.send({ ...rpc, method, id, params: {} });
        return Promise.race([answer.promise, link.exited.then(() => assert.fail(`连接在 ${method} 应答前断开`))]);
      };
    };
    const taskStarted = performance.now();
    const first = await connect();
    t.after(() => first.close());
    const send = session(first);
    await send('initialize', 'init');
    await send('session/new', 'new');
    await until(() => exchanges.length === 3);
    const before = exchanges.length;
    await send('session/prompt', 'sample');
    assert.equal(await readFile(join(checkout, 'result.txt'), 'utf8'), 'sample output');
    assert.equal(metrics[0].toolCount, 3);
    assert.equal(metrics[0].outcome, 'answered');
    await until(() => exchanges.length >= before + 4);
    assert.equal(exchanges.length - before, 4, 'prompt plus three MCP answers use four POSTs');
    t.diagnostic(JSON.stringify({ sample: 'FRIENDS_LEGACY_BRIDGE_BASELINE', platform: process.platform, arch: process.arch,
      pid: process.pid, node: process.version, topology: 'single process, in-memory Accord and host relay',
      totalMs: performance.now() - taskStarted, turn: metrics[0], promptExchanges: exchanges.slice(before), startupExchanges: exchanges.slice(0, before) }));

    await send('session/prompt', 'missing');
    const cancelled = send('session/prompt', 'cancel');
    await Promise.race([pendingApproval.promise, cancelled.then(() => assert.fail('未发生待取消的 MCP 调用'))]);
    first.send({ ...rpc, method: 'session/cancel', params: {} });
    await cancelled;
    await approvalCancelled.promise;
    await assert.rejects(readFile(join(checkout, 'cancel.txt')), { code: 'ENOENT' });
    const firstOut = h.lend.opened.find(call => call.name === 'runtime-out');
    const borrowerConnection = b.opened.find(call => call.stream === 'runtime-out').params.connection;
    const bRecord = { kind: RUNTIME_GATEWAY, id: gateway };
    const write = id => ({ method: 'POST', body: '\n', search: `?target=${id}&connection=${borrowerConnection}` });
    const { grant: secondGrant } = await legacyGrant(h, net, B, AGY);
    await b.gateway.refresh();
    const secondTarget = (await b.runtimeCatalog()).targets.find(one => one.id === targetId(H, `${secondGrant}\0${target.runtime.id}`));
    assert.ok(secondTarget);
    const forwarded = b.opened.length;
    await assert.rejects(open(b, bRecord, 'runtime-in', write(secondTarget.id)), { code: 'forbidden' });
    await assert.rejects(open(b, bRecord, 'runtime-in', write(target.id), { machine: randomUUID(), role: 'backend' }), { code: 'forbidden' });
    assert.equal(b.opened.length, forwarded);
    const cRecord = { kind: RUNTIME_GATEWAY, id: (await c.runtimeRecord()).id };
    const rejected = open(c, cRecord, 'runtime-in', { method: 'POST', body: '\n',
      search: `?target=${otherTarget.id}&connection=${borrowerConnection}` });
    await assert.rejects(rejected, { code: 'forbidden' });
    first.close();
    await until(() => h.lend.opened.find(call => call === firstOut)?.aborted);
    await h.restart();
    const resumed = await connect();
    t.after(() => resumed.close());
    await session(resumed)('session/load', 'resume');
    assert.equal(directories[0], directories[1]);
    assert.deepEqual(Object.keys(firstOut.params).sort(), ['connection', 'participant']);
    assert.notEqual(firstOut.params.participant, PARTICIPANT);
    assert.notEqual(firstOut.params.connection, borrowerConnection);

    const other = await open(c, cRecord, 'runtime-out', { method: 'GET',
      search: `?target=${otherTarget.id}&connection=${randomUUID()}&participant=${PARTICIPANT}` });
    const frames = readFrames(other.body);
    assert.deepEqual((await frames.next()).value, { ready: true });
    assert.notEqual(directories[2], directories[0]);
    const reloaded = createRpcStore(h.dir);
    assert.notEqual((await reloaded.listAgentParticipants(grant))[0].mapped,
      (await reloaded.listAgentParticipants(otherGrant))[0].mapped);
    await frames.return();

    for (const code of ['timeout', 'forbidden', 'service_unavailable', 'interrupted']) {
      h.lend.refuse = fail(code, 'fixture runtime failure');
      await assert.rejects(connect(), { code });
    }
    h.lend.refuse = null;
    h.lend.respond = () => new Response('runtime rejected', { status: 503 });
    const rejectedStatus = await open(b, { kind: RUNTIME_GATEWAY, id: gateway }, 'runtime-out', { method: 'GET',
      search: `?target=${target.id}&connection=${randomUUID()}&participant=${PARTICIPANT}` });
    assert.equal(rejectedStatus.status, 503);
    assert.equal(await rejectedStatus.text(), 'runtime rejected');
    h.lend.respond = null;
    const provider = h.lend.provider;
    h.lend.provider = null;
    await assert.rejects(connect(), { code: 'not_found' });
    h.lend.provider = provider;
    h.lend.forgetError = fail('service_unavailable', 'fixture forget unavailable');
    const revoked = await h.self['agents.revoke']({ grant });
    assert.equal(revoked.cleanup, 'incomplete');
    await resumed.exited;
    assert.equal((await reloaded.listAgentParticipants(grant)).length, 1);
    await assert.rejects(connect(), error => ['forbidden', 'not_found'].includes(error.code));
    h.lend.forgetError = null;
    await h.restart();
    assert.deepEqual(h.lend.forgotten, [directories[0]]);
    assert.equal((await reloaded.listAgentParticipants(grant)).length, 0);
    assert.equal((await reloaded.listAgentParticipants(otherGrant)).length, 1);
    assert.ok(b.opened.every(one => one.stream.startsWith('runtime-')));
    assert.ok(h.lend.opened.every(one => one.name.startsWith('runtime-')));
  });

test('fixed Core 57 deduplicates gateway targets but keeps a saved gateway binding for resume and lookup',
  { skip: !corePath && '需要固定 Core 57 源码目录' }, async t => {
    const [{ AgentResources }, { executionRoute, refreshExecution }, { generateIdentity, signCert }] = await Promise.all([
      'components/session-config/agent-resources', 'components/session-config/remote-runtime', 'domain/accord',
    ].map(path => load(corePath, `src/${path}.mjs`)));
    const now = Date.now(), agent = 'antigravity', machine = randomUUID(), alternate = randomUUID();
    const gateway = randomUUID(), second = randomUUID(), here = randomUUID(), grant = randomUUID(), runtime = { id: randomUUID(), author: H };
    const offer = { id: targetId(H, `${grant}\0${runtime.id}`), agent, title: 'Agent', location: 'Friends',
      models: [], defaultModel: '', efforts: [], isolated: true, runtime };
    const project = (id, owner) => [id, { owner, object: { id, provider: 'friends', spec: {}, status: { catalogRevision: 'one' } } }];
    const heard = new Map([[machine, now], [alternate, now]]);
    const sameMachine = randomUUID();
    const gateways = new Map([project(second, alternate), project(gateway, machine), project(sameMachine, machine)]);
    const remote = new Map([[RUNTIME_GATEWAY, gateways]]);
    let offers = [offer];
    const resources = new AgentResources({ agents: { installed: () => [] }, machineId: () => here, store: { now: () => now },
      protocols: { get: () => null, list: () => [] }, mirror: { present() {}, remote, records: { heard: () => heard } },
      protocolCalls: { query: async () => ({ result: { targets: offers } }) }, watch: () => () => {} });
    t.after(() => resources.close());
    await Promise.all(resources.reading.values());
    const preferred = machine < alternate ? [gateway, sameMachine].sort()[0] : second;
    assert.deepEqual(resources.listed().map(entry => entry.gateway), [preferred]);
    assert.equal(resources.startTarget(agent, offer.id).gateway, preferred);

    const binding = { mode: 'remote-mcp', provider: { kind: 'gateway', gateway, machine }, target: offer.id, agent, runtime };
    assert.equal(resources.runtimeTarget(binding).gateway, gateway);
    heard.set(machine, now - 4 * 60_000);
    assert.throws(() => resources.runtimeTarget(binding), { code: 'peer_offline' });
    assert.equal(resources.startTarget(agent, offer.id).gateway, second);
    offers = [offer, { ...offer, runtime: { ...runtime, author: C } }, { ...offer, runtime: { ...runtime, id: randomUUID() } },
      { ...offer, id: randomUUID() }];
    await resources.queueGateway(second, true, RUNTIME_GATEWAY);
    assert.equal(resources.listed().length, 4);
    assert.throws(() => resources.startTarget(agent, offer.id), { code: 'invalid_input' });
    const root = generateIdentity(), identity = generateIdentity();
    const cert = signCert({ key: identity.author, from: now - 1, until: now + 1 }, root.privateKey);
    const friends = { identity, certInfo: () => ({ root: root.author, cert }) };
    const route = executionRoute(binding, here, friends);
    const executionId = randomUUID();
    let calls = 0;
    await assert.rejects(refreshExecution({ route, friends, clock: { now: () => now },
      binding: { executionId, participantId: PARTICIPANT, turnId: TURN, promptHash: 'a'.repeat(64) },
      calls: { open(record, name, { owner, search }) {
        calls++;
        assert.deepEqual([record, name, owner], [{ kind: RUNTIME_GATEWAY, id: gateway }, 'runtime-result', machine]);
        assert.deepEqual(Object.fromEntries(new URLSearchParams(search)), { target: offer.id, participant: PARTICIPANT, executionId });
        throw fail('peer_offline', 'saved gateway is offline');
      } },
    }), { code: 'peer_offline' });
    assert.equal(calls, 1);
  });

test('legacy isolated holder bridge runs actual agy and returns the project workspace MCP result', {
  skip: process.platform !== 'darwin' || !corePath || !agy,
  timeout: 20000,
}, async t => {
  const { openRuntime } = await load(corePath, 'src/components/session-config/remote-runtime.mjs');
  const { openRemoteMcp } = await load(corePath, 'src/components/session-config/remote-mcp.mjs');
  const { Clock } = await load(corePath, 'src/adapters/clock.mjs');
  const checkout = await tempDir(t), marker = 'CORE54_PROJECT_FILE_RESULT';
  await writeFile(join(checkout, 'fixture.txt'), marker);
  let requested = false, received = false;
  const model = createServer(async (req, res) => {
    const input = await new Response(req).json();
    const names = input.tools?.flatMap(group => group.functionDeclarations?.map(tool => tool.name) ?? []) ?? [];
    const contents = JSON.stringify(input.contents);
    let part = { text: 'fixture response' };
    if (!requested && contents.includes('read project fixture') && names.includes('mcp_workspace_workspace__read_file')) {
      requested = true;
      part = { functionCall: { name: 'mcp_workspace_workspace__read_file', args: { path: 'fixture.txt', toolSummary: 'Read the project fixture' } } };
    }
    if (contents.includes(marker)) received = true;
    const body = JSON.stringify({ candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + body + '\n\n');
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  t.after(() => { model.closeAllConnections(); model.close(); });

  const net = network();
  const h = await holder(t, net, { nativeLaunch: run => startAntigravity(run, {
    executable: () => agy,
    login: async () => JSON.stringify({ token: { refresh_token: 'fixture-only' }, auth_method: 'oauth-personal' }),
    spawnAgent: (command, args, options) => {
      writeFileSync(join(options.env.HOME, '.gemini', 'antigravity-cli', 'settings.json'), '{"modelProvider":"gemini"}');
      return spawn(command, args, { ...options, env: { ...options.env, GEMINI_API_KEY: 'fake-local-only',
        GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${model.address().port}` } });
    },
  }) });
  const b = await borrower(t, net, B, [friendOf(H, { node: 'node:nh' })]);
  await legacyGrant(h, net, B, PRIMARY);
  await b.gateway.refresh();
  const { targets: [target] } = await b.runtimeCatalog();
  const binding = { mode: 'remote-mcp', agent: target.agent, target: target.id,
    provider: { kind: 'gateway', gateway: (await b.runtimeRecord()).id } };
  const clock = new Clock(), stop = new AbortController(), metrics = [];
  t.after(() => { stop.abort(); clock.close(); });
  const link = await openRuntime({ binding, participant: PARTICIPANT, signal: stop.signal, clock,
    authorize() {}, report: sample => metrics.push(sample),
    calls: { open: (record, name, req) => b.host.stream(record, name,
      new Request(`http://gateway${req.search}`, { method: req.method, headers: req.headers,
        signal: req.signal, ...(req.body ? { body: req.body, duplex: 'half' } : {}) }),
      { caller: { machine: TEST_OWNER } }) },
    openMcp: connectionGeneration => openRemoteMcp({ binding, participant: PARTICIPANT, connectionGeneration, checkout, clock,
      current: () => ({ active: true, participant: PARTICIPANT, connectionGeneration, checkout, selected: 'safe',
        parent: ['safe'], policy: ['safe'], grant: ['safe'], supported: ['safe'], epoch: 0, allows: () => true }),
    }),
  });
  const pending = new Map();
  link.start({ onEntry: ({ message }) => pending.get(message.id)?.resolve(message), onClose() {} });
  const call = async (id, method, params) => {
    const answer = Promise.withResolvers();
    pending.set(id, answer);
    link.send({ jsonrpc: '2.0', method, id, params });
    const message = await Promise.race([answer.promise, link.exited.then(() => assert.fail(`真实 agy 在 ${method} 时断开`))]);
    assert.equal(message.error, undefined, JSON.stringify(message.error));
    return message.result;
  };
  await call(1, 'initialize', {});
  const { sessionId } = await call(2, 'session/new', {});
  await call(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'read project fixture' }] });
  assert.equal(requested, true);
  assert.equal(received, true, 'localhost model endpoint received bytes from the Core project workspace');
  assert.equal(metrics[0].outcome, 'answered');
  assert.ok(metrics[0].toolCount >= 1);
  assert.ok(b.opened.every(call => call.stream.startsWith('runtime-')));
  t.diagnostic(JSON.stringify({ sample: 'FRIENDS_CORE54_NATIVE_AGY', node: process.version, platform: process.platform,
    pid: process.pid, route: RUNTIME_GATEWAY, model: 'localhost fixture',
    topology: 'real sandboxed agy and MCP shim; Core/Friends in one process; in-memory host and Accord',
    accordExchanges: b.opened.length, turn: metrics[0] }));
});

// 首份目录算好、网关记录写进去之前，合法的 catalog 查询答不上（service_unavailable），不把空表当成这一版的目录；
// 非法调用仍先按认证拒绝。不依赖 Core 57：借用端 D 的好友 B 发来一份旧版定向目录，D 的网关读 Accord 时卡住首次 refresh。
async function catalogRig(t, { offered = true } = {}) {
  const net = network();
  if (offered) {
    const offer = { v: 1, target: PRIMARY, agent: 'antigravity', title: 'Antigravity', models: [], defaultModel: '', efforts: [], isolated: true };
    const built = agentsRecord({ holder: B, grantee: D, bridge: AGY,
      agents: [{ grant: PARTICIPANT, spec: { agent: 'antigravity', plugin: 'antigravity', title: 'Antigravity', friendMcp: true, isolatedRuntime: offer } }] });
    net.records.push({ author: B, kind: built.kind, id: built.id, version: 1, body: built.body, audience: built.audience });
  }
  const accord = accordOf(net, D, [friendOf(B, { node: 'node:nb' })]);
  const host = createMockCoda({ plugin: { id: 'friends', state: null, protocols: manifest.contributes.protocols } });
  const coda = { ...host.coda, get: async ref => (ref.kind === ACCORD ? accord.get() : host.coda.get(ref)), query: accord.query, call: accord.call,
    watch: async (kind, listener, options) => (kind === ACCORD ? accord.watch(kind, listener) : host.coda.watch(kind, listener, options)) };
  const gw = createGateway(coda, null);
  await gw.start();
  let release;
  const first = new Promise(resolve => { release = resolve; });
  const gateway = createAgentGateway({ ...coda, get: async ref => { await first; return coda.get(ref); } },
    { pages: gw.pages, log: () => {}, timers: { setInterval: () => 1, clearInterval() {} } });
  t.after(async () => { gateway.stop(); gw.stop(); await host.close(); });
  const started = gateway.start();
  await new Promise(resolve => setImmediate(resolve));
  const catalog = caller => host.call({ kind: RUNTIME_GATEWAY, id: NOWHERE }, 'catalog', {}, { caller });
  return { release, started, catalog };
}
const remoteCore = { core: true, machine: 'core-machine' };

test('catalog answers service_unavailable to an authenticated query until the first directory is published, then the targets', async t => {
  const { release, started, catalog } = await catalogRig(t);
  await assert.rejects(catalog(remoteCore), { code: 'service_unavailable', effects: 'none' }, '还没算好时不能答空表');
  await assert.rejects(catalog({ ...remoteCore, parent: { kind: RUNTIME_GATEWAY, id: NOWHERE } }), { code: 'service_unavailable', effects: 'none' });
  await assert.rejects(catalog({ machine: 'core-machine' }), { code: 'forbidden' }, '未就绪时非法调用仍是认证拒绝');
  await assert.rejects(catalog({ ...remoteCore, extra: true }), { code: 'forbidden' });
  release();
  await started;
  const { targets } = await catalog(remoteCore);
  assert.deepEqual(targets.map(one => one.id), [targetId(B, `${PARTICIPANT}\0${PRIMARY}`)]);
  await assert.rejects(catalog({ machine: 'core-machine' }), { code: 'forbidden' });
});

test('catalog answers an empty list once the directory is published and there really are no targets', async t => {
  const { release, started, catalog } = await catalogRig(t, { offered: false });
  await assert.rejects(catalog(remoteCore), { code: 'service_unavailable', effects: 'none' });
  release();
  await started;
  assert.deepEqual(await catalog(remoteCore), { targets: [] });
});

// 好友借给本机的 Agent 的借用端（lib/agent-gateway.mjs），连着出借端（lib/agent-lending.mjs）整段跑：持有机 H 把 Antigravity 测试实例 借给好友机器 B、C，D 也是 H 的好友但没受授。
// 每台各一个测试宿主、各一个真实的社交网关（签名、撤回、翻页读取都经它）；Accord 是几台共用的替身网络：发布按（作者, kind, id）存最新一版，
// 读的时候给出全部记录连同受众（不替读的一方筛受众，筛选由被测代码做）。好友流（coda/accord@1 的 friend）的替身按后缀里的通道找到那台，
// 以宿主核过的好友身份（ctx.caller.friend）开那台记录的流，拒绝照它的码抛回；H 上 Coda 出借端那一半（lend 下开 coda/agent@1 的六条流、forget）是替身。
// 多数用例用宿主替身转流，固定 Core 用例另经实际协议、目录和调用组件核对认证边界。
import { TEST_OWNER, createMockCoda } from '../../helpers/mock-coda.mjs';
import { ZYV, titleOf } from '../../helpers/accord-keys.mjs';
import assert from 'node:assert/strict';
import { AGENT_GATEWAY_PROTOCOL } from '@coda-console/protocol/protocol';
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
import { GATEWAY, MAX_TARGETS, createAgentGateway, targetId, RUNTIME_GATEWAY } from '../../../plugins/friends/lib/agent-gateway.mjs';
import { ADDRESS, createAgentProxy } from '../../../plugins/friends/lib/claude-proxy.mjs';
import { AGENT, BRIDGE, RUNTIME, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
import { createGateway } from '../../../plugins/friends/lib/gateway.mjs';
import { KIND_AGENTS, agentsRecord } from '../../../plugins/friends/lib/rpc-format.mjs';
import { activate as activateAntigravity, deactivate as deactivateAntigravity, start as startAntigravity } from '../../../plugins/antigravity/friend-runtime.mjs';
import { registerRuntime } from '../../../plugins/antigravity/isolated-runtime.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
// Optional clean Core a0c1e093 and pre-isolation Friends sources for the contract and compatibility tests.
const corePath = process.env.FRIENDS_CORE56_BACKEND;
const agy = process.env.CODA_TEST_AGY;
const legacyPath = process.env.FRIENDS_LEGACY_PLUGIN;
const load = (root, relative) => import(pathToFileURL(join(root, relative)).href);
const core = corePath && await load(corePath, 'src/application/agent-runtime-protocols.mjs');
const ACCORD = 'coda/accord@1';
const key = c => `ed25519:${c.repeat(64)}`;
// 各台的机器钥匙；H 绑了个人身份 ZYV（好友表里它的作者），另几台没绑，作者就是机器钥匙。
const H = key('a'), B = key('b'), C = key('c'), D = key('d'), STRANGER = key('9');
const PRIMARY = 'agent-primary', AGY = 'agent-antigravity';
const PARTICIPANT = '11111111-1111-4111-8111-111111111111', CONNECTION = '22222222-2222-4222-8222-222222222222', TURN = '33333333-3333-4333-8333-333333333333';
const NOWHERE = '55555555-5555-4555-8555-555555555555';
const SCOPE = 'coda-tailnet/https://controlplane.tailscale.com';
const primarySpec = () => ({ agent: 'antigravity', title: 'Antigravity 测试实例', plugin: 'antigravity', defaultModel: 'opus', models: [{ id: 'opus', name: 'Opus', efforts: [], options: [] }], modes: [{ id: 'default' }], tiers: null });
const genericSpec = () => ({ ...primarySpec(), agent: 'example', plugin: 'example' });
const antigravitySpec = () => ({ agent: 'antigravity', title: 'Antigravity', plugin: 'antigravity', defaultModel: 'gemini', models: [{ id: 'gemini', name: 'Gemini', efforts: [], options: [] }], modes: [{ id: 'default' }, { id: 'auto' }], tiers: null });
const AGY_RUNTIME = 'antigravity/friend-runtime@1';
const proxySpec = () => ({ agent: 'magpie-friend-antigravity', title: 'Antigravity', plugin: 'magpie', defaultModel: '', models: [], modes: [] });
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
async function holder(t, net, { legacy = false, nativeOpen, nativeLaunch } = {}) {
  const dir = await tempDir(t), store = createRpcStore(dir);
  const accord = accordOf(net, H, [friendOf(B, { node: 'node:nb' }), friendOf(C, { node: 'node:nc' }), friendOf(D, { node: 'node:nd' })]);
  const lend = { opened: [], refuse: null, forgetError: null, forgotten: [], forgetCount: 0 };
  const old = legacy && await load(legacyPath, 'lib/agent-lending.mjs');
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
  const startLending = () => (old?.createLending ?? createLending)(coda, { store, signRpc: gw.signRpc, retractRpc: gw.retractRpc, onAccord: gw.onAccord, onError: () => {}, platform: 'darwin' });
  let lending = startLending();
  t.after(async () => { lending.stop(); gw.stop(); await host.close(); });
  await lending.start();
  const [bridge] = await host.coda.list(BRIDGE, { scope: 'local' });
  // H 的节点经它的通道身份可拨：来访者是哪台，宿主核过的身份就是哪台。
  net.channels.set('node:nh', { host, machine: H });
  return { host, lending, lend, bridge, accord, self: lending.self, agents, store, dir,
    async restart() { lending.stop(); lending = startLending(); await lending.start(); } };
}

// 借用的一台 `me`：真实的社交网关与借用端网关；它的好友流开到网络里对应通道那台，以宿主核过的好友身份进去（那台给了 `base` 的，经真实 HTTP 到它）。
// `friends`：这台的好友表。
async function borrower(t, net, me, friends, { legacy = false } = {}) {
  const old = legacy && await load(legacyPath, 'lib/agent-gateway.mjs');
  const accord = accordOf(net, me, friends), opened = [];
  const host = createMockCoda({ plugin: { id: 'friends', state: null, protocols: manifest.contributes.protocols }, protocols: [AGENT_GATEWAY_PROTOCOL, ...(core ? [{ ...core.AGENT_RUNTIME_GATEWAY_PROTOCOL, name: RUNTIME_GATEWAY }] : [])] });
  const coda = { ...host.coda, get: async ref => (ref.kind === ACCORD ? accord.get() : host.coda.get(ref)), query: accord.query, call: accord.call,
    watch: async (kind, listener, options) => (kind === ACCORD ? accord.watch(kind, listener) : host.coda.watch(kind, listener, options)),
    openStream: async (ref, name, { suffix, search, body, headers, signal }) => {
      assert.deepEqual([ref, name], [{ kind: ACCORD, id: 'local' }, 'friend']);
      const [channel, scope, kind, id, streams, stream] = suffix.slice(1).split('/').map(decodeURIComponent);
      opened.push({ channel, scope, kind, id, stream, params: Object.fromEntries(new URLSearchParams(search)), contentType: headers?.['content-type'], ...(headers?.range ? { range: headers.range } : {}) });
      assert.equal(streams, 'streams');
      const peer = net.channels.get(channel);
      if (!peer || scope !== SCOPE) throw fail('not_found', '没有此刻绑定着的这位好友');
      return peer.host.stream({ kind, id }, stream, new Request(`http://stream${search}`, { method: body ? 'POST' : 'GET', signal, headers, ...(body ? { body, duplex: 'half' } : {}) }),
        { caller: { friend: { author: me, machine: me, bindingAuthor: me, channel: `node:${me}`, scope: SCOPE } } });
    } };
  const gw = createGateway(coda, null), logs = [];
  await gw.start();
  const gateway = (old?.createAgentGateway ?? createAgentGateway)(coda, { pages: gw.pages, onAccord: gw.onAccord, pollMs: 10, log: text => logs.push(text) });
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
  return { host, coda, accord, gateway, opened, logs, id, record, catalog, open, LOCAL_QUERY, LOCAL_STREAM,
    async runtimeRecord() { return (await host.coda.list(RUNTIME_GATEWAY, { scope: 'local' }))[0]; },
    async runtimeCatalog() {
      const record = { kind: RUNTIME_GATEWAY, id: (await this.runtimeRecord()).id };
      return host.call(record, 'catalog', {}, { caller: { machine: TEST_OWNER, parent: record } });
    } };
}

// H 与 B、C、D 互为好友；H 在 B、C 的好友表里是绑了个人身份 ZYV 的「studio」。
async function setup(t) {
  const net = network(), h = await holder(t, net);
  const fromH = friendOf(H, { author: ZYV, node: 'node:nh', peerNode: 'studio' });
  const [b, c, d] = await Promise.all([B, C, D].map(me => borrower(t, net, me, [fromH])));
  return { net, h, b, c, d, fromH };
}
const targetsOf = async side => (await side.catalog()).targets;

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
  const { grant } = await h.self['agents.grant']({ machine: B, agent: PRIMARY });
  const { grant: theirs } = await h.self['agents.grant']({ machine: C, agent: PRIMARY });
  await until(async () => (await targetsOf(b)).length === 1 && (await targetsOf(c)).length === 1, '目录到了 B、C');
  const [target] = await targetsOf(b);
  // 展示只有好友昵称与 Agent 名：好友表里的 node（node:nh）与 peerNode（studio）不进 location。
  assert.deepEqual(target, { id: targetId(H, grant), location: `好友 · ${titleOf(ZYV)}`, spec: proxySpec() });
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
  const again = await h.self['agents.grant']({ machine: B, agent: PRIMARY });
  await until(async () => (await targetsOf(b)).length === 1, '重新授予到了 B');
  assert.equal((await targetsOf(b))[0].id, targetId(H, again.grant));
  assert.notEqual(targetId(H, again.grant), target.id);
});

test('only records signed by a friend bound now count: blocking or removing the holder takes its targets away, binding again brings them back', async t => {
  const { h, b, fromH } = await setup(t);
  await h.self['agents.grant']({ machine: B, agent: PRIMARY });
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
  const agents = [{ grant: '66666666-6666-4666-8666-666666666666', spec: genericSpec() }];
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
  const agents = Array.from({ length: MAX_TARGETS + 2 }, (_, i) => ({ grant: `66666666-6666-4666-8666-${String(i).padStart(12, '0')}`, spec: genericSpec() }));
  const body = { v: 1, holder: H, grantee: B, bridge: 'x', agents };
  net.records.push({ author: H, kind: KIND_AGENTS, id: agentsRecord(body).id, version: 1, body, audience: [B] });
  await b.gateway.refresh();
  assert.equal((await targetsOf(b)).length, MAX_TARGETS);
  assert.match(b.logs.at(-1), /502 个，超过上限 500，后 2 个/);
});

test('a target that is not in this catalog — none at all, or another machine\'s — is not_found, and nothing is opened; a grant the caller brings is refused by the parameters', async t => {
  const { h, b, c } = await setup(t);
  await h.self['agents.grant']({ machine: B, agent: PRIMARY });
  await h.self['agents.grant']({ machine: C, agent: PRIMARY });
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
  await h.self['agents.grant']({ machine: B, agent: PRIMARY });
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
  const { grant } = await h.self['agents.grant']({ machine: B, agent: PRIMARY });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const row = async () => (await h.self['agents.list']()).grants.find(one => one.grant === grant);
  assert.equal((await row()).inUse, undefined);
  assert.deepEqual(await h.self['agents.targets'](), [{ id: PRIMARY, title: 'Antigravity 测试实例' }, { id: AGY, title: 'Antigravity' }]);
  const reader = (await h.host.stream({ kind: BRIDGE, id: h.bridge.id }, 'acp-out',
    new Request('http://stream?' + new URLSearchParams({ grant, participant: PARTICIPANT, connection: CONNECTION, callback: NOWHERE })),
    { caller: { friend: { machine: B, channel: 'node:nb', scope: SCOPE } } })).body.getReader();
  assert.deepEqual([(await row()).status, (await row()).inUse], ['available', true]);
  await reader.cancel();
  await until(async () => (await row()).inUse === undefined, '连接关了不再是使用中');
  // 目录发不出去：列出来是待同步与原因。
  const publish = h.accord.call;
  h.accord.call = async () => { throw fail('service_unavailable', 'Accord 暂时不可用'); };
  await h.self['agents.grant']({ machine: C, agent: PRIMARY });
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
  await h.self['agents.grant']({ machine: B, agent: PRIMARY });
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
  const body = { v: 1, holder: H, grantee: B, bridge: 'x', agents: [{ grant: BAD, spec: { agent: 'antigravity', title: 'Antigravity 测试实例' } }, { grant: GOOD, spec: genericSpec() },
    { grant: ODD, spec: { ...genericSpec(), models: [{ id: 'opus' }] } }] };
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
  await h.self['agents.grant']({ machine: B, agent: PRIMARY });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const [{ id: target }] = await targetsOf(b), revision = (await b.record()).status.catalogRevision, get = b.accord.get;
  b.accord.get = async () => { throw fail('service_unavailable', 'Accord 正在重启'); };
  await b.gateway.refresh();
  assert.deepEqual([(await targetsOf(b)).map(one => one.id), (await b.record()).status.catalogRevision], [[target], revision]);
  assert.match(b.logs.at(-1), /目录没读出来：Accord 正在重启/);
  assert.equal(b.gateway.proxies().get(target).agent, 'antigravity');
  // 确认没有 Accord 记录：空目录，revision 换掉。
  b.accord.get = async () => { throw fail('not_found', '没有记录 coda/accord@1/local'); };
  await b.gateway.refresh();
  assert.deepEqual(await targetsOf(b), []);
  assert.notEqual((await b.record()).status.catalogRevision, revision);
  b.accord.get = get;
  await until(async () => (await targetsOf(b)).length === 1, '回来后再算出来');
});

// 目录里的一项：location 按协议（200 个字符，按码点计）上限，`spec` 原样；标题与好友的名字都可以很长、或不是字符串。
test('a long agent name keeps the local proxy listed and bounds its route label', async t => {
  const { h, b } = await setup(t);
  const LONG = '🤖'.repeat(200);
  h.agents.set('agent-long', { kind: AGENT, id: 'agent-long', owner: TEST_OWNER, location: 'local', plugin: 'coda', local: true, spec: { ...primarySpec(), title: LONG }, status: {}, version: '1' });
  const { grant } = await h.self['agents.grant']({ machine: B, agent: 'agent-long' });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const [target] = await targetsOf(b);
  assert.equal(target.id, targetId(H, grant));
  assert.ok([...target.location].length <= 200, `location 超过 200 个字符：${[...target.location].length}`);
  assert.equal(target.location, `好友 · ${titleOf(ZYV)}`);
  assert.deepEqual(target.spec, proxySpec());
  assert.ok([...b.gateway.proxies().get(target.id).location].length <= 200);

});

// 畸形的名字：title 是对象（toString 为 null，拼进字符串会抛）、title 是数字；title 为空串时用 agent 回退。
// 坏项各自被跳过、写日志，同一轮的合法授权与撤权照常刷新目录与去向，不会整个目录读不出来。
test('malformed agent names are skipped one by one: a non-string title never throws, and the legitimate grants and revokes in the same round still refresh the catalog and its routes', async t => {
  const { h, b } = await setup(t);
  const { grant: first } = await h.self['agents.grant']({ machine: B, agent: PRIMARY });
  await until(async () => (await targetsOf(b)).length === 1, '目录到了 B');
  const record = (id, spec) => h.agents.set(id, { kind: AGENT, id, owner: TEST_OWNER, location: 'local', plugin: 'coda', local: true, spec, status: {}, version: '1' });
  record('agent-object', { ...primarySpec(), title: { toString: null } });
  record('agent-number', { ...primarySpec(), title: 7 });
  record('agent-empty', { ...primarySpec(), title: '' });
  const bad = [];
  for (const id of ['agent-object', 'agent-number']) bad.push((await h.self['agents.grant']({ machine: B, agent: id })).grant);
  const { grant: empty } = await h.self['agents.grant']({ machine: B, agent: 'agent-empty' });
  // 同一轮：撤掉第一份，再授一份新的 Antigravity 测试实例（同一台、同一个 agent 重授要先撤，否则还是那份授权号）。
  await h.self['agents.revoke']({ grant: first });
  const { grant: second } = await h.self['agents.grant']({ machine: B, agent: PRIMARY });
  assert.notEqual(second, first);
  const want = [targetId(H, second), targetId(H, empty)].sort();
  await until(async () => JSON.stringify((await targetsOf(b)).map(one => one.id).sort()) === JSON.stringify(want), '目录换成了合法的两项');
  const byId = new Map((await targetsOf(b)).map(one => [one.id, one]));
  assert.equal(byId.get(targetId(H, second)).location, `好友 · ${titleOf(ZYV)}`);
  assert.equal(byId.get(targetId(H, empty)).location, `好友 · ${titleOf(ZYV)}`);
  // 每个坏项都在日志里点名（哪位好友、哪份授权），目录没有它们的去向。
  for (const grant of bad) assert.ok(b.logs.some(line => line.includes('不合目录的格式') && line.includes(grant)), grant);
  for (const grant of bad) await assert.rejects(b.open('acp-out', { target: targetId(H, grant), participant: PARTICIPANT, connection: CONNECTION }), { code: 'not_found' });
  assert.ok(b.gateway.proxies().has(targetId(H, second)));

});

// title 与 agent 都不是字符串：没有可拼的名字，也不能抛错；这一项被 spec 校验逐项拒掉、写日志，同一份目录里合法的照常列出。
test('a spec with no string name at all is refused by the schema, said in the log, and the legitimate item beside it stays listed', async t => {
  const { net, b } = await setup(t);
  const GOOD = '77777777-7777-4777-8777-777777777777', NAMELESS = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', OBJECTS = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const body = { v: 1, holder: H, grantee: B, bridge: 'x', agents: [{ grant: NAMELESS, spec: { ...primarySpec(), title: null, agent: 7 } }, { grant: GOOD, spec: genericSpec() },
    { grant: OBJECTS, spec: { ...primarySpec(), title: { toString: null }, agent: { toString: null } } }] };
  net.records.push({ author: H, kind: KIND_AGENTS, id: agentsRecord(body).id, version: 1, body, audience: [B] });
  await b.gateway.refresh();
  assert.deepEqual((await targetsOf(b)).map(one => one.id), [targetId(H, GOOD)]);
  for (const grant of [NAMELESS, OBJECTS]) assert.ok(b.logs.some(line => line.includes('不合目录的格式') && line.includes(grant)), grant);
});

test('each Antigravity grant selects the local proxy and keeps an independent target', async t => {
  const { h, b } = await setup(t);
  const { grant: first } = await h.self['agents.grant']({ machine: B, agent: AGY });
  const { grant: second } = await h.self['agents.grant']({ machine: B, agent: PRIMARY });
  await b.gateway.refresh();
  const targets = await targetsOf(b);
  assert.deepEqual(targets.map(target => target.id).sort(), [targetId(H, first), targetId(H, second)].sort());
  for (const target of targets) {
    assert.equal(target.location, `好友 · ${titleOf(ZYV)}`);
    assert.deepEqual(target.spec, proxySpec());
    assert.equal(b.gateway.proxies().get(target.id).agent, 'antigravity');
    await assert.rejects(b.open('acp-out', { target: target.id, participant: PARTICIPANT, connection: CONNECTION }), { code: 'not_found' });
  }
  await h.self['agents.revoke']({ grant: first });
  await b.gateway.refresh();
  assert.deepEqual((await targetsOf(b)).map(target => target.id), [targetId(H, second)]);
});

test('a catalog still advertising project-copy grants only lists the new proxy grant', async t => {
  const { net, h, b } = await setup(t);
  const { grant } = await h.self['agents.grant']({ machine: B, agent: AGY });
  const record = net.records.find(entry => entry.kind === KIND_AGENTS && entry.author === H);
  const oldGrant = 'b493d125-65a2-4bc6-866a-4a729b4f6172';
  record.body.agents.push({ grant: oldGrant, spec: { ...primarySpec(), agent: 'claude-sdk', title: 'Claude', plugin: 'claude' } });
  const oldAntigravity = '094ee996-27b1-435d-a86c-2ac704ea30a5';
  record.body.agents.push({ grant: oldAntigravity, spec: antigravitySpec() });
  await b.gateway.refresh();
  assert.deepEqual((await targetsOf(b)).map(target => target.id), [targetId(H, grant)]);
  await assert.rejects(b.open('acp-out', { target: targetId(H, oldGrant), participant: PARTICIPANT, connection: CONNECTION }), { code: 'not_found' });
  await assert.rejects(b.open('project-in', { target: targetId(H, oldAntigravity), participant: PARTICIPANT, turn: TURN }, { body: 'bundle' }), { code: 'not_found' });
  assert.deepEqual(b.opened, []);
});

test('each MCP Claude grant appears under the existing nickname and cannot use the remote project route', async t => {
  const { net, h, b } = await setup(t);
  const { grant } = await h.self['agents.grant']({ machine: B, agent: AGY });
  const record = net.records.find(entry => entry.kind === KIND_AGENTS && entry.author === H);
  const claudeGrants = ['b493d125-65a2-4bc6-866a-4a729b4f6172', '094ee996-27b1-435d-a86c-2ac704ea30a5'];
  for (const grant of claudeGrants)
    record.body.agents.push({ grant, spec: { ...primarySpec(), agent: 'claude-sdk', title: 'Claude', plugin: 'claude', friendMcp: true } });
  await b.gateway.refresh();
  const targets = await targetsOf(b), local = targets.filter(target => target.id !== targetId(H, grant));
  assert.deepEqual(local.map(target => target.id).sort(), claudeGrants.map(id => targetId(H, id)).sort());
  for (const target of local) {
    assert.equal(target.location, `好友 · ${titleOf(ZYV)}`);
    assert.deepEqual(target.spec, { agent: 'magpie-friend-claude', title: 'Claude', plugin: 'magpie', defaultModel: '', models: [], modes: [] });
    await assert.rejects(b.open('acp-out', { target: target.id, participant: PARTICIPANT, connection: CONNECTION }), { code: 'not_found' });
  }
  assert.deepEqual([...b.gateway.proxies().keys()].sort(), targets.map(target => target.id).sort());
  assert.deepEqual(b.opened, []);
});

test('the isolated friend link relays Antigravity MCP callbacks and interrupts them on revoke', { timeout: 10000 }, async t => {
  const { net, h, b } = await setup(t);
  const dir = await tempDir(t);
  const { id } = await b.coda.put({ kind: BRIDGE, key: 'local' }, { spec: {} });
  const proxy = createAgentProxy({ ...b.coda, plugin: { ...b.coda.plugin, state: dir } },
    { targets: b.gateway.proxies, bridge: () => id, refresh: b.gateway.refresh });
  await proxy.start();
  t.after(() => proxy.stop());
  await b.coda.stream(BRIDGE, 'mcp', proxy.reverseMcp);
  net.channels.set(`node:${B}`, { host: b.host });
  const { grant } = await h.self['agents.grant']({ machine: B, agent: AGY });
  const path = await readFile(join(dir, ADDRESS), 'utf8');
  const socket = createConnection(path);
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  const incoming = readFrames(Readable.toWeb(socket));
  const send = frame => socket.write(JSON.stringify(frame) + '\n');
  const { value: catalog } = await incoming.next();
  assert.deepEqual(catalog.targets.map(item => [item.id, item.agent]), [[targetId(H, grant), 'antigravity']]);
  send({ target: targetId(H, grant), participant: PARTICIPANT });
  await until(() => h.lend.opened.length === 1, '出借接口已打开');
  const call = h.lend.opened[0];
  call.push('{"ready":true}\n');
  assert.deepEqual((await incoming.next()).value, { ready: true });

  const callback = () => h.host.stream({ kind: BRIDGE, id: h.bridge.id }, 'mcp-local',
    new Request('http://stream?' + new URLSearchParams({ connection: call.params.connection }), {
      method: 'POST', body: JSON.stringify({ method: 'POST', body: '{}' }),
    }), { caller: { plugin: 'antigravity' } });
  const exchanged = Promise.withResolvers();
  h.lend.respond = async (_call, { body }) => {
    try {
      assert.equal(JSON.parse(await new Response(body).text()).method, 'initialize');
      exchanged.resolve(await (await callback()).json());
      return new Response(null, { status: 204 });
    } catch (error) {
      exchanged.reject(error);
      throw error;
    }
  };
  send({ acp: { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} } });
  const { value: request } = await incoming.next();
  assert.equal(request.request.method, 'POST');
  send({ mcpResult: request.mcp, result: { status: 200, body: 'controller result' } });
  assert.deepEqual(await exchanged.promise, { status: 200, body: 'controller result' });

  const cancelled = assert.rejects(callback());
  assert.ok((await incoming.next()).value.mcp);
  await h.self['agents.revoke']({ grant });
  await cancelled;
  assert.equal(call.aborted, true);
  for await (const frame of incoming) {
    if (frame.mcpCancel) continue;
    assert.match(frame.error, /撤销|断开/);
    return;
  }
  assert.fail('撤权后代理没有报告断开');
});

for (const oldBorrower of [true, false]) for (const oldHolder of [true, false]) {
  const label = (old) => old ? 'old' : 'new';
  test(`Core 56 negotiation: ${label(oldBorrower)} borrower × ${label(oldHolder)} holder`,
    { skip: !core || (oldBorrower || oldHolder) && !legacyPath ? '需要固定 Core 56 和旧 Friends 源码目录' : false }, async t => {
      const net = network();
      const h = await holder(t, net, { legacy: oldHolder, nativeOpen: async () => ({ output: new ReadableStream() }) });
      const b = await borrower(t, net, B, [friendOf(H, { node: 'node:nh' })], { legacy: oldBorrower });
      const { grant } = await h.self['agents.grant']({ machine: B, agent: PRIMARY });
      await b.gateway.refresh();
      const [legacy] = await targetsOf(b);
      assert.equal(legacy.spec.agent, 'magpie-friend-antigravity');
      const useRuntime = !oldBorrower && !oldHolder;
      if (!oldBorrower) assert.equal((await b.runtimeCatalog()).targets.length, Number(useRuntime));
      else assert.equal(await b.runtimeRecord(), undefined);
      if (useRuntime) {
        const { targets: [target] } = await b.runtimeCatalog();
        assert.deepEqual({ ...target, id: undefined }, {
          id: undefined, agent: 'antigravity', title: 'Antigravity', location: `好友 · ${titleOf(H)} · Antigravity`,
          models: [], defaultModel: '', efforts: [], isolated: true, runtime: { id: h.lend.provider.id, author: H },
        });
        const { body } = net.records.find(record => record.kind === KIND_AGENTS && record.author === H);
        assert.equal(body.v, 1);
        const [original] = body.agents, secondRuntime = randomUUID();
        body.agents.push(original, { grant, spec: { ...original.spec, isolatedRuntime: { ...original.spec.isolatedRuntime, target: secondRuntime } } });
        await b.gateway.refresh();
        assert.deepEqual((await b.runtimeCatalog()).targets.map(one => one.runtime.id), [target.runtime.id, secondRuntime]);
        assert.equal((await targetsOf(b)).length, 1);
      } else {
        const dir = await tempDir(t);
        const { id } = await b.coda.put({ kind: BRIDGE, key: 'local' }, { spec: {} });
        const createProxy = oldBorrower ? (await load(legacyPath, 'lib/claude-proxy.mjs')).createAgentProxy : createAgentProxy;
        const proxy = createProxy({ ...b.coda, plugin: { ...b.coda.plugin, state: dir } },
          { targets: b.gateway.proxies, bridge: () => id, refresh: b.gateway.refresh });
        await proxy.start();
        t.after(() => proxy.stop());
        const socket = createConnection(await readFile(join(dir, ADDRESS), 'utf8'));
        socket.on('error', () => {});
        t.after(() => socket.destroy());
        const frames = readFrames(Readable.toWeb(socket));
        assert.equal((await frames.next()).value.targets[0].id, targetId(H, grant));
        socket.write(JSON.stringify({ target: legacy.id, participant: PARTICIPANT }) + '\n');
        await until(() => h.lend.opened.length === 1);
        h.lend.opened[0].push('{"ready":true}\n');
        assert.deepEqual((await frames.next()).value, { ready: true });
        assert.equal(h.lend.opened[0].name, 'session');
        assert.deepEqual(b.opened.map(call => call.stream), ['acp-out']);
      }
    });
}


test('Core 56 runtime through Friends: workspace round trips, cancellation, resume and revoke replay',
  { skip: !corePath && '需要固定 Core 56 源码目录' }, async t => {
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
    const { grant } = await h.self['agents.grant']({ machine: B, agent: PRIMARY });
    const { grant: otherGrant } = await h.self['agents.grant']({ machine: C, agent: PRIMARY });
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
    t.diagnostic(JSON.stringify({ sample: 'FRIENDS_CORE56_RELAY_BASELINE', platform: process.platform, arch: process.arch,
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
    const { grant: secondGrant } = await h.self['agents.grant']({ machine: B, agent: AGY });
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

test('fixed Core 56 projects the Friends gateway and strips the identity needed for remote admission',
  { skip: !corePath && '需要固定 Core 56 源码目录' }, async t => {
    const [{ Protocols }, { ProtocolMirror }, { ProtocolCalls }, { AgentResources }, { openDatabase },
      { streamCaller }, { originHeader, STREAM_ORIGIN }, { RuntimeExecutions }] = await Promise.all([
      'components/protocols/protocols', 'components/protocols/mirror', 'components/protocols/calls', 'components/session-config/agent-resources',
      'storage/database', 'transport/record-streams', 'adapters/http-stream', 'components/session-config/runtime-executions',
    ].map(path => load(corePath, `src/${path}.mjs`)));
    const net = network(), h = await holder(t, net, { nativeOpen: async () => assert.fail('Core must reject before opening the runtime') });
    const hub = await borrower(t, net, B, [friendOf(H, { node: 'node:nh' })]);
    await h.self['agents.grant']({ machine: B, agent: PRIMARY });
    await hub.gateway.refresh();
    const { id, spec, status } = await hub.runtimeRecord(), record = { kind: RUNTIME_GATEWAY, id };
    const { AGENT_RUNTIME_GATEWAY_PROTOCOL: definition } = core;
    const db = openDatabase(':memory:', { self: () => TEST_OWNER });
    t.after(() => db.close());
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 277);
    const protocols = new Protocols({ db, self: () => TEST_OWNER, changed() {}, defined: [definition] });
    protocols.bind(record.kind);
    protocols.put({ ...record, spec, status }, 'friends', 'local');
    const { record: published } = db.recordDirectory.get({ author: TEST_OWNER, kind: protocols.types.get(record.kind).plural, id });
    assert.deepEqual(published.body, { plugin: 'friends', spec: {}, status });

    const contexts = [];
    const providers = {
      admit() {},
      call(_plugin, _method, [request], { caller }) {
        contexts.push(caller);
        return hub.host.call(request.record, request.operation, request.input, { caller });
      },
      stream(_plugin, ref, name, { method, path, headers, body, caller, signal }) {
        contexts.push(caller);
        return hub.host.stream(ref, name, new Request(`http://gateway${path}`, { method, headers, signal, ...(body ? { body, duplex: 'half' } : {}) }), { caller });
      },
    };
    const local = new ProtocolCalls({ protocols, providers, self: () => TEST_OWNER, mirror: {
      resolve: ref => ({ ...ref, owner: TEST_OWNER }), place: async ref => ({ ...ref, owner: TEST_OWNER }),
    } });
    const { result: catalog } = await local.query(record, 'catalog', {}, randomUUID(), { parent: record });
    const [target] = catalog.targets;
    assert.deepEqual(target.runtime, { id: h.lend.provider.id, author: H });
    await assert.rejects(local.query(record, 'catalog', {}, randomUUID(), { plugin: 'ordinary', parent: { kind: 'plugin', id: 'ordinary' } }), { code: 'forbidden' });
    const opts = { method: 'GET', owner: TEST_OWNER, signal: new AbortController().signal,
      search: `?target=${target.id}&connection=${CONNECTION}&participant=${PARTICIPANT}` };

    const projection = { ...published.body, id, owner: TEST_OWNER, version: published.version };
    const projects = [randomUUID(), randomUUID()];
    for (const machine of projects) {
      const reads = [], self = () => machine;
      const peerProtocols = { types: protocols.types, get: () => null, list: () => [], local: () => true };
      const mirror = new ProtocolMirror({ protocols: peerProtocols, self, changed() {} });
      mirror.register(definition);
      mirror.records = { named: (_plural, key) => key === id ? [projection] : [], heard: () => new Map([[TEST_OWNER, Date.now()]]) };
      mirror.receive(definition, [projection], [id]);
      const signedPeer = { backend: machine, device: `backend:${machine}` };
      const peer = new ProtocolCalls({ protocols: peerProtocols, mirror, self, crossing: {
        postCall: ({ owner }, request, options) => {
          assert.equal(owner, TEST_OWNER);
          return local.receive(request, { caller: machine, signal: options.signal });
        },
        openStream: ({ owner }, ref, name, { origin, ...request }) => {
          assert.equal(owner, TEST_OWNER);
          return local.open(ref, name, { ...request, here: true, caller: streamCaller(signedPeer, { [STREAM_ORIGIN]: originHeader(origin) }) });
        },
      } });
      const resources = new AgentResources({ agents: { installed: () => [] }, machineId: self, protocols: peerProtocols, mirror,
        protocolCalls: peer, watch: () => () => {}, log: (...args) => reads.push(args) });
      t.after(() => resources.close());
      await resources.reading.get(id);
      assert.deepEqual(contexts.at(-1), { machine, parent: record });
      assert.equal(reads.length, 1);
      assert.deepEqual(resources.others(), []);
      await assert.rejects(peer.open(record, 'runtime-out', { ...opts, caller: {} }), { code: 'forbidden' });
      const backendContext = contexts.at(-1);
      await assert.rejects(peer.open(record, 'runtime-out', { ...opts, caller: streamCaller({ device: 'client' }, {}) }), { code: 'forbidden' });
      assert.deepEqual(contexts.at(-1), backendContext, 'forwarding erased the original client role');
      await assert.rejects(peer.open(record, 'runtime-out', { ...opts, caller: { plugin: 'ordinary' } }), { code: 'forbidden' });
    }
    assert.deepEqual(hub.opened, []);

    // The current bridge can check its machine grant, but its next call enters the
    // lender's Core as a plugin and loses the friend principal before execution.
    protocols.types.register(core.AGENT_RUNTIME_PROTOCOL);
    const lenderMachine = randomUUID();
    const lender = new ProtocolCalls({ self: () => lenderMachine,
      protocols: { types: protocols.types, get: () => ({ ...h.lend.provider, provider: 'antigravity' }) },
      providers: { stream: () => assert.fail('lender execution must reject a plugin principal') },
    });
    lender.runtimeExecutions = new RuntimeExecutions({ store: { run() {} }, now: Date.now });
    h.lend.respond = ({ ref, name }, { search, signal }) => lender.open(ref, name, {
      method: 'GET', search, signal, here: true, caller: streamCaller({ plugin: 'friends' }, {}),
    });
    await assert.rejects(local.open(record, 'runtime-out', { ...opts, caller: {} }), { code: 'forbidden', message: '隔离执行需要已认证的后端调用方' });
    assert.equal(h.lend.opened.length, 1);
  });

test('fixed Core 56 lists duplicate gateway targets but keeps a saved gateway binding for resume and lookup',
  { skip: !corePath && '需要固定 Core 56 源码目录' }, async t => {
    const [{ AgentResources }, { executionRoute, refreshExecution }, { generateIdentity, signCert }] = await Promise.all([
      'components/session-config/agent-resources', 'components/session-config/remote-runtime', 'domain/accord',
    ].map(path => load(corePath, `src/${path}.mjs`)));
    const now = Date.now(), agent = 'antigravity', machine = randomUUID(), alternate = randomUUID();
    const gateway = randomUUID(), second = randomUUID(), here = randomUUID(), grant = randomUUID(), runtime = { id: randomUUID(), author: H };
    const offer = { id: targetId(H, `${grant}\0${runtime.id}`), agent, title: 'Agent', location: 'Friends',
      models: [], defaultModel: '', efforts: [], isolated: true, runtime };
    const project = (id, owner) => [id, { owner, object: { id, provider: 'friends', spec: {}, status: { catalogRevision: 'one' } } }];
    const heard = new Map([[machine, now], [alternate, now]]);
    const remote = new Map([[RUNTIME_GATEWAY, new Map([project(second, alternate), project(gateway, machine)])]]);
    const resources = new AgentResources({ agents: { installed: () => [] }, machineId: () => here, store: { now: () => now },
      protocols: { get: () => null, list: () => [] }, mirror: { present() {}, remote, records: { heard: () => heard } },
      protocolCalls: { query: async () => ({ result: { targets: [offer] } }) }, watch: () => () => {} });
    t.after(() => resources.close());
    await Promise.all(resources.reading.values());
    assert.deepEqual(resources.listed().map(entry => entry.gateway), [second, gateway]);
    assert.equal(resources.startTarget(agent, offer.id).gateway, second);

    const binding = { mode: 'remote-mcp', provider: { kind: 'gateway', gateway, machine }, target: offer.id, agent, runtime };
    assert.equal(resources.runtimeTarget(binding).gateway, gateway);
    heard.set(machine, now - 4 * 60_000);
    assert.throws(() => resources.runtimeTarget(binding), { code: 'peer_offline' });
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

test('Core 56 Friends gateway runs actual agy and returns the project workspace MCP result', {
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
  await h.self['agents.grant']({ machine: B, agent: PRIMARY });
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

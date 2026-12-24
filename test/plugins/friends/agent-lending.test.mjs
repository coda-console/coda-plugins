// 借给好友的 Agent 的出借端（lib/agent-lending.mjs）：授权、定向目录、好友桥、撤权。在测试宿主里整段跑：签名与撤回经真实的网关内部入口；
// 本机 Accord 是替身（好友表里两台已互认的好友机器 F1M、F2M，一台没互认的 F3M）；本机 coda/agent@1 记录与它们的变化由测试摆放；
// 运行时的流与清理是替身。记录参数与请求体，响应体由测试推送。
import { TEST_OWNER, createMockCoda } from '../../helpers/mock-coda.mjs';
import assert from 'node:assert/strict';
import { AGENT_PROTOCOL, definitionProblem } from '@coda-console/protocol/protocol';
import { pointProblem } from '@coda-console/protocol/validate';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { readFrames } from '@coda-console/protocol/frames';
import { AGENT, BRIDGE, BRIDGE_ENTRY_ID, KIND_BRIDGE_ENTRY, RUNTIME, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
import { createAgentGateway } from '../../../plugins/friends/lib/agent-gateway.mjs';
import { createGateway } from '../../../plugins/friends/lib/gateway.mjs';
import { createHolder } from '../../../plugins/friends/lib/rpc-holder.mjs';
import { KIND_AGENTS, KIND_AGENT_TARGETS, agentsId, targetId, verifyAgentTargets } from '../../../plugins/friends/lib/rpc-format.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';
import { requestOf } from '../../../plugins/friends/lib/request-log.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
const ACCORD = 'coda/accord@1';
const key = c => `ed25519:${c.repeat(64)}`;
// MK 是本机的机器钥匙；F1M、F2M 是两台已互认的好友机器，F3M 没互认，STRANGER 不是好友。
const MK = key('c'), F1 = key('1'), F2 = key('2'), F3 = key('3'), F1M = key('4'), F2M = key('5'), F3M = key('6'), STRANGER = key('9');
const FRIENDS = [{ node: 'n1', author: F1, bound: true, machine: F1M, certified: true }, { node: 'n2', author: F2, bound: true, machine: F2M, certified: false },
  { node: 'n3', author: F3, bound: false, machine: F3M, certified: true }];
const AGY_RUNTIME = 'antigravity/friend-runtime@1';
const CLAUDE = '00000000-0000-4000-8000-010000000001', PRIMARY = '00000000-0000-4000-8000-010000000002', CODEX = '00000000-0000-4000-8000-010000000003', AGY = '00000000-0000-4000-8000-010000000004';
const PARTICIPANT = '11111111-1111-4111-8111-111111111111', CONNECTION = '22222222-2222-4222-8222-222222222222', TURN = '33333333-3333-4333-8333-333333333333';
const FORGED = '44444444-4444-4444-8444-444444444444';
const primarySpec = (more = {}) => ({ agent: 'antigravity', title: 'Antigravity 测试实例', plugin: 'antigravity', defaultModel: 'opus', models: [{ id: 'opus', name: 'Opus', efforts: [], options: [] }], modes: [{ id: 'default' }], tiers: null, ...more });
const antigravitySpec = (more = {}) => ({ agent: 'antigravity', title: 'Antigravity', plugin: 'antigravity', defaultModel: 'gemini', models: [{ id: 'gemini', name: 'Gemini', efforts: [], options: [] }], modes: [{ id: 'default' }, { id: 'auto' }], tiers: null, ...more });
const claudeSpec = () => ({ ...primarySpec(), title: 'Claude', agent: 'claude-sdk', plugin: 'claude' });
const agentRecord = (id, spec) =>({ kind: AGENT, id, owner: TEST_OWNER, location: 'local', plugin: 'coda', local: true, spec, status: {}, version: '1' });
const fail = (code, message, effects = 'none') => Object.assign(new Error(message), { code, effects });
const until = async (check, what = '条件') => {
  for (let i = 0; i < 400; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  throw new Error(`等不到：${what}`);
};

// 本机 Accord：本机没绑个人身份（作者就是机器钥匙 MK）；记录按 (作者, kind, id) 存最新版本，受众为空是撤回；本机的发布与撤回记在 calls。
// `publishError` 给了就以它拒绝发布；`setFriends` 换掉好友表并告诉监听。
function accordFake() {
  const fake = { records: [], calls: [], entries: [], listeners: new Set(), friends: structuredClone(FRIENDS) };
  const entry = () => ({ kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true, spec: { author: MK }, status: { friends: structuredClone(fake.friends), certificate: null } });
  Object.assign(fake, {
    get: async () => entry(),
    query: async (ref, operation, input) => {
      assert.deepEqual([ref.kind, operation], [ACCORD, 'records']);
      const rows = fake.records.filter(r => r.kind === input.kind && (input.author === undefined || r.author === input.author) && (input.id === undefined || r.id === input.id));
      return { records: structuredClone(rows.map(({ audience, ...rest }) => rest)), truncated: false };
    },
    call: async (ref, operation, input) => {
      assert.deepEqual([ref.kind, operation, input.signer, input.expectAuthor], [ACCORD, 'publish', 'machine', MK]);
      if (fake.publishError) throw fake.publishError;
      // 好友桥入口另记（见 the bridge entry 用例），calls 只记目录。
      if (input.kind === KIND_BRIDGE_ENTRY) return (fake.entries.push(structuredClone(input)), { author: MK, kind: input.kind, id: input.id, version: fake.entries.length, audience: input.audience });
      fake.calls.push(structuredClone(input));
      const at = fake.records.findIndex(r => r.author === MK && r.kind === input.kind && r.id === input.id), version = (at < 0 ? 0 : fake.records[at].version) + 1;
      if (at >= 0) fake.records.splice(at, 1);
      if (input.audience.length) fake.records.push({ author: MK, kind: input.kind, id: input.id, version, body: structuredClone(input.body), audience: [...input.audience], local: true });
      return { author: MK, kind: input.kind, id: input.id, version, audience: input.audience };
    },
    watch: async (_kind, listener) => {
      fake.listeners.add(listener);
      await listener({ type: 'ADDED', id: 'local', entry: entry() });
      return { dispose: () => fake.listeners.delete(listener) };
    },
    setFriends: async friends => {
      fake.friends = structuredClone(friends);
      for (const listener of fake.listeners) await listener({ type: 'MODIFIED', id: 'local', entry: entry() });
    },
  });
  return fake;
}

// Coda 出借端那一半：开流记下记录、流名、查询参数、请求体（带了 Range 的连它）；write 形状读完请求体回 204，read 形状给一条由测试推送的响应体。
// 中止（signal）与读的一方取消都记下来；`refuse` 给了就以它拒绝开流；`respond` 给了就由它给出应答（拿到开流的参数，请求体由它读）。forget 记下寻址与输入（按协议定义校验），`forgetError` 给了就以它失败。
function lendingFake(store) {
  const fake = { opened: [], forgets: [], refuse: null, forgetError: null };
  fake.open = async (ref, name, { search, body, headers, signal, delegateFriend } = {}) => {
    const call = { ref: structuredClone(ref), name, params: Object.fromEntries(new URLSearchParams(search)), method: body === undefined ? 'GET' : 'POST', contentType: headers?.['content-type'],
      ...(delegateFriend ? { delegateFriend } : {}),
      ...(headers?.range ? { range: headers.range } : {}) };
    fake.opened.push(call);
    if (fake.refuse) throw fake.refuse;
    signal?.addEventListener('abort', () => { call.aborted = true; }, { once: true });
    if (fake.respond) return fake.respond(call, { search, body, headers, signal });
    if (body !== undefined) {
      call.body = await new Response(body).text();
      return fake.write ? fake.write(call, signal) : new Response(null, { status: 204 });
    }
    let controller;
    const stream = new ReadableStream({ start(c) { controller = c; }, cancel() { call.canceled = true; } });
    Object.assign(call, { push: text => controller.enqueue(typeof text === 'string' ? new TextEncoder().encode(text) : text), close: () => controller.close(), fail: e => controller.error(e) });
    return new Response(stream, { status: 200, headers: { 'content-type': name === 'acp-out' ? 'application/x-ndjson' : 'application/octet-stream' } });
  };
  fake.forget = async (ref, input) => {
    assert.equal(pointProblem(AGENT_PROTOCOL.operations.forget.input, input, 'forget'), null);
    // 调到 forget 时这份授权已经落盘为已撤。
    fake.forgets.push({ ref: structuredClone(ref), input, revokedFirst: (await store.getAgentGrant(input.grant))?.revokedAt !== undefined });
    if (fake.forgetError) throw fake.forgetError;
    return {};
  };
  return fake;
}

// `streamError` 给了，登记那条桥流时以它失败（桥没就绪）；`watchErrors` 是前几次订阅 Agent 记录各以什么失败。定时兜底由测试经 `tick` 推。
// `platform` 是出借端的系统（默认 darwin，同 macOS 上的原行为；Linux 的用例传 linux）。
async function setup(t, { dir, streamError, watchErrors = [], platform = 'darwin', runtime = null, noAgyRuntime = false, isolated, clock, records = [], remoteAgents = [], publishError } = {}) {
  if (!dir) {
    dir = await mkdtemp(join(tmpdir(), 'friends-lending-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
  }
  const accord = Object.assign(accordFake(), { publishError }), agents = new Map([[CLAUDE, agentRecord(CLAUDE, claudeSpec())], [PRIMARY, agentRecord(PRIMARY, primarySpec())], [AGY, agentRecord(AGY, antigravitySpec())], [CODEX,agentRecord(CODEX, { ...primarySpec(), agent: 'codex', title: 'Codex', plugin: 'codex' })], ...remoteAgents.map(record => [record.id, record])]);
  const store = createRpcStore(dir), lend = lendingFake(store), host = createMockCoda({
    plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols }, records: [...(isolated ? [isolated] : []), ...records],
  });
  const watchers = new Set(), ticks = [];
  const coda = { ...host.coda,
    list: async (kind, options) => kind === AGENT ? structuredClone([...agents.values()]) : kind === 'claude/friend-runtime@1' && runtime ? [runtime]
        : kind === AGY_RUNTIME ? (noAgyRuntime ? [] : [{ kind, id: 'agy-native', local: true, plugin: 'antigravity' }]) : host.coda.list(kind, options),
    stream: async (kind, name, fn) => { if (streamError?.name === name) throw streamError.error; return host.coda.stream(kind, name, fn); },
    get: async ref => {
      if (ref.kind === ACCORD) return accord.get();
      if (ref.kind !== AGENT) return host.coda.get(ref);
      if (!agents.has(ref.id)) throw fail('not_found', `没有记录 ${AGENT}/${ref.id}`);
      return structuredClone(agents.get(ref.id));
    },
    query: accord.query,
    call: (ref, operation, input) => ref.kind === ACCORD ? accord.call(ref, operation, input) : (assert.deepEqual([ref.kind, operation], [[runtime?.kind, AGY_RUNTIME].includes(ref.kind) ? ref.kind : AGENT, 'forget']), lend.forget(ref, input)),
    watch: async (kind, listener, options) => {
      if (kind === ACCORD) return accord.watch(kind, listener);
      if (kind !== AGENT) return host.coda.watch(kind, listener, options);
      if (watchErrors.length) throw watchErrors.shift();
      watchers.add(listener);
      return { dispose: () => watchers.delete(listener) };
    },
    openStream: lend.open };
  const gw = createGateway(coda, dir), errors = [];
  await gw.start();
  const timers = clock?.timers ?? { setInterval: fn => (ticks.push(fn), ticks.length), clearInterval: () => {} };
  const lending = createLending(coda, { runtimeGateway: () => FORGED, store, signRpc: gw.signRpc, retractRpc: gw.retractRpc, onAccord: gw.onAccord, onError: e => errors.push(e), timers, platform, now: clock?.now });
  t.after(async () => { lending.stop(); gw.stop(); await host.close(); });
  let startError = null;
  await lending.start().catch(e => { if (!streamError) throw e; startError = e; });
  const [bridge] = await host.coda.list(BRIDGE, { scope: 'local' });
  // 好友机器 `machine` 经好友通道打开桥的一条流（宿主核过的身份在 ctx.caller.friend）；`caller` 给了就用它（测非好友来访）。
  const open = (name, params, { machine, body, signal, caller, headers = {}, suffix = '' } = {}) => host.stream({ kind: BRIDGE, id: bridge.id }, name,
    new Request(`http://stream${suffix}?${new URLSearchParams(params)}`, { method: body === undefined ? 'GET' : 'POST', signal,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/x-ndjson' }), ...headers }, ...(body === undefined ? {} : { body, duplex: 'half' }) }),
    { caller: caller ?? { friend: { author: null, machine, bindingAuthor: machine, channel: 'node:n', scope: 'coda-tailnet/x' } } });
  // Agent 记录变了：换掉、告诉监听；`plugin` 是条目的提供方，`local` 为 false 是远端的记录。
  const changeAgent = (id, spec, plugin = 'coda', local = true) => {
    if (spec) agents.set(id, { ...agentRecord(id, spec), plugin, local }); else agents.delete(id);
    for (const listener of watchers) listener({ type: spec ? 'MODIFIED' : 'DELETED', id, entry: spec ? agents.get(id) : null });
  };
  return { dir, accord, store, lend, host, lending, bridge, open, errors, changeAgent, startError, tick: () => ticks.at(-1)?.(), self: lending.self, coda, gw, timers, platform };
}
const catalogs = accord => accord.records.filter(r => r.kind === KIND_AGENTS);
const ROOT = { kind: 'rootAuthor', key: F1 };
// 新授权只授给根身份；升级前已落盘的单机授权由预置的 grants.json 行代表（兼容读、撤销、目录与好友桥准入）。
async function legacyGrant(h, machine, agent, { catalog = true, label } = {}) {
  const { entry } = await h.store.addAgentGrant({ holder: { machine: MK }, agent, createdAt: 0, friendMcp: agent === CLAUDE,
    ...(label === undefined ? { grantee: machine } : { subject: { kind: 'machine', key: machine }, label }) });
  if (catalog) {
    h.tick();
    await until(() => h.accord.records.some(r => r.audience[0] === machine && r.body.agents.some(one => one.grant === entry.id)), '旧单机授权的目录');
  }
  return (await h.self['agents.list']()).grants.find(one => one.grant === entry.id);
}
const read = async reader => new TextDecoder().decode((await reader.read()).value);

test('the bridge protocol is valid, exposes its friend streams and only reads coda/agent@1', () => {
  const definition = manifest.contributes.protocols.find(one => one.name === BRIDGE);
  assert.equal(definitionProblem(definition, { namespace: 'friends', where: BRIDGE }), null);
  const streams = ['acp-out', 'acp-in', 'project-in', 'project-out', 'attachment-in', 'file-out'];
  assert.deepEqual(Object.keys(definition.streams).sort(), [...streams, 'mcp-local', 'packet-budget', 'packet-claim', 'quota-summary', 'runtime-in', 'runtime-out', 'session-v2'].sort());
  for (const name of streams) {
    const stream = definition.streams[name];
    const own = AGENT_PROTOCOL.streams[name];
    assert.deepEqual([stream.shape, stream.frames], [own.shape, own.frames], name);
    // 同 coda/agent@1 的那条，只是 grant 必填。
    assert.deepEqual(stream.input.required, ['grant', ...own.input.required], name);
    // 各参数的约束也同那条（说明文字不比）。
    const bare = ({ properties }) => Object.fromEntries(Object.entries(properties).filter(([key]) => key !== 'callback').map(([key, { description, ...rest }]) => [key, rest]));
    assert.deepEqual(bare(stream.input), bare(own.input), name);
  }
  assert.equal(definition.streams['session-v2'].shape, 'http');
  assert.equal(definition.streams['session-v2'].subprotocol, 'coda-friend-session/2');
  assert.deepEqual(definition.permissions['mcp-local'].streams, ['mcp-local']);
  assert.deepEqual(manifest.contributes.friendStreams, [{ kind: 'friends/session-share@1', streams: ['share'] },
    { kind: 'coda/agent-runtime-gateway@1', streams: ['runtime-out', 'runtime-in', 'runtime-result'] },
    { kind: 'coda/agent-runtime@1', streams: ['runtime-out', 'runtime-in', 'runtime-result'] },
    { kind: BRIDGE, streams: [...streams, 'runtime-out', 'runtime-in', 'session-v2', 'quota-summary', 'packet-claim', 'packet-budget'] },
    { kind: 'friends/packaged-access@1', streams: ['incoming-discovery', 'incoming-use'] }]);
  assert.deepEqual(definition.streams['quota-summary'].input.required, ['grant']);
  assert.equal(definition.streams['quota-summary'].shape, 'read');
  assert.deepEqual(manifest.uses['coda/agent-quota@1'], ['read']);
  assert.deepEqual(manifest.uses['coda/resource@1'], ['read']);
  assert.ok(manifest.contributes.protocolImplementations.includes(BRIDGE));
  assert.ok(manifest.contributes.reservedAccordKinds.includes(KIND_AGENTS));
  assert.deepEqual(manifest.uses[AGENT], ['read']);
  assert.equal(manifest.contributes.agentWorkspaceDriver, undefined);
  assert.equal(manifest.engines.coda, 102);
});

// 好友桥入口：不论有没有 Agent 授权，启动就以机器钥匙公开发 { v: 1, holder, bridge }，互认好友据此找到本机的桥（领红包）；
// 不往旧的定向目录里塞空的 agents。好友表变了再核一次，内容没变不重发，上次没发出去的这时补上。
test('the bridge entry is published at start with no grant at all, public and machine-signed; a friend table update republishes only when it was not sent', async t => {
  const h = await setup(t);
  await until(() => h.accord.entries.length === 1, '启动时发出桥入口');
  assert.deepEqual(h.accord.entries, [{ kind: KIND_BRIDGE_ENTRY, id: BRIDGE_ENTRY_ID, body: { v: 1, holder: MK, bridge: h.bridge.id }, audience: ['public'],
    signer: 'machine', expectAuthor: MK }]);
  assert.deepEqual(h.accord.calls, [], '零授权不发任何目录');
  await h.accord.setFriends([...FRIENDS, { node: 'n9', scope: 'tailnet/x', author: key('9'), bound: true, machine: key('8'), certified: true }]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.accord.entries.length, 1, '内容没变不重发');
  assert.ok(manifest.contributes.reservedAccordKinds.includes(KIND_BRIDGE_ENTRY), '机器钥匙直签要保留这个种类');

  const failed = await setup(t, { publishError: Object.assign(new Error('Accord 暂时不在'), { code: 'service_unavailable' }) });
  await until(() => failed.errors.some(e => e.code === 'service_unavailable'), '启动时发不出去记下错误');
  assert.deepEqual(failed.accord.entries, []);
  delete failed.accord.publishError;
  await failed.accord.setFriends(FRIENDS);
  await until(() => failed.accord.entries.length === 1, '好友表更新时补发');
});

// 启动时桥入口遇到临时错误、此后好友表一直不变：定时兜底补发，发成了就不再重发。
test('a bridge entry the start failed to publish is published by the next tick while the friend table stays the same', async t => {
  const h = await setup(t, { publishError: Object.assign(new Error('Accord 暂时不在'), { code: 'service_unavailable' }) });
  await until(() => h.errors.some(e => e.code === 'service_unavailable'), '启动时发不出去记下错误');
  assert.deepEqual(h.accord.entries, []);
  delete h.accord.publishError;
  await h.tick();
  await until(() => h.accord.entries.length === 1, '定时兜底补发桥入口');
  assert.deepEqual(h.accord.entries[0].body, { v: 1, holder: MK, bridge: h.bridge.id });
  await h.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.accord.entries.length, 1, '发成了就不再重发');
});

test('Agent grants go only to a certified friend root: the machine forms are refused as invalid input, nothing is written for a refusal', async t => {
  const h = await setup(t);
  const refused = async (input, code, text) => assert.rejects(h.self['agents.grant'](input),
    error => error.code === code && error.effects === 'none' && (!text || text.test(error.message)), JSON.stringify(input));
  const noMachine = /不支持按单台机器授出/;
  await refused({ machine: F1M, agent: PRIMARY }, 'invalid_input', noMachine);
  await refused({ subject: { kind: 'machine', key: F1M }, agent: PRIMARY }, 'invalid_input', noMachine);
  await refused({ subject: ROOT, machine: F1M, agent: PRIMARY }, 'invalid_input', noMachine);
  await refused({ agent: PRIMARY }, 'invalid_input', noMachine);
  await refused({ subject: { kind: 'machine', key: F1M }, agent: CODEX }, 'invalid_input', noMachine);
  await refused({ subject: { kind: 'rootAuthor', key: 'nope' }, agent: PRIMARY }, 'invalid_input', /rootAuthor/);
  await refused({ subject: { ...ROOT, extra: true }, agent: PRIMARY }, 'invalid_input', /rootAuthor/);
  await refused({ subject: ROOT, agent: '00000000-0000-4000-8000-010000000005' }, 'not_found');
  await refused({ subject: { kind: 'rootAuthor', key: F3 }, agent: PRIMARY }, 'invalid_input', /已互认/);
  await refused({ subject: { kind: 'rootAuthor', key: F2 }, agent: PRIMARY }, 'invalid_input', /已互认/);
  await refused({ subject: { kind: 'rootAuthor', key: STRANGER }, agent: PRIMARY }, 'invalid_input', /已互认/);
  assert.deepEqual(await h.store.listAgentGrants(), []);
  assert.deepEqual(h.accord.calls, []);
  const granted = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY });
  assert.deepEqual({ ...granted, grant: 'G', createdAt: 0 }, { grant: 'G', subject: ROOT, label: '', target: targetId(MK, granted.grant), agent: PRIMARY, createdAt: 0, shareQuota: true, holder: TEST_OWNER, status: 'available' });
  assert.equal((await h.store.listAgentGrants()).length, 1);
  assert.deepEqual(await h.self['agents.list'](), { grants: [{ ...granted, idempotentRequests: true }] }, 'a grant held here is listed as requestId-idempotent');
  // exec 的授权列表看不见它。
  assert.deepEqual(await h.store.listGrants(), []);
});

test('a stored machine grant is listed and revoked as before and is never widened to the root identity', async t => {
  const h = await setup(t);
  const old = await legacyGrant(h, F1M, PRIMARY);
  assert.deepEqual({ ...old, grant: 'G', createdAt: 0 }, { grant: 'G', machine: F1M, subject: { kind: 'machine', key: F1M }, label: '', target: targetId(MK, old.grant), agent: PRIMARY, createdAt: 0, shareQuota: true, holder: TEST_OWNER, status: 'available',
    idempotentRequests: true });
  // 同一位好友再新建一条根身份授权是另一条，旧行不被改写成根身份。
  const root = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY });
  assert.notEqual(root.grant, old.grant);
  assert.deepEqual((await h.store.getAgentGrant(old.grant)).grantee, F1M);
  assert.equal((await h.store.getAgentGrant(old.grant)).subject, undefined);
  assert.deepEqual((await h.self['agents.list']()).grants.map(one => one.subject), [{ kind: 'machine', key: F1M }, ROOT]);
  await h.self['agents.revoke']({ grant: old.grant });
  assert.equal((await h.store.getAgentGrant(old.grant)).revokedAt !== undefined, true);
  assert.equal((await h.store.getAgentGrant(root.grant)).revokedAt, undefined);
});

test('the directed catalog: one record per granted machine, signed by the machine key with that machine alone as audience, listing its grants with the agent spec and the bridge; republished as the agent changes, withdrawn as the last grant goes', async t => {
  const h = await setup(t);
  const first = await legacyGrant(h, F1M, PRIMARY);
  assert.deepEqual(catalogs(h.accord), [{ author: MK, kind: KIND_AGENTS, id: agentsId(F1M), version: 1, local: true, audience: [F1M],
    body: { v: 1, holder: MK, grantee: F1M, bridge: h.bridge.id, agents: [{ grant: first.grant, spec: primarySpec({ friendMcp: true }) }] } }]);
  // 同一份再授不重发。
  await legacyGrant(h, F1M, PRIMARY);
  assert.equal(h.accord.calls.length, 1);
  const second = await legacyGrant(h, F2M, PRIMARY);
  assert.notEqual(second.grant, first.grant);
  const of = machine => catalogs(h.accord).find(r => r.audience[0] === machine);
  assert.deepEqual(catalogs(h.accord).map(r => r.audience), [[F1M], [F2M]], 'each machine is the only audience of its own record');
  assert.deepEqual(of(F2M).body.agents.map(one => one.grant), [second.grant]);
  // Agent 记录的模型变了：两台的目录都跟着重发。
  h.changeAgent(PRIMARY, primarySpec({ defaultModel: 'sonnet' }));
  await until(() => catalogs(h.accord).every(r => r.body.agents[0].spec.defaultModel === 'sonnet'), '目录重发');
  assert.deepEqual(catalogs(h.accord).map(r => r.version), [2, 2]);
  // 撤掉给 F1M 的：它的目录撤回，F2M 的不动。
  await h.self['agents.revoke']({ grant: first.grant });
  assert.deepEqual(catalogs(h.accord).map(r => r.audience), [[F2M]]);
  assert.deepEqual(h.accord.calls.at(-1), { kind: KIND_AGENTS, id: agentsId(F1M), body: {}, audience: [], signer: 'machine', expectAuthor: MK });
  assert.equal(of(F2M).version, 2);
});

test('a grant whose catalog did not go out is on disk but answered as catalog pending with the reason, never as available; the catalog follows once it can, and a body over the limit says no retry will send it', async t => {
  const h = await setup(t);
  h.accord.publishError = fail('service_unavailable', 'Accord 暂时不可用');
  const pending = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY });
  assert.equal(pending.status, 'catalog_pending');
  assert.match(pending.catalogError, /Accord 暂时不可用/);
  assert.deepEqual((await h.store.listAgentGrants()).map(row => row.id), [pending.grant], 'the grant is on disk');
  assert.deepEqual(targetsOf(h.accord, F1), []);
  h.accord.publishError = null;
  h.tick();
  await until(() => targetsOf(h.accord, F1).length === 1, '目录补发');
  const [again] = (await h.self['agents.list']()).grants;
  assert.deepEqual([again.grant, again.status, again.catalogError], [pending.grant, 'available', undefined]);
  // 正文超过上限：同样落盘、待同步，原因写明重试也发不出去。
  h.changeAgent(PRIMARY, primarySpec({ title: 'x'.repeat(70_000) }));
  const huge = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY });
  assert.equal(huge.status, 'catalog_pending');
  assert.match(huge.catalogError, /超过上限.*重试也发不出去/);
});

test('the bridge refuses, before opening anything, a machine the grant is not for, a forged grant, another machine\'s grant, a stranger and a caller that is no friend', async t => {
  const h = await setup(t);
  const { grant: mine } = await legacyGrant(h, F1M, PRIMARY);
  const { grant: theirs } = await legacyGrant(h, F2M, PRIMARY);
  const tries = [
    ['F2M 拿 F1M 的授权', { grant: mine }, { machine: F2M }],
    ['F1M 拿 F2M 的授权', { grant: theirs }, { machine: F1M }],
    ['伪造的授权号', { grant: FORGED }, { machine: F1M }],
    ['不是好友的机器', { grant: mine }, { machine: STRANGER }],
    ['没互认的机器', { grant: mine }, { machine: F3M }],
    ['好友的作者冒充机器', { grant: mine }, { machine: F1 }],
    ['本机的插件', { grant: mine }, { caller: { plugin: 'other', machine: TEST_OWNER } }],
    ['本机客户端', { grant: mine }, { caller: { local: true } }],
  ];
  for (const [why, params, options] of tries) {
    for (const [name, more] of [['acp-out', { participant: PARTICIPANT, connection: CONNECTION }], ['acp-in', { connection: CONNECTION }], ['project-in', { participant: PARTICIPANT, turn: TURN }],
      ['project-out', { participant: PARTICIPANT, turn: TURN }]]) {
      const body = name.endsWith('-in') ? 'x' : undefined;
      await assert.rejects(h.open(name, { ...more, ...params }, { ...options, body }), error => error.code === 'forbidden' && error.effects === 'none', `${why} ${name}`);
    }
  }
  assert.deepEqual(h.lend.opened, [], 'nothing reached the agent record');
  assert.equal(h.lending.streams(), 0);
  // 自报的身份不算：请求里没有可写机器的参数，多写的参数在宿主按 schema 拒掉。
  await assert.rejects(h.open('acp-out', { grant: mine, participant: PARTICIPANT, connection: CONNECTION, machine: F1M }, { machine: F2M }), { code: 'invalid_input' });
});

test('cancel and disconnect pass both ways: the reader cancelling cancels the agent\'s stream, the caller leaving aborts it, and the agent\'s stream breaking breaks the reader', async t => {
  const h = await setup(t);
  const { grant } = await legacyGrant(h, F1M, PRIMARY);
  const params = { grant, participant: PARTICIPANT, connection: CONNECTION, callback: FORGED };
  // 读的一方取消。
  const first = (await h.open('acp-out', params, { machine: F1M })).body.getReader();
  const one = h.lend.opened.at(-1);
  await first.cancel();
  await until(() => one.canceled, '上游被取消');
  // 来访者走了（请求中止）。
  const leaving = new AbortController();
  await h.open('acp-out', params, { machine: F1M, signal: leaving.signal });
  const two = h.lend.opened.at(-1);
  leaving.abort();
  await until(() => two.aborted, '上游被中止');
  // 上游断了。
  const third = (await h.open('acp-out', params, { machine: F1M })).body.getReader();
  h.lend.opened.at(-1).fail(fail('interrupted', 'Agent 退出了', 'unknown'));
  await assert.rejects(third.read());
  await until(() => h.lending.streams() === 0, '流都放手');
});

test('revoking: the grant is on disk as revoked, the streams it carries are aborted, then forget is called with its grant on its agent record; new connections are refused and the catalog withdrawn', async t => {
  const h = await setup(t);
  const { grant } = await legacyGrant(h, F1M, PRIMARY);
  const reader = (await h.open('acp-out', { grant, participant: PARTICIPANT, connection: CONNECTION, callback: FORGED }, { machine: F1M })).body.getReader();
  const live = h.lend.opened.at(-1);
  live.push('{"cwd":"/w"}\n');
  await read(reader);
  const revoked = await h.self['agents.revoke']({ grant });
  assert.equal(revoked.status, 'revoked');
  assert.equal(live.aborted, true, 'the stream it carried is aborted');
  await assert.rejects(reader.read());
  assert.deepEqual(h.lend.forgets, [{ ref: { kind: AGY_RUNTIME, id: 'agy-native' }, input: { grant }, revokedFirst: true }]);
  assert.equal(h.lending.streams(), 0);
  await assert.rejects(h.open('acp-out', { grant, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M }), { code: 'forbidden' });
  assert.equal(h.lend.opened.length, 1, 'nothing new reached the agent record');
  assert.deepEqual(catalogs(h.accord), []);
  // 再撤一次照样回答，已撤的时刻不变；没有这份的是 not_found。
  assert.equal((await h.self['agents.revoke']({ grant })).revokedAt, revoked.revokedAt);
  await assert.rejects(h.self['agents.revoke']({ grant: FORGED }), { code: 'not_found' });
  assert.deepEqual(h.errors, []);
});

test('forget on an agent record that is gone is taken as done; another failure is answered as cleanup incomplete with its reason, and each start replays forget for every revoked grant', async t => {
  const h = await setup(t);
  const { grant: gone } = await legacyGrant(h, F1M, PRIMARY);
  const { grant: failing } = await legacyGrant(h, F2M, PRIMARY);
  h.lend.forgetError = fail('not_found', '没有记录');
  const done = await h.self['agents.revoke']({ grant: gone });
  assert.deepEqual([done.status, done.cleanup, done.cleanupError], ['revoked', undefined, undefined]);
  assert.deepEqual(h.errors, []);
  h.lend.forgetError = fail('service_unavailable', '后端正在停止');
  const unfinished = await h.self['agents.revoke']({ grant: failing });
  // 撤销与目录撤回照旧，返回里写明清理没完成、原因，以及下次启动会重放。
  assert.deepEqual([unfinished.status, unfinished.cleanup], ['revoked', 'incomplete']);
  assert.match(unfinished.cleanupError, /清理没完成.*后端正在停止.*下次启动会重放 forget/);
  assert.deepEqual(catalogs(h.accord), []);
  assert.deepEqual(h.errors.map(e => e.code), ['forget_failed']);
  h.lending.stop();
  // 重启：同一个状态目录，两份已撤的各重放一次。
  const again = await setup(t, { dir: h.dir });
  assert.deepEqual([...new Set(again.lend.forgets.map(one => one.input.grant))].sort(), [gone, failing].sort());
  assert.ok(again.lend.forgets.every(one => one.revokedFirst));
  assert.deepEqual((await again.self['agents.list']()).grants.map(one => one.status), ['revoked', 'revoked']);
});

test('removing the last channel to a granted machine revokes its grants as a revoke does: on disk, streams aborted, forget called, catalog withdrawn; mutual again with the same key, the bridge still refuses', async t => {
  const h = await setup(t);
  const { grant } = await legacyGrant(h, F1M, PRIMARY);
  const { grant: other } = await legacyGrant(h, F2M, PRIMARY);
  const params = { grant, participant: PARTICIPANT, connection: CONNECTION, callback: FORGED };
  const reader = (await h.open('acp-out', params, { machine: F1M })).body.getReader();
  const live = h.lend.opened.at(-1);
  await h.accord.setFriends(FRIENDS.filter(friend => friend.node !== 'n1'));
  await until(() => h.lend.forgets.length === 1 && catalogs(h.accord).length === 1, 'F1M 的授权撤掉、目录撤回');
  assert.deepEqual(h.lend.forgets, [{ ref: { kind: AGY_RUNTIME, id: 'agy-native' }, input: { grant }, revokedFirst: true }]);
  assert.equal(live.aborted, true, 'the stream it carried is aborted');
  await assert.rejects(reader.read());
  assert.deepEqual(catalogs(h.accord).map(r => r.audience), [[F2M]]);
  assert.deepEqual((await h.self['agents.list']()).grants.map(one => [one.grant, one.status]).sort(), [[grant, 'revoked'], [other, 'available']].sort());
  // 同一把机器钥匙重新互认：旧授权不再生效。
  await h.accord.setFriends(FRIENDS);
  await assert.rejects(h.open('acp-out', params, { machine: F1M }), { code: 'forbidden' });
  assert.equal(h.lend.opened.length, 1, 'nothing new reached the agent record');
  assert.deepEqual(h.errors, []);
});

test('a machine still on another channel keeps its grants when one of its channels goes', async t => {
  const h = await setup(t);
  const second = { node: 'n1b', author: F1, bound: true, machine: F1M, certified: true };
  await h.accord.setFriends([...FRIENDS, second]);
  const { grant } = await legacyGrant(h, F1M, PRIMARY);
  const { grant: other } = await legacyGrant(h, F2M, PRIMARY);
  // 同一次变化里 F1M 少了一条通道、F2M 没了最后一条：只撤 F2M 的。
  await h.accord.setFriends([second, ...FRIENDS.filter(friend => friend.node === 'n3')]);
  await until(() => h.lend.forgets.length === 1 && catalogs(h.accord).length === 1, 'F2M 的授权撤掉');
  assert.deepEqual(h.lend.forgets.map(one => one.input.grant), [other]);
  assert.deepEqual(catalogs(h.accord).map(r => r.audience), [[F1M]]);
  assert.equal((await h.self['agents.list']()).grants.find(one => one.grant === grant).status, 'available');
  assert.equal((await h.open('acp-out', { grant, participant: PARTICIPANT, connection: CONNECTION, callback: FORGED }, { machine: F1M })).status, 200);
});

test('a bridge that did not start grants nothing: agents.grant is refused with the start failure, nothing written or published; list and revoke still work', async t => {
  const h = await setup(t, { streamError: { name: 'project-in', error: fail('service_unavailable', '流登记不上') } });
  assert.match(h.startError.message, /流登记不上/);
  await assert.rejects(h.self['agents.grant']({ subject: ROOT, agent: PRIMARY }),
    error => error.code === 'service_unavailable' && error.effects === 'none' && /好友桥没能启动.*流登记不上/.test(error.message));
  assert.deepEqual(await h.store.listAgentGrants(), []);
  assert.deepEqual(h.accord.calls, []);
  // 之前授出的照样能列、能撤。
  const { entry } = await h.store.addAgentGrant({ holder: { machine: MK }, grantee: F1M, agent: PRIMARY, createdAt: 1 });
  assert.deepEqual((await h.self['agents.list']()).grants.map(one => [one.grant, one.status]), [[entry.id, 'available']]);
  assert.equal((await h.self['agents.revoke']({ grant: entry.id })).status, 'revoked');
  assert.deepEqual(h.lend.forgets.map(one => one.input.grant), [entry.id]);
});

test('an agent watch that failed is logged and retried by the timer; once it is on, every live grant\'s catalog is checked again and follows the agent record', async t => {
  const h = await setup(t, { watchErrors: [fail('service_unavailable', '订阅不上')] });
  assert.match(h.errors.map(e => e.message).join('\n'), /没能订阅本机 Agent 记录的变化.*订阅不上/);
  await legacyGrant(h, F1M, PRIMARY);
  const model = () => catalogs(h.accord)[0].body.agents[0].spec.defaultModel;
  assert.equal(model(), 'opus');
  h.changeAgent(PRIMARY, primarySpec({ defaultModel: 'sonnet' }));
  h.tick();
  await until(() => model() === 'sonnet', '重新订阅后目录跟上');
  assert.equal(catalogs(h.accord)[0].version, 2);
  // 之后的变化经订阅跟上。
  h.changeAgent(PRIMARY, primarySpec({ defaultModel: 'haiku' }));
  await until(() => model() === 'haiku', '订阅上之后目录跟上');
});

test('Antigravity upgrades an existing grant in place and rejects the project and file streams', async t => {
  const h = await setup(t);
  const { entry } = await h.store.addAgentGrant({ holder: { machine: MK }, grantee: F1M, agent: AGY, createdAt: 1 });
  const { grant } = await legacyGrant(h, F1M, AGY);
  assert.equal(grant, entry.id);
  assert.deepEqual(catalogs(h.accord)[0].body.agents, [{ grant, spec: antigravitySpec({ friendMcp: true }) }]);
  const request = { grant, participant: PARTICIPANT, connection: CONNECTION };
  await assert.rejects(h.open('acp-out', request, { machine: F1M }), { code: 'unsupported', message: /更新 Friends 和 Magpie/ });
  await assert.rejects(h.open('project-in', { grant, participant: PARTICIPANT, turn: TURN }, { machine: F1M, body: 'bundle' }), { code: 'forbidden' });
  const out = await h.open('acp-out', { ...request, callback: FORGED }, { machine: F1M });
  assert.equal(out.status, 200);
  assert.deepEqual(h.lend.opened.at(-1).ref, { kind: AGY_RUNTIME, id: 'agy-native' });
  await out.body.cancel();
  await until(() => h.lending.streams() === 0, '流都放手');
});

test('the lendable pair is exact: a record of another plugin, a plugin and agent that do not pair, or a remote record is not listed, not granted, not in a catalog and not opened by the bridge', async t => {
  const h = await setup(t);
  const bad = [
    ['00000000-0000-4000-8000-019900000001', antigravitySpec(), 'other', true, 'invalid_input'],
    ['00000000-0000-4000-8000-019900000002', { ...primarySpec(), plugin: 'claude' }, 'coda', true, 'invalid_input'],
    ['00000000-0000-4000-8000-019900000003', { ...antigravitySpec(), agent: 'claude-sdk' }, 'coda', true, 'invalid_input'],
    ['00000000-0000-4000-8000-019900000004', { ...antigravitySpec(), plugin: 'codex' }, 'coda', true, 'invalid_input'],
    ['00000000-0000-4000-8000-019900000005', antigravitySpec(), 'coda', false, 'not_found'],
  ];
  for (const [id, spec, plugin, local] of bad) h.changeAgent(id, spec, plugin, local);
  assert.deepEqual(await h.self['agents.targets'](), [], 'legacy runtimes without nativeAgent are kept off the picker');
  const forged = [];
  for (const [id, , , , code] of bad) {
    await assert.rejects(h.self['agents.grant']({ subject: ROOT, agent: id }), error => error.code === code && error.effects === 'none', id);
    // 表里已有一份指向它的授权（如它之前是 Coda 的）：直接写进表，不经 grant，所以此刻不触发目录同步。
    forged.push((await h.store.addAgentGrant({ holder: { machine: MK }, grantee: F1M, agent: id, createdAt: 1 })).entry.id);
  }
  // 再正常授出一条合法的 Antigravity 给同一台：这次目录真的重算，签出的目录只能有这一条，无效的几份都被滤掉。
  const { grant: legal } = await legacyGrant(h, F1M, AGY);
  assert.deepEqual(catalogs(h.accord).map(r => [r.audience, r.body.agents]), [[[F1M], [{ grant: legal, spec: antigravitySpec({ friendMcp: true }) }]]]);
  for (const grant of forged) await assert.rejects(h.open('acp-out', { grant, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M }), { code: 'forbidden' }, grant);
  assert.deepEqual(h.lend.opened, []);
});

test('revoking one of a friend machine\'s lent agents: its streams are aborted and forget goes to that agent record with that grant only; the other agent\'s grant and catalog row stay', async t => {
  const h = await setup(t);
  const { grant: first } = await legacyGrant(h, F1M, PRIMARY);
  const { grant: agy } = await legacyGrant(h, F1M, AGY);
  assert.deepEqual(catalogs(h.accord)[0].body.agents.map(one => one.grant).sort(), [first, agy].sort());
  const reader = (await h.open('acp-out', { grant: agy, participant: PARTICIPANT, connection: CONNECTION, callback: FORGED }, { machine: F1M })).body.getReader();
  const live = h.lend.opened.at(-1);
  await h.self['agents.revoke']({ grant: agy });
  assert.equal(live.aborted, true, 'the Antigravity stream is aborted');
  await assert.rejects(reader.read());
  assert.deepEqual(h.lend.forgets, [{ ref: { kind: AGY_RUNTIME, id: 'agy-native' }, input: { grant: agy }, revokedFirst: true }]);
  assert.deepEqual(catalogs(h.accord)[0].body.agents.map(one => one.grant), [first]);
  await assert.rejects(h.open('acp-out', { grant: agy, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M }), { code: 'forbidden' });
  assert.equal((await h.open('acp-out', { grant: first, participant: PARTICIPANT, connection: CONNECTION, callback: FORGED }, { machine: F1M })).status, 200);
  assert.equal(h.lend.opened.at(-1).ref.kind, AGY_RUNTIME);
  assert.deepEqual(h.errors, []);
});

test('on a Linux lending end Antigravity is lendable once its isolated runtime is there; Codex still is not', async t => {
  const isolated = { kind: RUNTIME, id: FORGED, owner: TEST_OWNER, local: true, plugin: 'antigravity',
    spec: { nativeAgent: AGY, agent: 'antigravity', title: 'Isolated', models: [], defaultModel: '', efforts: [], isolated: true } };
  const h = await setup(t, { platform: 'linux', isolated });
  h.changeAgent(PRIMARY, null);
  assert.deepEqual((await h.self['agents.targets']()).map(target => [target.id, target.idempotentRequests]), [[AGY, true]], 'the entrance declares requestId-idempotent grants');
  await assert.rejects(h.self['agents.grant']({ subject: ROOT, agent: CODEX }),
    error => error.code === 'invalid_input' && error.effects === 'none' && /Codex 只能在 macOS 的出借端借出/.test(error.message));
  const loan = await h.self['agents.grant']({ subject: ROOT, agent: AGY });
  assert.equal(loan.agent, AGY);
  assert.equal(loan.status, 'available');
  assert.deepEqual(targetsOf(h.accord, F1).map(one => [one.grant, one.agent]), [[loan.grant, AGY]]);
  assert.deepEqual(h.errors, []);

  const bare = await setup(t, { platform: 'linux', noAgyRuntime: true, isolated });
  await assert.rejects(bare.self['agents.grant']({ subject: ROOT, agent: AGY }), { code: 'service_unavailable', message: /更新 Antigravity/ });
  assert.deepEqual(await bare.store.listAgentGrants(), []);
});

test('on a lending end that is neither macOS nor Linux, Antigravity is not lendable: not listed, not granted, not in the catalog, and the bridge refuses a grant made elsewhere before', async t => {
  const h = await setup(t, { platform: 'win32' });
  h.changeAgent(PRIMARY, null);
  assert.deepEqual(await h.self['agents.targets'](), []);
  await assert.rejects(h.self['agents.grant']({ subject: ROOT, agent: AGY }),
    error => error.code === 'invalid_input' && error.effects === 'none' && /只能在 macOS 或 Linux 的出借端借出，本机是 win32/.test(error.message));
  assert.deepEqual(await h.store.listAgentGrants(), []);
  assert.deepEqual(h.accord.calls, []);
  const { entry: older } = await h.store.addAgentGrant({ holder: { machine: MK }, grantee: F1M, agent: AGY, createdAt: 1 });
  await assert.rejects(h.open('acp-out', { grant: older.id, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M }), { code: 'forbidden' });
  assert.deepEqual(h.errors, []);
});

test('Claude needs the updated plugin and the retired grant is revoked without calling Core forget', async t => {
  const h = await setup(t);
  assert.ok(!(await h.self['agents.targets']()).some(target => target.id === CLAUDE));
  await assert.rejects(h.self['agents.grant']({ subject: ROOT, agent: CLAUDE }), { code: 'service_unavailable', message: /更新 Claude/ });
  const { entry } = await h.store.addAgentGrant({ holder: { machine: MK }, grantee: F1M, agent: CLAUDE, createdAt: 1 });
  await assert.rejects(h.open('acp-out', { grant: entry.id, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M }), { code: 'forbidden' });
  assert.deepEqual(h.lend.opened, []);

  h.lending.stop();
  const next = await setup(t, { dir: h.dir });
  assert.ok((await next.store.getAgentGrant(entry.id)).revokedAt !== undefined);
  assert.deepEqual(next.lend.forgets, []);
  assert.deepEqual(catalogs(next.accord), []);
});

for (const [plugin, agent, platform] of [['claude', CLAUDE, 'linux'], ['antigravity', AGY, 'darwin']]) {
  test(`${plugin} grants open only their runtime and cancel MCP on revoke`, async t => {
    const runtime = { kind: `${plugin}/friend-runtime@1`, id: plugin === 'claude' ? 'native' : 'agy-native', local: true, plugin };
    const h = await setup(t, { platform, runtime });
    const loan = await legacyGrant(h, F1M, agent);
    assert.equal((await h.store.getAgentGrant(loan.grant)).friendMcp, plugin === 'claude' ? true : undefined);
    assert.equal(catalogs(h.accord)[0].body.agents[0].spec.friendMcp, true);
    assert.ok(!(await h.self['agents.targets']()).some(target => target.id === agent));
    const input = { grant: loan.grant, participant: PARTICIPANT, connection: CONNECTION, callback: FORGED };
    await assert.rejects(h.open('acp-out', input, { machine: F2M }), { code: 'forbidden' });
    await assert.rejects(h.open('project-in', { grant: loan.grant, participant: PARTICIPANT, turn: TURN }, { machine: F1M, body: 'bundle' }), { code: 'forbidden' });
    const opened = await h.open('acp-out', input, { machine: F1M });
    const execution = h.lend.opened[0];
    assert.deepEqual(execution.ref, { kind: runtime.kind, id: runtime.id });
    assert.equal(execution.name, 'session');
    assert.equal(execution.params.bridge, h.bridge.id);
    assert.equal(execution.params.callback, undefined, 'only friends retains the remote destination');
    await assert.rejects(h.open('mcp-local', { connection: CONNECTION }, { caller: { plugin: 'other' }, body: '{}' }), { code: 'forbidden' });
    const relay = await h.open('mcp-local', { connection: CONNECTION }, { caller: { plugin }, body: '{}' });
    assert.equal(relay.status, 204);
    const callback = h.lend.opened.at(-1);
    assert.equal(callback.name, 'friend');
    await h.self['agents.revoke']({ grant: loan.grant });
    assert.equal(callback.aborted, true);
    assert.equal(execution.aborted, true);
    assert.equal(h.lend.forgets.at(-1).ref.kind, runtime.kind);
    await assert.rejects(h.open('mcp-local', { connection: CONNECTION }, { caller: { plugin }, body: '{}' }), { code: 'forbidden' });
    await opened.body.cancel().catch(() => {});
  });
}

test('explicit subjects keep separate grants and labels alongside v3 rows across restart', async t => {
  const h = await setup(t);
  const create = input => h.self['agents.grant']({ agent: PRIMARY, ...input });
  const legacy = await legacyGrant(h, F1M, PRIMARY);
  const root = ROOT, machine = { kind: 'machine', key: F1M };
  const first = await create({ subject: root, label: '  写文档  ' });
  const second = await create({ subject: root });
  const third = await legacyGrant(h, F1M, PRIMARY, { label: '写文档' });
  assert.equal(new Set([legacy, first, second, third].map(row => row.target)).size, 4);
  assert.deepEqual([first.label, second.label, third.label], ['写文档', '', '写文档']);
  assert.equal(first.status, 'available');
  const catalogsV2 = () => h.accord.records.filter(record => record.kind === KIND_AGENT_TARGETS);
  const members = key => catalogsV2().find(one => one.audience[0] === key).body.agents.map(({ grant, label }) => [grant, label]);
  assert.deepEqual(new Map(members(F1)), new Map([[first.grant, '写文档'], [second.grant, '']]));
  assert.deepEqual(members(F1M), [[third.grant, '写文档']]);
  assert.deepEqual(catalogs(h.accord)[0].body.agents.map(row => row.grant).sort(), [legacy.grant, third.grant].sort());

  for (const input of [{ subject: root, machine: F1M }, { subject: { kind: 'rootAuthor', key: F2 } },
    { subject: { ...root, extra: true } }, { subject: { kind: 'machine', key: F1 } },
    { subject: machine, label: null }, { subject: root, label: 'x\n' }, { subject: root, label: '字'.repeat(121) },
    { subject: root, agent: 'antigravity' }]) await assert.rejects(create(input), { code: 'invalid_input' });

  const edit = input => h.self['agents.edit'](input);
  for (const label of [undefined, null, 'a\u202e', 'a'.repeat(121)]) await assert.rejects(edit({ grant: first.grant, label }), { code: 'invalid_input' });
  assert.equal((await edit({ grant: first.grant, label: '  ' })).target, first.target);
  assert.equal((await edit({ grant: legacy.grant, label: '旧机器授权' })).target, legacy.target);
  assert.equal((await edit({ grant: third.grant, label: '机器专用' })).target, third.target);
  await h.self['agents.revoke']({ grant: first.grant });
  await assert.rejects(edit({ grant: first.grant, label: '已撤' }), { code: 'not_found' });
  await h.self['agents.revoke']({ grant: third.grant });
  assert.deepEqual(members(F1), [[second.grant, '']]);
  assert.deepEqual(members(F1M), [[legacy.grant, '旧机器授权']]);
  assert.equal(JSON.parse(await readFile(join(h.dir, 'rpc', 'grants.json'), 'utf8')).v, 4);
  h.lending.stop();
  const restarted = await setup(t, { dir: h.dir });
  const rows = new Map((await restarted.self['agents.list']()).grants.map(row => [row.grant, row]));
  assert.deepEqual(rows.get(second.grant).subject, root);
  assert.equal(rows.get(second.grant).target, second.target);
  assert.equal(rows.get(legacy.grant).label, '旧机器授权');
  assert.deepEqual(rows.get(legacy.grant).subject, machine);
  assert.equal(rows.get(first.grant).status, 'revoked');
  assert.equal(rows.get(third.grant).status, 'revoked');
});

test('execution quotas are validated, edited by UUID and persisted beside legacy grants', async t => {
  const isolated = { kind: RUNTIME, id: FORGED, owner: TEST_OWNER, local: true, plugin: 'antigravity',
    spec: { nativeAgent: PRIMARY, agent: 'antigravity', title: 'Isolated', models: [], defaultModel: '', efforts: [], isolated: true } };
  const h = await setup(t, { isolated });
  const create = input => h.self['agents.grant']({ agent: PRIMARY, ...input });
  const old = await legacyGrant(h, F1M, PRIMARY);
  const subject = { kind: 'rootAuthor', key: F1 }, quota = { from: 19, to: 23, limit: 0, totalLimit: 4 };
  for (const invalid of [{ ...quota, from: 23 }, { ...quota, to: 22.2 }, { ...quota, limit: -1 },
    { ...quota, from: -1 }, { ...quota, totalLimit: null }, { ...quota, totalLimit: 2 ** 53 }, { ...quota, id: FORGED }]) {
    await assert.rejects(create({ subject, quota: invalid }), { code: 'invalid_input' });
  }
  const metered = await create({ subject, quota });
  const unmetered = await create({ subject });
  const edit = input => h.self['agents.edit']({ grant: metered.grant, ...input });
  assert.deepEqual(metered.quota, quota);
  assert.deepEqual((await edit({ label: '改名' })).quota, quota);
  assert.equal((await edit({ quota: null })).quota, undefined);
  const next = { from: 23, to: 45, limit: 2 };
  assert.equal((await edit({ quota: next })).target, metered.target);
  assert.equal((await h.store.getAgentGrant(unmetered.grant)).quota, undefined);
  h.lending.stop();
  const restarted = await setup(t, { dir: h.dir, isolated });
  const rows = new Map((await restarted.self['agents.list']()).grants.map(row => [row.grant, row]));
  assert.deepEqual(rows.get(metered.grant).quota, next);
  assert.equal(rows.get(metered.grant).label, '改名');
  assert.equal(rows.get(old.grant).quota, undefined);
  const upgraded = await restarted.store.getAgentGrant(old.grant);
  assert.deepEqual([upgraded.grantee, upgraded.subject, upgraded.label], [undefined, { kind: 'machine', key: F1M }, ''], '重启时历史 v3 单机授权升级为 v4 单机授权');
});

function sessionClock() {
  let now = 1_800_000_000_000;
  const scheduled = new Map();
  function add(fn, ms, repeat) {
    const key = Symbol();
    scheduled.set(key, { fn, at: now + ms, ms, repeat: repeat ? ms : 0 });
    return key;
  }
  return {
    now: () => now,
    size: () => scheduled.size,
    nextTimeout: maxDelay => Math.min(...[...scheduled.values()]
      .filter(timer => !timer.repeat && timer.ms <= maxDelay)
      .map(timer => timer.at - now)),
    timers: {
      setTimeout: (fn, ms) => add(fn, ms, false),
      setInterval: (fn, ms) => add(fn, ms, true),
      clearTimeout: key => scheduled.delete(key),
      clearInterval: key => scheduled.delete(key),
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...scheduled].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        const [key, timer] = next;
        now = timer.at;
        if (timer.repeat) timer.at += timer.repeat;
        else scheduled.delete(key);
        timer.fn();
      }
      now = end;
    },
  };
}

function idAt(time, index = 0) {
  const hex = time.toString(16).padStart(12, '0');
  return hex.slice(0, 8) + '-' + hex.slice(8) + '-7000-8000-' + String(index).padStart(12, '0');
}

async function sessionV2(t, { isolated } = {}) {
  const clock = sessionClock(), h = await setup(t, { clock, isolated });
  const { grant } = await legacyGrant(h, F1M, AGY, { catalog: false });
  const probe = options => h.open('session-v2', { grant }, { machine: F1M, suffix: '/capabilities', ...options });
  const capability = await (await probe()).json();
  assert.equal(h.lend.opened.length, 0);
  const { epoch } = capability, streamId = idAt(clock.now());
  const params = { grant, streamId, participant: PARTICIPANT, epoch };
  const session = (suffix, query = {}, options = {}) => h.open('session-v2', { ...params, ...query }, { machine: F1M, suffix, ...options });
  const open = (query, options) => session('/open', query, { body: '', ...options });
  const events = async (generation, ackOutSeq = 0, options) =>
    (await session('/events', { generation, ackOutSeq }, options)).body.getReader();
  const send = async (value, { lane = 'control', generation = 1, ...options } = {}) =>
    (await session('/send', { generation, lane }, { body: JSON.stringify(value), ...options })).json();
  const mcp = (body, options = {}) => h.open('mcp-local', { connection: streamId }, {
    caller: { plugin: 'antigravity' }, body: JSON.stringify({ method: 'POST', headers: {}, body }), ...options,
  });
  return { ...h, clock, grant, streamId, capability, probe, session, openV2: open, events, send, mcp };
}

async function frame(reader) {
  const { value, done } = await reader.read();
  assert.equal(done, false);
  return JSON.parse(Buffer.from(value).toString());
}

const acp = (inSeq, method = 'initialize') => ({ inSeq, acp: { jsonrpc: '2.0', id: inSeq, method } });
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('adding a quota closes a live v2 session and requires the isolated runtime', async t => {
  const isolated = { kind: RUNTIME, id: FORGED, owner: TEST_OWNER, local: true, plugin: 'antigravity',
    spec: { nativeAgent: AGY, agent: 'antigravity', title: 'Isolated', models: [], defaultModel: '', efforts: [], isolated: true } };
  const h = await sessionV2(t, { isolated });
  await h.openV2();
  assert.equal(h.lending.streams(), 1);
  await h.self['agents.edit']({ grant: h.grant, quota: { from: 0, to: h.clock.now() + 1, limit: 1 } });
  assert.equal(h.lend.opened[0].aborted, true);
  assert.equal(h.lending.streams(), 0);
  await assert.rejects(h.probe(), { code: 'forbidden' });
  await assert.rejects(h.openV2(), { code: 'forbidden' });
});

test('v2 probes authorize without opening, concurrent opens share one runtime, and a newer carrier owns replay and ACK', async t => {
  const h = await sessionV2(t);
  await assert.rejects(h.probe({ machine: F2M }), { code: 'forbidden' });
  const [a, b] = await Promise.all([h.openV2(), h.openV2()]);
  assert.deepEqual(await a.json(), await b.json());
  assert.equal(h.lend.opened.length, 1);
  const runtime = h.lend.opened[0];
  assert.equal(runtime.params.connection, h.streamId);
  assert.equal(h.lending.streams(), 1);
  assert.equal((await h.self['agents.list']()).grants[0].inUse, true);
  await assert.rejects(h.openV2({ participant: FORGED }), { code: 'forbidden' });
  await assert.rejects(h.session('/events', { generation: 1, ackOutSeq: 0 }, { machine: F2M }), { code: 'forbidden' });

  const old = new AbortController(), first = await h.events(1, 0, { signal: old.signal });
  assert.deepEqual(await frame(first), { type: 'hello', streamId: h.streamId, generation: 1, inSeq: 0, ackOutSeq: 0 });
  runtime.push('before');
  assert.equal(Buffer.from((await frame(first)).chunk, 'base64').toString(), 'before');
  const superseded = frame(first);
  const second = await h.events(2);
  assert.deepEqual(await superseded, { type: 'superseded', generation: 1 });
  old.abort();
  assert.equal((await frame(second)).generation, 2);
  await assert.rejects(h.send({ ackOutSeq: 1 }), { code: 'stale_generation' });
  await assert.rejects(h.send({ ackOutSeq: 1 }, { generation: 2 }), { code: 'invalid_ack' });
  assert.equal((await frame(second)).outSeq, 1);
  assert.equal((await h.send({ ackOutSeq: 1 }, { generation: 2 })).ackOutSeq, 1);
  assert.equal((await h.send({ ackOutSeq: 0 }, { generation: 2 })).ackOutSeq, 1);
  await assert.rejects(h.events(3), { code: 'replay_lost' });
  assert.equal(runtime.aborted, undefined);
  await second.cancel();
  runtime.push('detached');
  const third = await h.events(3, 1);
  assert.equal((await frame(third)).type, 'hello');
  assert.equal(Buffer.from((await frame(third)).chunk, 'base64').toString(), 'detached');
  h.lending.stop();
  assert.equal(h.lending.streams(), 0);
  assert.equal(h.clock.size(), 0);
  assert.equal(runtime.aborted, true);
  assert.equal(runtime.canceled, true);
});

test('v2 retries a dropped receipt and aborted request with one ordered runtime POST per inSeq', async t => {
  const h = await sessionV2(t);
  await h.openV2();
  const events = await h.events(1);
  await frame(events);
  const posted = Promise.withResolvers(), committed = Promise.withResolvers();
  h.lend.write = (call, signal) => {
    if (JSON.parse(call.body).id === 1) {
      posted.resolve(signal);
      return committed.promise;
    }
    return new Response(null, { status: 204 });
  };
  await assert.rejects(h.send({ frames: [acp(2)] }, { lane: 'acp' }), { code: 'sequence_gap' });

  // Drop the first ingress receipt after the holder has started its runtime write.
  const lost = new AbortController();
  const receipt = h.send({ frames: [acp(1)] }, { lane: 'acp', signal: lost.signal });
  const writing = await posted.promise;
  lost.abort();
  assert.equal(writing.aborted, false);
  assert.equal((await receipt).inSeq, 0);
  await assert.rejects(h.send({ frames: [acp(1, 'different')] }, { lane: 'acp' }), { code: 'sequence_conflict' });
  const retries = await Promise.all([
    h.send({ frames: [acp(1), acp(2)] }, { lane: 'acp' }),
    h.send({ frames: [acp(1), acp(2)] }, { lane: 'acp' }),
  ]);
  assert.deepEqual(retries.map(reply => reply.inSeq), [0, 0]);
  assert.equal(h.lend.opened.length, 2);
  committed.resolve(new Response(null, { status: 204 }));
  await nextTurn();
  assert.equal((await h.send({ frames: [acp(1), acp(2), acp(3)] }, { lane: 'acp' })).inSeq, 2);
  await nextTurn();
  // Lose a post-commit response as well. A replay still acknowledges 3 without a fourth write.
  await h.session('/send', { lane: 'acp', generation: 1 }, { body: JSON.stringify({ frames: [acp(3)] }) });
  assert.equal((await h.send({ frames: [acp(3)] }, { lane: 'acp' })).inSeq, 3);
  assert.deepEqual(h.lend.opened.slice(1).map(call => JSON.parse(call.body).id), [1, 2, 3]);
});

test('v2 runtime POST uncertainty is terminal and exposes the last confirmed ACK', async t => {
  const h = await sessionV2(t);
  await h.openV2();
  const reader = await h.events(1);
  await frame(reader);
  const terminal = frame(reader);
  h.lend.write = async () => { throw new Error('runtime transport lost after consuming request'); };
  await h.send({ frames: [acp(1), acp(2)] }, { lane: 'acp' });
  assert.deepEqual(await terminal, { type: 'terminal', streamId: h.streamId, generation: 1, inSeq: 0, ackOutSeq: 0, reason: 'write_uncertain' });
  const retry = await h.openV2();
  assert.equal(retry.status, 410);
  assert.deepEqual(await retry.json(), { streamId: h.streamId, reason: 'write_uncertain', inSeq: 0 });
  assert.equal(h.lend.opened.length, 2);
  assert.equal(h.lending.streams(), 0);
});

test('v2 initialize can do two discoverTools callbacks before ACP returns 204', async t => {
  const h = await sessionV2(t);
  await h.openV2();
  const reader = await h.events(1);
  await frame(reader);
  const results = [{ status: 403, headers: { allow: 'POST' }, body: 'first' }, { status: 200, headers: {}, body: 'second' }];
  const runtimeDone = Promise.withResolvers();
  const runtimeGet = h.lend.opened[0];
  h.lend.respond = async (call, { body }) => {
    if (call.params.grant !== runtimeGet.params.grant || call.params.connection !== runtimeGet.params.connection)
      return new Response(null, { status: 403 });
    try {
      assert.deepEqual(JSON.parse(await new Response(body).text()), acp(1).acp);
      for (const expected of results) {
        const response = await h.mcp('tools/list');
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), expected);
      }
      runtimeDone.resolve();
      return new Response(null, { status: 204 });
    } catch (error) {
      runtimeDone.reject(error);
      throw error;
    }
  };
  assert.equal((await h.send({ frames: [acp(1)] }, { lane: 'acp' })).inSeq, 0);
  const runtimePost = h.lend.opened[1];
  assert.deepEqual(
    { grant: runtimePost.params.grant, connection: runtimePost.params.connection },
    { grant: h.grant, connection: h.streamId },
  );
  for (const result of results) {
    const asked = await frame(reader);
    assert.equal(asked.type, 'mcp');
    assert.equal(asked.request.body, 'tools/list');
    const reply = await h.send({ ackOutSeq: asked.outSeq, mcpResult: { callId: asked.callId, result } });
    assert.equal(reply.inSeq, 0);
  }
  await runtimeDone.promise;
  await nextTurn();
  assert.equal((await h.send({})).inSeq, 1);
});

test('v2 MCP timeout and local cancel replay stable call IDs, ignore late replies, and enforce local plugin permission', async t => {
  const h = await sessionV2(t);
  await h.openV2();
  let reader = await h.events(1);
  await frame(reader);
  for (const caller of [{ plugin: 'other' }, { plugin: 'antigravity', friend: { machine: F1M } }])
    await assert.rejects(h.mcp('tools/list', { caller }), { code: 'forbidden' });
  const signal = new AbortController();
  const waiting = h.mcp('one', { signal: signal.signal });
  const canceled = assert.rejects(waiting, { name: 'AbortError' });
  const first = await frame(reader);
  await reader.cancel();
  signal.abort();
  await canceled;
  reader = await h.events(2);
  await frame(reader);
  assert.deepEqual(await frame(reader), first);
  assert.deepEqual(await frame(reader), { type: 'mcpCancel', callId: first.callId, outSeq: first.outSeq + 1, reason: 'canceled' });

  const late = assert.rejects(h.mcp('two'), { code: 'mcp_timeout' });
  const second = await frame(reader);
  h.clock.advance(10_000);
  await late;
  assert.deepEqual(await frame(reader), { type: 'mcpCancel', callId: second.callId, outSeq: second.outSeq + 1, reason: 'mcp_timeout' });
  for (const callId of [first.callId, second.callId])
    await h.send({ mcpResult: { callId, result: { status: 200, headers: {}, body: '' } } }, { generation: 2 });
  await h.send({ close: 'canceled' }, { generation: 2 });
  assert.equal((await (await h.openV2()).json()).reason, 'canceled');
});

test('v2 heartbeat, initial attach and detached grace have independent deadlines and an expired open cannot resurrect', async t => {
  const h = await sessionV2(t);
  await h.openV2();
  const reader = await h.events(1);
  await frame(reader);
  const pulse = frame(reader);
  h.clock.advance(15_000);
  assert.equal((await pulse).type, 'heartbeat');
  await reader.cancel();
  h.clock.advance(44_999);
  assert.equal(h.lending.streams(), 1);
  h.clock.advance(1);
  assert.equal((await (await h.openV2()).json()).reason, 'grace_expired');
  const neverAttached = { streamId: idAt(h.clock.now(), 1) };
  await h.openV2(neverAttached);
  h.clock.advance(45_000);
  assert.equal((await (await h.openV2(neverAttached)).json()).reason, 'grace_expired');
  h.clock.advance(120_000);
  await h.openV2({ streamId: idAt(h.clock.now(), 2) });
  await assert.rejects(h.openV2(), { code: 'expired' });
  assert.equal(h.lend.opened.length, 3);
});

test('v2 revoke and removal abort detached sessions and cannot admit from a stale authorization read', async t => {
  for (const remove of [false, true]) {
    const h = await sessionV2(t);
    await h.openV2();
    const reader = await h.events(1);
    await frame(reader);
    await reader.cancel();

    const original = h.accord.get, reading = Promise.withResolvers(), release = Promise.withResolvers();
    h.accord.get = async () => {
      h.accord.get = original;
      const stale = await original();
      reading.resolve();
      await release.promise;
      return stale;
    };
    const staleOpen = assert.rejects(h.openV2({ streamId: idAt(h.clock.now(), 1) }), { code: 'forbidden' });
    await reading.promise;
    if (remove) await h.accord.setFriends(FRIENDS.filter(friend => friend.machine !== F1M));
    else await h.self['agents.revoke']({ grant: h.grant });
    release.resolve();
    await staleOpen;
    assert.equal(h.lending.streams(), 0);
    assert.equal(h.lend.opened[0].aborted, true);
    assert.equal((await (await h.openV2()).json()).reason, remove ? 'friend_removed' : 'revoked');
    await assert.rejects(h.openV2({}, { machine: F2M }), { code: 'forbidden' });
  }
});

test('v2 caps encoded frames and batches, reserves control under ACP saturation, and terminates on replay overflow', async t => {
  const h = await sessionV2(t);
  await h.openV2();
  const reader = await h.events(1);
  await frame(reader);
  const MiB = 1024 * 1024;
  const big = acp(1, '');
  const overhead = Buffer.byteLength(JSON.stringify(big.acp) + '\n');
  big.acp.method = '界'.repeat(Math.floor((2 * MiB - overhead) / 3)) + 'x'.repeat((2 * MiB - overhead) % 3);
  assert.equal(Buffer.byteLength(JSON.stringify(big.acp) + '\n'), 2 * MiB);
  await assert.rejects(h.send({ frames: [acp(1, big.acp.method + 'x')] }, { lane: 'acp' }), { code: 'too_large' });
  await assert.rejects(h.send({}, { body: ' '.repeat(h.capability.batchBytes + 1) }), { code: 'too_large' });

  const write = Promise.withResolvers();
  h.lend.write = (_call, signal) => {
    signal.addEventListener('abort', () => write.reject(signal.reason), { once: true });
    return write.promise;
  };
  for (const n of [1, 2, 3]) await h.send({ frames: [acp(n, big.acp.method)] }, { lane: 'acp' });
  await assert.rejects(h.send({ frames: [acp(4, big.acp.method)] }, { lane: 'acp' }), { code: 'busy' });
  await assert.rejects(h.mcp('界'.repeat(Math.floor(MiB / 3) + 1)), { code: 'too_large' });

  // Both the decoded body and the escaped, encoded envelope hit their exact limits.
  const body = '"'.repeat(MiB - 128) + 'a'.repeat(128);
  const headerOverhead = Buffer.byteLength(JSON.stringify({ method: 'POST', headers: { pad: '' }, body }));
  const local = h.mcp(body, { body: JSON.stringify({ method: 'POST', headers: { pad: 'x'.repeat(2 * MiB - headerOverhead) }, body }) });
  const asked = await frame(reader);
  assert.equal(asked.request.body.length, MiB);
  const result = { status: 200, headers: { pad: '' }, body };
  const resultSize = () => Buffer.byteLength(JSON.stringify({ mcpResult: asked.callId, result }));
  result.headers.pad = 'x'.repeat(2 * MiB - resultSize());
  assert.equal(resultSize(), 2 * MiB);
  await assert.rejects(h.send({ mcpResult: { callId: asked.callId, result } }), { code: 'too_large' });
  result.headers.pad = result.headers.pad.slice(1);
  assert.equal((await h.send({ ackOutSeq: asked.outSeq, mcpResult: { callId: asked.callId, result } })).inSeq, 0);
  assert.deepEqual(await (await local).json(), result);

  await reader.cancel();
  const runtime = h.lend.opened[0];
  runtime.push('a'.repeat(8 * MiB + 1));
  await nextTurn();
  const ended = await (await h.openV2()).json();
  assert.equal(ended.reason, 'write_uncertain');
  assert.equal(ended.cause, 'buffer_overflow');
  assert.equal(h.lending.streams(), 0);
});

test('v2 cancels in-flight carrier work on stop and ignores a body from a displaced generation', async t => {
  const h = await sessionV2(t);
  await h.openV2();
  const old = await h.events(1);
  await frame(old);
  const reading = Promise.withResolvers();
  let pending;
  const body = new ReadableStream({
    start(controller) { pending = controller; },
    pull() { reading.resolve(); },
  }, { highWaterMark: 0 });
  const stale = assert.rejects(h.send({}, { lane: 'acp', body }), { code: 'stale_generation' });
  await reading.promise;
  const replacement = await h.events(2);
  await frame(replacement);
  pending.enqueue(Buffer.from(JSON.stringify({ frames: [acp(1)] })));
  pending.close();
  await stale;
  assert.equal(h.lend.opened.length, 1);

  const waiting = assert.rejects(h.mcp('tools/list'), { code: 'stopped' });
  await frame(replacement);
  const terminal = frame(replacement);
  const readingOnStop = Promise.withResolvers();
  let bodyCanceled = false;
  const stranded = new ReadableStream({
    pull() { readingOnStop.resolve(); },
    cancel() { bodyCanceled = true; },
  }, { highWaterMark: 0 });
  const rejected = assert.rejects(h.send({}, { generation: 2, body: stranded }), { code: 'stopped' });
  await readingOnStop.promise;
  h.lending.stop();
  await Promise.all([waiting, rejected]);
  assert.equal((await terminal).reason, 'stopped');
  assert.equal(bodyCanceled, true);
  assert.equal(h.clock.size(), 0);
  assert.equal(h.lending.streams(), 0);
});

test('v2 runtime EOF remains queryable after detach and an old process epoch cannot start a runtime', async t => {
  const h = await sessionV2(t);
  await assert.rejects(h.openV2({ epoch: FORGED }), { code: 'expired' });
  await h.openV2();
  h.lend.opened[0].close();
  await nextTurn();
  assert.equal((await (await h.openV2()).json()).reason, 'runtime_exit');
  assert.equal(h.lend.opened.length, 1);
  assert.equal(h.lending.streams(), 0);
});

test('v2 bounds concurrent ingress process-wide and leaves a control budget while ACP bodies stall', async t => {
  const h = await sessionV2(t);
  const requests = [];
  for (let n = 0; n < 8; n++) {
    const streamId = idAt(h.clock.now(), n);
    await h.openV2({ streamId });
    const events = await h.session('/events', { streamId, generation: 1, ackOutSeq: 0 });
    await frame(events.body.getReader());
    for (let i = 0; i < (n === 7 ? 1 : 2); i++) {
      const reading = Promise.withResolvers();
      const body = new ReadableStream({ pull() { reading.resolve(); } }, { highWaterMark: 0 });
      requests.push(assert.rejects(h.session('/send', { streamId, generation: 1, lane: 'acp' }, { body }), { code: 'body_timeout' }));
      await reading.promise;
    }
  }
  await assert.rejects(h.send({ frames: [acp(1)] }, { lane: 'acp' }), { code: 'busy' });
  assert.equal((await h.send({ ackOutSeq: 0 })).inSeq, 0);
  h.clock.advance(15_000);
  await Promise.all(requests);
  assert.equal((await h.send({ frames: [acp(1)] }, { lane: 'acp' })).inSeq, 0);
  await nextTurn();
  assert.equal((await h.send({})).inSeq, 1);
});

test('v2 stop during authorization cannot open a runtime from the completed read', async t => {
  const h = await sessionV2(t);
  const original = h.accord.get, reading = Promise.withResolvers(), release = Promise.withResolvers();
  h.accord.get = async () => {
    reading.resolve();
    await release.promise;
    return original();
  };
  const opening = assert.rejects(h.openV2(), { name: 'AbortError' });
  await reading.promise;
  h.lending.stop();
  release.resolve();
  await opening;
  assert.equal(h.lend.opened.length, 0);
  assert.equal(h.lending.streams(), 0);
  assert.equal(h.clock.size(), 0);
});

// Borrower Unix socket -> Accord suffix -> actual lender stream -> local runtime substitute.

// Core 把 route 的 null 当撤权、结束借用连接，抛错（非 forbidden）当这次答不上。读 Accord 失败只能是答不上。
async function lentRoute(t, subject) {
  const isolated = { kind: RUNTIME, id: FORGED, owner: TEST_OWNER, local: true, plugin: 'antigravity',
    spec: { nativeAgent: AGY, agent: 'antigravity', title: 'Isolated', models: [], defaultModel: '', efforts: [], isolated: true } };
  const h = await setup(t, { isolated });
  const { grant } = subject.kind === 'machine' ? await legacyGrant(h, subject.key, AGY, { catalog: false, label: '' }) : await h.self['agents.grant']({ subject, agent: AGY });
  const readAccord = h.accord.get;
  const breakAccord = code => { h.accord.get = async () => { throw fail(code, 'Accord 读失败'); }; };
  return { ...h, grant, breakAccord, mendAccord: () => { h.accord.get = readAccord; } };
}

test('a route that cannot read the Accord is unanswered, not refused; without an Accord or a grant it is still refused', async t => {
  const h = await lentRoute(t, { kind: 'machine', key: F1M });
  const route = (more = {}, machine = F1M) => h.lending.gatewayRoute({ stream: 'runtime-out', caller: { friend: { machine } },
    input: { target: targetId(MK, `${h.grant}\0${FORGED}`), participant: PARTICIPANT, connection: CONNECTION }, ...more });
  const opened = await route();
  assert.equal(opened.runtime.id, FORGED);
  // forbidden 也要换掉：Core 把它当拒绝。
  for (const code of ['service_unavailable', 'timeout', 'forbidden']) {
    h.breakAccord(code);
    assert.notEqual(await route({ renew: true }).catch(error => error), null, `${code}：复核时答 null 会让 Core 结束连接`);
    for (const more of [{ renew: true }, {}]) await assert.rejects(route(more), { code: 'service_unavailable', effects: 'none' });
  }
  h.mendAccord();
  assert.deepEqual(await route({ renew: true }), opened);
  assert.equal(await route({ renew: true }, F2M), null, '授权不是给这台的');
  h.breakAccord('not_found');
  assert.equal(await route({ renew: true }), null, '确实没有 Accord');
  h.mendAccord();
  await h.self['agents.revoke']({ grant: h.grant });
  assert.equal(await route({ renew: true }), null, '确实已撤权');
});

test('binding a participant for a route cannot refuse on an Accord it could not read', async t => {
  const h = await lentRoute(t, { kind: 'rootAuthor', key: F1 });
  const bind = () => h.host.call({ kind: BRIDGE, id: h.bridge.id }, 'bind-participant',
    { agent: AGY, grant: h.grant, runtime: FORGED, participant: PARTICIPANT },
    { caller: { delegatedFriend: { machine: F1M, rootAuthor: F1 } } });
  h.breakAccord('service_unavailable');
  // 入口机的 route 把 forbidden 与 not_found 翻成 null。
  await assert.rejects(bind(), { code: 'service_unavailable' });
  h.breakAccord('not_found');
  await assert.rejects(bind(), { code: 'forbidden' });
  h.mendAccord();
  assert.deepEqual(await bind(), {});
});

test('an execution grant check that cannot read the Accord is unanswered, not null; without an Accord it is still null', async t => {
  const h = await lentRoute(t, { kind: 'rootAuthor', key: F1 });
  const check = () => h.host.call({ kind: BRIDGE, id: h.bridge.id }, 'execution-grant', { target: FORGED, participant: PARTICIPANT, authorizationId: null },
    { caller: { machine: TEST_OWNER, plugin: 'antigravity' } });
  for (const code of ['service_unavailable', 'timeout']) {
    h.breakAccord(code);
    await assert.rejects(check(), { code: 'service_unavailable', effects: 'none' }, `${code}：答 null 会让 Core 撤掉在跑的执行`);
  }
  h.breakAccord('not_found');
  assert.equal(await check(), null, '确实没有 Accord');
  h.mendAccord();
  assert.equal(await check(), null, '参与者没绑定');
});

// 出借机的插件宿主换代（stop + 新实例 start）：入口机订阅出借机的桥记录，换代中途不能看到缺 author 的桥。
test('a lender restart never writes a bridge without its author, so the ingress keeps the target until a real revoke', async t => {
  const isolated = { kind: RUNTIME, id: FORGED, owner: TEST_OWNER, local: true, plugin: 'antigravity',
    spec: { nativeAgent: AGY, agent: 'antigravity', title: 'Isolated', models: [], defaultModel: '', efforts: [], isolated: true } };
  const lender = await setup(t, { isolated });
  const { grant } = await lender.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: AGY });
  const [published] = await lender.host.coda.list(BRIDGE, { scope: 'local' });
  assert.equal(published.spec.author, MK);
  assert.equal(published.status.offers.length, 1);

  // 入口机：另一台机器，只看得到出借机的桥、Agent 与运行时记录；它的目录发布与撤回由替身记下。
  const LENDER = 'lender-owner', IMK = key('d');
  const dir = await mkdtemp(join(tmpdir(), 'friends-ingress-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const remote = entry => ({ ...entry, owner: LENDER, location: LENDER, local: false });
  const host = createMockCoda({ plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols } });
  const signs = [], retracts = [], none = { dispose() {} };
  const ingressCoda = { ...host.coda,
    get: async ref => ref.kind === ACCORD ? { kind: ACCORD, id: 'local', owner: TEST_OWNER, local: true, spec: { author: IMK },
      status: { friends: structuredClone(FRIENDS), certificate: null } } : host.coda.get(ref),
    query: async () => ({ records: [], truncated: false }),
    list: async (kind, options) => kind === AGENT ? (await lender.coda.list(AGENT)).map(remote)
      : kind === RUNTIME ? (await lender.host.coda.list(RUNTIME, { scope: 'local' })).map(remote)
        : kind === BRIDGE ? [...await host.coda.list(kind, options), ...(await lender.host.coda.list(BRIDGE, { scope: 'local' })).map(remote)]
          : host.coda.list(kind, options),
    watch: async (kind, listener, options) => {
      if (kind === ACCORD || kind === AGENT) return none;
      if (kind !== BRIDGE) return host.coda.watch(kind, listener, options);
      const own = await host.coda.watch(kind, listener, options);
      const theirs = await lender.host.coda.watch(kind, event => listener({ ...event, ...(event.entry ? { entry: remote(event.entry) } : {}) }), { scope: 'local' });
      return { dispose() { own.dispose(); theirs.dispose(); } };
    } };
  const ingress = createLending(ingressCoda, { runtimeGateway: () => FORGED, store: createRpcStore(dir), platform: 'darwin',
    signRpc: async record => { signs.push(structuredClone(record)); }, retractRpc: async record => { retracts.push(record); },
    onError: e => lender.errors.push(e), timers: { setInterval: () => 1, clearInterval: () => {} } });
  t.after(() => { ingress.stop(); host.close(); });
  await ingress.start();
  const route = () => ingress.gatewayRoute({ stream: 'runtime-out', renew: true, caller: { friend: { machine: F1M, rootAuthor: F1 } },
    input: { target: targetId(MK, `${grant}\0${FORGED}`), participant: PARTICIPANT, connection: CONNECTION } });
  await until(() => signs.some(record => JSON.stringify(record.body).includes(AGY)), '入口机发布了含出借目标的目录');
  assert.equal((await route()).runtime.id, FORGED);

  // 换代：旧实例停下，新实例在同一份记录上 start；每次写进来的桥记录与那一刻入口机的回答都记下。
  const seen = [], routes = [];
  const watched = await lender.host.coda.watch(BRIDGE, event => {
    seen.push(structuredClone(event.entry?.spec));
    routes.push(route());
  }, { scope: 'local' });
  t.after(() => watched.dispose());
  const signed = signs.length;
  lender.lending.stop();
  // 写进宿主要一点时间，入口机在这段里重算。
  const slow = { ...lender.coda, put: async (...args) => { const written = await lender.host.coda.put(...args); await new Promise(resolve => setTimeout(resolve, 20)); return written; } };
  const next = createLending(slow, { runtimeGateway: () => FORGED, store: lender.store, signRpc: lender.gw.signRpc, retractRpc: lender.gw.retractRpc,
    onAccord: lender.gw.onAccord, onError: e => lender.errors.push(e), timers: lender.timers, platform: 'darwin' });
  t.after(() => next.stop());
  await next.start();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(seen.length > 0);
  for (const spec of seen) assert.equal(spec?.author, MK, '换代没写过缺 author 的桥记录');
  for (const answer of await Promise.all(routes)) assert.notEqual(answer, null, '换代期间入口机的复核答 null 会让 Core 结束借用连接');
  assert.deepEqual(retracts, []);
  for (const record of signs.slice(signed)) assert.ok(JSON.stringify(record.body).includes(AGY), '入口机没发过不含该目标的目录');
  const [after] = await lender.host.coda.list(BRIDGE, { scope: 'local' });
  assert.deepEqual([after.spec.author, after.status.offers.length], [MK, 1]);

  // 真撤权：目标从入口机的目录里拿掉，复核答 null。
  await next.self['agents.revoke']({ grant });
  await until(() => retracts.length > 0, '入口机撤回了目录');
  assert.equal(await route(), null);
});

test('a restart that cannot read the Accord keeps the bridge author it already published', async t => {
  const h = await lentRoute(t, { kind: 'rootAuthor', key: F1 });
  h.lending.stop();
  h.breakAccord('service_unavailable');
  const next = createLending(h.coda, { runtimeGateway: () => FORGED, store: h.store, signRpc: h.gw.signRpc, retractRpc: h.gw.retractRpc,
    onAccord: h.gw.onAccord, onError: e => h.errors.push(e), timers: h.timers, platform: 'darwin' });
  t.after(() => next.stop());
  await next.start();
  const [bridge] = await h.host.coda.list(BRIDGE, { scope: 'local' });
  assert.equal(bridge.spec.author, MK);
  assert.equal(bridge.status.offers.length, 1);
});

// ---- shareQuota：出借机把剩余套餐额度脱敏后分享给被授权的好友 ----

const RESOURCE = 'coda/resource@1', FAR = '2099-01-01T00:00:00.000Z';
const REMOTE_OWNER = 'remote-owner', REMOTE_AGENT = '00000000-0000-4000-8000-0100000000a1', REMOTE_RUNTIME = '00000000-0000-4000-8000-0100000000a2', REMOTE_GRANT = '00000000-0000-4000-8000-0100000000a3';
const SECRETS = ['me@example.com', '1.5.20', 'CLI', '打开 Console', 'authorizationCode', 'Antigravity'];
const agyIsolated = { kind: RUNTIME, id: FORGED, owner: TEST_OWNER, local: true, plugin: 'antigravity',
  spec: { nativeAgent: AGY, agent: 'antigravity', title: 'Isolated', models: [], defaultModel: '', efforts: [], isolated: true } };
const agyResource = { kind: RESOURCE, id: 'agy-account', owner: TEST_OWNER, plugin: 'antigravity', spec: { type: 'account', title: 'Antigravity',
  resources: [{ name: 'Antigravity', identity: 'me@example.com', buttons: [{ label: '打开 Console', url: 'https://example.com' }],
    values: [{ label: 'Gemini 5 小时', value: '剩余 40%', fraction: 0.4, time: FAR }, { label: 'CLI 版本', value: '1.5.20' }] }],
  signIn: { installed: true, installable: true, input: 'authorizationCode', note: '登录' } } };
const lentQuota = (t, more = {}) => setup(t, { isolated: agyIsolated, records: [agyResource], ...more });
const summaryOf = async response => JSON.parse(await response.text());
const forbidden = { code: 'forbidden' };
const targetsOf = (accord, key) => accord.records.find(record => record.kind === KIND_AGENT_TARGETS && record.audience[0] === key)?.body.agents ?? [];

// 把持有机读到的授权行换成带显式屏蔽位或红包标记的样子（store 还不写这两种，先在读处模拟）。
function markRows(h, mark) {
  const get = h.store.getAgentGrant, list = h.store.listAgentGrants;
  h.store.getAgentGrant = async id => { const row = await get(id); return row && { ...row, ...mark(row) }; };
  h.store.listAgentGrants = async () => (await list()).map(row => ({ ...row, ...mark(row) }));
  return () => Object.assign(h.store, { getAgentGrant: get, listAgentGrants: list });
}

// 历史落盘的 shareQuota 旗标：写进 grants.json 再重启读回（store 不再写它）。
async function withHistoricFlag(t, h, grants, flag) {
  const file = join(h.dir, 'rpc', 'grants.json'), db = JSON.parse(await readFile(file, 'utf8'));
  for (const id of grants) db.grants[id].shareQuota = flag;
  await writeFile(file, JSON.stringify(db));
  h.lending.stop();
  return lentQuota(t, { dir: h.dir });
}

test('ordinary grants always share the quota: any shareQuota is rejected on grant and edit, never written, and the offers, targets spec and list say true; packet rows never do', async t => {
  const h = await lentQuota(t);
  const root = { kind: 'rootAuthor', key: F1 }, create = input => h.self['agents.grant']({ subject: root, agent: AGY, ...input });
  const offers = async () => new Map((await h.host.coda.list(BRIDGE, { scope: 'local' }))[0].status.offers.map(offer => [offer.grant, offer]));
  const spec = grant => targetsOf(h.accord, F1).find(row => row.grant === grant).spec;
  for (const shareQuota of [1, 'true', null, true, false]) await assert.rejects(create({ shareQuota }), { code: 'invalid_input' });
  assert.deepEqual(await h.store.listAgentGrants(), []);
  const plain = await create({}), on = await create({}), off = await create({}); for (const made of [plain, on, off]) {
    assert.equal(made.shareQuota, true);
    assert.equal((await h.store.getAgentGrant(made.grant)).shareQuota, undefined, '不写旗标');
    assert.equal((await offers()).get(made.grant).shareQuota, true);
    assert.equal(spec(made.grant).shareQuota, true);
  }
  // 目录仍是 { grant, agent, label, spec } 四键，旗标只在 spec 里。
  for (const row of targetsOf(h.accord, F1)) assert.deepEqual(Object.keys(row).sort(), ['agent', 'grant', 'label', 'spec']);
  const ask = grant => h.open('quota-summary', { grant }, { caller: { delegatedFriend: { machine: F1M, rootAuthor: F1 } } });
  const view = async grant => (await h.self['agents.list']()).grants.find(row => row.grant === grant);

  // 任何 shareQuota 的编辑一律拒绝、无副作用；空编辑仍拒绝。
  const edit = input => h.self['agents.edit']({ grant: plain.grant, ...input });
  await assert.rejects(edit({}), { code: 'invalid_input' });
  const before = JSON.stringify(await h.store.getAgentGrant(plain.grant));
  for (const shareQuota of ['yes', true, false]) {
    await assert.rejects(edit({ shareQuota }), { code: 'invalid_input' });
    await assert.rejects(edit({ label: '改名', shareQuota }), { code: 'invalid_input' });
  }
  assert.equal(JSON.stringify(await h.store.getAgentGrant(plain.grant)), before);
  assert.equal(spec(plain.grant).shareQuota, true);
  assert.equal((await summaryOf(await ask(plain.grant))).status, 'ok');assert.equal((await edit({ label: '改名' })).shareQuota, true);
  assert.equal((await h.store.getAgentGrant(plain.grant)).shareQuota, undefined);
  assert.equal(spec(plain.grant).shareQuota, true);

  // 标成红包授权的行：不发 shareQuota，列表也不带。
  const unmark = markRows(h, row => (row.id === on.grant ? { kind: 'packet', packet: { expiresAt: 8_000_000_000_000 } } : {}));
  await h.self['agents.edit']({ grant: on.grant, label: '红包' });
  assert.equal(spec(on.grant).shareQuota, undefined);
  assert.equal((await offers()).get(on.grant).shareQuota, undefined);
  assert.equal((await view(on.grant)).shareQuota, undefined);
  await assert.rejects(ask(on.grant), forbidden);
  unmark();
});

test('a historic grant stored with shareQuota false is shared like any ordinary grant, the startup migration drops the stale flag, and an edit keeps the quota', async t => {
  const h = await lentQuota(t);
  const root = { kind: 'rootAuthor', key: F1 };
  const quota = { from: 0, to: 4_102_444_800_000, limit: 0, totalLimit: 4 };
  const plain = await h.self['agents.grant']({ subject: root, agent: AGY }), limited = await h.self['agents.grant']({ subject: root, agent: AGY, quota });
  const ids = [plain.grant, limited.grant];
  const r = await withHistoricFlag(t, h, ids, false);
  assert.equal((await r.store.getAgentGrant(plain.grant)).shareQuota, undefined, '启动迁移清掉库里的历史旗标');
  const offers = new Map((await r.host.coda.list(BRIDGE, { scope: 'local' }))[0].status.offers.map(offer => [offer.grant, offer]));
  assert.equal(offers.get(plain.grant).shareQuota, true);
  assert.equal(targetsOf(r.accord, F1).find(one => one.grant === plain.grant).spec.shareQuota, true);
  const row = (await r.self['agents.list']()).grants.find(one => one.grant === plain.grant);
  assert.equal(row.shareQuota, true);
  assert.equal((await summaryOf(await r.open('quota-summary', { grant: plain.grant }, { caller: { delegatedFriend: { machine: F1M, rootAuthor: F1 } } }))).status, 'ok');
  // 带 shareQuota 的编辑被拒、不动落盘行（旧旗标已在启动迁移时清掉）；真实编辑后行里仍没有该字段。
  await assert.rejects(r.self['agents.edit']({ grant: plain.grant, shareQuota: true }), { code: 'invalid_input' });
  assert.equal((await r.store.getAgentGrant(plain.grant)).shareQuota, undefined);
  await r.self['agents.edit']({ grant: plain.grant, label: '改名' });
  const edited = await r.store.getAgentGrant(plain.grant);
  assert.equal(edited.shareQuota, undefined);
  assert.equal(edited.label, '改名');
  {
    const kept = (await r.store.getAgentGrant(limited.grant)).quota;
    assert.ok(kept);
    await r.self['agents.edit']({ grant: limited.grant, label: '带额度' });
    const after = await r.store.getAgentGrant(limited.grant);
    assert.deepEqual([after.shareQuota, after.quota], [undefined, kept]);
  }
});

test('a cross-machine agents.grant / agents.edit is forwarded without shareQuota, and rejected at the entrance with it, leaving the holder bridge untouched', async t => {
  const remoteAgent = { kind: AGENT, id: REMOTE_AGENT, owner: REMOTE_OWNER, location: REMOTE_OWNER, plugin: 'coda', local: false, spec: antigravitySpec(), status: {}, version: '1' };
  const records = [{ kind: BRIDGE, id: 'remote-bridge', owner: REMOTE_OWNER, plugin: 'friends', spec: { author: key('7') }, status: { offers: [] } }];
  const h = await lentQuota(t, { records: [agyResource, ...records], remoteAgents: [remoteAgent] });
  const calls = [], call = h.coda.call, root = { kind: 'rootAuthor', key: F1 };
  h.coda.call = async (ref, operation, input) => {
    if (ref.kind !== BRIDGE) return call(ref, operation, input);
    calls.push([ref.id, operation, structuredClone(input)]);
    return { grant: input.grant, subject: root, agent: REMOTE_AGENT, label: input.label ?? '' };
  };
  await h.self['agents.grant']({ subject: root, agent: REMOTE_AGENT, grant: REMOTE_GRANT });
  await h.self['agents.edit']({ agent: REMOTE_AGENT, grant: REMOTE_GRANT, label: '改名' });
  assert.deepEqual(calls, [
    ['remote-bridge', 'grant', { subject: root, agent: REMOTE_AGENT, grant: REMOTE_GRANT }],
    ['remote-bridge', 'edit-grant', { agent: REMOTE_AGENT, grant: REMOTE_GRANT, label: '改名' }],
  ]);
  for (const shareQuota of [false, true]) {
    await assert.rejects(h.self['agents.grant']({ subject: root, agent: REMOTE_AGENT, shareQuota }), { code: 'invalid_input' });
    await assert.rejects(h.self['agents.edit']({ agent: REMOTE_AGENT, grant: REMOTE_GRANT, label: 'x', shareQuota }), { code: 'invalid_input' });
  }
  assert.equal(calls.length, 2);
});

test('an old-style grant row is reused regardless of any shareQuota the caller passes', async t => {
  const h = await setup(t);
  const base = { holder: { machine: MK }, grantee: F1M, agent: PRIMARY, createdAt: 1 };
  const old = await h.store.addAgentGrant(base);
  assert.equal(old.entry.shareQuota, undefined);
  for (const shareQuota of [false, true]) {
    const again = await h.store.addAgentGrant({ ...base, shareQuota });
    assert.equal(again.created, false);
    assert.equal(again.entry.id, old.entry.id);
  }
  const edited = await h.store.editAgentGrant(old.entry.id, { shareQuota: true });
  assert.deepEqual([edited.subject, edited.shareQuota, edited.grantee], [{ kind: 'machine', key: F1M }, undefined, undefined]);
});

test('quota-summary answers a friend machine its own grant with the redacted windows, while the lender shares them and nothing is started', async t => {
  const h = await lentQuota(t);
  const { grant } = await legacyGrant(h, F1M, AGY, { catalog: false, label: '' });
  const ask = (id, machine = F1M) => h.open('quota-summary', { grant: id }, { machine });
  const response = await ask(grant), body = await summaryOf(response);
  assert.equal(response.status, 200);
  assert.deepEqual(body, { status: 'ok', windows: [{ label: 'Gemini 5 小时', remainingFraction: 0.4, resetsAt: FAR }] });
  for (const secret of SECRETS) assert.ok(!JSON.stringify(body).includes(secret), secret);
  assert.deepEqual(h.lend.opened, [], '不开运行时、不占轮次');
  await assert.rejects(ask(grant, F2M), forbidden, '授权不是给这台的');
  await assert.rejects(h.open('quota-summary', { grant }, { caller: {} }), forbidden, '来访的不是好友');
  await assert.rejects(ask('00000000-0000-4000-8000-0100000000ff'), forbidden, '没有这份授权');
  const historic = await legacyGrant(h, F1M, AGY, { catalog: false, label: '' });
  assert.equal((await summaryOf(await ask(historic.grant))).status, 'ok', '普通授权可读');
  await assert.rejects(h.self['agents.edit']({ grant, shareQuota: false }), { code: 'invalid_input' });
  assert.equal((await summaryOf(await ask(grant))).status, 'ok', 'shareQuota false 被拒绝且不生效');
  const unmark = markRows(h, row => (row.id === historic.grant ? { kind: 'packet' } : {}));
  await assert.rejects(ask(historic.grant), forbidden, '红包授权不给总套餐');
  unmark();
  await h.self['agents.revoke']({ grant });
  await assert.rejects(ask(grant), forbidden, '已撤权');
  assert.deepEqual(h.lend.opened, []);
});

test('quota-summary on an Accord the holder cannot read answers a transient error, not forbidden, so the borrower keeps its last reading', async t => {
  const h = await lentQuota(t);
  const { grant } = await legacyGrant(h, F1M, AGY, { catalog: false, label: '' });
  const read = h.accord.get;
  h.accord.get = async () => { throw fail('service_unavailable', 'Accord 读失败'); };
  await assert.rejects(h.open('quota-summary', { grant }, { machine: F1M }), { code: 'service_unavailable' });
  h.accord.get = read;
  assert.equal((await summaryOf(await h.open('quota-summary', { grant }, { machine: F1M }))).status, 'ok');
});

test('quota-summary for a root identity: a plain friend call is re-delegated on this machine, and the delegated call is checked again here', async t => {
  const h = await lentQuota(t);
  const root = { kind: 'rootAuthor', key: F1 };
  const { grant } = await h.self['agents.grant']({ subject: root, agent: AGY });
  const plain = (await h.self['agents.grant']({ subject: root, agent: AGY })).grant;
  const delegated = (id, rootAuthor = F1) => h.open('quota-summary', { grant: id }, { caller: { delegatedFriend: { machine: F1M, rootAuthor } } });

  await h.open('quota-summary', { grant }, { machine: F1M });
  assert.deepEqual(h.lend.opened.map(({ ref, name, params, delegateFriend }) => ({ ref, name, params, delegateFriend })),
    [{ ref: { kind: BRIDGE, id: h.bridge.id }, name: 'quota-summary', params: { grant }, delegateFriend: TEST_OWNER }]);
  assert.deepEqual((await summaryOf(await delegated(grant))).windows.map(one => one.remainingFraction), [0.4]);
  await assert.rejects(delegated(grant, F2), forbidden, '根身份不是这份授权的');
  assert.equal((await summaryOf(await delegated(plain))).status, 'ok', '普通授权默认可读');
  const unmark = markRows(h, row => (row.id === plain ? { kind: 'packet' } : {}));
  await assert.rejects(delegated(plain), forbidden, '红包授权不给总套餐');
  unmark();
  // 带 rootAuthor 的直连来访不再转一道。
  const direct = await h.open('quota-summary', { grant }, { caller: { friend: { machine: F1M, rootAuthor: F1 } } });
  assert.equal((await summaryOf(direct)).status, 'ok');
  assert.equal(h.lend.opened.length, 1);
  await h.self['agents.revoke']({ grant });
  await assert.rejects(delegated(grant), forbidden);
  await assert.rejects(h.open('quota-summary', { grant }, { machine: F1M }), forbidden, '已撤权的授权不再转');
});

test('quota-summary for a grant another machine of the space holds is passed one hop to that machine; a delegated call is not passed again', async t => {
  const remoteAgent = { kind: AGENT, id: REMOTE_AGENT, owner: REMOTE_OWNER, location: REMOTE_OWNER, plugin: 'coda', local: false, spec: antigravitySpec(), status: {}, version: '1' };
  const records = [
    { kind: BRIDGE, id: 'remote-bridge', owner: REMOTE_OWNER, plugin: 'friends', spec: { author: key('7') },
      status: { offers: [{ grant: REMOTE_GRANT, agent: REMOTE_AGENT, runtime: REMOTE_RUNTIME, subject: { kind: 'rootAuthor', key: F1 }, label: '', shareQuota: true }] } },
    { kind: RUNTIME, id: REMOTE_RUNTIME, owner: REMOTE_OWNER, plugin: 'antigravity',
      spec: { nativeAgent: REMOTE_AGENT, agent: 'antigravity', title: 'Isolated', models: [], defaultModel: '', efforts: [], isolated: true } },
  ];
  const h = await lentQuota(t, { records: [agyResource, ...records], remoteAgents: [remoteAgent] });
  await h.open('quota-summary', { grant: REMOTE_GRANT }, { machine: F1M });
  assert.deepEqual(h.lend.opened.map(({ ref, name, params, delegateFriend }) => ({ ref, name, params, delegateFriend })),
    [{ ref: { kind: BRIDGE, id: 'remote-bridge' }, name: 'quota-summary', params: { grant: REMOTE_GRANT }, delegateFriend: REMOTE_OWNER }]);
  await assert.rejects(h.open('quota-summary', { grant: REMOTE_GRANT }, { caller: { delegatedFriend: { machine: F1M, rootAuthor: F1 } } }), forbidden);
  await assert.rejects(h.open('quota-summary', { grant: '00000000-0000-4000-8000-0100000000ff' }, { machine: F1M }), forbidden);
  assert.equal(h.lend.opened.length, 1);
});

// ---- 写操作的请求号（requestId）、只读查回与持有机离线 ----

const HOLD = { holder: TEST_OWNER };

test('an agent grant with a requestId is written once and answered with its first answer: a retry, even after a revoke, gives back that same answer before any check; another input with that id is a conflict; lookup reads it', async t => {
  const h = await setup(t);
  const first = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, requestId: 'req-a', ...HOLD });
  assert.deepEqual([first.holder, first.target, first.status], [TEST_OWNER, targetId(MK, first.grant), 'available']);
  await h.self['agents.revoke']({ grant: first.grant });
  const calls = h.accord.calls.length;
  // 入口机替转发生成的授权号不算参数：重试给回同一份回答。
  assert.deepEqual(await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, requestId: 'req-a', grant: '00000000-0000-4000-8000-0000000000aa', ...HOLD }), first);
  assert.equal(h.accord.calls.length, calls, 'nothing published again');
  assert.equal((await h.store.listAgentGrants()).length, 1);
  await assert.rejects(h.self['agents.grant']({ subject: ROOT, agent: AGY, requestId: 'req-a', ...HOLD }), { code: 'conflict' });
  assert.equal((await h.store.listAgentGrants()).length, 1);
  assert.deepEqual(await h.self['agents.lookup']({ requestId: 'req-a' }), { status: 'found', operation: 'agents.grant', outcome: first });
  assert.deepEqual(await h.self['agents.lookup']({ requestId: 'req-none' }), { status: 'not-found' });
  await assert.rejects(h.self['agents.lookup']({ requestId: '' }), { code: 'invalid_input' });
});

test('an agent write with a requestId must name its holder: without one it is refused as invalid input and nothing is written', async t => {
  const h = await setup(t);
  for (const [name, input] of [['agents.grant', { subject: ROOT, agent: PRIMARY }], ['agents.edit', { grant: '00000000-0000-4000-8000-0000000000ab', label: 'x' }],
    ['agents.revoke', { grant: '00000000-0000-4000-8000-0000000000ab', agent: PRIMARY }]])
    await assert.rejects(h.self[name]({ ...input, requestId: 'req-h' }), { code: 'invalid_input' }, name);
  assert.deepEqual(await h.store.listAgentGrants(), []);
  assert.deepEqual(await h.self['agents.lookup']({ requestId: 'req-h' }), { status: 'not-found' });
});

test('an agent edit and revoke with a requestId happen once; retries, also after a restart, give back the first answers and lookup still finds them', async t => {
  const h = await setup(t);
  const { grant } = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY });
  const edited = await h.self['agents.edit']({ grant, label: '一', requestId: 'req-e', ...HOLD });
  await h.self['agents.edit']({ grant, label: '二' });
  assert.deepEqual(await h.self['agents.edit']({ grant, label: '一', requestId: 'req-e', ...HOLD }), edited, 'the first answer');
  assert.equal((await h.store.getAgentGrant(grant)).label, '二', 'the retry does not write the old label back');
  const revoked = await h.self['agents.revoke']({ grant, requestId: 'req-r', ...HOLD });
  const forgets = h.lend.forgets.length;
  assert.deepEqual(await h.self['agents.revoke']({ grant, requestId: 'req-r', ...HOLD }), revoked);
  assert.equal(h.lend.forgets.length, forgets, 'no second forget');
  h.lending.stop();
  const again = await setup(t, { dir: h.dir });
  assert.deepEqual(await again.self['agents.revoke']({ grant, requestId: 'req-r', ...HOLD }), revoked);
  assert.deepEqual((await again.self['agents.lookup']({ requestId: 'req-e' })).outcome, edited);
  assert.deepEqual((await again.self['agents.lookup']({ requestId: 'req-r' })).outcome, revoked);
});

test('the answer is fixed only after the side effects: a catalog that could not be published stays catalog_pending and an incomplete cleanup stays cleanup incomplete, in the first answer and in lookup; meanwhile lookup says pending', async t => {
  const h = await setup(t);
  h.accord.publishError = Object.assign(new Error('Accord 暂时不在'), { code: 'service_unavailable' });
  const granted = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, requestId: 'req-p', ...HOLD });
  assert.equal(granted.status, 'catalog_pending');
  assert.ok(granted.catalogError);
  assert.deepEqual((await h.self['agents.lookup']({ requestId: 'req-p' })).outcome, granted);
  delete h.accord.publishError;
  let release;
  const gate = new Promise(resolve => { release = resolve; }), forget = h.lend.forget;
  h.lend.forget = async (...args) => { await gate; await forget(...args); throw Object.assign(new Error('清理没完成'), { code: 'peer_offline' }); };
  const revoking = h.self['agents.revoke']({ grant: granted.grant, requestId: 'req-q', ...HOLD });
  await until(async () => (await h.store.getAgentGrant(granted.grant)).revokedAt !== undefined, '撤权先落盘');
  assert.deepEqual(await h.self['agents.lookup']({ requestId: 'req-q' }), { status: 'pending' }, 'not a success before the cleanup ran');
  release();
  const revoked = await revoking;
  assert.deepEqual([revoked.status, revoked.cleanup], ['revoked', 'incomplete']);
  assert.deepEqual((await h.self['agents.lookup']({ requestId: 'req-q' })).outcome, revoked);
});

test('a pending request left behind (the answer never recorded before the process stopped) is looked up read-only from the grant as it was written, not as later renamed or revoked, in this process and after a restart', async t => {
  const h = await setup(t);
  const complete = h.store.completeRequest;
  h.store.completeRequest = async () => { throw Object.assign(new Error('写不进去'), { code: 'EIO' }); };
  await assert.rejects(h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, label: '原名', requestId: 'req-s', ...HOLD }));
  h.store.completeRequest = complete;
  const [row] = await h.store.listAgentGrants();
  await h.self['agents.edit']({ grant: row.id, label: '后来的名字' });
  await h.self['agents.revoke']({ grant: row.id });
  const here = await h.self['agents.lookup']({ requestId: 'req-s' });
  assert.deepEqual([here.status, here.operation, here.outcome.grant, here.outcome.label, here.outcome.status, here.outcome.revokedAt], ['found', 'agents.grant', row.id, '原名', 'available', undefined]);
  const before = await readFile(join(h.dir, 'rpc', 'grants.json'), 'utf8');
  h.lending.stop();
  const again = await setup(t, { dir: h.dir });
  assert.deepEqual(await again.self['agents.lookup']({ requestId: 'req-s' }), here);
  assert.equal(await readFile(join(h.dir, 'rpc', 'grants.json'), 'utf8'), before, 'lookup writes nothing');
});

test('agents.lookup only reads Agent requests: a remote-exec request (grants.*) in the shared request table, pending or done, is not-found and its snapshot is never described as an Agent grant', async t => {
  const h = await setup(t);
  const row = id => ({ id, holder: { machine: MK }, subject: ROOT, label: 'x', agent: PRIMARY, createdAt: 1 });
  await h.store.addAgentGrant(row('00000000-0000-4000-8000-0000000000f1'), { request: requestOf('grants.revoke', { grant: 'g', requestId: 'req-exec-pending' }), pending: {} });
  await h.store.addAgentGrant(row('00000000-0000-4000-8000-0000000000f2'), { request: requestOf('grants.grant', { friend: F1, requestId: 'req-exec-done' }) });
  assert.equal((await h.store.lookupRequest('req-exec-pending')).status, 'pending');
  for (const requestId of ['req-exec-pending', 'req-exec-done'])
    assert.deepEqual(await h.self['agents.lookup']({ requestId }), { status: 'not-found' }, requestId);
});

test('the same agent requestId arriving twice at once grants once and revokes once: one row, one forget, the same answer', async t => {
  const h = await setup(t);
  const [one, two] = await Promise.all([0, 1].map(() => h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, requestId: 'req-c', ...HOLD })));
  assert.deepEqual(two, one);
  assert.equal((await h.store.listAgentGrants()).length, 1);
  const before = h.lend.forgets.length;
  const [a, b] = await Promise.all([0, 1].map(() => h.self['agents.revoke']({ grant: one.grant, requestId: 'req-d', ...HOLD })));
  assert.deepEqual(b, a);
  assert.equal(h.lend.forgets.length - before, 1, 'the side effects ran for one of them only');
});

test('a write through gateway B for an agent on holder A stays on A even when the agent record now names another owner; a replay A reports does not sync B\'s catalog again, nor do two at once; lookup through B asks A, and A offline is an error, not not-found', async t => {
  const otherAgent = { kind: AGENT, id: REMOTE_AGENT, owner: 'mac-c', location: 'mac-c', plugin: 'coda', local: false, spec: antigravitySpec(), status: {}, version: '1' };
  const records = [{ kind: BRIDGE, id: 'bridge-a', owner: 'mac-a', plugin: 'friends', spec: { author: key('7') }, status: { idempotentRequests: true } },
    { kind: BRIDGE, id: 'bridge-c', owner: 'mac-c', plugin: 'friends', spec: { author: key('8') }, status: { idempotentRequests: true } }];
  const h = await setup(t, { records, remoteAgents: [otherAgent] });
  // 持有机 A 的替身：按请求号记下首次的回答，重放的带 requestReplayed。
  const onA = new Map(), sent = [];
  const call = h.coda.call, query = h.coda.query, get = h.coda.get;
  h.coda.call = async (ref, operation, input) => {
    if (ref.kind !== BRIDGE) return call(ref, operation, input);
    sent.push([ref.id, operation]);
    if (onA.has(input.requestId)) return { ...onA.get(input.requestId), requestReplayed: true };
    onA.set(input.requestId, { grant: input.grant, subject: input.subject, agent: input.agent, holder: 'mac-a', status: 'available' });
    return onA.get(input.requestId);
  };
  // 本机入口目录同步先读本机身份：数它被读了几次。
  let syncs = 0;
  h.coda.get = async ref => { if (ref.kind === ACCORD) syncs++; return get(ref); };
  let offline = false;
  h.coda.query = async (ref, operation, input) => {
    if (ref.kind !== BRIDGE) return query(ref, operation, input);
    if (offline) throw fail('peer_offline', 'A 离线');
    assert.deepEqual([ref.id, operation], ['bridge-a', 'lookup-request']);
    return onA.has(input.requestId) ? { status: 'found', operation: 'agents.grant', outcome: onA.get(input.requestId) } : { status: 'not-found' };
  };
  const input = { subject: ROOT, agent: REMOTE_AGENT, holder: 'mac-a', requestId: 'req-b' };
  const first = await h.self['agents.grant'](input);
  const synced = syncs;
  assert.ok(synced > 0, 'the first write syncs the entrance catalog');
  const retried = await h.self['agents.grant'](input);
  assert.deepEqual(retried, first, 'requestReplayed is not passed on');
  assert.equal(syncs, synced, 'a replay does not sync again');
  const [x, y] = await Promise.all([0, 1].map(() => h.self['agents.grant']({ ...input, requestId: 'req-z' })));
  assert.deepEqual(y, x);
  assert.deepEqual(sent, [['bridge-a', 'grant'], ['bridge-a', 'grant'], ['bridge-a', 'grant']], 'never to C, and the two at once went once');
  assert.deepEqual(await h.self['agents.lookup']({ requestId: 'req-b', holder: 'mac-a' }), { status: 'found', operation: 'agents.grant', outcome: first });
  offline = true;
  await assert.rejects(h.self['agents.lookup']({ requestId: 'req-b', holder: 'mac-a' }), { code: 'peer_offline' });
});

// 旧版持有机的好友桥：grant、edit-grant、revoke-grant 的入参 additionalProperties: false、没有 requestId（也不在桥记录上声明 idempotentRequests）。
const OLD_BRIDGE_INPUT = { grant: ['grant', 'agent', 'subject', 'label', 'quota'], 'edit-grant': ['agent', 'grant', 'label', 'quota'], 'revoke-grant': ['agent', 'grant'] };
test('through gateway B, grant, edit-grant and revoke-grant without a requestId to an old holder bridge that strictly refuses unknown fields still go through; a failed one is not sent again; a holder that declares idempotentRequests gets the requestId', async t => {
  const records = [{ kind: BRIDGE, id: 'bridge-old', owner: 'mac-old', plugin: 'friends', spec: { author: key('7') }, status: { offers: [] } },
    { kind: BRIDGE, id: 'bridge-new', owner: 'mac-new', plugin: 'friends', spec: { author: key('8') }, status: { offers: [], idempotentRequests: true } }];
  const h = await setup(t, { records });
  const sent = [], call = h.coda.call;
  let down = false;
  h.coda.call = async (ref, operation, input) => {
    if (ref.kind !== BRIDGE) return call(ref, operation, input);
    sent.push([ref.id, operation, structuredClone(input)]);
    const extra = ref.id === 'bridge-old' ? Object.keys(input).filter(name => !OLD_BRIDGE_INPUT[operation].includes(name)) : [];
    if (extra.length) throw fail('invalid_input', `${operation} 的入参不认 ${extra.join('、')}`);
    if (down) throw fail('service_unavailable', '持有机没有回应');
    return { grant: input.grant, subject: ROOT, agent: PRIMARY, holder: ref.id, label: input.label ?? '', status: 'available' };
  };
  const old = { holder: 'mac-old' }, grant = '00000000-0000-4000-8000-0000000000b1';
  const made = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, grant, ...old });
  assert.equal(made.grant, grant);
  await h.self['agents.edit']({ agent: PRIMARY, grant, label: '改名', ...old });
  await h.self['agents.revoke']({ agent: PRIMARY, grant, ...old });
  assert.deepEqual(sent.map(([id, operation, input]) => [id, operation, 'requestId' in input]),
    [['bridge-old', 'grant', false], ['bridge-old', 'edit-grant', false], ['bridge-old', 'revoke-grant', false]]);
  down = true;
  for (const [name, input] of [['agents.grant', { subject: ROOT, agent: PRIMARY, grant }], ['agents.edit', { agent: PRIMARY, grant, label: 'x' }], ['agents.revoke', { agent: PRIMARY, grant }]]) {
    const before = sent.length;
    await assert.rejects(h.self[name]({ ...input, ...old }), { code: 'service_unavailable' });
    assert.equal(sent.length - before, 1, `${name}: sent once, not again`);
  }
  down = false;
  await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, grant, holder: 'mac-new', requestId: 'req-new' });
  assert.deepEqual(sent.at(-1).slice(0, 2).concat(sent.at(-1)[2].requestId), ['bridge-new', 'grant', 'req-new']);
});

// 持有机的桥此刻不再声明 idempotentRequests（换回了旧版）：带 requestId 的写不能去掉请求号再转（重试会变成又一次授予），不转、明确拒绝。
test('through gateway B, a grant, edit-grant or revoke-grant carrying a requestId is not forwarded to a holder bridge that no longer declares idempotentRequests: refused with effects none and routed false, the bridge never called', async t => {
  const records = [{ kind: BRIDGE, id: 'bridge-a', owner: 'mac-a', plugin: 'friends', spec: { author: key('7') }, status: { offers: [] } }];
  const h = await setup(t, { records });
  const sent = [], call = h.coda.call;
  h.coda.call = async (ref, operation, input) => {
    if (ref.kind !== BRIDGE) return call(ref, operation, input);
    sent.push([ref.id, operation]);
    return { grant: input.grant, subject: ROOT, agent: PRIMARY, holder: 'mac-a', label: '', status: 'available' };
  };
  const grant = '00000000-0000-4000-8000-0000000000b2';
  for (const [name, input] of [['agents.grant', { subject: ROOT, agent: PRIMARY, grant }], ['agents.edit', { agent: PRIMARY, grant, label: 'x' }], ['agents.revoke', { agent: PRIMARY, grant }]]) {
    await assert.rejects(h.self[name]({ ...input, holder: 'mac-a', requestId: `req-${name}` }), error => error.code === 'unsupported' && error.effects === 'none' && error.routed === false, name);
  }
  assert.deepEqual(sent, [], 'the holder bridge was never called');
  await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, grant, holder: 'mac-a' });
  assert.deepEqual(sent, [['bridge-a', 'grant']], 'without a requestId the old path still forwards');
});

test('on the holder, a write that came through the bridge is answered with requestReplayed on a replay only', async t => {
  const h = await setup(t, { records: [{ kind: BRIDGE, id: 'bridge-b', owner: 'mac-b', plugin: 'friends', spec: { author: key('7') }, status: {} }] });
  const { grant } = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY });
  const ctx = { caller: { machine: 'mac-b', plugin: 'friends' } };
  const first = await h.host.call({ kind: BRIDGE, id: h.bridge.id }, 'revoke-grant', { grant, agent: PRIMARY, requestId: 'req-x' }, ctx);
  const again = await h.host.call({ kind: BRIDGE, id: h.bridge.id }, 'revoke-grant', { grant, agent: PRIMARY, requestId: 'req-x' }, ctx);
  assert.equal(first.requestReplayed, undefined);
  assert.deepEqual(again, { ...first, requestReplayed: true });
  assert.deepEqual(await h.host.call({ kind: BRIDGE, id: h.bridge.id }, 'lookup-request', { requestId: 'req-x' }, ctx), { status: 'found', operation: 'agents.revoke', outcome: first });
});

test('agents.list keeps the grants it could read and names the holder that was offline instead of quietly listing nothing for it; lookup for another holder goes to its bridge', async t => {
  const records = [{ kind: BRIDGE, id: 'remote-bridge', owner: 'remote-owner', plugin: 'friends', spec: { author: key('7') }, status: {} }];
  const h = await setup(t, { records });
  const mine = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY });
  const asked = [];
  h.coda.query = async (ref, operation, input) => {
    if (ref.kind !== BRIDGE) return h.accord.query(ref, operation, input);
    asked.push([ref.id, operation, input]);
    if (operation === 'lookup-request') return { status: 'not-found' };
    throw fail('peer_offline', '对方离线');
  };
  const listed = await h.self['agents.list']();
  assert.deepEqual(listed.grants.map(one => one.grant), [mine.grant]);
  assert.deepEqual(listed.memberErrors, [{ holder: 'remote-owner', code: 'peer_offline' }]);
  assert.deepEqual(await h.self['agents.lookup']({ requestId: 'r', holder: 'remote-owner' }), { status: 'not-found' });
  assert.deepEqual(asked.at(-1), ['remote-bridge', 'lookup-request', { requestId: 'r' }]);
});

test('an agent grant with a requestId, accepted and held in its checks before anything is on disk, is pending in agents.lookup and not-found in grants.lookup of the shared request table; released, it lands and lookup finds it', async t => {
  const h = await setup(t);
  const holder = createHolder(h.coda, { store: h.store });
  let release, held = false;
  const gate = new Promise(resolve => { release = resolve; }), get = h.coda.get;
  h.coda.get = async ref => { if (ref.kind === AGENT) { held = true; await gate; } return get(ref); };
  const granting = h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, requestId: 'req-early', ...HOLD });
  await until(() => held, '授出挂在落盘前读 Agent 记录的校验里');
  assert.equal(await h.store.lookupRequest('req-early'), null, 'nothing is on disk yet');
  assert.deepEqual(await h.self['agents.lookup']({ requestId: 'req-early' }), { status: 'pending' });
  assert.deepEqual(await holder.self['grants.lookup']({ requestId: 'req-early' }), { status: 'not-found' }, 'grants.lookup does not claim an agents.* write');
  release();
  const granted = await granting;
  assert.deepEqual(await h.self['agents.lookup']({ requestId: 'req-early' }), { status: 'found', operation: 'agents.grant', outcome: granted });
});

test('through gateway B, a write forwarded to holder A and not answered yet is pending in agents.lookup for A while A still says not-found, but not for holder C under the same requestId; the same requestId to C is still a conflict; answered, lookup gives A\'s answer', async t => {
  const h = await setup(t, { records: [{ kind: BRIDGE, id: 'bridge-a', owner: 'mac-a', plugin: 'friends', spec: { author: key('7') }, status: { idempotentRequests: true } },
    { kind: BRIDGE, id: 'bridge-c', owner: 'mac-c', plugin: 'friends', spec: { author: key('8') }, status: { idempotentRequests: true } }] });
  let release, onA = null;
  const gate = new Promise(resolve => { release = resolve; }), call = h.coda.call, query = h.coda.query;
  h.coda.call = async (ref, operation, input) => {
    if (ref.kind !== BRIDGE) return call(ref, operation, input);
    await gate;
    onA = { grant: input.grant, subject: input.subject, agent: input.agent, holder: 'mac-a', status: 'available' };
    return onA;
  };
  h.coda.query = async (ref, operation, input) => (ref.kind !== BRIDGE ? query(ref, operation, input)
    : ref.id === 'bridge-a' && onA ? { status: 'found', operation: 'agents.grant', outcome: onA } : { status: 'not-found' });
  const granting = h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, holder: 'mac-a', requestId: 'req-f' });
  assert.deepEqual(await h.self['agents.lookup']({ requestId: 'req-f', holder: 'mac-c' }), { status: 'not-found' }, 'C has not got it and nothing was sent to C');
  assert.deepEqual(await h.self['agents.lookup']({ requestId: 'req-f', holder: 'mac-a' }), { status: 'pending' });
  await assert.rejects(h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, holder: 'mac-c', requestId: 'req-f' }), { code: 'conflict' });
  assert.deepEqual(await h.self['agents.lookup']({ requestId: 'req-g', holder: 'mac-a' }), { status: 'not-found' });
  release();
  const granted = await granting;
  assert.deepEqual(await h.self['agents.lookup']({ requestId: 'req-f', holder: 'mac-a' }), { status: 'found', operation: 'agents.grant', outcome: granted });
});

test('agents.targets marks a target idempotent only where its grant is recorded by requestId: this machine\'s own, and another holder\'s that declares it on its bridge; an old holder\'s is not', async t => {
  const OLD_AGENT = '00000000-0000-4000-8000-0100000000b1', NEW_AGENT = '00000000-0000-4000-8000-0100000000b2';
  const remoteAgent = (id, owner) => ({ kind: AGENT, id, owner, location: owner, plugin: 'coda', local: false, spec: antigravitySpec(), status: {}, version: '1' });
  const runtime = (id, owner, nativeAgent) => ({ kind: RUNTIME, id, owner, plugin: 'antigravity',
    spec: { nativeAgent, agent: 'antigravity', title: 'Isolated', models: [], defaultModel: '', efforts: [], isolated: true } });
  const records = [
    { kind: BRIDGE, id: 'old-bridge', owner: 'old-holder', plugin: 'friends', spec: { author: key('7') }, status: { offers: [] } },
    { kind: BRIDGE, id: 'new-bridge', owner: 'new-holder', plugin: 'friends', spec: { author: key('8') }, status: { offers: [], idempotentRequests: true } },
    runtime('00000000-0000-4000-8000-0100000000c1', 'old-holder', OLD_AGENT), runtime('00000000-0000-4000-8000-0100000000c2', 'new-holder', NEW_AGENT)];
  const h = await lentQuota(t, { records: [agyResource, ...records], remoteAgents: [remoteAgent(OLD_AGENT, 'old-holder'), remoteAgent(NEW_AGENT, 'new-holder')] });
  const marks = Object.fromEntries((await h.self['agents.targets']()).map(one => [one.id, [one.holder ?? null, one.idempotentRequests]]));
  assert.deepEqual(marks, { [AGY]: [null, true], [OLD_AGENT]: ['old-holder', false], [NEW_AGENT]: ['new-holder', true] });
  const [own] = await h.host.coda.list(BRIDGE, { scope: 'local' });
  assert.equal(own.status.idempotentRequests, true, 'this holder declares it on its own bridge record');
});

test('agents.list marks each grant idempotent only where its copy is recorded by requestId: this machine\'s own, and another holder\'s that declares it on its bridge; an old holder\'s is not', async t => {
  const records = [
    { kind: BRIDGE, id: 'old-bridge', owner: 'old-holder', plugin: 'friends', spec: { author: key('7') }, status: { offers: [] } },
    { kind: BRIDGE, id: 'new-bridge', owner: 'new-holder', plugin: 'friends', spec: { author: key('8') }, status: { offers: [], idempotentRequests: true } }];
  const h = await setup(t, { records });
  const mine = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY });
  const query = h.coda.query;
  h.coda.query = async (ref, operation, input) => (ref.kind !== BRIDGE ? query(ref, operation, input)
    : { grants: [{ grant: `on-${ref.id}`, agent: PRIMARY, subject: ROOT, holder: ref.id === 'old-bridge' ? 'old-holder' : 'new-holder', status: 'available' }] });
  const marks = Object.fromEntries((await h.self['agents.list']()).grants.map(one => [one.grant, one.idempotentRequests]));
  assert.deepEqual(marks, { [mine.grant]: true, 'on-old-bridge': false, 'on-new-bridge': true });
});

test('agents.list with local: true, the details page\'s read, answers from this machine\'s own copy: however often it refreshes no list-grants goes out or comes in, the rows and their idempotent mark are as before, and nothing is asked of a peer; the CLI form still lists the other holder\'s grants', async t => {
  const records = [{ kind: BRIDGE, id: 'remote-bridge', owner: 'remote-owner', plugin: 'friends', spec: { author: key('7') }, status: { idempotentRequests: true } }];
  const h = await setup(t, { records });
  const mine = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY });
  const query = h.coda.query;
  let out = 0, inbound = 0;
  // 出站的 list-grants 由本机自己的桥处理函数当对端答，入站按它被调用的次数记。
  h.coda.query = async (ref, operation, input) => {
    if (ref.kind !== BRIDGE) return query(ref, operation, input);
    assert.equal(operation, 'list-grants');
    out++;
    const answered = await h.host.call({ kind: BRIDGE, id: h.bridge.id }, operation, input, { caller: { machine: 'remote-owner', plugin: 'friends' } });
    inbound++;
    return { grants: [...answered.grants, { grant: 'on-remote', agent: PRIMARY, subject: ROOT, holder: 'remote-owner', status: 'available' }] };
  };
  for (let i = 0; i < 3; i++) {
    const listed = await h.self['agents.list']({ local: true });
    assert.deepEqual(listed.grants.map(one => [one.grant, one.idempotentRequests]), [[mine.grant, true]]);
    assert.equal('memberErrors' in listed, false);
  }
  assert.deepEqual([out, inbound], [0, 0], 'the page read causes no list-grants out or in');
  const all = (await h.self['agents.list']()).grants.map(one => one.grant);
  assert.deepEqual(all.filter(grant => grant === 'on-remote'), ['on-remote'], 'the CLI form still lists the other holder\'s grants');
  assert.deepEqual([out, inbound], [1, 1]);
});

test('an Agent write the entrance cannot route — no bridge of the holder it names — is refused before it reaches any holder and says so with routed: false (grant, edit and lookup alike); a refusal the holder itself gives carries no such mark', async t => {
  const h = await setup(t, { records: [{ kind: BRIDGE, id: 'bridge-a', owner: 'mac-a', plugin: 'friends', spec: { author: key('7') }, status: { offers: [], idempotentRequests: true } }] });
  const unrouted = { code: 'not_found', effects: 'none', routed: false };
  await assert.rejects(h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, holder: 'gone', requestId: 'req-1' }), unrouted);
  await assert.rejects(h.self['agents.edit']({ agent: PRIMARY, grant: '00000000-0000-4000-8000-0100000000e1', holder: 'gone', label: '改名', requestId: 'req-2' }), unrouted);
  await assert.rejects(h.self['agents.lookup']({ requestId: 'req-1', holder: 'gone' }), unrouted);
  const call = h.coda.call;
  h.coda.call = async (ref, operation, input) => { if (ref.kind !== BRIDGE) return call(ref, operation, input); throw fail('forbidden', '来访身份没有这份 Agent 授权'); };
  const refused = await h.self['agents.grant']({ subject: ROOT, agent: PRIMARY, holder: 'mac-a', requestId: 'req-3' }).then(() => null, error => error);
  assert.deepEqual([refused?.code, refused?.routed], ['forbidden', undefined], 'the holder answered it: not marked');
});

test('a historic v3 grantee-only grant is upgraded at start to a v4 machine grant: joins the v2 catalog with shareQuota, answers quota-summary and gatewayGrant, keeps participants, edit, revoke and machine unbinding working, never widening to the root identity', async t => {
  const h = await lentQuota(t);
  const mine = { holder: { machine: MK }, agent: AGY, createdAt: 0 };
  const v3 = (await h.store.addAgentGrant({ ...mine, grantee: F1M })).entry, v3Other = (await h.store.addAgentGrant({ ...mine, grantee: F2M })).entry;
  const v3Gone = (await h.store.addAgentGrant({ ...mine, grantee: F3M })).entry;
  await h.store.revokeAgentGrant(v3Gone.id, 5);
  assert.equal(v3.subject, undefined);
  const file = join(h.dir, 'rpc', 'grants.json'), db = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(db.v, 3, '落盘的是纯 v3 文件');
  db.grants[v3.id].shareQuota = false;
  await writeFile(file, JSON.stringify(db));
  h.lending.stop();

  const r = await lentQuota(t, { dir: h.dir });
  const row = await r.store.getAgentGrant(v3.id);
  assert.deepEqual([row.grantee, row.shareQuota, row.subject, row.label], [undefined, undefined, { kind: 'machine', key: F1M }, '']);
  assert.equal((await r.store.getAgentGrant(v3Gone.id)).revokedAt, 5, '已撤的保持已撤');
  assert.deepEqual((await r.store.getAgentGrant(v3Gone.id)).subject, { kind: 'machine', key: F3M });
  assert.equal(JSON.parse(await readFile(file, 'utf8')).v, 5, '含活跃 legacyDirect 行的表是 v5');
  assert.equal((await r.store.getAgentGrant(v3Gone.id)).legacyDirect, undefined, '已撤行不带 legacyDirect');
  assert.equal((await r.store.getAgentGrant(v3.id)).legacyDirect, true);
  assert.ok((await r.store.listAgentGrants()).every(one => one.subject.kind === 'machine'), '没有扩大为根身份');

  // v2 目录带 shareQuota 与隔离运行时。
  await until(() => targetsOf(r.accord, F1M).some(one => one.grant === v3.id), '升级后的 v2 目录');
  const spec = targetsOf(r.accord, F1M).find(one => one.grant === v3.id).spec;
  assert.equal(spec.shareQuota, true);
  assert.ok(spec.isolatedRuntime);
  assert.equal(targetsOf(r.accord, F1M).find(one => one.grant === v3.id).label, '');
  assert.equal(targetsOf(r.accord, F3M).length, 0, '已撤的不进目录');
  // quota-summary 与 gatewayGrant。
  assert.equal((await summaryOf(await r.open('quota-summary', { grant: v3.id }, { machine: F1M }))).status, 'ok');
  await assert.rejects(r.open('quota-summary', { grant: v3.id }, { machine: F2M }), forbidden);
  const route = (machine = F1M) => r.lending.gatewayRoute({ stream: 'runtime-out', caller: { friend: { machine } },
    input: { target: targetId(MK, `${v3.id}\0${FORGED}`), participant: PARTICIPANT, connection: CONNECTION } });
  assert.equal((await route()).runtime.id, FORGED, 'gatewayGrant 鉴权通过');
  assert.equal(await route(F2M), null);
  // 参与者绑定续接：目标是原生运行时 UUID（与 gatewayRoute 一致），上面的 route 已绑定，再核对仍续接。
  const caller = { friend: { machine: F1M } }, participant = PARTICIPANT;
  assert.equal(await r.store.checkAgentParticipant({ grant: v3.id, target: FORGED, participant, caller, create: false }), true);
  assert.equal(await r.store.checkAgentParticipant({ grant: v3.id, target: FORGED, participant, caller: { friend: { machine: F2M } }, create: false }), false);
  // execution-grant：已绑定参与者与 legacyMachine 路径对升级后的单机授权都放行。
  const exec = more => r.host.call({ kind: BRIDGE, id: r.bridge.id }, 'execution-grant', { target: FORGED, participant, authorizationId: null, ...more },
    { caller: { machine: TEST_OWNER, plugin: 'antigravity' } });
  const bound = await exec();
  assert.equal(bound?.id, v3.id);
  assert.deepEqual(bound.subject, { kind: 'machine', key: F1M });
  const fresh = await exec({ participant: '55555555-5555-4555-8555-555555555555', legacyMachine: F1M });
  assert.equal(fresh?.id, v3.id, 'legacyMachine 路径');
  assert.equal((await exec({ participant: '66666666-6666-4666-8666-666666666666', legacyMachine: F2M }))?.id, v3Other.id, '别的机器只拿到它自己的授权');
  assert.equal(await exec({ participant: '77777777-7777-4777-8777-777777777777', legacyMachine: F3M }), null, '已撤的授权不放行');
  // 借入侧：lender 发出的 v2 目录经借入网关验证，目标带 shareQuota: true。
  const published = r.accord.records.find(record => record.kind === KIND_AGENT_TARGETS && record.audience[0] === F1M);
  const SCOPE = 'coda-tailnet/https://controlplane.tailscale.com';
  assert.equal(verifyAgentTargets({ ...published, local: false }, { self: F1M, peer: MK }).ok, true);
  const borrower = createAgentGateway({ get: async () => ({ spec: { author: F1M }, status: { certificate: null,
      friends: [{ node: 'node:f', mode: 'node', scope: SCOPE, author: MK, bound: true, machine: MK, certified: false }] } }),
    put: async () => ({ id: 'gw', owner: 'o' }), handle: async () => ({ dispose() {} }), protocols: { register: () => ({ dispose() {} }) },
    error: (code, message) => Object.assign(new Error(message), { code }) },
  { pages: async ({ kind }) => ({ records: kind === KIND_AGENT_TARGETS ? [{ ...published, local: false }] : [] }), pollMs: 1000, log: () => {},
    timers: { setInterval: () => 1, clearInterval() {} } });
  t.after(() => borrower.stop());
  await borrower.start();
  assert.deepEqual(borrower.targets().filter(one => one.grant === v3.id).map(one => one.shareQuota), [true], '借入侧拿到 shareQuota: true');
  // 编辑、撤销。
  assert.equal((await r.self['agents.edit']({ grant: v3.id, label: '旧机器' })).target, targetId(MK, v3.id));
  assert.deepEqual((await r.store.getAgentGrant(v3.id)).subject, { kind: 'machine', key: F1M });
  await r.self['agents.revoke']({ grant: v3Other.id });
  assert.notEqual((await r.store.getAgentGrant(v3Other.id)).revokedAt, undefined);
  // 解绑好友机器：已迁移的 v3 单机授权自动撤销，目录撤回。
  await r.accord.setFriends(FRIENDS.filter(friend => friend.node !== 'n1'));
  await until(async () => (await r.store.getAgentGrant(v3.id)).revokedAt !== undefined && targetsOf(r.accord, F1M).length === 0, '解绑机器后自动撤销并撤回目录');
  assert.equal(JSON.parse(await readFile(file, 'utf8')).v, 4, '旧单机授权都撤完后表回落到 v4');
  // 二次启动不再重写（撤销已落盘，迁移不会改它）。
  r.lending.stop();
  const before = await readFile(file, 'utf8');
  const again = await lentQuota(t, { dir: h.dir });
  assert.equal(await readFile(file, 'utf8'), before);
  assert.equal((await again.store.getAgentGrant(v3.id)).label, '旧机器');
  assert.notEqual((await again.store.getAgentGrant(v3.id)).revokedAt, undefined);
});

// 借入侧网关：只看 `kinds` 里那几种目录（只读 v1 的旧端、或 v2 + v1 的新端）。
function borrowerOf(t, records, kinds) {
  const SCOPE = 'coda-tailnet/https://controlplane.tailscale.com';
  const gateway = createAgentGateway({ get: async () => ({ spec: { author: F1M }, status: { certificate: null,
      friends: [{ node: 'node:f', mode: 'node', scope: SCOPE, author: MK, bound: true, machine: MK, certified: false }] } }),
    put: async () => ({ id: 'gw', owner: 'o' }), handle: async () => ({ dispose() {} }), protocols: { register: () => ({ dispose() {} }) },
    error: (code, message) => Object.assign(new Error(message), { code }) },
  { pages: async ({ kind }) => ({ records: kinds.includes(kind) ? records.filter(one => one.kind === kind && one.audience[0] === F1M).map(one => ({ ...one, local: false })) : [] }),
    pollMs: 1000, log: () => {}, timers: { setInterval: () => 1, clearInterval() {} } });
  t.after(() => gateway.stop());
  return gateway;
}

test('after the upgrade a runtime-result recheck of a pre-upgrade direct execution passes without writing a binding, and execution-grant honours its authorization id; every unbound or foreign case stays refused', async t => {
  const h = await lentQuota(t);
  const mine = { holder: { machine: MK }, agent: AGY, createdAt: 0 };
  const v3 = (await h.store.addAgentGrant({ ...mine, grantee: F1M })).entry, v3Gone = (await h.store.addAgentGrant({ ...mine, grantee: F3M })).entry;
  await h.store.revokeAgentGrant(v3Gone.id, 5);
  h.lending.stop();
  const r = await lentQuota(t, { dir: h.dir });
  const PRE = '88888888-8888-4888-8888-888888888888', OTHER = '99999999-9999-4999-8999-999999999999';
  const route = (grant, { machine = F1M, rootAuthor, participant = PRE, stream = 'runtime-result' } = {}) => r.lending.gatewayRoute({ stream,
    caller: { friend: { machine, ...(rootAuthor ? { rootAuthor } : {}) } }, input: { target: targetId(MK, `${grant}\0${FORGED}`), participant, executionId: 'e1' } });
  const participantsFile = join(r.dir, 'rpc', 'agent-participants.json');
  const bindings = async () => Object.keys(JSON.parse(await readFile(participantsFile, 'utf8').catch(() => '{"entries":{}}')).entries);
  const exec = more => r.host.call({ kind: BRIDGE, id: r.bridge.id }, 'execution-grant', { target: FORGED, participant: PRE, authorizationId: null, ...more },
    { caller: { machine: TEST_OWNER, plugin: 'antigravity' } });

  assert.equal((await route(v3.id))?.runtime.id, FORGED, '无绑定的 runtime-result 回查通过');
  assert.deepEqual(await bindings(), [], '只读回查不写绑定');
  assert.equal((await exec({ authorizationId: v3.id }))?.id, v3.id, '带原授权号的执行授权放行');
  assert.equal(await exec({ authorizationId: null }), null, '新开轮（无授权号、无 legacyMachine）不放行');
  assert.equal(await exec({ authorizationId: v3Gone.id }), null, '已撤单机授权不放行');
  assert.equal(await route(v3.id, { machine: F2M }), null, '错机器');
  assert.equal(await route(v3.id, { stream: 'runtime-out' }) !== null, true, '开流照常绑定');
  assert.equal((await bindings()).length, 1);
  // 未绑定的根身份授权：既不过回查，也不过执行授权。
  const root = await r.self['agents.grant']({ subject: { kind: 'rootAuthor', key: F1 }, agent: AGY });
  assert.equal(await route(root.grant, { rootAuthor: F1, participant: OTHER }), null);
  assert.equal(await exec({ participant: OTHER, authorizationId: root.grant }), null);
  // 绑在另一份授权上的参与者，不能回查别的授权。
  const second = (await r.store.addAgentGrant({ ...mine, subject: { kind: 'machine', key: F1M }, label: '' })).entry;
  assert.notEqual(await route(second.id, { participant: OTHER, stream: 'runtime-out' }), null);
  assert.equal(await route(v3.id, { participant: OTHER }), null);
});

test('the v1 catalog of a pre-upgrade machine grant keeps the same isolated target before and after the upgrade, so a v1-only borrower resolves the same target and a v2+v1 borrower lists it once with shareQuota', async t => {
  const h = await lentQuota(t);
  const { entry: v3 } = await h.store.addAgentGrant({ holder: { machine: MK }, agent: AGY, createdAt: 0, grantee: F1M });
  h.tick();
  const v1Of = accord => accord.records.find(record => record.kind === KIND_AGENTS && record.audience[0] === F1M);
  await until(() => v1Of(h.accord)?.body.agents.some(one => one.grant === v3.id), '升级前的 v1 目录');
  assert.equal(v1Of(h.accord).body.agents[0].spec.isolatedRuntime.target, FORGED);
  const before = borrowerOf(t, h.accord.records, [KIND_AGENTS]);
  await before.start();
  const beforeIds = before.targets().map(one => one.targetId);
  assert.deepEqual(beforeIds, [targetId(MK, `${v3.id}\0${FORGED}`)]);
  h.lending.stop();

  const r = await lentQuota(t, { dir: h.dir });
  await until(() => targetsOf(r.accord, F1M).some(one => one.grant === v3.id) && v1Of(r.accord)?.body.agents.some(one => one.grant === v3.id), '升级后的 v1 与 v2 目录');
  assert.equal(v1Of(r.accord).body.agents.find(one => one.grant === v3.id).spec.isolatedRuntime.target, FORGED, '升级后 v1 仍带原隔离目标');
  const after = borrowerOf(t, r.accord.records, [KIND_AGENTS]);
  await after.start();
  assert.deepEqual(after.targets().map(one => one.targetId), beforeIds, '只读 v1 的旧端解析出同一目标');
  const both = borrowerOf(t, r.accord.records, [KIND_AGENT_TARGETS, KIND_AGENTS]);
  await both.start();
  assert.deepEqual(both.targets().map(one => [one.targetId, one.shareQuota]), [[beforeIds[0], true]], 'v2 优先、按目标去重');
});

test('a migrated v3 grant A and an explicit v4 machine grant B for the same machine and agent never cross: only A shows the isolated target in the v1 catalog, direct first turns bill A even when B is stored first, and the v2 gateway bills each its own', async t => {
  const h = await lentQuota(t);
  const mine = { holder: { machine: MK }, agent: AGY, createdAt: 0 };
  const B = (await h.store.addAgentGrant({ ...mine, subject: { kind: 'machine', key: F1M }, label: 'B' })).entry;
  const A = (await h.store.addAgentGrant({ ...mine, grantee: F1M })).entry;
  assert.deepEqual((await h.store.listAgentGrants()).map(one => one.id), [B.id, A.id], 'B 先于 A 落盘');
  h.lending.stop();
  const r = await lentQuota(t, { dir: h.dir });
  assert.deepEqual([(await r.store.getAgentGrant(A.id)).legacyDirect, (await r.store.getAgentGrant(B.id)).legacyDirect], [true, undefined]);
  const v1Of = accord => accord.records.find(record => record.kind === KIND_AGENTS && record.audience[0] === F1M);
  await until(() => v1Of(r.accord)?.body.agents.some(one => one.grant === A.id) && targetsOf(r.accord, F1M).length === 2, 'v1 与 v2 目录');
  const v1 = new Map(v1Of(r.accord).body.agents.map(one => [one.grant, one.spec]));
  assert.equal(v1.get(A.id).isolatedRuntime.target, FORGED);
  assert.equal(v1.get(B.id)?.isolatedRuntime, undefined, 'B 不在 v1 暴露直连隔离目标');
  // 旧借入端只读 v1：只解析到 A。
  const old = borrowerOf(t, r.accord.records, [KIND_AGENTS]);
  await old.start();
  assert.deepEqual(old.targets().map(one => one.targetId), [targetId(MK, `${A.id}\0${FORGED}`)]);
  // 新借入端：A 与 B 两个目标，都带 shareQuota。
  const fresh = borrowerOf(t, r.accord.records, [KIND_AGENT_TARGETS, KIND_AGENTS]);
  await fresh.start();
  assert.deepEqual(fresh.targets().map(one => [one.grant, one.shareQuota]).sort(), [[A.id, true], [B.id, true]].sort());
  // 直连首次开轮（无授权号）命中 A。
  const exec = more => r.host.call({ kind: BRIDGE, id: r.bridge.id }, 'execution-grant', { target: FORGED, participant: PARTICIPANT, authorizationId: null, ...more },
    { caller: { machine: TEST_OWNER, plugin: 'antigravity' } });
  assert.equal((await exec({ legacyMachine: F1M, participant: '55555555-5555-4555-8555-555555555555' }))?.id, A.id);
  // 经 v2 网关各自开流后，各自的执行授权不串账。
  const PB = '66666666-6666-4666-8666-666666666666', PA = '77777777-7777-4777-8777-777777777777';
  const open = (grant, participant) => r.lending.gatewayRoute({ stream: 'runtime-out', caller: { friend: { machine: F1M } },
    input: { target: targetId(MK, `${grant}\0${FORGED}`), participant, connection: CONNECTION } });
  assert.notEqual(await open(B.id, PB), null);
  assert.notEqual(await open(A.id, PA), null);
  assert.equal((await exec({ participant: PB }))?.id, B.id);
  assert.equal((await exec({ participant: PA }))?.id, A.id);
});

test('signed v2 metadata stays outside the legacy offer and each field is independently optional', async t => {
  const capabilities = { isolation: 'app-sealed', mcpReload: 'cold-reload', systemPrompt: true,
    modalities: { imageInput: true, imageToolResult: true }, residualMetaTools: ['list_resources'] };
  const readiness = { installed: true, published: true, credentials: { state: 'missing' }, catalog: { state: 'empty' } };
  const h = await lentQuota(t, { isolated: { ...agyIsolated, spec: { ...agyIsolated.spec, capabilities, readiness } } });
  await legacyGrant(h, F1M, AGY, { label: '借用' });
  const records = structuredClone(h.accord.records);
  const [{ spec }] = targetsOf({ records }, F1M);
  assert.deepEqual(spec.capabilities, capabilities);
  assert.deepEqual(spec.readiness, readiness);
  assert.equal('capabilities' in spec.isolatedRuntime || 'readiness' in spec.isolatedRuntime, false);
  const gateway = borrowerOf(t, records, [KIND_AGENT_TARGETS]);
  await gateway.start();
  const catalog = () => gateway.targets()[0].catalog;
  assert.deepEqual(catalog().readiness, readiness);
  spec.readiness.credentials.reason = 'x'.repeat(201);
  await gateway.refresh();
  assert.deepEqual(catalog().capabilities, capabilities);
  assert.equal(catalog().readiness, undefined);
  spec.readiness = readiness;
  spec.capabilities = { systemPrompt: true };
  await gateway.refresh();
  assert.deepEqual(catalog().readiness, readiness);
  assert.equal(catalog().capabilities, undefined);
});

test('the gateway accepts 32 residual meta tools and drops only capabilities at 33', async t => {
  const capabilities = { isolation: 'app-sealed', mcpReload: 'cold-reload', systemPrompt: true,
    modalities: { imageInput: true, imageToolResult: true }, residualMetaTools: Array.from({ length: 32 }, (_, i) => `tool_${i}`) };
  const readiness = { installed: true, published: true, credentials: { state: 'ready' }, catalog: { state: 'ready' } };
  const h = await lentQuota(t, { isolated: { ...agyIsolated, spec: { ...agyIsolated.spec, capabilities, readiness } } });
  await legacyGrant(h, F1M, AGY, { label: '借用' });
  const records = structuredClone(h.accord.records);
  const [{ spec }] = targetsOf({ records }, F1M);
  const gateway = borrowerOf(t, records, [KIND_AGENT_TARGETS]);
  await gateway.start();
  assert.deepEqual(gateway.targets()[0].catalog.capabilities, capabilities);
  spec.capabilities.residualMetaTools.push('tool_32');
  await gateway.refresh();
  assert.equal(gateway.targets()[0].catalog.capabilities, undefined);
  assert.deepEqual(gateway.targets()[0].catalog.readiness, readiness);
});

test('directed v2 catalog accepts 64 KiB and reports too_large one byte over without replacing the signed record', async t => {
  const h = await lentQuota(t);
  await legacyGrant(h, F1M, AGY, { label: '借用' });
  const catalog = () => h.accord.records.find(record => record.kind === KIND_AGENT_TARGETS);
  const size = () => Buffer.byteLength(JSON.stringify(catalog().body));
  const remaining = 65536 - size();
  const title = antigravitySpec().title + '界'.repeat(Math.floor(remaining / 3)) + 'x'.repeat(remaining % 3);
  h.changeAgent(AGY, antigravitySpec({ title }));
  await until(() => size() === 65536, '目录恰好达到 64 KiB');
  const last = structuredClone(catalog());
  h.changeAgent(AGY, antigravitySpec({ title: title + 'x' }));
  await until(() => h.errors.some(error => error.code === 'too_large'), '目录超限');
  assert.match(h.errors.find(error => error.code === 'too_large').message, /65537 字节/);
  assert.deepEqual(catalog(), last);
});

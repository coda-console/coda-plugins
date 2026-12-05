// 借给好友的 Agent 的出借端（lib/agent-lending.mjs）：授权、定向目录、好友桥、撤权。在测试宿主里整段跑：签名与撤回经真实的网关内部入口；
// 本机 Accord 是替身（好友表里两台已互认的好友机器 F1M、F2M，一台没互认的 F3M）；本机 coda/agent@1 记录与它们的变化由测试摆放；
// Coda 出借端那一半（lend 权限组下 coda.openStream 开的六条流与 forget）也是替身：记下收到的参数与请求体，响应体由测试推送。
// 后端怎么按 `lend` 判插件、全机唯一好友名额、forget 怎么清目录，只能在 Coda 主仓测（backend/test/agent-lending-grant.test.mjs）。
import { TEST_OWNER, createMockCoda } from '../../helpers/mock-coda.mjs';
import assert from 'node:assert/strict';
import { AGENT_PROTOCOL, definitionProblem } from '@coda-console/protocol/protocol';
import { pointProblem } from '@coda-console/protocol/validate';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { readFrames } from '@coda-console/protocol/frames';
import { AGENT, BRIDGE, RUNTIME, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
import { ADDRESS, createAgentProxy } from '../../../plugins/friends/lib/claude-proxy.mjs';
import { createGateway } from '../../../plugins/friends/lib/gateway.mjs';
import { KIND_AGENTS, KIND_AGENT_TARGETS, agentsId, targetId } from '../../../plugins/friends/lib/rpc-format.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';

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
  const fake = { records: [], calls: [], listeners: new Set(), friends: structuredClone(FRIENDS) };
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
  fake.open = async (ref, name, { search, body, headers, signal } = {}) => {
    const call = { ref: structuredClone(ref), name, params: Object.fromEntries(new URLSearchParams(search)), method: body === undefined ? 'GET' : 'POST', contentType: headers?.['content-type'],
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
async function setup(t, { dir, streamError, watchErrors = [], platform = 'darwin', runtime = null, isolated, clock } = {}) {
  if (!dir) {
    dir = await mkdtemp(join(tmpdir(), 'friends-lending-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
  }
  const accord = accordFake(), agents = new Map([[CLAUDE, agentRecord(CLAUDE, claudeSpec())], [PRIMARY, agentRecord(PRIMARY, primarySpec())], [AGY, agentRecord(AGY, antigravitySpec())], [CODEX,agentRecord(CODEX, { ...primarySpec(), agent: 'codex', title: 'Codex', plugin: 'codex' })]]);
  const store = createRpcStore(dir), lend = lendingFake(store), host = createMockCoda({
    plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols }, records: isolated ? [isolated] : [],
  });
  const watchers = new Set(), ticks = [];
  const coda = { ...host.coda,
    list: async (kind, options) => kind === AGENT ? structuredClone([...agents.values()]) : kind === 'claude/friend-runtime@1' && runtime ? [runtime]
        : kind === AGY_RUNTIME ? [{ kind, id: 'agy-native', local: true, plugin: 'antigravity' }] : host.coda.list(kind, options),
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
  return { dir, accord, store, lend, host, lending, bridge, open, errors, changeAgent, startError, tick: () => ticks.at(-1)(), self: lending.self };
}
const catalogs = accord => accord.records.filter(r => r.kind === KIND_AGENTS);
const read = async reader => new TextDecoder().decode((await reader.read()).value);

test('the bridge protocol is valid, exposes its ACP streams to friends, and uses lend on coda/agent@1', () => {
  const definition = manifest.contributes.protocols.find(one => one.name === BRIDGE);
  assert.equal(definitionProblem(definition, { namespace: 'friends', where: BRIDGE }), null);
  const streams = ['acp-out', 'acp-in', 'project-in', 'project-out', 'attachment-in', 'file-out'];
  assert.deepEqual(Object.keys(definition.streams).sort(), [...streams, 'mcp', 'mcp-local', 'runtime-in', 'runtime-out', 'session-v2'].sort());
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
    { kind: BRIDGE, streams: [...streams, 'mcp', 'runtime-out', 'runtime-in', 'session-v2'] }]);
  assert.ok(manifest.contributes.protocolImplementations.includes(BRIDGE));
  assert.ok(manifest.contributes.reservedAccordKinds.includes(KIND_AGENTS));
  assert.deepEqual(manifest.uses[AGENT], ['read', 'lend']);
  assert.equal(manifest.contributes.agentWorkspaceDriver, undefined);
  assert.equal(manifest.engines.coda, 57);
});

test('only Antigravity on this machine are granted (Codex is not), only to a machine of a friend bound now; nothing is written for a refusal, and the same grant again is the same row', async t => {
  const h = await setup(t);
  const refused = async (input, code) => assert.rejects(h.self['agents.grant'](input), error => error.code === code && error.effects === 'none', JSON.stringify(input));
  await refused({ machine: F1M, agent: CODEX }, 'invalid_input');
  await refused({ machine: F1M, agent: '00000000-0000-4000-8000-010000000005' }, 'not_found');
  await refused({ machine: F3M, agent: PRIMARY }, 'invalid_input');
  await refused({ machine: STRANGER, agent: PRIMARY }, 'invalid_input');
  // 好友的作者不是机器：受授的是那台的机器钥匙。
  await refused({ machine: F1, agent: PRIMARY }, 'invalid_input');
  await refused({ machine: 'nope', agent: PRIMARY }, 'invalid_input');
  assert.deepEqual(await h.store.listAgentGrants(), []);
  assert.deepEqual(h.accord.calls, []);
  const granted = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  assert.deepEqual({ ...granted, grant: 'G', createdAt: 0 }, { grant: 'G', machine: F1M, subject: { kind: 'machine', key: F1M }, label: '', target: targetId(MK, granted.grant), agent: PRIMARY, createdAt: 0, holder: TEST_OWNER, status: 'available' });
  assert.deepEqual(await h.self['agents.grant']({ machine: F1M, agent: PRIMARY }), granted);
  assert.equal((await h.store.listAgentGrants()).length, 1);
  assert.deepEqual(await h.self['agents.list'](), { grants: [granted] });
  // exec 的授权列表看不见它。
  assert.deepEqual(await h.store.listGrants(), []);
});

test('the directed catalog: one record per granted machine, signed by the machine key with that machine alone as audience, listing its grants with the agent spec and the bridge; republished as the agent changes, withdrawn as the last grant goes', async t => {
  const h = await setup(t);
  const first = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  assert.deepEqual(catalogs(h.accord), [{ author: MK, kind: KIND_AGENTS, id: agentsId(F1M), version: 1, local: true, audience: [F1M],
    body: { v: 1, holder: MK, grantee: F1M, bridge: h.bridge.id, agents: [{ grant: first.grant, spec: primarySpec({ friendMcp: true }) }] } }]);
  // 同一份再授不重发。
  await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  assert.equal(h.accord.calls.length, 1);
  const second = await h.self['agents.grant']({ machine: F2M, agent: PRIMARY });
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
  const pending = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  assert.equal(pending.status, 'catalog_pending');
  assert.match(pending.catalogError, /Accord 暂时不可用/);
  assert.deepEqual((await h.store.listAgentGrants()).map(row => row.id), [pending.grant], 'the grant is on disk');
  assert.deepEqual(catalogs(h.accord), []);
  h.accord.publishError = null;
  const again = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  assert.deepEqual([again.grant, again.status, again.catalogError], [pending.grant, 'available', undefined]);
  assert.equal(catalogs(h.accord).length, 1);
  // 正文超过上限：同样落盘、待同步，原因写明重试也发不出去。
  h.changeAgent(PRIMARY, primarySpec({ title: 'x'.repeat(70_000) }));
  const huge = await h.self['agents.grant']({ machine: F2M, agent: PRIMARY });
  assert.equal(huge.status, 'catalog_pending');
  assert.match(huge.catalogError, /超过上限.*重试也发不出去/);
});

test('the bridge refuses, before opening anything, a machine the grant is not for, a forged grant, another machine\'s grant, a stranger and a caller that is no friend', async t => {
  const h = await setup(t);
  const { grant: mine } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  const { grant: theirs } = await h.self['agents.grant']({ machine: F2M, agent: PRIMARY });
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
  const { grant } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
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
  const { grant } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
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
  const { grant: gone } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  const { grant: failing } = await h.self['agents.grant']({ machine: F2M, agent: PRIMARY });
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
  const { grant } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  const { grant: other } = await h.self['agents.grant']({ machine: F2M, agent: PRIMARY });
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
  const { grant } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  const { grant: other } = await h.self['agents.grant']({ machine: F2M, agent: PRIMARY });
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
  await assert.rejects(h.self['agents.grant']({ machine: F1M, agent: PRIMARY }),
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
  await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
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
  const { grant } = await h.self['agents.grant']({ machine: F1M, agent: AGY });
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
    await assert.rejects(h.self['agents.grant']({ machine: F1M, agent: id }), error => error.code === code && error.effects === 'none', id);
    // 表里已有一份指向它的授权（如它之前是 Coda 的）：直接写进表，不经 grant，所以此刻不触发目录同步。
    forged.push((await h.store.addAgentGrant({ holder: { machine: MK }, grantee: F1M, agent: id, createdAt: 1 })).entry.id);
  }
  // 再正常授出一条合法的 Antigravity 给同一台：这次目录真的重算，签出的目录只能有这一条，无效的几份都被滤掉。
  const { grant: legal } = await h.self['agents.grant']({ machine: F1M, agent: AGY });
  assert.deepEqual(catalogs(h.accord).map(r => [r.audience, r.body.agents]), [[[F1M], [{ grant: legal, spec: antigravitySpec({ friendMcp: true }) }]]]);
  for (const grant of forged) await assert.rejects(h.open('acp-out', { grant, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M }), { code: 'forbidden' }, grant);
  assert.deepEqual(h.lend.opened, []);
});

test('revoking one of a friend machine\'s lent agents: its streams are aborted and forget goes to that agent record with that grant only; the other agent\'s grant and catalog row stay', async t => {
  const h = await setup(t);
  const { grant: first } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  const { grant: agy } = await h.self['agents.grant']({ machine: F1M, agent: AGY });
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

test('on a lending end that is not macOS, Antigravity is not lendable: not listed, not granted, not in the catalog, and the bridge refuses a grant made on a Mac before; Claude is handled by Magpie', async t => {
  const h = await setup(t, { platform: 'linux' });
  // 只剩 Antigravity 的记录：Linux 上一条也列不出来。
  h.changeAgent(PRIMARY, null);
  assert.deepEqual(await h.self['agents.targets'](), []);
  await assert.rejects(h.self['agents.grant']({ machine: F1M, agent: AGY }),
    error => error.code === 'invalid_input' && error.effects === 'none' && /只能在 macOS 的出借端借出，本机是 linux/.test(error.message));
  assert.deepEqual(await h.store.listAgentGrants(), []);
  assert.deepEqual(h.accord.calls, []);
  // 别处（macOS 上）授出过的一份：表里有，目录不包含它，桥拒绝它。
  const { entry: older } = await h.store.addAgentGrant({ holder: { machine: MK }, grantee: F1M, agent: AGY, createdAt: 1 });
  await assert.rejects(h.open('acp-out', { grant: older.id, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M }), { code: 'forbidden' });
  assert.deepEqual(h.errors, []);
});

test('Claude needs the updated plugin and its old Agent grant stays revoked', async t => {
  const h = await setup(t);
  assert.ok(!(await h.self['agents.targets']()).some(target => target.id === CLAUDE));
  await assert.rejects(h.self['agents.grant']({ machine: F1M, agent: CLAUDE }), { code: 'service_unavailable', message: /更新 Claude/ });
  const { entry } = await h.store.addAgentGrant({ holder: { machine: MK }, grantee: F1M, agent: CLAUDE, createdAt: 1 });
  await assert.rejects(h.open('acp-out', { grant: entry.id, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M }), { code: 'forbidden' });
  assert.deepEqual(h.lend.opened, []);

  h.lending.stop();
  const next = await setup(t, { dir: h.dir });
  assert.ok((await next.store.getAgentGrant(entry.id)).revokedAt !== undefined);
  assert.deepEqual(next.lend.forgets.map(call => call.input), [{ grant: entry.id }]);
  assert.deepEqual(catalogs(next.accord), []);
});

for (const [plugin, agent, platform] of [['claude', CLAUDE, 'linux'], ['antigravity', AGY, 'darwin']]) {
  test(`${plugin} grants open only their runtime and cancel MCP on revoke`, async t => {
    const runtime = { kind: `${plugin}/friend-runtime@1`, id: plugin === 'claude' ? 'native' : 'agy-native', local: true, plugin };
    const h = await setup(t, { platform, runtime });
    const loan = await h.self['agents.grant']({ machine: F1M, agent });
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
  const legacy = await create({ machine: F1M });
  const root = { kind: 'rootAuthor', key: F1 }, machine = { kind: 'machine', key: F1M };
  const first = await create({ subject: root, label: '  写文档  ' });
  const second = await create({ subject: root });
  const third = await create({ subject: machine, label: '写文档' });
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
  const old = await create({ machine: F1M });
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
  assert.equal((await restarted.store.getAgentGrant(old.grant)).grantee, F1M);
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

async function sessionV2(t, { isolated, recipient = { machine: F1M } } = {}) {
  const clock = sessionClock(), h = await setup(t, { clock, isolated });
  const { grant } = await h.self['agents.grant']({ ...recipient, agent: AGY });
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

test('adding a quota closes a live v2 machine session and requires the isolated runtime', async t => {
  const isolated = { kind: RUNTIME, id: FORGED, owner: TEST_OWNER, local: true, plugin: 'antigravity',
    spec: { nativeAgent: AGY, agent: 'antigravity', title: 'Isolated', models: [], defaultModel: '', efforts: [], isolated: true } };
  const h = await sessionV2(t, { isolated, recipient: { subject: { kind: 'machine', key: F1M } } });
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
async function borrowerV2(t, wrap = (request, forward) => forward()) {
  const clock = sessionClock(), h = await setup(t, { clock });
  const { grant } = await h.self['agents.grant']({ machine: F1M, agent: AGY });
  const requests = [], attached = Promise.withResolvers();
  const route = { id: 'target', channel: 'node:n1', scope: 'coda-tailnet/x', bridge: h.bridge.id, grant, agent: 'antigravity' };
  const proxy = createAgentProxy({
    plugin: { state: h.dir }, error: fail,
    openStream(ref, name, { suffix, search, signal, body, method }) {
      assert.deepEqual([ref, name], [{ kind: ACCORD, id: 'local' }, 'friend']);
      const [channel, scope, kind, id, streams, stream, ...tail] = suffix.slice(1).split('/').map(decodeURIComponent);
      assert.deepEqual([channel, scope, kind, id, streams], [route.channel, route.scope, BRIDGE, route.bridge, 'streams']);
      const path = tail.length ? '/' + tail.join('/') : '';
      const params = Object.fromEntries(new URLSearchParams(search));
      assert.equal(params.grant, grant);
      assert.equal(method, body === undefined ? undefined : 'POST');
      const request = { stream, path, params, body, signal };
      requests.push(request);
      return wrap(request, async more => {
        const response = await h.open(stream, params, { machine: F1M, suffix: path, signal, body, ...more });
        if (path === '/events' && response.ok) attached.resolve();
        return response;
      });
    },
  }, { targets: () => new Map([[route.id, route]]), bridge: () => h.bridge.id,
    refresh: async () => {}, now: clock.now, timers: clock.timers });
  await proxy.start();
  const socket = createConnection(await readFile(join(h.dir, ADDRESS), 'utf8'));
  t.after(async () => { socket.destroy(); await proxy.stop(); });
  const incoming = readFrames(Readable.toWeb(socket), { maxBytes: 2 * 1024 * 1024 + 512 });
  const send = value => new Promise((resolve, reject) => socket.write(JSON.stringify(value) + '\n', error => error ? reject(error) : resolve()));
  assert.equal((await incoming.next()).value.targets[0].id, route.id);
  await send({ target: route.id, participant: PARTICIPANT });
  const mcp = (connection, body, options) => h.open('mcp-local', { connection }, {
    caller: { plugin: 'antigravity' }, body: JSON.stringify({ method: 'POST', headers: {}, body }), ...options,
  });
  return { ...h, clock, requests, proxy, socket, incoming, send, mcp, attached: attached.promise };
}

test('borrower v2 resumes the Unix socket after a lost open and confirmed prompt receipt and split event', { timeout: 10000 }, async t => {
  const firstOpenLost = Promise.withResolvers(), promptPosted = Promise.withResolvers();
  const cut = Promise.withResolvers(), carrierCut = Promise.withResolvers(), reattached = Promise.withResolvers();
  let firstOpen = true, carrierReader, ackAtResume, promptReceipts = 0, closes = 0;
  const posts = [];
  const h = await borrowerV2(t, async (request, forward) => {
    const { path, params } = request;
    if (path === '/send' && params.lane === 'control' && JSON.parse(request.body).close && ++closes === 1)
      throw fail('stale_generation', 'close needs a replacement carrier');
    const response = await forward();
    if (path === '/open' && firstOpen) {
      firstOpen = false;
      await response.body.cancel();
      firstOpenLost.resolve();
      throw new Error('open receipt lost');
    }
    if (path === '/send' && params.lane === 'acp') {
      promptReceipts++;
      if (promptReceipts === 1) {
        await response.body.cancel();
        await promptPosted.promise;
        // Read the lender snapshot through the same protocol boundary after the runtime returned 204.
        const verified = await h.open('session-v2', { ...params, lane: 'control' },
          { machine: F1M, suffix: '/send', body: '{}' });
        assert.equal((await verified.json()).inSeq, 1);
        cut.resolve();
        throw new Error('prompt receipt lost');
      }
    }
    if (path !== '/events') return response;
    if (params.generation !== '1') {
      ackAtResume = params.ackOutSeq;
      reattached.resolve();
      return response;
    }
    carrierReader = response.body.getReader();
    let frames = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        const { done, value } = await carrierReader.read();
        if (done) return controller.close();
        if (++frames === 4) {
          // hello, ready, a complete outer frame with an incomplete inner record,
          // then only a prefix of the outer frame that would complete that record.
          await cut.promise;
          controller.enqueue(value.subarray(0, value.length - 1));
          controller.close();
          await carrierReader.cancel();
          carrierCut.resolve();
        } else controller.enqueue(value);
      },
      cancel: () => carrierReader.cancel(),
    }, { highWaterMark: 0 }), response);
  });
  await firstOpenLost.promise;
  await nextTurn();
  h.clock.advance(50);
  await h.attached;
  const runtime = h.lend.opened[0];
  const connection = runtime.params.connection;
  assert.match(connection, /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(parseInt(connection.replaceAll('-', '').slice(0, 12), 16), h.clock.now() - 50);
  runtime.push('{"ready":true}\n');
  assert.deepEqual((await h.incoming.next()).value, { ready: true });
  h.lend.respond = async (_call, { body }) => {
    posts.push(JSON.parse(await new Response(body).text()));
    promptPosted.resolve();
    return new Response(null, { status: 204 });
  };
  const prompt = acp(1, 'session/prompt').acp;
  await h.send({ acp: prompt });
  const update = { jsonrpc: '2.0', method: 'session/update', params: { text: '续接' } };
  const result = { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } };
  const wire = Buffer.from(JSON.stringify(update) + '\n' + JSON.stringify(result) + '\n');
  const split = wire.indexOf(Buffer.from('续')) + 1;
  // Inject bytes directly so the multibyte UTF-8 character is actually split.
  runtime.push(wire.subarray(0, split));
  runtime.push(wire.subarray(split));
  await carrierCut.promise;
  await nextTurn();
  h.clock.advance(50);
  await reattached.promise;
  assert.equal(ackAtResume, '1');
  assert.deepEqual((await h.incoming.next()).value, { acp: update });
  assert.deepEqual((await h.incoming.next()).value, { acp: result });
  assert.deepEqual(posts, [prompt]);
  assert.equal(h.lend.opened.length, 2);
  assert.ok(h.requests.filter(r => r.params.streamId).every(r => r.params.streamId === connection));
  await h.proxy.stop();
  assert.deepEqual(h.requests.filter(r => r.path === '/events').map(r => r.params.generation), ['1', '2', '3']);
  assert.equal(closes, 2);
  assert.equal(h.lending.streams(), 0);
  h.lending.stop();
  assert.equal(h.clock.size(), 0);
});

test('borrower v2 sends two MCP results independently of initialize ACK, then handles cancellation and terminal', { timeout: 10000 }, async t => {
  const uploaded = [], committed = Promise.withResolvers(), resultLost = Promise.withResolvers(), results = [];
  const h = await borrowerV2(t, async (request, forward) => {
    const response = await forward();
    if (request.path !== '/send') return response;
    const frame = await response.clone().json();
    if (frame.inSeq === 1) committed.resolve();
    if (request.params.lane === 'control' && JSON.parse(request.body).mcpResult) {
      uploaded.push([JSON.parse(request.body).mcpResult.callId, frame.inSeq]);
      if (uploaded.length === 1) {
        await response.body.cancel();
        resultLost.resolve();
        throw new Error('MCP receipt lost');
      }
    }
    return response;
  });
  await h.attached;
  const runtime = h.lend.opened[0], connection = runtime.params.connection;
  runtime.push('{"ready":true}\n');
  assert.deepEqual((await h.incoming.next()).value, { ready: true });
  const finished = Promise.withResolvers();
  h.lend.respond = async (_call, { body }) => {
    try {
      assert.deepEqual(JSON.parse(await new Response(body).text()), acp(1).acp);
      const largeBody = 'a'.repeat(1024 * 1024);
      const tools = [
        { method: 'POST', headers: { large: 'b'.repeat(1024 * 1024 - 60) }, body: largeBody },
        { method: 'POST', headers: {}, body: 'tools/list' },
      ];
      for (const request of tools) {
        const reply = await h.mcp(connection, request.body, { body: JSON.stringify(request) });
        results.push([reply.status, await reply.json()]);
      }
      finished.resolve();
      return new Response(null, { status: 204 });
    } catch (error) { finished.reject(error); throw error; }
  };
  await h.send({ acp: acp(1).acp });
  const MiB = 1024 * 1024;
  const replies = [
    { status: 403, headers: { 'content-type': 'text/plain' }, body: 'a'.repeat(1.5 * MiB) },
    { status: 200, headers: { 'content-type': 'text/plain' }, body: '"'.repeat(MiB / 2) },
  ];
  const callIds = [];
  for (const [i, result] of replies.entries()) {
    const { value } = await h.incoming.next();
    assert.equal(value.request?.method ?? JSON.stringify(value), 'POST');
    assert.equal(value.request.body, i === 0 ? 'a'.repeat(MiB) : 'tools/list');
    callIds.push(value.mcp);
    const answer = { mcpResult: value.mcp, result };
    if (i === 1) {
      result.body += 'x'.repeat(2 * MiB - 1 - Buffer.byteLength(JSON.stringify(answer)));
      assert.equal(Buffer.byteLength(JSON.stringify(answer)), 2 * MiB - 1);
      await resultLost.promise;
      await nextTurn();
      h.clock.advance(50);
    }
    await h.send(answer);
  }
  await finished.promise;
  assert.deepEqual(results, replies.map(result => [200, result]));
  await nextTurn();
  h.clock.advance(1_000);
  await committed.promise;
  assert.deepEqual(uploaded, [[callIds[0], 0], [callIds[0], 0], [callIds[1], 0]]);
  const cancelPosted = Promise.withResolvers();
  const acpReply = { jsonrpc: '2.0', id: 2, result: {} };
  const prompt = { jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'original', prompt: [] } };
  h.lend.respond = async (_call, { body }) => {
    const message = JSON.parse(await new Response(body).text());
    if (message.method === 'session/cancel') cancelPosted.resolve(message);
    else {
      assert.deepEqual(message, prompt);
      runtime.push(JSON.stringify(acpReply) + '\n');
    }
    return new Response(null, { status: 204 });
  };
  await h.send({ acp: prompt });
  assert.deepEqual((await h.incoming.next()).value, { acp: acpReply });
  const cancelAcp = { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'original' } };
  await h.send({ acp: cancelAcp });
  await nextTurn();
  h.clock.advance(1_000);
  assert.deepEqual(await cancelPosted.promise, cancelAcp);
  assert.equal(h.lending.streams(), 1);
  const cancel = new AbortController();
  const canceled = assert.rejects(h.mcp(connection, 'to cancel', { signal: cancel.signal }));
  const { value: { mcp: callId } } = await h.incoming.next();
  cancel.abort();
  await canceled;
  assert.deepEqual((await h.incoming.next()).value, { mcpCancel: callId });
  await h.send({ mcpResult: callId, result: replies[0] });
  const active = assert.rejects(h.mcp(connection, 'until revoke'));
  const { value: { mcp: activeId } } = await h.incoming.next();
  assert.ok(activeId);
  await h.self['agents.revoke']({ grant: h.requests[0].params.grant });
  await active;
  assert.deepEqual((await h.incoming.next()).value, { mcpCancel: activeId });
  assert.match((await h.incoming.next()).value.error, /revoked/);
  assert.equal(uploaded.length, 3);
  await h.proxy.stop();
  assert.equal(h.lending.streams(), 0);
  h.lending.stop();
  assert.equal(h.clock.size(), 0);
});

test('borrower v2 falls back only on a capability not_found', { timeout: 10000 }, async t => {
  for (const [name, path, answer, message] of [
    ['structured HTTP 404', '/capabilities', () => Response.json({ error: { code: 'not_found' } }, { status: 404 }), null],
    ['bare HTTP 404', '/capabilities', () => new Response(null, { status: 404 }), /HTTP 404/],
    ['host synthesized 404', '/capabilities', () => { throw fail('not_found', '好友的后端回答了 404'); }, /后端回答了 404/],
    ['unbound', '/capabilities', () => { throw fail('not_found', '没有此刻绑定着的这位好友'); }, /没有此刻绑定/],
    ['denial', '/capabilities', () => { throw fail('forbidden', 'permission denied'); }, /permission denied/],
    ['offline', '/capabilities', () => { throw fail('peer_offline', 'offline'); }, /offline/],
    ['timeout', '/capabilities', () => { throw fail('timeout', 'timed out'); }, /timed out/],
    ['unknown', '/capabilities', () => { throw new Error('unknown'); }, /unknown/],
    ['open HTTP 404', '/open', () => Response.json({ error: { code: 'not_found' } }, { status: 404 }), /HTTP 404/],
  ]) {
    await t.test(name, async sub => {
      const h = await borrowerV2(sub, (request, forward) => request.path === path ? answer() :
        request.stream === 'acp-out' ? new Response('{"ready":true}\n') : forward());
      const { value } = await h.incoming.next();
      if (message) {
        assert.match(value.error, message);
        assert.ok(h.requests.every(r => r.stream === 'session-v2'));
      } else {
        assert.deepEqual(value, { ready: true });
        assert.deepEqual(h.requests.map(r => r.stream), ['session-v2', 'acp-out']);
      }
    });
  }
});

test('borrower v2 retires old ACKs, replaces an idle carrier, and fails on a replay gap', { timeout: 10000 }, async t => {
  const firstAttach = Promise.withResolvers(), secondAttach = Promise.withResolvers(), thirdAttach = Promise.withResolvers();
  const lateAck = Promise.withResolvers(), oldRequest = Promise.withResolvers(), idleRead = Promise.withResolvers();
  const cut = Promise.withResolvers(), cutDone = Promise.withResolvers(), secondPost = Promise.withResolvers();
  const posted = [];
  const h = await borrowerV2(t, async ({ path, params }, forward) => {
    if (path === '/send' && params.lane === 'acp' && params.generation === '1') {
      const response = await forward();
      oldRequest.resolve();
      await lateAck.promise;
      return response;
    }
    const response = await forward();
    if (path !== '/events') return response;
    const reader = response.body.getReader();
    const generation = Number(params.generation);
    const attached = [firstAttach, secondAttach, thirdAttach][generation - 1];
    attached?.resolve(params);
    let read = 0;
    return new Response(new ReadableStream({
      async pull(controller) {
        read++;
        if (generation === 1 && read === 3) {
          await cut.promise;
          controller.close();
          await reader.cancel();
          cutDone.resolve();
          return;
        }
        if (generation === 2 && read === 3) {
          idleRead.resolve();
          return;
        }
        const { done, value } = await reader.read();
        if (done) return controller.close();
        if (generation === 3 && read === 2) {
          const event = JSON.parse(Buffer.from(value).toString());
          controller.enqueue(Buffer.from(JSON.stringify({ ...event, outSeq: event.outSeq + 1 }) + '\n'));
        } else controller.enqueue(value);
      },
      cancel: () => reader.cancel(),
    }, { highWaterMark: 0 }), response);
  });
  await firstAttach.promise;
  const runtime = h.lend.opened[0];
  runtime.push('{"ready":true}\n');
  assert.deepEqual((await h.incoming.next()).value, { ready: true });
  h.lend.respond = async (_call, { body }) => {
    const message = JSON.parse(await new Response(body).text());
    posted.push(message);
    if (message.id === 2) secondPost.resolve();
    return new Response(null, { status: 204 });
  };
  await h.send({ acp: acp(1, 'session/prompt').acp });
  await oldRequest.promise;
  cut.resolve();
  await cutDone.promise;
  await nextTurn();
  h.clock.advance(50);
  assert.equal((await secondAttach.promise).ackOutSeq, '1');
  await h.send({ acp: acp(2, 'session/prompt').acp });
  await secondPost.promise;
  lateAck.resolve();
  const output = { jsonrpc: '2.0', id: 2, result: {} };
  runtime.push(JSON.stringify(output) + '\n');
  assert.deepEqual((await h.incoming.next()).value, { acp: output });
  await idleRead.promise;
  await nextTurn();
  h.clock.advance(30_000);
  await nextTurn();
  h.clock.advance(50);
  assert.equal((await thirdAttach.promise).ackOutSeq, '2');
  runtime.push(JSON.stringify(output) + '\n');
  assert.match((await h.incoming.next()).value.error, /序号有缺口/);
  assert.deepEqual(posted, [acp(1, 'session/prompt').acp, acp(2, 'session/prompt').acp]);
  await h.proxy.stop();
  assert.equal(h.lending.streams(), 0);
});

test('borrower v2 reports an uncertain runtime write without reopening or resending it', { timeout: 10000 }, async t => {
  const h = await borrowerV2(t);
  await h.attached;
  h.lend.opened[0].push('{"ready":true}\n');
  assert.deepEqual((await h.incoming.next()).value, { ready: true });
  const prompt = acp(1, 'session/prompt').acp;
  const posted = [];
  h.lend.respond = async (_call, { body }) => {
    posted.push(JSON.parse(await new Response(body).text()));
    return new Response(null, { status: 500 });
  };
  await h.send({ acp: prompt });
  assert.match((await h.incoming.next()).value.error, /write_uncertain \/ runtime_non_204（ACP 已确认 0）/);
  assert.deepEqual(posted, [prompt]);
  assert.equal(h.requests.filter(r => r.path === '/open').length, 1);
  assert.equal(h.lending.streams(), 0);
});

const disconnectSeeds = [23, 52, 204, 411];
const disconnectReplay = seed => 'FRIENDS_V2_SEED=' + seed +
  " node --import ./test/coda-view-loader.mjs --test --test-name-pattern 'random disconnect' test/plugins/friends/agent-lending.test.mjs";

async function disconnectTrace(t, seed, ending) {
  let random = seed;
  const pick = count => {
    random ^= random << 13;
    random ^= random >>> 17;
    random ^= random << 5;
    return (random >>> 0) % count;
  };
  const trace = [], hit = new Set(), sent = [], posted = [], confirmed = [], received = [];
  const waiters = new Set(), exchanges = new Set();
  const snapshots = [], acknowledgments = [], offered = new Map(), carriers = new Map();
  const required = new Map(), partial = new Set();
  let phase, dropAck = false, dropReceipt, changeFrame, heartbeat, closed, socketFailure;
  let carrier, highest = 0, inSeq = 0, ackOutSeq = 0, runtime, connection;
  async function transport(request, forward) {
    const { path, params } = request, generation = Number(params.generation);
    const body = request.body && JSON.parse(request.body);
    if (path === '/events') acknowledgments.push(Number(params.ackOutSeq));
    if (path === '/send' && body.ackOutSeq !== undefined) {
      acknowledgments.push(body.ackOutSeq);
      if (dropAck && !body.mcpResult) {
        hit.add('ack lost before lender');
        throw new Error('ACK lost in transport');
      }
    }
    const response = await forward();
    if (path === '/send' && response.ok) {
      const snapshot = await response.clone().json();
      snapshots.push(snapshot);
      if (body.frames?.some(frame => frame.inSeq === dropReceipt?.id)) {
        const receipt = dropReceipt;
        await receipt.posted.promise;
        dropReceipt = undefined;
        const checked = await h.open('session-v2', { ...params, lane: 'control' },
          { machine: F1M, suffix: '/send', body: '{}' });
        assert.equal((await checked.json()).inSeq, receipt.id, 'lender counted 204 before transport loss');
        hit.add('204 before lost response');
        await response.body.cancel();
        throw new Error('friend response lost after 204');
      }
    }
    if (path !== '/events' || !response.ok || request.signal.aborted) return response;
    const reader = response.body.getReader();
    const current = { generation, pulls: 0, active: true, cut: () => reader.cancel() };
    carriers.set(generation, current);
    carrier = current;
    return new Response(new ReadableStream({
      async pull(controller) {
        current.pulls++;
        const { done, value } = await reader.read();
        if (done) {
          current.active = false;
          controller.close();
          return;
        }
        const event = JSON.parse(Buffer.from(value).toString());
        if (event.type === 'hello' || event.type === 'heartbeat') snapshots.push(event);
        if (event.type === 'heartbeat') heartbeat = { event, pull: current.pulls };
        if (event.outSeq) {
          const previous = offered.get(event.outSeq);
          if (previous) {
            assert.deepEqual(event, previous, 'replay changed the event');
            if (event.type === 'mcp') hit.add('MCP replay on replacement carrier');
          }
          if (!previous) assert.equal(event.outSeq, offered.size + 1, 'new output sequence gap');
          offered.set(event.outSeq, event);
          if (changeFrame) {
            const action = changeFrame;
            changeFrame = undefined;
            if (action === 'truncate') {
              hit.add('truncated outer frame');
              controller.enqueue(value.subarray(0, Math.floor(value.length / 2)));
              await reader.cancel();
              current.active = false;
              controller.close();
              return;
            }
            if (action === 'gap') {
              hit.add('out of order');
              controller.enqueue(Buffer.from(JSON.stringify({ ...event, outSeq: event.outSeq + 1 }) + '\n'));
              return;
            }
            hit.add('duplicate');
            controller.enqueue(value);
          }
        }
        controller.enqueue(value);
      },
      async cancel() {
        current.active = false;
        await reader.cancel();
      },
    }, { highWaterMark: 0 }), response);
  }
  const h = await borrowerV2(t, (request, forward) => {
    const exchange = transport(request, forward);
    exchanges.add(exchange);
    const remove = () => exchanges.delete(exchange);
    void exchange.then(remove, remove);
    return exchange;
  });
  const reading = (async () => {
    for await (const value of h.incoming) received.push(value);
    closed = true;
  })().catch(error => { socketFailure = error; });

  const runtimeReads = () => h.lend.opened.filter(call => call.method === 'GET');
  // The borrower caps retry backoff at 1 s. Request, heartbeat and grace
  // timers are driven separately by the fault being exercised.
  const retryDelay = () => h.clock.nextTimeout(1000);
  async function until(predicate, description, retryBudget = 0) {
    // Socket delivery and authorization use real I/O. A write callback or an
    // empty transport queue does not mean the peer has processed the input.
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
      await nextTurn();
      if (socketFailure) throw socketFailure;
      if (predicate()) return;
      // Only recovery waits drive registered backoff timers. Let a retry's
      // transport exchange complete before driving another timer.
      if (retryBudget && exchanges.size === 0) {
        const delay = retryDelay();
        if (delay <= retryBudget) {
          h.clock.advance(delay);
          retryBudget -= delay;
        }
      }
    }
    const lastRequest = h.requests.at(-1);
    assert.fail(`did not reach ${description} (time=${h.clock.now()}, sent=${sent.length}, runtime POSTs=${posted.length}, ` +
      `204s=${confirmed.length}, local ACP outputs=${received.filter(value => value.acp).length}, ` +
      `exchanges=${exchanges.size}, retry in=${retryDelay()}, carrier=${JSON.stringify(carrier)}, ` +
      `last request=${lastRequest?.path} ${lastRequest?.params.lane ?? ''}, last receipt=${JSON.stringify(snapshots.at(-1))})`);
  }
  const input = (method = 'session/prompt') => {
    const message = acp(sent.length + 1, method).acp;
    sent.push(message);
    return h.send({ acp: message });
  };
  const result = id => ({ jsonrpc: '2.0', id, result: { text: '续接' } });
  const hasResult = id => received.some(value => value.acp?.id === id);
  const sawMcp = body => received.find(value => value.request?.body === body);
  const canceled = id => received.some(value => value.mcpCancel === id);

  function push(bytes, delivered) {
    runtime.push(bytes);
    required.set(++highest, delivered);
  }

  function always() {
    assert.deepEqual(posted, sent.slice(0, posted.length), 'runtime got repeated or unordered ACP');
    assert.deepEqual(confirmed, posted.slice(0, confirmed.length), '204s are not a contiguous prefix');
    const ids = received.filter(value => value.mcp).map(value => value.mcp);
    assert.equal(new Set(ids).size, ids.length, 'MCP was dispatched again');
    const outputs = received.filter(value => value.acp).map(value => value.acp.id);
    assert.deepEqual(outputs, sent.slice(0, outputs.length).map(message => message.id), 'ACP output was delivered twice or out of order');
    assert.deepEqual(received.filter(value => value.acp).map(value => value.acp), outputs.map(result));
    assert.equal(runtimeReads().length, 1, 'reconnect started another runtime');
    assert.ok(h.requests.every(request => !request.params.streamId || request.params.streamId === connection));
    for (const value of snapshots.splice(0)) {
      assert.ok(value.inSeq >= inSeq && value.inSeq <= confirmed.length, 'invalid cumulative ACP ACK');
      assert.ok(value.ackOutSeq >= ackOutSeq, 'lender output ACK went backwards');
      inSeq = value.inSeq;
      ackOutSeq = value.ackOutSeq;
    }
    for (const ack of [...acknowledgments.splice(0), ackOutSeq]) {
      assert.ok(ack <= highest && !partial.has(ack), 'ACK crossed an incomplete frame');
      for (const [seq, delivered] of required) {
        if (seq <= ack) assert.ok(delivered(), 'ACK before local delivery at ' + seq);
      }
    }
  }

  function localMcp(body, options) {
    const pending = h.mcp(connection, body, options);
    waiters.add(pending);
    const remove = () => waiters.delete(pending);
    void pending.then(remove, remove);
    return pending;
  }

  async function detached(old) {
    const request = h.requests.find(request => request.path === '/events' &&
      Number(request.params.generation) === old.generation);
    await until(() => !old.active && request.signal.aborted, 'carrier detach');
    // Abort occurs in the reader's finally. Let that continuation register
    // the retry timer before moving the clock.
    await nextTurn();
  }

  async function cut() {
    const old = carrier;
    await old.cut();
    await detached(old);
    hit.add('carrier detached');
    return old.generation;
  }

  async function resume(generation) {
    await until(() => carrier.generation > generation && carrier.pulls >= 2, 'new carrier', 1000);
  }

  async function settle(id = sent.length) {
    await until(() => (id === 0 || hasResult(id)) &&
      snapshots.some(value => value.inSeq === id && value.ackOutSeq === highest), 'cold period convergence', 2000);
    always();
    assert.equal(inSeq, id);
    assert.equal(ackOutSeq, highest);
    assert.equal(confirmed.length, id);
    hit.add('cold period converged');
  }

  try {
    phase = 'ready';
    trace.push(phase);
    await until(() => carrier?.pulls >= 2, 'first carrier');
    [runtime] = runtimeReads();
    connection = runtime.params.connection;
    let holdWrite, partialOutputId;
    h.lend.respond = async (_call, { body }) => {
      const message = JSON.parse(await new Response(body).text()), id = message.id;
      posted.push(message);
      if (holdWrite) await holdWrite.promise;
      confirmed.push(message);
      if (dropReceipt?.id === id) dropReceipt.posted.resolve();
      if (id !== partialOutputId) push(JSON.stringify(result(id)) + '\n', () => hasResult(id));
      return new Response(null, { status: 204 });
    };
    push('{"ready":true}\n', () => received.some(value => value.ready));
    await settle(0);

    const actions = ['lost receipt', 'lost ACK', 'MCP interleave'];
    while (actions.length) {
      phase = actions.splice(pick(actions.length), 1)[0];
      const id = sent.length + 1;
      trace.push(phase + ' ACP ' + id);
      if (phase === 'lost receipt') {
        partialOutputId = id;
        dropReceipt = { id, posted: Promise.withResolvers() };
        await input();
        await until(() => hit.has('204 before lost response'), 'lost confirmed response', 1000);
        const wire = Buffer.from(JSON.stringify(result(id)) + '\n');
        const split = 1 + pick(wire.length - 2);
        const old = carrier;
        const pulls = old.pulls;
        push(wire.subarray(0, split), () => hasResult(id));
        partial.add(highest);
        await until(() => old.pulls > pulls, 'partial ACP consumed');
        assert.equal(hasResult(id), false);
        always();
        hit.add('incomplete ACP withheld');
        changeFrame = 'truncate';
        push(wire.subarray(split), () => hasResult(id));
        await detached(old);
        assert.equal(hasResult(id), false);
        await resume(old.generation);
        hit.add('same stream after 204 and truncation');
      } else if (phase === 'lost ACK') {
        dropAck = true;
        changeFrame = 'duplicate';
        await input();
        await until(() => hasResult(id) && hit.has('ack lost before lender'), 'unacknowledged output', 1000);
        h.clock.advance(15_000);
        await until(() => heartbeat?.event.inSeq === id, 'heartbeat with missing ACK');
        assert.equal(heartbeat.event.ackOutSeq, highest - 1);
        await until(() => carrier.pulls > heartbeat.pull || received.some(value => value.error), 'heartbeat processed');
        assert.deepEqual(received.filter(value => value.error), [], 'in-flight ACK must not make a heartbeat terminal');
        hit.add('heartbeat before ACK recovered');
        dropAck = false;
        await resume(await cut());
      } else {
        partialOutputId = id;
        holdWrite = Promise.withResolvers();
        await input(pick(2) ? 'initialize' : 'session/prompt');
        await until(() => posted.length === id, 'ACP POST in flight', 1000);
        const wire = Buffer.from(JSON.stringify(result(id)) + '\n');
        const split = 1 + pick(wire.length - 2);
        push(wire.subarray(0, split), () => hasResult(id));
        const uncommitted = highest;
        partial.add(uncommitted);
        const cancel = new AbortController();
        const body = 'tools/list ' + id, abandoned = 'cancel ' + id;
        const want = { status: 403, headers: { allow: 'POST' }, body: '{}' };
        let reply;
        const request = localMcp(body).then(async response => { reply = [response.status, await response.json()]; });
        void request.catch(() => {});
        required.set(++highest, () => sawMcp(body));
        await until(() => sawMcp(body), 'MCP while ACP is in flight');
        const abandonedRequest = assert.rejects(localMcp(abandoned, { signal: cancel.signal }));
        void abandonedRequest.catch(() => {});
        required.set(++highest, () => sawMcp(abandoned));
        await until(() => sawMcp(abandoned), 'second MCP while ACP is in flight');
        assert.equal(hasResult(id), false);
        always();

        const generation = await cut();
        await input('session/cancel');
        assert.equal(posted.length, id, 'another runtime POST overtook the in-flight ACP');
        const callId = sawMcp(abandoned).mcp;
        const sendResult = () => h.send({ mcpResult: sawMcp(body).mcp, result: want });
        // Neither direction can advance the ACP output ACK across the partial record.
        // Both MCP actions happen with no active carrier and the runtime POST held open.
        if (pick(2)) {
          trace.push('result then cancel while detached');
          await sendResult();
          cancel.abort();
          hit.add('socket MCP result before local cancel');
        } else {
          trace.push('cancel then result while detached');
          cancel.abort();
          await sendResult();
          hit.add('local cancel before socket MCP result');
        }
        required.set(++highest, () => canceled(callId));
        await abandonedRequest;
        assert.equal(reply, undefined);
        assert.equal(confirmed.length, id - 1);
        await resume(generation);
        const reattach = h.requests.findLast(request => request.path === '/events');
        assert.ok(Number(reattach.params.ackOutSeq) < uncommitted);
        await until(() => reply && canceled(callId), 'MCP result and cancel before 204', 1000);
        await request;
        assert.deepEqual(reply, [200, want]);
        assert.equal(confirmed.length, id - 1);
        always();
        hit.add('MCP result and cancel before ACP 204 after reconnect');
        push(wire.subarray(split), () => hasResult(id));
        holdWrite.resolve();
        holdWrite = undefined;
      }
      await settle();
    }

    phase = ending;
    trace.push(ending);
    const identity = h.requests.find(request => request.path === '/open').params;
    const attach = (generation, ack) => h.open('session-v2', { ...identity, generation, ackOutSeq: ack },
      { machine: F1M, suffix: '/events' });
    const terminalReason = { revoke: 'revoked', expire: 'grace_expired', overflow: 'buffer_overflow' }[ending];
    if (ending === 'gap') {
      await assert.rejects(attach(carrier.generation + 1, ackOutSeq + 1), { code: 'invalid_ack' });
      await assert.rejects(attach(carrier.generation + 1, ackOutSeq - 1), { code: 'replay_lost' });
      hit.add('replay window already released');
      changeFrame = 'gap';
      await input();
      await until(() => received.some(value => /序号有缺口/.test(value.error)), 'order boundary', 1000);
      assert.equal(hasResult(sent.length), false);
    } else {
      const pending = assert.rejects(localMcp('terminal waiter'), { code: ending === 'expire' ? 'mcp_timeout' : terminalReason });
      void pending.catch(() => {});
      required.set(++highest, () => sawMcp('terminal waiter'));
      await until(() => sawMcp('terminal waiter'), 'terminal waiter dispatched');
      const generation = await cut();
      if (ending === 'revoke') {
        await h.self['agents.revoke']({ grant: identity.grant });
        await assert.rejects(h.open('session-v2', { ...identity, streamId: idAt(h.clock.now(), 1),
          generation: generation + 1, ackOutSeq }, { machine: F1M, suffix: '/events' }), { code: 'forbidden' });
        hit.add('reconnect revoked');
      } else if (ending === 'expire') {
        // Keep the carrier unavailable by advancing past grace before any retry can complete I/O.
        h.clock.advance(45_000);
        hit.add('grace deadline passed detached');
      } else {
        // Fill the actual 1024-entry replay budget with small runtime chunks while detached.
        for (let chunks = 0; chunks < 1024; chunks++) runtime.push(' ');
        await nextTurn();
        assert.equal(h.lending.streams(), 1);
        runtime.push(' ');
        await until(() => runtime.canceled, 'replay budget overflow');
        hit.add('replay budget hit');
      }
      await until(() => received.some(value => value.error?.includes(terminalReason)), terminalReason, 2000);
      await pending;
      const terminal = await attach(generation + 100, ackOutSeq);
      assert.equal(terminal.status, 410);
      assert.deepEqual(await terminal.json(), { streamId: connection, reason: terminalReason, inSeq: confirmed.length });
    }
    await until(() => closed, 'terminal socket EOF');
    await reading;
    await until(() => h.lending.streams() === 0 && runtime.canceled, 'terminal runtime cleanup');
    assert.ok(runtime.aborted);
    assert.equal(waiters.size, 0);
    assert.equal(exchanges.size, 0);
    assert.ok([...carriers.values()].every(value => !value.active));
    await assert.rejects(h.mcp(connection, 'after terminal'), { code: 'forbidden' });
    always();
    assert.equal(h.clock.size(), 1, 'only the lender interval may remain');
    const requestCount = h.requests.length;
    h.clock.advance(120_000);
    await nextTurn();
    assert.equal(h.requests.length, requestCount, 'finished proxy retried during terminal retention');

    // A fresh, authorized open sweeps expired terminal records. Check the old record
    // through the endpoints before any plugin stop can remove it.
    const existing = await h.open('session-v2', identity, { machine: F1M, suffix: '/open', body: '' });
    assert.equal(existing.status, 410);
    await existing.body.cancel();
    const { grant } = await h.self['agents.grant']({ machine: F2M, agent: AGY });
    const fresh = { ...identity, grant, streamId: idAt(h.clock.now(), 1) };
    h.lend.respond = undefined;
    const freshOpen = await h.open('session-v2', fresh, { machine: F2M, suffix: '/open', body: '' });
    assert.equal(freshOpen.status, 200);
    await freshOpen.body.cancel();
    await assert.rejects(h.open('session-v2', identity, { machine: F1M, suffix: '/open', body: '' }),
      { code: ending === 'revoke' ? 'forbidden' : 'expired' });
    h.clock.advance(45_000);
    await until(() => h.lending.streams() === 0 && runtimeReads()[1].canceled, 'fresh runtime cleanup');
    hit.add('bounded terminal retention swept');
    await h.proxy.stop();
    h.lending.stop();
    assert.equal(h.clock.size(), 0);
    return [...hit];
  } finally {
    t.diagnostic('seed=' + seed + ' trace=' + trace.join(' → ') + ' observed=' + [...hit].join(', '));
    t.diagnostic(disconnectReplay(seed));
  }
}

test('borrower v2 random disconnect state machine', async t => {
  const observed = new Set();
  const endings = ['revoke', 'expire', 'overflow', 'gap'];
  const selected = process.env.FRIENDS_V2_SEED ? Number(process.env.FRIENDS_V2_SEED) : null;
  assert.ok(selected === null || disconnectSeeds.includes(selected), 'select one of the fixed regression seeds');
  for (const [index, seed] of disconnectSeeds.entries()) {
    if (selected !== null && selected !== seed) continue;
    await t.test('seed ' + seed, { timeout: 10000 }, async t => {
      for (const hit of await disconnectTrace(t, seed, endings[index])) observed.add(hit);
    });
  }
  if (selected === null) {
    for (const required of ['carrier detached', 'ack lost before lender', '204 before lost response',
      'incomplete ACP withheld', 'truncated outer frame', 'same stream after 204 and truncation', 'duplicate',
      'heartbeat before ACK recovered', 'MCP replay on replacement carrier', 'socket MCP result before local cancel',
      'local cancel before socket MCP result', 'MCP result and cancel before ACP 204 after reconnect', 'reconnect revoked',
      'grace deadline passed detached', 'replay budget hit', 'replay window already released', 'out of order',
      'cold period converged', 'bounded terminal retention swept']) {
      assert.ok(observed.has(required), 'must hit: ' + required);
    }
  }
});

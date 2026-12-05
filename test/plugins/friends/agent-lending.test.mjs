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
import { test } from 'node:test';
import { AGENT, BRIDGE, RUNTIME, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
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
    if (body !== undefined) { call.body = await new Response(body).text(); return new Response(null, { status: 204 }); }
    let controller;
    const stream = new ReadableStream({ start(c) { controller = c; }, cancel() { call.canceled = true; } });
    Object.assign(call, { push: text => controller.enqueue(new TextEncoder().encode(text)), close: () => controller.close(), fail: e => controller.error(e) });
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
async function setup(t, { dir, streamError, watchErrors = [], platform = 'darwin', runtime = null, isolated } = {}) {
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
  const timers = { setInterval: fn => (ticks.push(fn), ticks.length), clearInterval: () => {} };
  const lending = createLending(coda, { runtimeGateway: () => FORGED, store, signRpc: gw.signRpc, retractRpc: gw.retractRpc, onAccord: gw.onAccord, onError: e => errors.push(e), timers, platform });
  t.after(async () => { lending.stop(); gw.stop(); await host.close(); });
  let startError = null;
  await lending.start().catch(e => { if (!streamError) throw e; startError = e; });
  const [bridge] = await host.coda.list(BRIDGE, { scope: 'local' });
  // 好友机器 `machine` 经好友通道打开桥的一条流（宿主核过的身份在 ctx.caller.friend）；`caller` 给了就用它（测非好友来访）。
  const open = (name, params, { machine, body, signal, caller, headers = {} } = {}) => host.stream({ kind: BRIDGE, id: bridge.id }, name,
    new Request(`http://stream?${new URLSearchParams(params)}`, { method: body === undefined ? 'GET' : 'POST', signal,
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
  assert.deepEqual(Object.keys(definition.streams).sort(), [...streams, 'mcp', 'mcp-local', 'runtime-in', 'runtime-out'].sort());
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
  assert.deepEqual(definition.permissions['mcp-local'].streams, ['mcp-local']);
  assert.deepEqual(manifest.contributes.friendStreams, [{ kind: 'friends/session-share@1', streams: ['share'] },
    { kind: 'coda/agent-runtime-gateway@1', streams: ['runtime-out', 'runtime-in', 'runtime-result'] }, { kind: BRIDGE, streams: [...streams, 'mcp', 'runtime-out', 'runtime-in'] }]);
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

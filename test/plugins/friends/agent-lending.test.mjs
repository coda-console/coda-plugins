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
import { AGENT, BRIDGE, createLending } from '../../../plugins/friends/lib/agent-lending.mjs';
import { createGateway } from '../../../plugins/friends/lib/gateway.mjs';
import { KIND_AGENTS, agentsId } from '../../../plugins/friends/lib/rpc-format.mjs';
import { createRpcStore } from '../../../plugins/friends/lib/rpc-store.mjs';
import { fileResponse, pushedBody, ranged } from './agent-streams.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/friends/package.json', import.meta.url), 'utf8'));
const ACCORD = 'coda/accord@1';
const key = c => `ed25519:${c.repeat(64)}`;
// MK 是本机的机器钥匙；F1M、F2M 是两台已互认的好友机器，F3M 没互认，STRANGER 不是好友。
const MK = key('c'), F1 = key('1'), F2 = key('2'), F3 = key('3'), F1M = key('4'), F2M = key('5'), F3M = key('6'), STRANGER = key('9');
const FRIENDS = [{ node: 'n1', author: F1, bound: true, machine: F1M, certified: true }, { node: 'n2', author: F2, bound: true, machine: F2M, certified: false },
  { node: 'n3', author: F3, bound: false, machine: F3M, certified: true }];
const CLAUDE = 'agent-claude', PRIMARY = 'agent-primary', CODEX = 'agent-codex', AGY = 'agent-antigravity';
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
async function setup(t, { dir, streamError, watchErrors = [], platform = 'darwin', runtime = null } = {}) {
  if (!dir) {
    dir = await mkdtemp(join(tmpdir(), 'friends-lending-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
  }
  const accord = accordFake(), agents = new Map([[CLAUDE, agentRecord(CLAUDE, claudeSpec())], [PRIMARY, agentRecord(PRIMARY, primarySpec())], [AGY, agentRecord(AGY, antigravitySpec())], [CODEX,agentRecord(CODEX, { ...primarySpec(), agent: 'codex', title: 'Codex', plugin: 'codex' })]]);
  const store = createRpcStore(dir), lend = lendingFake(store), host = createMockCoda({ plugin: { id: 'friends', state: dir, protocols: manifest.contributes.protocols } });
  const watchers = new Set(), ticks = [];
  const coda = { ...host.coda,
    list: async (kind, options) => kind === AGENT ? structuredClone([...agents.values()]) : kind === 'claude/friend-runtime@1' && runtime ? [runtime] : host.coda.list(kind, options),
    stream: async (kind, name, fn) => { if (streamError?.name === name) throw streamError.error; return host.coda.stream(kind, name, fn); },
    get: async ref => {
      if (ref.kind === ACCORD) return accord.get();
      if (ref.kind !== AGENT) return host.coda.get(ref);
      if (!agents.has(ref.id)) throw fail('not_found', `没有记录 ${AGENT}/${ref.id}`);
      return structuredClone(agents.get(ref.id));
    },
    query: accord.query,
    call: (ref, operation, input) => ref.kind === ACCORD ? accord.call(ref, operation, input) : (assert.deepEqual([ref.kind, operation], [ref.kind === runtime?.kind ? runtime.kind : AGENT, 'forget']), lend.forget(ref, input)),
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
  const lending = createLending(coda, { store, signRpc: gw.signRpc, retractRpc: gw.retractRpc, onAccord: gw.onAccord, onError: e => errors.push(e), timers, platform });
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
  assert.deepEqual(Object.keys(definition.streams).sort(), [...streams, 'mcp', 'mcp-local'].sort());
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
  assert.deepEqual(manifest.contributes.friendStreams, [{ kind: 'friends/session-share@1', streams: ['share'] }, { kind: BRIDGE, streams: [...streams, 'mcp'] }]);
  assert.ok(manifest.contributes.protocolImplementations.includes(BRIDGE));
  assert.ok(manifest.contributes.reservedAccordKinds.includes(KIND_AGENTS));
  assert.deepEqual(manifest.uses[AGENT], ['read', 'lend']);
  assert.equal(manifest.contributes.agentWorkspaceDriver, undefined);
  assert.equal(manifest.engines.coda, 52);
});

test('only Antigravity on this machine are granted (Codex is not), only to a machine of a friend bound now; nothing is written for a refusal, and the same grant again is the same row', async t => {
  const h = await setup(t);
  const refused = async (input, code) => assert.rejects(h.self['agents.grant'](input), error => error.code === code && error.effects === 'none', JSON.stringify(input));
  await refused({ machine: F1M, agent: CODEX }, 'invalid_input');
  await refused({ machine: F1M, agent: 'agent-gone' }, 'not_found');
  await refused({ machine: F3M, agent: PRIMARY }, 'invalid_input');
  await refused({ machine: STRANGER, agent: PRIMARY }, 'invalid_input');
  // 好友的作者不是机器：受授的是那台的机器钥匙。
  await refused({ machine: F1, agent: PRIMARY }, 'invalid_input');
  await refused({ machine: 'nope', agent: PRIMARY }, 'invalid_input');
  assert.deepEqual(await h.store.listAgentGrants(), []);
  assert.deepEqual(h.accord.calls, []);
  const granted = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  assert.deepEqual({ ...granted, grant: 'G', createdAt: 0 }, { grant: 'G', machine: F1M, agent: PRIMARY, createdAt: 0, status: 'available' });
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
    body: { v: 1, holder: MK, grantee: F1M, bridge: h.bridge.id, agents: [{ grant: first.grant, spec: primarySpec() }] } }]);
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

test('the bridge: the granted machine reaches this machine\'s agent record on each stream with the grant in the query and the rest passed on, bodies both ways as they are', async t => {
  const h = await setup(t);
  const { grant } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  const out = await h.open('acp-out', { grant, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M });
  assert.deepEqual([out.status, out.headers.get('content-type')], [200, 'application/x-ndjson']);
  const upstream = h.lend.opened.at(-1);
  assert.deepEqual([upstream.ref, upstream.name, upstream.method, upstream.params], [{ kind: AGENT, id: PRIMARY }, 'acp-out', 'GET', { participant: PARTICIPANT, connection: CONNECTION, grant }]);
  const reader = out.body.getReader();
  upstream.push('{"cwd":"/w"}\n');
  assert.equal(await read(reader), '{"cwd":"/w"}\n');
  const frame = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\n';
  const wrote = await h.open('acp-in', { grant, connection: CONNECTION }, { machine: F1M, body: frame });
  assert.equal(wrote.status, 204);
  assert.deepEqual(h.lend.opened.at(-1), { ref: { kind: AGENT, id: PRIMARY }, name: 'acp-in', params: { connection: CONNECTION, grant }, method: 'POST', contentType: 'application/x-ndjson', body: frame });
  upstream.push('{"jsonrpc":"2.0","id":1,"result":{}}\n');
  assert.equal(await read(reader), '{"jsonrpc":"2.0","id":1,"result":{}}\n');
  // 项目的两条：请求体原样上去、结果原样下来。
  assert.equal((await h.open('project-in', { grant, participant: PARTICIPANT, turn: TURN }, { machine: F1M, body: 'bundle-bytes' })).status, 204);
  assert.deepEqual([h.lend.opened.at(-1).params, h.lend.opened.at(-1).body], [{ participant: PARTICIPANT, turn: TURN, grant }, 'bundle-bytes']);
  const results = await h.open('project-out', { grant, participant: PARTICIPANT, turn: TURN }, { machine: F1M });
  const given = h.lend.opened.at(-1);
  assert.deepEqual([given.name, given.params], ['project-out', { participant: PARTICIPANT, turn: TURN, grant }]);
  given.push('result-');
  given.push('bundle');
  given.close();
  assert.equal(await results.text(), 'result-bundle');
  // 上游开流的拒绝原样交回（如名额被别的好友占着）。
  h.lend.refuse = fail('conflict', '这台的 Agent 正借给别人用');
  await assert.rejects(h.open('acp-out', { grant, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M }), { code: 'conflict' });
  h.lend.refuse = null;
  await reader.cancel();
  await until(() => h.lending.streams() === 0, '流都放手');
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
  const params = { grant, participant: PARTICIPANT, connection: CONNECTION };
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

const ATTACHMENT = '66666666-6666-4666-8666-666666666666';
test('attachment-in through the bridge: the bytes go up as they come, not read whole first, and the holder\'s answer — 200 with its path, or a refusal — comes back as it is', async t => {
  const h = await setup(t);
  const { grant } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  const params = { grant, participant: PARTICIPANT, attachment: ATTACHMENT, name: '报告 v2.pdf' };
  h.lend.respond = async (call, { body }) => {
    call.body = new Uint8Array(await new Response(body).arrayBuffer());
    return Response.json({ path: '/tmp/coda/attachments/报告 v2.pdf' });
  };
  const upload = pushedBody();
  upload.push(new Uint8Array([0, 1, 2]));
  const answered = h.open('attachment-in', params, { machine: F1M, body: upload.stream, headers: { 'content-type': 'application/octet-stream' } });
  // 持有方的流已经开了，请求体还没收尾：没有整块读进来再转。
  await until(() => h.lend.opened.length === 1, '持有方的流开了');
  const upstream = h.lend.opened[0];
  assert.deepEqual([upstream.ref, upstream.name, upstream.method, upstream.params, upstream.contentType], [{ kind: AGENT, id: PRIMARY }, 'attachment-in', 'POST',
    { participant: PARTICIPANT, attachment: ATTACHMENT, name: '报告 v2.pdf', grant }, 'application/octet-stream']);
  assert.equal(upstream.body, undefined);
  upload.push(new Uint8Array([255, 254]));
  upload.close();
  const response = await answered;
  assert.deepEqual([response.status, response.headers.get('content-type')], [200, 'application/json']);
  assert.deepEqual(await response.json(), { path: '/tmp/coda/attachments/报告 v2.pdf' });
  assert.deepEqual([...upstream.body], [0, 1, 2, 255, 254]);
  // 持有方的拒绝原样交回。
  for (const code of ['invalid_input', 'conflict']) {
    h.lend.refuse = fail(code, `拒绝：${code}`);
    await assert.rejects(h.open('attachment-in', params, { machine: F1M, body: 'x' }), error => error.code === code && error.message === `拒绝：${code}`);
  }
  h.lend.refuse = null;
  await until(() => h.lending.streams() === 0, '流都放手');
});

test('file-out through the bridge: the caller\'s Range goes to the holder, and 200, 206 and 416 come back with their Content-Range, Content-Length and Accept-Ranges; refusals come back as they are; the old streams still pass only Content-Type', async t => {
  const h = await setup(t);
  const { grant } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  const params = { grant, participant: PARTICIPANT, path: '/project/src/a b.txt' };
  h.lend.respond = call => fileResponse(call.range);
  const whole = await h.open('file-out', params, { machine: F1M });
  assert.deepEqual(ranged(whole), [200, 'application/octet-stream', null, '16', 'bytes']);
  assert.equal(await whole.text(), '0123456789abcdef');
  assert.deepEqual([h.lend.opened.at(-1).name, h.lend.opened.at(-1).params, h.lend.opened.at(-1).range], ['file-out', { participant: PARTICIPANT, path: '/project/src/a b.txt', grant }, undefined]);
  const part = await h.open('file-out', params, { machine: F1M, headers: { range: 'bytes=2-5' } });
  assert.equal(h.lend.opened.at(-1).range, 'bytes=2-5');
  assert.deepEqual(ranged(part), [206, 'application/octet-stream', 'bytes 2-5/16', '4', 'bytes']);
  assert.equal(await part.text(), '2345');
  const tail = await h.open('file-out', params, { machine: F1M, headers: { range: 'bytes=-3' } });
  assert.deepEqual([...ranged(tail), await tail.text()], [206, 'application/octet-stream', 'bytes 13-15/16', '3', 'bytes', 'def']);
  const past = await h.open('file-out', params, { machine: F1M, headers: { range: 'bytes=99-' } });
  assert.deepEqual([...ranged(past), await past.text()], [416, null, 'bytes */16', null, null, '']);
  for (const code of ['invalid_input', 'forbidden', 'not_found', 'conflict']) {
    h.lend.refuse = fail(code, `拒绝：${code}`);
    await assert.rejects(h.open('file-out', params, { machine: F1M }), error => error.code === code && error.message === `拒绝：${code}`);
  }
  h.lend.refuse = null;
  // 老的流照旧：Range 不带过去，应答只带回 Content-Type。
  h.lend.respond = () => fileResponse('bytes=0-1');
  const results = await h.open('project-out', { grant, participant: PARTICIPANT, turn: TURN }, { machine: F1M, headers: { range: 'bytes=0-1' } });
  assert.equal(h.lend.opened.at(-1).range, undefined);
  assert.deepEqual(ranged(results), [206, 'application/octet-stream', null, null, null]);
  await results.text();
  await until(() => h.lending.streams() === 0, '流都放手');
});

test('cancel passes on the new streams too: the reader of file-out cancelling cancels the holder\'s, the sender of attachment-in leaving aborts it', async t => {
  const h = await setup(t);
  const { grant } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  const reader = (await h.open('file-out', { grant, participant: PARTICIPANT, path: '/project/big' }, { machine: F1M })).body.getReader();
  const reading = h.lend.opened.at(-1);
  reading.push('first');
  assert.equal(await read(reader), 'first');
  await reader.cancel();
  await until(() => reading.canceled, '持有方的 file-out 被取消');
  // 送附件的一方中途走了：持有方那条随之中止（持有方一直收着，直到开流的 signal 响了才以它的原因结束，同 coda.openStream）。
  h.lend.respond = (_call, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
  const leaving = new AbortController(), upload = pushedBody();
  upload.push(new Uint8Array([1]));
  const sending = h.open('attachment-in', { grant, participant: PARTICIPANT, attachment: ATTACHMENT, name: 'a' }, { machine: F1M, body: upload.stream, signal: leaving.signal });
  await until(() => h.lend.opened.at(-1).name === 'attachment-in', '持有方的 attachment-in 开了');
  leaving.abort();
  await until(() => h.lend.opened.at(-1).aborted, '持有方的 attachment-in 被中止');
  await sending.catch(() => {});
  await until(() => h.lending.streams() === 0, '流都放手');
});

test('revoking: the grant is on disk as revoked, the streams it carries are aborted, then forget is called with its grant on its agent record; new connections are refused and the catalog withdrawn', async t => {
  const h = await setup(t);
  const { grant } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  const reader = (await h.open('acp-out', { grant, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M })).body.getReader();
  const live = h.lend.opened.at(-1);
  live.push('{"cwd":"/w"}\n');
  await read(reader);
  const revoked = await h.self['agents.revoke']({ grant });
  assert.equal(revoked.status, 'revoked');
  assert.equal(live.aborted, true, 'the stream it carried is aborted');
  await assert.rejects(reader.read());
  assert.deepEqual(h.lend.forgets, [{ ref: { kind: AGENT, id: PRIMARY }, input: { grant }, revokedFirst: true }]);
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
  assert.deepEqual(again.lend.forgets.map(one => one.input.grant).sort(), [gone, failing].sort());
  assert.ok(again.lend.forgets.every(one => one.revokedFirst));
  assert.deepEqual((await again.self['agents.list']()).grants.map(one => one.status), ['revoked', 'revoked']);
});

test('removing the last channel to a granted machine revokes its grants as a revoke does: on disk, streams aborted, forget called, catalog withdrawn; mutual again with the same key, the bridge still refuses', async t => {
  const h = await setup(t);
  const { grant } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  const { grant: other } = await h.self['agents.grant']({ machine: F2M, agent: PRIMARY });
  const params = { grant, participant: PARTICIPANT, connection: CONNECTION };
  const reader = (await h.open('acp-out', params, { machine: F1M })).body.getReader();
  const live = h.lend.opened.at(-1);
  await h.accord.setFriends(FRIENDS.filter(friend => friend.node !== 'n1'));
  await until(() => h.lend.forgets.length === 1 && catalogs(h.accord).length === 1, 'F1M 的授权撤掉、目录撤回');
  assert.deepEqual(h.lend.forgets, [{ ref: { kind: AGENT, id: PRIMARY }, input: { grant }, revokedFirst: true }]);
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
  assert.equal((await h.open('acp-out', { grant, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M })).status, 200);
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

test('Antigravity may be lent: listed, granted to a bound friend\'s machine, its catalog carries its spec as given (models and modes kept), and the bridge opens its agent record with the grant', async t => {
  const h = await setup(t);
  assert.deepEqual(await h.self['agents.targets'](), [{ id: PRIMARY, title: 'Antigravity 测试实例' }, { id: AGY, title: 'Antigravity' }]);
  const granted = await h.self['agents.grant']({ machine: F1M, agent: AGY });
  assert.deepEqual({ ...granted, grant: 'G', createdAt: 0 }, { grant: 'G', machine: F1M, agent: AGY, createdAt: 0, status: 'available' });
  assert.deepEqual(catalogs(h.accord), [{ author: MK, kind: KIND_AGENTS, id: agentsId(F1M), version: 1, local: true, audience: [F1M],
    body: { v: 1, holder: MK, grantee: F1M, bridge: h.bridge.id, agents: [{ grant: granted.grant, spec: antigravitySpec() }] } }]);
  const out = await h.open('acp-out', { grant: granted.grant, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M });
  assert.deepEqual([out.status, out.headers.get('content-type')], [200, 'application/x-ndjson']);
  const upstream = h.lend.opened.at(-1);
  assert.deepEqual([upstream.ref, upstream.name, upstream.params], [{ kind: AGENT, id: AGY }, 'acp-out', { participant: PARTICIPANT, connection: CONNECTION, grant: granted.grant }]);
  await out.body.cancel();
  await until(() => h.lending.streams() === 0, '流都放手');
});

test('the lendable pair is exact: a record of another plugin, a plugin and agent that do not pair, or a remote record is not listed, not granted, not in a catalog and not opened by the bridge', async t => {
  const h = await setup(t);
  const bad = [
    ['agent-forged', antigravitySpec(), 'other', true, 'invalid_input'],
    ['agent-swap-claude', { ...primarySpec(), plugin: 'claude' }, 'coda', true, 'invalid_input'],
    ['agent-swap-agy', { ...antigravitySpec(), agent: 'claude-sdk' }, 'coda', true, 'invalid_input'],
    ['agent-other-plugin', { ...antigravitySpec(), plugin: 'codex' }, 'coda', true, 'invalid_input'],
    ['agent-remote', antigravitySpec(), 'coda', false, 'not_found'],
  ];
  for (const [id, spec, plugin, local] of bad) h.changeAgent(id, spec, plugin, local);
  assert.deepEqual(await h.self['agents.targets'](), [{ id: PRIMARY, title: 'Antigravity 测试实例' }, { id: AGY, title: 'Antigravity' }]);
  const forged = [];
  for (const [id, , , , code] of bad) {
    await assert.rejects(h.self['agents.grant']({ machine: F1M, agent: id }), error => error.code === code && error.effects === 'none', id);
    // 表里已有一份指向它的授权（如它之前是 Coda 的）：直接写进表，不经 grant，所以此刻不触发目录同步。
    forged.push((await h.store.addAgentGrant({ holder: { machine: MK }, grantee: F1M, agent: id, createdAt: 1 })).entry.id);
  }
  // 再正常授出一条合法的 Antigravity 给同一台：这次目录真的重算，签出的目录只能有这一条，无效的几份都被滤掉。
  const { grant: legal } = await h.self['agents.grant']({ machine: F1M, agent: AGY });
  assert.deepEqual(catalogs(h.accord).map(r => [r.audience, r.body.agents]), [[[F1M], [{ grant: legal, spec: antigravitySpec() }]]]);
  for (const grant of forged) await assert.rejects(h.open('acp-out', { grant, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M }), { code: 'forbidden' }, grant);
  assert.deepEqual(h.lend.opened, []);
});

test('revoking one of a friend machine\'s lent agents: its streams are aborted and forget goes to that agent record with that grant only; the other agent\'s grant and catalog row stay', async t => {
  const h = await setup(t);
  const { grant: first } = await h.self['agents.grant']({ machine: F1M, agent: PRIMARY });
  const { grant: agy } = await h.self['agents.grant']({ machine: F1M, agent: AGY });
  assert.deepEqual(catalogs(h.accord)[0].body.agents.map(one => one.grant).sort(), [first, agy].sort());
  const reader = (await h.open('acp-out', { grant: agy, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M })).body.getReader();
  const live = h.lend.opened.at(-1);
  await h.self['agents.revoke']({ grant: agy });
  assert.equal(live.aborted, true, 'the Antigravity stream is aborted');
  await assert.rejects(reader.read());
  assert.deepEqual(h.lend.forgets, [{ ref: { kind: AGENT, id: AGY }, input: { grant: agy }, revokedFirst: true }]);
  assert.deepEqual(catalogs(h.accord)[0].body.agents.map(one => one.grant), [first]);
  await assert.rejects(h.open('acp-out', { grant: agy, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M }), { code: 'forbidden' });
  assert.equal((await h.open('acp-out', { grant: first, participant: PARTICIPANT, connection: CONNECTION }, { machine: F1M })).status, 200);
  assert.equal(h.lend.opened.at(-1).ref.id, PRIMARY);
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

test('Claude grants open the plugin runtime and cancel MCP on revoke, with no project stream', async t => {
  const runtime = { kind: 'claude/friend-runtime@1', id: 'native', local: true, plugin: 'claude' };
  const h = await setup(t, { platform: 'linux', runtime });
  const loan = await h.self['agents.grant']({ machine: F1M, agent: CLAUDE });
  assert.equal((await h.store.getAgentGrant(loan.grant)).friendMcp, true);
  assert.equal(catalogs(h.accord)[0].body.agents[0].spec.friendMcp, true);
  assert.ok((await h.self['agents.targets']()).some(target => target.id === CLAUDE));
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
  await h.self['agents.revoke']({ grant: loan.grant });
  assert.equal(execution.aborted, true);
  assert.equal(h.lend.forgets.at(-1).ref.kind, runtime.kind);
  await assert.rejects(h.open('mcp-local', { connection: CONNECTION }, { caller: { plugin: 'claude' }, body: '{}' }), { code: 'forbidden' });
  await opened.body.cancel().catch(() => {});
});

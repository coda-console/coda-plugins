// A restricted session (borrowed or packaged) never runs a turn without the MCP servers it is given: they are waited for and
// connected again within a budget after every start of its query (opening, waking, moving to another model's) and before each
// later turn an isolated session runs in the same one, and the loopback tries the controller again for the requests that start them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { getEventListeners, once } from 'node:events';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readFrames, writeFrames } from '@coda-console/protocol/frames';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { substituted } from '../substitute.mjs';
import { fixtureSdk } from './fixture-sdk.mjs';

// friend-runtime.mjs runs the SDK the test puts in `globalThis.claudeSdk`.
const shim = 'data:text/javascript,' + encodeURIComponent(['query', 'getSessionInfo', 'renameSession']
  .map(name => `export const ${name} = (...args) => globalThis.claudeSdk.${name}(...args);`).join('\n'));
registerHooks({ resolve(specifier, context, next) {
  if (specifier === '@anthropic-ai/claude-agent-sdk' && context.parentURL?.endsWith('/claude/friend-runtime.mjs')) return { url: shim, shortCircuit: true };
  return next(specifier, context);
} });
const { activate, deactivate, openIsolated } = await import('../../../plugins/claude/friend-runtime.mjs');

async function until(condition) {
  for (let i = 0; i < 1000; i++) { if (await condition()) return; await delay(5); }
  throw new Error('Timed out');
}
const servers = query => Object.keys(JSON.parse(readFileSync(query.options.extraArgs['mcp-config'], 'utf8')).mcpServers);
const listed = (query, overrides = {}) => servers(query).flatMap(name =>
  overrides[name] === null ? [] : [{ name, status: overrides[name] ?? 'connected' }]);
// Each query started takes the next plan (none: every server connected): what it lists as its servers' status.
function planned(plans) {
  const fixture = fixtureSdk(), launches = [];
  const sdk = { ...fixture, query(input) {
    const query = fixture.query(input);
    const plan = plans.shift();
    if (plan) query.mcpStatus = async () => plan(query);
    launches.push(query);
    return query;
  } };
  return { sdk, launches };
}
const unavailableAtOpening = { code: 'service_unavailable', effects: 'none' };
const unavailableAtTurn = { _meta: { coda: { failure: { kind: 'service_unavailable', input: 'not_accepted' } } } };
const borrowed = (directory, extra = {}) => ({ directory, server: { type: 'http', url: 'http://127.0.0.1:9/token' }, ...extra });
const friendMcp = { _meta: { coda: { friendMcpNames: ['workspace', 'coda'] } } };

async function scratch(t) {
  const directory = await mkdtemp(join(tmpdir(), 'claude-mcp-ready-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}
function session(t, options) {
  const opened = new ClaudeSession(options);
  opened.client = { notify: async () => {} };
  t.after(() => opened.close());
  return opened;
}
const env = budget => ({ ...process.env, CODA_AGENT_POLICY: undefined, CODA_MCP_RETRY_BUDGET_MS: String(budget) });

test('opening a borrowed session waits for a pending server and connects a failed one again', async t => {
  const directory = await scratch(t);
  let asked = 0;
  const { sdk, launches } = planned([query => ++asked < 3 ? listed(query, { coda: asked === 1 ? null : 'pending', controller: 'pending' })
    : listed(query, { coda: query.reconnects?.includes('coda') ? 'connected' : 'failed' })]);
  const opened = session(t, { sdk, env: env(5000), borrowed: borrowed(directory) });
  await opened.open({ cwd: directory, ...friendMcp });
  assert.equal(opened.phase, 'running');
  assert.deepEqual(launches[0].reconnects, ['coda']);
  assert.ok(asked >= 4);
});

test('opening a borrowed or packaged session whose servers stay failed or pending closes it as a passing unavailability', async t => {
  for (const status of ['failed', 'pending', null]) {
    const directory = await scratch(t);
    const { sdk, launches } = planned([query => listed(query, { coda: status })]);
    const opened = session(t, { sdk, env: env(300), borrowed: borrowed(directory) });
    await assert.rejects(opened.open({ cwd: directory, ...friendMcp }), error =>
      error.code === -32603 && /coda（(failed|pending)）/.test(error.message) && assert.deepEqual(error.data, unavailableAtOpening) === undefined);
    assert.equal(launches[0].closed, true);
    assert.equal(opened.phase, 'ended');
    assert.equal(launches[0].received.length, 0);
  }
  const directory = await scratch(t);
  const { sdk, launches } = planned([query => listed(query, { coda: 'failed' })]);
  const packaged = session(t, { sdk, env: { ...env(300), CODA_AGENT_POLICY: 'packaged' }, environment: value => ({ ...value }) });
  await assert.rejects(packaged.open({ cwd: directory, mcpServers: [{ name: 'coda', command: '/node', args: [] }] }),
    error => assert.deepEqual(error.data, unavailableAtOpening) === undefined);
  assert.equal(launches[0].closed, true);
  assert.ok(launches[0].reconnects.length >= 1);
});

test('a sign-in, a disabled server and a controller refusal are no passing unavailability, and are not tried again', async t => {
  for (const [status, message] of [['needs-auth', /coda 需要登录授权/], ['disabled', /coda 已被停用/], ['failed', /主控拒绝了 MCP 服务 coda/]]) {
    const directory = await scratch(t);
    const { sdk, launches } = planned([query => listed(query, { coda: status })]);
    const opened = session(t, { sdk, env: env(5000),
      borrowed: borrowed(directory, { trouble: new Map([['coda', 'refused']]) }) });
    const started = Date.now();
    await assert.rejects(opened.open({ cwd: directory, ...friendMcp }), error =>
      error.code === -32603 && message.test(error.message) && error.data === undefined);
    assert.ok(Date.now() - started < 2000);
    assert.equal(launches[0].reconnects, undefined);
    assert.equal(launches[0].closed, true);
  }
});

test('an ordinary session, a catalog probe and a borrowed catalog session are not held by their servers', async t => {
  let asked = 0;
  const failing = query => { asked++; return listed(query, { coda: 'failed', controller: 'failed' }).concat([{ name: 'other', status: 'needs-auth' }]); };
  const directory = await scratch(t);
  const stdio = [{ name: 'coda', command: '/node', args: [] }];
  // An ordinary session (the user's own servers, whatever they do); a probe of a borrowed or a packaged session; and
  // discoverCatalog's session, borrowed with no server.
  for (const [options, params] of [
    [{ environment: value => ({ ...value }) }, { mcpServers: stdio }],
    [{ borrowed: borrowed(await scratch(t)) }, { _meta: { coda: { probe: true, friendMcpNames: ['coda'] } } }],
    [{ env: { ...env(100), CODA_AGENT_POLICY: 'packaged' }, environment: value => ({ ...value }) }, { mcpServers: stdio, _meta: { coda: { probe: true } } }],
    [{ borrowed: { directory: await scratch(t), isolated: { signal: new AbortController().signal } } }, {}],
  ]) {
    const { sdk, launches } = planned([failing]);
    const opened = session(t, { sdk, env: env(100), ...options });
    await opened.open({ cwd: directory, ...params });
    assert.equal(opened.phase, 'running');
    assert.equal(launches[0].reconnects, undefined);
  }
  assert.equal(asked, 0);
});

test('a probe of a borrowed or packaged session, its servers never checked, is given no input: a prompt and a steer are refused', async t => {
  const stdio = [{ name: 'coda', command: '/node', args: [] }];
  const prompt = [{ type: 'text', text: 'hi' }];
  for (const [options, params] of [
    [{ borrowed: borrowed(await scratch(t)) }, { _meta: { coda: { probe: true, friendMcpNames: ['coda'] } } }],
    [{ env: { ...env(100), CODA_AGENT_POLICY: 'packaged' }, environment: value => ({ ...value }) }, { mcpServers: stdio, _meta: { coda: { probe: true } } }],
  ]) {
    const { sdk, launches } = planned([query => listed(query, { coda: 'failed', controller: 'failed' })]);
    const opened = session(t, { sdk, env: env(100), ...options });
    await opened.open({ cwd: await scratch(t), ...params });
    assert.ok(opened.sessionId);
    const refused = error => error.code === -32600 && error.data?._meta?.coda?.failure?.kind !== 'service_unavailable';
    await assert.rejects(opened.prompt({ sessionId: opened.sessionId, prompt }), refused);
    assert.throws(() => opened.steer({ sessionId: opened.sessionId, prompt }), refused);
    await delay(50);
    assert.deepEqual(launches[0].received, []);
  }
});

// An isolated session whose queries take `plans`, opened.
async function resting(t, plans) {
  const directory = await scratch(t), { sdk, launches } = planned(plans);
  let ends = 0;
  const opened = session(t, { sdk, env: env(400), onEnded: () => ends++,
    borrowed: borrowed(directory, { isolated: { signal: new AbortController().signal } }) });
  await opened.open({ cwd: directory, ...friendMcp });
  return { opened, launches, ends: () => ends, turn: text => opened.prompt({ prompt: [{ type: 'text', text }] }) };
}
const notUp = answer => assert.rejects(answer, error => assert.deepEqual(error.data, unavailableAtTurn) === undefined);

test('waking an isolated session connects its servers first, and one not up in time refuses the input and sleeps again', async t => {
  const { opened, launches, ends, turn } = await resting(t, [undefined,
    query => listed(query, { coda: query.reconnects?.includes('coda') ? 'connected' : 'failed' }),
    query => listed(query, { coda: 'failed', controller: 'pending' })]);
  // Its CLI exits while nothing runs.
  const exits = query => { query.close(); return until(() => opened.phase === 'sleeping'); };
  assert.equal((await turn('first')).stopReason, 'end_turn');
  await exits(launches[0]);
  // Failed at first, connected again: the turn runs.
  assert.equal((await turn('second')).stopReason, 'end_turn');
  assert.deepEqual(launches[1].reconnects, ['coda']);
  await exits(launches[1]);
  // Never up: nothing is sent, the input is not accepted, and the session sleeps to be woken again.
  await notUp(turn('third'));
  await until(() => opened.phase === 'sleeping');
  assert.equal(launches[2].received.length, 0);
  assert.equal(launches[2].closed, true);
  assert.equal(ends(), 0);
  assert.equal((await turn('fourth')).stopReason, 'end_turn');
  assert.equal(launches.length, 4);
});

test('a later turn in the same isolated CLI connects every server anew first, whatever it says of them, and one not up refuses the input', async t => {
  // As Claude Code does: a server it met before is said connected, though it is gone, until it is connected again.
  let down = false;
  const { opened, launches, ends, turn } = await resting(t, [query => listed(query, { coda: down && query.reconnects?.length ? 'failed' : 'connected' })]);
  const [query] = launches;
  assert.equal((await turn('first')).stopReason, 'end_turn');
  query.reconnects = [];
  assert.equal((await turn('second')).stopReason, 'end_turn');
  assert.deepEqual(query.reconnects.sort(), servers(query).sort());
  assert.equal(launches.length, 1);
  query.reconnects = [];
  down = true;
  await notUp(turn('third'));
  assert.equal(query.received.length, 2);
  assert.ok(query.reconnects.length > servers(query).length);
  // Sent again once they are back, it runs.
  assert.equal((await turn('third')).stopReason, 'end_turn');
  assert.equal(launches.length, 2);
  assert.equal(launches[1].options.resume, opened.sessionId);
  assert.equal(ends(), 0);
});

test('a call a background task has under way is left alone by the next input, and no server it cannot check holds that one up', async t => {
  const { opened, launches, ends, turn } = await resting(t, [undefined]), [query] = launches;
  assert.equal((await turn('first')).stopReason, 'end_turn');
  query.system('task_started', { task_id: 'call', task_type: 'mcp_task', is_backgrounded: true });
  await until(() => opened.waits.pending);
  // As Claude Code does: a server connected anew cuts off the calls under way to it.
  const call = Promise.withResolvers(), reconnect = query.reconnectMcpServer;
  query.reconnectMcpServer = async name => { call.reject(new Error('MCP server connection closed before the tool call was answered')); return reconnect.call(query, name); };
  query.reconnects = [];
  query.mcpStatus = async () => listed(query, { coda: 'failed' });
  assert.equal((await turn('second')).stopReason, 'end_turn');
  assert.deepEqual(query.reconnects, []);
  call.resolve('answered');
  assert.equal(await call.promise, 'answered');
  // With it done, they are connected anew before the next again.
  query.mcpStatus = null;
  query.system('task_notification', { task_id: 'call', status: 'completed' });
  query.system('session_state_changed', { state: 'idle' });
  await until(() => !opened.waits.pending);
  assert.equal((await turn('third')).stopReason, 'end_turn');
  assert.deepEqual(query.reconnects.sort(), servers(query).sort());
  assert.equal(launches.length, 1);
  assert.equal(ends(), 0);
});

test('checking the servers before each turn leaves nothing on what lasts as long as the query or the session', async t => {
  const { opened, launches, turn } = await resting(t, [undefined]);
  const lasting = [opened.queryEnded, opened.lifetime.signal, opened.borrowed.isolated.signal];
  let hung = 0;
  const { pump } = opened, then = pump.then;
  pump.then = function (...args) { hung++; return then.apply(this, args); };
  const left = () => lasting.map(signal => getEventListeners(signal, 'abort').length);
  const before = left();
  for (let i = 0; i < 20; i++) assert.equal((await turn(`turn ${i}`)).stopReason, 'end_turn');
  assert.deepEqual(left(), before);
  assert.equal(hung, 0);
  assert.equal(launches.length, 1);
});

test('an isolated CLI that no longer answers as its servers are asked of is replaced, and the input runs', async t => {
  const { launches, ends, turn } = await resting(t, [undefined]);
  assert.equal((await turn('first')).stopReason, 'end_turn');
  launches[0].mcpServerStatus = launches[0].reconnectMcpServer = async () => { throw new Error('Query closed before response received'); };
  assert.equal((await turn('second')).stopReason, 'end_turn');
  assert.equal(launches[0].received.length, 1);
  assert.equal(launches.length, 2);
  assert.equal(ends(), 0);
});

// A packaged session opened on Claude's own models, with a model service's to move to; its queries take `plans`.
async function movable(t, plans, budget = 400) {
  const provider = createServer((request, response) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }] })); });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));
  t.after(() => provider.close());
  const provided = { 'deepseek/anthropic': { plugin: 'deepseek', title: 'DeepSeek', api: 'anthropic-messages', url: `http://127.0.0.1:${provider.address().port}` } };
  const directory = await scratch(t);
  const { sdk, launches } = planned(plans);
  const opened = session(t, { sdk, environment: value => ({ ...value }), env: { ...env(budget), CODA_AGENT_POLICY: 'packaged', CODA_PLUGIN_STATE: directory,
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'claude.modelProviders': Object.keys(provided) }), CODA_MODEL_PROVIDERS: JSON.stringify(provided) } });
  await opened.open({ cwd: directory, mcpServers: [{ name: 'coda', command: '/node', args: [] }] });
  return { opened, launches, turn: text => opened.prompt({ prompt: [{ type: 'text', text }] }) };
}

test('moving a packaged session to another service\'s model connects its servers first, and refuses the input when they are not', async t => {
  const { opened, launches, turn } = await movable(t, [undefined,
    query => listed(query, { coda: query.reconnects?.includes('coda') ? 'connected' : 'failed' }),
    query => listed(query, { coda: 'pending' })]);
  await opened.configure('model', 'deepseek/anthropic/deepseek-chat');
  assert.equal((await turn('moved')).stopReason, 'end_turn');
  assert.equal(launches[1].options.model, 'deepseek-chat');
  assert.deepEqual(launches[1].reconnects, ['coda']);
  await opened.configure('model', 'other-model');
  await assert.rejects(turn('never sent'), error => assert.deepEqual(error.data, unavailableAtTurn) === undefined);
  assert.equal(launches[2].received.length, 0);
  assert.equal(launches[2].closed, true);
});

test('a prompt that comes while the session moves to another model waits for its servers as the first does', async t => {
  for (const up of [true, false]) {
    // `asked`: the new query has started and its servers are asked of; `held`: what it says of them.
    const asked = Promise.withResolvers(), held = Promise.withResolvers();
    const { opened, launches, turn } = await movable(t, [undefined, query => { asked.resolve(); return held.promise.then(() => listed(query)); }],
      up ? 10_000 : 400);
    const sent = [], send = opened.sendPrompt.bind(opened);
    opened.sendPrompt = input => { sent.push(input.said); return send(input); };
    await opened.configure('model', 'deepseek/anthropic/deepseek-chat');
    const refusedAsUnavailable = answer => assert.rejects(answer, error => assert.deepEqual(error.data, unavailableAtTurn) === undefined);
    const first = turn('first'), firstRefused = up ? null : refusedAsUnavailable(first);
    await asked.promise;
    // A prompt goes as far as it can at once: past the gate it would have been sent by now.
    const second = turn('second'), secondRefused = up ? null : refusedAsUnavailable(second);
    assert.deepEqual(sent, []);
    if (up) {
      held.resolve();
      assert.deepEqual((await Promise.all([first, second])).map(answer => answer.stopReason), ['end_turn', 'end_turn']);
      assert.deepEqual(sent.sort(), ['first', 'second']);
    } else {
      // Never up: both are refused as not accepted, and neither was given to the query.
      await Promise.all([firstRefused, secondRefused]);
      assert.deepEqual(sent, []);
      assert.equal(launches[1].received.length, 0);
    }
    assert.equal(launches.length, 2);
  }
});

test('a refusal the loopback meets while a reconnection hangs past the deadline is still the refusal, of any server required', async t => {
  // The refused server is the one reconnected, or one connected before that the controller refuses meanwhile.
  for (const refused of ['coda', 'controller']) {
    const directory = await scratch(t);
    const trouble = new Map();
    const { sdk } = planned([query => {
      query.reconnectMcpServer = () => { trouble.set(refused, 'refused'); return new Promise(() => {}); };
      return listed(query, { coda: 'failed' });
    }]);
    const opened = session(t, { sdk, env: env(300), borrowed: borrowed(directory, { trouble }) });
    await assert.rejects(opened.open({ cwd: directory, ...friendMcp }), error =>
      error.message === `主控拒绝了 MCP 服务 ${refused}` && error.data === undefined);
  }
});

test('servers all connected are ready whatever is known of them, and nothing waits on what the loopback tells', async t => {
  const directory = await scratch(t);
  // Connected: a refusal met before, and a loopback that never tells (or cannot), change nothing.
  for (const watchTrouble of [() => new Promise(() => {}), async () => { throw new Error('回环不可达'); }]) {
    const connected = session(t, { sdk: planned([]).sdk, env: env(5000),
      borrowed: borrowed(await scratch(t), { trouble: new Map([['coda', 'refused']]), watchTrouble }) });
    await connected.open({ cwd: directory, ...friendMcp });
    assert.equal(connected.phase, 'running');
  }
  // A failed one is connected again once the loopback has told what it met first, or cannot tell.
  const { sdk } = planned([query => listed(query, query.reconnects ? {} : { coda: 'failed' })]);
  const opened = session(t, { sdk, env: env(5000), borrowed: borrowed(await scratch(t),
    { trouble: new Map([['coda', 'unavailable'], ['controller', 'unavailable']]), watchTrouble: async () => { throw new Error('回环不可达'); } }) });
  await opened.open({ cwd: directory, ...friendMcp });
  assert.equal(opened.phase, 'running');
});

// The isolated runtime as the Core entry runs it, its loopback in front of the controller (`forward`).
async function isolated(t, forward, plans = []) {
  const directory = await scratch(t);
  const stop = new AbortController();
  const { sdk, launches } = planned(plans);
  globalThis.claudeSdk = sdk;
  const native = await openIsolated({ directory, signal: stop.signal, stop, forward }, directory);
  t.after(async () => { stop.abort(); await native.done; });
  const answers = (async function* () { for await (const message of native.output) yield message; })();
  const request = async (method, params) => {
    await native.send({ jsonrpc: '2.0', id: method, method, params });
    for (;;) { const { value } = await answers.next(); if (value.id === method && !value.method) return value; }
  };
  return { directory, launches, request };
}
const post = (url, body, headers = {}) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
const ok = (id, result) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, result }) });

test('the loopback tries the controller again for a server\'s start and its tool list, and never for a tool call', async t => {
  process.env.CODA_MCP_RETRY_BUDGET_MS = '3000';
  t.after(() => { delete process.env.CODA_MCP_RETRY_BUDGET_MS; });
  const calls = [];
  const { launches, request } = await isolated(t, async ({ server, method: verb, body }) => {
    const method = verb === 'POST' ? JSON.parse(body).method : verb;
    calls.push(`${server ?? 'controller'} ${method}`);
    const tries = calls.filter(call => call === calls.at(-1)).length;
    if (method === 'initialize') return tries < 3 ? { status: 503, body: 'down' } : ok(1, { protocolVersion: '2025-06-18' });
    if (method === 'tools/list') { if (tries < 2) throw new Error('ECONNRESET'); return ok(2, { tools: [] }); }
    return { status: 503, body: 'down' };
  });
  assert.equal((await request('session/new', { cwd: '/project', ...friendMcp })).error, undefined);
  const url = JSON.parse(readFileSync(launches[0].options.extraArgs['mcp-config'], 'utf8')).mcpServers.coda.url;
  const started = await post(url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(started.status, 200);
  assert.equal((await started.json()).result.protocolVersion, '2025-06-18');
  assert.deepEqual((await (await post(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json()).result, { tools: [] });
  const call = await post(url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run' } });
  assert.equal(call.status, 503);
  assert.equal(await call.text(), 'down');
  assert.equal((await fetch(url)).status, 503);
  assert.equal((await fetch(url, { method: 'DELETE' })).status, 503);
  assert.deepEqual(calls, ['coda initialize', 'coda initialize', 'coda initialize', 'coda tools/list', 'coda tools/list', 'coda tools/call', 'coda GET', 'coda DELETE']);
});

test('the loopback tells a controller refusal from a passing unavailability, and so does the opening it was for', async t => {
  t.after(() => { delete process.env.CODA_MCP_RETRY_BUDGET_MS; });
  for (const [answer, check] of [
    [{ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: '无权使用' } }) },
      error => /主控拒绝了 MCP 服务 coda/.test(error.message) && error.data === undefined],
    [{ status: 503, body: 'down' }, error => /coda（主控暂不可用）/.test(error.message) && assert.deepEqual(error.data, unavailableAtOpening) === undefined],
  ]) {
    let tries = 0, told;
    // The session waits for its servers longer than the loopback tries the controller for their start.
    process.env.CODA_MCP_RETRY_BUDGET_MS = '2000';
    // As Claude Code starts the server before the session is initialized: what the loopback answered it is the server's status.
    const { request } = await isolated(t, async () => { tries++; return answer; }, [query => {
      told ??= post(JSON.parse(readFileSync(query.options.extraArgs['mcp-config'], 'utf8')).mcpServers.coda.url,
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }).then(response => response.status);
      return told.then(() => listed(query, { coda: 'failed' }));
    }]);
    process.env.CODA_MCP_RETRY_BUDGET_MS = '300';
    const { error } = await request('session/new', { cwd: '/project', ...friendMcp });
    assert.ok(check(error), JSON.stringify(error));
    assert.equal(await told, answer.status);
    assert.ok(answer.status === 200 ? tries === 1 : tries > 1);
  }
});

// A Friends stream's session whose entry runs in a process of its own (fixture-sdk-refused.mjs, `mode`), opened: its answer, and
// how many requests reached the controller, which answers each with `answer` (by default it refuses them, -32601).
async function friendStream(t, mode, answer = id => ({ status: 200, headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601, message: '无权使用' } }) })) {
  const state = await scratch(t);
  globalThis.claudeSdk = fixtureSdk();
  const runtimeProtocol = { name: 'coda/agent-runtime@1', streams: {}, operations: {} };
  const manifest = JSON.parse(readFileSync(new URL('../../../plugins/claude/package.json', import.meta.url)));
  let asked = 0;
  const host = createMockCoda({ plugin: { id: 'claude', state, protocols: [runtimeProtocol, ...manifest.contributes.protocols] },
    async openStream(_bridge, _name, { body }) {
      asked++;
      return Response.json(answer(JSON.parse(JSON.parse(body).body).id ?? null));
    } });
  host.coda.isolated = { async stop() {} };
  const children = [];
  host.coda.spawn = (command, args, { cwd, env }) => {
    const child = spawn(command, args, { cwd, stdio: 'pipe', env: { ...process.env, CODA_AGENT_POLICY: undefined, CODA_PLUGIN_STATE: state,
      CODA_MCP_RETRY_BUDGET_MS: '1000', CODA_TEST_REFUSE: mode,
      ...substituted({ '@anthropic-ai/claude-agent-sdk': fileURLToPath(new URL('./fixture-sdk-refused.mjs', import.meta.url)) }), ...env } });
    children.push(child);
    return Object.assign(child, { exited: once(child, 'exit').then(([code]) => ({ code })) });
  };
  const runtime = await activate(host.coda);
  t.after(async () => {
    await deactivate();
    for (const child of children) child.kill();
    await Promise.all(children.map(child => child.exited));
    host.close();
  });
  const ref = { kind: 'claude/friend-runtime@1', id: runtime }, caller = { machine: TEST_OWNER, plugin: 'friends' };
  const connection = randomUUID();
  const opened = await host.stream(ref, 'session', new Request('http://runtime/?' + new URLSearchParams({
    connection, grant: randomUUID(), participant: randomUUID(), bridge: randomUUID() })), { caller });
  const output = readFrames(opened.body);
  assert.deepEqual((await output.next()).value, { ready: true });
  const sent = await host.stream(ref, 'session', new Request('http://runtime/?' + new URLSearchParams({ connection }), { method: 'POST', duplex: 'half',
    body: writeFrames([{ jsonrpc: '2.0', id: 'open', method: 'session/new', params: { cwd: '/project', ...friendMcp } }]) }), { caller });
  assert.equal(sent.status, 204);
  for (;;) {
    const { value } = await output.next();
    if (value.id === 'open' && !value.method) { await output.return(); return { error: value.error, asked }; }
  }
}
const refusedOpening = error => {
  assert.equal(error.message, '主控拒绝了 MCP 服务 coda');
  assert.equal(error.data, undefined);
};

test('a Friends stream\'s entry, in a process of its own, takes a controller refusal its launcher meets while a reconnection hangs as the refusal', { timeout: 30_000 }, async t => {
  const { error, asked } = await friendStream(t, 'reconnect');
  refusedOpening(error);
  assert.equal(asked, 1);
});

test('a Friends stream\'s entry never connects again a server its launcher met refused before it was first told', { timeout: 30_000 }, async t => {
  const { error, asked } = await friendStream(t, 'start');
  refusedOpening(error);
  // The start alone: no reconnection asked the controller again.
  assert.equal(asked, 1);
});

test('a Friends stream\'s launcher answers as the refusal it met what its entry, never told, took for servers not up', { timeout: 30_000 }, async t => {
  const { error, asked } = await friendStream(t, 'blind');
  refusedOpening(error);
  assert.equal(asked, 1);
  // With no refusal met, the entry's unavailability is answered as it is.
  const unavailable = await friendStream(t, 'blind', () => ({ status: 503, body: 'down' }));
  assert.match(unavailable.error.message, /^Claude 的 MCP 服务未能就绪：coda/);
  assert.deepEqual(unavailable.error.data, unavailableAtOpening);
});

for (const woken of [true, false]) test(`${woken ? 'a woken isolated session' : 'an isolated session in the same CLI'} whose servers need a sign-in, are disabled or are refused by the controller answers the prompt with why before its link ends`, async t => {
  for (const [title, plan, message] of [
    ['needs-auth', query => listed(query, { coda: 'needs-auth' }), 'MCP 服务 coda 需要登录授权'],
    ['disabled', query => listed(query, { coda: 'disabled' }), 'MCP 服务 coda 已被停用'],
    // The controller refuses the server's start (-32601) as Claude Code makes it: the loopback has met the refusal.
    ['refused', async query => {
      await post(JSON.parse(readFileSync(query.options.extraArgs['mcp-config'], 'utf8')).mcpServers.coda.url,
        { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      return listed(query, { coda: 'failed' });
    }, '主控拒绝了 MCP 服务 coda'],
  ]) {
    const directory = await scratch(t);
    const stop = new AbortController();
    let first = !woken;
    const { sdk, launches } = planned(woken ? [undefined, plan] : [query => first ? listed(query) : plan(query)]);
    globalThis.claudeSdk = sdk;
    const native = await openIsolated({ directory, signal: stop.signal, stop,
      forward: async () => ({ status: 200, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: '无权使用' } }) }) }, directory);
    t.after(async () => { stop.abort(); await native.done; });
    // Each answer is given out as the Core entry does: read, then told as emitted.
    const request = async (id, method, params) => {
      await native.send({ jsonrpc: '2.0', id, method, params });
      for (;;) {
        const { value, done } = await native.output.next();
        assert.equal(done, false, `${title}: the link ended before ${id} was answered`);
        native.emitted(value);
        if (value.id === id && !value.method) return value;
      }
    };
    const { result: { sessionId } } = await request('open', 'session/new', { cwd: '/project', ...friendMcp });
    assert.equal((await request('first', 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'first' }] })).result.stopReason, 'end_turn');
    first = false;
    if (woken) launches[0].close();
    const { error } = await request('next', 'session/prompt', { sessionId, prompt: [{ type: 'text', text: 'second' }] });
    assert.equal(error.message, message, title);
    assert.notEqual(error.data?._meta?.coda?.failure?.kind, 'service_unavailable', title);
    assert.equal(launches.length, woken ? 2 : 1);
    assert.equal(launches.at(-1).received.length, woken ? 0 : 1);
    // The link then ends of itself.
    for (;;) if ((await native.output.next()).done) break;
    assert.equal(stop.signal.aborted, true);
    await native.done;
  }
});

test('an explicit empty negotiation neither probes nor grants the root', async t => {
  const { launches, request } = await isolated(t, () => assert.fail('unexpected root probe'));
  assert.equal((await request('session/new', { cwd: '/project', _meta: { coda: { friendMcpNames: [] } } })).error, undefined);
  assert.deepEqual(servers(launches[0]), []);
  const { tools, allowedTools, canUseTool } = launches[0].options;
  assert.deepEqual([tools, allowedTools], [[], []]);
  assert.equal((await canUseTool('mcp__controller__workspace__bash', {}, {})).behavior, 'deny');
});

for (const status of ['empty', 'refused', 'malformed', 'paged']) test(`legacy workspace discovery: ${status}`, async t => {
  const { launches, request } = await isolated(t, ({ body }) => {
    const { id, method, params } = JSON.parse(body);
    if (method === 'initialize') return ok(id, { protocolVersion: '2025-03-26' });
    if (!id) return { status: 202, body: '' };
    if (status === 'refused') return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32601 } }) };
    if (status === 'malformed') return ok(id, {});
    if (status === 'paged') return ok(id, params.cursor ? { tools: [{ name: 'workspace__bash' }] } : { tools: [], nextCursor: 'more' });
    return ok(id, { tools: [] });
  });
  const { error } = await request('session/new', { cwd: '/project' });
  if (status === 'malformed') return assert.deepEqual(error.data, unavailableAtOpening);
  assert.equal(error, undefined);
  assert.deepEqual(servers(launches[0]), status === 'paged' ? ['controller'] : []);
});

// The default budgets, waited out on a clock of the test's own: every `AbortSignal.timeout` ends as `elapse` reaches it, and
// `CODA_MCP_RETRY_BUDGET_MS` is unset, or `budget`. The global timers stay real: fetch keeps handles to them across tests.
function clock(t, budget) {
  const set = process.env.CODA_MCP_RETRY_BUDGET_MS;
  if (budget === undefined) delete process.env.CODA_MCP_RETRY_BUDGET_MS; else process.env.CODA_MCP_RETRY_BUDGET_MS = budget;
  t.after(() => { if (set === undefined) delete process.env.CODA_MCP_RETRY_BUDGET_MS; else process.env.CODA_MCP_RETRY_BUDGET_MS = set; });
  const deadlines = [];
  let now = 0;
  t.mock.method(AbortSignal, 'timeout', ms => {
    const over = new AbortController();
    deadlines.push({ at: now + ms, over });
    return over.signal;
  });
  return { get now() { return now; },
    // On by `ms`, then a moment of real time for what that ends to be over.
    async elapse(ms) {
      now += ms;
      for (const { at, over } of deadlines) if (at <= now) over.abort(new DOMException('timeout', 'TimeoutError'));
      await delay(50);
    },
  };
}
// The controller, as the loopback or a handshake asks it: each request is held until the test answers it (`answer`) or its
// deadline ends it (`signal`).
function held() {
  const requests = [];
  return { requests, forward: ({ server, body }, signal) => new Promise((resolve, reject) => {
    const { id, method } = JSON.parse(body);
    requests.push({ server, method, signal, answer: result => resolve(id === undefined ? { status: 202, body: '' } : ok(id, result)) });
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }) };
}
function watched(promise) {
  const state = { settled: false };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return Object.assign(promise, { state });
}

// Opening a borrowed session whose server is connected from `up` (ms) on.
async function waited(t, { budget, up = Infinity }) {
  const directory = await scratch(t);
  const time = clock(t, budget);
  let asked = 0;
  const { sdk } = planned([query => { asked++; return listed(query, { coda: time.now >= up ? 'connected' : 'pending' }); }]);
  const opened = session(t, { sdk, env: { ...process.env, CODA_AGENT_POLICY: undefined }, borrowed: borrowed(directory) });
  const opening = watched(opened.open({ cwd: directory, ...friendMcp }));
  await until(() => asked);
  return { time, opening };
}

test('by default a restricted session waits 30 seconds for its servers, and CODA_MCP_RETRY_BUDGET_MS sets it otherwise', async t => {
  for (const [name, budget, up, wait] of [['up late', undefined, 29_000, 30_000], ['never up', undefined, Infinity, 30_000], ['set', '2000', Infinity, 2000]]) {
    await t.test(name, async t => {
      const { time, opening } = await waited(t, { budget, up });
      await time.elapse(wait - 1);
      if (up < wait) return assert.ok((await opening).sessionId);
      assert.equal(opening.state.settled, false);
      await time.elapse(1);
      await assert.rejects(opening, error => assert.deepEqual(error.data, unavailableAtOpening) === undefined);
    });
  }
});

test('by default the loopback gives a server\'s start 15 seconds, and CODA_MCP_RETRY_BUDGET_MS sets it otherwise', async t => {
  for (const [name, budget, took, wait] of [['6s answer', undefined, 6000, 15_000], ['16s answer', undefined, 16_000, 15_000], ['set', '1000', 6000, 1000]]) {
    await t.test(name, async t => {
      const time = clock(t, budget), controller = held();
      const { launches, request } = await isolated(t, controller.forward);
      assert.equal((await request('session/new', { cwd: '/project', ...friendMcp })).error, undefined);
      const url = JSON.parse(readFileSync(launches[0].options.extraArgs['mcp-config'], 'utf8')).mcpServers.coda.url;
      const started = post(url, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
      await until(() => controller.requests.length);
      const [sent] = controller.requests;
      await time.elapse(Math.min(took, wait - 1));
      assert.equal(sent.signal.aborted, false);
      if (took < wait) {
        sent.answer({ protocolVersion: '2025-06-18' });
        assert.equal((await started).status, 200);
      } else {
        await time.elapse(1);
        assert.equal(sent.signal.aborted, true);
        assert.equal((await started).status, 502);
      }
      assert.equal(controller.requests.length, 1);
    });
  }
});

test('by default a provider\'s handshake is given 15 seconds, and CODA_MCP_RETRY_BUDGET_MS sets it otherwise', async t => {
  for (const [name, budget, took, wait] of [['6s answer', undefined, 6000, 15_000], ['16s answer', undefined, 16_000, 15_000], ['set', '1000', 6000, 1000]]) {
    await t.test(name, async t => {
      const time = clock(t, budget), controller = held();
      const { launches, request } = await isolated(t, controller.forward);
      await request('initialize', { protocolVersion: 1, _meta: { coda: { providerMcpNames: ['coda.workspace-files'] } } });
      const opening = request('session/new', { cwd: '/project', ...friendMcp });
      await until(() => controller.requests.length);
      const [sent] = controller.requests;
      await time.elapse(Math.min(took, wait - 1));
      assert.equal(sent.signal.aborted, false);
      if (took < wait) sent.answer({ _meta: { coda: { projectEnvironment: { machineName: 'build-box' } } } });
      else await time.elapse(1);
      assert.equal(sent.signal.aborted, took >= wait);
      assert.equal((await opening).error, undefined);
      // Told of the project machine only if the handshake came in time.
      assert.equal(launches[0].options.systemPrompt.append.includes('build-box'), took < wait);
    });
  }
});

test('by default the workspace is looked for within 30 seconds, and CODA_MCP_RETRY_BUDGET_MS sets it otherwise', async t => {
  // Its three requests (`initialize`, `notifications/initialized`, `tools/list`), each answered `took` after it comes.
  for (const [name, budget, took, wait] of [['three 9s answers', undefined, 9000, 30_000], ['three 11s answers', undefined, 11_000, 30_000], ['set', '2000', 900, 2000]]) {
    await t.test(name, async t => {
      const time = clock(t, budget), controller = held();
      const { request } = await isolated(t, controller.forward);
      const opening = watched(request('session/new', { cwd: '/project' }));
      for (let i = 0; i < 3 && took * (i + 1) <= wait; i++) {
        await until(() => controller.requests.length > i);
        await time.elapse(took);
        assert.equal(controller.requests[i].signal.aborted, false);
        controller.requests[i].answer({ protocolVersion: '2025-03-26', tools: [] });
      }
      if (took * 3 <= wait) return assert.equal((await opening).error, undefined);
      await until(() => controller.requests.length === Math.floor(wait / took) + 1);
      await time.elapse(wait - 1 - time.now);
      assert.equal(opening.state.settled, false);
      await time.elapse(1);
      assert.deepEqual((await opening).error.data, unavailableAtOpening);
    });
  }
});

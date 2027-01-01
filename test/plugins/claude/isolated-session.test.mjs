import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { dropToken, sdkEnvironment, storeToken } from '../../../plugins/claude/agent/auth.mjs';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { SessionTitle } from '../../../plugins/claude/agent/titles.mjs';
import { fixtureSdk } from './fixture-sdk.mjs';

async function until(t, condition) {
  while (!condition()) await delay(5, undefined, { signal: t.signal });
}

const gone = child => assert.throws(() => process.kill(child.pid, 0), { code: 'ESRCH' });
const messages = text => ({ prompt: [{ type: 'text', text }] });

// An isolated session whose every query has a process of its own, slow to exit; `login`: the lender's own login as it is now;
// `now`: its clock; `offered`: the MCP names the borrower offers, null for a borrower that names none, whose controller at `probed`
// is then asked for its tools.
async function isolatedSession(t, { login, now, offered = ['coda'], probed } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'claude-isolated-session-'));
  const fixture = fixtureSdk(), launches = [], notifications = [], ends = [];
  const c = { directory, launches, notifications, ends, holdStart: null, command: process.execPath };
  const sdk = { ...fixture, query(input) {
    const query = fixture.query(input);
    const child = input.options.spawnClaudeCodeProcess({ command: c.command,
      args: ['-e', "process.stdin.on('end', () => setTimeout(() => {}, 40)).resume()"], cwd: directory, env: process.env });
    child.on('error', error => c.holdStart.reject(error));
    const close = query.close.bind(query);
    query.close = () => { close(); child.stdin.end(); };
    if (input.options.resume) {
      query.emit({ type: 'assistant', message: { id: 'stale', content: [{ type: 'text', text: 'stale' }] } });
      query.system('init', { model: 'stale', permissionMode: 'bypassPermissions' });
    }
    const { holdStart } = c;
    if (holdStart) query.initializationResult = () => holdStart.promise;
    launches.push({ query, child });
    return query;
  } };
  c.session = new ClaudeSession({ sdk, now, onEnded: error => ends.push(error),
    borrowed: { directory, login, probeRoot: !!probed, server: { type: 'http', url: probed ?? 'http://127.0.0.1:9/token' }, isolated: { signal: new AbortController().signal } } });
  t.after(async () => { await c.session.close(); await rm(directory, { force: true, recursive: true }); });
  c.session.client = { notify: async (method, params) => notifications.push({ method, params }) };
  c.sessionId = (await c.session.open({ cwd: '/project', ...(offered && { _meta: { coda: { friendMcpNames: offered } } }) })).sessionId;
  c.turn = text => c.session.prompt(messages(text));
  return c;
}

test('an isolated session keeps one CLI from turn to turn, as it is set now, until it closes', { timeout: 5000 }, async t => {
  let hours = 0;
  const { session, sessionId, launches, turn, ends } = await isolatedSession(t, { now: () => hours * 3600_000 });
  const [{ query, child }] = launches;
  assert.equal(query.options.sessionId, sessionId);
  assert.equal(query.options.resume, undefined);
  const active = turn('manual');
  await until(t, () => query.inputId);
  const queued = turn('must never be sent');
  query.emit({ type: 'result', subtype: 'success', user_message_uuids: ['old'] });
  await delay(10);
  session.cancel({ sessionId });
  assert.deepEqual(await queued, { stopReason: 'cancelled' });
  assert.equal(query.received.length, 1);
  assert.equal(query.interrupts.length, 1);
  query.emit({ type: 'result', subtype: 'success', stop_reason: 'interrupt', user_message_uuids: [query.inputId] });
  assert.equal((await active).stopReason, 'cancelled');
  query.system('session_state_changed', { state: 'idle' });

  assert.equal((await turn('one')).stopReason, 'end_turn');
  await until(t, () => session.sessionState({ sessionId }).execution === 'idle');
  await assert.rejects(session.configure('mode', 'default'), { code: -32602 });
  await session.configure('model', 'fixture-model-v1[1m]');
  await session.configure('effort', 'high');
  await session.configure('ultracode', true);
  // Not run by Nocturne, it has no limit to come up to.
  hours = 100;
  assert.equal((await turn('two')).stopReason, 'end_turn');
  assert.deepEqual([query.model, query.effort, query.ultracode], ['fixture-model-v1[1m]', 'high', true]);
  assert.deepEqual(query.entries.flatMap(({ type, text }) => type === 'user' ? [text] : []), ['manual', 'one', 'two']);
  assert.equal(launches.length, 1);
  process.kill(child.pid, 0);
  await session.close();
  gone(child);
  assert.deepEqual(ends, []);
});

test('what an isolated session holds of a turn does not add up over many in one CLI, nor go into the next', { timeout: 10_000 }, async t => {
  const { session, launches, turn, notifications } = await isolatedSession(t);
  const [{ query }] = launches;
  const held = () => Object.fromEntries(['streams', 'streamed', 'early', 'prompts', 'steering', 'withdrawals', 'pendingInputs', 'returned', 'turnModels', 'titleWaits']
    .map(name => [name, session[name].size ?? session[name].length]));
  const usages = [];
  async function round(i) {
    const answered = turn('manual');
    await until(t, () => query.received.length === i + 1 && query.inputId === query.received[i].uuid);
    const message = `message-${i}`, call = `call-${i}`;
    query.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: message } } });
    query.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
    query.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `said ${i}` } } });
    query.emit({ type: 'assistant', message: { id: message, content: [{ type: 'text', text: `said ${i}` }, { type: 'tool_use', id: call, name: 'Bash', input: { command: 'true' } }] } });
    query.emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: call, content: 'ok' }] } });
    query.emit({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', user_message_uuids: [query.inputId],
      usage: { input_tokens: 10 }, modelUsage: { 'fixture-model': { inputTokens: 10 * (i + 1), contextWindow: 1000 } }, total_cost_usd: 0 });
    query.system('session_state_changed', { state: 'idle' });
    const { stopReason, usage } = await answered;
    assert.equal(stopReason, 'end_turn');
    usages.push(usage);
    return held();
  }
  for (let i = 0; i < 70; i++) await round(i);
  const settled = await round(70);
  for (let i = 71; i < 150; i++) assert.deepEqual(await round(i), settled);
  assert.ok(settled.streamed <= 64);
  assert.deepEqual([settled.streams, settled.prompts, settled.pendingInputs, settled.withdrawals, settled.titleWaits], [settled.streams, 0, 0, 0, 0]);
  assert.ok(settled.streams <= 1);
  // Each turn is told its own usage and its own text once.
  for (const usage of usages) assert.deepEqual(usage, usages[0]);
  const said = notifications.map(({ params }) => params.update).filter(update => update?.sessionUpdate === 'agent_message_chunk').map(update => update.content.text);
  assert.deepEqual(said, Array.from({ length: 150 }, (_, i) => `said ${i}`));
  assert.equal(launches.length, 1);
});

test('an isolated CLI that exits at rest is replaced for the next input, going on from its history as the session is set', { timeout: 5000 }, async t => {
  const c = await isolatedSession(t);
  const { session, sessionId, launches, turn, notifications, ends } = c;
  const first = launches[0], configPath = first.query.options.extraArgs['mcp-config'], config = await readFile(configPath, 'utf8');
  // Its CLI gone as from outside: nothing asked it.
  const exits = async ({ query, child }) => { query.close(); await until(t, () => session.phase === 'sleeping'); return child; };
  assert.equal((await turn('one')).stopReason, 'end_turn');
  await exits(first);
  assert.deepEqual(ends, []);
  session.cancel({ sessionId });
  assert.equal(session.sessionState({ sessionId }).execution, 'idle');
  await assert.rejects(session.configure('mode', 'default'), { code: -32602 });
  await session.configure('mode', 'dontAsk');
  await session.configure('model', 'fixture-model-v1[1m]');
  await session.configure('effort', 'high');
  await session.configure('ultracode', true);
  assert.equal(launches.length, 1);

  c.holdStart = Promise.withResolvers();
  const cancelled = turn('cancel during startup');
  await until(t, () => launches.length === 2);
  gone(first.child);
  session.cancel({ sessionId });
  assert.deepEqual(await cancelled, { stopReason: 'cancelled' });
  await until(t, () => session.phase === 'sleeping');
  assert.equal(launches[1].query.received.length, 0);
  gone(launches[1].child);
  c.holdStart = null;

  assert.equal((await turn('resume')).stopReason, 'end_turn');
  const resumed = launches[2].query;
  assert.equal(resumed.options.resume, sessionId);
  assert.equal(resumed.options.cwd, first.query.options.cwd);
  assert.deepEqual(resumed.options.systemPrompt, first.query.options.systemPrompt);
  assert.equal(resumed.options.extraArgs['mcp-config'], configPath);
  assert.equal(await readFile(configPath, 'utf8'), config);
  assert.deepEqual([resumed.model, resumed.effort, resumed.ultracode, resumed.mode], ['fixture-model-v1[1m]', 'high', true, 'dontAsk']);
  assert.ok(resumed.entries.some(entry => entry.text === 'one'));
  assert.ok(!JSON.stringify(notifications).includes('stale'));
  assert.ok(!notifications.some(({ params }) => params.update?.sessionUpdate === 'session_info_update'));
  // The one it was replaced with is kept too.
  assert.equal((await turn('again')).stopReason, 'end_turn');
  assert.equal(launches.length, 3);

  await exits(launches[2]);
  await rm(join(session.cwd, `.sdk-${sessionId}.json`));
  const interrupted = turn('manual');
  await until(t, () => launches[3]?.query.inputId);
  gone(launches[2].child);
  assert.equal(launches[3].query.options.sessionId, sessionId);
  assert.equal(launches[3].query.options.resume, undefined);
  const rejected = assert.rejects(interrupted, /会话已结束/);
  await session.close();
  await rejected;
  gone(launches[3].child);
  assert.deepEqual(ends, []);
});

test('an isolated CLI is replaced for the next input once the lender signs in otherwise, not while a task of its own goes on', { timeout: 5000 }, async t => {
  let login = 'one';
  const { launches, turn, sessionId, ends } = await isolatedSession(t, { login: async () => login });
  const [{ query, child }] = launches;
  assert.equal((await turn('first')).stopReason, 'end_turn');
  assert.equal((await turn('second')).stopReason, 'end_turn');
  assert.equal(launches.length, 1);
  query.system('task_started', { task_id: 'bg', task_type: 'local_bash', is_backgrounded: true });
  login = 'two';
  assert.equal((await turn('third')).stopReason, 'end_turn');
  assert.equal(launches.length, 1);
  query.system('task_notification', { task_id: 'bg', status: 'completed' });
  query.system('session_state_changed', { state: 'idle' });
  await delay(10);
  assert.equal((await turn('fourth')).stopReason, 'end_turn');
  gone(child);
  assert.equal(launches.length, 2);
  assert.equal(launches[1].query.options.resume, sessionId);
  assert.deepEqual(launches[1].query.entries.flatMap(({ type, text }) => type === 'user' ? [text] : []), ['first', 'second', 'third', 'fourth']);
  assert.equal((await turn('fifth')).stopReason, 'end_turn');
  assert.equal(launches.length, 2);
  // Signed out: the CLI that would say so is a new one as well.
  login = undefined;
  assert.equal((await turn('sixth')).stopReason, 'end_turn');
  assert.equal(launches.length, 3);
  assert.deepEqual(ends, []);
});

test('why an isolated CLI is started again is logged as it is, in fixed words alone; a first start and a turn in the same one log nothing', { timeout: 5000 }, async t => {
  const logged = [], write = process.stderr.write;
  process.stderr.write = text => { logged.push(String(text)); return true; };
  t.after(() => { process.stderr.write = write; });
  let login = 'secret-one', hours = 0;
  const c = await isolatedSession(t, { login: async () => login, now: () => hours * 3600_000 });
  const { session, sessionId, launches, turn, ends } = c;
  const asleep = () => until(t, () => session.phase === 'sleeping');
  // The next turn is in another CLI, for `reason`, and the one after in the same.
  const restarted = async reason => {
    const before = launches.length;
    logged.length = 0;
    assert.equal((await turn('next')).stopReason, 'end_turn');
    // The fixture's turn does not wait for its process.
    await until(t, () => logged.length);
    assert.equal((await turn('same')).stopReason, 'end_turn');
    assert.equal(launches.length, before + 1);
    assert.deepEqual(logged, [`Claude CLI 重新拉起：${reason}\n`]);
  };
  await turn('first');
  await turn('second');
  assert.deepEqual(logged, []);

  login = 'secret-two';
  await restarted('登录标记变化');

  launches.at(-1).query.close();
  await asleep();
  await restarted('进程退出');

  // As a run on Linux that has a limit.
  session.sandbox = { ...session.sdk, exists: async () => true, recorded() {}, saving: Promise.resolve() };
  session.layer = { untimed: false };
  hours = 2;
  await restarted('期限');
  session.sandbox = undefined;

  // Its servers not up, in the CLI there is and then in the one started for the input sent again.
  session.env = { ...session.env, CODA_MCP_RETRY_BUDGET_MS: '50' };
  const down = async () => [{ name: 'coda', status: 'failed', error: 'secret-error' }];
  launches.at(-1).query.mcpStatus = down;
  await assert.rejects(turn('not up'), /未能就绪/);
  await asleep();
  c.holdStart = Promise.withResolvers();
  logged.length = 0;
  const again = assert.rejects(turn('still not up'), /未能就绪/), count = launches.length;
  await until(t, () => launches.length > count);
  launches.at(-1).query.mcpStatus = down;
  c.holdStart.resolve({});
  await again;
  await asleep();
  assert.deepEqual(logged, ['Claude CLI 重新拉起：MCP 检查失败\n']);
  c.holdStart = null;
  await restarted('MCP 检查失败');

  // One that does not answer may be exiting or not: not said which.
  launches.at(-1).query.mcpServerStatus = async () => { throw new Error('secret-error'); };
  await restarted('休眠');

  // Stopped as it starts, whatever it was started for.
  login = 'secret-three';
  c.holdStart = Promise.withResolvers();
  const before = launches.length, stopped = turn('stopped');
  await until(t, () => launches.length > before);
  session.cancel({ sessionId });
  assert.deepEqual(await stopped, { stopReason: 'cancelled' });
  await asleep();
  c.holdStart = null;
  await restarted('休眠');
  assert.deepEqual(ends, []);
});

test('an isolated CLI that could not be started is not logged as started again; one that started and did not initialize in time is, once', { timeout: 5000 }, async t => {
  const logged = [], write = process.stderr.write;
  process.stderr.write = text => { logged.push(String(text)); return true; };
  t.after(() => { process.stderr.write = write; });
  for (const [command, failure, expected] of [['/nonexistent/claude', /ENOENT/, []],
    [process.execPath, /初始化超时/, ['Claude CLI 重新拉起：登录标记变化\n']]]) {
    let login = 'one';
    const c = await isolatedSession(t, { login: async () => login });
    await c.turn('first');
    logged.length = 0;
    login = 'two';
    c.command = command;
    c.holdStart = Promise.withResolvers();
    c.session.initializationTimeoutMs = 300;
    await assert.rejects(c.turn('next'), failure);
    assert.equal(c.launches.length, 2);
    assert.deepEqual(logged.filter(text => text.startsWith('Claude CLI')), expected);
  }
});

test('a lent isolated session keeps its hot CLI after self-refresh during startup or a turn, while still restarting on external login changes and ignoring late callbacks from retired CLIs', { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'claude-lent-login-'));
  const fixture = fixtureSdk(), launches = [], ends = [];
  let login = 'hash-t0';
  const sdk = { ...fixture, query(input) {
    const query = fixture.query(input);
    const child = input.options.spawnClaudeCodeProcess({ command: '/sdk/claude', args: [], cwd: directory, env: process.env });
    const close = query.close.bind(query);
    query.close = () => { close(); child.kill(); };
    launches.at(-1).query = query;
    return query;
  } };
  const session = new ClaudeSession({ sdk, isolation: 'nocturne', onEnded: error => ends.push(error), borrowed: {
    directory, login: async () => login, server: { type: 'http', url: 'http://127.0.0.1:9/token' },
    isolated: { signal: new AbortController().signal },
    initializeProvider: async () => ({ _meta: { coda: { projectEnvironment: { root: directory } } } }),
    layer: {
      linux: false,
      unready: async () => ({ supported: true, identity: { provider: 'nocturne', implementation: 'nocturne' },
        release: { path: '/manifest', sha256: '0'.repeat(64) }, sha256: '1'.repeat(64), supportsExecRead: false, untimed: true, gitRead: false }),
      spawn(_launch, _onRunning, chosen) {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), killed: false,
          kill() { if (!this.killed) { this.killed = true; this.emit('exit', 0, null); } return true; },
        });
        const entry = { child, onLogin: chosen.onLogin };
        launches.push(entry);
        // Simulate OAuth self-refresh during session/new before the first prompt.
        if (launches.length === 1) {
          login = 'hash-t1';
          chosen.onLogin?.('hash-t1');
        }
        return child;
      },
    },
  } });
  t.after(async () => { await session.close(); await rm(directory, { force: true, recursive: true }); });
  session.client = { notify: async () => {} };
  const { sessionId } = await session.open({ cwd: directory, _meta: { coda: { providerMcpNames: ['coda.workspace-files'], friendMcpNames: ['coda'] } } });
  const turn = text => session.prompt(messages(text));

  // Self-refresh during startup does not kill the hot sandbox before the first prompt.
  assert.equal((await turn('first')).stopReason, 'end_turn');
  assert.equal(launches.length, 1);

  // Self-refresh during a running turn does not kill the hot sandbox before the next prompt.
  const active = turn('manual');
  await until(t, () => launches[0].query.received.length === 2 && launches[0].query.inputId === launches[0].query.received[1].uuid);
  login = 'hash-t2';
  launches[0].onLogin?.('hash-t2');
  launches[0].query.emit({ type: 'result', subtype: 'success', stop_reason: 'end_turn', user_message_uuids: [launches[0].query.inputId] });
  assert.equal((await active).stopReason, 'end_turn');
  launches[0].query.system('session_state_changed', { state: 'idle' });
  await until(t, () => session.sessionState({ sessionId }).execution === 'idle');
  assert.equal((await turn('after turn refresh')).stopReason, 'end_turn');
  assert.equal(launches.length, 1);

  // External login change while idle still restarts the CLI.
  login = 'hash-ext';
  assert.equal((await turn('after external change')).stopReason, 'end_turn');
  assert.equal(launches.length, 2);

  // A late onLogin callback from the retired CLI does not pollute the new CLI's login mark.
  launches[0].onLogin?.('hash-stale');
  assert.equal((await turn('after late retired callback')).stopReason, 'end_turn');
  assert.equal(launches.length, 2);

  // External logout while idle still restarts the CLI.
  login = undefined;
  assert.equal((await turn('after external logout')).stopReason, 'end_turn');
  assert.equal(launches.length, 3);

  // When a long-lived Coda setup-token is active, onLogin must not overwrite storedLogin.
  const state = await mkdtemp(join(tmpdir(), 'claude-lent-stored-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  session.env = { CODA_PLUGIN_STATE: state };
  session.environment = sdkEnvironment;
  await storeToken('sk-ant-oat01-stored', session.env);
  assert.equal((await turn('with setup token')).stopReason, 'end_turn');
  assert.equal(launches.length, 4);
  launches[3].onLogin?.('hash-ignored');
  assert.equal((await turn('still setup token')).stopReason, 'end_turn');
  assert.equal(launches.length, 4);
  assert.deepEqual(ends, []);
});

test('an isolated CLI is replaced for the next input once a long-lived login is stored, replaced or removed, whatever Claude Code\'s own is', { timeout: 5000 }, async t => {
  const state = await mkdtemp(join(tmpdir(), 'claude-isolated-login-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const { session, launches, turn, ends } = await isolatedSession(t, { login: async () => 'own' });
  session.env = { CODA_PLUGIN_STATE: state }; session.environment = sdkEnvironment;
  const token = () => launches.at(-1).query.options.env.CLAUDE_CODE_OAUTH_TOKEN;
  await turn('one');
  assert.equal(launches.length, 1);
  for (const [change, count, expected] of [[() => storeToken('sk-ant-oat01-first', session.env), 2, 'sk-ant-oat01-first'], [() => {}, 2, 'sk-ant-oat01-first'],
    [() => storeToken('sk-ant-oat01-second', session.env), 3, 'sk-ant-oat01-second'], [() => dropToken(session.env), 4, undefined]]) {
    await change();
    assert.equal((await turn('next')).stopReason, 'end_turn');
    assert.deepEqual([launches.length, token()], [count, expected]);
  }
  // One that cannot be read: each input is refused, no CLI started on the login before, until it can.
  await storeToken('sk-ant-oat01-third', session.env);
  await chmod(join(state, 'setup-token'), 0o644);
  const asked = error => { assert.match(error.message, /mode 0600/); assert.equal(error.data._meta.coda.failure.kind, 'auth_required'); return true; };
  for (let i = 0; i < 2; i++) await assert.rejects(turn('refused'), asked);
  assert.deepEqual([launches.length, session.phase], [4, 'running'], 'the CLI there is stays');
  // Nor from a session at rest without one.
  launches.at(-1).query.close();
  await until(t, () => session.phase === 'sleeping');
  await assert.rejects(turn('refused'), asked);
  assert.equal(launches.length, 4);
  await chmod(join(state, 'setup-token'), 0o600);
  assert.equal((await turn('read again')).stopReason, 'end_turn');
  assert.deepEqual([launches.length, token()], [5, 'sk-ant-oat01-third']);
  assert.deepEqual(ends, []);
});

// A borrowed session's title goes back inside the execution of the turn it follows: told before that turn is answered, and the
// next input not given while it is worked out; a generator that stalls holds the answer only as long as it is let.
async function titledSession(t, { generate, titleWaitMs, rename = async (title, store) => store(title) }) {
  const directory = await mkdtemp(join(tmpdir(), 'claude-isolated-title-'));
  const fixture = fixtureSdk(), launches = [];
  let stored = null;
  const sdk = { ...fixture,
    async getSessionInfo(id, options) { const info = fixture.getSessionInfo(id, options); return info && { ...info, customTitle: stored }; },
    renameSession: (_id, title) => rename(title, value => { stored = value; }),
    query(input) {
      const index = launches.length, query = Object.assign(fixture.query(input), { generateSessionTitle: (context, options) => generate(context, options, index) });
      launches.push(query);
      return query;
    } };
  const session = new ClaudeSession({ sdk, titleWaitMs, borrowed: { directory, server: { type: 'http', url: 'http://127.0.0.1:9/token' },
    isolated: { signal: new AbortController().signal } } });
  t.after(async () => { await session.close(); await rm(directory, { force: true, recursive: true }); });
  const said = [];
  session.client = { notify: async (method, params) => said.push(params.update?.sessionUpdate === 'session_info_update' ? params.update : method) };
  const { sessionId } = await session.open({ cwd: '/project', _meta: { coda: { friendMcpNames: ['coda'] } } });
  const turn = text => session.prompt({ prompt: [{ type: 'text', text }] }).then(answer => { said.push('answered'); return answer; });
  const exits = () => { launches.at(-1).close(); return until(t, () => session.phase === 'sleeping'); };
  return { session, sessionId, said, launches, turn, exits, stored: () => stored };
}

test('an isolated session tells its title before its turn is answered, and keeps it', { timeout: 5000 }, async t => {
  const generating = Promise.withResolvers(), held = Promise.withResolvers();
  const c = await titledSession(t, { generate: async (context, options) => { generating.resolve({ context, options }); return held.promise; } });
  const answered = c.turn('Please fix the empty thinking messages');
  const { context, options } = await generating.promise;
  assert.match(context, /empty thinking messages/);
  assert.deepEqual(options, { persist: false });
  await delay(30);
  assert.ok(!c.said.includes('answered'));
  assert.equal(c.session.phase, 'running');
  held.resolve('隐藏空白思考');
  assert.equal((await answered).stopReason, 'end_turn');
  const titled = c.said.findIndex(update => update?.sessionUpdate === 'session_info_update');
  assert.deepEqual(c.said[titled], { sessionUpdate: 'session_info_update', title: '隐藏空白思考' });
  assert.ok(titled < c.said.indexOf('answered'));
  assert.equal(c.stored(), '隐藏空白思考');

  // The title it has is the one it keeps, in the same query and in another: nothing generated again, nothing told again.
  assert.equal((await c.turn('another')).stopReason, 'end_turn');
  assert.equal(c.launches.length, 1);
  await c.exits();
  assert.equal((await c.turn('one more')).stopReason, 'end_turn');
  assert.equal(c.launches.length, 2);
  assert.equal(c.said.filter(update => update?.sessionUpdate === 'session_info_update').length, 1);
});

for (const exits of [false, true]) test(`an isolated title that stalls holds its turn only as long as it is let, and the next turn tries afresh in ${exits ? 'another' : 'the same'} query`, { timeout: 5000 }, async t => {
  const stalled = Promise.withResolvers(), asked = [];
  const c = await titledSession(t, { titleWaitMs: 50, generate: (_context, _options, index) => {
    asked.push(index);
    return asked.length === 1 ? stalled.promise : '第二轮标题';
  } });
  const started = Date.now();
  assert.equal((await c.turn('Please fix the empty thinking messages')).stopReason, 'end_turn');
  assert.ok(Date.now() - started >= 40);
  const titles = () => c.said.filter(update => update?.sessionUpdate === 'session_info_update');
  assert.deepEqual(titles(), []);
  if (exits) await c.exits();

  // Worked out with the generator of the query it is now in, not behind the one given up.
  assert.equal((await c.turn('another')).stopReason, 'end_turn');
  assert.deepEqual(asked, [0, exits ? 1 : 0]);
  assert.deepEqual(titles(), [{ sessionUpdate: 'session_info_update', title: '第二轮标题' }]);
  assert.ok(c.said.indexOf(titles()[0]) < c.said.lastIndexOf('answered'));
  // What the one given up comes to later is neither stored nor told.
  stalled.resolve('过时的标题');
  await delay(20);
  assert.equal(c.stored(), '第二轮标题');
  assert.equal(titles().length, 1);
});

test('an input queued behind a turn whose title stalls runs after that title is given up, and is titled itself', { timeout: 5000 }, async t => {
  let calls = 0;
  const c = await titledSession(t, { titleWaitMs: 50, generate: () => ++calls === 1 ? new Promise(() => {}) : '第二轮标题' });
  const first = c.turn('Please fix the empty thinking messages'), second = c.turn('And keep the spacing between them');
  assert.equal((await first).stopReason, 'end_turn');
  assert.equal((await second).stopReason, 'end_turn');
  assert.equal(calls, 2);
  const titles = c.said.filter(update => update?.sessionUpdate === 'session_info_update');
  assert.deepEqual(titles, [{ sessionUpdate: 'session_info_update', title: '第二轮标题' }]);
  assert.ok(c.said.indexOf(titles[0]) < c.said.lastIndexOf('answered'));
  assert.equal(c.stored(), '第二轮标题');
});

test('a rename given up as its turn ran out lands before the next title is read, and is not overwritten by it', { timeout: 5000 }, async t => {
  let renames = 0, generated = 0, land;
  const c = await titledSession(t, { titleWaitMs: 50,
    generate: () => ++generated === 1 ? '旧标题' : '新标题',
    rename: (title, store) => {
      if (++renames === 1) return new Promise(resolve => { land = () => { land = null; store(title); resolve(); }; });
      // Were the next title written while the first rename is still on its way, that one would land after it.
      store(title); land?.();
    } });
  assert.equal((await c.turn('Please fix the empty thinking messages')).stopReason, 'end_turn');
  assert.equal((await c.turn('And keep the spacing between them')).stopReason, 'end_turn');
  land?.();
  assert.equal((await c.turn('one more')).stopReason, 'end_turn');
  const titles = c.said.filter(update => update?.sessionUpdate === 'session_info_update').map(update => update.title);
  assert.deepEqual(titles, ['旧标题']);
  assert.equal(c.stored(), '旧标题');
  assert.equal(generated, 1);
  assert.equal(renames, 1);
});

test('an attempt given up while it reads the stored title asks no generator after, not even the query it is woken in', async () => {
  const reading = Promise.withResolvers(), read = Promise.withResolvers(), asked = [];
  const title = new SessionTitle({ cwd: '/project', sessionId: 'session', alive: () => true, publish: async () => assert.fail('given up'),
    sdk: { getSessionInfo: () => { read.resolve(); return reading.promise; }, renameSession: async () => assert.fail('given up') },
    query: { generateSessionTitle: async () => { asked.push('first'); return '旧标题'; } } });
  title.append('enough context for a useful title');
  const attempt = title.refresh(true);
  await read.promise;
  // The turn ran out (settleIsolatedTitle) and the session woke in a query of its own (receive) before the read came back.
  title.abandon();
  title.query = { generateSessionTitle: async () => { asked.push('woken'); return '新标题'; } };
  reading.resolve({});
  await attempt;
  assert.deepEqual(asked, []);
});

test('stopping an isolated session while its done turn waits on its title answers that turn at once', { timeout: 5000 }, async t => {
  const generating = Promise.withResolvers();
  const c = await titledSession(t, { titleWaitMs: 60_000, generate: () => { generating.resolve(); return new Promise(() => {}); } });
  const answered = c.turn('Please fix the empty thinking messages');
  await generating.promise;
  c.session.cancel({ sessionId: c.sessionId });
  assert.equal((await answered).stopReason, 'end_turn');
  assert.ok(!c.said.some(update => update?.sessionUpdate === 'session_info_update'));
  assert.equal(c.session.phase, 'running');
});

test('an isolated session whose SDK ends while its title is worked out answers the turn at once, and goes on in another', { timeout: 5000 }, async t => {
  const generating = Promise.withResolvers();
  const c = await titledSession(t, { titleWaitMs: 60_000, generate: () => { generating.resolve(); return new Promise(() => {}); } });
  const answered = c.turn('Please fix the empty thinking messages');
  await generating.promise;
  c.launches[0].close();
  assert.equal((await answered).stopReason, 'end_turn');
  assert.equal(c.session.phase, 'sleeping');
  assert.ok(!c.said.some(update => update?.sessionUpdate === 'session_info_update'));
  c.session.titleWaitMs = 10;
  assert.equal((await c.turn('another')).stopReason, 'end_turn');
  assert.equal(c.launches.length, 2);
});

test('an isolated SDK that ends in a turn ends the ACP session', { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'claude-isolated-eof-'));
  const fixture = fixtureSdk(), started = Promise.withResolvers(), ended = Promise.withResolvers();
  const session = new ClaudeSession({ sdk: { ...fixture, query(options) {
    const query = fixture.query(options);
    started.resolve(query);
    return query;
  } }, onEnded: ended.resolve, borrowed: { directory, server: { type: 'http', url: 'http://127.0.0.1:9/token' },
    isolated: { signal: new AbortController().signal } } });
  t.after(async () => { await session.close(); await rm(directory, { force: true, recursive: true }); });
  await session.open({ cwd: '/project' });
  const query = await started.promise;
  const rejected = assert.rejects(session.prompt({ prompt: [{ type: 'text', text: 'manual' }] }), /Claude SDK 查询结束/);
  await until(t, () => query.inputId);
  query.close();
  await ended.promise;
  await rejected;
  assert.equal(session.phase, 'ended');
});

const told = (notifications, kind) => notifications.map(({ params }) => params.update).filter(update => update?.sessionUpdate === kind);
const given = query => query.received.map(m => m.message.content);

test('an isolated session tells when a turn used what it did, a failed one in its error; a compaction whose CLI died tells nothing', { timeout: 5000 }, async t => {
  const at = { ms: Date.parse('2026-12-31T10:01:00Z') }, { session, sessionId, launches, turn } = await isolatedSession(t, { now: () => at.ms });
  const say = (query, id, input_tokens) => query.emit({ type: 'assistant', message: { id, model: 'm', content: [], usage: { input_tokens, output_tokens: 1 } } });
  const end = (query, inputTokens, outputTokens, more) => query.emit({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', user_message_uuids: [query.inputId],
    usage: {}, modelUsage: { m: { inputTokens, outputTokens } }, total_cost_usd: 0, ...more });
  const [{ query }] = launches, times = usage => usage.breakdown.map(part => [part.at?.slice(11, 15), part.inputTokens]);
  const heard = id => until(t, () => session.usage.messages.has(id));
  const first = turn('manual');
  await until(t, () => query.inputId);
  say(query, 'a', 10); await heard('a');
  at.ms += 600_000; say(query, 'b', 5); end(query, 15, 2);
  assert.deepEqual(times((await first).usage), [['10:0', 10], ['10:1', 5]]);
  const before = query.inputId, failing = turn('manual').then(() => assert.fail(), error => error);
  await until(t, () => query.inputId !== before);
  end(query, 22, 3, { is_error: true, result: 'API Error: 529' });
  const { failure, usage } = (await failing).data._meta.coda;
  assert.deepEqual([failure.kind, usage.totalTokens], ['service_unavailable', 8]);
  query.system('session_state_changed', { state: 'idle' });
  await until(t, () => session.sessionState({ sessionId }).execution === 'idle');
  query.compactManual = true;
  const compacted = session.compact({ sessionId });
  await until(t, () => query.inputId === session.compacting?.id);
  say(query, 'summary', 9000); await heard('summary');
  query.close();
  assert.equal((await compacted).compacted, false);
  at.ms += 600_000;
  const next = turn('manual');
  await until(t, () => launches[1]?.query.inputId);
  end(launches[1].query, 90_000, 90_000, { usage: { input_tokens: 4, output_tokens: 1 } });
  assert.deepEqual((await next).usage, { totalTokens: 5, inputTokens: 4, outputTokens: 1 });
});

test('a borrowed session, isolated or not, whose CLI ends in a turn of Claude\'s own tells what that used, in a report that begins no wait, before it ends', { timeout: 5000 }, async t => {
  for (const isolated of [true, false]) {
    const directory = await mkdtemp(join(tmpdir(), 'claude-own-exit-')), fixture = fixtureSdk(), said = [], ended = Promise.withResolvers();
    let query;
    const session = new ClaudeSession({ sdk: { ...fixture, query: options => query = fixture.query(options) }, onEnded: () => { said.push('ended'); ended.resolve(); },
      borrowed: { directory, server: { type: 'http', url: 'http://127.0.0.1:9/token' }, ...(isolated && { isolated: { signal: new AbortController().signal } }) } });
    t.after(async () => { await session.close(); await rm(directory, { force: true, recursive: true }); });
    session.client = { notify: async (method, { waitId, state, usage }) => { if (method === '_coda/wait') said.push([waitId, state, usage?.totalTokens]); } };
    await session.open({ cwd: isolated ? '/project' : directory, mcpServers: [] });
    query.system('task_started', { task_id: 'bg', task_type: 'local_bash', is_backgrounded: true });
    query.system('task_notification', { task_id: 'bg', status: 'completed' });
    query.init();
    query.emit({ type: 'assistant', message: { id: 'a', model: 'm', content: [], usage: { input_tokens: 10, output_tokens: 1 } } });
    await until(t, () => session.usage.messages.has('a'));
    query.close();
    await ended.promise;
    const [handling, [waitId, ...told], last] = said.slice(-3);
    assert.deepEqual([handling, told, last], [['bg', 'handling', undefined], ['done', 11], 'ended'], `isolated ${isolated}`);
    assert.notEqual(waitId, 'bg');
  }
});

test('an isolated session whose CLI ends at rest tells at once what a subagent used since the last answer', { timeout: 5000 }, async t => {
  const { session, launches, turn, notifications } = await isolatedSession(t), [{ query }] = launches;
  query.system('task_started', { task_id: 'agent', tool_use_id: 'call', task_type: 'local_agent' });
  query.emit({ type: 'assistant', parent_tool_use_id: 'call', message: { id: 'a', model: 'm', content: [], usage: { input_tokens: 6, output_tokens: 1 } } });
  query.system('task_notification', { task_id: 'agent', status: 'completed' });
  query.system('session_state_changed', { state: 'idle' });
  await until(t, () => session.resting && session.usage.messages.has('a'));
  query.close();
  await until(t, () => session.phase === 'sleeping');
  assert.deepEqual(notifications.filter(({ params }) => params.usage).map(({ method, params: { state, usage } }) => [method, state, usage.totalTokens]), [['_coda/wait', 'done', 7]]);
  const next = turn('manual');
  await until(t, () => launches[1]?.query.inputId);
  launches[1].query.emit({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', user_message_uuids: [launches[1].query.inputId], usage: { input_tokens: 4, output_tokens: 1 }, modelUsage: { m: { inputTokens: 900, outputTokens: 90 } }, total_cost_usd: 0 });
  assert.equal((await next).usage.totalTokens, 5);
});

test('asked by Coda, an isolated session compacts in the CLI it has, what is given meanwhile coming after', { timeout: 5000 }, async t => {
  const { session, sessionId, launches, turn, notifications, ends } = await isolatedSession(t);
  const [{ query }] = launches;
  await turn('one');
  assert.deepEqual(await session.compact({ sessionId }), { compacted: true, before: 180000, after: 9000 });
  assert.deepEqual(told(notifications, 'compaction_update').map(update => update.status), ['in_progress', 'completed']);
  assert.ok(told(notifications, 'usage_update').at(-1)._meta.coda.compactedAt);

  query.compactHeld = true;
  const held = session.compact({ sessionId });
  await until(t, () => told(notifications, 'compaction_update').length === 3);
  assert.equal(session.sessionState({ sessionId }).execution, 'running');
  assert.deepEqual(session.compact({ sessionId }), { compacted: false, reason: '会话正在进行一轮' });
  assert.deepEqual(session.steer(messages('into it')), { outcome: 'promptRequired', reason: 'noRunningTurn' });
  const after = turn('after');
  await delay(20);
  assert.deepEqual(given(query), ['one', '/compact', '/compact'], 'the prompt waits in Coda\'s adapter, not in the CLI');
  query.compactHeld = false;
  assert.equal((await held).compacted, true);
  assert.equal((await after).stopReason, 'end_turn');
  assert.deepEqual(given(query), ['one', '/compact', '/compact', 'after']);
  assert.deepEqual(told(notifications, 'agent_message_chunk').map(update => update.content.text), ['one', 'after']);

  const active = turn('manual');
  await until(t, () => given(query).at(-1) === 'manual');
  assert.deepEqual(session.compact({ sessionId }), { compacted: false, reason: '会话正在进行一轮' });
  query.emit({ type: 'result', subtype: 'success', stop_reason: 'end_turn', user_message_uuids: [query.inputId] });
  await active;
  assert.equal(launches.length, 1);
  assert.deepEqual(ends, []);
});

test('an isolated session with no CLI, or one the lender signed out of, compacts in another, going on from its history', { timeout: 5000 }, async t => {
  let login = 'one';
  const c = await isolatedSession(t, { login: async () => login });
  const { session, sessionId, launches, turn, ends } = c;
  await turn('one');
  launches[0].query.close();
  await until(t, () => session.phase === 'sleeping');
  assert.equal((await session.compact({ sessionId })).compacted, true);
  assert.equal(launches[1].query.options.resume, sessionId);
  assert.deepEqual(given(launches[1].query), ['/compact']);
  await until(t, () => session.sessionState({ sessionId }).execution === 'idle');
  login = 'two';
  assert.equal((await session.compact({ sessionId })).compacted, true);
  assert.equal(launches.length, 3);

  // Stopped as another CLI starts for it: it is not compacted, and the session goes on.
  launches[2].query.close();
  await until(t, () => session.phase === 'sleeping');
  c.holdStart = Promise.withResolvers();
  const stopped = session.compact({ sessionId });
  await until(t, () => launches.length === 4);
  session.cancel({ sessionId });
  assert.deepEqual(await stopped, { compacted: false, reason: '压缩被取消' });
  await until(t, () => session.phase === 'sleeping');
  c.holdStart = null;
  assert.equal((await turn('after')).stopReason, 'end_turn');
  assert.deepEqual(ends, []);
});

test('an isolated session\'s compaction that is stopped, or whose CLI exits, is answered so and leaves the session going; closing answers it too', { timeout: 5000 }, async t => {
  const { session, sessionId, launches, turn, notifications, ends } = await isolatedSession(t);
  const states = () => told(notifications, 'compaction_update').map(update => update.status);
  const start = query => { query.compactHeld = true; const count = states().length, answer = session.compact({ sessionId }); return { answer, begun: until(t, () => states().length === count + 1) }; };
  await turn('one');
  const stopped = start(launches[0].query);
  await stopped.begun;
  const waiting = turn('never sent');
  session.cancel({ sessionId });
  assert.deepEqual(await waiting, { stopReason: 'cancelled' });
  assert.deepEqual(await stopped.answer, { compacted: false, reason: '压缩被停止' });
  assert.equal((await turn('two')).stopReason, 'end_turn');
  assert.equal(launches.length, 1);

  const cut = start(launches[0].query);
  await cut.begun;
  const behind = turn('three');
  launches[0].query.close();
  assert.deepEqual(await cut.answer, { compacted: false, reason: '压缩时 Claude 进程退出' });
  assert.equal(states().at(-1), 'failed', 'its card does not go on');
  assert.equal((await behind).stopReason, 'end_turn', 'what waited behind it is given to another CLI');
  assert.deepEqual([launches.length, launches[1].query.options.resume], [2, sessionId]);
  assert.deepEqual(ends, []);

  const closed = start(launches[1].query);
  await closed.begun;
  const refused = assert.rejects(turn('four'), error => error.data._meta.coda.failure.input === 'not_accepted');
  await session.close();
  assert.equal((await closed.answer).compacted, false);
  await refused;
  gone(launches[1].child);
});

test('a compaction stopped before the CLI takes it is taken back, and what is given next is not held behind it', { timeout: 5000 }, async t => {
  const { session, sessionId, launches, turn, notifications, ends } = await isolatedSession(t);
  const [{ query }] = launches;
  await turn('one');
  const resume = query.pause();
  const asked = session.compact({ sessionId });
  await until(t, () => query.received.length === 2);
  session.cancel({ sessionId });
  const next = turn('two');
  assert.deepEqual(await asked, { compacted: false, reason: '压缩被取消' });
  resume();
  assert.equal((await next).stopReason, 'end_turn');
  assert.deepEqual(told(notifications, 'compaction_update'), []);
  assert.deepEqual(query.entries.filter(entry => entry.type === 'user').map(entry => entry.text), ['one', 'two']);
  assert.equal(launches.length, 1);
  assert.deepEqual(ends, []);
});

for (const workspace of [true, false]) test(`a borrower that names no services: ${workspace ? 'with the workspace among its tools, /compact is a command' : 'with no workspace among them, /compact is text and no command is listed'}`, { timeout: 5000 }, async t => {
  const controller = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const { id, method } = raw ? JSON.parse(raw) : {};
    if (id === undefined) return response.writeHead(202).end();
    const result = method === 'tools/list' ? { tools: [{ name: workspace ? 'workspace__bash' : 'other', inputSchema: { type: 'object' } }] }
      : { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } };
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise(resolve => controller.listen(0, '127.0.0.1', resolve));
  t.after(() => { controller.closeAllConnections(); controller.close(); });
  const { session, sessionId, launches, turn, notifications } = await isolatedSession(t, { offered: null, probed: `http://127.0.0.1:${controller.address().port}/token` });
  const [{ query }] = launches;
  query.system('commands_changed', { commands: [{ name: 'compact', description: 'Compact' }] });
  await turn('one');
  await turn('/compact');
  assert.equal(query.received.at(-1).client_composed, workspace ? undefined : true);
  assert.equal(told(notifications, 'available_commands_update').length > 0, workspace);
  await until(t, () => session.sessionState({ sessionId }).execution === 'idle');
  assert.equal((await session.compact({ sessionId })).compacted, true, 'Coda has it compacted either way');
});

for (const workspace of [true, false]) test(`an isolated session ${workspace ? 'takes no command but /compact' : 'with no workspace takes no command'}: any other goes to the model as it was written`, { timeout: 5000 }, async t => {
  const { session, launches, turn } = await isolatedSession(t, workspace ? { offered: null } : {});
  const [{ query }] = launches;
  assert.equal('disable-slash-commands' in query.options.extraArgs, false);
  assert.deepEqual(query.options.tools, []);
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
  const cases = [['plain', false], ['/compact', !workspace], ['/compact keep the plan', !workspace], ['/context', true], [' \n/model opus', true], ['/compactor', true], ['/mcp__coda__x', true], ['/usr/bin/env is a path', true]];
  for (const [text, marked] of cases) {
    await turn(text);
    assert.equal(query.received.at(-1).client_composed, marked ? true : undefined, text);
    assert.equal(query.received.at(-1).message.content, text);
  }
  await session.prompt({ prompt: [image, { type: 'text', text: '/context' }] });
  assert.equal(query.received.at(-1).client_composed, true);
  await session.prompt({ prompt: [image, { type: 'text', text: 'look' }] });
  assert.equal(query.received.at(-1).client_composed, undefined);
  const active = turn('manual');
  await until(t, () => query.received.at(-1).message.content === 'manual');
  assert.deepEqual(session.steer(messages('/context')), { outcome: 'injected' });
  await until(t, () => query.received.at(-1).message.content === '/context');
  assert.deepEqual([query.received.at(-1).client_composed, query.received.at(-1).priority], [true, 'next']);
  const stopped = session.close();
  await assert.rejects(active, /会话已结束/);
  await stopped;
});

test('an isolated session lists no command but /compact', { timeout: 5000 }, async t => {
  const { launches, turn, notifications } = await isolatedSession(t, { offered: null });
  const [{ query }] = launches;
  query.system('commands_changed', { commands: [{ name: 'compact', description: 'Compact' }, { name: 'model', description: 'Model' }, { name: 'init', description: 'Init' }] });
  await turn('one');
  assert.deepEqual(told(notifications, 'available_commands_update').at(-1).availableCommands, [{ name: 'compact', description: 'Compact' }]);
});

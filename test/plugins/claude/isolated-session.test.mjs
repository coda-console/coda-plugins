import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { SessionTitle } from '../../../plugins/claude/agent/titles.mjs';
import { fixtureSdk } from './fixture-sdk.mjs';

const unrestricted = {
  signal: new AbortController().signal,
  resume() {}, suspend() {},
};

async function until(t, condition) {
  while (!condition()) await delay(5, undefined, { signal: t.signal });
}

test('isolated queries wait for their result, idle and settlements, then resume without replay', { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'claude-isolated-session-'));
  const fixture = fixtureSdk(), launches = [];
  let settled = false, holdStart, ends = 0;
  const sdk = { ...fixture, query(input) {
    const query = fixture.query(input);
    const child = input.options.spawnClaudeCodeProcess({ command: process.execPath,
      args: ['-e', "process.stdin.on('end', () => setTimeout(() => {}, 40)).resume()"], cwd: directory, env: process.env });
    const close = query.close.bind(query);
    query.close = () => { close(); child.stdin.end(); };
    if (input.options.resume) {
      query.emit({ type: 'assistant', message: { id: 'stale', content: [{ type: 'text', text: 'stale' }] } });
      query.system('init', { model: 'stale', permissionMode: 'bypassPermissions' });
    }
    if (holdStart) query.initializationResult = () => holdStart.promise;
    launches.push({ query, child });
    return query;
  } };
  const session = new ClaudeSession({ sdk, onEnded: () => ends++,
    borrowed: { directory, server: { type: 'http', url: 'http://127.0.0.1:9/token' },
      isolated: { ...unrestricted, settled: () => settled } } });
  t.after(async () => { await session.close(); await rm(directory, { force: true, recursive: true }); });
  const notifications = [];
  session.client = { notify: async (method, params) => notifications.push({ method, params }) };
  const { sessionId } = await session.open({ cwd: '/project', _meta: { coda: { friendMcpNames: ['coda'] } } });
  const first = launches[0];
  const configPath = first.query.options.extraArgs['mcp-config'];
  const config = await readFile(configPath, 'utf8');
  assert.equal(first.query.options.sessionId, sessionId);
  assert.equal(first.query.options.resume, undefined);
  const turn = text => session.prompt({ prompt: [{ type: 'text', text }] });
  const active = turn('manual');
  await until(t, () => first.query.inputId);
  const queued = turn('must never be sent');
  first.query.emit({ type: 'result', subtype: 'success', user_message_uuids: ['old'] });
  await delay(10);
  assert.equal(first.query.closed, false);
  session.cancel({ sessionId });
  assert.deepEqual(await queued, { stopReason: 'cancelled' });
  assert.equal(first.query.received.length, 1);
  assert.equal(first.query.interrupts.length, 1);
  first.query.system('task_started', { task_id: 'bg', task_type: 'local_bash', is_backgrounded: true });
  first.query.emit({ type: 'result', subtype: 'success', stop_reason: 'interrupt', user_message_uuids: [first.query.inputId] });
  assert.equal((await active).stopReason, 'cancelled');
  first.query.system('session_state_changed', { state: 'idle' });
  await delay(10);
  assert.equal(first.query.closed, false);
  settled = true;
  session.advanceIsolated();
  await delay(10);
  assert.equal(first.query.closed, false);
  first.query.system('task_notification', { task_id: 'bg', status: 'completed' });
  first.query.system('session_state_changed', { state: 'idle' });
  await until(t, () => session.phase === 'sleeping');
  assert.throws(() => process.kill(first.child.pid, 0), { code: 'ESRCH' });
  assert.equal(ends, 0);
  session.cancel({ sessionId });
  assert.match(session.compact({ sessionId }).reason, /无法使用 \/compact/);
  assert.equal(session.sessionState({ sessionId }).execution, 'idle');
  await assert.rejects(session.configure('mode', 'default'), { code: -32602 });
  await session.configure('mode', 'dontAsk');
  await session.configure('model', 'fixture-model-v1[1m]');
  await session.configure('effort', 'high');
  await session.configure('ultracode', true);
  assert.equal(launches.length, 1);

  holdStart = Promise.withResolvers();
  const cancelled = turn('cancel during startup');
  await until(t, () => launches.length === 2);
  session.cancel({ sessionId });
  assert.deepEqual(await cancelled, { stopReason: 'cancelled' });
  await until(t, () => session.phase === 'sleeping');
  assert.equal(launches[1].query.received.length, 0);
  assert.throws(() => process.kill(launches[1].child.pid, 0), { code: 'ESRCH' });
  holdStart = null;

  assert.equal((await turn('resume')).stopReason, 'end_turn');
  const resumed = launches[2].query;
  assert.equal(resumed.options.resume, sessionId);
  assert.equal(resumed.options.cwd, first.query.options.cwd);
  assert.equal(resumed.options.extraArgs['mcp-config'], configPath);
  assert.equal(await readFile(configPath, 'utf8'), config);
  assert.equal(resumed.model, 'fixture-model-v1[1m]');
  assert.equal(resumed.effort, 'high');
  assert.equal(resumed.ultracode, true);
  assert.equal(resumed.mode, 'dontAsk');
  assert.ok(resumed.entries.some(entry => entry.text === 'manual'));
  assert.ok(!JSON.stringify(notifications).includes('stale'));
  assert.ok(!notifications.some(({ params }) => params.update?.sessionUpdate === 'session_info_update'));
  await until(t, () => session.phase === 'sleeping');
  assert.throws(() => process.kill(launches[2].child.pid, 0), { code: 'ESRCH' });

  await rm(join(session.cwd, `.sdk-${sessionId}.json`));
  const interrupted = turn('manual');
  await until(t, () => launches[3]?.query.inputId);
  assert.equal(launches[3].query.options.sessionId, sessionId);
  assert.equal(launches[3].query.options.resume, undefined);
  const rejected = assert.rejects(interrupted, /会话已结束/);
  await session.close();
  await rejected;
  assert.throws(() => process.kill(launches[3].child.pid, 0), { code: 'ESRCH' });
  assert.equal(ends, 0);
});

// A borrowed session's title goes back inside the execution of the turn it follows: told before that turn is answered, and the
// session not let go to sleep while it is worked out; a generator that stalls holds the answer only as long as it is let.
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
    isolated: { ...unrestricted, settled: () => true } } });
  t.after(async () => { await session.close(); await rm(directory, { force: true, recursive: true }); });
  const said = [];
  session.client = { notify: async (method, params) => said.push(params.update?.sessionUpdate === 'session_info_update' ? params.update : method) };
  const { sessionId } = await session.open({ cwd: '/project', _meta: { coda: { friendMcpNames: ['coda'] } } });
  const turn = text => session.prompt({ prompt: [{ type: 'text', text }] }).then(answer => { said.push('answered'); return answer; });
  return { session, sessionId, said, launches, turn, stored: () => stored };
}

test('an isolated session tells its title before its turn is answered, and sleeps only after', { timeout: 5000 }, async t => {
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
  await until(t, () => c.session.phase === 'sleeping');

  // Woken in a query of its own, the title it has is the one it keeps: nothing generated again, nothing told again.
  assert.equal((await c.turn('another')).stopReason, 'end_turn');
  assert.equal(c.launches.length, 2);
  assert.equal(c.said.filter(update => update?.sessionUpdate === 'session_info_update').length, 1);
});

test('an isolated title that stalls holds its turn only as long as it is let, and the next turn tries afresh', { timeout: 5000 }, async t => {
  const stalled = Promise.withResolvers(), asked = [];
  const c = await titledSession(t, { titleWaitMs: 50, generate: (_context, _options, index) => {
    asked.push(index);
    return index === 0 ? stalled.promise : '第二轮标题';
  } });
  const started = Date.now();
  assert.equal((await c.turn('Please fix the empty thinking messages')).stopReason, 'end_turn');
  assert.ok(Date.now() - started >= 40);
  const titles = () => c.said.filter(update => update?.sessionUpdate === 'session_info_update');
  assert.deepEqual(titles(), []);
  await until(t, () => c.session.phase === 'sleeping');

  // Woken in a query of its own, the title is worked out with that query's generator, not behind the one given up.
  assert.equal((await c.turn('another')).stopReason, 'end_turn');
  assert.deepEqual(asked, [0, 1]);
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
  await until(t, () => c.session.phase === 'sleeping');
  assert.equal((await c.turn('And keep the spacing between them')).stopReason, 'end_turn');
  land?.();
  await until(t, () => c.session.phase === 'sleeping');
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
  await until(t, () => c.session.phase === 'sleeping');
});

test('an isolated session whose SDK ends while its title is worked out answers the turn at once', { timeout: 5000 }, async t => {
  const generating = Promise.withResolvers();
  const c = await titledSession(t, { titleWaitMs: 60_000, generate: () => { generating.resolve(); return new Promise(() => {}); } });
  const answered = c.turn('Please fix the empty thinking messages');
  await generating.promise;
  c.launches[0].close();
  assert.equal((await answered).stopReason, 'end_turn');
  assert.equal(c.session.phase, 'ended');
  assert.ok(!c.said.some(update => update?.sessionUpdate === 'session_info_update'));
});

test('unexpected isolated SDK EOF still ends the ACP session', { timeout: 5000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'claude-isolated-eof-'));
  const fixture = fixtureSdk(), started = Promise.withResolvers(), ended = Promise.withResolvers();
  const session = new ClaudeSession({ sdk: { ...fixture, query(options) {
    const query = fixture.query(options);
    started.resolve(query);
    return query;
  } }, onEnded: ended.resolve, borrowed: { directory, server: { type: 'http', url: 'http://127.0.0.1:9/token' },
    isolated: { ...unrestricted, settled: () => true } } });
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

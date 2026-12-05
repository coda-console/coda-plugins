import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { fixtureSdk } from './fixture-sdk.mjs';

const unrestricted = {
  signal: new AbortController().signal,
  slots: { acquire: async () => () => {}, limited: () => false },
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

  await rm(join(directory, `.sdk-${sessionId}.json`));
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

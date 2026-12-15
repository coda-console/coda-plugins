// The friend runtime (Core isolated entry, `core: true`, and the borrowed-friend stream, `core: false`) treats agy's final upstream errors and retry
// notices as agent/entry.mjs does (see terminal-error.test.mjs, retry.test.mjs, background-entry.test.mjs): a one-line "⚠ NOT_FOUND (code 404): ..."
// chunk followed by `end_turn` is the error of the turn and is not told as the reply; a one-line retry notice is not told; a silent `end_turn` whose
// transcript ends on an upstream error is that error.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openRun, start } from '../../../plugins/antigravity/friend-runtime.mjs';
import { Turns } from '../../../plugins/antigravity/agent/turns.mjs';
import { answer, apiError, input } from './background-fixture.mjs';

const AGENT = fileURLToPath(new URL('friend-turn-agent.mjs', import.meta.url));
const SESSION = '11111111-1111-4111-8111-111111111111'; // the session of friend-turn-agent.mjs
const NOT_FOUND = 'NOT_FOUND (code 404): Requested entity was not found.';
const CAPACITY = 'UNAVAILABLE (code 503): No capacity available for model gemini-4-carbon-high on the server';
const QUOTA = 'Individual quota reached. Please upgrade your subscription to increase your limits.';
const fixtureToken = JSON.stringify({ token: { refresh_token: 'fixture-only' }, auth_method: 'oauth-personal' });
const chunk = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const notice = error => chunk(`\n⚠ ${error}\n`);
const retry = chunk('\n⚠ API error (attempt 1): request failed: stream idle timeout (5m0s)\n');
const thought = { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } };
const tool = (sessionUpdate, status) => ({ sessionUpdate, toolCallId: 'c1', status, kind: 'execute', title: 'ls' });
const usage = { sessionUpdate: 'usage_update', used: 10, size: 100 };
const label = message => {
  const update = message.params?.update;
  if (message.method !== 'session/update') return message.method;
  return update.sessionUpdate === 'agent_message_chunk' ? `text:${update.content.text}` : update.status ? `${update.sessionUpdate}:${update.status}` : update.sessionUpdate;
};
const held = text => `text:\n⚠ ${text}\n`;

const mocked = new WeakMap();

// A run of the friend runtime on the stand-in agy, as the Core isolated entry (`core`) or the friend stream opens it. `ask` sends a request and
// returns its answer and the messages that came before it, as labels.
async function lend(t, { core, turns }) {
  // A test may lend several times: its mocks are made once.
  if (!mocked.has(t)) mocked.set(t, { warn: t.mock.method(console, 'warn', () => {}), platform: t.mock.property(process, 'platform', 'darwin') });
  const { warn } = mocked.get(t);
  const dir = await mkdtemp(join(tmpdir(), 'agy-friend-terminal-'));
  const stop = new AbortController();
  let run;
  const native = await openRun({ directory: dir, stop, signal: stop.signal, core, executable: () => process.execPath,
    remember: item => { run = item; run.toolsReady = true; },
    launch: item => start(item, { executable: () => process.execPath, login: async () => fixtureToken,
      spawnAgent: (_command, _args, options) => spawn(process.execPath, [AGENT], { ...options, env: { ...options.env, FRIEND_TURNS: JSON.stringify(turns) } }) }),
    forward: async payload => {
      const message = JSON.parse(JSON.parse(payload).body);
      const result = message.method === 'initialize' ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} } }
        : message.method === 'tools/list' ? { tools: ['workspace__bash'].map(name => ({ name, inputSchema: { type: 'object' } })) } : {};
      return { status: message.id === undefined ? 202 : 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) };
    } });
  t.after(async () => { stop.abort(); await native.done; await native.output.return(); await rm(dir, { recursive: true, force: true }); });
  let last = 0;
  const wait = async id => {
    const before = [];
    for (;;) {
      const { value, done } = await native.output.next();
      assert.equal(done, false);
      if (value.ready) continue;
      if (value.id === id && !value.method) return { ...value, before: before.map(label) };
      before.push(value);
    }
  };
  const ask = async (method, params) => { const id = ++last; await native.send({ jsonrpc: '2.0', id, method, params }); return wait(id); };
  await ask('initialize', { protocolVersion: 1 });
  await ask('session/new', { cwd: '/no-project', mcpServers: [] });
  const prompt = () => ask('session/prompt', { sessionId: SESSION, prompt: [{ type: 'text', text: 'go' }] });
  const asking = async () => { const id = ++last; await native.send({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: 'go' }] } }); return wait(id); };
  return { ask, prompt, asking, native, run: () => run, stop, warn, send: message => native.send(message) };
}

const MODES = [['Core isolation', true], ['friend borrowing', false]];
for (const [mode, core] of MODES) {
  test(`${mode}: the transient 404 chunk followed by end_turn is a service failure, and the chunk is not told`, async t => {
    const { prompt, warn } = await lend(t, { core, turns: [{ updates: [notice(NOT_FOUND)] }] });
    const reply = await prompt();
    assert.equal(reply.result, undefined);
    assert.deepEqual([reply.error.code, reply.error.message, reply.error.data._meta.coda.failure], [-32603, NOT_FOUND, { kind: 'service_unavailable', input: 'accepted' }]);
    assert.deepEqual(reply.before, []);
    assert.match(warn.mock.calls.map(call => call.arguments[0]).join('\n'), /NOT_FOUND/);
  });

  test(`${mode}: a 5xx is a service failure whose input was accepted, an exhausted quota is quota_exhausted with its reset time`, async t => {
    const server = await lend(t, { core, turns: [{ updates: [notice(CAPACITY)] }] });
    const failed = await server.prompt();
    assert.deepEqual([failed.error.code, failed.error.message, failed.error.data._meta.coda.failure], [-32603, CAPACITY, { kind: 'service_unavailable', input: 'accepted' }]);
    assert.deepEqual(failed.before, []);
    const limited = await lend(t, { core, turns: [{ updates: [notice(`${QUOTA} Resets in 2h.`)] }] });
    const before = Date.now();
    const exhausted = await limited.prompt();
    const { kind, resetAt } = exhausted.error.data._meta.coda.failure;
    assert.equal(kind, 'quota_exhausted');
    assert.ok(Math.abs(Date.parse(resetAt) - (before + 2 * 3600_000)) < 60_000, resetAt);
    assert.equal(exhausted.result, undefined);
  });

  test(`${mode}: a usage update does not release the held chunk; anything of substance does, in order, and the turn ends well`, async t => {
    const failed = await lend(t, { core, turns: [{ updates: [notice(NOT_FOUND), usage, { sessionUpdate: 'session_info_update', title: 'T' }] }] });
    const reply = await failed.prompt();
    assert.equal(reply.error.message, NOT_FOUND);
    assert.deepEqual(reply.before, ['usage_update', 'session_info_update']);
    for (const follower of [chunk('The answer.'), thought, tool('tool_call', 'in_progress'), tool('tool_call_update', 'completed'), { sessionUpdate: 'plan', entries: [] }]) {
      const spoke = await lend(t, { core, turns: [{ updates: [notice(NOT_FOUND), usage, follower] }] });
      const ended = await spoke.prompt();
      assert.equal(ended.result.stopReason, 'end_turn', JSON.stringify(follower));
      assert.equal(ended.error, undefined);
      assert.deepEqual(ended.before, ['usage_update', held(NOT_FOUND), label({ method: 'session/update', params: { update: follower } })]);
    }
  });

  test(`${mode}: a request of agy after the held chunk lets it through first`, async t => {
    const permission = { method: 'session/request_permission', id: 'perm-1', params: { sessionId: SESSION, toolCall: { toolCallId: 'c1' }, options: [] } };
    const { prompt } = await lend(t, { core, turns: [{ updates: [notice(NOT_FOUND), permission] }] });
    const reply = await prompt();
    assert.equal(reply.result.stopReason, 'end_turn');
    assert.deepEqual(reply.before, [held(NOT_FOUND)]);
  });

  test(`${mode}: an answer that is not end_turn lets the chunk through; one that is an error drops it; session/cancel ends the held turn that way`, async t => {
    const cancelled = await lend(t, { core, turns: [{ updates: [notice(NOT_FOUND)], stopReason: 'cancelled' }] });
    const stopped = await cancelled.prompt();
    assert.equal(stopped.result.stopReason, 'cancelled');
    assert.deepEqual(stopped.before, [held(NOT_FOUND)]);
    const broken = await lend(t, { core, turns: [{ updates: [notice(NOT_FOUND)], error: { code: -32000, message: 'boom' } }] });
    const failed = await broken.prompt();
    assert.deepEqual([failed.error.code, failed.error.message], [-32000, 'boom']);
    assert.deepEqual(failed.before, []);
    const held_ = await lend(t, { core, turns: [{ updates: [notice(NOT_FOUND)], hold: true }, {}] });
    const turn = held_.asking();
    await held_.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SESSION } });
    const reply = await turn;
    assert.equal(reply.result.stopReason, 'cancelled');
    assert.deepEqual(reply.before, [held(NOT_FOUND)]);
    assert.equal(held_.run().turns.prompts.size + held_.run().turns.held.size, 0);
    assert.equal((await held_.prompt()).result.stopReason, 'end_turn', 'the next turn is not touched');
  });

  test(`${mode}: a one-line retry notice is not told; more lines, or other text around it, are the answer`, async t => {
    const { prompt, warn } = await lend(t, { core, turns: [{ updates: [retry, chunk('Done.')] }, { updates: [chunk('\n⚠ API error (attempt 1): x\nmore'), chunk('He said ⚠ API error (attempt 2): y')] }] });
    const first = await prompt();
    assert.equal(first.result.stopReason, 'end_turn');
    assert.deepEqual(first.before, ['text:Done.']);
    assert.match(warn.mock.calls.map(call => call.arguments[0]).join('\n'), /重试/);
    const second = await prompt();
    assert.deepEqual(second.before, ['text:\n⚠ API error (attempt 1): x\nmore', 'text:He said ⚠ API error (attempt 2): y']);
  });

  test(`${mode}: text that is not exactly one error line is told on; the held state of one turn is not the next's`, async t => {
    const { prompt } = await lend(t, { core, turns: [{ updates: [chunk(`⚠ ${NOT_FOUND}\nsecond line`), chunk('⚠ FOUND (code 302): moved')] }, { updates: [notice(CAPACITY)] }, {}] });
    assert.deepEqual((await prompt()).before, [`text:⚠ ${NOT_FOUND}\nsecond line`, 'text:⚠ FOUND (code 302): moved']);
    assert.equal((await prompt()).error.message, CAPACITY);
    const next = await prompt();
    assert.equal(next.result.stopReason, 'end_turn');
    assert.deepEqual(next.before, []);
  });

  test(`${mode}: end_turn with nothing said on ACP is the error the transcript ends on; a reply or a completed tool keeps it end_turn`, async t => {
    const { prompt } = await lend(t, { core, turns: [
      { steps: [input(1), apiError(2, CAPACITY)] },
      { steps: [input(3), apiError(4, 'request failed: stream idle timeout (5m0s)')] },
      { steps: [input(5), apiError(6, CAPACITY)], updates: [chunk('I tried.')] },
      { steps: [input(7), apiError(8, CAPACITY)], updates: [tool('tool_call', 'in_progress'), tool('tool_call_update', 'completed')] },
      { steps: [input(9), apiError(10, CAPACITY), answer(11)] },
      { steps: [apiError(12, CAPACITY)] },
      { steps: [input(13), apiError(14, CAPACITY)], stopReason: 'cancelled' },
      { steps: [input(15), apiError(16, NOT_FOUND)] },
    ] });
    const server = await prompt();
    assert.equal(server.result, undefined);
    assert.deepEqual([server.error.code, server.error.message, server.error.data._meta.coda.failure], [-32603, CAPACITY, { kind: 'service_unavailable', input: 'accepted' }]);
    const plain = await prompt();
    assert.deepEqual([plain.error.message, plain.error.data], ['request failed: stream idle timeout (5m0s)', undefined]);
    const spoke = await prompt();
    assert.equal(spoke.result.stopReason, 'end_turn');
    assert.deepEqual(spoke.before, ['text:I tried.']);
    const worked = await prompt();
    assert.equal(worked.result.stopReason, 'end_turn');
    assert.deepEqual(worked.before, ['tool_call:in_progress', 'tool_call_update:completed']);
    assert.equal((await prompt()).result.stopReason, 'end_turn', 'a model step after the error');
    assert.equal((await prompt()).result.stopReason, 'end_turn', 'no user input step in this turn');
    assert.equal((await prompt()).result.stopReason, 'cancelled');
    const { error } = await prompt();
    assert.deepEqual([error.code, error.message, error.data._meta.coda.failure], [-32603, NOT_FOUND, { kind: 'service_unavailable', input: 'accepted' }]);
  });

  test(`${mode}: a prompt that cannot be written is not left waiting for an answer`, async t => {
    const { run, native, stop } = await lend(t, { core, turns: [] });
    stop.abort();
    await assert.rejects(native.send({ jsonrpc: '2.0', id: 99, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: 'go' }] } }));
    assert.equal(run().turns.prompts.size, 0);
  });
}

test('Turns: a notice when no prompt of the session runs is passed on; the answer of an unknown request is left alone; clear forgets what is left', () => {
  const warned = [];
  const turns = new Turns({ warn: (kind, text) => warned.push([kind, text]) });
  const message = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: notice(NOT_FOUND) } };
  assert.deepEqual(turns.screen(message), { before: [], keep: true });
  assert.deepEqual(turns.begin(1, 's'), []);
  turns.abandon(1);
  assert.deepEqual(turns.pendingIds(), []);
  assert.deepEqual(turns.screen(message), { before: [], keep: true });
  const answer = { jsonrpc: '2.0', id: 7, result: { stopReason: 'end_turn' } };
  assert.deepEqual(turns.screen(answer), { before: [], keep: true });
  assert.equal(answer.error, undefined);
  turns.begin(2, 's');
  assert.deepEqual(turns.pendingIds(), [2]);
  assert.deepEqual(turns.screen(message), { before: [], keep: false });
  turns.dropSession('s'); // a closed session forgets what it held
  const done = { jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } };
  assert.deepEqual(turns.screen(done), { before: [], keep: true });
  assert.equal(done.error, undefined);
  assert.deepEqual(warned, []);
  turns.begin(3, 's');
  turns.screen(message);
  assert.deepEqual(turns.begin(4, 's'), [message], 'a second prompt of the session lets the chunk the first left go, at once');
  turns.screen(message);
  turns.clear();
  assert.deepEqual([turns.pendingIds(), turns.held.size], [[], 0]);
  // A Background that was given stays the caller's: clear does not end what it follows.
  let closed = 0;
  const given = new Turns({ background: { begin() {}, spoke() {}, finish: () => null, closeAll: () => closed++ }, warn() {} });
  given.begin(1, 's');
  given.clear();
  assert.equal(closed, 0);
});

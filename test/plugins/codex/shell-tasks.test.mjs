// Codex's background commands (codex-acp's AIR `async_task_spawned`) as waits (plugins/codex/agent/waits.mjs): Codex has no turn of
// its own, so a command it leaves behind is awaited inside Coda's turn only, let go as that turn ends normally (or when it is told
// outside a turn), and ended as its session is closed or the process is gone. First through the entry's wiring on CodexWaits and
// CodexQuestions, then the real entry with codex-acp and the fixture app-server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentProcess, cleared } from '../../helpers/agent.mjs';
import { CodexWaits } from '../../../plugins/codex/agent/waits.mjs';
import { CodexQuestions } from '../../../plugins/codex/agent/questions.mjs';
import { followCodexProcessExit } from '../../../plugins/codex/agent/process-exit.mjs';
import { pluginDir, resolveFrom } from '../plugin.mjs';

const update = (sessionId, u) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
const spawned = (sessionId, asyncTaskId, extra = {}) => update(sessionId, { sessionUpdate: 'async_task_spawned', asyncTaskId, name: `sleep ${asyncTaskId}`, taskType: 'shell', showInTranscript: false, canStop: true, ...extra });
const finished = (sessionId, asyncTaskId, state) => update(sessionId, { sessionUpdate: 'async_task_state_update', asyncTaskId, state });
const prompt = (id, sessionId = 'root') => ({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: '跑' }] } });
const ended = (id, stopReason = 'end_turn') => ({ jsonrpc: '2.0', id, result: { stopReason } });
// The entry's wiring (entry.mjs) without the processes: what Coda says, what codex-acp says, and what reaches each.
function wired() {
  const waits = new CodexWaits(), questions = new CodexQuestions(), coda = [], codex = [];
  const say = message => coda.push(...waits.toCoda(message));
  const toCodex = message => { const said = waits.fromCoda(message); codex.push(...said.agent); said.coda.forEach(say); };
  const pass = said => { said.agent.forEach(toCodex); said.coda.forEach(say); };
  const fromCoda = message => { waits.codaRequest(message); pass(questions.fromCoda(message)); };
  const fromAgent = message => { for (const each of waits.fromAgent(message)) pass(questions.fromAgent(each)); };
  fromCoda({ jsonrpc: '2.0', id: 100, method: 'session/load', params: { sessionId: 'root', cwd: '/', mcpServers: [] } });
  return { waits, fromCoda, fromAgent, codex, raw: () => coda,
    // What Coda was told since the last call, as `[waitId, state, awaited]` or the id of a reply.
    told: () => coda.splice(0).map(m => m.method === '_coda/wait' ? [m.params.waitId, m.params.state, m.params.awaited] : m.id) };
}

test('a command left in the background is awaited in the turn and let go before the turn\'s normal end, still stoppable, its end said once', () => {
  const { fromCoda, fromAgent, told, codex } = wired();
  fromCoda(prompt(1));
  fromAgent(spawned('root', 'cmd'));
  assert.deepEqual(told(), [['cmd', 'waiting', undefined]]);
  fromAgent(ended(1));
  assert.deepEqual(told(), [['cmd', 'waiting', false], 1]);
  // It still runs: Coda stops it as before.
  fromCoda({ jsonrpc: '2.0', id: 'stop-1', method: '_coda/wait/stop', params: { sessionId: 'root', waitId: 'cmd' } });
  assert.deepEqual(codex.at(-1), { jsonrpc: '2.0', id: 'stop-1', method: '_session/async_task/stop', params: { sessionId: 'root', asyncTaskId: 'cmd' } });
  fromAgent(finished('root', 'cmd', 'stopped'));
  fromAgent(finished('root', 'cmd', 'stopped'));
  fromAgent(finished('root', 'cmd', 'failed'));
  assert.deepEqual(told(), [['cmd', 'cancelled', undefined]]);
  // A turn after it has nothing left to let go of.
  fromCoda(prompt(2));
  fromAgent(ended(2));
  assert.deepEqual(told(), [2]);
});

const subagent = (sessionId, state) => update('root', { sessionUpdate: 'subagent_state_update', subagentSessionId: sessionId, state });
const subagentSpawned = sessionId => update('root', { sessionUpdate: 'subagent_spawned', subagentSessionId: sessionId, name: '检查', task: '查', capabilities: { cancel: true } });

test('a turn lets go of its own commands only: a native subagent\'s are awaited by its run and let go as it completes, before it is told done', () => {
  const { fromCoda, fromAgent, told, codex } = wired();
  fromCoda(prompt(1));
  fromAgent(subagentSpawned('child:generation:2'));
  fromAgent(spawned('child:generation:2', 'sub-cmd'));
  fromAgent(spawned('root', 'cmd'));
  assert.deepEqual(told(), [['child:generation:2', 'waiting', undefined], ['sub-cmd', 'waiting', undefined], ['cmd', 'waiting', undefined]]);
  // Awaited while the root turn goes on, so cancelling the parent call still stops it.
  fromCoda({ jsonrpc: '2.0', id: 'stop-1', method: '_coda/wait/stop', params: { sessionId: 'root', waitId: 'sub-cmd' } });
  assert.equal(codex.at(-1).method, '_session/async_task/stop');
  fromAgent(subagent('child:generation:2', 'completed'));
  assert.deepEqual(told(), [['sub-cmd', 'waiting', false], ['child:generation:2', 'done', undefined]]);
  fromAgent(ended(1));
  assert.deepEqual(told(), [['cmd', 'waiting', false], 1]);
  // Told after its run ended, nothing awaits it.
  fromAgent(spawned('child:generation:2', 'late'));
  assert.deepEqual(told(), [['late', 'waiting', false]]);
});

for (const state of ['cancelled', 'failed', 'disconnected'])
  test(`a native subagent that ${state} lets go of nothing, nor does the root turn's normal end`, () => {
    const { fromCoda, fromAgent, told } = wired();
    fromCoda(prompt(1));
    fromAgent(subagentSpawned('child'));
    fromAgent(spawned('child', 'sub-cmd'));
    told();
    fromAgent(subagent('child', state));
    assert.deepEqual(told(), [['child', state === 'cancelled' ? 'cancelled' : 'failed', undefined]]);
    fromAgent(ended(1));
    assert.deepEqual(told(), [1]);
    fromAgent(spawned('child', 'late'));
    assert.deepEqual(told(), [['late', 'waiting', false]]);
  });

test('a command a former generation of a subagent tells after a new one began is not awaited, nor claimed by the new run', () => {
  const { fromCoda, fromAgent, told } = wired();
  fromCoda(prompt(1));
  fromAgent(subagentSpawned('child:generation:1'));
  fromAgent(subagent('child:generation:1', 'completed'));
  fromAgent(subagentSpawned('child:generation:2'));
  told();
  fromAgent(spawned('child:generation:1', 'old'));
  fromAgent(spawned('child:generation:2', 'new'));
  assert.deepEqual(told(), [['old', 'waiting', false], ['new', 'waiting', undefined]]);
  fromAgent(subagent('child:generation:2', 'completed'));
  assert.deepEqual(told(), [['new', 'waiting', false], ['child:generation:2', 'done', undefined]]);
});

test('a prompt of Coda\'s to a subagent session awaits and lets go of its own commands only', () => {
  const { fromCoda, fromAgent, told } = wired();
  fromCoda(prompt(1));
  fromAgent(subagentSpawned('child'));
  fromAgent(spawned('child', 'by-run'));
  fromCoda(prompt(2, 'child'));
  fromAgent(spawned('child', 'by-prompt'));
  told();
  fromAgent(ended(2));
  assert.deepEqual(told(), [['by-prompt', 'waiting', false], 2]);
});

for (const [name, reply, cancel] of [['failed', { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'boom' } }], ['cancelled', ended(1, 'cancelled')],
  ['cancelled by Coda', ended(1), true]])
  test(`the normal end of a second turn does not let go of what a ${name} first turn left`, () => {
    const { fromCoda, fromAgent, told, codex } = wired();
    fromCoda(prompt(1));
    fromAgent(spawned('root', 'first'));
    told();
    if (cancel) fromCoda({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'root' } });
    fromAgent(reply);
    assert.deepEqual(told(), [1]);
    fromCoda(prompt(2));
    fromAgent(ended(2));
    assert.deepEqual(told(), [2]);
    // Still awaited, still stoppable.
    fromCoda({ jsonrpc: '2.0', id: 'stop-1', method: '_coda/wait/stop', params: { sessionId: 'root', waitId: 'first' } });
    assert.equal(codex.at(-1).method, '_session/async_task/stop');
  });

const QUESTION = update('root', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' }, _meta: { coda: { asyncQuestions: [{ title: '继续？', options: ['是', '否'] }] } } });

test('while a question card holds Coda\'s turn, the end of codex-acp\'s first prompt lets nothing go; the reply to Coda\'s does', () => {
  const { fromCoda, fromAgent, told, codex } = wired();
  fromCoda(prompt(1));
  fromAgent(spawned('root', 'cmd'));
  fromAgent(QUESTION);
  const card = told().find(id => typeof id === 'string');
  assert.ok(card);
  fromAgent(ended(1));
  assert.deepEqual(told(), [], 'codex-acp\'s prompt ended, Coda\'s has not');
  // The answer runs as a prompt of the entry\'s own in the same turn, whose end is the end of Coda\'s.
  fromCoda({ jsonrpc: '2.0', id: card, result: { action: 'accept', content: { q0: '是' } } });
  const own = codex.at(-1);
  assert.equal(own.method, 'session/prompt');
  assert.deepEqual(told(), []);
  fromAgent(ended(own.id));
  assert.deepEqual(told(), [['cmd', 'waiting', false], 1]);
});

for (const [name, reply, cancel] of [['a cancelled reply', ended(1, 'cancelled')], ['a failed reply', { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'boom' } }],
  ['a normal reply after Coda cancelled the turn', ended(1), true]])
  test(`${name} lets nothing go: the command stays awaited, and stoppable`, () => {
    const { fromCoda, fromAgent, told, codex } = wired();
    fromCoda(prompt(1));
    fromAgent(spawned('root', 'cmd'));
    told();
    if (cancel) fromCoda({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'root' } });
    fromAgent(reply);
    assert.deepEqual(told(), [1]);
    fromCoda({ jsonrpc: '2.0', id: 'stop-1', method: '_coda/wait/stop', params: { sessionId: 'root', waitId: 'cmd' } });
    assert.equal(codex.at(-1).method, '_session/async_task/stop');
  });

test('a command told outside a turn of Coda\'s is let go as it is told, and is not let go of again', () => {
  const { fromCoda, fromAgent, told } = wired();
  fromAgent(spawned('root', 'before'));
  assert.deepEqual(told(), [['before', 'waiting', false]]);
  fromCoda(prompt(1));
  fromAgent(ended(1));
  fromAgent(spawned('root', 'after'));
  assert.deepEqual(told(), [1, ['after', 'waiting', false]]);
  fromCoda(prompt(2));
  fromAgent(ended(2));
  assert.deepEqual(told(), [2]);
});

test('sleeps and subagents keep their lifecycle: never `awaited`, nothing let go as a turn ends', () => {
  const { fromCoda, fromAgent, told } = wired();
  fromCoda(prompt(1));
  fromAgent(update('root', { sessionUpdate: 'session_info_update', _meta: { coda: { sleep: { id: 's1', state: 'waiting', durationMs: 60000 } } } }));
  fromAgent(update('root', { sessionUpdate: 'subagent_spawned', subagentSessionId: 'child', name: '检查', task: '查', capabilities: { cancel: true } }));
  assert.deepEqual(told(), [['sleep:s1', 'waiting', undefined], ['child', 'waiting', undefined]]);
  fromAgent(ended(1));
  assert.deepEqual(told(), [['sleep:s1', 'done', undefined], 1]);
  fromAgent(update('root', { sessionUpdate: 'session_info_update', _meta: { coda: { sleep: { id: 's2', state: 'waiting', durationMs: 60000 } } } }));
  fromAgent(update('root', { sessionUpdate: 'subagent_spawned', subagentSessionId: 'other', name: '检查', task: '查', capabilities: {} }));
  assert.deepEqual(told(), [['sleep:s2', 'waiting', undefined], ['other', 'waiting', undefined]]);
});

test('a session closed ends its commands as cancelled before the close is answered, failed or not, the root\'s with those of its subagents', () => {
  const { fromCoda, fromAgent, told, raw } = wired();
  fromCoda(prompt(1));
  fromAgent(spawned('root', 'kept'));
  fromAgent(spawned('child', 'sub'));
  fromAgent(spawned('root', 'gone'));
  fromAgent(finished('root', 'gone', 'completed'));
  fromAgent(ended(1));
  told();
  // A subagent's session closed ends only its own.
  fromCoda({ jsonrpc: '2.0', id: 7, method: 'session/close', params: { sessionId: 'child' } });
  fromAgent({ jsonrpc: '2.0', id: 7, result: {} });
  assert.deepEqual(told(), [['sub', 'cancelled', undefined], 7]);
  // codex-acp drops its commands before it unsubscribes: a close that failed ends them too, and its error reaches Coda as it is.
  const error = { code: -32603, message: 'unsubscribe failed' };
  fromCoda({ jsonrpc: '2.0', id: 8, method: 'session/close', params: { sessionId: 'root' } });
  fromAgent({ jsonrpc: '2.0', id: 8, error });
  assert.deepEqual(raw().at(-1), { jsonrpc: '2.0', id: 8, error });
  assert.deepEqual(told(), [['kept', 'cancelled', undefined], 8]);
  // Later words of what ended are dropped, and a close of nothing left says nothing more.
  for (const state of ['stopped', 'failed', 'completed']) { fromAgent(finished('root', 'kept', state)); fromAgent(finished('child', 'sub', state)); }
  fromCoda({ jsonrpc: '2.0', id: 9, method: 'session/close', params: { sessionId: 'root' } });
  fromAgent({ jsonrpc: '2.0', id: 9, result: {} });
  assert.deepEqual(told(), [9]);
});

test('a session loaded again after its close tells the same command anew, and its end is told', () => {
  const { fromCoda, fromAgent, told } = wired();
  fromAgent(spawned('root', 'cmd'));
  fromCoda({ jsonrpc: '2.0', id: 7, method: 'session/close', params: { sessionId: 'root' } });
  fromAgent({ jsonrpc: '2.0', id: 7, result: {} });
  fromAgent(finished('root', 'cmd', 'failed'));
  fromCoda({ jsonrpc: '2.0', id: 101, method: 'session/load', params: { sessionId: 'root', cwd: '/', mcpServers: [] } });
  fromAgent(spawned('root', 'cmd'));
  fromAgent(finished('root', 'cmd', 'completed'));
  fromAgent(finished('root', 'cmd', 'completed'));
  assert.deepEqual(told(), [['cmd', 'waiting', false], ['cmd', 'cancelled', undefined], 7, ['cmd', 'waiting', false], ['cmd', 'done', undefined]]);
});

test('as Coda\'s input closes, what ends after it is cancelled, never failed', () => {
  const { waits, fromAgent, told } = wired();
  fromAgent(spawned('root', 'early'));
  told();
  waits.stopping = true;
  fromAgent(spawned('root', 'late'));
  fromAgent(finished('root', 'late', 'failed'));
  assert.deepEqual(told(), [['late', 'waiting', false], ['late', 'cancelled', undefined]]);
  assert.deepEqual(waits.endTasks('cancelled').map(m => [m.params.waitId, m.params.state]), [['early', 'cancelled']]);
});

test('as the process ends, what codex-acp failed stays failed and what it left is failed once; as input closes, what is left is cancelled once', () => {
  const { waits, fromCoda, fromAgent, told } = wired();
  fromCoda(prompt(1));
  fromAgent(spawned('root', 'told'));
  fromAgent(spawned('root', 'missed'));
  told();
  // The turn is answered with the error, which lets nothing go.
  for (const each of waits.fail('gone')) for (const out of waits.toCoda(each)) assert.deepEqual([out.id, out.error.message], [1, 'gone']);
  fromAgent(finished('root', 'told', 'failed'));
  assert.deepEqual(told(), [['told', 'failed', undefined]]);
  assert.deepEqual(waits.endTasks('failed').map(m => [m.params.waitId, m.params.state]), [['missed', 'failed']]);
  assert.deepEqual(waits.endTasks('failed'), []);
  fromAgent(finished('root', 'missed', 'failed'));
  assert.deepEqual(told(), []);
  fromAgent(spawned('root', 'last'));
  assert.deepEqual(waits.endTasks('cancelled').map(m => [m.params.waitId, m.params.state]), [['last', 'cancelled']]);
  assert.deepEqual(waits.endTasks('cancelled'), []);
});

test('the process exit patch tells the entry before stdout is flushed', async () => {
  const bundle = await readFile(resolveFrom('codex', '@agentclientprotocol/codex-acp'), 'utf8');
  assert.match(followCodexProcessExit(bundle), /codaProcessExit\.settled\(\);\s+logger\.log\("Codex process exited; ending the adapter with it"\);\s+process\.stdout\.write\(""/);
});

// The real entry with codex-acp and the fixture app-server, whose `background` turn leaves a command behind.
const fixture = fileURLToPath(new URL('./app-server-fixture.mjs', import.meta.url));
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
async function started(t) {
  const root = await mkdtemp(join(tmpdir(), 'codex-shell-')), codex = join(root, 'codex'), log = [];
  await writeFile(codex, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`); await chmod(codex, 0o700);
  await writeFile(join(root, 'died'), '');
  const peer = new AgentProcess({ command: `exec ${quote(process.execPath)} ${quote(join(pluginDir('codex'), 'agent/entry.mjs'))}`, cwd: root,
    env: { ...cleared(process.env), FAKE_CODEX_STATE: root, CODEX_PATH: codex, CODEX_HOME: join(root, 'home') }, onMessage: message => log.push(message) });
  t.after(async () => { await peer.terminate(2000); peer.kill(); await rm(root, { recursive: true, force: true }); });
  const request = (method, params) => peer.request(method, params, { timeout: 10_000, onReply: reply => log.push({ replied: method }) });
  await request('initialize', { protocolVersion: 1, clientCapabilities: { _meta: { coda: { waits: {} } } } });
  const { result: { sessionId } } = await request('session/new', { cwd: root, mcpServers: [] });
  log.splice(0);
  const waits = () => log.filter(m => m.method === '_coda/wait').map(m => [m.params.waitId, m.params.state, m.params.awaited]);
  const order = () => log.filter(m => m.replied || m.method === '_coda/wait').map(m => m.replied ?? m.method);
  const until = async done => { for (let i = 0; i < 100 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 50)); };
  const background = async () => { await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'run background' }] }); log.splice(0); };
  return { peer, request, sessionId, waits, order, until, background };
}

test('through the real entry: awaited in the turn, let go before the turn\'s reply, still stopped by Coda', async t => {
  const { request, sessionId, waits, order, until } = await started(t);
  await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'run background' }] });
  assert.deepEqual(waits(), [['command-1', 'waiting', undefined], ['command-1', 'waiting', false]]);
  assert.deepEqual(order(), ['_coda/wait', '_coda/wait', 'session/prompt']);
  const stopped = await request('_coda/wait/stop', { sessionId, waitId: 'command-1' });
  assert.deepEqual(stopped.result, {});
  await until(() => waits().length > 2);
  assert.deepEqual(waits().slice(2), [['command-1', 'cancelled', undefined]]);
});

test('through the real entry: closing the session ends what it left, before the close is answered', async t => {
  const { request, sessionId, waits, order, background } = await started(t);
  await background();
  await request('session/close', { sessionId });
  assert.deepEqual(waits(), [['command-1', 'cancelled', undefined]]);
  assert.deepEqual(order(), ['_coda/wait', 'session/close']);
});

test('through the real entry: input closing ends what is left as cancelled', async t => {
  const { peer, waits, background } = await started(t);
  await background();
  await peer.closeInput(10_000);
  assert.deepEqual(waits(), [['command-1', 'cancelled', undefined]]);
});

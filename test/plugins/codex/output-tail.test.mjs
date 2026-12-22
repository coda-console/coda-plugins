// What a running command prints, said to Coda as the content of its call (plugins/codex/agent/output-tail.mjs, by waits.mjs): first
// the rules on their own, then codex-acp's frames through CodexWaits, both on a clock the test turns, then the real entry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgentProcess, cleared } from '../../helpers/agent.mjs';
import { CodexWaits } from '../../../plugins/codex/agent/waits.mjs';
import { NOTICE, OutputTails, endOf } from '../../../plugins/codex/agent/output-tail.mjs';
import { pluginDir } from '../plugin.mjs';

const LIMIT = 16 * 1024;
function turned() {
  let now = 0; const timers = new Set();
  return { timers, setTimeout(run, ms) { const timer = { run, at: now + ms }; timers.add(timer); return timer; }, clearTimeout: timer => timers.delete(timer),
    pass(ms) {
      const end = now + ms;
      for (let next; (next = [...timers].filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0]);) { timers.delete(next); now = next.at; next.run(); }
      now = end;
    } };
}
function tails(options) {
  const clock = turned(), said = [];
  return { clock, outputs: new OutputTails((...each) => said.push(each), { clock, ...options }), said: () => said.splice(0) };
}

test('the first output is said at once, then at most once a second, the last after it pauses, and nothing without anything new', () => {
  const { clock, outputs, said } = tails();
  outputs.append('s', 'a', '1\n');
  assert.deepEqual(said(), [['s', 'a', '1\n']]);
  outputs.append('s', 'a', '2\n'); clock.pass(999); outputs.append('s', 'a', '3\n');
  assert.deepEqual(said(), []);
  clock.pass(1);
  assert.deepEqual(said(), [['s', 'a', '1\n2\n3\n']]);
  outputs.append('s', 'a', '');
  clock.pass(5000);
  assert.deepEqual([said(), clock.timers.size], [[], 0]);
  outputs.append('s', 'a', '\r\x1b[32m4');
  assert.deepEqual(said(), [['s', 'a', '1\n2\n3\n\r\x1b[32m4']], 'after a pause, at once; \\r and colours as they are');
  // Each tool of each session is on its own.
  outputs.append('s', 'b', 'x'); outputs.append('other', 'a', 'y');
  assert.deepEqual(said(), [['s', 'b', 'x'], ['other', 'a', 'y']]);
});

test('the whole output so far can be given instead of what was added; the same again is nothing new', () => {
  const { clock, outputs, said } = tails();
  outputs.replace('s', 'a', '1\n'); outputs.replace('s', 'a', '1\n2\n'); clock.pass(1000);
  assert.deepEqual(said().map(each => each[2]), ['1\n', '1\n2\n']);
  const long = 'line\n'.repeat(100_000);
  outputs.replace('s', 'a', long); clock.pass(1000); said();
  outputs.replace('s', 'a', long); clock.pass(5000);
  assert.deepEqual(said(), []);
});

test('only the end is kept: at most the limit with the notice, from a line\'s start, never from within a character', () => {
  assert.equal(endOf('a'.repeat(LIMIT), LIMIT), 'a'.repeat(LIMIT));
  const lines = Array.from({ length: 5000 }, (_, i) => `第 ${i} 行 😀`).join('\n'), end = endOf(lines, LIMIT);
  assert.ok(end.startsWith(`${NOTICE}第 `) && lines.endsWith(end.slice(NOTICE.length)) && Buffer.byteLength(end) <= LIMIT);
  assert.ok(Buffer.byteLength(end) > LIMIT - 100);
  // A cut that falls on a line's start keeps that line.
  const room = LIMIT - Buffer.byteLength(NOTICE), whole = 'b'.repeat(room - 2) + '\nc';
  assert.equal(endOf('a'.repeat(100) + '\n' + whole, LIMIT), NOTICE + whole);
  // One line longer than the limit, wherever in a character the cut falls.
  for (const character of ['é', '汉', '😀']) for (let shift = 0; shift < 4; shift++) {
    const cut = endOf(character.repeat(LIMIT) + 'x'.repeat(shift), LIMIT), rest = cut.slice(NOTICE.length);
    assert.ok(cut.startsWith(NOTICE) && Buffer.byteLength(cut) <= LIMIT && Buffer.byteLength(cut) > LIMIT - 4);
    assert.equal(rest, character.repeat((rest.length - shift) / character.length) + 'x'.repeat(shift));
  }
  assert.ok(endOf('z'.repeat(2 * LIMIT) + '\n', LIMIT).endsWith('zzz\n'), 'a line\'s end with nothing after it is no place to start');
});

test('added a piece at a time, long output is shown as the same output given whole, and what is kept stays bounded', () => {
  const { clock, outputs, said } = tails();
  let whole = '';
  for (let i = 0; i < 20_000; i++) { const piece = `第 ${i} 行 😀\n`; whole += piece; outputs.append('s', 'a', piece); }
  clock.pass(1000);
  assert.equal(said().at(-1)[2], endOf(whole, LIMIT));
  assert.ok(outputs.of('s', 'a').kept.length <= 4 * LIMIT);
});

test('after a tool ends nothing is said of it, until it is told of as new', () => {
  const { clock, outputs, said } = tails();
  outputs.append('s', 'a', '1'); outputs.append('s', 'a', '2');
  assert.equal(outputs.end('s', 'a'), true);
  assert.equal(outputs.end('s', 'quiet'), false);
  outputs.append('s', 'a', '3'); outputs.replace('s', 'a', '4'); clock.pass(5000);
  assert.deepEqual([said().length, clock.timers.size], [1, 0]);
  outputs.start('s', 'a'); outputs.append('s', 'a', '1');
  assert.deepEqual(said(), [['s', 'a', '1']]);
});

// codex-acp's frames through the class both entries run them through.
const update = (toolCallId, u, sessionId = 'root') => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, ...u } } });
const delta = (data, id = 'cmd', extra = {}, sessionId) => update(id, { ...extra, _meta: { ...extra._meta, terminal_output_delta: { data, terminal_id: id } } }, sessionId);
const begun = (id = 'cmd', sessionId) => update(id, { sessionUpdate: 'tool_call', title: 'make', status: 'in_progress', content: [{ type: 'terminal', terminalId: id }] }, sessionId);
const exit = { terminal_exit: { exit_code: 0, signal: null, terminal_id: 'cmd' } };
const ended = (output, extra = {}, id = 'cmd', sessionId) => update(id, { status: 'completed', rawOutput: { formatted_output: output, exit_code: 0 }, _meta: exit, ...extra }, sessionId);
const shown = (text, id = 'cmd', sessionId) => update(id, { content: [{ type: 'content', content: { type: 'text', text } }] }, sessionId);
function wired() {
  const clock = turned(), coda = [];
  const waits = new CodexWaits({ clock, say: message => coda.push(message) });
  waits.fromCoda({ jsonrpc: '2.0', id: 1, method: 'session/load', params: { sessionId: 'root' } });
  return { clock, waits, told: () => coda.splice(0), fromAgent: (...messages) => { for (const each of messages) coda.push(...waits.fromAgent(each)); },
    close: sessionId => { waits.codaRequest({ jsonrpc: '2.0', id: 9, method: 'session/close', params: { sessionId } }); waits.toCoda({ jsonrpc: '2.0', id: 9, result: {} }); } };
}

test('a piece of output is said as the content so far, in place of the piece', () => {
  const { clock, fromAgent, told } = wired();
  fromAgent(begun(), delta('1\n'), delta('2\n'));
  assert.deepEqual(told(), [begun(), shown('1\n')]);
  clock.pass(1000);
  assert.deepEqual(told(), [shown('1\n2\n')]);
});

test('what else a frame says goes on at once, whether or not its output is due', () => {
  const { clock, fromAgent, told } = wired();
  const extra = { title: 'make all', status: 'in_progress', _meta: { other: 1 } };
  fromAgent(delta('1\n'), delta('2\n', 'cmd', extra));
  assert.deepEqual(told(), [shown('1\n'), update('cmd', extra)]);
  clock.pass(1000);
  assert.deepEqual(told(), [shown('1\n2\n')]);
  fromAgent(update('cmd', { _meta: { mcp_output_delta: { data: 'x' } } }));
  assert.deepEqual(told(), [update('cmd', { _meta: { mcp_output_delta: { data: 'x' } } })]);
});

for (const status of ['completed', 'failed', 'cancelled'])
  test(`the end of a call (${status}) takes back the content said and keeps its full output; nothing late covers it`, () => {
    const { clock, fromAgent, told } = wired();
    fromAgent(begun(), delta('1\n'), delta('2\n'));
    told();
    fromAgent(ended('1\n2\n', { status }), delta('late'), delta('late', 'cmd', { title: 'make' }));
    clock.pass(5000);
    assert.deepEqual(told(), [ended('1\n2\n', { status, content: [] }), update('cmd', { title: 'make' })]);
    assert.equal(clock.timers.size, 0);
  });

test('the end\'s own content stands, its copy of the output as a piece is dropped, and a call that is no command\'s ends as it was', () => {
  const { fromAgent, told } = wired();
  const own = { content: [{ type: 'content', content: { type: 'text', text: '自己的' } }] };
  fromAgent(delta('1\n')); told();
  fromAgent(ended('1\n', own), ended('2\n', { _meta: { ...exit, terminal_output_delta: { data: '2\n', terminal_id: 'other' } } }, 'other'),
    update('edit', { status: 'completed' }));
  assert.deepEqual(told(), [ended('1\n', own), ended('2\n', { content: [] }, 'other'), update('edit', { status: 'completed' })]);
});

test('a command in the background goes on being shown until its call ends, though its task ends first', () => {
  const { clock, fromAgent, told } = wired();
  const task = u => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'root', update: { asyncTaskId: 'cmd', ...u } } });
  fromAgent(begun(), update('cmd', { _meta: { jetbrains: { air: { asyncTasks: { backgrounded: true } } } } }),
    task({ sessionUpdate: 'async_task_spawned', name: 'make', canStop: true, toolCallId: 'cmd' }), delta('1\n'));
  assert.deepEqual(told().at(-1), shown('1\n'));
  fromAgent(delta('2\n'), task({ sessionUpdate: 'async_task_state_update', state: 'completed' }), delta('3\n'));
  assert.deepEqual(told().map(m => m.params.state), ['done']);
  clock.pass(1000);
  assert.deepEqual(told(), [shown('1\n2\n3\n')]);
  fromAgent(ended('1\n2\n3\n'));
  assert.deepEqual(told(), [ended('1\n2\n3\n', { content: [] })]);
});

test('a session closed, and the connection gone, leave nothing kept and no timer; the root takes its subagents\' with it', () => {
  const { clock, waits, fromAgent, told, close } = wired();
  const run = () => fromAgent(delta('1', 'a'), delta('2', 'a'), delta('1', 'b', {}, 'child:generation:2'), delta('2', 'b', {}, 'child:generation:2'));
  run();
  assert.deepEqual(told(), [shown('1', 'a'), shown('1', 'b', 'child')]);
  close('child');
  assert.deepEqual([[...waits.outputs.sessions.keys()], clock.timers.size], [['root'], 1]);
  run(); close('root');
  assert.deepEqual([waits.outputs.sessions.size, clock.timers.size], [0, 0]);
  run(); told();
  waits.stopping = true; waits.endTasks('cancelled');
  run(); clock.pass(5000);
  assert.deepEqual([told(), waits.outputs.sessions.size, clock.timers.size], [[], 0, 0]);
});

test('the same frames again, in this process or the next, say the same: nothing is joined to what was said before', () => {
  const frames = [begun(), delta('1\n'), delta('2\n'), ended('1\n2\n')];
  const { fromAgent, told, close } = wired();
  fromAgent(...frames);
  const first = told();
  fromAgent(...frames);
  assert.deepEqual(told(), first);
  const next = wired();
  next.fromAgent(...frames);
  assert.deepEqual(next.told(), first);
  // Shown, then closed and loaded before it ended: its end still takes the content back.
  fromAgent(begun(), delta('1\n')); close('root'); told();
  fromAgent(ended('1\n2\n'));
  assert.deepEqual(told(), [ended('1\n2\n', { content: [] })]);
});

test('through the real entry: the output is shown while the command runs, and its end gives way to the full output', async t => {
  const fixture = fileURLToPath(new URL('./app-server-fixture.mjs', import.meta.url)), quote = value => `'${value.replaceAll("'", "'\\''")}'`;
  const root = await mkdtemp(join(tmpdir(), 'codex-output-')), codex = join(root, 'codex'), updates = [];
  await writeFile(codex, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`); await chmod(codex, 0o700);
  await writeFile(join(root, 'died'), '');
  const peer = new AgentProcess({ command: `exec ${quote(process.execPath)} ${quote(join(pluginDir('codex'), 'agent/entry.mjs'))}`, cwd: root,
    env: { ...cleared(process.env), FAKE_CODEX_STATE: root, CODEX_PATH: codex, CODEX_HOME: join(root, 'home') },
    onMessage: message => { if (message.params?.update?.toolCallId === 'command-1') updates.push(message.params.update); } });
  t.after(async () => { await peer.terminate(2000); peer.kill(); await rm(root, { recursive: true, force: true }); });
  const request = (method, params) => peer.request(method, params, { timeout: 10_000 });
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const { result: { sessionId } } = await request('session/new', { cwd: root, mcpServers: [] });
  await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'printing command' }] });
  const [start, first] = updates, last = updates.at(-1);
  assert.equal(start.sessionUpdate, 'tool_call');
  assert.deepEqual(first, { sessionUpdate: 'tool_call_update', toolCallId: 'command-1', content: [{ type: 'content', content: { type: 'text', text: '第一行\n' } }] });
  assert.deepEqual([last.status, last.content, last.rawOutput.formatted_output], ['completed', [], '第一行\n第二行\n']);
  assert.ok(updates.every(u => !u._meta?.terminal_output_delta));
});

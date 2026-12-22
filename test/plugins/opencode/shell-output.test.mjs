// What a running foreground command prints, said to Coda as the content of its call (plugins/opencode/agent/shell-output.mjs, by
// shells.mjs), on a clock the test turns and an output it holds; how the end of a real file is read. The rules of what is shown are
// Codex's (test/plugins/codex/output-tail.test.mjs), in the same file. Real OpenCode: shells-native.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OpenCodeShells } from '../../../plugins/opencode/agent/shells.mjs';
import { readEnd } from '../../../plugins/opencode/agent/shell-output.mjs';
import { NOTICE, endOf } from '../../../plugins/opencode/agent/output-tail.mjs';

const LIMIT = 16 * 1024;
const text = text => [{ type: 'content', content: { type: 'text', text } }];
const update = (toolCallId, u, sessionId = 'root') => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId, ...u } } });
const shown = (output, toolCallId = 'call', sessionId) => update(toolCallId, { content: text(output) }, sessionId);

// A root session `root` with a child `child`; `f.output` is what the command's file holds, unreadable while undefined.
function fixture() {
  let now = 0; const timers = new Set(), source = {}, said = [];
  const f = { timers, reads: 0, output: '1\n', source };
  const clock = { setTimeout(run, ms) { const timer = { run, at: now + ms }; timers.add(timer); return timer; }, clearTimeout: timer => timers.delete(timer) };
  const shells = f.shells = new OpenCodeShells({ owns: id => ['root', 'child'].includes(id), isChild: id => id === 'child',
    rootOf: id => id === 'child' ? 'root' : undefined, callId: (session, id) => session === 'child' ? `child:${id}` : id,
    say: m => said.push(m), interrupt() {}, stop: async () => true, clock,
    read: async (file, seen) => {
      f.reads++; assert.equal(file, '/out');
      await f.reading;
      if (f.output === undefined) throw new Error('ENOENT');
      return f.output === seen ? undefined : { state: f.output, text: f.output };
    } });
  f.told = () => said.splice(0);
  f.pass = async ms => {
    const end = now + ms;
    await new Promise(setImmediate); // What a reading under way found.
    for (let next; (next = [...timers].filter(t => t.at <= end).sort((a, b) => a.at - b.at)[0]);) {
      timers.delete(next); now = next.at; next.run(); await new Promise(setImmediate);
    }
    now = end;
  };
  f.event = (type, data) => shells.event({ type, data }, source);
  f.call = (id = 'call', session = 'root') => shells.fromAgent(update(id, { sessionUpdate: 'tool_call', name: 'shell', status: 'pending' }, session));
  f.created = ({ callID = 'call', session = 'root', file = '/out' } = {}) =>
    f.event('shell.created', { info: { id: 'sh_1', command: 'make', file, metadata: { sessionID: session, callID } } });
  f.exited = () => f.event('shell.exited', { id: 'sh_1', status: 'exited', exit: 0 });
  f.background = () => shells.register({ shellId: 'sh_1', sessionId: 'root', toolCallId: 'call', stoppable: true }, source);
  f.run = () => { f.call(); f.created(); };
  return f;
}

test('the Codex and OpenCode plugins carry the same output-tail.mjs', async () => {
  const [codex, opencode] = await Promise.all(['codex', 'opencode'].map(id => readFile(new URL(`../../../plugins/${id}/agent/output-tail.mjs`, import.meta.url), 'utf8')));
  assert.equal(opencode, codex);
});

test('a command that ends within a second is not read, and its end goes on as it was', async () => {
  const f = fixture(); f.run();
  await f.pass(999); f.exited();
  const end = update('call', { status: 'completed', rawOutput: { metadata: { status: 'completed', exit: 0 } } });
  assert.equal(f.shells.fromAgent(end), end);
  await f.pass(5000);
  assert.deepEqual([f.reads, f.told(), f.timers.size], [0, [], 0]);
});

test('output is said about once a second, whole each time, and nothing when there is nothing new', async () => {
  const f = fixture(); f.run();
  await f.pass(1000);
  assert.deepEqual(f.told(), [shown('1\n')]);
  f.output += '2\n'; await f.pass(500); f.output += '3\n'; await f.pass(499);
  assert.deepEqual(f.told(), []);
  await f.pass(1);
  assert.deepEqual(f.told(), [shown('1\n2\n3\n')]);
  await f.pass(5000);
  assert.deepEqual([f.told(), f.reads], [[], 7]);
  for (let i = 0; i < 50; i++) { f.output += '.'; await f.pass(100); }
  assert.equal(f.told().length, 5);
});

test('output over 16 KiB is shown from a line\'s start under the notice', async () => {
  const f = fixture(); f.output = '第一行 😀\n'.repeat(5000); f.run();
  await f.pass(1000);
  const [{ params: { update: { content: [{ content: { text: said } }] } } }] = f.told();
  assert.ok(said.startsWith(`${NOTICE}第一行 😀\n`) && Buffer.byteLength(said) <= LIMIT);
});

const stops = {
  'the command exits': f => f.exited(),
  'its call completes': f => f.shells.fromAgent(update('call', { status: 'completed', content: text('all') })),
  'its call fails': f => f.shells.fromAgent(update('call', { status: 'failed', content: text('all') })),
  'it moves to the background': f => f.background(),
  'the turn is cancelled': f => f.shells.fromCoda({ method: 'session/cancel', params: { sessionId: 'root' } }),
  'the session is closed': f => f.shells.fromCoda({ id: 1, method: 'session/close', params: { sessionId: 'root' } }),
  'the native plugin is gone': f => f.shells.disconnected(f.source),
};
for (const [why, stop] of Object.entries(stops))
  test(`once ${why} nothing more is read or said, not even what was being read`, async () => {
    const f = fixture(); f.run();
    await f.pass(1000); f.told();
    let read; f.reading = new Promise(resolve => { read = resolve; });
    f.output += '2\n'; await f.pass(1000);
    assert.equal(f.reads, 2);
    stop(f); f.told(); read(); await f.pass(5000);
    assert.deepEqual([f.told(), f.reads, f.timers.size], [[], 2, 0]);
  });

test('the end\'s own content stands; without any, what was said as it ran is taken back, however the reading stopped', async () => {
  for (const stop of [() => {}, stops['the command exits'], stops['the turn is cancelled'], stops['the native plugin is gone']]) {
    const f = fixture(); f.run(); await f.pass(1000); stop(f);
    const end = { status: 'completed', rawOutput: { metadata: { status: 'completed', exit: 0 } } };
    assert.deepEqual(f.shells.fromAgent(update('call', end)), update('call', { ...end, content: [] }));
  }
  const f = fixture(); f.run(); await f.pass(1000);
  const end = update('call', { status: 'completed', content: text('1\n2\n') });
  assert.equal(f.shells.fromAgent(end), end);
});

test('a child\'s command is said to the child under its call\'s name there, until the child or its root is closed', async () => {
  for (const closed of ['child', 'root']) {
    const f = fixture(); f.call('child:call', 'child'); f.created({ session: 'child' });
    await f.pass(1000);
    assert.deepEqual(f.told(), [shown('1\n', 'child:call', 'child')]);
    f.shells.fromCoda({ method: 'session/cancel', params: { sessionId: 'root' } });
    f.output += '2\n'; await f.pass(1000);
    assert.deepEqual(f.told(), [shown('1\n2\n', 'child:call', 'child')], 'a background child outlives its root\'s turn');
    f.shells.fromCoda({ id: 1, method: 'session/close', params: { sessionId: closed } });
    f.output += '3\n'; await f.pass(5000);
    assert.deepEqual([f.told(), f.timers.size], [[], 0]);
  }
});

test('a command whose call ACP has not told of, by that name in that session, has nothing said', async () => {
  const f = fixture(); f.call(); f.call('child:other', 'child'); f.created({ session: 'child' });
  await f.pass(3000);
  assert.deepEqual(f.told(), []);
});

test('no file, no call or an unreadable file leaves the command as it was', async () => {
  for (const info of [{ file: undefined }, { file: 7 }, { callID: undefined }, { callID: 7 }]) {
    const f = fixture(); f.call();
    f.event('shell.created', { info: { id: 'sh_1', file: '/out', ...info, metadata: { sessionID: 'root', callID: 'callID' in info ? info.callID : 'call' } } });
    await f.pass(3000);
    assert.deepEqual([f.told(), f.reads, f.timers.size], [[], 0, 0]);
  }
  const f = fixture(); f.output = undefined; f.run();
  await f.pass(3000); f.exited();
  assert.deepEqual([f.told(), f.timers.size], [[], 0]);
});

test('only the end of a file is read, only when it changed, and never half a character', async t => {
  const root = await mkdtemp(join(tmpdir(), 'opencode-output-')), file = join(root, 'out');
  t.after(() => rm(root, { recursive: true, force: true }));
  await assert.rejects(readEnd(file), { code: 'ENOENT' });
  for (const character of ['a', 'é', '汉', '😀']) for (let shift = 0; shift < 4; shift++) for (const size of [LIMIT - 8, LIMIT, LIMIT + 8, 4 * LIMIT]) {
    const whole = character.repeat(size / Buffer.byteLength(character)) + 'x'.repeat(shift);
    await writeFile(file, whole);
    const { state, text } = await readEnd(file);
    assert.equal(endOf(text, LIMIT), endOf(whole, LIMIT));
    assert.ok(text.length <= LIMIT + 4);
    assert.equal(await readEnd(file, state), undefined);
  }
  await writeFile(file, Buffer.from('一二三').subarray(0, 8));
  assert.equal((await readEnd(file)).text, '一二');
  await writeFile(file, '');
  assert.equal((await readEnd(file)).text, '');
});

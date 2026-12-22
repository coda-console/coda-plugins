// A turn agy ends with `end_turn` on a text that stops at a colon: the ordinary and the borrowed entry ask agy once, by a prompt of their own,
// to go on, and answer Coda's prompt with what comes of that. The fake agy plays one item of FAKE_AGY_TURN for each prompt it gets.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgentProcess } from '../../helpers/agent.mjs';
import { layerFixture } from '../../helpers/nocturne-fixture.mjs';
import { manifest } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { Turns } from '../../../plugins/antigravity/agent/turns.mjs';
import { CHILD, COMMAND, acp, answer, apiError, finished, input, record, running } from './background-fixture.mjs';
import { session as fakeSession } from './ids.mjs';

const S1 = fakeSession(1);
const FIXTURE = fileURLToPath(new URL('./fixture.mjs', import.meta.url));
const quote = s => `'${s.replaceAll("'", "'\\''")}'`;
const chunk = (text, messageId) => ({ sessionUpdate: 'agent_message_chunk', ...(messageId && { messageId }), content: { type: 'text', text } });
const thought = { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hm' } };
const usageUpdate = { sessionUpdate: 'usage_update', used: 10, size: 100 };
const tool = (status, more = {}) => ({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'view_file', kind: 'read', title: 'x', status, ...more });
const permission = { method: 'session/request_permission', id: 'perm-1', params: { sessionId: S1, toolCall: { toolCallId: 'c9' }, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] } };
const HALF = '动手前只确认两个小决策：';
const REST = { updates: [chunk('1. 用哪个库？', 'm2')] };
const DIAGNOSTICS = { v: 1, substrate: 'nocturne', engine: 'hardware', runnerVersion: 'test', restored: true };

// A lending runner that runs the fake agy on its own standard streams.
function runner(home, env) {
  const hash = data => createHash('sha256').update(data).digest('hex');
  const files = { nocturne: 'nocturne', 'nocturne-lend': `#!${process.execPath}
import { spawn } from 'node:child_process';
import { Socket } from 'node:net';
if (process.argv[2] === 'version') {
  console.log(JSON.stringify({ schema: 'nocturne-lend-version@1', version: 'test', protocols: ['lend@1'],
    features: ['workspace', 'credentials', 'idle-snapshot', 'mcp-forward', 'credential-writeback'] }));
} else {
  const channel = new Socket({ fd: 4 });
  const say = (method, params) => channel.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\\n');
  say('readiness', { installed: true, credentials: 'ready' });
  say('state', { phase: 'running', session: 'test', engine: 'hardware', restored: true });
  const agy = spawn(process.execPath, [${JSON.stringify(FIXTURE)}, 'acp'], { stdio: 'inherit', env: ${JSON.stringify(env)} });
  process.on('SIGTERM', () => agy.kill());
  channel.on('data', () => agy.kill());
  agy.on('close', code => process.exit(code ?? 0));
}
` };
  const artifacts = Object.entries(files).map(([name, data]) => {
    writeFileSync(join(home, name), data, { mode: 0o700 });
    return { name, path: name, size: Buffer.byteLength(data), sha256: hash(data) };
  });
  const path = join(home, 'manifest.json'), bytes = JSON.stringify({ schema: 'nocturne-release@1', artifacts });
  writeFileSync(path, bytes);
  return layerFixture(path, hash(bytes));
}

// One session of an entry whose agy plays `turns` (or what `turns(dir)` gives, `dir` being the session's own files). `sent` are the prompts agy got.
async function open(t, entry, turns, { waits = false } = {}) {
  const messages = [];
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'antigravity-go-on-')));
  const dir = join(home, `.gemini/antigravity-cli/brain/${S1}/.system_generated`);
  mkdirSync(join(dir, 'logs'), { recursive: true });
  writeFileSync(join(dir, 'logs/transcript.jsonl'), '');
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin/agy'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(FIXTURE)}\n`, { mode: 0o755 });
  const fake = { FAKE_AGY_TURN: JSON.stringify(typeof turns === 'function' ? turns(dir) : turns), FAKE_AGY_PROMPTS: join(home, 'prompts') };
  const { command, isolated } = manifest('antigravity').contributes.agents[0];
  const p = new AgentProcess({ onMessage: m => messages.push(m), command: entry === 'ordinary' ? command : isolated.command, cwd: home,
    env: { ...process.env, HOME: home, CODA_TOOLS: JSON.stringify({ agy: join(home, 'bin/agy') }), CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('antigravity'),
      ...(entry === 'ordinary' ? fake : { ...runner(home, fake), CODA_ISOLATED_DIR: home, CODA_ISOLATED_MCP: 'unused' }) } });
  // Every answer the entry writes, to see that no id but Coda's is among them.
  const answered = [];
  p.child.stdout.on('data', data => answered.push(data));
  t.after(async () => { await p.terminate(1500); p.kill(); rmSync(home, { recursive: true, force: true }); });
  await p.request('initialize', { protocolVersion: 1, clientCapabilities: waits ? { _meta: { coda: { waits: {} } } } : {} }, { timeout: 5000, id: 'init' });
  await p.request('session/new', { cwd: '/work', mcpServers: [] }, { timeout: 5000, id: 'new' });
  const prompt = (id = 'coda-1') => p.request('session/prompt', { sessionId: S1, prompt: [{ type: 'text', text: 'go' }] }, { timeout: 5000, id });
  const sent = () => existsSync(join(home, 'prompts')) ? readFileSync(join(home, 'prompts'), 'utf8').trim().split('\n').map(JSON.parse) : [];
  const until = async check => { for (const end = Date.now() + 5000; !check(); await new Promise(resolve => setTimeout(resolve, 10))) assert.ok(Date.now() < end, 'timed out'); };
  return { p, prompt, sent, until, messages,
    ids: () => Buffer.concat(answered).toString().trim().split('\n').filter(Boolean).map(JSON.parse).filter(m => !m.method).map(m => m.id),
    texts: () => messages.map(m => m.params?.update).filter(u => u?.sessionUpdate === 'agent_message_chunk').map(u => u.content.text) };
}

for (const entry of ['ordinary', 'isolated']) {
  test(`${entry}: a turn that stops at a colon is gone on with, and Coda's prompt is answered once, under its own id`, async t => {
    const usage = (n, more) => ({ inputTokens: n, outputTokens: 2 * n, cachedReadTokens: 3 * n, thoughtTokens: n, totalTokens: 6 * n, ...more });
    const s = await open(t, entry, [
      { updates: [chunk('**动手前只确认'), chunk('两个小决策：'), chunk('**\n\n'), thought, usageUpdate], result: { usage: usage(100, { cachedWriteTokens: 7 }), _meta: { kept: 1, both: 1 } } },
      { ...REST, result: { usage: usage(1), _meta: { both: 2, added: 3 } } }, { updates: [chunk('好的。')] }]);
    const reply = await s.prompt();
    assert.equal(reply.result.stopReason, 'end_turn');
    assert.deepEqual(reply.result.usage, usage(101, { cachedWriteTokens: 7 }), 'agy counts each prompt on its own: the two add up');
    assert.deepEqual(reply.result._meta, { kept: 1, both: 2, added: 3, ...(entry === 'isolated' && { coda: { runtimeDiagnostics: DIAGNOSTICS } }) });
    assert.deepEqual(s.texts(), ['**动手前只确认', '两个小决策：', '**\n\n', '1. 用哪个库？']);
    const [first, second] = s.sent();
    assert.equal(first.id, 'coda-1');
    assert.match(second.id, /^coda-antigravity-go-on-/);
    assert.equal(second.params.sessionId, S1);
    assert.match(second.params.prompt[0].text, /由 Coda 自动发出，不是用户说的.*停在冒号.*不要重复.*提问工具/);
    // The next prompt is a turn of its own.
    assert.equal((await s.prompt('coda-2')).result.stopReason, 'end_turn');
    assert.deepEqual(s.sent().map(m => m.id), ['coda-1', second.id, 'coda-2']);
    assert.deepEqual(s.ids(), ['init', 'new', 'coda-1', 'coda-2']);
    await s.until(() => /停在冒号/.test(s.p.stderr));
  });

  test(`${entry}: a turn is gone on with once, even if it stops at a colon again; the next one may be again`, async t => {
    const s = await open(t, entry, { updates: [chunk('Two things:')] });
    assert.equal((await s.prompt()).result.stopReason, 'end_turn');
    assert.equal(s.sent().length, 2);
    assert.equal((await s.prompt('coda-2')).result.stopReason, 'end_turn');
    assert.equal(s.sent().length, 4);
    assert.deepEqual(s.ids(), ['init', 'new', 'coda-1', 'coda-2']);
  });

  test(`${entry}: a cancel while agy goes on ends Coda's prompt as cancelled`, async t => {
    // However agy answers the cancel: as it should, too late, or with an error.
    for (const answer of [{}, { result: { stopReason: 'end_turn' } }, { error: { code: -32000, message: 'stopped' } }]) {
      const s = await open(t, entry, [{ updates: [chunk(HALF)], result: { usage: { inputTokens: 5 } } }, { ...REST, ...answer, hold: true }]);
      const reply = s.prompt();
      await s.until(() => s.texts().length === 2);
      s.p.notify('session/cancel', { sessionId: S1 });
      const { result } = await reply;
      assert.deepEqual([result.stopReason, result.usage], ['cancelled', { inputTokens: 5 }], JSON.stringify(answer));
      assert.deepEqual(s.ids(), ['init', 'new', 'coda-1']);
    }
  });

  test(`${entry}: a turn Coda is cancelling is not gone on with, though agy answers end_turn`, async t => {
    const s = await open(t, entry, { updates: [chunk(HALF)], hold: true, result: { stopReason: 'end_turn' } });
    const reply = s.prompt();
    await s.until(() => s.texts().length === 1);
    s.p.notify('session/cancel', { sessionId: S1 });
    assert.equal((await reply).result.stopReason, 'end_turn');
    assert.equal(s.sent().length, 1);
  });

  test(`${entry}: whatever goes wrong while agy goes on leaves the turn as it ended before, with a line in the log`, async t => {
    const usage = { inputTokens: 5, outputTokens: 6 };
    for (const wrong of [{ error: { code: -32000, message: 'boom' } }, { updates: [chunk('\n⚠ UNAVAILABLE (code 503): No capacity\n')] }, { exit: 3 }]) {
      const s = await open(t, entry, [{ updates: [chunk(HALF)], result: { usage } }, wrong]);
      const { result, error } = await s.prompt();
      assert.equal(error, undefined, JSON.stringify(wrong));
      assert.deepEqual([result.stopReason, result.usage], ['end_turn', usage]);
      assert.deepEqual(result._meta, entry === 'isolated' ? { coda: { runtimeDiagnostics: DIAGNOSTICS } } : undefined);
      assert.deepEqual(s.texts(), [HALF]);
      assert.deepEqual(s.ids(), ['init', 'new', 'coda-1']);
      await s.until(() => /接着写时出错/.test(s.p.stderr));
    }
  });

  test(`${entry}: any other end of a turn is answered as it is`, async t => {
    const done = tool('completed');
    for (const [why, turn] of Object.entries({
      'no text': {},
      'another ending': { updates: [chunk('好了。')] },
      'text after the colon': { updates: [chunk(HALF), chunk('用 A。')] },
      'a colon in code': { updates: [chunk('运行 `make all:`')] },
      'a tool after the colon': { updates: [chunk(HALF), done] },
      'a plan after the colon': { updates: [chunk(HALF), { sessionUpdate: 'plan', entries: [] }] },
      'another stop reason': { updates: [chunk(HALF)], result: { stopReason: 'max_tokens' } },
      'a cancelled turn': { updates: [chunk(HALF)], result: { stopReason: 'cancelled' } },
      'a call still open': { updates: [tool('in_progress'), chunk(HALF)] },
      'a sub-agent that may still run': { updates: [tool('completed', { name: 'invoke_subagent' }), chunk(HALF)] },
      'a request not answered': { updates: [permission, chunk(HALF)] },
    })) {
      const s = await open(t, entry, turn);
      assert.equal((await s.prompt()).result.stopReason, turn.result?.stopReason ?? 'end_turn', why);
      assert.equal(s.sent().length, 1, why);
    }
    for (const turn of [{ updates: [chunk(HALF)], error: { code: -32000, message: 'boom' } }, { updates: [chunk(HALF), chunk('⚠ UNAVAILABLE (code 503): No capacity')] }]) {
      const s = await open(t, entry, turn);
      assert.ok((await s.prompt()).error);
      assert.equal(s.sent().length, 1);
    }
  });

  test(`${entry}: a tool that ended and a request that was answered before the colon do not keep the turn from being gone on with`, async t => {
    const s = await open(t, entry, [{ updates: [tool('in_progress'), tool('completed', { sessionUpdate: 'tool_call_update' }), permission, chunk(HALF)], hold: true }, { updates: [chunk(HALF)] }, REST]);
    const reply = s.prompt();
    await s.until(() => s.texts().length === 1);
    s.p.respond('perm-1', { outcome: { outcome: 'selected', optionId: 'a' } });
    s.p.notify('session/cancel', { sessionId: S1 });
    assert.equal((await reply).result.stopReason, 'cancelled');
    assert.equal(s.sent().length, 1);
    assert.equal((await s.prompt('coda-2')).result.stopReason, 'end_turn');
    assert.equal(s.sent().length, 3);
  });
}

test('ordinary: with the files of the session, a sub-agent or a command that still runs, or an error agy ended on, keeps the turn as it is', async t => {
  const agents = await open(t, 'ordinary', dir => ({ updates: [chunk(HALF)], files: { [join(dir, `subagents/${CHILD}.json`)]: record() } }), { waits: true });
  assert.equal((await agents.prompt()).result.stopReason, 'end_turn');
  assert.equal(agents.sent().length, 1);
  const command = await open(t, 'ordinary', dir => ({ updates: [acp('tool_call', 'in_progress', { input: { IsDaemon: true } }), chunk(HALF)], file: join(dir, 'logs/transcript.jsonl'), steps: [input(1), running(2, COMMAND)] }), { waits: true });
  assert.equal((await command.prompt()).result.stopReason, 'end_turn');
  assert.equal(command.sent().length, 1);
  // The sub-agent whose card is all ACP says of it is known to have ended, or not to be there: the files are what counts.
  const none = await open(t, 'ordinary', [{ updates: [tool('completed', { name: 'invoke_subagent' }), chunk(HALF)] }, REST], { waits: true });
  assert.equal((await none.prompt()).result.stopReason, 'end_turn');
  assert.equal(none.sent().length, 2);
  // The step of an error in the transcript of the prompt to go on is that prompt's.
  const failed = await open(t, 'ordinary', dir => [{ updates: [chunk(HALF)] }, { file: join(dir, 'logs/transcript.jsonl'), steps: [input(1), apiError(2)] }], { waits: true });
  assert.equal((await failed.prompt()).result.stopReason, 'end_turn');
  assert.equal(failed.sent().length, 2);
  // Of the turn itself: the error it ended on keeps it as it is, though it said something; one that agy got over does not.
  const steps = [input(1), apiError(2)];
  for (const [after, prompts] of [[[], 1], [[answer(3)], 2]]) {
    const s = await open(t, 'ordinary', dir => [{ updates: [chunk(HALF)], file: join(dir, 'logs/transcript.jsonl'), steps: [...steps, ...after] }, REST]);
    assert.equal((await s.prompt()).result.stopReason, 'end_turn');
    assert.equal(s.sent().length, prompts);
  }
});

test('ordinary: an error the prompt to go on ended on, after it said something, leaves the turn as it ended before, with a line in the log', async t => {
  const s = await open(t, 'ordinary', dir => [{ updates: [chunk(HALF)], result: { _meta: { from: 1 } } },
    { ...REST, result: { _meta: { from: 2 } }, file: join(dir, 'logs/transcript.jsonl'), steps: [input(1), apiError(2)] }]);
  const { result, error } = await s.prompt();
  assert.deepEqual([error, result.stopReason, result._meta], [undefined, 'end_turn', { from: 1 }]);
  assert.deepEqual(s.texts(), [HALF, '1. 用哪个库？']);
  await s.until(() => /接着写时出错/.test(s.p.stderr));
});

test('ordinary: a command in the background that the transcript says has ended does not keep the turn as it is, though its card is still open', async t => {
  const s = await open(t, 'ordinary', dir => [{ updates: [acp('tool_call', 'in_progress'), chunk(HALF)], file: join(dir, 'logs/transcript.jsonl'), steps: [input(1), running(2, COMMAND), finished(2)] }, REST], { waits: true });
  assert.equal((await s.prompt()).result.stopReason, 'end_turn');
  assert.equal(s.sent().length, 2);
});

test('Turns: with another prompt of the session waiting, or nothing to write to agy any more, the answer is passed on', () => {
  const update = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: chunk(HALF) } };
  const play = (input, ...others) => {
    const turns = new Turns({ input, warn() {} });
    turns.begin(1, 's');
    for (const [id, session] of others) turns.begin(id, session);
    turns.screen(structuredClone(update));
    return turns.screen({ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn' } }).keep;
  };
  const written = [];
  const input = () => ({ write: line => written.push(line) });
  assert.equal(play(input, [2, 's']), true);
  assert.equal(play(() => null), true);
  assert.equal(play(undefined), true, 'the packaged entry gives none');
  assert.deepEqual(written, []);
  assert.equal(play(input, [2, 'other']), false);
  assert.equal(written.length, 1);
});

test('ordinary: a permission the entry answers itself in `full` is no request left open', async t => {
  const s = await open(t, 'ordinary', [{ updates: [permission, chunk(HALF)] }, REST]);
  await s.p.request('session/set_mode', { sessionId: S1, modeId: 'full' }, { timeout: 5000 });
  assert.equal((await s.prompt()).result.stopReason, 'end_turn');
  assert.equal(s.sent().length, 2);
});

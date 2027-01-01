// What a Codex session has used and not handed over yet, told as its turns go (agent/usage.mjs toldAsItGoes, live-usage.mjs): from event
// sequences, and over the entries' own output against the fake app-server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { AgentProcess } from '../../helpers/agent.mjs';
import { codexUsage, toldAsItGoes } from '../../../plugins/codex/agent/usage.mjs';
import { openIsolated } from '../../../plugins/codex/lib/isolated-session.mjs';
import { pluginDir } from '../plugin.mjs';
import { TAKES, audit, liveOf, tokens } from '../live-usage.mjs';

const MODEL = 'gpt-5.5', FIELDS = ['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens', 'reasoningOutputTokens'];
// A session of the usage's: each call's count told with the thread's so far; what is written to Coda, in order.
function opened(t, { params = TAKES, state = {} } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-31T10:05:00Z') });
  const usages = codexUsage({ now: Date.now }), messages = [], prompts = [], totals = new Map(), write = message => messages.push(message), live = toldAsItGoes(write, usages);
  const session = { sessionId: 's', codaModel: MODEL, codaRequested: null, ...state };
  live.fromCoda({ method: 'initialize', id: 'init', params });
  const say = message => { write(message); live.written(message); };
  return { usages, messages, session, say, tick: ms => t.mock.timers.tick(ms), told: () => audit(messages, prompts, 's'),
    prompt(id) { prompts.push(id); live.fromCoda({ method: 'session/prompt', id, params: { sessionId: 's' } }); usages.began(session); usages.notice('s', { method: 'turn/started', params: { turn: { id } } }); },
    used(turnId, input, output, threadId = 's') {
      const last = { inputTokens: input, outputTokens: output }, total = totals.get(threadId) ?? totals.set(threadId, Object.fromEntries(FIELDS.map(field => [field, 0]))).get(threadId);
      total.inputTokens += input; total.outputTokens += output;
      usages.notice('s', { method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { last, total: { ...total } } } });
    },
    ended(turnId, input, output, threadId = 's') { usages.notice('s', { method: 'rawResponse/completed', params: { threadId, turnId, usage: { inputTokens: input, outputTokens: output } } }); },
    answer(id) { const usage = usages.take(session); say({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', ...(usage && { usage }) } }); } };
}
const count = (inputTokens, outputTokens, more = {}) => ({ ...more, inputTokens, outputTokens, cachedReadTokens: 0, cachedWriteTokens: 0 });
const whole = (inputTokens, outputTokens, more = {}) => ({ totalTokens: inputTokens + outputTokens, ...count(inputTokens, outputTokens), thoughtTokens: 0, ...more });

test('each request adds to what is told, a second apart at most; right after the answer none is left, and the next turn counts from there', t => {
  const c = opened(t);
  c.prompt(1); c.used(1, 100, 10); c.used(1, 50, 5); c.tick(1000); c.used(1, 1, 1); c.answer(1); c.tick(5000);
  c.prompt(2); c.used(2, 7, 1); c.answer(2);
  assert.deepEqual(c.told(), [['live', whole(100, 10)], ['live', whole(150, 15)], ['batch', whole(151, 16)], ['live', null],
    ['live', whole(7, 1)], ['batch', whole(7, 1)], ['live', null]]);
});
test('a response is told as it ends, before the tools it called have run; its count, when it comes, adds nothing, and answers tell the counts alone', t => {
  const c = opened(t);
  c.ended('before', 7000, 700);   // a turn this process saw no start of
  c.prompt(1); c.ended(1, 100, 10); c.tick(600_000); c.used(1, 100, 10); c.tick(1000); c.ended(1, 200, 20); c.used(1, 200, 20); c.tick(1000);
  c.ended(1, 5, 0, 'child'); c.tick(1000); c.answer(1); c.used(1, 5, 0, 'child'); c.prompt(2); c.answer(2);
  // The first is told again with its time, once the ten minutes it was used in are over.
  assert.deepEqual(c.told().map(([kind, usage]) => [kind, usage && tokens(usage)]), [['live', 110], ['live', 110], ['live', 330], ['live', 335], ['batch', 330], ['live', 5], ['batch', 5], ['live', null]]);
});
test('a client that does not take it is told none, and its answers are the same', t => {
  const c = opened(t, { params: { protocolVersion: 1 } });
  c.prompt(1); c.used(1, 100, 10); c.answer(1); c.tick(5000);
  assert.deepEqual(c.messages, [{ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn', usage: whole(100, 10) } }]);
});
test('what an answer has taken is told until it is written; a prompt with nothing used is followed by none all the same', t => {
  const c = opened(t);
  c.prompt(1); c.used(1, 100, 10);
  const usage = c.usages.take(c.session);
  c.used(1, 5, 0); c.tick(1000);
  assert.deepEqual(liveOf(c.messages.at(-1)), whole(105, 10));
  c.say({ jsonrpc: '2.0', id: 1, result: { usage } });
  c.prompt(2); c.answer(2);
  c.prompt(3); c.answer(3);
  assert.deepEqual(c.told().slice(2), [['batch', whole(100, 10)], ['live', whole(5, 0)], ['batch', whole(5, 0)], ['live', null], ['batch', undefined], ['live', null]]);
});
test('a failed prompt hands it over with its error; an error that cannot carry it leaves it told', t => {
  class RequestError extends Error { constructor(code, message, data) { super(message); Object.assign(this, { code, data }); } }
  const c = opened(t), fail = (id, data) => { const { code, message, data: told } = c.usages.failed(new RequestError(-32603, 'x', data), c.session, RequestError); c.say({ jsonrpc: '2.0', id, error: { code, message, data: told } }); };
  c.prompt(1); c.used(1, 10, 1); fail(1, {});
  c.prompt(2); c.used(2, 20, 2); fail(2, 'only text');
  c.prompt(3); c.answer(3);
  assert.deepEqual(c.told(), [['live', whole(10, 1)], ['batch', whole(10, 1)], ['live', null], ['batch', undefined], ['live', whole(20, 2)], ['batch', whole(20, 2)], ['live', null]]);
});
test('over ten minutes\' end both tell each its tokens at one time, on the model asked', t => {
  const c = opened(t), parts = [count(100, 10, { asked: MODEL, at: '2026-12-31T10:05:00.000Z' }), count(5, 1, { asked: MODEL, at: '2026-12-31T10:12:00.000Z' })];
  c.prompt(1); c.used(1, 100, 10); c.tick(7 * 60_000); c.used(1, 5, 1); c.answer(1);
  assert.deepEqual(c.told(), [['live', whole(100, 10)], ['live', whole(105, 11, { breakdown: parts })], ['batch', whole(105, 11, { breakdown: parts })], ['live', null]]);
});
const at = (time, input, output) => count(input, output, { asked: MODEL, at: `2026-12-31T${time}.000Z` });
test('a request is of the time its response ended, not of when the tools it called had run: as the turn goes and in the answer, each of the turn on its own', t => {
  const c = opened(t);
  c.prompt(1); c.ended(1, 100, 10); c.tick(7 * 60_000); c.used(1, 100, 10); c.tick(1000);
  c.ended(1, 50, 5); c.tick(1000); c.used(1, 50, 5); c.tick(10 * 60_000); c.ended(1, 7, 1); c.used(1, 7, 1); c.tick(1000); c.answer(1);
  const first = whole(100, 10, { breakdown: [at('10:05:00', 100, 10)] }), two = whole(150, 15, { breakdown: [at('10:05:00', 100, 10), at('10:12:01', 50, 5)] });
  const all = whole(157, 16, { breakdown: [at('10:05:00', 100, 10), at('10:12:01', 50, 5), at('10:22:02', 7, 1)] });
  assert.deepEqual(c.told(), [['live', whole(100, 10)], ['live', first], ['live', two], ['live', all], ['batch', all], ['live', null]]);
});
test('what a count adds past the responses told of is of when it came, and they take no more of it than it adds, count by count', t => {
  const c = opened(t);
  c.prompt(1); c.ended(1, 100, 10); c.tick(7 * 60_000); c.used(1, 130, 4); c.answer(1);
  c.prompt(2); c.ended(2, 20, 2); c.tick(10 * 60_000); c.ended(2, 30, 3); c.tick(10 * 60_000); c.used(2, 60, 6); c.answer(2);
  c.prompt(3); c.used(3, 9, 1); c.answer(3);
  assert.deepEqual(c.told().filter(([kind]) => kind === 'batch').map(([, usage]) => usage), [whole(130, 4, { breakdown: [at('10:05:00', 100, 4), at('10:12:00', 30, 0)] }),
    whole(60, 6, { breakdown: [at('10:12:00', 20, 2), at('10:22:00', 30, 3), at('10:32:00', 10, 1)] }), whole(9, 1)]);
});
test('a thread whose responses are not told of has each count of when it came, as before', t => {
  const c = opened(t);
  c.prompt(1); c.tick(7 * 60_000); c.used(1, 100, 10); c.tick(10 * 60_000); c.used(1, 50, 5); c.answer(1);
  assert.deepEqual(c.told().at(-2), ['batch', whole(150, 15, { breakdown: [at('10:12:00', 100, 10), at('10:22:00', 50, 5)] })]);
});
test('on a model service both tell the service and the model asked', t => {
  const requested = { service: 'coda://openai-responses/11111111-1111-4111-8111-111111111111', asked: 'glm' }, c = opened(t, { state: { codaModel: 'models/x/glm', codaRequested: requested } });
  c.prompt(1); c.used(1, 10, 1); c.answer(1);
  const live = liveOf(c.messages[0]);
  assert.deepEqual([live.service, live.asked], [requested.service, 'glm']);
});
test('a replayed count, and one of a thread not told of, tell nothing; a subagent told of after counts then', t => {
  const c = opened(t);
  c.used('before', 9000, 900);
  c.prompt(1);
  const at = { threadId: 'child', turnId: 'c1' };
  c.usages.held({ method: 'turn/started', params: { threadId: 'child', turn: { id: 'c1' } } });
  c.usages.held({ method: 'thread/tokenUsage/updated', params: { ...at, tokenUsage: { last: { inputTokens: 3 }, total: { inputTokens: 3 } } } });
  assert.deepEqual(c.messages, []);
  c.usages.claim('s', 'child');
  assert.equal(tokens(liveOf(c.messages[0])), 3);
});

const fixture = fileURLToPath(new URL('./app-server-fixture.mjs', import.meta.url)), quote = value => `'${value.replaceAll("'", "'\\''")}'`;
// An entry against the fake app-server: every message it writes, in order.
async function entry(t, { sealed, params = TAKES, env }) {
  const root = await mkdtemp(join(tmpdir(), 'codex-live-')), codex = join(root, 'codex');
  await writeFile(codex, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`); await chmod(codex, 0o700);
  await writeFile(join(root, 'died'), '');
  const script = `import { startIsolatedAcp } from '${new URL('../../../plugins/codex/agent/sealed-entry.mjs', import.meta.url)}';
    await startIsolatedAcp({ root: process.cwd(), workspace: '/workspace/view/ws', mounted: true, lend: {},
      launch: { command: process.execPath, args: ['--import', 'data:text/javascript,process.send({})', ${JSON.stringify(fixture)}], env: process.env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] } });`;
  const peer = new AgentProcess({ command: `exec ${quote(process.execPath)} ${sealed ? `--input-type=module -e ${quote(script)}` : quote(join(pluginDir('codex'), 'agent/entry.mjs'))}`, cwd: root,
    env: { ...process.env, FAKE_CODEX_TOKENS: '2', FAKE_CODEX_THREAD: '01a2cbe8-7dca-7370-b23c-12cc8f3482af', FAKE_CODEX_STATE: root, HOME: root, ...env, ...(sealed ? { CODEX_HOME: root } : { CODEX_PATH: codex, CODEX_HOME: join(root, 'home') }) } });
  let said = '';
  peer.child.stdout.on('data', chunk => { said += chunk; });
  t.after(async () => { await peer.terminate(2000); peer.kill(); await rm(root, { recursive: true, force: true }); });
  const request = (method, params, id) => peer.request(method, params, { timeout: 10_000, id });
  await request('initialize', params);
  const { result: { sessionId } } = await request('session/new', { cwd: root, mcpServers: [] });
  // What Codex was asked of each response: whether to tell of it, and what of it not to.
  const asked = async () => [JSON.parse((await readFile(join(root, 'threads.ndjson'), 'utf8')).split('\n').find(line => line.includes('thread/start'))).params.experimentalRawEvents,
    JSON.parse(await readFile(join(root, 'initialize.json'), 'utf8')).capabilities.optOutNotificationMethods];
  const messages = () => said.split('\n').slice(0, -1).map(line => JSON.parse(line));
  // Until the last told as the turn goes has come to that many tokens (0: none is left).
  const left = async total => { for (let i = 0; i < 2000; i++) { const last = messages().map(liveOf).findLast(value => value !== undefined); if (last !== undefined && tokens(last) === total) return; await delay(5); } assert.fail(`never told ${total}: ${said}`); };
  return { peer, sessionId, asked, messages, left, let: name => writeFile(join(root, name), ''), prompt: (text, id) => request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, id) };
}
for (const sealed of [false, true]) {
  const name = sealed ? 'the sealed entry' : 'the ordinary entry';
  test(`${name} tells it over its own output, a subagent's after the answer too, then hands that over as Codex ends`, async t => {
    const c = await entry(t, { sealed });
    await c.prompt('late children', 'p1');
    await c.left(0);
    await c.let('answered');
    await c.left(30);
    const closed = once(c.peer.child, 'close');
    await c.let('end');
    await closed;
    assert.deepEqual(audit(c.messages(), ['p1'], c.sessionId).map(([kind, usage]) => [kind, usage && usage.totalTokens]), [['live', 30], ['batch', 60], ['live', null], ['live', 30], ['batch', 30], ['live', null]]);
    assert.deepEqual(await c.asked(), [true, ['rawResponseItem/completed']]);
  });
  test(`${name} tells it of a prompt that failed`, async t => {
    const c = await entry(t, { sealed, env: { FAKE_CODEX_MODEL_ERROR: 'usageLimitExceeded' } });
    await c.prompt('task', 'p1');
    await c.left(0);
    assert.deepEqual(audit(c.messages(), ['p1'], c.sessionId).map(([kind, usage]) => [kind, usage && usage.totalTokens]), [['live', 30], ['batch', 60], ['live', null]]);
  });
  test(`${name} tells none to a client that does not take it`, async t => {
    const c = await entry(t, { sealed, params: { protocolVersion: 1, clientCapabilities: {} } });
    assert.equal((await c.prompt('task', 'p1')).result.usage.totalTokens, 60);
    await delay(100); // none comes after either
    assert.deepEqual(c.messages().map(liveOf).filter(value => value !== undefined), []);
    assert.deepEqual(await c.asked(), [undefined, undefined]);
  });
}

test('an isolated session\'s entry is told that the borrower takes it, and of what else it can do nothing', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'codex-live-isolated-')), stop = new AbortController();
  const echo = "require('node:readline').createInterface({ input: process.stdin }).on('line', line => console.log(JSON.stringify({ jsonrpc: '2.0', method: 'seen', params: JSON.parse(line).params })));";
  const runtime = await openIsolated({
    frames: { async *read(stream) { for await (const line of (await import('node:readline')).createInterface({ input: Readable.fromWeb(stream) })) yield JSON.parse(line); } },
    async spawn(command, args, options) { const child = spawn(command, ['-e', echo], { ...options, detached: true }); child.exited = new Promise(resolve => child.once('close', resolve)); return child; },
  }, { directory, stop, signal: stop.signal, forward: () => assert.fail('no MCP request is expected') });
  t.after(async () => { stop.abort(); await runtime.done; await rm(directory, { recursive: true, force: true }); });
  const output = runtime.output[Symbol.asyncIterator](), seen = async params => { await runtime.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params }); return (await output.next()).value.params; };
  const coda = TAKES.clientCapabilities._meta.coda;
  assert.deepEqual(await seen({ protocolVersion: 1, clientCapabilities: { fs: {}, _meta: { coda: { ...coda, unrecognized: {} } } } }), { protocolVersion: 1, clientCapabilities: { _meta: { coda } } });
  assert.deepEqual(await seen({ protocolVersion: 1, clientCapabilities: { fs: {} } }), { protocolVersion: 1 });
});

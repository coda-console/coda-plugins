// What an OpenCode session has used and not handed over yet, told as its turns go, and the time a turn over ten minutes' end is told with
// (agent/steps.mjs, runtime/server.mjs): from event sequences, over the entry's own output against a stand-in CLI, and against the real one:
// OPENCODE_TEST_BINARY=/absolute/path/to/opencode node --test test/plugins/opencode/live-usage.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { RequestedModels, foldThoughtIntoOutput } from '../../../plugins/opencode/agent/usage.mjs';
import { LongRetries } from '../../../plugins/opencode/agent/retries.mjs';
import { TurnSteps } from '../../../plugins/opencode/agent/steps.mjs';
import plugin from '../../../plugins/opencode/runtime/server.mjs';
import { AgentProcess } from '../../helpers/agent.mjs';
import { pluginDir } from '../plugin.mjs';
import { TAKES, audit, liveOf, settled, tokens, usageIn, validWait } from '../live-usage.mjs';

const MODEL = 'fixture/gemini-4-carbon', S = 's', SERVICE = 'coda://openai-responses/6f1a7c52-0d3b-4e8a-9a41-2b7d5c0e9f13';
const services = [{ ref: 'magpie/responses', url: 'http://127.0.0.1:3425/resources/openai-responses/6f1a7c52-0d3b-4e8a-9a41-2b7d5c0e9f13/v1' }];
const step = (input, output, reasoning = 0, read = 0, write = 0) => ({ input, output, reasoning, cache: { read, write } });
// As OpenCode answers a prompt, and as Coda is told it.
const native = ({ input, output, reasoning, cache: { read, write } }) => ({ inputTokens: input, outputTokens: output, totalTokens: input + output + reasoning + read + write,
  ...(reasoning && { thoughtTokens: reasoning }), ...(read && { cachedReadTokens: read }), ...(write && { cachedWriteTokens: write }) });
const told = (...args) => { const usage = native(step(...args)); return foldThoughtIntoOutput({ result: { usage } }).result.usage; };
const options = value => [{ id: 'model', category: 'model', currentValue: value, options: [] }];

// The entry's own order of things: what Coda asks, what OpenCode says and its events, what is written to Coda.
function relay(t, { params = TAKES, model = MODEL } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-31T10:05:00Z') });
  const messages = [], prompts = [], requested = new RequestedModels(services), write = message => messages.push(message), steps = new TurnSteps({ requested, say: write });
  const coda = message => { requested.fromCoda(message); steps.toAgent(message); };
  const say = message => { const said = steps.fromAgent(requested.fromAgent(foldThoughtIntoOutput({ jsonrpc: '2.0', ...message }))); write(said); steps.written(said); };
  const event = (type, data) => steps.event({ type, data: { sessionID: S, ...data } });
  coda({ method: 'initialize', id: 'init', params });
  coda({ method: 'session/new', id: 'new', params: {} }); say({ id: 'new', result: { sessionId: S, configOptions: options(model) } });
  messages.length = 0;
  return { messages, coda, say, event, steps, tick: ms => t.mock.timers.tick(ms), told: () => audit(messages, prompts, S), last: id => messages.findLast(message => message.id === id).result?.usage,
    ask(id) { prompts.push(id); coda({ method: 'session/prompt', id, params: { sessionId: S } }); }, prompt(id) { this.ask(id); event('session.inbox.delivered', { inboxID: `msg_${id}` }); },
    streamed() { event('session.step.streamed', {}); }, use(...args) { event('session.step.ended', { tokens: step(...args) }); }, answer(id, ...args) { say({ id, result: { stopReason: 'end_turn', ...(args.length && { usage: native(step(...args)) }) } }); } };
}

test('each step adds to what is told, thinking in the output, a second apart at most; right after the answer none is left', t => {
  const c = relay(t);
  c.prompt(1); c.use(100, 10, 5); c.use(50, 1, 0, 30); c.tick(1000); c.use(1, 1, 1, 1, 1); c.answer(1, 151, 12, 6, 31, 1); c.tick(5000);
  c.prompt(2); c.use(7, 1); c.answer(2, 7, 1);
  assert.deepEqual(c.told(), [['live', told(100, 10, 5)], ['live', told(150, 11, 5, 30)], ['batch', told(151, 12, 6, 31, 1)], ['live', null], ['live', told(7, 1)], ['batch', told(7, 1)], ['live', null]]);
});
test('a client that does not take it is told none, and its answers are as they were', t => {
  const c = relay(t, { params: { protocolVersion: 1 } });
  c.prompt(1); c.use(100, 10); c.answer(1, 100, 10); c.tick(5000);
  assert.deepEqual(c.messages, [{ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn', usage: told(100, 10) } }]);
});
test('an OpenCode that tells no steps has none told as the turn goes, and its answer has no time', t => {
  const c = relay(t);
  c.prompt(1); c.tick(7 * 60_000); c.answer(1, 100, 10);
  assert.deepEqual(c.told(), [['batch', told(100, 10)], ['live', null]]);
});
test('only the prompt\'s own steps count: none before OpenCode takes it, of a command\'s result taken first, of another session, after the answer, or with no such counts', t => {
  const c = relay(t);
  c.use(9, 9); c.ask(1); c.use(9, 9);
  c.event('session.inbox.enqueued', { inboxID: 'result', item: { type: 'synthetic', payload: { metadata: { source: 'shell', shellID: 'sh_1' } } } });
  for (let i = 0; i < 2; i++) c.event('session.inbox.delivered', { inboxID: 'result' });
  c.use(9, 9); c.event('session.inbox.delivered', { inboxID: 'own' });
  c.event('session.step.ended', { sessionID: 'child', tokens: step(9, 9) });
  for (const tokens of [undefined, {}, { ...step(1, 1), input: -1 }, { ...step(1, 1), cache: null }, step(0, 0)]) c.event('session.step.ended', { tokens });
  c.event('session.step.failed', { tokens: step(3, 1) });
  c.answer(1, 3, 1); c.use(9, 9); c.tick(5000);
  assert.deepEqual(c.told(), [['live', told(3, 1)], ['batch', told(3, 1)], ['live', null]]);
});
const part = (time, identity, ...args) => { const { totalTokens: _, ...counts } = told(...args); return { ...identity, ...(time && { at: time }), ...counts }; };
const SENT = { failure: { kind: 'service_unavailable', input: 'accepted' } };
test('a turn that failed tells what it had used before in its error, all else of the error as it was; then none is left', t => {
  for (const params of [TAKES, { protocolVersion: 1 }]) {
    const c = relay(t, { params }), data = { service: 'session', errorName: 'x', _meta: { other: 1, coda: SENT } };
    c.prompt(1); c.use(100, 10, 5); c.use(50, 1, 0, 30); c.say({ id: 1, error: { code: -32603, message: 'x', data } });
    assert.deepEqual(c.messages.find(message => message.id === 1), { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'x', data: { ...data, _meta: { other: 1, coda: { ...SENT, usage: told(150, 11, 5, 30) } } } } });
    if (params === TAKES) assert.deepEqual(c.told().slice(-2), [['batch', told(150, 11, 5, 30)], ['live', null]]);
    c.prompt(2); c.use(7, 1); c.say({ id: 2, error: { code: -1, message: 'y' } });
    assert.deepEqual(c.messages.find(message => message.id === 2).error, { code: -1, message: 'y', data: { _meta: { coda: { usage: told(7, 1) } } } });
    t.mock.timers.reset();
  }
});
test('each of Coda\'s tries tells its own alone, and the one that ends well too', t => {
  const c = relay(t);
  for (const [id, n] of [[1, 100], [2, 40]]) { c.prompt(id); c.use(n, 1); c.use(5, 1); c.say({ id, error: { code: -32603, message: 'x', data: {} } }); }
  c.prompt(3); c.use(9, 1); c.answer(3, 9, 1);
  assert.deepEqual(c.told().filter(([kind]) => kind === 'batch').map(([, usage]) => usage), [told(105, 2), told(45, 2), told(9, 1)]);
  assert.equal(liveOf(c.messages.at(-1)), null);
});
test('a turn that failed before it used anything ends with its error as it was', t => {
  const c = relay(t), error = { code: -32603, message: 'x', data: { _meta: { coda: SENT } } };
  c.prompt(1); c.say({ id: 1, error }); c.ask(2); c.use(9, 9); c.say({ id: 2, error });
  for (const id of [1, 2]) assert.equal(JSON.stringify(c.messages.find(message => message.id === id)), JSON.stringify({ jsonrpc: '2.0', id, error }));
});
test('a turn that failed over ten minutes\' end says when each was used and of what, as was told of it', async t => {
  const { providerId } = await import('../../../plugins/opencode/agent/providers.mjs');
  for (const [model, identity, top] of [[MODEL, { asked: MODEL }, {}], [`${providerId(services[0].ref)}/glm`, { service: SERVICE, asked: 'glm' }, { service: SERVICE, asked: 'glm' }]]) {
    const c = relay(t, { model });
    c.prompt(1); c.use(100, 10); c.tick(7 * 60_000); c.use(20, 2); c.tick(1000); c.say({ id: 1, error: { code: -32603, message: 'x' } });
    const parts = [['2026-12-31T10:05:00.000Z', 100, 10], ['2026-12-31T10:12:00.000Z', 20, 2]].map(each => part(each[0], identity, each[1], each[2]));
    const [[, live], [, batch], last] = c.told().slice(-3);
    assert.deepEqual(batch, live); assert.deepEqual(last, ['live', null]);
    const { breakdown, ...all } = batch;
    assert.deepEqual(all, { ...told(120, 12), ...top });
    assert.deepEqual(breakdown.map(({ thoughtTokens, cachedReadTokens, cachedWriteTokens, ...rest }) => { assert.ok(!thoughtTokens && !cachedReadTokens && !cachedWriteTokens); return rest; }), parts);
    t.mock.timers.reset();
  }
});
test('an error whose data is a text goes on as it is, what was used told in a report of its own before it', t => {
  const c = relay(t), error = { code: -32603, message: 'x', data: 'details' };
  c.prompt(1); c.use(100, 10); c.say({ id: 1, error });
  const [, report, left, answer, still] = c.messages.slice(-5);
  assert.equal(validWait(report), true); assert.deepEqual([report.params.state, report.params.usage], ['done', told(100, 10)]);
  assert.deepEqual([liveOf(left), answer, liveOf(still)], [null, { jsonrpc: '2.0', id: 1, error }, null]);
});
test('a turn that was stopped tells what OpenCode says it used, as before', t => {
  const c = relay(t);
  c.prompt(1); c.use(100, 10); c.say({ id: 1, result: { stopReason: 'cancelled', usage: native(step(100, 10)) } });
  c.prompt(2); c.say({ id: 2, result: { stopReason: 'cancelled' } });
  assert.deepEqual(c.messages.filter(message => message.id).map(message => message.result), [{ stopReason: 'cancelled', usage: told(100, 10) }, { stopReason: 'cancelled' }]);
});
test('a turn ended here for its service\'s long wait tells what OpenCode says it used as it was stopped, once', t => {
  const c = relay(t), stopped = [], retries = new LongRetries(id => stopped.push(id)), ended = [];
  for (const [id, usage] of [[1, native(step(100, 10, 5, 7))], [2, undefined], [3, native(step(0, 0))]]) {
    retries.toAgent({ method: 'session/prompt', id, params: { sessionId: S } }); c.prompt(id);
    if (id < 3) c.use(90, 10, 5, 7);
    retries.fromAgent({ method: 'session/update', params: { sessionId: S, update: { sessionUpdate: 'session_info_update', _meta: { 'opencode/retry': { nextRetryAt: new Date(Date.now() + 600_000).toISOString(), error: { type: 'provider.rate-limit', message: 'slow down' } } } } } });
    c.say(retries.fromAgent({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled', ...(usage && { usage }) } }));
    ended.push(c.messages.find(message => message.id === id).error.data._meta.coda);
  }
  assert.equal(stopped.length, 3);
  assert.deepEqual(ended.map(({ usage }) => usage), [told(100, 10, 5, 7), told(90, 10, 5, 7), undefined]);
  assert.ok(ended.every(({ failure }) => failure.kind === 'service_unavailable' && failure.retryAfterMs > 0));
});
for (let [name, model, identity, top] of [['the model asked, as Coda has it', MODEL, { asked: MODEL }, {}], ['the service and the model asked of it', 'space-proxy', null, null]]) {
  test(`over ten minutes' end both tell each its tokens at one time, on ${name}; the total stays as it was`, async t => {
    if (!identity) {
      const { providerId } = await import('../../../plugins/opencode/agent/providers.mjs');
      model = `${providerId(services[0].ref)}/glm`; identity = top = { service: SERVICE, asked: 'glm' };
    }
    const c = relay(t, { model });
    c.prompt(1); c.use(100, 10, 5, 3); c.tick(7 * 60_000); c.use(20, 2, 0, 9); c.tick(1000);
    const parts = [part('2026-12-31T10:05:00.000Z', identity, 100, 10, 5, 3), { ...part('2026-12-31T10:12:00.000Z', identity, 20, 2, 0, 9), thoughtTokens: 0 }];
    const all = { ...told(120, 12, 5, 12), ...top, breakdown: parts };
    c.answer(1, 120, 12, 5, 12);
    assert.deepEqual(c.told().slice(-3), [['live', all], ['batch', all], ['live', null]]);
    const { breakdown: _, ...before } = all;
    assert.deepEqual(settled(c.last(1), model), settled(before, model));
  });
}
// A turn's parts: when, the input and the output.
const times = usage => usage.breakdown?.map(({ at, inputTokens, outputTokens }) => [at.slice(11, 19), inputTokens, outputTokens]);
test('a step is of the time its model was done, not of when the tools it called had run: as the turn goes and in the answer, each step on its own', t => {
  const c = relay(t);
  c.prompt(1); c.streamed(); c.tick(7 * 60_000); c.use(100, 10); c.tick(1000); c.streamed(); c.tick(1000); c.use(50, 5); c.tick(10 * 60_000); c.streamed(); c.use(7, 1); c.tick(1000);
  c.answer(1, 157, 16);
  const [live, batch, last] = c.told().slice(-3);
  assert.deepEqual(times(batch[1]), [['10:05:00', 100, 10], ['10:12:01', 50, 5], ['10:22:02', 7, 1]]);
  assert.deepEqual([live, last], [['live', batch[1]], ['live', null]]);
  assert.deepEqual(times(c.told()[0][1]), [['10:05:00', 100, 10]]);
  const { breakdown: _, ...total } = batch[1];
  assert.deepEqual(total, told(157, 16));
});
test('a step that failed is of the time its model was done too; one whose model was not done, or of an OpenCode that does not say, is of when it was told', t => {
  const c = relay(t), fail = (...args) => c.event('session.step.failed', { tokens: step(...args) }), end = id => { c.say({ id, error: { code: -1, message: 'x' } }); return times(usageIn(c.messages.find(message => message.id === id))); };
  c.prompt(1); c.streamed(); c.tick(7 * 60_000); fail(100, 10); c.tick(10 * 60_000); fail(20, 2); c.tick(10 * 60_000);
  assert.deepEqual(end(1), [['10:05:00', 100, 10], ['10:22:00', 20, 2]]);
  c.prompt(2); c.tick(10 * 60_000); c.use(3, 1); c.tick(10 * 60_000); c.use(4, 1);
  assert.deepEqual(end(2), [['10:42:00', 3, 1], ['10:52:00', 4, 1]]);
});
test('a step\'s time is its own: not the next one\'s, though it told no tokens, nor the next prompt\'s; and none counts from before OpenCode takes the prompt, or of another session', t => {
  const c = relay(t), end = (id, ...args) => { c.answer(id, ...args); return times(c.last(id)); };
  c.prompt(1); c.streamed(); c.event('session.step.ended', { tokens: step(0, 0) }); c.tick(10 * 60_000); c.use(5, 1); c.tick(10 * 60_000);
  assert.deepEqual(end(1, 5, 1), [['10:15:00', 5, 1]]);
  c.prompt(2); c.streamed(); c.answer(2);
  c.streamed(); c.ask(3); c.streamed(); c.tick(10 * 60_000); c.event('session.inbox.delivered', { inboxID: 'msg_3' }); c.event('session.step.streamed', { sessionID: 'child' });
  c.tick(10 * 60_000); c.use(6, 1); c.tick(10 * 60_000);
  assert.deepEqual(end(3, 6, 1), [['10:45:00', 6, 1]]);
});
test('a client that is not told as the turn goes has each step of when it was told, as before', t => {
  const c = relay(t, { params: { protocolVersion: 1 } });
  c.prompt(1); c.streamed(); c.tick(7 * 60_000); c.use(100, 10); c.tick(10 * 60_000); c.answer(1, 100, 10);
  assert.deepEqual(times(c.last(1)), [['10:12:00', 100, 10]]);
});
test('what an answer says more than its steps has no time, and steps that said more are brought down to it; the parts settle as the total did', t => {
  const c = relay(t);
  c.prompt(1); c.use(100, 10); c.tick(7 * 60_000); c.answer(1, 130, 10, 0, 5);
  assert.deepEqual(c.last(1).breakdown, [{ ...part('2026-12-31T10:05:00.000Z', { asked: MODEL }, 100, 10), cachedReadTokens: 0 }, part(null, { asked: MODEL }, 30, 0, 0, 5)]);
  assert.deepEqual(settled(c.last(1), MODEL), settled(told(130, 10, 0, 5), MODEL));
  c.prompt(2); c.use(100, 10, 4, 4); c.tick(10 * 60_000); c.answer(2, 60, 10);
  assert.deepEqual(c.last(2).breakdown, [part('2026-12-31T10:12:00.000Z', { asked: MODEL }, 60, 10)]);
  assert.deepEqual(settled(c.last(2), MODEL), settled(told(60, 10), MODEL));
});
test('a model Coda would not take the name of is told with no time, as before; the model is the session\'s as it was last told', t => {
  const c = relay(t, { model: `x/${'y'.repeat(200)}` });
  c.prompt(1); c.use(100, 10); c.tick(7 * 60_000); c.answer(1, 100, 10);
  assert.deepEqual(c.last(1), told(100, 10));
  c.say({ method: 'session/update', params: { sessionId: S, update: { sessionUpdate: 'config_option_update', configOptions: options('a/b') } } });
  c.prompt(2); c.use(100, 10); c.tick(10 * 60_000); c.answer(2, 100, 10);
  assert.deepEqual(c.last(2).breakdown.map(part => part.asked), ['a/b']);
});

test('the native plugin tells each step once, whatever Locations see it, by its session and its counts alone', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'coda-oc-steps-')), socket = join(dir, 's.sock'), got = [], connections = [];
  const server = createServer(connection => { connections.push(connection); connection.on('error', () => {}); createInterface({ input: connection }).on('line', line => got.push(JSON.parse(line))); });
  await new Promise(resolve => server.listen(socket, resolve));
  const event = (type, data, id) => ({ id, type, location: { directory: '/elsewhere' }, data: { sessionID: 'a', ...data } });
  const all = [event('session.step.ended', { tokens: { ...step(1, 2, 3, 4, 5), secret: 1 }, cost: 1, finish: 'stop', text: 'private' }, 'e1'), event('session.step.ended', {}, 'e2'),
    event('session.step.failed', { error: { message: 'private' } }, 'e3'), event('session.step.failed', { error: { message: 'private' }, tokens: step(6, 0) }, 'e4'), event('session.step.started', { model: 'x' }, 'e5'),
    event('session.step.streamed', { assistantMessageID: 'msg_1' }, 'e6')];
  const hook = async () => ({ dispose: async () => {} });
  const observers = await Promise.all(['/a', '/b'].map(directory => plugin.setup({ options: { socket }, location: { directory }, tool: { hook }, session: { hook }, permission: { hook },
    event: { subscribe: ({ signal }) => ({ [Symbol.asyncIterator]: () => { const left = [...all]; return { next: async () => left.length ? { done: false, value: left.shift() } : new Promise(resolve => signal.addEventListener('abort', () => resolve({ done: true }))) }; } }) } })));
  for (let i = 0; i < 200 && got.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 5));
  await new Promise(resolve => setTimeout(resolve, 50));
  for (const dispose of observers) await dispose();
  for (const connection of connections) connection.destroy();
  server.close(); rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(got.map(({ event }) => event).sort((a, b) => a.type < b.type ? -1 : 1), [{ type: 'session.step.ended', data: { sessionID: 'a', tokens: step(1, 2, 3, 4, 5) } }, { type: 'session.step.failed', data: { sessionID: 'a', tokens: step(6, 0) } },
    { type: 'session.step.streamed', data: { sessionID: 'a' } }]);
});

const manifest = JSON.parse(readFileSync(join(pluginDir('opencode'), 'package.json'), 'utf8')), binary = process.env.OPENCODE_TEST_BINARY;
const entry = (t, root, env, onMessage) => {
  const agent = new AgentProcess({ command: manifest.contributes.agents[0].command, cwd: root, env: { PATH: process.env.PATH, HOME: root, CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('opencode'), CODA_PLUGIN_SETTINGS: '{}', ...env }, onMessage: message => onMessage?.(agent, message) });
  let said = '';
  agent.child.stdout.on('data', data => { said += data; });
  t.after(async () => { await agent.terminate(1000); agent.kill(); rmSync(root, { recursive: true, force: true }); });
  return { notify: (method, params) => agent.notify(method, params), request: (method, params, id) => agent.request(method, params, { timeout: 25_000, id }), messages: () => said.split('\n').filter(Boolean).map(line => JSON.parse(line)) };
};
const settle = () => new Promise(resolve => setTimeout(resolve, 100));

// A stand-in CLI that tells its events on the socket its inline config names, and answers once the entry has had them.
const CLI = `import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
const { socket } = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT).plugins.at(-1).options, events = createConnection(socket), say = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
const event = (type, data) => events.write(JSON.stringify({ type: 'event', event: { type, data: { sessionID: 's', ...data } } }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'session/new') return say({ id, result: { sessionId: 's', configOptions: [{ id: 'model', category: 'model', currentValue: 'a/b', options: [] }] } });
  if (method !== 'session/prompt') return say({ id, result: {} });
  event('session.inbox.delivered', { inboxID: id });
  for (let i = 0; i < 2; i++) event('session.step.ended', { tokens: { input: 10, output: 1, reasoning: 1, cache: { read: 0, write: 0 } } });
  const failed = params.prompt[0].text === 'fail';
  if (params.prompt[0].text === 'exit') return events.end('', () => process.exit(3));
  setTimeout(() => say({ id, ...(failed ? { error: { code: -32603, message: 'x' } } : { result: { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 2, thoughtTokens: 2, totalTokens: 24 } } }) }), 100);
});
`;
test('the entry tells it over its own output to a client that takes it, and is the same but for that to one that does not', async t => {
  const run = async params => {
    const root = mkdtempSync(join(tmpdir(), 'coda-oc-live-')), cli = join(root, 'opencode');
    writeFileSync(join(root, 'cli.mjs'), CLI); writeFileSync(cli, `#!/bin/sh\nexec '${process.execPath}' '${join(root, 'cli.mjs')}'\n`, { mode: 0o755 });
    const { request, messages } = entry(t, root, { CODA_TOOLS: JSON.stringify({ opencode: cli }) });
    await request('initialize', params, 'init'); await request('session/new', { cwd: root, mcpServers: [] }, 'new');
    for (const text of ['go', 'fail', 'exit']) await request('session/prompt', { sessionId: S, prompt: [{ type: 'text', text }] }, text);
    await settle();
    return messages();
  };
  const [without, withIt] = await Promise.all([run({ protocolVersion: 1, clientCapabilities: {} }), run(TAKES)]);
  assert.deepEqual(audit(withIt, ['go', 'fail', 'exit'], S).filter(([kind, usage]) => kind === 'batch' || !usage).map(([kind, usage]) => [kind, tokens(usage)]), [['batch', 24], ['live', 0], ['batch', 24], ['live', 0], ['batch', 24], ['live', 0]]);
  assert.deepEqual(['fail', 'exit'].map(id => withIt.find(message => message.id === id).error).map(({ message, data }) => [message.split('，')[0], data._meta.coda.failure?.kind]), [['x', undefined], ['OpenCode 进程意外退出（退出码 3）', 'session_ended']]);
  assert.deepEqual(without, withIt.filter(message => liveOf(message) === undefined));
});

test('real OpenCode: what its steps tell as the turn goes comes to what it answers with, a subagent\'s in neither', { skip: !binary, timeout: 60_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-oc-live-real-'));
  let asked = 0;
  const server = createHttpServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    const body = raw ? JSON.parse(raw) : {}, usage = (prompt_tokens, completion_tokens, cached_tokens = 0, reasoning_tokens = 0) => ({ prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens, prompt_tokens_details: { cached_tokens }, completion_tokens_details: { reasoning_tokens } });
    if (!body.stream) { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(request.method === 'GET' ? { data: [] } : { id: 'c', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'Title' }, finish_reason: 'stop' }], usage: usage(5, 5) })); return; }
    const child = JSON.stringify(body.messages.filter(message => message.role === 'user')).includes('Child, please.'), main = body.tools?.length && !child, turn = main ? asked++ : -1;
    if (main) await new Promise(resolve => setTimeout(resolve, 600)); // Long enough for some of them to be told on their own.
    const call = turn === 0 ? ['shell', { command: 'echo one' }] : turn === 1 ? ['subagent', { agent: 'general', description: 'Probe', prompt: 'Child, please.' }] : null;
    response.setHeader('content-type', 'text/event-stream');
    const chunk = more => response.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: body.model, ...more })}\n\n`);
    chunk({ choices: [{ index: 0, delta: call ? { role: 'assistant', tool_calls: [{ index: 0, id: `call_${turn}`, type: 'function', function: { name: call[0], arguments: JSON.stringify(call[1]) } }] } : { role: 'assistant', content: 'Done.' }, finish_reason: null }] });
    chunk({ choices: [{ index: 0, delta: {}, finish_reason: call ? 'tool_calls' : 'stop' }] });
    chunk({ choices: [], usage: child ? usage(7000, 700) : main ? usage(100 * (turn + 1), 10, 40, 4) : usage(5, 5) });
    response.end('data: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  writeFileSync(join(root, 'opencode.json'), JSON.stringify({ model: 'fixture/native', small_model: 'fixture/native', autoupdate: false, permission: { '*': 'allow' }, provider: { fixture: { npm: '@ai-sdk/openai-compatible',
    options: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'none' }, models: { native: { name: 'Fixture', limit: { context: 32768, output: 4096 }, tool_call: true } } } } }));
  const { request, messages } = entry(t, root, { XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'), OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true', CODA_TOOLS: JSON.stringify({ opencode: binary }) }, (agent, message) => { if (message.method === 'session/request_permission') agent.respond(message.id, { outcome: { outcome: 'selected', optionId: 'once' } }); });
  await request('initialize', TAKES); const { result: { sessionId } } = await request('session/new', { cwd: root, mcpServers: [] });
  const reply = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Delegate.' }] }, 'p1');
  await settle();
  const seen = audit(messages(), ['p1'], sessionId), { usage } = reply.result;
  t.diagnostic(JSON.stringify(seen));
  // The subagent works in the background: when its result comes before the turn ends the turn goes on for it, one request more.
  assert.ok(asked === 3 || asked === 4, String(asked));
  assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.cachedReadTokens, usage.thoughtTokens], [50 * asked * (asked + 1) - 40 * asked, 10 * asked, 40 * asked, 4 * asked]);
  assert.ok(seen.length > 3, JSON.stringify(seen));
  const kinds = ({ breakdown: _, ...counts }) => Object.keys(counts).sort();
  // No more than it came to is told as it goes, in the same counts.
  for (const [kind, live] of seen.slice(0, -2)) { assert.equal(kind, 'live'); assert.deepEqual(kinds(live), kinds(usage)); assert.ok(tokens(live) <= tokens(usage)); }
  assert.deepEqual(seen.at(-1), ['live', null]);
});

test('real OpenCode: a turn stopped, or failed by its service, after some of its requests tells what they used', { skip: !binary, timeout: 60_000 }, async t => {
  await Promise.all(['stop', 'fail'].map(async end => {
    const root = mkdtempSync(join(tmpdir(), 'coda-oc-live-end-')), second = Promise.withResolvers();
    let asked = 0;
    const server = createHttpServer(async (request, response) => {
      let raw = ''; for await (const chunk of request) raw += chunk;
      const body = raw ? JSON.parse(raw) : {};
      if (!body.stream) { response.setHeader('content-type', 'application/json'); response.end('{"data":[]}'); return; }
      const turn = body.tools?.length ? asked++ : -1;
      if (turn === 1 && end === 'fail') { response.writeHead(400, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'bad request here', type: 'invalid_request_error' } })); return; }
      response.setHeader('content-type', 'text/event-stream');
      const chunk = more => response.write(`data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: body.model, ...more })}\n\n`);
      if (turn === 1) { chunk({ choices: [{ index: 0, delta: { role: 'assistant', content: 'Going' }, finish_reason: null }] }); second.resolve(); return; }
      chunk({ choices: [{ index: 0, delta: turn ? { role: 'assistant', content: 'Title' } : { role: 'assistant', tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'shell', arguments: '{"command":"echo one"}' } }] }, finish_reason: null }] });
      chunk({ choices: [{ index: 0, delta: {}, finish_reason: turn ? 'stop' : 'tool_calls' }] });
      chunk({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
      response.end('data: [DONE]\n\n');
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    writeFileSync(join(root, 'opencode.json'), JSON.stringify({ model: 'fixture/native', small_model: 'fixture/native', autoupdate: false, permission: { '*': 'allow' }, provider: { fixture: { npm: '@ai-sdk/openai-compatible',
      options: { baseURL: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'none' }, models: { native: { name: 'Fixture', limit: { context: 32768, output: 4096 }, tool_call: true } } } } }));
    const { request, notify, messages } = entry(t, root, { XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'), OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
      OPENCODE_DISABLE_MODELS_FETCH: 'true', CODA_TOOLS: JSON.stringify({ opencode: binary }) }, (agent, message) => { if (message.method === 'session/request_permission') agent.respond(message.id, { outcome: { outcome: 'selected', optionId: 'once' } }); });
    await request('initialize', TAKES); const { result: { sessionId } } = await request('session/new', { cwd: root, mcpServers: [] });
    if (end === 'stop') void second.promise.then(() => setTimeout(() => notify('session/cancel', { sessionId }), 200));
    const reply = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Go.' }] }, 'p1');
    await settle();
    assert.equal(reply.result?.stopReason, end === 'stop' ? 'cancelled' : undefined);
    const { breakdown: _, ...usage } = usageIn(reply);
    assert.deepEqual(usage, told(100, 10), end);
    assert.deepEqual(audit(messages(), ['p1'], sessionId).map(([kind, usage]) => [kind, tokens(usage)]), [['live', 110], ['batch', 110], ['live', 0]]);
  }));
});

// What a session has used and not handed over yet, told as its turns go (agent/live-usage.mjs, usage.mjs `unsaid`), over the session's
// own stream: every message it writes, in order.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { PromptUsage } from '../../../plugins/claude/agent/usage.mjs';
import { fixtureSdk, queries } from './fixture-sdk.mjs';
import { TAKES, audit, liveOf } from '../live-usage.mjs';

const MODEL = 'fixture-model-v1';
const api = (input_tokens, output_tokens, cache_read_input_tokens = 0, cache_creation_input_tokens = 0) => ({ input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens });
const answer = (id, name, usage, parent = null) => ({ type: 'assistant', parent_tool_use_id: parent, message: { id, model: name, content: [], usage } });
const event = (event, parent = null) => ({ type: 'stream_event', parent_tool_use_id: parent, event });
const started = (id, name, usage) => event({ type: 'message_start', message: { id, model: name, usage } });
const ended = usage => event({ type: 'message_delta', usage });
const model = (inputTokens, outputTokens, canonicalModel, cacheReadInputTokens = 0, cacheCreationInputTokens = 0) =>
  ({ inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, contextWindow: 1000, ...(canonicalModel && { canonicalModel }) });
const result = (modelUsage, more = {}) => ({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: {}, modelUsage, total_cost_usd: 0, ...more });
const system = (subtype, more = {}) => ({ type: 'system', subtype, ...more });
async function until(fn) { for (let i = 0; i < 1000; i++) { const value = await fn(); if (value) return value; await delay(5); } throw new Error('Timed out'); }

// A session over a stream of its own; its clock the test's, its second real.
async function opened(t, { params = TAKES, resume, sdk = fixtureSdk(), cwd: given, ...options } = {}) {
  const cwd = given ?? await mkdtemp(join(tmpdir(), 'coda-claude-live-')), at = { ms: Date.parse('2026-12-31T10:05:00Z') };
  const s = new ClaudeSession({ sdk, env: { ...process.env, CODA_PLUGIN_STATE: cwd, CODA_MODEL_PROVIDERS: '' }, environment: value => ({ ...value }), now: () => at.ms, ...options });
  const messages = [], prompts = [];
  let give, last = 0;
  s.connect({ readable: new ReadableStream({ start(controller) { give = controller; } }), writable: new WritableStream({ write(message) { messages.push(message); } }) });
  t.after(async () => { await s.close(); await rm(cwd, { recursive: true, force: true }); });
  const request = async (method, params) => {
    const id = ++last;
    if (method === 'session/prompt') prompts.push(id);
    give.enqueue({ jsonrpc: '2.0', id, method, params });
    return until(() => messages.find(message => message.method === undefined && message.id === id));
  };
  await request('initialize', params);
  await request(resume ? 'session/load' : 'session/new', { cwd, mcpServers: [], ...(resume && { sessionId: resume }) });
  const query = queries.get(s.sessionId);
  const say = async (...said) => { for (const m of said) query.emit(m); await query.stop(undefined); await delay(5); };
  // A prompt that waits for the test to say its result.
  const prompt = async () => {
    const before = query.received.length, answered = request('session/prompt', { sessionId: s.sessionId, prompt: [{ type: 'text', text: 'manual' }] });
    await until(() => query.received.length > before && query.inputId === query.received.at(-1).uuid);
    const id = query.inputId;
    return { answered, end: async (modelUsage, more) => { await say(result(modelUsage, { user_message_uuid: id, user_message_uuids: [id], ...more })); return answered; } };
  };
  return { s, sdk, cwd, at, messages, prompts, request, query, say, prompt, live: () => messages.map(liveOf).filter(value => value !== undefined), told: () => audit(messages, prompts, s.sessionId),
    init: () => system('init', { session_id: s.sessionId, model: MODEL }) };
}
const main = (inputTokens, outputTokens, cachedReadTokens = 0, cachedWriteTokens = 0, more = {}) => ({ asked: MODEL, served: MODEL, ...more, inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens });
const whole = (...breakdown) => {
  const sum = field => breakdown.reduce((sum, part) => sum + part[field], 0);
  const [inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens] = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens'].map(sum);
  return { totalTokens: inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens, inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, breakdown };
};
const SECOND = 1050;

test('each request adds to what is told as the turn goes, and right after the answer none is left; the batch is as it was', async t => {
  const c = await opened(t), turn = await c.prompt();
  await c.say(started('a', MODEL, api(100, 1, 5000, 300)));
  assert.deepEqual(c.live(), [whole(main(100, 1, 5000, 300))]);
  await c.say(ended({ output_tokens: 40 }), started('b', MODEL, api(20, 1, 5300)));
  assert.equal(c.live().length, 1, 'within the second nothing more is told');
  await delay(SECOND);
  assert.deepEqual(c.live().at(-1), whole(main(120, 41, 10300, 300)));
  await c.say(ended({ output_tokens: 10 }));
  await turn.end({ [MODEL]: model(120, 50, MODEL, 10300, 300) });
  await delay(SECOND);
  const batch = whole(main(120, 50, 10300, 300));
  assert.deepEqual(c.told(), [['live', whole(main(100, 1, 5000, 300))], ['live', whole(main(120, 41, 10300, 300))], ['batch', batch], ['live', null]]);
});

test('a client that does not take it is told none, and everything else is said as it is to one that does', async t => {
  const run = async params => {
    const c = await opened(t, { params }), turn = await c.prompt();
    await c.say(started('a', MODEL, api(100, 1)), ended({ output_tokens: 40 }), answer('s', 'claude-haiku-x', api(7, 7), 'tool'));
    await turn.end({ [MODEL]: model(100, 40, MODEL), 'claude-haiku-x': model(7, 7, 'claude-haiku-x') });
    const failed = await c.prompt();
    await failed.end({ [MODEL]: model(150, 60, MODEL) }, { is_error: true, result: 'API Error: 529' });
    await c.say(c.init(), answer('own', MODEL, api(5, 5)), result({ [MODEL]: model(155, 65, MODEL) }));
    const plain = JSON.stringify(c.messages.filter(message => liveOf(message) === undefined));
    return { live: c.live().length, plain: plain.replaceAll(c.s.sessionId, 'S').replaceAll(c.cwd, 'C').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'U') };
  };
  const [without, withIt] = [await run({ protocolVersion: 1 }), await run(TAKES)];
  assert.equal(without.live, 0); assert.ok(withIt.live >= 4);
  assert.equal(without.plain, withIt.plain);
});

test('a failed turn hands over what it used with its error, and the turn given again counts from none', async t => {
  const c = await opened(t), turn = await c.prompt();
  await c.say(started('a', MODEL, api(100, 1)));
  const failed = await turn.end({ [MODEL]: model(100, 3, MODEL) }, { is_error: true, result: 'API Error: 529 overloaded_error' });
  assert.ok(failed.error.data._meta.coda.usage);
  await delay(SECOND);
  const again = await c.prompt();
  await c.say(started('b', MODEL, api(30, 1)));
  await again.end({ [MODEL]: model(130, 9, MODEL) });
  const none = await c.prompt(); await none.end({ [MODEL]: model(130, 9, MODEL) });
  await delay(SECOND);
  assert.deepEqual(c.told(), [['live', whole(main(100, 1))], ['batch', whole(main(100, 3))], ['live', null],
    ['live', whole(main(30, 1))], ['batch', whole(main(30, 6))], ['live', null], ['batch', undefined], ['live', null]]);
});

test('over ten minutes\' end what is told as the turn goes and its batch have each its tokens at one time', async t => {
  const c = await opened(t), turn = await c.prompt();
  await c.say(started('a', MODEL, api(100, 1)), ended({ output_tokens: 40 }));
  c.at.ms = Date.parse('2026-12-31T10:12:00Z');
  await delay(SECOND);
  await c.say(started('b', MODEL, api(20, 2)));
  const parts = [main(100, 40, 0, 0, { at: '2026-12-31T10:05:00.000Z' }), main(20, 2, 0, 0, { at: '2026-12-31T10:12:00.000Z' })];
  await delay(SECOND);
  assert.deepEqual(c.live().at(-1), whole(...parts));
  await turn.end({ [MODEL]: model(120, 42, MODEL) });
  assert.deepEqual(c.told().slice(-2), [['batch', whole(...parts)], ['live', null]]);
});

test('what a turn of Claude\'s own used is told as it goes, then handed over by the report that ends it', async t => {
  const c = await opened(t);
  await c.say(system('task_started', { task_id: 'bg', task_type: 'local_bash', is_backgrounded: true }), system('task_notification', { task_id: 'bg', status: 'completed' }), c.init(), answer('a', MODEL, api(100, 10)));
  await c.say(result({ [MODEL]: model(100, 10, MODEL) }));
  assert.deepEqual(c.told(), [['live', whole(main(100, 10))], ['batch', whole(main(100, 10))], ['live', null]]);
});

test('a batch that leaves something says what it left: a turn of Claude\'s own ends with a subagent still going', async t => {
  const c = await opened(t);
  await c.say(system('task_started', { task_id: 'bg', task_type: 'local_bash', is_backgrounded: true }), system('task_notification', { task_id: 'bg', status: 'completed' }), c.init(), answer('a', MODEL, api(100, 10)));
  c.query.emit(result({ [MODEL]: model(100, 10, MODEL) })); c.query.emit(answer('s', 'claude-haiku-4-5-20251001', api(7, 1), 'tool'));
  await c.query.stop(undefined); await delay(SECOND);
  const sub = { served: 'claude-haiku-4-5', inputTokens: 7, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0 };
  assert.deepEqual(c.live().at(-1), whole(sub));
  const turn = await c.prompt();
  await c.say(answer('b', MODEL, api(1, 1)));
  await turn.end({ [MODEL]: model(101, 11, MODEL), 'claude-haiku-4-5-20251001': model(7, 1, 'claude-haiku-4-5') });
  assert.deepEqual(c.told().slice(-2), [['batch', whole(main(1, 1), sub)], ['live', null]]);
});

test('a compaction Coda asked for is told none of, nor is it after', async t => {
  const c = await opened(t);
  c.query.compactManual = true;
  const compacted = c.request('_coda/session/compact', { sessionId: c.s.sessionId });
  await until(() => c.query.inputId && c.query.inputId === c.s.compacting?.id);
  await c.say(answer('a', MODEL, api(9000, 900)), system('compact_boundary', { compact_metadata: { pre_tokens: 10, post_tokens: 1 } }));
  await c.say(result({ [MODEL]: model(9000, 900, MODEL) }, { user_message_uuid: c.query.inputId, user_message_uuids: [c.query.inputId] }));
  assert.equal((await compacted).result.compacted, true);
  const turn = await c.prompt();
  await c.say(answer('b', MODEL, api(7, 3)));
  await turn.end({ [MODEL]: model(9007, 903, MODEL) });
  assert.deepEqual(c.told(), [['live', whole(main(7, 3))], ['batch', whole(main(7, 3))], ['live', null]]);
});

test('a loaded session\'s first turn is told at the top level alone, as its answer is', async t => {
  const sdk = fixtureSdk(), one = await opened(t, { sdk });
  await one.request('session/prompt', { sessionId: one.s.sessionId, prompt: [{ type: 'text', text: 'hello' }] });
  const c = await opened(t, { sdk, resume: one.s.sessionId, cwd: one.cwd }), turn = await c.prompt();
  await c.say(started('a', MODEL, api(12, 1, 5600, 78)));
  await turn.end({ [MODEL]: model(90000, 40000, MODEL) }, { usage: api(12, 34, 5600, 78) });
  const { breakdown: _, ...first } = whole(main(12, 1, 5600, 78)), { breakdown: __, ...batch } = whole(main(12, 34, 5600, 78));
  assert.deepEqual(c.told(), [['live', first], ['batch', batch], ['live', null]]);
});

test('Claude Code ending in a turn hands over on its error what was told of it', async t => {
  const c = await opened(t), turn = await c.prompt();
  await c.say(answer('a', MODEL, api(100, 10)));
  c.s.end(c.query, new Error('gone'));
  assert.ok((await turn.answered).error.data._meta.coda.usage);
  await delay(20);
  assert.deepEqual(c.told(), [['live', whole(main(100, 10))], ['batch', whole(main(100, 10))], ['live', null]]);
});

// The reading alone (PromptUsage.unsaid), beside what the same is told as in its batch.
const fresh = (resumed, ...requested) => { const at = { ms: Date.parse('2026-12-31T10:05:00Z') }, usage = new PromptUsage({ now: () => at.ms }); usage.restarted(resumed, ...requested); return { at, usage }; };
const batch = (usage, m, ...asked) => { usage.hold(usage.measure(m, ...asked)); return usage.take().usage; };

test('reading takes nothing: read or not, a batch is the same', () => {
  const run = read => {
    const { usage, at } = fresh(false), batches = [];
    const look = () => { if (read) { usage.unsaid('m', ['m']); usage.unsaid('m', ['m'], false); } };
    for (let i = 1; i < 6; i++) {
      usage.heard(started(`a${i}`, 'm', api(i, 1))); look(); at.ms += 400_000;
      usage.heard(ended({ output_tokens: 7 })); look(); usage.heard(answer(`s${i}`, 'n', api(3, 1), 'tool')); look();
      usage.hold(usage.measure(result({ m: model(i * 100, i * 7, 'm'), n: model(i * 3, i, 'n') }), 'm', ['m'])); look();
      batches.push(usage.take()); look();
    }
    return batches;
  };
  assert.deepEqual(run(true), run(false));
});

test('before the first result names the models, each row is the one it is then told on', () => {
  for (const [asked, response, key, canonical] of [['opus', 'claude-opus-5-6', 'claude-opus-5-6[1m]', 'claude-opus-5-6'], ['claude-haiku-4-5-20251001', 'claude-haiku-4-5-20251001', 'claude-haiku-4-5-20251001', 'claude-haiku-4-5']]) {
    const { usage } = fresh(false);
    usage.heard(answer('a', response, api(10, 2)));
    const live = usage.unsaid(asked, [response]);
    assert.deepEqual(live, batch(usage, result({ [key]: model(10, 2, canonical) }), asked, [response]));
    assert.deepEqual(live.breakdown.map(({ asked, served }) => [asked, served]), [[asked, canonical]]);
  }
});

test('on a model service it is told on the service and the model asked, whatever name its responses go by', () => {
  const requested = { service: 'coda://anthropic-messages/11111111-1111-4111-8111-111111111111', asked: 'glm' }, { usage } = fresh(false, requested);
  usage.heard(answer('a', 'upstream-name', api(10, 2)));
  const live = usage.unsaid('models/x/glm', ['upstream-name']);
  assert.deepEqual(live, { totalTokens: 12, inputTokens: 10, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0, ...requested });
  assert.deepEqual(batch(usage, result({ glm: model(10, 2) }), 'models/x/glm', ['upstream-name']), live);
});

test('a message steered in: what each result says is held and told until the prompt is answered', () => {
  const { usage } = fresh(false);
  usage.heard(answer('a', 'm', api(10, 2)));
  usage.hold(usage.measure(result({ m: model(10, 2, 'm') }), 'm', ['m']));
  usage.heard(answer('b', 'm', api(5, 1)));
  assert.equal(usage.unsaid('m', ['m']).totalTokens, 18);
  assert.equal(batch(usage, result({ m: model(15, 3, 'm') }), 'm', ['m']).totalTokens, 18);
  assert.equal(usage.unsaid('m', ['m']), null);
});

test('what is taken and not written yet is still told, until it is', () => {
  const { usage } = fresh(false); usage.keeping = true;
  usage.heard(answer('a', 'm', api(10, 2)));
  const taken = batch(usage, result({ m: model(10, 2, 'm') }), 'm', ['m']);
  assert.deepEqual(usage.unsaid('m'), taken);
  usage.handed(taken);
  assert.equal(usage.unsaid('m'), null);
});
test('/clear leaves what was used before it to be told, and counts on from there', () => {
  const { usage } = fresh(false);
  usage.heard(answer('a', 'm', api(10, 2))); usage.heard({ type: 'conversation_reset', trigger: 'clear' });
  assert.equal(usage.unsaid('m', ['m']).totalTokens, 12);
});

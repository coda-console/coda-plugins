// What a prompt used (agent/usage.mjs): `PromptResponse.usage` is this turn's increment, taken from the SDK's cumulative modelUsage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { ClaudeWaits } from '../../../plugins/claude/agent/waits.mjs';
import { PromptUsage } from '../../../plugins/claude/agent/usage.mjs';
import { fixtureSdk, queries } from './fixture-sdk.mjs';

const model = (inputTokens, outputTokens, cacheReadInputTokens = 0, cacheCreationInputTokens = 0, more = {}) =>
  ({ inputTokens, outputTokens, cacheReadInputTokens, cacheCreationInputTokens, contextWindow: 1000, ...more });
const result = (modelUsage, more = {}) => ({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', usage: {}, modelUsage, total_cost_usd: 0, ...more });
const row = (name, inputTokens, outputTokens, cachedReadTokens = 0, cachedWriteTokens = 0, label = 'model') => ({ [label]: name, inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens });
// The model the SDK says ran (its `canonicalModel`) is the row's `served`; the SDK's own name without one stays the unlayered `model` label.
const ran = (name, inputTokens, outputTokens, cachedReadTokens = 0, cachedWriteTokens = 0) => row(name, inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, 'served');
// What a prompt answered with, by the one result it took.
const told = (usage, m, asked, confirmed) => { usage.hold(usage.measure(m, asked, confirmed)); return usage.take(); };

test('a new session counts from nothing: each turn is the difference to the last result, cache reads and writes beside the uncached input', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  assert.deepEqual(told(usage, result({ m: model(100, 20, 5000, 300) })),
    { usage: { totalTokens: 5420, inputTokens: 100, outputTokens: 20, cachedReadTokens: 5000, cachedWriteTokens: 300, breakdown: [row('m', 100, 20, 5000, 300)] } });
  assert.deepEqual(told(usage, result({ m: model(130, 50, 9000, 300) })),
    { usage: { totalTokens: 4060, inputTokens: 30, outputTokens: 30, cachedReadTokens: 4000, cachedWriteTokens: 0, breakdown: [row('m', 30, 30, 4000, 0)] } });
});

test('the main model and the subagents it launches are a breakdown by model, summed at the top; the canonical name is the model\'s, and a model idle this turn is not in it', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  told(usage, result({ main: model(10, 10), sub: model(5, 5, 0, 0, { canonicalModel: 'claude-haiku-sub' }) }));
  assert.deepEqual(told(usage, result({ main: model(30, 20, 100, 0), sub: model(5, 5, 0, 0, { canonicalModel: 'claude-haiku-sub' }) })),
    { usage: { totalTokens: 130, inputTokens: 20, outputTokens: 10, cachedReadTokens: 100, cachedWriteTokens: 0, breakdown: [row('main', 20, 10, 100, 0)] } });
  assert.deepEqual(told(usage, result({ main: model(40, 25, 100, 0), sub: model(15, 12, 7, 0, { canonicalModel: 'claude-haiku-sub' }) })),
    { usage: { totalTokens: 10 + 5 + 10 + 7 + 7, inputTokens: 20, outputTokens: 12, cachedReadTokens: 7, cachedWriteTokens: 0,
      breakdown: [row('main', 10, 5), ran('claude-haiku-sub', 10, 7, 7)] } });
});

test('two names of one model are one row of the breakdown', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  assert.deepEqual(told(usage, result({ alias: model(1, 2, 0, 0, { canonicalModel: 'claude-x' }), 'claude-x[1m]': model(3, 4, 0, 0, { canonicalModel: 'claude-x' }) })).usage.breakdown,
    [ran('claude-x', 4, 6)]);
});

test('a counter that went down (/clear) is a reset: the model\'s turn is what it says now, and it counts on from there', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  told(usage, result({ a: model(1000, 500, 8000, 100), b: model(10, 10) }));
  // Only `a` says less: its turn is its counters; `b` is as it was.
  assert.deepEqual(told(usage, result({ a: model(40, 30, 0, 0), b: model(10, 10) })).usage.breakdown, [row('a', 40, 30)]);
  assert.deepEqual(told(usage, result({ a: model(60, 31, 0, 0), b: model(10, 10) })).usage.breakdown, [row('a', 20, 1)]);
  // Any one counter going down is the reset, the others of that model with it.
  assert.deepEqual(told(usage, result({ a: model(70, 5, 9, 9) })).usage.breakdown, [row('a', 70, 5, 9, 9)]);
});

test('a loaded or moved session\'s first result carries the transcript\'s totals: they are the base, the main loop\'s usage is that turn, and the differences hold from the next', () => {
  const usage = new PromptUsage();
  usage.restarted(true);
  assert.deepEqual(told(usage, result({ main: model(90000, 40000, 2000000, 80000), sub: model(500, 500) },
    { usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 5600, cache_creation_input_tokens: 78 } })),
  { usage: { totalTokens: 12 + 34 + 5600 + 78, inputTokens: 12, outputTokens: 34, cachedReadTokens: 5600, cachedWriteTokens: 78 } });
  assert.deepEqual(told(usage, result({ main: model(90010, 40020, 2000100, 80000), sub: model(500, 500) })),
    { usage: { totalTokens: 10 + 20 + 100, inputTokens: 10, outputTokens: 20, cachedReadTokens: 100, cachedWriteTokens: 0, breakdown: [row('main', 10, 20, 100, 0)] } });
});

test('a loaded session\'s first turn with no usable main-loop usage says none, and the history is not counted', () => {
  for (const main of [undefined, {}, { input_tokens: -1, output_tokens: 1.5 }, { input_tokens: '3' }]) {
    const usage = new PromptUsage();
    usage.restarted(true);
    assert.deepEqual(told(usage, result({ m: model(500, 500, 500, 500) }, { usage: main })), {}, JSON.stringify(main));
    assert.deepEqual(told(usage, result({ m: model(501, 502, 500, 500) })).usage.breakdown, [row('m', 1, 2)]);
  }
});

test('a crash or a failed start says zeros without success: nothing is counted and the base stays what it was, the first result of a loaded session included', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  told(usage, result({ m: model(100, 100, 100, 100) }));
  for (const modelUsage of [{}, { m: model(0, 0) }]) {
    assert.deepEqual(told(usage, result(modelUsage, { subtype: 'error_during_execution', is_error: true })), {});
  }
  assert.deepEqual(told(usage, result({ m: model(101, 102, 100, 100) })).usage.breakdown, [row('m', 1, 2)], 'not the whole history over again');
  const loaded = new PromptUsage();
  loaded.restarted(true);
  assert.deepEqual(told(loaded, result({ m: model(0, 0) }, { subtype: 'error_during_execution', is_error: true, usage: { input_tokens: 9 } })), {});
  // The failed start did not use up the loaded session's first result.
  assert.deepEqual(told(loaded, result({ m: model(7000, 3000) }, { usage: { input_tokens: 7, output_tokens: 3 } })).usage,
    { totalTokens: 10, inputTokens: 7, outputTokens: 3 });
  // A failed turn that did use tokens is counted like any.
  assert.deepEqual(told(loaded, result({ m: model(7010, 3000) }, { subtype: 'error_max_turns', is_error: true })).usage.breakdown, [row('m', 10, 0)]);
});

test('no valid non-negative count is no usage at all, not zeros', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  for (const modelUsage of [undefined, {}, { m: { contextWindow: 1000 } }, { m: model(0, 0) }, { m: null }, { m: { inputTokens: -5, outputTokens: 'x', cacheReadInputTokens: null } }]) {
    assert.deepEqual(told(usage, result(modelUsage)), {}, JSON.stringify(modelUsage));
  }
  // A model with no change is not told as a row of zeros.
  told(usage, result({ m: model(5, 5) }));
  assert.deepEqual(told(usage, result({ m: model(5, 5) })), {});
});

test('what several results of one prompt used is told once, when it is answered; one that fails tells none, and a result no prompt owns is not told as any', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  usage.hold(usage.measure(result({ m: model(10, 10) })));
  usage.hold(usage.measure(result({ m: model(30, 15, 4), s: model(2, 2) })));
  assert.deepEqual(usage.take(), { usage: { totalTokens: 53, inputTokens: 32, outputTokens: 17, cachedReadTokens: 4, cachedWriteTokens: 0,
    breakdown: [row('m', 30, 15, 4), row('s', 2, 2)] } });
  assert.deepEqual(usage.take(), {}, 'told once');
  usage.hold(usage.measure(result({ m: model(40, 15, 4), s: model(2, 2) })));
  usage.drop();
  // An autonomous turn: measured (the base moves), never held.
  usage.measure(result({ m: model(1040, 1015, 4), s: model(2, 2) }));
  assert.deepEqual(told(usage, result({ m: model(1041, 1015, 4), s: model(2, 2) })).usage.breakdown, [row('m', 1, 0)]);
});

test('a restarted query begins again: nothing held from the last, and a resumed one rebases', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  usage.hold(usage.measure(result({ m: model(10, 10) })));
  usage.restarted(true);
  assert.deepEqual(usage.take(), {});
  assert.deepEqual(told(usage, result({ m: model(10, 10) }, { usage: { input_tokens: 1, output_tokens: 1 } })).usage.totalTokens, 2);
});

const service = { service: 'coda://anthropic-messages/6f1a7c52-0d3b-4e8a-9a41-2b7d5c0e9f13', asked: 'group/ds-flash' };

// A service whose address gives no reference: the session's model as Coda has it, and as the SDK has it.
const unreferenced = [{ asked: 'magpie/anthropic/m' }, 'm'];

test('a turn on a model service tells the service and the model asked at the top level, and no model that ran: one model is no breakdown', () => {
  const usage = new PromptUsage();
  usage.restarted(false, service);
  assert.deepEqual(told(usage, result({ 'group/ds-flash': model(100, 20, 5000, 300, { canonicalModel: 'claude-sonnet-x' }) })),
    { usage: { totalTokens: 5420, inputTokens: 100, outputTokens: 20, cachedReadTokens: 5000, cachedWriteTokens: 300, ...service } });
  // A resumed query's first turn has the main loop's usage alone, and carries the service as well.
  usage.restarted(true, service);
  assert.deepEqual(told(usage, result({ m: model(9000, 9000) }, { usage: { input_tokens: 3, output_tokens: 4 } })),
    { usage: { totalTokens: 7, inputTokens: 3, outputTokens: 4, ...service } });
});

test('a turn on a model service that used several models tells the asked one with the service, the others by the name the SDK has them as', () => {
  const usage = new PromptUsage();
  usage.restarted(false, service);
  const named = { canonicalModel: 'claude-haiku-x' };
  assert.deepEqual(told(usage, result({ 'group/ds-flash': model(10, 5), 'other-model': model(3, 2, 0, 0, named) })),
    { usage: { totalTokens: 20, inputTokens: 13, outputTokens: 7, cachedReadTokens: 0, cachedWriteTokens: 0, ...service,
      breakdown: [{ ...service, inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0 }, row('other-model', 3, 2)] } });
});

test('a turn on a model service whose address gives no reference tells the session\'s model as asked and no service, and still no model that ran', () => {
  const usage = new PromptUsage();
  usage.restarted(false, ...unreferenced);
  assert.deepEqual(told(usage, result({ m: model(4, 5, 0, 0, { canonicalModel: 'claude-sonnet-x' }) })), { usage: { totalTokens: 9, inputTokens: 4, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, asked: 'magpie/anthropic/m' } });
  assert.deepEqual(told(usage, result({ m: model(5, 7, 0, 0, { canonicalModel: 'claude-sonnet-x' }), n: model(1, 1) })).usage.breakdown, [row('magpie/anthropic/m', 1, 2, 0, 0, 'asked'), row('n', 1, 1)]);
});

test('a turn on Claude\'s own models tells no service', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  const { usage: own } = told(usage, result({ m: model(1, 2) }));
  assert.deepEqual([own.service, own.asked], [undefined, undefined]);
  assert.deepEqual(own.breakdown, [row('m', 1, 2)], 'no canonical name: the SDK\'s own name, as the unlayered label');
});

const own = (name, asked, ...counts) => ({ asked, ...ran(name, ...counts) });

test('on Claude\'s own models the model asked for is told with the one that ran: a single model, whatever name it is asked as', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  // An alias is told as asked only where the main thread said which model ran; the others are named by key or canonical name.
  for (const [asked, key, confirmed] of [['claude-opus-x', 'claude-opus-x', []], ['opus', 'claude-opus-x', ['claude-opus-x']], ['claude-opus-x[1m]', 'claude-opus-x[1m]', []], ['opus', 'opus', []]]) {
    const { usage: said } = told(usage, result({ [key]: model(1, 2, 0, 0, { canonicalModel: 'claude-opus-x' }) }, { n: 1 }), asked, confirmed);
    assert.deepEqual(said.breakdown, [own('claude-opus-x', asked, 1, 2)], asked);
    usage.restarted(false);
  }
});

test('a lone active model that is not the one asked for is never taken for the main model: only a subagent grew, so it is told as served alone', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  const totals = (haiku) => result({ 'claude-opus-5-5': model(100, 100, 0, 0, { canonicalModel: 'claude-opus-5-5' }), 'claude-haiku-5-5': model(haiku, haiku, 0, 0, { canonicalModel: 'claude-haiku-5-5' }) });
  told(usage, totals(10), 'claude-opus-5-5');
  const { usage: said } = told(usage, totals(30), 'claude-opus-5-5', ['claude-opus-5-5']);
  assert.deepEqual(said.breakdown, [ran('claude-haiku-5-5', 20, 20)]);
  usage.restarted(false);
  told(usage, totals(10), 'opus', ['claude-opus-5-5']);
  assert.deepEqual(told(usage, totals(30), 'opus', ['claude-opus-5-5']).usage.breakdown, [ran('claude-haiku-5-5', 20, 20)]);
});

test('an alias asked is told as asked on the model the main thread said ran, with or without a subagent\'s model beside it', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  const sonnet = n => model(n, n, 0, 0, { canonicalModel: 'claude-sonnet-5-5' }), haiku = n => model(n, n, 0, 0, { canonicalModel: 'claude-haiku-5-5' });
  assert.deepEqual(told(usage, result({ 'claude-sonnet-5-5': sonnet(5) }), 'sonnet', ['claude-sonnet-5-5']).usage.breakdown, [own('claude-sonnet-5-5', 'sonnet', 5, 5)]);
  assert.deepEqual(told(usage, result({ 'claude-sonnet-5-5': sonnet(8), 'claude-haiku-5-5': haiku(40) }), 'sonnet', ['claude-sonnet-5-5']).usage.breakdown,
    [own('claude-sonnet-5-5', 'sonnet', 3, 3), ran('claude-haiku-5-5', 40, 40)]);
  // The main thread said nothing: a subagent alone in the turn is not the main model.
  assert.deepEqual(told(usage, result({ 'claude-sonnet-5-5': sonnet(8), 'claude-haiku-5-5': haiku(50) }), 'sonnet').usage.breakdown, [ran('claude-haiku-5-5', 10, 10)]);
});

test('with a subagent\'s model in the turn only the main model\'s row is told as asked, even where the subagent used more', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  const both = (main, sub) => result({ 'claude-opus-x': model(...main, 0, 0, { canonicalModel: 'claude-opus-x' }), 'claude-haiku-x': model(...sub, 0, 0, { canonicalModel: 'claude-haiku-x' }) });
  assert.deepEqual(told(usage, both([10, 10], [500, 500]), 'claude-opus-x').usage.breakdown, [own('claude-opus-x', 'claude-opus-x', 10, 10), ran('claude-haiku-x', 500, 500)]);
  // The main model asked for as its `[1m]` variant, and by the name it was keyed under.
  assert.deepEqual(told(usage, result({ 'claude-opus-x[1m]': model(30, 10, 0, 0, { canonicalModel: 'claude-opus-x' }), 'claude-haiku-x': model(501, 501, 0, 0, { canonicalModel: 'claude-haiku-x' }) }), 'claude-opus-x[1m]').usage.breakdown,
    [own('claude-opus-x', 'claude-opus-x[1m]', 30, 10), ran('claude-haiku-x', 1, 1)]);
  // An alias asked cannot be told from a subagent's model among several: none is told as asked.
  usage.restarted(false);
  assert.deepEqual(told(usage, both([1, 1], [2, 2]), 'opus').usage.breakdown, [ran('claude-opus-x', 1, 1), ran('claude-haiku-x', 2, 2)]);
});

test('two names of the main model are one asked row, and a model told by `model` never carries asked', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  assert.deepEqual(told(usage, result({ alias: model(1, 2, 0, 0, { canonicalModel: 'claude-x' }), 'claude-x[1m]': model(3, 4, 0, 0, { canonicalModel: 'claude-x' }) }), 'claude-x[1m]').usage.breakdown,
    [own('claude-x', 'claude-x[1m]', 4, 6)]);
  usage.restarted(false);
  const { usage: said } = told(usage, result({ m: model(1, 2), n: model(3, 4, 0, 0, { canonicalModel: 'claude-x' }) }), 'm');
  assert.deepEqual(said.breakdown, [row('m', 1, 2), ran('claude-x', 3, 4)]);
  assert.ok(said.breakdown.every(item => !('model' in item && ('asked' in item || 'served' in item))));
});

test('a model chosen between turns is the asked of the turns after, and several results of one prompt keep their own', () => {
  const usage = new PromptUsage();
  usage.restarted(false);
  usage.hold(usage.measure(result({ 'claude-opus-x': model(10, 0, 0, 0, { canonicalModel: 'claude-opus-x' }) }), 'opus', ['claude-opus-x']));
  // The results hold the query's totals: the model of the turn before is still in it, and says nothing new.
  usage.hold(usage.measure(result({ 'claude-opus-x': model(10, 0, 0, 0, { canonicalModel: 'claude-opus-x' }), 'claude-sonnet-x': model(5, 0, 0, 0, { canonicalModel: 'claude-sonnet-x' }) }), 'sonnet', ['claude-sonnet-x']));
  assert.deepEqual(usage.take().usage.breakdown, [own('claude-opus-x', 'opus', 10, 0), own('claude-sonnet-x', 'sonnet', 5, 0)]);
});

test('a model service\'s turn and a loaded first turn tell no asked of Claude\'s own', () => {
  const usage = new PromptUsage();
  usage.restarted(false, service);
  assert.deepEqual(told(usage, result({ a: model(1, 1, 0, 0, { canonicalModel: 'c' }), b: model(1, 1, 0, 0, { canonicalModel: 'd' }) }), 'a').usage.breakdown,
    [row('a', 1, 1), row('b', 1, 1)]);
  usage.restarted(true);
  assert.deepEqual(told(usage, result({ a: model(9, 9) }, { usage: { input_tokens: 1 } }), 'a').usage.breakdown, undefined);
});

// The session, with the SDK's results said as the test places them.
async function session(t, { sdk = fixtureSdk(), ...options } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'coda-claude-usage-'));
  const s = new ClaudeSession({ sdk, env: { ...process.env, CODA_PLUGIN_STATE: cwd }, environment: value => ({ ...value }), ...options });
  s.connect({ readable: new ReadableStream({ start() {} }), writable: new WritableStream({ write() {} }) });
  t.after(async () => { await s.close(); await rm(cwd, { recursive: true, force: true }); });
  return { s, cwd };
}
async function until(fn) { for (let i = 0; i < 1000; i++) { const value = await fn(); if (value) return value; await delay(5); } throw new Error('Timed out'); }
const ask = (s, text) => s.prompt({ prompt: [{ type: 'text', text }] });
// A prompt of the fixture's that waits for the test to say its result.
async function manual(s, text = 'manual') {
  const query = queries.get(s.sessionId), before = query.received.length, pending = ask(s, text);
  await until(() => query.received.length > before && query.inputId === query.received.at(-1).uuid);
  return { pending, id: query.inputId, query, emit: async message => { query.emit(message); await query.stop(undefined); } };
}

test('a prompt\'s response carries the turn\'s usage at the top level, turn by turn, and says only the stop reason when nothing was used', async t => {
  const { s, cwd } = await session(t);
  await s.open({ cwd, mcpServers: [] });
  const first = await manual(s);
  await first.emit(result({ 'fixture-model': model(100, 20, 5000, 300) }, { user_message_uuid: first.id, user_message_uuids: [first.id] }));
  assert.deepEqual(await first.pending, { stopReason: 'end_turn',
    usage: { totalTokens: 5420, inputTokens: 100, outputTokens: 20, cachedReadTokens: 5000, cachedWriteTokens: 300, breakdown: [row('fixture-model', 100, 20, 5000, 300)] } });
  const second = await manual(s);
  await second.emit(result({ 'fixture-model': model(160, 70, 5000, 900), 'task-model': model(7, 8, 9, 0, { canonicalModel: 'claude-task' }) }, { user_message_uuid: second.id, user_message_uuids: [second.id] }));
  assert.deepEqual(await second.pending, { stopReason: 'end_turn',
    usage: { totalTokens: 60 + 50 + 600 + 7 + 8 + 9, inputTokens: 67, outputTokens: 58, cachedReadTokens: 9, cachedWriteTokens: 600,
      breakdown: [row('fixture-model', 60, 50, 0, 600), ran('claude-task', 7, 8, 9, 0)] } });
  // Nothing used (as the fixture's own results say): no usage, as before.
  assert.deepEqual(await ask(s, 'hello'), { stopReason: 'end_turn' });
});

test('a loaded session\'s first turn does not count its history, and says what its main loop used; the turn after counts the differences', async t => {
  const { s, cwd } = await session(t);
  const opened = await s.open({ cwd, mcpServers: [] });
  await ask(s, 'one');
  const again = (await session(t, { sdk: s.sdk })).s;
  await again.open({ cwd, mcpServers: [] }, s.sessionId);
  assert.ok(opened.sessionId);
  const first = await manual(again);
  await first.emit(result({ 'fixture-model': model(900000, 400000, 20000000, 800000) },
    { user_message_uuid: first.id, user_message_uuids: [first.id], usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 5, cache_creation_input_tokens: 6 } }));
  assert.deepEqual(await first.pending, { stopReason: 'end_turn', usage: { totalTokens: 18, inputTokens: 3, outputTokens: 4, cachedReadTokens: 5, cachedWriteTokens: 6 } });
  const next = await manual(again);
  await next.emit(result({ 'fixture-model': model(900010, 400020, 20000100, 800000) }, { user_message_uuid: next.id, user_message_uuids: [next.id] }));
  assert.deepEqual(await next.pending, { stopReason: 'end_turn',
    usage: { totalTokens: 130, inputTokens: 10, outputTokens: 20, cachedReadTokens: 100, cachedWriteTokens: 0, breakdown: [row('fixture-model', 10, 20, 100, 0)] } });
});

test('a message steered into a prompt whose own turn ended first is answered with both results\' usage in one response', async t => {
  const { s, cwd } = await session(t);
  await s.open({ cwd, mcpServers: [] });
  const turn = await manual(s);
  // What is said into the turn waits for the test to name it in a result, as the fixture would else answer it itself.
  turn.query.pause();
  assert.equal(s.steer({ prompt: [{ type: 'text', text: '再补一句' }] }).outcome, 'injected');
  const [taken] = s.steering;
  await turn.emit(result({ 'fixture-model': model(10, 10) }, { user_message_uuid: turn.id, user_message_uuids: [turn.id] }));
  let answered = false;
  turn.pending.then(() => { answered = true; });
  await delay(50);
  assert.equal(answered, false, 'the prompt waits for what was said into it');
  await turn.emit(result({ 'fixture-model': model(25, 12, 3) }, { user_message_uuid: taken, user_message_uuids: [taken] }));
  assert.deepEqual(await turn.pending, { stopReason: 'end_turn',
    usage: { totalTokens: 25 + 12 + 3, inputTokens: 25, outputTokens: 12, cachedReadTokens: 3, cachedWriteTokens: 0, breakdown: [row('fixture-model', 25, 12, 3, 0)] } });
});

test('a turn Claude began on its own moves the base and is told as no prompt\'s; a failed prompt tells none and leaves the next one its own', async t => {
  const { s, cwd } = await session(t);
  await s.open({ cwd, mcpServers: [] });
  const own = queries.get(s.sessionId);
  own.emit(result({ 'fixture-model': model(5000, 5000, 5000, 5000) }));
  await own.stop(undefined);
  const failing = await manual(s);
  await failing.emit(result({ 'fixture-model': model(5100, 5100, 5000, 5000) }, { subtype: 'error_during_execution', is_error: true, errors: ['这一轮失败了'], user_message_uuid: failing.id, user_message_uuids: [failing.id] }));
  await assert.rejects(failing.pending, /这一轮失败了/);
  const next = await manual(s);
  await next.emit(result({ 'fixture-model': model(5110, 5120, 5000, 5000) }, { user_message_uuid: next.id, user_message_uuids: [next.id] }));
  assert.deepEqual((await next.pending).usage.breakdown, [row('fixture-model', 10, 20)]);
});

test('on Claude\'s own models each turn tells the model chosen for it as asked, one chosen between turns included, and not a subagent\'s', async t => {
  const { s, cwd } = await session(t);
  await s.open({ cwd, mcpServers: [] });
  const turn = async (modelUsage) => {
    const next = await manual(s);
    await next.emit(result(modelUsage, { user_message_uuid: next.id, user_message_uuids: [next.id] }));
    return (await next.pending).usage.breakdown;
  };
  assert.deepEqual(await turn({ 'fixture-model': model(10, 1, 0, 0, { canonicalModel: 'fixture-model-v1' }), sub: model(5, 5, 0, 0, { canonicalModel: 'claude-sub' }) }),
    [own('fixture-model-v1', 'fixture-model-v1', 10, 1), ran('claude-sub', 5, 5)]);
  await s.configure('model', 'other-model');
  // The query's totals still hold the first turn's models, which used nothing in this one.
  assert.deepEqual(await turn({ 'fixture-model': model(10, 1, 0, 0, { canonicalModel: 'fixture-model-v1' }), sub: model(5, 5, 0, 0, { canonicalModel: 'claude-sub' }),
    'other-model': model(7, 2, 0, 0, { canonicalModel: 'claude-other' }) }), [own('claude-other', 'other-model', 7, 2)]);
});

test('only the main thread\'s models confirm the main row, and none of one turn is left for the next', async t => {
  const { s, cwd } = await session(t);
  await s.open({ cwd, mcpServers: [] });
  const sonnet = n => model(n, n, 0, 0, { canonicalModel: 'claude-sonnet-5-5' }), haiku = n => model(n, n, 0, 0, { canonicalModel: 'claude-haiku-5-5' });
  const said = (turn, model, parent) => turn.query.emit({ type: 'assistant', parent_tool_use_id: parent, message: { id: `m-${model}-${parent}`, model, content: [{ type: 'text', text: '好' }] } });
  const end = (turn, modelUsage) => turn.emit(result(modelUsage, { user_message_uuid: turn.id, user_message_uuids: [turn.id] }));
  // The main thread ran on Sonnet, asked for as the session's model: it is told as asked with a Haiku subagent beside it.
  const first = await manual(s);
  said(first, 'claude-sonnet-5-5', null); said(first, 'claude-haiku-5-5', 'tool-sub');
  await end(first, { 'claude-sonnet-5-5': sonnet(10), 'claude-haiku-5-5': haiku(40) });
  assert.deepEqual((await first.pending).usage.breakdown, [own('claude-sonnet-5-5', 'fixture-model-v1', 10, 10), ran('claude-haiku-5-5', 40, 40)]);
  // The next turn's main thread said nothing of Sonnet: only a subagent grew, Sonnet's, and it is told as served alone.
  const second = await manual(s);
  said(second, 'claude-haiku-5-5', 'tool-sub');
  await end(second, { 'claude-sonnet-5-5': sonnet(30), 'claude-haiku-5-5': haiku(40) });
  assert.deepEqual((await second.pending).usage.breakdown, [ran('claude-sonnet-5-5', 20, 20)]);
  // A subagent's Haiku alone in the turn, beside a main model whose counts did not move.
  const third = await manual(s);
  await end(third, { 'claude-sonnet-5-5': sonnet(30), 'claude-haiku-5-5': haiku(45) });
  assert.deepEqual((await third.pending).usage.breakdown, [ran('claude-haiku-5-5', 5, 5)]);
});

// ── When it was used: the samples of a turn's model responses (heard), and the ten minutes they came in.
const clock = start => { const at = { ms: Date.parse(start), now: () => at.ms, set(time) { at.ms = Date.parse(time); return at; } }; return at; };
const api = (input_tokens, output_tokens, cache_read_input_tokens = 0, cache_creation_input_tokens = 0) => ({ input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens });
const answer = (id, name, usage, parent = null, more = {}) => ({ type: 'assistant', parent_tool_use_id: parent, message: { id, model: name, content: [], usage }, ...more });
const event = (event, parent = null) => ({ type: 'stream_event', parent_tool_use_id: parent, event });
const FOUR = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens'];
const summed = parts => Object.fromEntries(FOUR.map(field => [field, parts.reduce((sum, part) => sum + (part[field] ?? 0), 0)]));
const top = usage => Object.fromEntries(FOUR.map(field => [field, usage[field] ?? 0]));
// Each part as its model, its ten minutes (`HH:M`), its input and its output.
const slots = usage => usage.breakdown.map(part => [part.model ?? part.asked ?? part.served, part.at?.slice(11, 15), part.inputTokens, part.outputTokens]);
const sound = usage => {
  if (!usage.breakdown) return;
  assert.deepEqual(summed(usage.breakdown), top(usage), 'the parts are the total');
  assert.ok(usage.breakdown.every(part => FOUR.every(field => (part[field] ?? 0) >= 0) && FOUR.some(field => part[field] > 0)), 'none below 0, none empty');
};
const fresh = (start, resumed = false, ...requested) => { const at = clock(start), usage = new PromptUsage({ now: at.now }); usage.restarted(resumed, ...requested); return { at, usage }; };

test('a turn over several ten minutes is told by when each response came, what no response covers with no time, and all of it is the result\'s', () => {
  const { at, usage } = fresh('2026-12-31T10:01:00Z');
  usage.heard(answer('a', 'm', api(100, 10, 1000, 50)));
  at.set('2026-12-31T10:09:00Z'); usage.heard(answer('b', 'm', api(20, 5)));
  at.set('2026-12-31T10:31:00Z'); usage.heard(answer('c', 'm', api(7, 3, 0, 1)));
  at.set('2026-12-31T10:32:00Z');
  const { usage: said } = told(usage, result({ m: model(130, 20, 1000, 51) }));
  assert.deepEqual(top(said), { inputTokens: 130, outputTokens: 20, cachedReadTokens: 1000, cachedWriteTokens: 51 });
  assert.deepEqual(slots(said), [['m', '10:0', 120, 15], ['m', '10:3', 7, 3], ['m', undefined, 3, 2]]);
  sound(said);
  assert.equal(new Date(said.breakdown[0].at).toISOString(), said.breakdown[0].at);
  // The next turn has none of these.
  usage.heard(answer('d', 'm', api(1, 1)));
  assert.deepEqual(told(usage, result({ m: model(131, 21, 1000, 51) })).usage.breakdown, [row('m', 1, 1)]);
});

test('a turn that used all of it in the ten minutes it ends in is told as before, with no time', () => {
  const { at, usage } = fresh('2026-12-31T10:01:00Z');
  usage.heard(answer('a', 'm', api(100, 10)));
  at.set('2026-12-31T10:09:00Z'); usage.heard(answer('b', 'm', api(20, 5)));
  assert.deepEqual(told(usage, result({ m: model(130, 20) })), { usage: { totalTokens: 150, inputTokens: 130, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0, breakdown: [row('m', 130, 20)] } });
});

test('a message told several times counts once, as last told; the stream\'s final count stands over its complete form, and a synthetic one is none', () => {
  const { at, usage } = fresh('2026-12-31T10:01:00Z');
  usage.heard(event({ type: 'message_start', message: { id: 'a', model: 'm', usage: api(100, 1) } }));
  usage.heard(answer('a', 'm', api(100, 1)));
  usage.heard(event({ type: 'message_delta', usage: { output_tokens: 40, input_tokens: 0 } }));
  usage.heard(answer('a', 'm', api(100, 1)));
  // A subagent's, not streamed: its last form is the whole.
  usage.heard(answer('s', 'm', api(10, 1), 'tool')); usage.heard(answer('s', 'm', api(10, 9), 'tool'));
  usage.heard(answer('x', '<synthetic>', api(5000, 5000))); usage.heard(answer('y', 'm', api(5000, 5000), null, { error: 'rate_limit' }));
  at.set('2026-12-31T10:11:00Z');
  assert.deepEqual(slots(told(usage, result({ m: model(110, 60) })).usage), [['m', '10:0', 110, 49], ['m', undefined, 0, 11]]);
});

test('responses that say more than the result are brought down to it, field by field', () => {
  const { at, usage } = fresh('2026-12-31T10:01:00Z');
  usage.heard(answer('a', 'm', api(100, 10, 7)));
  at.set('2026-12-31T10:11:00Z'); usage.heard(answer('b', 'm', api(201, 10, 7)));
  at.set('2026-12-31T10:21:00Z');
  const { usage: said } = told(usage, result({ m: model(100, 40, 3) }));
  assert.deepEqual(top(said), { inputTokens: 100, outputTokens: 40, cachedReadTokens: 3, cachedWriteTokens: 0 });
  sound(said);
  assert.deepEqual(said.breakdown.map(part => part.at?.slice(11, 15)), ['10:0', '10:1', undefined]);
  assert.equal(said.breakdown[2].outputTokens, 20);
});

test('a subagent on another model has its own times; a response of a model the result does not name has the time of what is left', () => {
  const { at, usage } = fresh('2026-12-31T10:01:00Z');
  usage.heard(answer('a', 'claude-opus-x', api(100, 10))); usage.heard(answer('b', 'claude-haiku-x', api(40, 4), 'tool')); usage.heard(answer('z', 'claude-other', api(9, 9), 'tool'));
  at.set('2026-12-31T10:11:00Z'); usage.heard(answer('c', 'claude-haiku-x', api(50, 5), 'tool'));
  const { usage: said } = told(usage, result({ 'claude-opus-x[1m]': model(100, 10, 0, 0, { canonicalModel: 'claude-opus-x' }), haiku: model(100, 10, 0, 0, { canonicalModel: 'claude-haiku-x' }) }), 'opus', ['claude-opus-x']);
  assert.deepEqual(said.breakdown.map(({ at, ...part }) => [at?.slice(11, 15), part]), [['10:0', own('claude-opus-x', 'opus', 100, 10)],
    ['10:0', ran('claude-haiku-x', 49, 5)], ['10:1', ran('claude-haiku-x', 50, 5)], [undefined, ran('claude-haiku-x', 1, 0)]]);
  sound(said);
});

test('what a subagent used after its parent\'s turn was told is the next turn\'s, with its time', () => {
  const { at, usage } = fresh('2026-12-31T10:01:00Z');
  usage.heard(answer('a', 'm', api(10, 1)));
  assert.equal(told(usage, result({ m: model(10, 1) })).usage.totalTokens, 11);
  at.set('2026-12-31T10:12:00Z'); usage.heard(answer('late', 'm', api(30, 3), 'tool'));
  at.set('2026-12-31T10:41:00Z'); usage.heard(answer('b', 'm', api(5, 1)));
  const { usage: said } = told(usage, result({ m: model(45, 5) }));
  assert.deepEqual(slots(said), [['m', '10:1', 30, 3], ['m', '10:4', 5, 1]]);
});

test('a loaded session\'s first turn has its subagents\' as their responses say, with the main loop\'s own, by time; its history is never in it', () => {
  const history = more => ({ 'claude-opus-x': model(90000, 40000, 2000000, 80000, { canonicalModel: 'claude-opus-x' }), 'claude-haiku-x': model(7000, 7000, 0, 0, { canonicalModel: 'claude-haiku-x' }), ...more });
  const { at, usage } = fresh('2026-12-31T10:01:00Z', true);
  usage.heard(answer('a', 'claude-opus-x', api(12, 4))); usage.heard(answer('s', 'claude-haiku-x', api(40, 4, 100), 'tool'));
  at.set('2026-12-31T10:11:00Z'); usage.heard(answer('b', 'claude-opus-x', api(8, 2)));
  const { usage: said } = told(usage, result(history(), { usage: api(20, 10) }), 'opus', ['claude-opus-x']);
  assert.deepEqual(top(said), { inputTokens: 60, outputTokens: 14, cachedReadTokens: 100, cachedWriteTokens: 0 });
  assert.deepEqual(said.breakdown.map(({ at, ...part }) => [at?.slice(11, 15), part.asked, part.served, part.inputTokens, part.outputTokens]).sort(), [['10:0', 'opus', 'claude-opus-x', 12, 4],
    ['10:0', undefined, 'claude-haiku-x', 40, 4], ['10:1', 'opus', 'claude-opus-x', 8, 2], [undefined, 'opus', 'claude-opus-x', 0, 4]].sort());
  sound(said);
  // All in the ten minutes it ends in: the subagent's are there, by model, with no time.
  const short = fresh('2026-12-31T10:01:00Z', true).usage;
  short.heard(answer('a', 'claude-opus-x', api(12, 4))); short.heard(answer('s', 'claude-haiku-x', api(40, 4), 'tool'));
  assert.deepEqual(told(short, result(history(), { usage: api(12, 4) }), 'opus', ['claude-opus-x']).usage.breakdown.sort((a, b) => a.inputTokens - b.inputTokens),
    [own('claude-opus-x', 'opus', 12, 4), ran('claude-haiku-x', 40, 4)]);
  // With no subagent it is told as before.
  const alone = fresh('2026-12-31T10:01:00Z', true).usage;
  alone.heard(answer('a', 'claude-opus-x', api(12, 4)));
  assert.deepEqual(told(alone, result(history(), { usage: api(12, 4) }), 'opus', ['claude-opus-x']), { usage: { totalTokens: 16, inputTokens: 12, outputTokens: 4, cachedReadTokens: 0, cachedWriteTokens: 0 } });
});

test('on a model service the times are told on the service and the model asked; with no reference to the service, on the session\'s model as asked', () => {
  const turn = (requested, askedAs) => {
    const { at, usage } = fresh('2026-12-31T10:01:00Z', false, requested, askedAs);
    usage.heard(event({ type: 'message_start', message: { id: 'a', model: 'group/ds-flash', usage: api(0, 0) } })); usage.heard(answer('a', 'group/ds-flash', api(0, 0)));
    usage.heard(event({ type: 'message_delta', usage: api(100, 20) }));
    at.set('2026-12-31T10:11:00Z'); usage.heard(answer('b', 'group/ds-flash', api(5, 1)));
    return told(usage, result({ 'group/ds-flash': model(105, 21, 0, 0, { canonicalModel: 'claude-sonnet-x' }) })).usage;
  };
  const said = turn(service);
  assert.deepEqual([said.service, said.asked, said.totalTokens], [service.service, service.asked, 126]);
  assert.deepEqual(said.breakdown.map(({ at, ...part }) => [at.slice(11, 15), part]), [['10:0', { ...service, inputTokens: 100, outputTokens: 20, cachedReadTokens: 0, cachedWriteTokens: 0 }],
    ['10:1', { ...service, inputTokens: 5, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0 }]]);
  const alone = turn({ asked: 'magpie/anthropic/group/ds-flash' }, 'group/ds-flash');
  assert.deepEqual([alone.service, alone.asked, alone.totalTokens], [undefined, 'magpie/anthropic/group/ds-flash', 126]);
  assert.deepEqual(alone.breakdown.map(({ at, ...part }) => [at.slice(11, 15), part]), [['10:0', row('magpie/anthropic/group/ds-flash', 100, 20, 0, 0, 'asked')], ['10:1', row('magpie/anthropic/group/ds-flash', 5, 1, 0, 0, 'asked')]]);
});

test('a service that answers under a model name of its own: with one model used the responses are all that model\'s, by time', () => {
  const { at, usage } = fresh('2026-12-31T10:01:00Z', false, service);
  usage.heard(answer('a', 'upstream-flash-1', api(100, 20, 30)));
  at.set('2026-12-31T10:11:00Z'); usage.heard(answer('s', 'upstream-flash-2', api(40, 4), 'tool'));
  at.set('2026-12-31T10:21:00Z'); usage.heard(answer('b', 'upstream-flash-1', api(5, 1)));
  // A model the results name and this turn did not use does not make it two.
  const { usage: said } = told(usage, result({ [service.asked]: model(150, 26, 30), idle: model(0, 0) }));
  assert.deepEqual([said.service, said.asked, top(said)], [service.service, service.asked, { inputTokens: 150, outputTokens: 26, cachedReadTokens: 30, cachedWriteTokens: 0 }]);
  const part = (...counts) => { const { model, ...rest } = row('', ...counts); return { ...service, ...rest }; };
  assert.deepEqual(said.breakdown.map(({ at, ...rest }) => [at?.slice(11, 15), rest]), [['10:0', part(100, 20, 30)], ['10:1', part(40, 4)], ['10:2', part(5, 1)], [undefined, part(5, 1)]]);
  sound(said);
});

// The parts of several models as `slots`, by model and by time, that of no time last.
const byName = usage => { const key = ([name, slot = '~']) => `${name} ${slot}`; return slots(usage).sort((a, b) => key(a) < key(b) ? -1 : 1); };
// A turn of two models over what its subagents' responses say (`[time, model name, ...counts]`), ending in `results`: its parts.
const two = (parts, results, requested = service) => {
  const { at, usage } = fresh('2026-12-31T10:01:00Z', false, requested);
  parts.forEach(([time, name, ...counts], i) => { at.set(`2026-12-31T${time}:00Z`); usage.heard(answer(`r${i}`, name, api(...counts), 'tool')); });
  at.set('2026-12-31T10:31:00Z');
  const { usage: said } = told(usage, result(Object.fromEntries(Object.entries(results).map(([name, counts]) => [name, model(...counts)]))));
  sound(said);
  assert.deepEqual(byName({ breakdown: Object.entries(results).map(([name]) => ({ model: name, ...summed(said.breakdown.filter(part => (part.model ?? part.asked) === name)) })) }),
    byName({ breakdown: Object.entries(results).map(([name, counts]) => ({ model: name, ...top(model(...counts)) })) }), 'each model has what the result says');
  return byName(said);
};

test('a service that answers under names of its own for two models used: its responses are parted between them by what each has left, count by count, to the last token', () => {
  assert.deepEqual(two([['10:01', 'upstream-flash', 100, 20], ['10:11', 'upstream-small', 40, 4]], { [service.asked]: [100, 20], small: [40, 4] }), [
    [service.asked, '10:0', 71, 16], [service.asked, '10:1', 29, 4], ['small', '10:0', 29, 4], ['small', '10:1', 11, 0]]);
  // One token at a time, with room for one in each.
  assert.deepEqual(two([['10:01', 'up', 1, 0], ['10:11', 'up', 1, 0]], { [service.asked]: [1, 0], small: [1, 0] }).map(([, slot, input]) => [slot, input]).sort(), [['10:0', 1], ['10:1', 1]]);
});

test('a response under a known name is that model\'s; one under none goes by what the known ones leave', () => {
  const heard = [['10:01', service.asked, 100, 20], ['10:11', 'upstream-small', 40, 4]];
  assert.deepEqual(two(heard, { [service.asked]: [100, 20], small: [40, 4] }), [[service.asked, '10:0', 100, 20], ['small', '10:1', 40, 4]]);
  // Fewer than the results say: what is not covered has no time.
  assert.deepEqual(two(heard, { [service.asked]: [110, 20], small: [40, 5] }), [[service.asked, '10:0', 100, 20], [service.asked, '10:1', 8, 0], [service.asked, undefined, 2, 0],
    ['small', '10:1', 32, 4], ['small', undefined, 8, 1]]);
});

test('responses under no known name that say more than the results are brought down to them, in the proportion of their times', () => {
  assert.deepEqual(two([['10:01', 'up-1', 60, 6], ['10:11', 'up-2', 20, 2]], { [service.asked]: [30, 3], small: [10, 1] }), [
    [service.asked, '10:0', 22, 2], [service.asked, '10:1', 8, 1], ['small', '10:0', 8, 1], ['small', '10:1', 2, 0]]);
});

test('what a named response says beyond its model is let go, never another\'s time, and no response is told for two models', () => {
  assert.deepEqual(two([['10:01', 'a', 100, 20]], { a: [100, 10], b: [0, 10] }, null), [['a', '10:0', 100, 10], ['b', undefined, 0, 10]]);
  // Beside one under no name, which is of what is left alone.
  assert.deepEqual(two([['10:01', 'a', 100, 20], ['10:11', 'z', 0, 6]], { a: [100, 10], b: [0, 10] }, null), [['a', '10:0', 100, 10], ['b', '10:1', 0, 6], ['b', undefined, 0, 4]]);
  // Two rows go by one name but for its window.
  assert.deepEqual(two([['10:01', 'm', 60, 6]], { m: [60, 6], 'm[1m]': [60, 6] }, null), [['m', '10:0', 30, 3], ['m', undefined, 30, 3], ['m[1m]', '10:0', 30, 3], ['m[1m]', undefined, 30, 3]]);
});

test('a response under the name of a model that used nothing this turn is not the one\'s that did, on a model service too', () => {
  for (const [requested, main] of [[null, 'a'], [service, service.asked]]) {
    const { at, usage } = fresh('2026-12-31T10:01:00Z', false, requested);
    told(usage, result({ [main]: model(10, 1), b: model(10, 1) }));
    usage.heard(answer('late', 'b', api(40, 4), 'tool'));
    at.set('2026-12-31T10:21:00Z');
    const { usage: said } = told(usage, result({ [main]: model(60, 6), b: model(10, 1) }));
    assert.deepEqual([said.inputTokens, said.outputTokens, said.breakdown?.some(part => part.at) ?? false], [50, 5, false]);
  }
});

test('on a model service what a subagent\'s response says more once its model was told of gives no time to the model asked', () => {
  const { at, usage } = fresh('2026-12-31T23:50:00Z', false, service);
  usage.heard(answer('s', 'b', api(0, 1), 'tool')); usage.heard(answer('m0', service.asked, api(1, 0)));
  told(usage, result({ [service.asked]: model(1, 0), b: model(0, 5) }));
  usage.heard(answer('s', 'b', api(0, 5), 'tool'));
  at.set('2027-01-01T00:00:00Z'); usage.heard(answer('m1', service.asked, api(0, 2)));
  at.set('2027-01-01T00:11:00Z');
  assert.deepEqual(slots(told(usage, result({ [service.asked]: model(1, 8), b: model(0, 5) })).usage), [[service.asked, '00:0', 0, 2], [service.asked, undefined, 0, 6]]);
});

test('on a model service the main thread\'s responses are the model asked\'s, though they go by the name of another the query used', () => {
  const { at, usage } = fresh('2026-12-31T10:01:00Z', false, service);
  told(usage, result({ [service.asked]: model(10, 1), b: model(10, 1) }));
  usage.heard(answer('m1', 'b', api(40, 4)));
  at.set('2026-12-31T10:21:00Z');
  assert.deepEqual(slots(told(usage, result({ [service.asked]: model(60, 6), b: model(10, 1) })).usage), [[service.asked, '10:0', 40, 4], [service.asked, undefined, 10, 1]]);
});

test('and so where the other is used in the turn as well', () => {
  const { at, usage } = fresh('2026-12-31T10:01:00Z', false, service);
  usage.heard(answer('m', 'b', api(40, 4)));
  at.set('2026-12-31T10:11:00Z'); usage.heard(answer('s', 'b', api(10, 1), 'tool'));
  at.set('2026-12-31T10:21:00Z');
  assert.deepEqual(byName(told(usage, result({ [service.asked]: model(40, 4), b: model(10, 1) })).usage), [['b', '10:1', 10, 1], [service.asked, '10:0', 40, 4]]);
});

test('a service that answers under the name of a model of the session\'s history has its times all the same', () => {
  const { at, usage } = fresh('2026-12-31T10:01:00Z', true, service), history = { 'claude-opus-x': model(9000, 900) };
  told(usage, result({ ...history, [service.asked]: model(10, 1) }, { usage: api(10, 1) }));
  usage.heard(answer('a', 'claude-opus-x', api(40, 4)));
  at.set('2026-12-31T10:21:00Z');
  assert.deepEqual(slots(told(usage, result({ ...history, [service.asked]: model(50, 5) })).usage), [[service.asked, '10:0', 40, 4]]);
});

test('a response over a ten minutes\' end, or a day\'s, has its input where it began and its output where it grew', () => {
  const { at, usage } = fresh('2026-12-31T23:59:30Z');
  const start = (id, usage) => event({ type: 'message_start', message: { id, model: 'm', usage } }), delta = usage => event({ type: 'message_delta', usage });
  const parts = usage => usage.breakdown.map(part => [part.at, ...FOUR.map(field => part[field])]);
  usage.heard(start('a', api(100, 1, 50, 5)));
  at.set('2027-01-01T00:00:20Z'); usage.heard(answer('a', 'm', api(100, 1, 50, 5))); usage.heard(delta({ output_tokens: 20 }));
  const { usage: said } = told(usage, result({ m: model(100, 20, 50, 5) }));
  assert.deepEqual(parts(said), [['2026-12-31T23:59:30.000Z', 100, 1, 50, 5], ['2027-01-01T00:00:20.000Z', 0, 19, 0, 0]]);
  sound(said);
  // The input its end puts right is of its beginning too (a service that says 0 as it starts).
  at.set('2027-01-01T00:09:00Z'); usage.heard(start('b', api(0, 0)));
  at.set('2027-01-01T00:11:00Z'); usage.heard(delta(api(70, 9, 3)));
  assert.deepEqual(parts(told(usage, result({ m: model(170, 29, 53, 5) })).usage), [['2027-01-01T00:09:00.000Z', 70, 0, 3, 0], ['2027-01-01T00:11:00.000Z', 0, 9, 0, 0]]);
  // Told in the ten minutes it ended in, and all of it in them: as before.
  usage.heard(start('c', api(1, 0))); at.set('2027-01-01T00:12:00Z'); usage.heard(delta({ output_tokens: 2 }));
  assert.deepEqual(told(usage, result({ m: model(171, 31, 53, 5) })).usage.breakdown, [row('m', 1, 2)]);
});

test('a subagent\'s response, not streamed, has its input at its first form and its output as each form says more; told in part, only what is more', () => {
  const { at, usage } = fresh('2026-12-31T10:09:00Z');
  usage.heard(answer('s', 'm', api(10, 1), 'tool'));
  at.set('2026-12-31T10:11:00Z'); usage.heard(answer('s', 'm', api(10, 9), 'tool'));
  assert.deepEqual(slots(told(usage, result({ m: model(10, 9) })).usage), [['m', '10:0', 10, 1], ['m', '10:1', 0, 8]]);
  at.set('2026-12-31T10:19:00Z'); usage.heard(answer('p', 'm', api(30, 2), 'tool'));
  assert.equal(told(usage, result({ m: model(40, 11) })).usage.totalTokens, 32);
  at.set('2026-12-31T10:21:00Z'); usage.heard(answer('p', 'm', api(34, 7), 'tool'));
  assert.deepEqual(slots(told(usage, result({ m: model(44, 16) })).usage), [['m', '10:1', 4, 0], ['m', '10:2', 0, 5]]);
});

test('the output of one response is of each ten minutes it grew in, streamed or not, on Claude\'s own models and a service\'s', () => {
  for (const requested of [null, service]) for (const streamed of [true, false]) {
    const name = requested?.asked ?? 'm', { at, usage } = fresh('2026-12-31T23:59:00Z', false, requested);
    usage.heard(streamed ? event({ type: 'message_start', message: { id: 'a', model: name, usage: api(7, 5, 3) } }) : answer('a', name, api(7, 5, 3)));
    at.set('2027-01-01T00:01:00Z'); usage.heard(streamed ? event({ type: 'message_delta', usage: { output_tokens: 10 } }) : answer('a', name, api(7, 10, 3)));
    const { usage: said } = told(usage, result({ [name]: model(7, 10, 3) }));
    assert.deepEqual(slots(said), [[name, '23:5', 7, 5], [name, '00:0', 0, 5]]);
    sound(said);
  }
});

test('the output of a response told of midway is told once, each ten minutes\' by what it grew, and no more than it said last', () => {
  const { at, usage } = fresh('2026-12-31T10:09:00Z'), says = (time, output) => { at.set(`2026-12-31T${time}:00Z`); usage.heard(answer('s', 'm', api(30, output), 'tool')); };
  says('10:09', 2); says('10:11', 5);
  assert.deepEqual(slots(told(usage, result({ m: model(30, 5) })).usage), [['m', '10:0', 30, 2], ['m', '10:1', 0, 3]]);
  says('10:12', 6); says('10:21', 12); says('10:31', 20); says('10:41', 15);
  assert.deepEqual(slots(told(usage, result({ m: model(30, 15) })).usage), [['m', '10:1', 0, 1], ['m', '10:2', 0, 6], ['m', '10:3', 0, 3]]);
});

test('with times, what no model is told of is on the session\'s model as asked: a loaded session\'s first turn with no name for it, or two turns\' of two models', () => {
  const first = (usage, asked, ...counts) => usage.measure(result({ x: model(9000, 900) }, { usage: api(...counts) }), asked);
  const { at, usage } = fresh('2026-12-31T10:01:00Z', true);
  usage.heard(answer('s', 'claude-haiku-x', api(40, 4), 'tool'));
  at.set('2026-12-31T10:11:00Z'); usage.hold(first(usage, 'opus', 12, 3));
  const { usage: said } = usage.take();
  assert.deepEqual(said.breakdown.map(({ at, ...part }) => [at?.slice(11, 15), part]), [['10:0', ran('claude-haiku-x', 40, 4)], [undefined, row('opus', 12, 3, 0, 0, 'asked')]]);
  sound(said);
  for (const [requested, label] of [[[], { asked: 'sonnet' }], [[service], service], [unreferenced, unreferenced[0]]]) {
    const { at, usage } = fresh('2026-12-31T10:01:00Z', true);
    usage.heard(answer('a', 'claude-opus-x', api(12, 3))); usage.defer(first(usage, 'opus', 12, 3));
    usage.restarted(true, ...requested);
    at.set('2026-12-31T10:11:00Z'); usage.heard(answer('b', 'claude-sonnet-x', api(5, 1))); usage.hold(first(usage, 'sonnet', 5, 1));
    const { usage: said } = usage.take();
    assert.deepEqual(said.breakdown.map(({ at, inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, ...part }) => [at.slice(11, 15), part, inputTokens, outputTokens]), [['10:0', label, 12, 3], ['10:1', label, 5, 1]]);
    sound(said);
  }
});

test('a name is told as Coda takes it, or the usage would be dropped whole: no NUL and 200 characters, on a service and on Claude\'s own models, with times or none', () => {
  const long = 'x'.repeat(210), cut = long.slice(0, 200), names = usage => [usage, ...(usage.breakdown ?? [])].flatMap(part => ['asked', 'served', 'model'].filter(name => name in part).map(name => part[name]));
  const run = (requested, models, crossing) => {
    const { at, usage } = fresh('2026-12-31T10:01:00Z', false, ...requested), [main] = Object.keys(models);
    usage.heard(answer('a', main, api(10, 1)));
    if (crossing) at.set('2026-12-31T10:11:00Z');
    const { usage: said } = told(usage, result(models), 'opus');
    assert.ok(names(said).every(name => name.trim() && name.length <= 200 && !name.includes('\0')), JSON.stringify(names(said)));
    assert.equal(said.totalTokens, Object.values(models).reduce((sum, each) => sum + each.inputTokens + each.outputTokens, 0)); sound(said);
    return [said.asked, said.breakdown?.map(({ service, asked, served, model }) => [service, asked, served, model].filter(Boolean))];
  };
  const on = asked => [{ service: service.service, asked }], of = service.service;
  assert.deepEqual(run(on(long), { [long]: model(10, 1) }, false), [cut, undefined]);
  assert.deepEqual(run(on(long), { [long]: model(10, 1) }, true), [cut, [[of, cut]]]);
  for (const crossing of [false, true]) {
    assert.deepEqual(run(on(long), { [long]: model(10, 1), 'a\0b': model(5, 1) }, crossing), [cut, [[of, cut], ['ab']]]);
    assert.deepEqual(run([], { [long]: model(10, 1) }, crossing), [undefined, [[cut]]]);
    assert.deepEqual(run([], { m: model(10, 1, 0, 0, { canonicalModel: long }) }, crossing), [undefined, [[cut]]]);
  }
  // With no name left: the session's model with times, the total alone without.
  assert.deepEqual(run([], { m: model(10, 1), '\0': model(5, 1) }, false), [undefined, undefined]);
  assert.deepEqual(run([], { m: model(10, 1), '\0': model(5, 1) }, true), [undefined, [['m'], ['opus']]]);
  assert.deepEqual(run(on('\0'), { '\0': model(10, 1) }, true), [undefined, [[of, 'opus']]]);
});

test('with no difference to go by (a loaded session\'s first turn, a process that ended) a response\'s input and output have their own times too', () => {
  for (const resumed of [true, false]) {
    const { at, usage } = fresh('2026-12-31T10:09:00Z', resumed);
    usage.heard(event({ type: 'message_start', message: { id: 'a', model: 'm', usage: api(100, 1) } })); usage.heard(answer('s', 'n', api(10, 1), 'tool'));
    at.set('2026-12-31T10:11:00Z'); usage.heard(event({ type: 'message_delta', usage: { output_tokens: 20 } })); usage.heard(answer('s', 'n', api(10, 3), 'tool'));
    usage.hold(resumed ? usage.measure(result({ m: model(9000, 900) }, { usage: api(100, 20) })) : usage.known());
    const { usage: said } = usage.take();
    assert.deepEqual(byName(said), [['m', '10:0', 100, 1], ['m', '10:1', 0, 19], ['n', '10:0', 10, 1], ['n', '10:1', 0, 2]], `resumed ${resumed}`);
    sound(said);
  }
});

// A turn that failed with zeros, told by its `heard` ([model name, input, output]), then one of `then` ending in `results`: both told.
const zeros = result({}, { subtype: 'error_during_execution', is_error: true });
const afterZeros = (requested, heard, then, results) => {
  const { usage } = fresh('2026-12-31T10:01:00Z', false, requested);
  const hear = (turn, parts) => parts.forEach(([name, ...counts], i) => usage.heard(answer(`${turn}${i}`, name, api(...counts), i ? 'tool' : null)));
  hear('a', heard); const first = told(usage, zeros).usage;
  hear('b', then); const second = told(usage, result(results)).usage;
  return { usage, first, second };
};

test('what a crash that says zeros was told of is off the next result, under whatever name the service answered', () => {
  const { usage, first, second } = afterZeros(service, [['upstream', 30, 3]], [['upstream', 5, 1]], { [service.asked]: model(35, 4) });
  assert.deepEqual([first.totalTokens, second.totalTokens], [33, 6]);
  assert.deepEqual(top(second), { inputTokens: 5, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0 });
  assert.equal(told(usage, result({ [service.asked]: model(36, 5) })).usage.totalTokens, 2);
});

test('with several models under none of their names it is off the one that used most first, each count off its own, and the total is the results\'', () => {
  const { usage, first, second } = afterZeros(service, [['up-big', 30, 3, 7], ['up-small', 8, 2]], [['up-big', 5, 1]], { small: model(10, 3), [service.asked]: model(35, 4, 9) });
  assert.equal(first.totalTokens, 50);
  assert.deepEqual(top(second), { inputTokens: 7, outputTokens: 2, cachedReadTokens: 2, cachedWriteTokens: 0 });
  assert.deepEqual(slots(second), [['small', undefined, 7, 2], [service.asked, undefined, 0, 0]]);
  sound(second);
  assert.equal(told(usage, result({ small: model(11, 3), [service.asked]: model(35, 5, 9) })).usage.totalTokens, 2);
});

test('a name that is known has its own off first; what it cannot take is off the others, and what none can is let go', () => {
  // `m` was told of 30, and says 28: the 2 are off `n`.
  assert.deepEqual(slots(afterZeros(null, [['m', 30, 3]], [], { m: model(28, 3), n: model(10, 1) }).second), [['n', undefined, 8, 1]]);
  // More was told than the results ever say: nothing below 0, and the turn after has all of its own.
  const { usage, second } = afterZeros(null, [['m', 30, 3]], [], { m: model(20, 5) });
  assert.deepEqual(top(second), { inputTokens: 0, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0 });
  assert.equal(told(usage, result({ m: model(24, 6) })).usage.totalTokens, 5);
});

test('models heard under their own names are each told less their own', () => {
  const { second } = afterZeros(null, [['m', 30, 3, 100, 10], ['n', 8, 2]], [['m', 5, 1]], { m: model(35, 4, 120, 10), n: model(50, 9) });
  assert.deepEqual(second, { totalTokens: 75, inputTokens: 47, outputTokens: 8, cachedReadTokens: 20, cachedWriteTokens: 0, breakdown: [row('m', 5, 1, 20), row('n', 42, 7)] });
});

// Turns one after another, each `[responses heard, result, the reset said before them]`: what each was told of, in tokens.
const reset = trigger => ({ type: 'conversation_reset', new_conversation_id: 'n', ...(trigger ? { trigger } : {}) });
const turns = (...turns) => {
  const { usage } = fresh('2026-12-31T10:01:00Z');
  return turns.map(([heard, m, before], turn) => {
    if (before) usage.heard(before);
    heard.forEach((counts, i) => usage.heard(answer(`${turn}-${i}`, 'm', api(...counts))));
    const { usage: said } = told(usage, m);
    if (said) sound(said);
    return said?.totalTokens ?? 0;
  });
};
const says = (...counts) => result({ m: model(...counts) }), nothing = result({});

test('a result with no modelUsage leaves what a crash was told of to come off the next that has it', () => {
  assert.deepEqual(turns([[[30, 3]], zeros], [[], nothing], [[[5, 1]], says(35, 4)]), [33, 0, 6]);
});

test('a loaded session\'s first result with no modelUsage leaves its history to be told of: the next is its turn\'s alone', () => {
  const { usage } = fresh('2026-12-31T10:01:00Z', true);
  usage.heard(answer('a', 'm', api(3, 0))); usage.heard(answer('s', 'm', api(3, 0), 'tool'));
  assert.equal(told(usage, result({}, { usage: api(3, 0) })).usage.totalTokens, 6);
  usage.heard(answer('b', 'm', api(3, 0)));
  assert.equal(told(usage, result({ m: model(209, 0) }, { usage: api(3, 0) })).usage.totalTokens, 3);
  assert.equal(told(usage, result({ m: model(211, 0) })).usage.totalTokens, 2);
});

test('a result whose counts are all zero says nothing, whatever it says of how it ended', () => {
  for (const more of [{ is_error: true }, {}, { subtype: 'error_during_execution', is_error: true }]) {
    const { usage } = fresh('2026-12-31T10:01:00Z');
    told(usage, says(12, 0));
    usage.heard(answer('a', 'm', api(6, 0)));
    assert.equal(told(usage, result({ m: model(0, 0) }, more)).usage?.totalTokens, 6);
    assert.equal(told(usage, says(21, 0)).usage.totalTokens, 3);
    const loaded = fresh('2026-12-31T10:01:00Z', true).usage;
    assert.deepEqual(told(loaded, result({ m: model(0, 0) }, more)), {});
    assert.equal(told(loaded, result({ m: model(9000, 0) }, { usage: api(3, 0) })).usage.totalTokens, 3);
  }
});

test('/clear starts the count again: what was told before it comes off nothing after', () => {
  assert.deepEqual(turns([[[100, 10]], says(100, 10)], [[[30, 3]], zeros], [[[10, 1]], says(10, 1), reset('clear')]), [110, 33, 11]);
  assert.deepEqual(turns([[[30, 3]], zeros], [[], nothing, reset('clear')], [[[10, 1]], says(10, 1)]), [33, 0, 11]);
});

test('after /clear the counts are the turn\'s own, though they come to what they were before it', () => {
  assert.deepEqual(turns([[[100, 10]], says(100, 10)], [[[100, 10]], says(100, 10), reset('clear')], [[[1, 1]], says(101, 11)]), [110, 110, 2]);
});

test('what a crash after /clear was told of is in the counts after it, and comes off', () => {
  assert.deepEqual(turns([[[100, 10]], says(100, 10)], [[[30, 3]], zeros, reset('clear')], [[[5, 1]], says(35, 4)]), [110, 33, 6]);
});

test('what a subagent used after the last result and before /clear is told, at its own time, and gives none to what comes after', () => {
  const { at, usage } = fresh('2026-12-31T10:01:00Z');
  usage.heard(answer('a', 'm', api(50, 5)));
  assert.equal(told(usage, says(50, 5)).usage.totalTokens, 55);
  usage.heard(answer('s', 'n', api(20, 2), 'tool')); usage.heard(reset('clear'));
  at.set('2026-12-31T10:21:00Z'); usage.heard(answer('b', 'm', api(30, 3)));
  assert.deepEqual(byName(told(usage, says(40, 4)).usage), [['m', '10:2', 30, 3], ['m', undefined, 10, 1], ['n', '10:0', 20, 2]]);
});

test('a reset that is not /clear\'s starts nothing again: the history is not told twice, nor what a crash was told of', () => {
  for (const trigger of ['plan_mode_exit', 'fresh_session', 'onboarding', undefined, 'another']) {
    assert.deepEqual(turns([[[100, 10]], says(100, 10)], [[[5, 1]], says(105, 11), reset(trigger)]), [110, 6], trigger);
    assert.deepEqual(turns([[[30, 3]], zeros], [[[5, 1]], says(35, 4), reset(trigger)]), [33, 6], trigger);
  }
});

test('nothing wrong with the usage reaches the turn', () => {
  const usage = new PromptUsage({ now: () => { throw new Error('no clock'); } });
  usage.restarted(false);
  for (const m of [answer('a', 'm', api(1, 1)), { type: 'assistant' }, { type: 'stream_event' }, event({ type: 'message_start' }), event({ type: 'message_delta' }), null]) usage.heard(m);
  assert.doesNotThrow(() => told(usage, result({ m: model(1, 1) })));
});

// A session whose SDK the test speaks for, on a clock it sets; what it told Coda of its waits, and what the test says.
async function timed(t, start = '2026-12-31T10:01:00Z', options = {}) {
  const at = clock(start), { s, cwd } = await session(t, { now: at.now, ...options }), waits = [];
  s.notify = (method, params) => { if (method === '_coda/wait') waits.push(params); };
  await s.open({ cwd, mcpServers: [] }, options.resume);
  const query = queries.get(s.sessionId), system = (subtype, more = {}) => ({ type: 'system', subtype, ...more });
  // Each message heard before the clock moves on.
  const say = async (...messages) => { for (const m of messages) query.emit(m); await query.stop(undefined); };
  return { s, cwd, at, waits, query, say, system, init: () => system('init', { session_id: s.sessionId, model: 'fixture-model-v1' }),
    // The usage said of the waits, with the state it came with.
    used: () => waits.filter(wait => wait.usage).map(({ waitId, state, usage }) => [waitId, state, usage.totalTokens]) };
}
const of = turn => ({ user_message_uuid: turn.id, user_message_uuids: [turn.id] });
const spent = error => error.data?._meta?.coda?.usage;

test('a turn of Claude\'s own tells what it used in the one report that ends what it handled, and no prompt tells it again', async t => {
  const c = await timed(t);
  await c.say(c.system('task_started', { task_id: 'bg-1', task_type: 'local_bash', is_backgrounded: true }), c.system('task_started', { task_id: 'bg-2', task_type: 'local_bash', is_backgrounded: true }),
    c.system('task_notification', { task_id: 'bg-1', status: 'completed' }), c.system('task_notification', { task_id: 'bg-2', status: 'completed' }), c.init(), answer('a', 'fixture-model-v1', api(100, 10)));
  assert.deepEqual(c.waits.filter(wait => wait.state === 'handling').map(wait => wait.waitId), ['bg-1', 'bg-2']);
  c.at.set('2026-12-31T10:12:00Z');
  await c.say(answer('b', 'fixture-model-v1', api(20, 5)), result({ 'fixture-model-v1': model(120, 15) }));
  assert.deepEqual(c.used(), [['bg-1', 'done', 135]]);
  assert.deepEqual(slots(c.waits.find(wait => wait.usage).usage), [['fixture-model-v1', '10:0', 100, 10], ['fixture-model-v1', '10:1', 20, 5]]);
  const turn = await manual(c.s);
  await turn.emit(result({ 'fixture-model-v1': model(121, 16) }, of(turn)));
  assert.equal((await turn.pending).usage.totalTokens, 2);
});

test('a turn of Claude\'s own that fails tells what it used in the report that says so, once', async t => {
  const c = await timed(t);
  await c.say(c.init(), answer('a', 'fixture-model-v1', api(100, 10)), { type: 'assistant', message: { id: 'said', model: 'fixture-model-v1', content: [{ type: 'text', text: '继续' }] } },
    result({ 'fixture-model-v1': model(100, 10) }, { is_error: true, result: 'API Error: 529' }));
  assert.equal(c.used().length, 1);
  assert.deepEqual(c.used()[0].slice(1), ['failed', 110]);
});

test('a turn of Claude\'s own with no report to tell it tells what it used at once, in one that begins no wait; the next prompt tells its own', async t => {
  const c = await timed(t);
  // It said nothing and handled nothing known: Coda is told of no such turn.
  await c.say(c.init(), answer('a', 'fixture-model-v1', api(10, 1)), result({ 'fixture-model-v1': model(10, 1) }));
  assert.deepEqual(c.waits.map(({ waitId, usage, ...rest }) => [rest, usage.totalTokens]), [[{ sessionId: c.s.sessionId, state: 'done' }, 11]]);
  const turn = await manual(c.s);
  await turn.emit(result({ 'fixture-model-v1': model(12, 2) }, of(turn)));
  assert.equal((await turn.pending).usage.totalTokens, 3);
  // One given while the turn goes is told none of it either.
  await c.say(c.init(), answer('b', 'fixture-model-v1', api(5, 0)));
  const release = c.query.pause(), behind = ask(c.s, 'manual');
  await c.say(result({ 'fixture-model-v1': model(17, 2) }));
  assert.deepEqual(c.waits.map(({ usage }) => usage.totalTokens), [11, 5]);
  release(); await until(() => c.query.inputId !== turn.id);
  await c.say(result({ 'fixture-model-v1': model(18, 2) }, of({ id: c.query.inputId })));
  assert.equal((await behind).usage.totalTokens, 1);
});

test('a failed turn tells what it used beside its failure, whichever way it failed; the next tells only its own', async t => {
  const c = await timed(t);
  let used = 0;
  for (const [message, more, failure] of [['You\'ve hit your session limit', { is_error: true }, 'quota_exhausted'], ['API Error: 529 overloaded_error', { is_error: true }, 'service_unavailable'],
    ['API Error: content blocked', { is_error: true }, undefined], ['', { subtype: 'error_during_execution', is_error: true, errors: ['这一轮失败了'] }, undefined]]) {
    const turn = await manual(c.s);
    used += 10;
    await turn.emit(result({ 'fixture-model-v1': model(used, 0) }, { ...of(turn), result: message, ...more }));
    const error = await turn.pending.then(() => assert.fail(), error => error);
    assert.equal(error.data?._meta?.coda?.failure?.kind, failure, message);
    assert.equal(spent(error)?.totalTokens, 10, message);
  }
  const turn = await manual(c.s);
  await turn.emit(result({ 'fixture-model-v1': model(used + 3, 0) }, of(turn)));
  assert.equal((await turn.pending).usage.totalTokens, 3);
});

test('Claude Code ending in a turn tells what the responses heard say, on the prompt it was running and none behind it', async t => {
  const c = await timed(t);
  const first = await manual(c.s);
  await c.say(answer('a', 'fixture-model-v1', api(100, 10)), answer('s', 'claude-haiku-x', api(40, 4), 'tool'));
  const behind = ask(c.s, 'behind');
  c.at.set('2026-12-31T10:12:00Z');
  const errors = [first.pending, behind].map(pending => pending.then(() => assert.fail(), error => error));
  c.s.end(c.query, new Error('gone'));
  const [running, queued] = await Promise.all(errors);
  assert.deepEqual(running.data._meta.coda.failure, { kind: 'session_ended', input: 'accepted' });
  assert.equal(spent(running).totalTokens, 154);
  assert.deepEqual(spent(running).breakdown.map(part => [part.asked, part.served, part.at.slice(11, 15), part.inputTokens]), [['fixture-model-v1', 'fixture-model-v1', '10:0', 100], [undefined, 'claude-haiku-x', '10:0', 40]]);
  assert.deepEqual(queued.data._meta.coda, { failure: { kind: 'session_ended', input: 'not_accepted' } });
});

// What is said of waits as Claude Code ends: each report's state and session, what it was told used, and what else it says. Its wait is one
// never told of before.
const gone = (c, end = () => c.s.end(c.query, new Error('gone'))) => {
  const from = c.waits.length, before = new Set(c.waits.map(wait => wait.waitId));
  end();
  return c.waits.slice(from).map(({ waitId, state, sessionId, usage, ...rest }) => {
    assert.ok(waitId && !before.has(waitId), 'a wait of its own');
    return [state, sessionId === c.s.sessionId ? 'main' : sessionId, usage?.totalTokens, Object.keys(rest).length];
  });
};
const background = (c, id, more) => [c.system('task_started', { task_id: id, task_type: 'local_bash', is_backgrounded: true, ...more }), c.system('task_notification', { task_id: id, status: 'completed' })];
const DONE = tokens => [['done', 'main', tokens, 0]];

test('Claude Code ending in a turn of Claude\'s own tells what it used once, in a report that begins no wait; what it handles is told nothing of it', async t => {
  const c = await timed(t);
  await c.say(c.system('task_started', { task_id: 'agent', tool_use_id: 'call', task_type: 'local_agent' }), ...background(c, 'below', { parent_task_id: 'agent' }), ...background(c, 'bg-1'), ...background(c, 'bg-2'),
    c.init(), answer('a', 'fixture-model-v1', api(100, 10)), answer('s', 'claude-haiku-x', api(40, 4), 'call'));
  assert.deepEqual(c.waits.filter(wait => wait.state === 'handling').map(wait => wait.waitId), ['below', 'bg-1', 'bg-2']);
  c.at.set('2026-12-31T10:12:00Z');
  await c.say(answer('b', 'fixture-model-v1', api(20, 5)));
  assert.deepEqual(gone(c), DONE(179));
  assert.deepEqual(byName(c.waits.at(-1).usage), [['claude-haiku-x', '10:0', 40, 4], ['fixture-model-v1', '10:0', 100, 10], ['fixture-model-v1', '10:1', 20, 5]]);
  assert.deepEqual(gone(c), []);
});

test('Claude Code ending where nothing is told of the turn going, or none goes, tells what was used all the same', async t => {
  // A turn of Claude's own that has said nothing yet (unclaimed).
  const unclaimed = await timed(t);
  await unclaimed.say(unclaimed.init(), event({ type: 'message_start', message: { id: 'a', model: 'fixture-model-v1', usage: api(100, 1) } }));
  assert.deepEqual([unclaimed.s.waits.unclaimed, unclaimed.waits], [true, []]);
  assert.deepEqual(gone(unclaimed), DONE(101));
  // One just opened.
  const opening = await timed(t);
  await opening.say(answer('s', 'fixture-model-v1', api(40, 4), 'call'), opening.init());
  assert.ok(opening.s.opening);
  assert.deepEqual(gone(opening), DONE(44));
  // No turn: a subagent in the background goes on after the prompt that began it.
  const after = await timed(t), turn = await manual(after.s);
  await after.say(after.system('task_started', { task_id: 'agent', tool_use_id: 'call', task_type: 'local_agent' }));
  await turn.emit(result({ 'fixture-model-v1': model(10, 1) }, of(turn)));
  assert.equal((await turn.pending).usage.totalTokens, 11);
  await after.say(answer('s', 'fixture-model-v1', api(40, 4), 'call'));
  assert.deepEqual(gone(after), DONE(44));
});

test('a prompt that waits behind a turn of Claude\'s own is told nothing of it as Claude Code ends; one it was running is told all, and no report', async t => {
  const c = await timed(t);
  await c.say(...background(c, 'bg-1'), c.init(), answer('a', 'fixture-model-v1', api(100, 10)));
  const release = c.query.pause(), behind = ask(c.s, 'behind').then(() => assert.fail(), error => error);
  assert.deepEqual(gone(c), DONE(110));
  assert.equal(spent(await behind), undefined);
  release();
  const other = await timed(t);
  await other.say(answer('early', 'fixture-model-v1', api(7, 1), 'call'));
  const turn = await manual(other.s), failed = turn.pending.then(() => assert.fail(), error => error);
  await other.say(other.system('task_started', { task_id: 'agent', tool_use_id: 'call', task_type: 'local_agent' }), answer('a', 'fixture-model-v1', api(100, 10)), answer('s', 'fixture-model-v1', api(40, 4), 'call'));
  assert.deepEqual(gone(other), []);
  assert.equal(spent(await failed).totalTokens, 162);
});

test('Claude Code ending tells nothing where nothing was used, where Coda closed it, nor of a compaction going', async t => {
  const none = await timed(t);
  await none.say(...background(none, 'bg-1'), none.init());
  assert.deepEqual(gone(none), []);
  const closed = await timed(t);
  await closed.say(...background(closed, 'bg-1'), closed.init(), answer('a', 'fixture-model-v1', api(100, 10)));
  const from = closed.waits.length;
  await closed.s.close();
  assert.equal(closed.waits.length, from);
  const c = await timed(t);
  c.query.compactManual = true;
  const compacted = c.s.compact({ sessionId: c.s.sessionId });
  await until(() => c.query.inputId === c.s.compacting?.id);
  await c.say(answer('a', 'fixture-model-v1', api(9000, 900)));
  assert.deepEqual(gone(c), []);
  assert.equal((await compacted).compacted, false);
});

test('a compaction Coda asked for tells nothing of what it used, nor does the turn after it', async t => {
  const c = await timed(t);
  c.query.compactManual = true;
  const compacted = c.s.compact({ sessionId: c.s.sessionId });
  await until(() => c.query.inputId === c.s.compacting?.id);
  await c.say(answer('a', 'fixture-model-v1', api(9000, 900)), c.system('compact_boundary', { compact_metadata: { pre_tokens: 10, post_tokens: 1 } }));
  await c.say(result({ 'fixture-model-v1': model(9000, 900) }, { user_message_uuid: c.query.inputId, user_message_uuids: [c.query.inputId] }));
  assert.equal((await compacted).compacted, true);
  c.at.set('2026-12-31T10:32:00Z');
  const turn = await manual(c.s);
  await c.say(answer('b', 'fixture-model-v1', api(7, 3)));
  await turn.emit(result({ 'fixture-model-v1': model(9007, 903) }, of(turn)));
  assert.deepEqual((await turn.pending).usage.breakdown, [row('fixture-model-v1', 7, 3)]);
  assert.deepEqual(c.used(), []);
});

test('what was used before the session moved to a model service is told by its own model in the service\'s first answer', () => {
  for (const resumed of [false, true]) {
    const { usage } = fresh('2026-12-31T10:01:00Z', resumed);
    usage.heard(answer('a', 'claude-opus-x', api(10, 1)));
    usage.defer(usage.measure(result({ 'claude-opus-x': model(10, 1, 0, 0, { canonicalModel: 'claude-opus-x' }) }, { usage: api(10, 1) }), 'opus', ['claude-opus-x']));
    // Heard after the last result, and said by none.
    usage.heard(answer('b', 'claude-opus-x', api(5, 1)));
    usage.defer(usage.known('opus', ['claude-opus-x']));
    usage.restarted(false, service);
    assert.deepEqual(told(usage, result({ 'group/ds-flash': model(3, 2) })).usage.breakdown.sort((a, b) => b.inputTokens - a.inputTokens),
      [own('claude-opus-x', 'opus', 15, 2), { ...service, inputTokens: 3, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0 }], `resumed ${resumed}`);
    // The next is the service's alone, as before.
    assert.equal(told(usage, result({ 'group/ds-flash': model(4, 2) })).usage.breakdown, undefined);
  }
});

test('a wakeup handled carries it as it waits again; a wait of a subagent\'s session only where the main session has none', () => {
  const said = [], waits = new ClaudeWaits({ say: (params, sessionId) => said.push({ ...params, sessionId }), now: () => Date.parse('2026-12-31T10:01:00Z') });
  const taken = () => said.splice(0).filter(params => params.usage).map(({ waitId, state, sessionId, usage }) => [waitId, state, sessionId, usage]);
  waits.scheduled([{ id: 'cron', schedule: '* * * * *', recurring: true, prompt: '看看' }]);
  waits.takeUp({ origin: { kind: 'task-notification', subkind: 'scheduled-trigger' }, text: '看看' });
  waits.finished({ usage: () => 1 });
  assert.deepEqual(taken(), [['cron', 'waiting', undefined, 1]]);
  const child = (id, more) => waits.started({ task_id: id, run_id: `r-${id}`, task_type: 'local_bash', is_backgrounded: true, ...more }, { start: true });
  waits.started({ task_id: 'agent', tool_use_id: 'call', task_type: 'local_agent' }, { start: true });
  child('below', { parent_task_id: 'agent' }); waits.ended('below', 'completed');
  child('unnamed', { parent_task_id: 'nobody' }); waits.ended('unnamed', 'completed');
  waits.takeUp();
  waits.finished({ usage: () => 2 });
  assert.deepEqual(taken(), [['below', 'done', 'call', 2]]);
  child('only', { parent_task_id: 'nobody' }); waits.ended('only', 'completed');
  waits.takeUp();
  let asked = false;
  waits.finished({ usage: () => { asked = true; } });
  assert.equal(asked, false, 'a report kept for a session not told of is none to tell it in');
});

test('a failure of the session itself tells what was used once, on the first of the prompts given', async t => {
  const c = await timed(t);
  const first = await manual(c.s), second = ask(c.s, 'behind');
  const errors = [first.pending, second].map(pending => pending.then(() => assert.fail(), error => error));
  await c.say(result({ 'fixture-model-v1': model(10, 1) }, { is_error: true, result: 'API Error: 529' }));
  const [one, two] = await Promise.all(errors);
  assert.deepEqual([spent(one)?.totalTokens, spent(two)], [11, undefined]);
  assert.equal(one.data._meta.coda.failure.input, 'not_accepted');
});

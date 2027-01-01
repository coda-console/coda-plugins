// The usage a prompt answers with (plugins/codex/agent/usage.mjs): the increase of the threads' counts over the turn, from event sequences as
// Codex's app-server says them, and the patch held against the locked codex-acp.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { servedCodexModels, services } from '../../../plugins/codex/agent/providers.mjs';
import { SessionUsage, codexUsage, countedCodexUsage, usage as sessions } from '../../../plugins/codex/agent/usage.mjs';
import { resolveFrom } from '../plugin.mjs';

const bundle = await readFile(resolveFrom('codex', '@agentclientprotocol/codex-acp'), 'utf8');
// One model response's count as Codex says it: `input` includes what was read from and written to the cache, `output` the thinking.
const response = ({ input, cached = 0, write = 0, output, thought = 0 }) => ({ totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, cacheWriteInputTokens: write, outputTokens: output, reasoningOutputTokens: thought });
const add = (a, b) => Object.fromEntries(Object.keys(a).map(key => [key, a[key] + b[key]]));
const started = (threadId, turn) => ({ method: 'turn/started', params: { threadId, turn: { id: turn } } });
// A thread of Codex's: each response it makes is told with the thread's count so far.
const thread = (id, history = response({ input: 0, output: 0 })) => {
  let total = history;
  return { id, started: turn => started(id, turn), call(turn, used) { total = add(total, used); return { method: 'thread/tokenUsage/updated', params: { threadId: id, turnId: turn, tokenUsage: { total, last: used, modelContextWindow: 1000 } } }; },
    // The count falls: Codex told its count of the context as it was refilled.
    reset(turn, to, used) { total = to; return { method: 'thread/tokenUsage/updated', params: { threadId: id, turnId: turn, tokenUsage: { total, last: used, modelContextWindow: 1000 } } }; } };
};
const feed = (usage, ...events) => events.forEach(event => usage.notice(event));
const own = { model: 'gpt-5.5' };
const four = ({ inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens }) => ({ inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens });

test('a turn of several model calls says the increase of the thread\'s count, not the last call', () => {
  const usage = new SessionUsage(), root = thread('root');
  feed(usage, root.started('t1'), root.call('t1', response({ input: 1000, cached: 100, output: 50, thought: 10 })), root.call('t1', response({ input: 1200, cached: 1000, output: 70, thought: 20 })),
    root.call('t1', response({ input: 1500, cached: 1200, output: 30 })));
  assert.deepEqual(usage.take('root', own), { totalTokens: 3700 + 150, inputTokens: 1000 - 100 + 1200 - 1000 + 1500 - 1200, outputTokens: 150, cachedReadTokens: 2300, cachedWriteTokens: 0, thoughtTokens: 30 });
});

test('turns after one say their own increase each', () => {
  const usage = new SessionUsage(), root = thread('root');
  feed(usage, root.started('t1'), root.call('t1', response({ input: 100, cached: 40, output: 10 })), root.call('t1', response({ input: 200, cached: 100, output: 20 })));
  assert.deepEqual(four(usage.take('root', own)), { inputTokens: 160, outputTokens: 30, cachedReadTokens: 140, cachedWriteTokens: 0 });
  feed(usage, root.started('t2'), root.call('t2', response({ input: 300, cached: 250, output: 5 })));
  assert.deepEqual(four(usage.take('root', own)), { inputTokens: 50, outputTokens: 5, cachedReadTokens: 250, cachedWriteTokens: 0 });
});

test('a stopped turn says the increase up to the stop, and what comes after is the next answer\'s', () => {
  const usage = new SessionUsage(), root = thread('root');
  feed(usage, root.started('t1'), root.call('t1', response({ input: 100, output: 10 })), root.call('t1', response({ input: 150, output: 5 })));
  assert.equal(usage.take('root', own).totalTokens, 265);
  feed(usage, root.call('t1', response({ input: 20, output: 1 })), root.started('t2'), root.call('t2', response({ input: 30, output: 2 })));
  assert.equal(usage.take('root', own).totalTokens, 53, 'a response told after the answer is the next one\'s, once');
});

test('a prompt that sent no model request has no usage, as one that has nothing new', () => {
  const usage = new SessionUsage(), root = thread('root');
  assert.equal(usage.take('root', own), null, 'nothing yet');
  feed(usage, root.started('t1'), root.call('t1', response({ input: 100, output: 10 })));
  assert.notEqual(usage.take('root', own), null);
  // `/status`: no turn, or a turn that told the count it had.
  assert.equal(usage.take('root', own), null);
  feed(usage, root.started('t2'), { method: 'thread/tokenUsage/updated', params: { threadId: 'root', turnId: 't2', tokenUsage: { total: response({ input: 100, output: 10 }), last: response({ input: 100, output: 10 }), modelContextWindow: 1000 } } });
  assert.equal(usage.take('root', own), null);
});

test('the first turn of a resumed thread does not carry the thread\'s history', () => {
  const history = response({ input: 900000, cached: 800000, output: 2000 }), last = response({ input: 80000, cached: 70000, output: 600 });
  // Codex tells the count of the thread again when it is resumed: of a turn this process saw no start of.
  const replayed = new SessionUsage(), root = thread('root', history);
  feed(replayed, { method: 'thread/tokenUsage/updated', params: { threadId: 'root', turnId: 'before', tokenUsage: { total: history, last, modelContextWindow: 1000 } } });
  assert.equal(replayed.take('root', own), null, 'the replay says nothing of this process\'s turns');
  feed(replayed, root.started('t1'), root.call('t1', response({ input: 100, cached: 50, output: 10 })), root.call('t1', response({ input: 200, cached: 150, output: 20 })));
  assert.deepEqual(four(replayed.take('root', own)), { inputTokens: 100, outputTokens: 30, cachedReadTokens: 200, cachedWriteTokens: 0 });
  // Not told: the first count of the turn is taken from before its first response (`total` less `last`).
  const silent = new SessionUsage(), other = thread('root', history);
  feed(silent, other.started('t1'), other.call('t1', response({ input: 100, cached: 50, output: 10 })), other.call('t1', response({ input: 200, cached: 150, output: 20 })));
  assert.deepEqual(four(silent.take('root', own)), { inputTokens: 100, outputTokens: 30, cachedReadTokens: 200, cachedWriteTokens: 0 });
});

test('a count that falls is a reset: the response\'s own count is told, never a negative', () => {
  const usage = new SessionUsage(), root = thread('root');
  feed(usage, root.started('t1'), root.call('t1', response({ input: 5000, cached: 1000, output: 100 })));
  usage.take('root', own);
  feed(usage, root.started('t2'), root.reset('t2', response({ input: 400, cached: 100, output: 20 }), response({ input: 300, cached: 100, output: 20 })), root.call('t2', response({ input: 50, cached: 10, output: 5 })));
  assert.deepEqual(four(usage.take('root', own)), { inputTokens: 200 + 40, outputTokens: 25, cachedReadTokens: 110, cachedWriteTokens: 0 });
});

test('cache writes are told, and are left out of the uncached input as the cache reads are', () => {
  const usage = new SessionUsage(), root = thread('root');
  feed(usage, root.started('t1'), root.call('t1', response({ input: 1000, cached: 300, write: 200, output: 50 })));
  assert.deepEqual(usage.take('root', own), { totalTokens: 1050, inputTokens: 500, outputTokens: 50, cachedReadTokens: 300, cachedWriteTokens: 200, thoughtTokens: 0 });
});

test('a subagent\'s usage is the parent turn\'s that it came in, once', () => {
  const usage = new SessionUsage(), root = thread('root'), child = thread('child');
  feed(usage, root.started('t1'), root.call('t1', response({ input: 100, output: 10 })));
  const spawn = { method: 'item/started', params: { threadId: 'root', item: { type: 'subAgentActivity', id: 'a', agentThreadId: 'child', agentPath: '/root/x', kind: 'started', model: null } } };
  const first = child.call('c1', response({ input: 400, cached: 100, output: 40 }));
  feed(usage, spawn, child.started('c1'), first, first, child.call('c1', response({ input: 600, cached: 400, output: 60 })), root.call('t1', response({ input: 150, output: 15 })));
  assert.deepEqual(four(usage.take('root', own)), { inputTokens: 100 + 150 + 300 + 200, outputTokens: 10 + 15 + 100, cachedReadTokens: 500, cachedWriteTokens: 0 });
  assert.equal(usage.take('root', own), null, 'what was told is not told again');
  // The child's later turn, once its parent's was answered, is in the answer of the turn it comes in.
  feed(usage, root.started('t2'), child.started('c2'), child.call('c2', response({ input: 10, output: 1 })), root.call('t2', response({ input: 20, output: 2 })));
  assert.deepEqual(four(usage.take('root', own)), { inputTokens: 30, outputTokens: 3, cachedReadTokens: 0, cachedWriteTokens: 0 });
});

test('a subagent\'s turn that begins before its parent tells of it is counted when it does, once; a thread never told of is not', () => {
  const root = thread('early-root'), child = thread('early-child'), stranger = thread('early-stranger');
  // The turn starts and counts twice with no handler for the thread (kept), the parent tells of it, and it counts once more (handled).
  for (const event of [child.started('c1'), child.call('c1', response({ input: 400, cached: 100, output: 40 })), stranger.started('s1'), stranger.call('s1', response({ input: 9000, output: 900 })),
    child.call('c1', response({ input: 600, cached: 400, output: 60 }))]) sessions.held(event);
  sessions.notice('early-root', root.started('t1'));
  sessions.notice('early-root', root.call('t1', response({ input: 100, output: 10 })));
  sessions.claim('early-root', 'early-child');
  sessions.notice('early-root', child.call('c1', response({ input: 50, output: 5 })));
  sessions.claim('early-root', 'early-child');
  assert.deepEqual(four(sessions.take({ sessionId: 'early-root', codaModel: 'gpt-5.5[high]', codaRequested: null })),
    { inputTokens: 100 + 300 + 200 + 50, outputTokens: 10 + 40 + 60 + 5, cachedReadTokens: 500, cachedWriteTokens: 0 }, 'the stranger\'s 9900 is not counted, nor the child twice');
});

test('a prompt\'s usage names its own part by the model its turn was sent on (providers.mjs), not one chosen since', () => {
  const root = thread('snapshot-root'), child = thread('snapshot-child');
  const spawn = { method: 'item/completed', params: { threadId: 'snapshot-root', item: { type: 'collabAgentToolCall', tool: 'spawnAgent', id: 'a',
    senderThreadId: 'snapshot-root', receiverThreadIds: ['snapshot-child'], model: 'gpt-5.4-mini', agentsStates: {} } } };
  for (const event of [root.started('t1'), root.call('t1', response({ input: 100, output: 10 })), spawn, child.started('c1'), child.call('c1', response({ input: 40, output: 4 }))])
    sessions.notice('snapshot-root', event);
  const told = sessions.take({ sessionId: 'snapshot-root', codaModel: 'gpt-5.5[high]', currentModelId: 'gpt-5.4-mini[low]', codaRequested: null });
  assert.deepEqual(told.breakdown?.map(part => part.model), ['gpt-5.5', 'gpt-5.4-mini']);
});

test('a subagent on another model than its parent\'s is told apart in the breakdown, on the parent\'s service when the parent has one', () => {
  const run = (model, parent) => {
    const usage = new SessionUsage(), root = thread('root'), child = thread('child'), other = thread('other');
    const spawn = (id, spawned) => ({ method: 'item/completed', params: { threadId: 'root', item: { type: 'collabAgentToolCall', tool: 'spawnAgent', id, senderThreadId: 'root', receiverThreadIds: [spawned], model, agentsStates: {} } } });
    feed(usage, root.started('t1'), root.call('t1', response({ input: 100, output: 10 })), spawn('a', 'child'), child.started('c1'), child.call('c1', response({ input: 400, cached: 100, output: 40 })),
      { ...spawn('b', 'other'), params: { threadId: 'root', item: { ...spawn('b', 'other').params.item, model: null } } }, other.started('o1'), other.call('o1', response({ input: 7, output: 3 })));
    return usage.take('root', parent);
  };
  const flat = { inputTokens: 100 + 300 + 7, outputTokens: 10 + 40 + 3, cachedReadTokens: 100, cachedWriteTokens: 0 };
  // A child spawned with no model runs on its parent's; one on the same model is not another.
  assert.equal(run(null, own).breakdown, undefined);
  assert.equal(run('gpt-5.5', own).breakdown, undefined);
  const mixed = run('gpt-5.4-mini', own);
  assert.deepEqual(four(mixed), flat);
  assert.deepEqual(mixed.breakdown, [{ model: 'gpt-5.5', inputTokens: 107, outputTokens: 13, cachedReadTokens: 0, cachedWriteTokens: 0 },
    { model: 'gpt-5.4-mini', inputTokens: 300, outputTokens: 40, cachedReadTokens: 100, cachedWriteTokens: 0 }]);
  const service = { service: 'coda://openai-responses/6f1a7c52-0d3b-4e8a-9a41-2b7d5c0e9f13', asked: 'group/ds-flash' };
  assert.deepEqual(run('group/ds-pro', service).breakdown.map(({ inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, ...identity }) => identity),
    [service, { service: service.service, asked: 'group/ds-pro' }]);
  // The parent's own model not known (a service's model whose address gives no reference): no part is named wrong, none is told.
  assert.equal(run('gpt-5.4-mini', null).breakdown, undefined);
});

// A clock the test sets, and what a breakdown says in all.
const clock = start => { const at = { ms: Date.parse(start), now: () => at.ms, set(time) { at.ms = Date.parse(time); return at; } }; return at; };
const FOUR = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cachedWriteTokens'];
const summed = parts => Object.fromEntries(FOUR.map(field => [field, parts.reduce((sum, part) => sum + part[field], 0)]));
const slots = parts => parts.map(part => [part.asked ?? part.model, part.at?.slice(0, 15), part.inputTokens, part.outputTokens]);

test('a turn over several ten minutes tells what each used, by the model asked, and all of it is the turn\'s total', () => {
  const at = clock('2026-12-31T10:01:00Z'), usage = new SessionUsage({ now: at.now }), root = thread('root');
  feed(usage, root.started('t1'), root.call('t1', response({ input: 1000, cached: 100, output: 50, thought: 10 })));
  at.set('2026-12-31T10:09:59.999Z'); feed(usage, root.call('t1', response({ input: 1200, cached: 1000, output: 70 })));
  at.set('2026-12-31T10:10:00Z'); feed(usage, root.call('t1', response({ input: 1500, cached: 1200, write: 100, output: 30 })));
  at.set('2026-12-31T10:45:00Z'); feed(usage, root.call('t1', response({ input: 10, output: 1 })));
  at.set('2026-12-31T10:46:00Z');
  const told = usage.take('root', own);
  assert.deepEqual(four(told), { inputTokens: 900 + 200 + 200 + 10, outputTokens: 151, cachedReadTokens: 2300, cachedWriteTokens: 100 });
  assert.equal(told.totalTokens, 3710 + 151);
  assert.equal(told.thoughtTokens, 10);
  assert.deepEqual(slots(told.breakdown), [['gpt-5.5', '2026-12-31T10:0', 1100, 120], ['gpt-5.5', '2026-12-31T10:1', 200, 30], ['gpt-5.5', '2026-12-31T10:4', 10, 1]]);
  assert.deepEqual(summed(told.breakdown), four(told));
  assert.ok(told.breakdown.every(part => new Date(part.at).toISOString() === part.at && !('model' in part) && !('served' in part)));
  assert.equal(usage.take('root', own), null, 'told once');
});

test('a turn that used all of it in the ten minutes it ends in is told as before, with no time, a subagent\'s other model included', () => {
  const at = clock('2026-12-31T10:01:00Z'), usage = new SessionUsage({ now: at.now }), root = thread('root'), child = thread('child');
  feed(usage, root.started('t1'), root.call('t1', response({ input: 100, output: 10 })));
  at.set('2026-12-31T10:09:00Z'); feed(usage, root.call('t1', response({ input: 200, output: 20 })));
  assert.deepEqual(usage.take('root', own), { totalTokens: 330, inputTokens: 300, outputTokens: 30, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 });
  // The turn began in another ten minutes, but used nothing there.
  at.set('2026-12-31T10:19:00Z'); feed(usage, root.started('t2'));
  at.set('2026-12-31T10:21:00Z');
  feed(usage, root.call('t2', response({ input: 7, output: 3 })), { method: 'item/completed', params: { threadId: 'root', item: { type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child'], model: 'gpt-5.4-mini' } } },
    child.started('c1'), child.call('c1', response({ input: 4, output: 1 })));
  assert.deepEqual(usage.take('root', own).breakdown, [{ model: 'gpt-5.5', inputTokens: 7, outputTokens: 3, cachedReadTokens: 0, cachedWriteTokens: 0 },
    { model: 'gpt-5.4-mini', inputTokens: 4, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0 }]);
});

test('what was used before the ten minutes it is told in is told with its time though it is of one ten minutes: a subagent\'s after its parent was answered', () => {
  const at = clock('2026-12-31T10:01:00Z'), usage = new SessionUsage({ now: at.now }), root = thread('root'), child = thread('child');
  feed(usage, root.started('t1'), root.call('t1', response({ input: 100, output: 10 })), child.started('c1'));
  usage.take('root', own);
  at.set('2026-12-31T10:12:00Z'); feed(usage, child.call('c1', response({ input: 40, output: 4 })));
  at.set('2026-12-31T10:33:00Z');
  assert.deepEqual(slots(usage.take('root', own).breakdown), [['gpt-5.5', '2026-12-31T10:1', 40, 4]]);
});

test('over several ten minutes a subagent on another model is told apart, each part on the service when there is one', () => {
  const run = parent => {
    const at = clock('2026-12-31T10:01:00Z'), usage = new SessionUsage({ now: at.now }), root = thread('root'), child = thread('child');
    feed(usage, root.started('t1'), root.call('t1', response({ input: 100, output: 10 })), { method: 'item/started', params: { threadId: 'root', item: { type: 'subAgentActivity', agentThreadId: 'child', model: 'mini' } } }, child.started('c1'));
    at.set('2026-12-31T10:11:00Z'); feed(usage, child.call('c1', response({ input: 40, output: 4 })), root.call('t1', response({ input: 7, output: 3 })));
    return usage.take('root', parent);
  };
  assert.deepEqual(slots(run(own).breakdown), [['gpt-5.5', '2026-12-31T10:0', 100, 10], ['gpt-5.5', '2026-12-31T10:1', 7, 3], ['mini', '2026-12-31T10:1', 40, 4]]);
  const service = { service: 'coda://openai-responses/6f1a7c52-0d3b-4e8a-9a41-2b7d5c0e9f13', asked: 'group/ds-flash' };
  assert.deepEqual(run(service).breakdown.map(({ service, asked }) => [service, asked]), [[service.service, 'group/ds-flash'], [service.service, 'group/ds-flash'], [service.service, 'mini']]);
});

test('over several ten minutes a service\'s model with no service bound (`/review`, an address of another shape) is told as the session\'s model asked, a subagent\'s own as its own', t => {
  services.models.push({ id: 'magpie/responses/ds-flash', model: 'ds-flash', codaService: 'magpie/responses' }); t.after(() => services.models.pop());
  const at = clock('2026-12-31T10:01:00Z'), usages = codexUsage({ now: at.now }), state = { sessionId: 'r', codaModel: 'magpie/responses/ds-flash[high]', codaRequested: null };
  const root = thread('r'), child = thread('child'), other = thread('other'), hear = (...events) => events.forEach(event => usages.notice('r', event));
  const spawn = (id, model) => ({ method: 'item/started', params: { threadId: 'r', item: { type: 'subAgentActivity', agentThreadId: id, model } } });
  hear(root.started('t1'), root.call('t1', response({ input: 100, output: 10 })), spawn('child', 'mini'), child.started('c1'), spawn('other', null), other.started('o1'));
  at.set('2026-12-31T10:11:00Z'); hear(child.call('c1', response({ input: 40, output: 4 })), other.call('o1', response({ input: 7, output: 3 })));
  const told = usages.take(state), part = (asked, inputTokens, outputTokens) => ({ asked, inputTokens, outputTokens, cachedReadTokens: 0, cachedWriteTokens: 0 });
  assert.deepEqual([told.totalTokens, told.service, told.asked], [164, undefined, undefined]);
  assert.deepEqual(told.breakdown.map(({ at, ...part }) => [at.slice(11, 15), part]), [['10:0', part('magpie/responses/ds-flash', 100, 10)], ['10:1', part('mini', 40, 4)], ['10:1', part('magpie/responses/ds-flash', 7, 3)]]);
  // In the ten minutes it is told in, the total alone as before.
  hear(root.call('t1', response({ input: 5, output: 1 })), child.call('c1', response({ input: 2, output: 1 })));
  assert.deepEqual(usages.take(state), { totalTokens: 9, inputTokens: 7, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 0 });
});

test('the session\'s model told as asked is no longer than Coda takes, however long the service names it', t => {
  const id = `magpie/responses/${'x'.repeat(190)}`;
  services.models.push({ id, model: 'x'.repeat(190), codaService: 'magpie/responses' }); t.after(() => services.models.pop());
  const at = clock('2026-12-31T10:01:00Z'), usages = codexUsage({ now: at.now }), root = thread('long');
  usages.notice('long', root.started('t1')); usages.notice('long', root.call('t1', response({ input: 10, output: 5 })));
  at.set('2026-12-31T10:11:00Z');
  const told = usages.take({ sessionId: 'long', codaModel: id, codaRequested: null });
  assert.deepEqual([told.totalTokens, told.breakdown.map(({ asked, inputTokens, outputTokens }) => [asked, inputTokens, outputTokens])], [15, [[id.slice(0, 200), 10, 5]]]);
});

// The names a usage says, at the top and in its parts: each one Coda takes (1–200 characters, no NUL), or it would drop the usage whole.
const names = usage => [usage, ...(usage.breakdown ?? [])].flatMap(part => ['asked', 'served', 'model'].filter(name => name in part).map(name => part[name]));
const takes = usage => { assert.ok(names(usage).every(name => name.trim() && name.length <= 200 && !name.includes('\0')), JSON.stringify(names(usage))); assert.ok((usage.breakdown ?? []).every(part => names(part).length)); };

test('a subagent\'s model of a name longer than Coda takes is told to 200 characters, in an answer and in an error', t => {
  services.models.push({ id: 'magpie/responses/ds', model: 'ds', codaService: 'magpie/responses' }); t.after(() => services.models.pop());
  class RequestError extends Error { constructor(code, message, data) { super(message); Object.assign(this, { code, data }); } }
  const long = 'm'.repeat(202), state = { sessionId: 'r', codaModel: 'magpie/responses/ds', codaRequested: null };
  for (const end of [usages => services.usage(state, usages.take(state)), usages => usages.failed(new RequestError(-32603, 'Internal error', {}), state, RequestError).data._meta.coda.usage]) {
    const at = clock('2026-12-31T23:59:00Z'), usages = codexUsage({ now: at.now }), root = thread('r'), child = thread('c');
    for (const event of [root.started('t1'), root.call('t1', response({ input: 100, output: 10 })), { method: 'item/started', params: { threadId: 'r', item: { type: 'subAgentActivity', agentThreadId: 'c', model: long } } }, child.started('c1')]) usages.notice('r', event);
    at.set('2027-01-01T00:01:00Z'); usages.notice('r', child.call('c1', response({ input: 40, output: 4 })));
    const told = end(usages);
    takes(told);
    assert.deepEqual([told.totalTokens, slots(told.breakdown)], [154, [['magpie/responses/ds', '2026-12-31T23:5', 100, 10], [long.slice(0, 200), '2027-01-01T00:0', 40, 4]]]);
  }
});

test('a service\'s model of a name longer than Coda takes is told to 200 characters, at the top and in the parts; one with no name left is the session\'s with times, and the total alone without', () => {
  const service = 'coda://openai-responses/6f1a7c52-0d3b-4e8a-9a41-2b7d5c0e9f13', long = 'x'.repeat(210);
  const run = (asked, child, crossing) => {
    const at = clock('2026-12-31T10:01:00Z'), usages = codexUsage({ now: at.now }), root = thread('r'), other = thread('c'), state = { sessionId: 'r', codaModel: 'magpie/responses/ds[high]', codaRequested: { service, asked } };
    for (const event of [root.started('t1'), root.call('t1', response({ input: 100, output: 10 })), { method: 'item/started', params: { threadId: 'r', item: { type: 'subAgentActivity', agentThreadId: 'c', model: child } } }, other.started('c1')]) usages.notice('r', event);
    if (crossing) at.set('2026-12-31T10:11:00Z');
    usages.notice('r', other.call('c1', response({ input: 40, output: 4 })));
    const told = services.usage(state, usages.take(state));
    takes(told); assert.deepEqual([told.totalTokens, told.service], [154, service]);
    return [told.asked, told.breakdown?.map(part => [part.service, part.asked])];
  };
  const cut = long.slice(0, 200);
  for (const crossing of [false, true]) assert.deepEqual(run(long, 'a\0b', crossing), [cut, [[service, cut], [service, 'ab']]]);
  assert.deepEqual(run('ds', '\0', false), ['ds', undefined]);
  assert.deepEqual(run('ds', '\0', true), ['ds', [[service, 'ds'], [service, 'ds']]]);
  assert.deepEqual(run('\0', 'mini', true), [undefined, [[service, 'magpie/responses/ds'], [service, 'mini']]]);
});

test('parts add up to the turn\'s total, none below 0, where Codex tells more cached than input', () => {
  const at = clock('2026-12-31T10:01:00Z'), usage = new SessionUsage({ now: at.now }), root = thread('root');
  feed(usage, root.started('t1'), root.call('t1', response({ input: 100, cached: 150, output: 10 })));
  at.set('2026-12-31T10:11:00Z'); feed(usage, root.call('t1', response({ input: 80, output: 5 })));
  const told = usage.take('root', own);
  assert.equal(told.inputTokens, 30);
  assert.deepEqual(summed(told.breakdown), four(told));
  assert.ok(told.breakdown.every(part => FOUR.every(field => part[field] >= 0)));
});

test('the parts are the total in the ten minutes it is told in too, where Codex tells more cached than input', () => {
  const usage = new SessionUsage({ now: clock('2026-12-31T10:01:00Z').now }), root = thread('root'), child = thread('child');
  feed(usage, root.started('t1'), root.call('t1', response({ input: 100, cached: 150, output: 10 })), { method: 'item/started', params: { threadId: 'root', item: { type: 'subAgentActivity', agentThreadId: 'child', model: 'mini' } } },
    child.started('c1'), child.call('c1', response({ input: 80, output: 5 })));
  const told = usage.take('root', own);
  assert.equal(told.inputTokens, 30);
  assert.deepEqual(told.breakdown.map(part => [part.model, part.at, part.inputTokens]), [['gpt-5.5', undefined, 0], ['mini', undefined, 30]]);
  assert.deepEqual(summed(told.breakdown), four(told));
});

test('what a thread said before its parent told of it is counted at the time it said it', () => {
  const at = clock('2026-12-31T10:01:00Z'), usages = codexUsage({ now: at.now }), root = thread('r'), child = thread('c');
  usages.notice('r', root.started('t1'));
  for (const event of [child.started('c1'), child.call('c1', response({ input: 10, output: 1 })), child.call('c1', response({ input: 20, output: 2 }))]) usages.held(event);
  at.set('2026-12-31T10:11:00Z'); usages.held(child.call('c1', response({ input: 40, output: 4 })));
  at.set('2026-12-31T10:21:00Z'); usages.claim('r', 'c'); usages.notice('r', root.call('t1', response({ input: 7, output: 3 })));
  const told = usages.take({ sessionId: 'r', codaModel: 'gpt-5.5[high]', codaRequested: null });
  assert.deepEqual(slots(told.breakdown), [['gpt-5.5', '2026-12-31T10:0', 30, 3], ['gpt-5.5', '2026-12-31T10:1', 40, 4], ['gpt-5.5', '2026-12-31T10:2', 7, 3]]);
});

test('a failed prompt\'s error carries what it used beside its failure and data, once; one that cannot carry it leaves it to the next answer', () => {
  class RequestError extends Error { constructor(code, message, data) { super(message); Object.assign(this, { code, data }); } }
  const state = { sessionId: 'f', codaModel: 'gpt-5.5[high]', codaRequested: null }, root = thread('f');
  const usages = codexUsage({ now: clock('2026-12-31T10:01:00Z').now });
  const spend = turn => { usages.notice('f', root.started(turn)); usages.notice('f', root.call(turn, response({ input: 10, output: 1 }))); };
  const quota = new RequestError(-32603, 'Internal error', { message: 'limit', codexErrorInfo: 'usageLimitExceeded', _meta: { other: 1, coda: { failure: { kind: 'quota_exhausted' } } } });
  assert.equal(usages.failed(quota, state, RequestError), quota, 'nothing used: the error as it was');
  spend('t1');
  const failed = usages.failed(quota, state, RequestError), { usage, ...coda } = failed.data._meta.coda;
  assert.deepEqual([failed.code, failed.message, failed.data.message, failed.data.codexErrorInfo, failed.data._meta.other, coda], [-32603, 'Internal error', 'limit', 'usageLimitExceeded', 1, { failure: { kind: 'quota_exhausted' } }]);
  assert.equal(usage.totalTokens, 11);
  assert.equal(quota.data._meta.coda.usage, undefined, 'the error given is not changed');
  assert.equal(usages.take(state), null);
  // An error of no kind of codex-acp's is told as it would tell it, with the usage beside.
  spend('t2');
  const plain = usages.failed(new Error('broke'), state, RequestError);
  assert.deepEqual([plain.code, plain.message, plain.data.details, plain.data._meta.coda.usage.totalTokens], [-32603, 'Internal error', 'broke', 11]);
  // Data that is only text stays the text it was.
  spend('t3');
  const text = new RequestError(-32603, 'Internal error', 'only text');
  assert.equal(usages.failed(text, state, RequestError), text);
  assert.equal(usages.take(state).totalTokens, 11);
});

test('nothing wrong with the usage reaches the turn', () => {
  const state = { sessionId: 'b', codaModel: 'gpt-5.5', codaRequested: null };
  const broken = codexUsage({ now: () => { throw new Error('no clock'); } }), root = thread('b');
  broken.notice('b', root.started('t1')); broken.notice('b', root.call('t1', response({ input: 1, output: 1 }))); broken.held(root.call('t1', response({ input: 1, output: 1 })));
  broken.notice('b', { method: 'thread/tokenUsage/updated', params: {} }); broken.notice('b', { method: 'turn/started' }); broken.claim('b', 'b');
  assert.equal(broken.take(state), null);
  const error = new Error('the turn\'s own');
  assert.equal(broken.failed(error, state, Error), error);
  assert.equal(broken.ended('b'), null);
});

test('the patch applies to the locked codex-acp as the entry applies it, on the model service patch, and fails loudly once it changes', () => {
  const counted = countedCodexUsage(servedCodexModels(bundle));
  assert.ok(counted.startsWith('import { usage as codaUsage } from '));
  assert.equal(counted.split('codaUsage.notice(subscription.rootSessionId, event);\n      this.discover(session, event);').length, 2, 'the session\'s own thread');
  assert.equal(counted.split('codaUsage.notice(session.current.rootSessionId, childEvent);\n        this.discover(session, childEvent);').length, 2, 'each subagent\'s, with its own thread ID');
  assert.equal(counted.split('codaUsage.held(notification);\n      }\n      return;').length, 2, 'a thread with no handler yet');
  assert.equal(counted.split('codaUsage.claim(session.current.rootSessionId, childSessionId);').length, 2, 'until the parent tells of it');
  assert.equal(counted.includes('codaUsage.notice(this.sessionState'), false, 'not where codex-acp handles a notification, which it does again for what it held back');
  assert.equal(counted.split('codaServices.usage(sessionState, codaUsage.take(sessionState))').length, 5, 'every answer of a prompt: a command, a turn, a stop, a failure; the model service says its own on each');
  assert.equal(counted.includes('this.buildPromptUsage(sessionState.lastTokenUsage)'), false);
  const checked = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: counted, encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
  assert.throws(() => countedCodexUsage(bundle.replace('      this.discover(session, event);\n      session.current.dispatch(event);', '      session.current.dispatch(event);')), /no longer matches/);
  assert.throws(() => countedCodexUsage(bundle.replace('      if (handler) {\n        handler(notification);\n      }\n      return;', '      handler?.(notification);\n      return;')), /no longer matches/);
  assert.throws(() => countedCodexUsage(bundle.replace('      session.children.add(childSessionId);\n', '      session.children.add(childSessionId);\n      session.children.size;\n      ')), /no longer matches/);
  assert.throws(() => countedCodexUsage(bundle.replace('        if (eventThreadId !== childSessionId) return;\n        this.discover(session, childEvent);', '        this.discover(session, childEvent);')), /no longer matches/);
  assert.throws(() => countedCodexUsage(bundle.replace('usage: this.buildPromptUsage(sessionState.lastTokenUsage),\n          _meta', 'usage: null,\n          _meta')), /no longer matches/);
});

test('usage attribution targets ACP sessions, forks and prompts, leaving native Codex subagents to Codex', () => {
  const source = servedCodexModels(bundle);
  const patched = countedCodexUsage(source);
  assert.match(patched, /dependencies\.codexClient\.threadFork\(\{\s+threadSource: "user",/);
  assert.equal(patched.match(/threadSource: "user"/g)?.length, 2, 'only session/new and session/fork');
  assert.equal(patched.match(/turnTrigger: "composer"/g)?.length, 1, 'only sendPrompt');
  for (const call of ['this.codexClient.threadStart({', 'dependencies.codexClient.threadFork({', 'this.client.threadStart({', 'this.codexClient.runTurn({']) {
    assert.throws(() => countedCodexUsage(source.replace(call, 'changed({')), /no longer matches/);
  }
});

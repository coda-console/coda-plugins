// The main turns Kimi's ACP does not tell (plugins/kimi/agent/turns.mjs), read from its main wire: its goal is a timer whose
// turns are handled with what they say, and a Coda prompt Kimi queued behind one is answered once the turn that runs it ends.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { kimiSession } from '../../../plugins/kimi/agent/observe.mjs';
import { KimiTurns } from '../../../plugins/kimi/agent/turns.mjs';
import { KimiRelay } from '../../../plugins/kimi/agent/relay.mjs';

const SESSION = 'session-turns';
async function layout(t) {
  const root = await mkdtemp(join(tmpdir(), 'coda-kimi-turns-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, 'kimi'), cwd = join(root, 'work'), session = join(home, 'sessions', 'workspace', SESSION);
  await mkdir(join(session, 'agents', 'main', 'tasks'), { recursive: true }); await mkdir(cwd, { recursive: true });
  await writeFile(join(home, 'session_index.jsonl'), JSON.stringify({ sessionId: SESSION, sessionDir: session, workDir: cwd }) + '\n');
  await writeFile(join(session, 'state.json'), JSON.stringify({ version: 2, id: SESSION, cwd, agents: { main: {} } }));
  const wire = join(session, 'agents/main/wire.jsonl');
  await writeFile(wire, JSON.stringify({ type: 'metadata', protocol_version: '1.5' }) + '\n');
  const write = (...events) => appendFile(wire, events.map(e => JSON.stringify({ agentId: 'main', ...e }) + '\n').join(''));
  return { home, cwd, write };
}
const GOAL = { kind: 'system_trigger', name: 'goal_continuation' };
const goal = (time, status) => ({ type: 'goal.create', goalId: 'g1', objective: '把对拍差异降到 0\n每轮真实对拍', time, ...(status ? { status } : {}) });
const begin = (turnId, time, origin = GOAL) => [{ type: 'agent.turn.started', turnId, time }, { type: 'turn.prompt', turnId, time, origin }];
const ended = (turnId, time, reason = 'completed') => ({ type: 'turn.ended', turnId, reason, time });
const loop = (turnId, time, event) => ({ type: 'context.append_loop_event', time, event: { turnId: String(turnId), ...event } });
const said = (turnId, time) => [
  loop(turnId, time, { type: 'content.part', uuid: `think-${turnId}`, part: { type: 'think', think: '先看对拍' } }),
  loop(turnId, time, { type: 'tool.call', uuid: `call-${turnId}`, toolCallId: 'tool_a', name: 'Bash', args: { command: 'make eval' } }),
  { type: 'context.append_loop_event', time, event: { type: 'tool.result', parentUuid: `call-${turnId}`, toolCallId: 'tool_a', result: { output: '40/51' } } },
  loop(turnId, time, { type: 'content.part', uuid: `text-${turnId}`, part: { type: 'text', text: `第 ${turnId} 轮完成` } }),
];
// What a message tells, in short: a wait's state, an update's kind and what it names, or an answer's stop.
const brief = m => m.method === '_coda/wait' ? ['wait', m.params.waitId, m.params.state]
  : m.method === 'session/update' ? ['update', m.params.update.sessionUpdate, m.params.update.toolCallId ?? m.params.update.content?.text]
  : 'id' in m ? ['answer', m.id, m.result?.stopReason] : [m.method];
function looker(f, { startedAt = 0 } = {}) {
  const session = kimiSession({ sessionId: SESSION, cwd: f.cwd, env: { KIMI_CODE_HOME: f.home }, version: '2.1.1', startedAt });
  const turns = new KimiTurns({ sessionId: SESSION, startedAt });
  const look = async () => {
    const facts = await session.observe({ signal: new AbortController().signal });
    return (facts ? turns.read(facts.main) : turns.lost());
  };
  return look;
}

test('a goal is a timer: each turn Kimi begins toward it is handled with what it says, until the goal is done', async t => {
  const f = await layout(t), look = looker(f);
  assert.deepEqual(await look(), []);
  await f.write(goal(10));
  const [registered] = await look();
  assert.deepEqual(registered.params, { sessionId: SESSION, waitId: 'g1', state: 'waiting', kind: 'timer', title: '把对拍差异降到 0',
    detail: '目标未完成前，每轮结束后自动继续', recurring: true, stoppable: false });
  await f.write(...begin(1, 11), ...said(1, 12));
  assert.deepEqual((await look()).map(brief), [['wait', 'g1', 'handling'], ['update', 'agent_thought_chunk', '先看对拍'],
    ['update', 'tool_call', '1:tool_a'], ['update', 'tool_call_update', '1:tool_a'], ['update', 'agent_message_chunk', '第 1 轮完成']]);
  // Kimi writes the next turn's start before the end of the one it follows: that end is no layout it does not know.
  await f.write(...begin(2, 20), ended(1, 20));
  assert.deepEqual((await look()).map(brief), [['wait', 'g1', 'waiting'], ['wait', 'g1', 'handling']]);
  await f.write({ type: 'goal.update', goalId: 'g1', status: 'complete', time: 21 });
  assert.deepEqual(await look(), []);
  await f.write(ended(2, 22));
  assert.deepEqual((await look()).map(brief), [['wait', 'g1', 'done']]);
});

test('the first look tells the goal and its turn going, not what was said before it; a turn from before this process is not told', async t => {
  const f = await layout(t);
  await f.write(goal(10), ...begin(1, 11), ...said(1, 12));
  assert.deepEqual((await looker(f)()).map(brief), [['wait', 'g1', 'waiting'], ['wait', 'g1', 'handling']]);
  assert.deepEqual((await looker(f, { startedAt: 15 })()).map(brief), [['wait', 'g1', 'waiting']]);
});

test('a goal paused and resumed is waited on afresh; one cleared or replaced ends, after the turn it is in', async t => {
  const f = await layout(t), look = looker(f);
  await look();
  await f.write(goal(10), { type: 'goal.update', goalId: 'g1', status: 'paused', time: 11 }, { type: 'goal.update', goalId: 'g1', status: 'active', time: 12 });
  assert.deepEqual((await look()).map(brief), [['wait', 'g1', 'waiting'], ['wait', 'g1', 'done'], ['wait', 'g1:2', 'waiting']]);
  await f.write(...begin(1, 13), { type: 'goal.clear', time: 14 }, { type: 'goal.create', goalId: 'g2', objective: '下一个目标', time: 15 });
  assert.deepEqual((await look()).map(brief), [['wait', 'g1:2', 'handling']]);
  await f.write(ended(1, 16));
  assert.deepEqual((await look()).map(brief), [['wait', 'g1:2', 'done'], ['wait', 'g2', 'waiting']]);
});

// The relay over real files, with Kimi's ACP stood in for.
async function relay(t, f, load = false) {
  const out = [], told = [];
  const r = new KimiRelay({ say: m => out.push(m), tell: m => told.push(m), env: { KIMI_CODE_HOME: f.home }, startedAt: 0, every: 20, hold: 200 });
  t.after(() => r.close());
  r.fromCoda({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} });
  r.fromAgent({ jsonrpc: '2.0', id: 0, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'Kimi Code CLI', version: '2.1.1' } } });
  r.fromCoda({ jsonrpc: '2.0', id: 1, method: load ? 'session/load' : 'session/new',
    params: { cwd: f.cwd, mcpServers: [], ...(load && { sessionId: SESSION }) } });
  r.fromAgent({ jsonrpc: '2.0', id: 1, result: load ? {} : { sessionId: SESSION } });
  await r.drained(); await r.look();
  const looked = async () => { await r.look({ fresh: true }); await r.drained(); };
  const prompt = id => r.fromCoda({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: '审查' }] } });
  return { r, out, told, looked, prompt };
}

test('a prompt Kimi queued behind a goal turn is answered once the turn that runs it ends, after what that turn said', async t => {
  const f = await layout(t);
  const { r, out, looked, prompt } = await relay(t, f);
  const now = Date.now();
  await f.write(goal(now - 10), ...begin(1, now - 5));
  await looked();
  prompt(2);
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.equal(out.some(m => m.id === 2), false);
  const ran = Date.now() + 1;
  await f.write(...begin(2, ran, { kind: 'user' }), ended(1, ran), loop(2, ran, { type: 'content.part', uuid: 'reply', part: { type: 'text', text: '审查通过' } }),
    ended(2, ran + 1), ...begin(3, ran + 1));
  await looked();
  const since = out.findIndex(m => m.method === '_coda/wait' && m.params.state === 'handling') + 1;
  assert.deepEqual(out.slice(since).map(brief), [['wait', 'g1', 'waiting'], ['update', 'agent_message_chunk', '审查通过'], ['answer', 2, 'end_turn'],
    ['wait', 'g1', 'handling']]);
});

test('a prompt Kimi spoke in, or one it answered with nothing going, is passed on at once; stopping a held one answers it', async t => {
  const f = await layout(t);
  const { r, out, told, looked, prompt } = await relay(t, f);
  prompt(2);
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.deepEqual(brief(out.at(-1)), ['answer', 2, 'end_turn']);
  await f.write(goal(Date.now()), ...begin(1, Date.now()));
  await looked();
  prompt(3);
  r.fromAgent({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: SESSION, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '好' } } } });
  r.fromAgent({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.deepEqual(brief(out.at(-1)), ['answer', 3, 'end_turn']);
  prompt(4);
  r.fromAgent({ jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.equal(out.some(m => m.id === 4), false);
  r.fromCoda({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: SESSION } });
  await r.drained();
  assert.deepEqual([told.at(-1).method, brief(out.at(-1))], ['session/cancel', ['answer', 4, 'cancelled']]);
});

// Kimi's ACP answers a prompt whose turn failed with `end_turn`; the failure is in the turn's end on its wire.
const QUOTA = { code: 'provider.api_error', name: 'APIProviderQuotaExhaustedError', retryable: false,
  message: "429 You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends." };
// The real turn.ended error of a five-hour quota used up (a wire.jsonl sample): no quota error name, a 403 provider.auth_error.
const REAL = { code: 'provider.auth_error', name: 'APIStatusError', details: { statusCode: 403 },
  message: "403 You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends." };
const failed = (turnId, time, error) => ({ type: 'turn.ended', turnId, reason: 'failed', error, time });

test('a prompt whose turn failed is answered with that failure, quota exhaustion classified; one that completed is not', async t => {
  const f = await layout(t);
  const { r, out, prompt } = await relay(t, f);
  const answer = async (id, end) => {
    prompt(id);
    const ran = Date.now();
    await f.write(...begin(id, ran, { kind: 'user' }), end(id, ran));
    r.fromAgent({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
    await r.drained();
    return out.at(-1);
  };
  assert.deepEqual(await answer(2, (id, time) => failed(id, time, QUOTA)), { jsonrpc: '2.0', id: 2,
    error: { code: -32603, message: QUOTA.message, data: { _meta: { coda: { failure: { kind: 'quota_exhausted' } } } } } });
  assert.deepEqual(await answer(7, (id, time) => failed(id, time, REAL)), { jsonrpc: '2.0', id: 7,
    error: { code: -32603, message: REAL.message, data: { _meta: { coda: { failure: { kind: 'quota_exhausted' } } } } } });
  assert.deepEqual(await answer(3, (id, time) => failed(id, time, { code: 'provider.api_error', message: '500 internal error' })),
    { jsonrpc: '2.0', id: 3, error: { code: -32603, message: '500 internal error' } });
  assert.deepEqual(await answer(6, (id, time) => failed(id, time, { code: 'provider.overloaded', name: 'APIProviderOverloadedError', message: '529 overloaded', details: { statusCode: 529 } })),
    { jsonrpc: '2.0', id: 6, error: { code: -32603, message: '529 overloaded', data: { _meta: { coda: { failure: { kind: 'service_unavailable', input: 'accepted' } } } } } });
  assert.deepEqual(await answer(4, (id, time) => ended(id, time)), { jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } });
  // Kimi answers a filtered response as `refusal` itself.
  assert.deepEqual(await answer(5, (id, time) => failed(id, time, { code: 'provider.filtered', message: 'filtered' })),
    { jsonrpc: '2.0', id: 5, result: { stopReason: 'end_turn' } });
});

// Kimi's ACP rejects a prompt whose turn ended on `auth.login_required` with -32000 (the handshake's "not signed in").
test('a -32000 to a prompt whose turn ended on a lost login is an execution failure, auth_required; any other -32000 is left alone', async t => {
  const f = await layout(t);
  const { r, out, prompt } = await relay(t, f);
  const reject = async (id, end, message = 'Authentication required: whatever Kimi said') => {
    prompt(id);
    const ran = Date.now();
    await f.write(...begin(id, ran, { kind: 'user' }), ...(end ? [end(id, ran)] : []));
    r.fromAgent({ jsonrpc: '2.0', id, error: { code: -32000, message } });
    await r.drained();
    return out.at(-1);
  };
  const login = 'OAuth provider "kimi-code" requires login before it can be used.';
  assert.deepEqual(await reject(2, (id, time) => failed(id, time, { code: 'auth.login_required', name: 'KimiError', message: login })),
    { jsonrpc: '2.0', id: 2, error: { code: -32603, message: login, data: { _meta: { coda: { failure: { kind: 'auth_required', login: 'Kimi Code OAuth' } } } } } });
  // A provider's own auth error, a turn that did not fail, and a prompt rejected before any turn began stay as Kimi said.
  for (const [id, end] of [[3, (id, time) => failed(id, time, { code: 'provider.auth_error', name: 'APIStatusError', message: '401 Invalid API key' })],
    [4, (id, time) => ended(id, time)], [5, null]])
    assert.deepEqual(await reject(id, end), { jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required: whatever Kimi said' } });
});

test('a prompt held behind a goal turn is answered with the failure of the turn that ran it', async t => {
  const f = await layout(t);
  const { r, out, looked, prompt } = await relay(t, f);
  const now = Date.now();
  await f.write(goal(now - 10), ...begin(1, now - 5));
  await looked();
  prompt(2);
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.equal(out.some(m => m.id === 2), false);
  const ran = Date.now() + 1;
  await f.write(...begin(2, ran, { kind: 'user' }), ended(1, ran), failed(2, ran + 1, REAL));
  await looked();
  assert.deepEqual(out.at(-1), { jsonrpc: '2.0', id: 2,
    error: { code: -32603, message: REAL.message, data: { _meta: { coda: { failure: { kind: 'quota_exhausted' } } } } } });
});

test('a goal Kimi paused after a turn failed ends failed with the reason; one whose next turn completed ends done', async t => {
  const f = await layout(t), look = looker(f);
  await look();
  await f.write(goal(10), ...begin(1, 11), failed(1, 12, QUOTA),
    { type: 'goal.update', goalId: 'g1', status: 'paused', reason: `Paused after provider API error: ${QUOTA.message}`, time: 13 });
  const told = await look();
  assert.deepEqual(told.map(brief), [['wait', 'g1', 'waiting'], ['wait', 'g1', 'handling'], ['wait', 'g1', 'waiting'], ['wait', 'g1', 'failed']]);
  assert.deepEqual(told.at(-1).params, { sessionId: SESSION, waitId: 'g1', state: 'failed', title: '额度不足', detail: QUOTA.message });
  await f.write({ type: 'goal.update', goalId: 'g1', status: 'active', time: 20 }, ...begin(2, 21), ...begin(3, 22),
    failed(2, 22, { message: '500 internal error' }), ended(3, 24), { type: 'goal.update', goalId: 'g1', status: 'complete', time: 25 });
  assert.deepEqual((await look()).map(brief), [['wait', 'g1:2', 'waiting'], ['wait', 'g1:2', 'handling'], ['wait', 'g1:2', 'waiting'],
    ['wait', 'g1:2', 'handling'], ['wait', 'g1:2', 'waiting'], ['wait', 'g1:2', 'done']]);
  // The real five-hour sample, a 403 provider.auth_error, fails the goal as quota too.
  await f.write(goal(26), ...begin(5, 27), failed(5, 28, REAL), { type: 'goal.update', goalId: 'g1', status: 'paused', time: 29 });
  assert.deepEqual((await look()).at(-1).params, { sessionId: SESSION, waitId: 'g1', state: 'failed', title: '额度不足', detail: REAL.message });
  // A Coda prompt's turn that failed while the goal waited pauses it too.
  await f.write({ type: 'goal.create', goalId: 'g2', objective: '下一个目标', time: 30 }, ...begin(4, 31, { kind: 'user' }), failed(4, 32, QUOTA),
    { type: 'goal.update', goalId: 'g2', status: 'paused', time: 33 });
  const paused = await look();
  assert.deepEqual(paused.map(brief), [['wait', 'g2', 'waiting'], ['wait', 'g2', 'failed']]);
  assert.deepEqual(paused.at(-1).params, { sessionId: SESSION, waitId: 'g2', state: 'failed', title: '额度不足', detail: QUOTA.message });
});

test('the main agent compacting its context is told as it begins and ends, under one id, once each; only what the wire adds after the first look', async t => {
  const f = await layout(t), look = looker(f);
  const compaction = ({ params: { update } }) => [update.sessionUpdate, update.status, update.error];
  await f.write({ type: 'full_compaction.begin', source: 'auto', time: 5 });
  assert.deepEqual(await look(), [], 'a compaction from before the first look is not told');
  await f.write({ type: 'full_compaction.begin', source: 'auto', time: 10 });
  const [began] = await look();
  assert.deepEqual(compaction(began), ['compaction_update', 'in_progress', null]);
  assert.deepEqual(await look(), []);
  await f.write({ type: 'context.apply_compaction', summary: '交接摘要', time: 11 }, { type: 'full_compaction.complete', time: 12 });
  const [done] = await look();
  assert.deepEqual(compaction(done), ['compaction_update', 'completed', null]);
  assert.equal(done.params.update.compactionId, began.params.update.compactionId);
  assert.deepEqual(await look(), []);
  // A cancelled one fails, under an id of its own; an end whose begin was not seen is told alone.
  await f.write({ type: 'full_compaction.begin', source: 'manual', time: 20 }, { type: 'full_compaction.cancel', time: 21 });
  const [again, cancelled] = await look();
  assert.deepEqual([compaction(again), compaction(cancelled)], [['compaction_update', 'in_progress', null], ['compaction_update', 'failed', '压缩已取消']]);
  assert.equal(again.params.update.compactionId, cancelled.params.update.compactionId);
  assert.notEqual(again.params.update.compactionId, began.params.update.compactionId);
  await f.write({ type: 'full_compaction.complete', time: 30 });
  assert.deepEqual((await look()).map(compaction), [['compaction_update', 'completed', null]]);
  // A subagent's compaction is its own: the main wire's records are the main agent's.
  await f.write({ type: 'full_compaction.begin', agentId: 'agent-1', source: 'auto', time: 40 });
  assert.deepEqual(await look(), []);
});

test('a compaction going when the files stop reading as understood ends failed', () => {
  const turns = new KimiTurns({ sessionId: SESSION });
  turns.read([{ type: 'compaction', phase: 'begin', time: 1 }]);
  assert.deepEqual(turns.lost().map(m => m.params.update.status), ['failed']);
  assert.deepEqual(turns.lost(), []);
});

// A step's usage as the main wire records it: `usage.record`, of the turn it is written in (it names none), each field a
// non-negative safe integer as the record says it.
const used = (time, usage) => [{ type: 'usage.record', usage, usageScope: 'turn', time }];

test('an answer says what its turn\'s steps used, summed over them; the same numbers in step.end are not counted again', async t => {
  const f = await layout(t);
  const { r, out, prompt } = await relay(t, f);
  prompt(2);
  const ran = Date.now();
  const first = { inputOther: 100, output: 20, inputCacheRead: 300, inputCacheCreation: 5 };
  const second = { inputOther: 50, output: 10, inputCacheRead: 30, inputCacheCreation: 0 };
  await f.write(...begin(2, ran, { kind: 'user' }),
    ...used(ran, first), loop(2, ran, { type: 'step.end', step: 1, usage: first }),
    ...used(ran, second), loop(2, ran, { type: 'step.end', step: 2, usage: second }),
    ended(2, ran + 1));
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.deepEqual(out.at(-1).result, { stopReason: 'end_turn',
    usage: { totalTokens: 515, inputTokens: 150, outputTokens: 30, cachedReadTokens: 330, cachedWriteTokens: 5 } });
});

test('an answer that already says its own usage is passed on as it is, judged not at all', async t => {
  const f = await layout(t);
  const { r, out, prompt } = await relay(t, f);
  prompt(2);
  const ran = Date.now(), said = { totalTokens: 7, inputTokens: 3, outputTokens: 4 };
  await f.write(...begin(2, ran, { kind: 'user' }), ...used(ran, { inputOther: 500, output: 50, inputCacheRead: 5, inputCacheCreation: 0 }), ended(2, ran + 1));
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn', usage: said } });
  await r.drained();
  assert.deepEqual(out.at(-1).result, { stopReason: 'end_turn', usage: said });
  // Whatever the usage it carries — a breakdown Coda may not keep — the answer is passed on as it came.
  prompt(3);
  const later = Date.now(), carried = { totalTokens: 0, breakdown: [null] };
  await f.write(...begin(3, later, { kind: 'user' }), ...used(later, { inputOther: 1, output: 1, inputCacheRead: 1, inputCacheCreation: 1 }), ended(3, later + 1));
  r.fromAgent({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn', usage: carried } });
  await r.drained();
  assert.deepEqual(out.at(-1).result, { stopReason: 'end_turn', usage: carried });
});

test('a sum that left the safe integers, or a record that cannot be read, says no usage at all', async t => {
  const f = await layout(t);
  const { r, out, prompt } = await relay(t, f);
  const edge = 2 ** 53 - 1;
  prompt(2);
  const ran = Date.now();
  await f.write(...begin(2, ran, { kind: 'user' }), ...used(ran, { inputOther: edge, output: 0, inputCacheRead: 0, inputCacheCreation: 0 }),
    ...used(ran, { inputOther: edge, output: 0, inputCacheRead: 0, inputCacheCreation: 0 }), ended(2, ran + 1));
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.deepEqual(out.at(-1).result, { stopReason: 'end_turn' }, 'a sum past the safe integers is not told distorted');
  prompt(3);
  const again = Date.now();
  await f.write(...begin(3, again, { kind: 'user' }),
    ...used(again, { inputOther: -100, output: 20, inputCacheRead: 'x', inputCacheCreation: 0 }), ended(3, again + 1));
  r.fromAgent({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.deepEqual(out.at(-1).result, { stopReason: 'end_turn' }, 'a record that says no readable count is no record');
  prompt(4);
  const anew = Date.now();
  await f.write(...begin(4, anew, { kind: 'user' }),
    ...used(anew, { inputOther: null, output: 20 }), ended(4, anew + 1));
  r.fromAgent({ jsonrpc: '2.0', id: 4, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.deepEqual(out.at(-1).result, { stopReason: 'end_turn' }, 'an explicit null is as unreadable as a negative or a string');
});

test('of two answers in flight, the one that arrives first says no usage rather than the latest turn\'s; the other says its own', async t => {
  const f = await layout(t);
  const { r, out, prompt } = await relay(t, f);
  // Coda sent both before either was answered; Kimi ran them one after the other.
  prompt(2); prompt(3);
  const ran = Date.now();
  await f.write(...begin(2, ran, { kind: 'user' }), ...used(ran, { inputOther: 10, output: 1, inputCacheRead: 2, inputCacheCreation: 0 }), ended(2, ran + 1),
    ...begin(3, ran + 2, { kind: 'user' }), ...used(ran + 2, { inputOther: 40, output: 4, inputCacheRead: 0, inputCacheCreation: 0 }), ended(3, ran + 3));
  // The first answer's look reads the second turn already ended: whose usage it would say is not clear, so it says none.
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  r.fromAgent({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.deepEqual(out.find(m => m.id === 2).result, { stopReason: 'end_turn' });
  // The second's turn is the wire's latest: its own usage, not the first's.
  assert.deepEqual(out.find(m => m.id === 3).result, { stopReason: 'end_turn',
    usage: { totalTokens: 44, inputTokens: 40, outputTokens: 4, cachedReadTokens: 0, cachedWriteTokens: 0 } });
});

test('a prompt sent while an answer waits on its look keeps that answer from taking usage, though it arrived sole', async t => {
  const f = await layout(t);
  const { r, out, prompt } = await relay(t, f);
  prompt(2);
  const ran = Date.now();
  await f.write(...begin(2, ran, { kind: 'user' }), ...used(ran, { inputOther: 10, output: 1, inputCacheRead: 2, inputCacheCreation: 0 }), ended(2, ran + 1));
  // The answer arrives sole — no other prompt owed — and waits on its look.
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  // Coda sends another prompt within that look's span; Kimi runs and ends it there.
  r.fromCoda({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: '再来' }] } });
  const later = Date.now() + 1;
  await f.write(...begin(3, later, { kind: 'user' }), ...used(later, { inputOther: 40, output: 4, inputCacheRead: 0, inputCacheCreation: 0 }), ended(3, later + 1));
  await r.drained();
  // The wire's latest turn may be the new prompt's by now: not clearly this answer's own, so it says none.
  assert.deepEqual(out.find(m => m.id === 2).result, { stopReason: 'end_turn' });
});

test('a prompt sent and answered within an answer\'s wait still keeps it from taking usage: the count moved', async t => {
  const f = await layout(t);
  const { r, out, prompt } = await relay(t, f);
  prompt(2);
  const ran = Date.now();
  await f.write(...begin(2, ran, { kind: 'user' }), ...used(ran, { inputOther: 10, output: 1, inputCacheRead: 2, inputCacheCreation: 0 }), ended(2, ran + 1));
  // The answer arrives sole and waits on its look; within that wait Coda sends another prompt, Kimi runs and ends it,
  // and its answer arrives too — by the look's end the sets say nothing else is owed.
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  r.fromCoda({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: SESSION, prompt: [{ type: 'text', text: '再来' }] } });
  const later = Date.now() + 1;
  await f.write(...begin(3, later, { kind: 'user' }), ...used(later, { inputOther: 40, output: 4, inputCacheRead: 0, inputCacheCreation: 0 }), ended(3, later + 1));
  r.fromAgent({ jsonrpc: '2.0', id: 3, result: { stopReason: 'end_turn' } });
  await r.drained();
  // The count moved while the first answer waited — the wire's latest turn may be the new one's, though its answer
  // arrived and left the sets: the first says none, the second its own.
  assert.deepEqual(out.find(m => m.id === 2).result, { stopReason: 'end_turn' });
  assert.deepEqual(out.find(m => m.id === 3).result, { stopReason: 'end_turn',
    usage: { totalTokens: 44, inputTokens: 40, outputTokens: 4, cachedReadTokens: 0, cachedWriteTokens: 0 } });
});

test('a prompt queued behind a goal turn is answered as it was, without usage — not the goal\'s turn\'s, not its own', async t => {
  const f = await layout(t);
  const { r, out, looked, prompt } = await relay(t, f);
  const now = Date.now();
  await f.write(goal(now - 10), ...begin(1, now - 5));
  await looked();
  // The goal turn's own usage belongs to no prompt of Coda's.
  await f.write(...used(now, { inputOther: 999, output: 99, inputCacheRead: 99, inputCacheCreation: 9 }));
  prompt(2);
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.equal(out.some(m => m.id === 2), false);
  const ran = Date.now() + 1;
  await f.write(...begin(2, ran, { kind: 'user' }), ended(1, ran),
    ...used(ran, { inputOther: 40, output: 4, inputCacheRead: 0, inputCacheCreation: 0 }), ended(2, ran + 1));
  await looked();
  // The held answer is told as it was held, with no usage of its own: under-reported, not misreported.
  assert.deepEqual(out.find(m => m.id === 2).result, { stopReason: 'end_turn' });
});

test('a turn from before the relay (a restart, a resume) counts for no answer: the first look replays no usage', async t => {
  const f = await layout(t);
  await f.write(...begin(1, 10, { kind: 'user' }), ...used(11, { inputOther: 999, output: 99, inputCacheRead: 99, inputCacheCreation: 9 }), ended(1, 12));
  const { r, out, prompt } = await relay(t, f);
  prompt(2);
  const ran = Date.now();
  await f.write(...begin(2, ran, { kind: 'user' }), ...used(ran, { inputOther: 10, output: 1, inputCacheRead: 2, inputCacheCreation: 0 }), ended(2, ran + 1));
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.deepEqual(out.at(-1).result, { stopReason: 'end_turn',
    usage: { totalTokens: 13, inputTokens: 10, outputTokens: 1, cachedReadTokens: 2, cachedWriteTokens: 0 } });
});

for (const load of [false, true]) test(`late first wire read counts a completed prompt once (${load ? 'load' : 'new'})`, async t => {
  const f = await layout(t);
  const index = join(f.home, 'session_index.jsonl');
  await rename(index, index + '.pending');
  if (load) await f.write(...begin(1, 10, { kind: 'user' }), ...used(11, { output: 999 }), ended(1, 12));
  const { r, out, prompt, looked } = await relay(t, f, load);
  prompt(2);
  const ran = Date.now(), id = load ? 2 : 0;
  await f.write(...begin(id, ran, { kind: 'user' }), ...used(ran, { inputOther: 10, inputCacheRead: 70 }),
    ...used(ran, { output: 5 }), ended(id, ran + 1));
  await rename(index + '.pending', index);
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.deepEqual(out.at(-1).result.usage, { inputTokens: 10, outputTokens: 5, cachedReadTokens: 70,
    cachedWriteTokens: 0, totalTokens: 85 });
  await looked();
  assert.equal(r.turns.take(ran), null);
  assert.equal(out.filter(m => m.id === 2).length, 1);
});

test('first observation during the prompt counts both sides of the cursor without replaying earlier turns', async t => {
  const f = await layout(t);
  const session = kimiSession({ env: { KIMI_CODE_HOME: f.home }, cwd: f.cwd, sessionId: SESSION, version: '2.1.1' });
  const turns = new KimiTurns({ sessionId: SESSION });
  const look = async () => turns.read((await session.observe({ signal: new AbortController().signal })).main);
  await f.write(...begin(0, 5, { kind: 'user' }), ...used(6, { output: 999 }), ended(0, 7));
  session.prompt(SESSION, 10);
  await f.write(...begin(1, 10, { kind: 'user' }), ...used(11, { output: 20 }));
  await look();
  assert.equal(turns.take(10), null);
  await f.write(...used(12, { output: 4 }), ended(1, 13));
  await look();
  assert.equal(turns.take(10).outputTokens, 24);
  await look();
  assert.equal(turns.take(10), null);
});

test('when ACP wins the race with the final wire append, one extra look fills usage without a second prompt', async t => {
  const f = await layout(t);
  const { r, out, told, prompt } = await relay(t, f);
  r.unfollow();
  r.follow = () => {};
  prompt(2);
  const ran = Date.now();
  await f.write(...begin(0, ran, { kind: 'user' }), ...used(ran, { output: 42 }));
  const observe = r.session.observe.bind(r.session);
  let reads = 0;
  r.session.observe = async options => {
    const facts = await observe(options);
    if (++reads === 1) await f.write(ended(0, ran + 1));
    return facts;
  };
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.equal(out.at(-1).result.usage.outputTokens, 42);
  assert.equal(told.filter(m => m.method === 'session/prompt').length, 1);
  assert.equal(reads, 2);
});

test('a prompt for another session cannot take the observed session’s usage', async t => {
  const f = await layout(t);
  const { r, out } = await relay(t, f);
  r.fromCoda({ jsonrpc: '2.0', id: 2, method: 'session/prompt', params: { sessionId: 'other', prompt: [] } });
  const ran = Date.now();
  await f.write(...begin(0, ran, { kind: 'user' }), ...used(ran, { output: 5 }), ended(0, ran + 1));
  r.fromAgent({ jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn' } });
  await r.drained();
  assert.deepEqual(out.at(-1).result, { stopReason: 'end_turn' });
});

for (const state of ['running', 'failed']) test(`a different session's quiet reply is passed through while the late first turn is ${state}`, async t => {
  const f = await layout(t);
  const index = join(f.home, 'session_index.jsonl');
  await rename(index, index + '.pending');
  const { r, out, prompt } = await relay(t, f);
  prompt(2);
  r.fromCoda({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: 'other', prompt: [] } });
  const ran = Date.now();
  await f.write(...begin(0, ran, { kind: 'user' }));
  if (state === 'failed') await f.write(ended(0, ran + 1, 'failed'));
  await rename(index + '.pending', index);
  const reply = id => ({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } });
  r.fromAgent(reply(3));
  await r.drained();
  assert.deepEqual(out.filter(m => m.id === 3), [reply(3)]);
  if (state === 'running') await f.write(ended(0, ran + 1));
  r.fromAgent(reply(2));
  await r.drained();
  assert.equal(out.filter(m => m.id === 3).length, 1);
  if (state === 'failed') assert.equal(out.at(-1).error.code, -32603);
  else assert.deepEqual(out.at(-1), reply(2));
});

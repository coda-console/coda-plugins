// What an Antigravity session has used and not handed over yet, told as its turns go, and the time a turn over ten minutes' end is told
// with (agent/usage.mjs, turns.mjs): from message sequences, and over the three entries' own output against a fake agy.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgentProcess } from '../../helpers/agent.mjs';
import { layerFixture } from '../../helpers/nocturne-fixture.mjs';
import { manifest } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { TAKES, audit, liveOf, settled, tokens } from '../live-usage.mjs';
import { Turns } from '../../../plugins/antigravity/agent/turns.mjs';
import { toldAsItGoes } from '../../../plugins/antigravity/agent/usage.mjs';
import { session as fakeSession } from './ids.mjs';

const MODEL = 'gemini-4-carbon-high', S = 's';
const counts = (inputTokens, outputTokens, cachedReadTokens = 0, thoughtTokens = 0) => ({ inputTokens, outputTokens, cachedReadTokens, thoughtTokens });
const used = (...args) => { const each = counts(...args); return { ...each, totalTokens: each.inputTokens + each.outputTokens + each.cachedReadTokens }; };
const usageUpdate = turnUsage => ({ sessionUpdate: 'usage_update', used: 10, size: 100, ...(turnUsage && { _meta: { antigravity: { turnUsage } } }) });
const chunk = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

// A relay as the ordinary entry is: what Coda asks, what agy says, what is written to Coda in order.
function relay(t, { params = TAKES, model = MODEL } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-12-31T10:05:00Z') });
  const messages = [], prompts = [], asked = [], write = message => messages.push(message);
  const turns = new Turns({ input: () => ({ write: line => asked.push(JSON.parse(line)) }), warn() {}, changed: id => live.changed(id) });
  const live = toldAsItGoes({ read: id => turns.unsaid(id), settled: id => turns.settled(id), write });
  const coda = message => { turns.heard(message); live.asked(message); };
  const say = message => { const given = structuredClone({ jsonrpc: '2.0', ...message }), { before, keep } = turns.screen(given); for (const each of [...before, ...keep ? [given] : []]) { write(each); live.written(each); } };
  coda({ method: 'initialize', id: 'init', params });
  coda({ method: 'session/new', id: 'new', params: {} });
  say({ id: 'new', result: { sessionId: S, ...(model && { configOptions: [{ id: 'model', category: 'model', currentValue: model }] }) } });
  messages.length = 0;
  return { turns, messages, coda, say, asked, tick: ms => t.mock.timers.tick(ms), told: () => audit(messages, prompts, S), update: update => say({ method: 'session/update', params: { sessionId: S, update } }),
    prompt(id) { prompts.push(id); coda({ method: 'session/prompt', id, params: { sessionId: S } }); turns.begin(id, S); },
    use(...args) { this.update(usageUpdate(used(...args))); }, answer(id, usage, more = {}) { say({ id, result: { stopReason: 'end_turn', ...(usage && { usage }), ...more } }); } };
}

test('what agy tells after each request is told, a second apart at most; right after the answer none is left, and the next turn counts from there', t => {
  const c = relay(t);
  c.prompt(1); c.use(100, 10); c.use(150, 12, 40, 3); c.tick(1000); c.use(160, 20, 50, 3); c.answer(1, used(160, 20, 50, 3)); c.tick(5000);
  c.prompt(2); c.use(7, 1); c.answer(2, used(7, 1));
  assert.deepEqual(c.told(), [['live', used(100, 10)], ['live', used(150, 12, 40, 3)], ['batch', used(160, 20, 50, 3)], ['live', null], ['live', used(7, 1)], ['batch', used(7, 1)], ['live', null]]);
});
test('a client that does not take it is told none, and its answers are as they were', t => {
  const c = relay(t, { params: { protocolVersion: 1 } });
  c.prompt(1); c.use(100, 10); c.answer(1, used(100, 10)); c.tick(5000);
  assert.deepEqual(c.messages.filter(message => message.params?.update?.sessionUpdate !== 'usage_update'), [{ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn', usage: used(100, 10) } }]);
});
test('an agy that does not tell it has none told as the turn goes, and its answer has no time', t => {
  const c = relay(t);
  c.prompt(1); c.update(usageUpdate()); c.tick(7 * 60_000); c.update(usageUpdate()); c.answer(1, used(100, 10));
  assert.deepEqual(c.told(), [['batch', used(100, 10)], ['live', null]]);
});
test('a first answer that says nothing of what it used is told none of, once agy goes on: as the answer to the two counts it', t => {
  const c = relay(t);
  c.prompt(1); c.use(100, 10); c.update(chunk('Next:')); c.answer(1); c.tick(7 * 60_000);
  assert.equal(c.asked.length, 1);
  c.use(7, 1); c.answer(c.asked[0].id, used(7, 1));
  const batch = c.messages.find(message => message.id === 1).result.usage;
  assert.deepEqual(batch, used(7, 1)); assert.deepEqual(c.messages.map(liveOf).at(-1), null);
});
test('a count told outside a turn, or of another session, is none\'s', t => {
  const c = relay(t);
  c.use(9000, 900); c.prompt(1); c.say({ method: 'session/update', params: { sessionId: 'other', update: usageUpdate(used(5, 5)) } });
  c.answer(1); c.use(9000, 900); c.tick(5000);
  assert.deepEqual(c.told(), [['batch', undefined], ['live', null]]);
});
test('a turn that failed hands nothing over, as before; what was told of it is withdrawn', t => {
  const c = relay(t);
  c.prompt(1); c.use(100, 10); c.say({ id: 1, error: { code: -32603, message: 'x' } });
  c.prompt(2); c.tick(1000); c.use(5, 1); c.update(chunk('⚠ UNAVAILABLE (code 503): No capacity available for this model')); c.answer(2, used(5, 1));
  const messages = c.messages.map(message => message.method ? liveOf(message) : Object.keys(message).includes('error') ? 'error' : 'result').filter(value => value !== undefined);
  assert.deepEqual(messages, [used(100, 10), 'error', null, used(5, 1), 'error', null]);
});
const at = (time, ...args) => ({ asked: MODEL, at: time, ...counts(...args) });
test('over ten minutes\' end both tell each its tokens at one time, on the model asked; the total stays agy\'s', t => {
  const c = relay(t);
  c.prompt(1); c.use(100, 10); c.tick(60_000); c.use(150, 20, 30, 4); c.tick(6 * 60_000); c.use(160, 25, 70, 4);
  const parts = [at('2026-12-31T10:06:00.000Z', 150, 20, 30, 4), at('2026-12-31T10:12:00.000Z', 10, 5, 40, 0)];
  c.answer(1, used(160, 25, 70, 4));
  assert.deepEqual(c.told().slice(-3), [['live', { ...used(160, 25, 70, 4), breakdown: parts }], ['batch', { ...used(160, 25, 70, 4), breakdown: parts }], ['live', null]]);
});
test('what an answer says more than was told has no time; what was told more than it says is brought down to it', t => {
  const c = relay(t);
  c.prompt(1); c.use(100, 10); c.tick(7 * 60_000); c.answer(1, used(130, 10, 5));
  assert.deepEqual(c.told().at(-2)[1].breakdown, [at('2026-12-31T10:05:00.000Z', 100, 10), { asked: MODEL, ...counts(30, 0, 5) }]);
  c.prompt(2); c.use(100, 10); c.tick(10 * 60_000); c.answer(2, used(60, 10));
  assert.deepEqual(c.messages.findLast(message => message.id === 2).result.usage.breakdown, [at('2026-12-31T10:12:00.000Z', 60, 10)]);
});
test('with no model known, or one Coda would not take, a turn over ten minutes\' end is told as it was', t => {
  for (const model of [null, 'x'.repeat(201), ' ', 'a\0b']) {
    const c = relay(t, { model });
    c.prompt(1); c.use(100, 10); c.tick(7 * 60_000); c.use(110, 10); c.answer(1, used(110, 10));
    assert.deepEqual(c.messages.find(message => message.id === 1).result.usage, used(110, 10));
    t.mock.timers.reset();
  }
});
test('the model is the session\'s as it was last told: chosen by Coda, or by agy itself', t => {
  const c = relay(t), option = currentValue => [{ id: 'model', category: 'model', currentValue }];
  const asked = id => { c.prompt(id); c.use(1, 1); c.tick(7 * 60_000); c.tick(3 * 60_000); c.use(2, 1); c.answer(id, used(2, 1)); return new Set(c.messages.findLast(message => message.id === id).result.usage.breakdown.map(part => part.asked)); };
  c.coda({ method: 'session/set_config_option', id: 'set', params: { sessionId: S, configId: 'model' } }); c.say({ id: 'set', result: { configOptions: option('b') } });
  assert.deepEqual(asked(1), new Set(['b']));
  c.update({ sessionUpdate: 'config_option_update', configOptions: option('c') });
  assert.deepEqual(asked(2), new Set(['c']));
});
test('a turn gone on with tells both of agy\'s prompts, with the times of both', t => {
  const c = relay(t);
  c.prompt(1); c.use(100, 10); c.update(chunk('先确认：')); c.answer(1, used(100, 10));
  assert.equal(c.asked.length, 1); assert.equal(c.messages.some(message => message.id === 1), false);
  c.tick(7 * 60_000); c.use(20, 2); c.tick(1000);
  const parts = [at('2026-12-31T10:05:00.000Z', 100, 10), at('2026-12-31T10:12:00.000Z', 20, 2)], both = { ...used(120, 12), breakdown: parts };
  assert.deepEqual(c.messages.map(liveOf).filter(Boolean).at(-1), both);
  c.answer(c.asked[0].id, used(20, 2));
  assert.deepEqual(c.told().slice(-2), [['batch', both], ['live', null]]);
});
test('one that agy could not go on with is told the first alone, as before', t => {
  const c = relay(t);
  c.prompt(1); c.use(100, 10); c.update(chunk('先确认：')); c.answer(1, used(100, 10));
  c.tick(7 * 60_000); c.use(20, 2); c.say({ id: c.asked[0].id, error: { code: -1, message: 'x' } });
  assert.deepEqual(c.messages.findLast(message => message.id === 1).result.usage, { ...used(100, 10), breakdown: [at('2026-12-31T10:05:00.000Z', 100, 10)] });
  assert.equal(liveOf(c.messages.at(-1)), null);
});
test('what is lent settles at the same counts, under the same name and for the same money, with its times or without', t => {
  const c = relay(t);
  let id = 0;
  for (const [first, last] of [[[100, 10], [151, 21, 33, 5]], [[1, 0], [1, 1]], [[333333, 77777, 1, 9], [1000001, 99999, 7654321, 10]], [[5, 5], [5, 5]]]) {
    id++; c.prompt(id); c.use(...first); c.tick(7 * 60_000); c.tick(4 * 60_000); c.use(...last); c.answer(id, used(...last));
    const { usage } = c.messages.findLast(message => message.id === id).result;
    assert.ok(usage.breakdown);
    assert.deepEqual(settled(usage, MODEL), settled(used(...last), MODEL));
    const { breakdown: _, ...total } = usage; assert.deepEqual(total, used(...last));
  }
});

// ── The entries.
const S1 = fakeSession(1), FIXTURE = fileURLToPath(new URL('./fixture.mjs', import.meta.url)), quote = s => `'${s.replaceAll("'", "'\\''")}'`;
const TURNS = [{ updates: [usageUpdate(used(10, 1)), usageUpdate(used(20, 2)), chunk('两个决策：')], result: { usage: used(20, 2) } },
  { updates: [usageUpdate(used(5, 1)), chunk('好。')], result: { usage: used(5, 1) } }, { updates: [usageUpdate(used(3, 1))], error: { code: -32603, message: 'x' } }];
// A lending runner that runs the fake agy on its own standard streams.
function runner(home, env) {
  const hash = data => createHash('sha256').update(data).digest('hex');
  const files = { nocturne: 'nocturne', 'nocturne-lend': `#!${process.execPath}
import { spawn } from 'node:child_process';
import { Socket } from 'node:net';
if (process.argv[2] === 'version') console.log(JSON.stringify({ schema: 'nocturne-lend-version@1', version: 'test', protocols: ['lend@1'],
  features: ['credentials', 'credential-writeback', 'workspace', 'transparent-stdio', 'project-root', 'mcp-forward', 'linux-native', 'exec-read', 'startup-files'] }));
else {
  const channel = new Socket({ fd: 4 }), say = (method, params) => channel.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\\n');
  say('readiness', { installed: true, credentials: 'ready' }); say('state', { phase: 'running', session: 'test' });
  const agy = spawn(process.execPath, [${JSON.stringify(FIXTURE)}, 'acp'], { stdio: 'inherit', env: ${JSON.stringify(env)} });
  process.on('SIGTERM', () => agy.kill()); channel.on('data', () => agy.kill()); agy.on('close', code => process.exit(code ?? 0));
}
` };
  const artifacts = Object.entries(files).map(([name, data]) => { writeFileSync(join(home, name), data, { mode: 0o700 }); return { name, path: name, size: Buffer.byteLength(data), sha256: hash(data) }; });
  const path = join(home, 'manifest.json'), bytes = JSON.stringify({ schema: 'nocturne-release@1', artifacts });
  writeFileSync(path, bytes);
  return layerFixture(path, hash(bytes));
}
const captured = p => { let said = ''; p.child.stdout.on('data', data => { said += data; }); return () => said.split('\n').filter(Boolean).map(line => JSON.parse(line)); };
async function entry(t, kind, params) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'antigravity-live-')));
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin/agy'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(FIXTURE)}\n`, { mode: 0o755 });
  const fake = { FAKE_AGY_TURN: JSON.stringify(TURNS) }, { command, isolated } = manifest('antigravity').contributes.agents[0];
  const p = new AgentProcess({ command: kind === 'ordinary' ? command : isolated.command, cwd: home,
    env: { ...process.env, HOME: home, CODA_TOOLS: JSON.stringify({ agy: join(home, 'bin/agy') }), CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('antigravity'),
      ...(kind === 'ordinary' ? fake : { ...runner(home, fake), CODA_ISOLATED_DIR: home, CODA_ISOLATED_MCP: 'unused' }) } });
  const messages = captured(p);
  t.after(async () => { await p.terminate(1500); p.kill(); rmSync(home, { recursive: true, force: true }); });
  await p.request('initialize', params, { timeout: 5000, id: 'init' });
  await p.request('session/new', { cwd: '/work', mcpServers: [] }, { timeout: 5000, id: 'new' });
  for (const id of ['p1', 'p2']) await p.request('session/prompt', { sessionId: S1, prompt: [{ type: 'text', text: 'go' }] }, { timeout: 5000, id });
  await new Promise(resolve => setTimeout(resolve, 100));
  return messages();
}
for (const kind of ['ordinary', 'isolated']) {
  test(`the ${kind} entry tells it over its own output: a turn gone on with, and one that failed`, async t => {
    const messages = await entry(t, kind, TAKES), seen = messages.map(message => message.method ? tokens(liveOf(message)) || (liveOf(message) === null ? 'none' : undefined) : `${message.id} ${tokens(message.result?.usage)}`).filter(Boolean);
    assert.deepEqual(seen, ['init 0', 'new 0', 11, 'p1 28', 'none', 'p2 0', 'none']);
    audit(messages.filter(message => message.id !== 'p2'), ['p1'], S1);
  });
  test(`the ${kind} entry says the same but for that to a client that does not take it`, async t => {
    const [without, withIt] = await Promise.all([entry(t, kind, { protocolVersion: 1, clientCapabilities: {} }), entry(t, kind, TAKES)]);
    assert.equal(without.some(message => liveOf(message) !== undefined), false);
    assert.deepEqual(without, withIt.filter(message => liveOf(message) === undefined));
  });
}

// The thread a session goes on in as it moves between model providers (plugins/codex/agent/threads.mjs): a fork where Codex binds the
// one before to another provider, under the session's own ID for Coda. The real entry runs against the fixture app-server, which refuses
// what the locked Codex refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { CodexThreads, movedCodexThreads } from '../../../plugins/codex/agent/threads.mjs';
import { SessionUsage } from '../../../plugins/codex/agent/usage.mjs';
import { resolveFrom } from '../plugin.mjs';
import { magpie, provided, serviceHost } from './service-entry.mjs';

const SESSION = 'fake-thread', GATEWAY = 'custom-gateway', ALPHA = 'magpie/responses/fake/alpha', BETA = 'other/responses/fake/alpha';
const two = host => provided({ 'magpie/responses': { ...magpie, url: host.url, keyFile: join(host.root, 'key') }, 'other/responses': { ...magpie, title: 'Other', url: `${host.url}/other` } });
const none = { CODA_PLUGIN_SETTINGS: '{}', CODA_MODEL_PROVIDERS: '{}' };
const kept = host => JSON.parse(readFileSync(join(host.state, 'threads', `${SESSION}.json`), 'utf8'));
const asked = list => list.map(({ method, params }) => [method, params.threadId, params.modelProvider].filter(Boolean));
const bound = (host, threads) => writeFileSync(join(host.root, 'providers.json'), JSON.stringify(threads));
const ended = async answer => { const said = await answer; assert.equal(said.result?.stopReason, 'end_turn', JSON.stringify(said.error)); };
const current = result => result.configOptions.find(o => o.category === 'model').currentValue;
async function onService(t, env) {
  const host = await serviceHost(t), first = await host.start({ ...two(host), ...env });
  await first.open(); await first.set(ALPHA);
  return { host, first };
}

test('a session that never leaves Codex\'s own provider is asked as it always was: no fork, no file of it, nothing archived', async t => {
  const host = await serviceHost(t), first = await host.start();
  await first.open(); await ended(first.prompt('one')); await ended(first.prompt('two')); await first.stop();
  const again = await host.start();
  assert.ok((await again.load(SESSION)).result);
  await ended(again.prompt('three'));
  assert.deepEqual(asked(host.threads()), [['thread/start'], ['thread/resume', SESSION, 'openai']]);
  assert.deepEqual(host.turns().map(turn => turn.threadId), [SESSION, SESSION, SESSION]);
  assert.equal(existsSync(join(host.state, 'threads')), false);
});

test('a session goes to a service, to another and back under its own ID, in a fork only where the provider changes', async t => {
  const { host, first } = await onService(t), away = `${SESSION}-fork-1`, back = `${SESSION}-fork-2`;
  await ended(first.prompt('one'));
  assert.deepEqual(kept(host), { thread: away, provider: GATEWAY, service: 'magpie/responses' });
  await first.set(BETA); await ended(first.prompt('two'));
  assert.deepEqual(kept(host), { thread: away, provider: GATEWAY, service: 'other/responses' });
  await first.set('fake'); await ended(first.prompt('three'));
  assert.deepEqual(kept(host), { thread: back, provider: 'openai', service: null });
  assert.deepEqual(asked(host.threads()), [['thread/start'], ['thread/name/set', SESSION],
    ['thread/fork', SESSION, GATEWAY], ['thread/archive', SESSION],
    ['thread/resume', away, GATEWAY], ['thread/fork', away, 'openai'], ['thread/archive', away]]);
  assert.equal(host.moves()[1].params.config.model_providers[GATEWAY].base_url, `${host.url}/other`);
  assert.deepEqual(host.moves()[0].params.deferGoalContinuation, true);
  assert.deepEqual(host.turns().map(turn => turn.threadId), [away, away, back]);
  const said = JSON.stringify(first.out);
  assert.equal(said.includes('-fork-'), false, 'no thread of Codex\'s is named to Coda');
  assert.equal(said.includes('"archived":true'), false, 'that the thread left behind was archived is no news of the session');
  assert.deepEqual(readdirSync(join(host.state, 'threads')), [`${SESSION}.json`], 'no temporary file left');
});

for (const method of ['session/load', 'session/resume']) test(`a session opened again by another process (${method}) is on its thread and its service, forked no more`, async t => {
  const { host, first } = await onService(t);
  await ended(first.prompt('one')); await first.stop();
  const again = await host.start(two(host)), from = host.threads().length, { result } = await again.load(SESSION, method);
  assert.equal(current(result), ALPHA);
  const [forked, opened] = host.moves();
  assert.deepEqual([opened.method, opened.params.threadId, opened.params.modelProvider], ['thread/resume', `${SESSION}-fork-1`, GATEWAY]);
  assert.deepEqual(opened.params.config, forked.params.config, 'configured as codex-acp configures the service');
  await again.set(ALPHA); await ended(again.prompt('two'));
  assert.equal(host.threads().length, from + 1);
  assert.deepEqual([host.turns().at(-1).threadId, host.turns().at(-1).model], [`${SESSION}-fork-1`, 'fake/alpha']);
  await again.set('fake'); await ended(again.prompt('three')); await again.stop();
  const own = await host.start(two(host));
  assert.ok((await own.load(SESSION, method)).result);
  assert.deepEqual(asked(host.moves()).at(-1), ['thread/resume', `${SESSION}-fork-2`, 'openai']);
  await ended(own.prompt('four'));
  assert.deepEqual([host.moves().length, host.turns().at(-1).threadId], [4, `${SESSION}-fork-2`]);
});

test('a session whose service is gone opens, and its next turn goes on Codex\'s own model in a fork, or on another service on the thread it has', async t => {
  for (const [name, env, model, want] of [['own', none, 'fake', ['thread/fork', `${SESSION}-fork-1`, 'openai']],
    ['other', host => ({ ...two(host), CODA_PLUGIN_SETTINGS: JSON.stringify({ 'codex.modelProviders': ['other/responses'] }) }), BETA, ['thread/resume', `${SESSION}-fork-1`, GATEWAY]]]) {
    const { host, first } = await onService(t);
    await ended(first.prompt('one')); await first.stop();
    const again = await host.start(typeof env === 'function' ? env(host) : env), opened = await again.load(SESSION);
    assert.ok(opened.result, `${name}: ${JSON.stringify(opened.error)}`);
    assert.deepEqual(asked(host.moves()).at(-1), ['thread/resume', `${SESSION}-fork-1`, GATEWAY]);
    await again.set(model); await ended(again.prompt('two'));
    assert.deepEqual(asked(host.moves()).at(-1), want);
    assert.equal(host.turns().at(-1).model, name === 'own' ? 'fake' : 'fake/alpha');
  }
});

test('a session an older Codex moved to a service, with no file of it, opens and goes on, on Codex\'s own or on a service', async t => {
  for (const [model, want] of [['fake', ['thread/fork', SESSION, 'openai']], [ALPHA, ['thread/resume', SESSION, GATEWAY]]]) {
    const host = await serviceHost(t);
    bound(host, { [SESSION]: { provider: GATEWAY } }); writeFileSync(join(host.root, 'rollout.jsonl'), '');
    const entry = await host.start(two(host)), opened = await entry.load(SESSION);
    assert.ok(opened.result, JSON.stringify(opened.error));
    assert.equal(existsSync(join(host.state, 'threads')), false, 'opening it moves nothing');
    await entry.set(model); await ended(entry.prompt('one'));
    assert.deepEqual(asked(host.moves()).at(-1), want);
    assert.equal(kept(host).provider, model === 'fake' ? 'openai' : GATEWAY);
    await ended(entry.prompt('two'));
    assert.equal(host.moves().length, 3, 'refused once, opened, moved');
  }
});

test('a session whose file is lost or broken opens again on the thread it had, taken out of the archive', async t => {
  for (const lose of [file => rmSync(file), file => writeFileSync(file, '{"thread":')]) {
    const { host, first } = await onService(t);
    await ended(first.prompt('one')); await first.stop();
    lose(join(host.state, 'threads', `${SESSION}.json`));
    const again = await host.start(two(host));
    assert.ok((await again.load(SESSION)).result);
    assert.deepEqual(asked(host.threads()).slice(-3), [['thread/resume', SESSION, 'openai'], ['thread/unarchive', SESSION], ['thread/resume', SESSION, 'openai']]);
    await ended(again.prompt('two'));
    assert.equal(host.turns().at(-1).threadId, SESSION);
  }
});

test('a move that fails after the fork goes on from it the next time, and one that cannot be kept leaves the session where it was', async t => {
  // The models asked of the app-server started again, once the thread is forked.
  const { host, first } = await onService(t, { FAKE_CODEX_FAIL_ONCE: 'model/list#2' });
  assert.match((await first.prompt('one')).error?.message ?? '', /Failed to resume 1 session/);
  assert.equal(host.turns().length, 0);
  await ended(first.prompt('again'));
  assert.deepEqual(asked(host.moves()), [['thread/fork', SESSION, GATEWAY], ['thread/resume', `${SESSION}-fork-1`, GATEWAY]]);
  assert.deepEqual(host.turns().map(turn => turn.threadId), [`${SESSION}-fork-1`]);

  const full = await onService(t), directory = join(full.host.state, 'threads');
  writeFileSync(directory, '');
  assert.ok((await full.first.prompt('one')).error);
  assert.deepEqual(asked(full.host.threads()).slice(-2), [['thread/fork', SESSION, GATEWAY], ['thread/archive', `${SESSION}-fork-1`]], 'the fork nobody knows of is not left in the list');
  assert.match(full.first.logged, /没能把会话换到新线程/);
  rmSync(directory);
  await ended(full.first.prompt('again'));
  assert.deepEqual(full.host.turns().map(turn => turn.threadId), [`${SESSION}-fork-2`]);
});

test('plan mode goes with the session to the fork, which starts without it, and where it cannot the session stays where it was', async t => {
  const settings = host => host.threads().filter(({ method }) => method === 'thread/settings/update').map(({ params }) => [params.threadId, params.collaborationMode.mode, params.collaborationMode.settings.model]);
  const { host, first } = await onService(t, { FAKE_CODEX_FAIL_ONCE: 'thread/settings/update#2' });
  await first.set('fake'); await ended(first.prompt('/plan')); await first.set(ALPHA);
  assert.match((await first.prompt('one')).error?.message ?? '', /Failed to resume 1 session/);
  assert.match(first.logged, /没能把会话换到新线程：thread\/settings\/update failed/);
  assert.deepEqual(asked(host.threads()).at(-1), ['thread/archive', `${SESSION}-fork-1`]);
  await ended(first.prompt('again'));
  assert.deepEqual(settings(host).map(([thread, mode]) => [thread, mode]), [[SESSION, 'plan'], [`${SESSION}-fork-1`, 'plan'], [`${SESSION}-fork-2`, 'plan']]);
  assert.deepEqual(host.turns().map(turn => turn.threadId), [`${SESSION}-fork-2`]);

  const other = await onService(t);
  await ended(other.first.prompt('one'));
  assert.deepEqual(settings(other.host), [], 'nothing more is asked for a session whose mode was never set');
});

test('an app-server that ends while the session moves leaves it to be opened where it is by then, its input not given', async t => {
  for (const [method, thread] of [['thread/fork', SESSION], ['thread/archive', `${SESSION}-fork-1`]]) {
    const { host, first } = await onService(t, { FAKE_CODEX_DIE_ON: method });
    const failed = await first.prompt('one');
    assert.equal(failed.error?.data?._meta?.coda?.failure?.kind, 'session_ended', method);
    await first.ended;
    assert.equal(host.turns().length, 0);
    const again = await host.start(two(host));
    assert.ok((await again.load(SESSION)).result, method);
    assert.equal(host.moves().at(-1).params.threadId, thread);
    await again.set(ALPHA); await ended(again.prompt('one'));
    assert.equal(host.turns().length, 1);
    assert.equal(host.turns()[0].threadId, `${SESSION}-fork-1`);
  }
});

test('on a fork, a command\'s approval, a subagent, a compaction, a sleep steered, a command in the background and its stop are the session\'s', async t => {
  const { host, first } = await onService(t);
  await ended(first.prompt('one'));
  const thread = `${SESSION}-fork-1`, from = first.out.length;
  const heard = async (what, find) => { for (let i = 0; i < 1000; i++) { const found = first.out.slice(from).find(find); if (found) return found; await delay(5); } throw new Error(`没等到${what}`); };
  const approved = first.prompt('command-approval'), permission = await heard('权限询问', m => m.method === 'session/request_permission');
  assert.equal(permission.params.sessionId, SESSION);
  first.write({ id: permission.id, result: { outcome: { outcome: 'selected', optionId: permission.params.options[0].optionId } } });
  await ended(approved);
  assert.match(JSON.stringify(host.read('answers.ndjson').at(-1)), /accept/);
  await ended(first.prompt('run a subagent'));
  assert.ok(await heard('子 Agent', m => m.method === '_coda/wait' && m.params.kind === 'subagent' && m.params.sessionId === SESSION));
  await ended(first.prompt('compaction'));
  assert.ok(await heard('压缩', m => m.params?.update?.sessionUpdate === 'compaction_update' && m.params.update.status === 'completed' && m.params.sessionId === SESSION));
  const sleeping = first.prompt('clock.sleep hold');
  await heard('等待', m => m.method === '_coda/wait' && m.params.waitId?.startsWith('sleep:'));
  assert.equal((await first.request('_session/steering', { sessionId: SESSION, prompt: [{ type: 'text', text: 'go on' }] })).result.outcome, 'injected');
  await ended(sleeping);
  assert.equal(host.read('steers.ndjson').at(-1).threadId, thread);
  await ended(first.prompt('background'));
  const task = await heard('后台命令', m => m.method === '_coda/wait' && m.params.title === 'sleep 100');
  assert.ok((await first.request('_coda/wait/stop', { sessionId: SESSION, waitId: task.params.waitId })).result);
  const held = first.prompt('clock.sleep hold');
  await delay(50);
  first.cancel();
  assert.equal((await held).result.stopReason, 'cancelled');
  assert.deepEqual([...new Set(first.out.slice(from).map(m => m.params?.sessionId).filter(Boolean))].sort(), ['fake-child', SESSION]);
});

for (const anew of [false, true]) test(`a turn says only what it used, whichever provider it moved to, where the count of a fork ${anew ? 'begins again' : 'goes on from its thread\'s'}`, async t => {
  const env = { FAKE_CODEX_TOKENS: '3', ...(anew && { FAKE_CODEX_FORK_TOKENS: 'anew' }) }, { host, first } = await onService(t, env);
  // The first count told of a thread not seen before is taken by its last response: what the fixture tells of each of the three.
  const calls = { totalTokens: 90, inputTokens: 45, cachedReadTokens: 15, cachedWriteTokens: 0, outputTokens: 30, thoughtTokens: 6 };
  const used = async (entry, model, text) => { await entry.set(model); return (await entry.prompt(text)).result.usage; };
  await first.set('fake');
  for (const model of ['fake', ALPHA, ALPHA, BETA, 'fake', 'fake', ALPHA]) assert.deepEqual(await used(first, model, `on ${model}`), calls, model);
  await first.stop();
  const again = await host.start({ ...two(host), ...env });
  await again.load(SESSION);
  for (const model of [ALPHA, 'fake', BETA]) assert.deepEqual(await used(again, model, `again on ${model}`), calls, model);
});

test('a count after the session moved is taken anew, though it is above the one before, and a response whose count never came is still told', () => {
  const counted = new SessionUsage({ now: () => 0 }), count = (total, last) => counted.notice({ method: 'thread/tokenUsage/updated', params: { threadId: 's', turnId: 't', tokenUsage: { total: { inputTokens: total }, last: { inputTokens: last } } } });
  const taken = () => counted.take('s', { model: 'm' }, 'm')?.inputTokens ?? 0;
  counted.notice({ method: 'turn/started', params: { turn: { id: 't' } } });
  count(100, 100); assert.equal(taken(), 100);
  counted.notice({ method: 'rawResponse/completed', params: { threadId: 's', turnId: 't', usage: { inputTokens: 7 } } });
  counted.moved('s');
  assert.equal(taken(), 7);
  count(500, 500); assert.equal(taken(), 500, 'not the 400 above the thread it left');
  count(520, 20); assert.equal(taken(), 20);
});

test('the connection names the thread to Codex and the session to codex-acp, and passes everything else through as it is', async t => {
  const state = mkdtempSync(join(tmpdir(), 'coda-codex-threads-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  mkdirSync(join(state, 'threads')); writeFileSync(join(state, 'threads', 's.json'), JSON.stringify({ thread: 'f', provider: 'openai', service: null }));
  const sent = [], handlers = {}, usage = { moved() {} };
  const connection = { async sendRequest(...args) { sent.push(args); return args[0] === 'review/start' ? { turn: { id: 't' }, reviewThreadId: 'f' } : args[0] === 'thread/goal/get' ? { goal: { threadId: 'f' } } : { thread: { id: args[1]?.threadId }, modelProvider: 'openai' }; },
    onUnhandledNotification(handler) { handlers.any = handler; }, onNotification(method, handler) { handlers[method] = handler; }, onRequest(method, handler) { handlers[handler ? method : '*'] = handler ?? method; } };
  const threads = new CodexThreads({ state, services: { services: [], moving: null }, usage }), codex = threads.connect(connection), heard = [];
  codex.onUnhandledNotification(message => heard.push(message));
  codex.onRequest('approve', params => params.threadId); codex.onRequest((method, params) => [method, params.threadId]); codex.onNotification('login', params => heard.push(params));
  const untouched = { method: 'item/completed', params: { threadId: 'f', item: { senderThreadId: 'f' } } };
  handlers.any(untouched); assert.deepEqual(heard.pop(), untouched, 'of a thread of no session open');
  const opened = await codex.sendRequest('thread/resume', { threadId: 's', modelProvider: 'openai', config: { a: 1 } });
  assert.deepEqual([opened.thread.id, sent.pop()], ['s', ['thread/resume', { threadId: 'f', modelProvider: 'openai', config: { a: 1 } }]]);
  for (const method of ['turn/start', 'turn/steer', 'turn/interrupt', 'thread/compact/start', 'thread/settings/update', 'thread/name/set', 'thread/turns/list', 'thread/backgroundTerminals/list', 'thread/unsubscribe']) {
    await codex.sendRequest(method, { threadId: 's', text: 's' });
    assert.deepEqual(sent.pop(), [method, { threadId: 'f', text: 's' }]);
  }
  assert.equal((await codex.sendRequest('review/start', { threadId: 's' })).reviewThreadId, 's');
  assert.equal((await codex.sendRequest('thread/goal/get', { threadId: 's' })).goal.threadId, 's');
  await codex.sendRequest('account/logout'); assert.deepEqual(sent.pop(), ['account/logout']);
  handlers.any({ method: 'item/completed', params: { threadId: 'f', turnId: 't', item: { type: 'collabAgentToolCall', text: 'f', senderThreadId: 'f', receiverThreadIds: ['c', 'f'], agentsStates: { c: 1, f: 2 } } } });
  assert.deepEqual(heard.pop(), { method: 'item/completed', params: { threadId: 's', turnId: 't', item: { type: 'collabAgentToolCall', text: 'f', senderThreadId: 's', receiverThreadIds: ['c', 's'], agentsStates: { c: 1, s: 2 } } } });
  handlers.any({ method: 'turn/started', params: { threadId: 'c' } }); assert.equal(heard.pop().params.threadId, 'c');
  handlers.any({ method: 'thread/archived', params: { threadId: 's' } }); assert.equal(heard.length, 0, 'of the thread left behind');
  assert.equal(handlers.approve({ threadId: 'f' }), 's'); assert.deepEqual(handlers['*']('ask', { threadId: 'f' }), ['ask', 's']);
  handlers.login({ name: 'x' }); assert.deepEqual(heard.pop(), { name: 'x' });
});

test('the patch applies to the locked codex-acp, and fails loudly once it changes', async () => {
  const bundle = await readFile(resolveFrom('codex', '@agentclientprotocol/codex-acp'), 'utf8'), moved = movedCodexThreads(bundle);
  assert.equal(moved.split('this.connection = codaThreads.connect(connection);').length, 2);
  const checked = spawnSync(process.execPath, ['--check', '--input-type=module'], { input: moved, encoding: 'utf8' });
  assert.equal(checked.status, 0, checked.stderr);
  assert.throws(() => movedCodexThreads(bundle.replace('this.connection.onUnhandledNotification((data) => {', 'this.connection.onUnhandledNotification((message) => {')), /no longer matches/);
});

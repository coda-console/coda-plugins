// From Coda's backend/test/claude-entry.test.mjs at ef1d2311, as plain node:test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { describeChange } from '../../../plugins/claude/agent/permissions.mjs';
import { OTHER } from '../../../plugins/claude/agent/questions.mjs';
import { nextRun } from '../../../plugins/claude/agent/waits.mjs';
import { dropToken, sdkEnvironment, storeToken, storedLogin } from '../../../plugins/claude/agent/auth.mjs';
import { chosenServices, serviceSettings } from '../../../plugins/claude/agent/providers.mjs';
import { SessionTitle } from '../../../plugins/claude/agent/titles.mjs';
import { ToolCallCache } from '../../../plugins/claude/agent/tools.mjs';
import { accountHash } from '../../../plugins/claude/agent/limits.mjs';
import { KNOWN_TOOLS } from '../../../plugins/claude/agent/registry.mjs';
import { agentCapabilitiesProblem, agentMessageProblem, agentResultProblem, agentValueProblem } from '@coda-console/protocol/agent';
import { fixtureSdk, queries } from './fixture-sdk.mjs';
import { substituted } from '../substitute.mjs';

// The plugin's own copy of the ACP SDK (it installs its dependencies apart from the checker's): an error is its RequestError, as
// the session tests it, only when made by that copy.
const { RequestError } = await import(pathToFileURL(createRequire(new URL('../../../plugins/claude/package.json', import.meta.url)).resolve('@agentclientprotocol/sdk')));
// The Claude entry on its own (agents/claude/), Coda's side played here: what it is asked over ACP, and what it says.
const entry = fileURLToPath(new URL('../../../plugins/claude/agent/entry.mjs', import.meta.url));
const fixture = fileURLToPath(new URL('./fixture-sdk.mjs', import.meta.url));
async function until(fn) { for (let i = 0; i < 1000; i++) { const value = await fn(); if (value) return value; await delay(5); } throw new Error('Timed out'); }
// A failure the plugin reports, valid in the protocol's schema.
const marked = error => { assert.equal(agentValueProblem('failure.json', error.data._meta.coda.failure), null); return error.data._meta.coda.failure; };
async function setup(t, { env = {}, sdk = fixtureSdk(), ...options } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'coda-claude-entry-'));
  const out = [], answered = new Set();
  let inbox, next = 0;
  const session = new ClaudeSession({ sdk, env: { ...process.env, CODA_PLUGIN_STATE: cwd, ...env }, environment: value => ({ ...value }), ...options });
  session.connect({ readable: new ReadableStream({ start(controller) { inbox = controller; } }), writable: new WritableStream({ write(m) { out.push(m); } }) });
  t.after(async () => { await session.close(); await rm(cwd, { recursive: true, force: true }); });
  const send = message => inbox.enqueue({ jsonrpc: '2.0', ...message });
  const request = (method, params) => { const id = `coda-${++next}`; send({ id, method, params }); return until(() => out.find(m => m.id === id && !m.method)); };
  const c = { cwd, out, session, send, request,
    open: async (params = {}, clientCapabilities = {}) => {
      await request('initialize', { protocolVersion: 1, clientCapabilities });
      const opened = (await request('session/new', { cwd, mcpServers: [], ...params })).result;
      c.sessionId = opened.sessionId; c.query = queries.get(opened.sessionId);
      return opened;
    },
    prompt: text => request('session/prompt', { sessionId: c.sessionId, prompt: [{ type: 'text', text }] }),
    waits: () => out.filter(m => m.method === '_coda/wait').map(m => m.params),
    updates: (sessionId = c.sessionId) => out.filter(m => m.method === 'session/update' && m.params.sessionId === sessionId).map(m => m.params.update),
    said: (sessionId = c.sessionId) => c.updates(sessionId).filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.content.text),
    // What the SDK says, in its order, once what it has queued is through and all it brought is written.
    emit: async (...messages) => { for (const message of messages) c.query.emit(message); await c.query.stop(undefined); await request('_test/written'); },
    asked: method => until(() => out.findLast(m => m.method === method && m.id !== undefined && !answered.has(m.id))),
    answer: (id, result) => { answered.add(id); send({ id, result }); } };
  return c;
}
const system = (subtype, fields = {}) => ({ type: 'system', subtype, ...fields });
const wait = (c, waitId) => c.waits().filter(w => w.waitId === waitId).map(({ sessionId: _, ...w }) => w);

test('borrowed Claude uses only the trusted workspace MCP and denies native tools', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'coda-claude-borrowed-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const server = { type: 'http', url: 'http://127.0.0.1:9/internal' };
  const c = await setup(t, { borrowed: { directory, server }, env: { CODA_TOKEN: 'fixture', CLAUDE_CODE_SHELL: '/wrong' } });
  await c.open({ cwd: '/not-on-this-machine', mcpServers: [{ name: 'borrower', command: '/untrusted' }], additionalDirectories: ['/untrusted'],
    _meta: { coda: { friendMcpNames: ['workspace', 'coda'] } } });
  const options = c.query.options;
  assert.equal(options.cwd, await import('node:fs/promises').then(fs => fs.realpath(join(directory, 'claude-private/workspace'))));
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.env.CODA_TOKEN, undefined);
  assert.equal(options.env.CLAUDE_CODE_SHELL, undefined);
  assert.equal(options.extraArgs['strict-mcp-config'], null);
  assert.deepEqual(JSON.parse(readFileSync(options.extraArgs['mcp-config'], 'utf8')), { mcpServers: {
    controller: { ...server, timeout: 660_000 }, coda: { ...server, url: server.url + '/coda', timeout: 660_000 } } });
  assert.equal((await options.canUseTool('Bash', {}, {})).behavior, 'deny');
  assert.equal((await options.canUseTool('mcp__controller__workspace__bash', {}, {})).behavior, 'allow');
  for (const name of ['read_file', 'write_file', 'bash', 'bash_output', 'bash_stop']) {
    assert.equal((await options.canUseTool(`mcp__controller__workspace__${name}`, {}, {})).behavior, 'allow');
    assert.ok(options.allowedTools.includes(`mcp__controller__workspace__${name}`));
  }
  assert.equal((await options.canUseTool('mcp__controller__remote_exec', {}, {})).behavior, 'deny');
  assert.equal((await options.canUseTool('mcp__controller__bash', {}, {})).behavior, 'deny');
  assert.equal(options.allowedTools.includes('mcp__controller__*'), false);
  assert.equal((await options.canUseTool('mcp__coda__workflow_run', {}, {})).behavior, 'allow');
  assert.equal((await options.canUseTool('mcp__other__workspace__bash', {}, {})).behavior, 'deny');
  const mode = await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'mode', value: 'bypassPermissions' });
  assert.match(mode.error.message, /主控批准/);
});

test('borrowed Claude rejects a model probe when the native SDK reports no login', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'coda-claude-no-login-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sdk = fixtureSdk(), start = sdk.query;
  sdk.query = args => {
    const query = start(args), initial = query.initializationResult.bind(query);
    query.initializationResult = async () => ({ ...await initial(), account: { apiProvider: 'firstParty', tokenSource: 'none' } });
    return query;
  };
  const c = await setup(t, { sdk, borrowed: { directory, server: { type: 'http', url: 'http://127.0.0.1:9/internal' } } });
  await c.request('initialize', { protocolVersion: 1 });
  const response = await c.request('session/new', { cwd: '/not-on-this-machine', mcpServers: [] });
  assert.match(response.error?.message ?? '', /出借机 Claude 尚未登录/);
});

test('SDK sessions identify as Coda even when their parent supplies another entrypoint', async t => {
  for (const inherited of [undefined, 'sdk-ts', 'sdk-cli', 'another-client']) {
    await t.test(inherited ?? 'unset', async t => {
      const c = await setup(t, { env: { CLAUDE_CODE_ENTRYPOINT: inherited } });
      await c.open();
      assert.equal(c.query.options.env.CLAUDE_CODE_ENTRYPOINT, 'coda');
      assert.equal(c.query.options.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, '1');
      assert.equal(c.session.env.CLAUDE_CODE_ENTRYPOINT, inherited, 'the parent environment stays unchanged');
    });
  }
});

test('Claude Code\'s temp root follows CODA_SESSION_TMP, and is left alone when the backend gives none', async t => {
  await t.test('given', async t => {
    const c = await setup(t, { env: { CODA_SESSION_TMP: '/coda/session-tmp' } });
    await c.open();
    assert.equal(c.query.options.env.CLAUDE_CODE_TMPDIR, '/coda/session-tmp');
  });
  await t.test('not given', async t => {
    const c = await setup(t, { env: { CODA_SESSION_TMP: undefined, CLAUDE_CODE_TMPDIR: undefined } });
    await c.open();
    assert.equal(c.query.options.env.CLAUDE_CODE_TMPDIR, undefined);
  });
  await t.test('the query of a chosen service\'s model has it too', async t => {
    const service = await modelService(t);
    const c = await setup(t, { env: { ...service.env, CODA_SESSION_TMP: '/coda/session-tmp' } });
    await c.open();
    await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'magpie/anthropic/fake/alpha' });
    await c.prompt('hello');
    assert.equal(queries.get(c.sessionId).options.model, 'fake/alpha');
    assert.equal(queries.get(c.sessionId).options.env.CLAUDE_CODE_TMPDIR, '/coda/session-tmp');
  });
});

test('session/new lists the concrete models the SDK resolves its rows to, and settings go to the SDK as chosen', async t => {
  const c = await setup(t);
  const init = (await c.request('initialize', { protocolVersion: 1, clientCapabilities: {} })).result;
  assert.deepEqual(init.agentCapabilities, { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { additionalDirectories: {}, systemPrompt: {} }, _meta: { coda: { waits: {}, compact: {}, sessionState: {} } } });
  assert.equal(agentCapabilitiesProblem(init.agentCapabilities._meta), null);
  // It takes a message into the turn going (docs/agent-protocol.md「插话」).
  assert.deepEqual(init._meta, { steering: { supported: true } });
  // The SDK it runs, by its own package version.
  assert.deepEqual(init.agentInfo, { name: 'claude-agent-sdk', version: JSON.parse(readFileSync(new URL('../../../plugins/claude/node_modules/@anthropic-ai/claude-agent-sdk/package.json', import.meta.url), 'utf8')).version });
  const opened = (await c.request('session/new', { cwd: c.cwd, mcpServers: [{ name: 'coda', command: 'node', args: ['shim.mjs'], env: [] }] })).result;
  c.sessionId = opened.sessionId; c.query = queries.get(opened.sessionId);
  const option = id => opened.configOptions.find(o => o.id === id);
  // An alias and the model it resolves to are one model, under the ID it runs as; a context variant is another.
  assert.deepEqual(option('model').options, [
    { value: 'fixture-model-v1', name: 'Fixture model (fixture-model-v1)', _meta: { coda: { shortName: 'Fixture model' } } }, { value: 'other-model', name: 'Other model (other-model)', _meta: { coda: { shortName: 'Other model' } } },
    { value: 'fixture-model-v1[1m]', name: 'Fixture long context (fixture-model-v1[1m])', _meta: { coda: { shortName: 'Fixture long context [1m]' } } }, { value: 'claude-custom-1', name: 'Custom (claude-custom-1)', _meta: { coda: { shortName: 'Custom' } } }]);
  assert.deepEqual([option('model').category, option('model').currentValue], ['model', 'fixture-model-v1']);
  // Until one is chosen the model has its own, the choice marked as the agent's default.
  assert.deepEqual([option('effort').category, option('effort').currentValue, option('effort').options.map(o => o.value)], ['thought_level', 'default', ['default', 'low', 'high']]);
  assert.deepEqual(option('effort').options[0]._meta, { coda: { default: true } });
  assert.deepEqual([option('mode').category, option('mode').currentValue], ['mode', 'default']);
  assert.equal(c.query.options.permissionMode, 'default');
  assert.equal(c.query.options.allowDangerouslySkipPermissions, true);
  assert.equal(c.query.options.mcpServers, undefined, 'the servers are not in the SDK\'s options, which would put them in the command line');
  assert.deepEqual(JSON.parse(readFileSync(c.query.options.extraArgs['mcp-config'], 'utf8')), { mcpServers: { coda: { command: 'node', args: ['shim.mjs'] } } });
  assert.equal(c.query.options.sessionId, c.sessionId);
  assert.deepEqual(c.query.options.disallowedTools, ['SendToProjectContext']);
  assert.equal(c.query.options.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
  assert.deepEqual(c.query.options.systemPrompt, { type: 'preset', preset: 'claude_code' });
  assert.deepEqual(c.query.options.settings, { crossSessionInbound: 'refuse', autoMemoryEnabled: false, autoDreamEnabled: false });
  assert.equal(c.query.options.env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS, '1');
  const set = (configId, value) => c.request('session/set_config_option', { sessionId: c.sessionId, configId, value });
  const changed = (await set('model', 'fixture-model-v1[1m]')).result.configOptions;
  assert.equal(c.query.model, 'fixture-model-v1[1m]');
  assert.deepEqual(changed.find(o => o.id === 'effort').options.map(o => o.value), ['default', 'high']);
  assert.equal((await set('effort', 'low')).error.code, -32602, 'an effort the model does not have');
  await set('effort', 'high'); assert.equal(c.query.effort, 'high');
  const back = (await set('effort', 'default')).result.configOptions;
  assert.deepEqual([c.query.effort, back.find(o => o.id === 'effort').currentValue], [null, 'default'], 'back to the model\'s own');
  await set('effort', 'high');
  await set('mode', 'plan'); assert.equal(c.query.mode, 'plan');
  assert.equal((await set('model', 'fixture-alias')).error.code, -32602, 'an alias is not a model');
  const full = (await set('mode', 'bypassPermissions')).result.configOptions;
  assert.equal(c.query.mode, 'bypassPermissions');
  assert.equal(full.find(o => o.id === 'mode').currentValue, 'bypassPermissions');
  await set('mode', 'default'); assert.equal(c.query.mode, 'default');
  assert.equal((await set('mode', 'unknown')).error.code, -32602);
  // The init of a turn says what runs: the variant chosen is kept for the model it is of.
  await c.prompt('hello');
  assert.equal(c.updates().findLast(u => u.sessionUpdate === 'config_option_update').configOptions.find(o => o.id === 'model').currentValue, 'fixture-model-v1[1m]');
  assert.deepEqual(c.updates().findLast(u => u.sessionUpdate === 'available_commands_update').availableCommands, [{ name: 'fixture', description: 'Fixture command' }]);
  assert.equal((await c.request('session/new', { cwd: c.cwd, mcpServers: [] })).error.code, -32600, 'one session a process');
});

test('Ultracode is a switch where the model can run it, and a change of effort keeps it on', async t => {
  const c = await setup(t);
  const opened = await c.open(), query = queries.get(c.sessionId);
  const ultracode = options => options.find(o => o.id === 'ultracode');
  assert.deepEqual(ultracode(opened.configOptions), { id: 'ultracode', name: 'Ultracode', description: '每个任务都用工作流派多个子 Agent 完成，用量明显更大',
    category: 'model_config', type: 'boolean', currentValue: false });
  const set = (configId, value) => c.request('session/set_config_option', { sessionId: c.sessionId, configId, value, ...(typeof value === 'boolean' ? { type: 'boolean' } : {}) });
  assert.equal(ultracode((await set('ultracode', true)).result.configOptions).currentValue, true);
  assert.deepEqual([query.flags.at(-1), query.ultracode], [{ ultracode: true }, true]);
  assert.equal((await set('ultracode', 'on')).error.code, -32602);
  const effort = (await set('effort', 'high')).result.configOptions;
  assert.deepEqual([query.flags.at(-1), query.ultracode, ultracode(effort).currentValue], [{ effortLevel: 'high', ultracode: true }, true, true]);
  await set('ultracode', false);
  assert.deepEqual([query.flags.at(-1), query.ultracode], [{ ultracode: false }, false]);
  await set('ultracode', true);
  // A model that cannot run it has no switch, and none to set.
  assert.equal(ultracode((await set('model', 'other-model')).result.configOptions), undefined);
  assert.equal((await set('ultracode', true)).error.code, -32602);
  assert.equal(ultracode((await set('model', 'fixture-model-v1')).result.configOptions).currentValue, true, 'as the SDK says it applies');
});

test('Coda\'s session instructions follow Claude Code\'s system prompt, on a new session and a loaded one; other modes are refused', async t => {
  const systemPrompt = text => ({ mode: 'append', content: [{ type: 'text', text }] });
  const c = await setup(t);
  await c.open({ systemPrompt: systemPrompt('# Coda client\n\nReplies are shown in Coda.') });
  assert.deepEqual(c.query.options.systemPrompt, { type: 'preset', preset: 'claude_code', append: '# Coda client\n\nReplies are shown in Coda.' });
  await c.prompt('one');
  const again = await setup(t);
  await again.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert.ok((await again.request('session/load', { sessionId: c.sessionId, cwd: c.cwd, mcpServers: [], systemPrompt: systemPrompt('newer') })).result);
  assert.deepEqual(queries.get(c.sessionId).options.systemPrompt, { type: 'preset', preset: 'claude_code', append: 'newer' });
  const refused = await setup(t);
  await refused.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert.equal((await refused.request('session/new', { cwd: c.cwd, mcpServers: [], systemPrompt: { mode: 'override', content: [{ type: 'text', text: 'x' }] } })).error.code, -32602);
  assert.equal((await refused.request('session/new', { cwd: c.cwd, mcpServers: [], systemPrompt: { mode: 'append', content: [{ type: 'image', data: '', mimeType: 'image/png' }] } })).error.code, -32602);
  // Refused before anything started: the process still opens its one session.
  assert.ok((await refused.request('session/new', { cwd: c.cwd, mcpServers: [] })).result.sessionId);
});

test('session/load resumes the native session it names, and one that is not there is not found', async t => {
  const c = await setup(t), first = await c.open();
  await c.prompt('one');
  const other = await setup(t);
  await other.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert.equal((await other.request('session/load', { sessionId: '00000000-0000-4000-8000-000000000000', cwd: c.cwd, mcpServers: [] })).error.code, -32002);
  const again = await setup(t, { env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-cli', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0' } });
  await again.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const loaded = (await again.request('session/load', { sessionId: first.sessionId, cwd: c.cwd, mcpServers: [] })).result;
  assert.ok(loaded.configOptions.length);
  assert.equal(queries.get(first.sessionId).options.resume, first.sessionId);
  assert.equal(queries.get(first.sessionId).options.env.CLAUDE_CODE_ENTRYPOINT, 'coda');
  again.sessionId = first.sessionId; again.query = queries.get(first.sessionId);
  assert.equal(again.query.options.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1');
  assert.equal(again.query.options.settings.autoMemoryEnabled, false);
  assert.equal(again.query.options.settings.autoDreamEnabled, false);
  assert.deepEqual(again.query.options.disallowedTools, ['SendToProjectContext']);
  await again.prompt('history');
  assert.deepEqual(again.said(), ['one|history']);
});

test('a prompt is answered by the result that names its input: ended, cancelled, or failed with what went wrong', async t => {
  const c = await setup(t); await c.open();
  assert.deepEqual((await c.prompt('hello')).result, { stopReason: 'end_turn' });
  // With it, what is known of the main thread's cache (compaction.mjs).
  const { _meta, ...usage } = c.updates().find(u => u.sessionUpdate === 'usage_update');
  assert.deepEqual(usage, { sessionUpdate: 'usage_update', used: 10, size: 1000, cost: { amount: 0, currency: 'USD' } });
  assert.deepEqual(Object.keys(_meta.coda), ['lastRequestAt', 'contextTokens']);
  const held = c.prompt('hold');
  await until(() => c.said().includes('holding'));
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } });
  assert.deepEqual((await held).result, { stopReason: 'cancelled' });
  // A result of another input, or of none, does not answer this one; a failure that names no input fails every prompt.
  const pending = c.prompt('delayed');
  await until(() => c.query.inputId);
  await c.emit({ type: 'result', subtype: 'success', is_error: false, user_message_uuid: 'another' });
  await c.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['认证失败'] });
  const failed = await pending;
  assert.deepEqual([failed.error.code, failed.error.message], [-32603, '认证失败']);
});

test('context usage is the last main-thread request, not the sum of a turn or a subagent\'s usage', async t => {
  const c = await setup(t); await c.open();
  const pending = c.prompt('manual'); await until(() => c.query.inputId);
  const last = { id: 'last-request', usage: { input_tokens: 2, cache_read_input_tokens: 80000, cache_creation_input_tokens: 3503 },
    content: [{ type: 'text', text: 'done' }] };
  await c.emit(
    { type: 'assistant', message: { id: 'first-request', usage: { input_tokens: 10, cache_read_input_tokens: 900000 }, content: [] } },
    { type: 'assistant', message: last },
    // One request can arrive in several content blocks; it still occupies the same window.
    { type: 'assistant', message: { ...last, content: [] } },
    system('task_started', { task_id: 'child-1', tool_use_id: 'child-tool', task_type: 'local_agent', description: 'child' }),
    { type: 'assistant', parent_tool_use_id: 'child-tool', message: { id: 'child-request', usage: { input_tokens: 500000 }, content: [{ type: 'text', text: 'child done' }] } },
    { type: 'result', subtype: 'success', is_error: false, user_message_uuid: c.query.inputId,
      usage: { input_tokens: 128, cache_read_input_tokens: 2000000, cache_creation_input_tokens: 835252 },
      modelUsage: { 'fixture-model': { contextWindow: 1000000 } }, total_cost_usd: 12.5 });
  assert.deepEqual((await pending).result, { stopReason: 'end_turn' });
  assert.deepEqual(c.said('child-tool'), ['child done'], 'the child response was processed in its own session');
  const { _meta, ...usage } = c.updates().findLast(u => u.sessionUpdate === 'usage_update');
  assert.deepEqual(usage, { sessionUpdate: 'usage_update', used: 83505, size: 1000000, cost: { amount: 12.5, currency: 'USD' } });
  assert.equal(_meta.coda.contextTokens, usage.used);
});

test('without a measured context, a result does not turn cumulative input into a window measurement', async t => {
  const c = await setup(t); await c.open();
  const pending = c.prompt('manual'); await until(() => c.query.inputId);
  await c.emit({ type: 'result', subtype: 'success', is_error: false, user_message_uuid: c.query.inputId,
    usage: { input_tokens: 2000000 }, modelUsage: { 'fixture-model': { contextWindow: 1000000 } } });
  await pending;
  const usage = c.updates().findLast(u => u.sessionUpdate === 'usage_update');
  assert.deepEqual([usage.used, usage.size], [0, 0], 'no usable window until the main thread reports its context');
});

test('streamed text is said as it streams, and the complete message adds only what did not stream', async t => {
  const c = await setup(t); await c.open();
  const streaming = c.prompt('stream');
  await until(() => c.said().join('') === 'first second');
  await writeFile(join(c.cwd, '.finish-stream'), '');
  await streaming;
  assert.deepEqual(c.said(), ['first ', 'second']);
  const ids = new Set(c.updates().filter(u => u.sessionUpdate === 'agent_message_chunk').map(u => u.messageId));
  assert.equal(ids.size, 1, 'one message');
  // A thought, a tool and its result, with the text of the message that called it.
  await c.emit({ type: 'assistant', message: { id: 'm2', content: [{ type: 'thinking', thinking: '想一下' }] } },
    { type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: '/x' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read-1', content: [{ type: 'text', text: '内容' }] }] }, tool_use_result: { file: '/x' } },
    // A result for a call it never said is nobody's.
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'unknown', content: 'x' }] } });
  assert.deepEqual(c.updates().slice(-3), [
    { sessionUpdate: 'agent_thought_chunk', messageId: 'm2', content: { type: 'text', text: '想一下' } },
    { sessionUpdate: 'tool_call', toolCallId: 'read-1', title: '读取 /x', kind: 'read', locations: [{ path: '/x' }], rawInput: { file_path: '/x' }, status: 'in_progress' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'read-1', status: 'completed', rawOutput: { file: '/x' }, content: [{ type: 'content', content: { type: 'text', text: '内容' } }] }]);
});

test('tool result updates retain each call\'s diffs with its output, including failed edits', async t => {
  const c = await setup(t); await c.open();
  const calls = [
    { type: 'tool_use', id: 'edit-ok', name: 'Edit', input: { file_path: '/x', old_string: 'old', new_string: 'new' } },
    { type: 'tool_use', id: 'write-failed', name: 'Write', input: { file_path: '/y', content: 'new file' } },
  ];
  await c.emit({ type: 'assistant', message: { id: 'edits', content: calls } },
    { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'write-failed', is_error: true, content: 'permission denied' },
      { type: 'tool_result', tool_use_id: 'edit-ok', content: 'saved' },
    ] } });
  for (const [i, call] of calls.entries()) {
    const [started, ended] = c.updates().filter(u => u.toolCallId === call.id);
    assert.equal(started.kind, 'edit');
    assert.equal(started.content[0].path, call.input.file_path);
    assert.equal(ended.status, i ? 'failed' : 'completed');
    assert.equal(ended.rawOutput, i ? 'permission denied' : 'saved');
    assert.deepEqual(ended.content, [...started.content, { type: 'content', content: { type: 'text', text: ended.rawOutput } }]);
  }
  await c.emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'edit-ok', content: 'duplicate' }] } });
  assert.deepEqual(c.updates().at(-1).content, [
    { type: 'diff', path: '/x', oldText: 'old', newText: 'new' },
    { type: 'content', content: { type: 'text', text: 'duplicate' } },
  ], 'a repeated result still carries the diff');
});

test('a successful write updates the preview from SDK output and repeated text results retain the actual diff', async t => {
  const c = await setup(t); await c.open();
  const rawInput = { file_path: '/x', content: 'a\nc\n' };
  const output = { type: 'update', filePath: '/x', originalFile: 'a\nb\n', content: 'a\nc\n', structuredPatch: [] };
  const result = { type: 'tool_result', tool_use_id: 'write-update', content: 'saved' };
  await c.emit({ type: 'assistant', message: { id: 'write', content: [{ type: 'tool_use', id: 'write-update', name: 'Write', input: rawInput }] } },
    { type: 'user', message: { content: [result] }, tool_use_result: output });
  const [started, ended] = c.updates().filter(u => u.toolCallId === 'write-update');
  assert.deepEqual(started.rawInput, rawInput);
  assert.equal(started.content[0].oldText, null, 'before the result only the input preview is known');
  assert.equal(ended.status, 'completed');
  assert.deepEqual(ended.rawOutput, output);
  const actual = { type: 'diff', path: '/x', oldText: 'a\nb\n', newText: 'a\nc\n' };
  assert.deepEqual(ended.content, [actual, { type: 'content', content: { type: 'text', text: 'saved' } }]);
  await c.emit({ type: 'user', message: { content: [{ ...result, content: 'saved again' }] } });
  assert.deepEqual(c.updates().at(-1).content, [actual, { type: 'content', content: { type: 'text', text: 'saved again' } }]);
});

test('an evicted tool result cannot overwrite the diff already sent to the client', async t => {
  const c = await setup(t); await c.open();
  c.session.tools = new ToolCallCache({ maxCompleted: 1 });
  for (const id of ['first', 'second']) {
    await c.emit({ type: 'assistant', message: { id, content: [{ type: 'tool_use', id, name: 'Write', input: { file_path: '/x', content: id } }] } },
      { type: 'user', tool_use_result: { type: 'update', filePath: '/x', originalFile: 'old', content: id, structuredPatch: [] },
        message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'saved' }] } });
  }
  const count = c.updates().length;
  await c.emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'first', content: 'late duplicate' }] } });
  assert.equal(c.updates().length, count);
  assert.deepEqual(c.updates().findLast(u => u.toolCallId === 'first').content[0], { type: 'diff', path: '/x', oldText: 'old', newText: 'first' });
});

const quotaReason = "You've hit your session limit · resets 1am (Asia/Singapore)";
const apiError = (error, reason, fields = {}) => ({ type: 'assistant', error, ...fields,
  message: { id: 'api-error', model: '<synthetic>', content: [{ type: 'text', text: reason }] } });

test('Claude quota failures reach ACP as quota_exhausted, retaining the reset time instead of an assistant reply', async t => {
  for (const variant of ['assistant', 'result-only', 'rejected-window', 'no-input-id']) await t.test(variant, async t => {
    const c = await setup(t); await c.open();
    const pending = c.prompt('manual'); await until(() => c.query.inputId);
    const reason = variant === 'rejected-window' ? 'Subscription window exhausted' : quotaReason;
    if (variant !== 'result-only') await c.emit(apiError('rate_limit', reason));
    if (variant === 'rejected-window') await c.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } });
    await c.emit({ type: 'result', subtype: 'success', is_error: true, result: reason,
      ...(variant === 'no-input-id' ? {} : { user_message_uuid: c.query.inputId }) });
    assert.deepEqual((await pending).error, { code: -32603, message: reason, data: { _meta: { coda: { failure: { kind: 'quota_exhausted' } } } } });
    assert.deepEqual(c.said(), []);
  });
});

test('the service failing reaches ACP as service_unavailable only with the final error, after Claude Code\'s own retries', async t => {
  for (const [variant, error, reason] of [['overloaded', 'overloaded', 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'],
    ['cloudflare', 'authentication_failed', 'Failed to authenticate. API Error: 403 Attention Required! | Cloudflare'],
    ['network', 'server_error', 'API Error: Connection dropped (ECONNRESET). A VPN, firewall, or security software can cause this. Check those or switch networks, then try again.']])
    await t.test(variant, async t => {
      const c = await setup(t); await c.open();
      let settled = false;
      const pending = c.prompt('manual').then(r => { settled = true; return r; }); await until(() => c.query.inputId);
      // Each retry of Claude Code's own is no failure of the prompt: Coda hears of one only once they are over.
      await c.emit(system('api_retry', { attempt: 1, max_retries: 2, retry_delay_ms: 500, error_status: 529, error }),
        system('api_retry', { attempt: 2, max_retries: 2, retry_delay_ms: 1000, error_status: 529, error }));
      assert.equal(settled, false);
      await c.emit(apiError(error, reason), { type: 'result', subtype: 'success', is_error: true, result: reason, user_message_uuid: c.query.inputId });
      assert.deepEqual((await pending).error, { code: -32603, message: reason, data: { _meta: { coda: { failure: { kind: 'service_unavailable', input: 'accepted' } } } } });
      assert.deepEqual(c.said(), []);
    });
});

test('a service failure of the session itself rejects the queued prompts as not_accepted, a quota one is unchanged', async t => {
  for (const [variant, reason, failure] of [['service', 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', { kind: 'service_unavailable', input: 'not_accepted' }],
    ['quota', quotaReason, { kind: 'quota_exhausted' }]])
    await t.test(variant, async t => {
      const c = await setup(t); await c.open();
      const pending = c.prompt('manual'); await until(() => c.query.inputId);
      await c.emit({ type: 'result', subtype: 'success', is_error: true, result: reason });
      assert.deepEqual((await pending).error, { code: -32603, message: reason, data: { _meta: { coda: { failure } } } });
    });
});

test('a quota failure says its reset as a time mark from the window last reported, also in a later turn and an autonomous one', async t => {
  const c = await setup(t); await c.open();
  const local = "You've hit your session limit · resets 5:10am (Australia/Sydney)", said = "You've hit your session limit · resets <t:2026-10-24T18:10:00.000Z>";
  const failed = () => [apiError('rate_limit', local), { type: 'result', subtype: 'success', is_error: true, result: local, user_message_uuid: c.query.inputId }];
  let pending = c.prompt('manual'); await until(() => c.query.inputId);
  await c.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Date.UTC(2026, 9, 24, 18, 10) / 1000 } }, ...failed());
  assert.equal((await pending).error.message, said);
  // Tried again: Claude Code reports no window that has not moved.
  const before = c.query.inputId; pending = c.prompt('manual'); await until(() => c.query.inputId !== before);
  await c.emit(...failed());
  assert.equal((await pending).error.message, said);
  await c.emit(system('task_started', { task_id: 'task', task_type: 'local_bash', is_backgrounded: true }), system('task_notification', { task_id: 'task', status: 'completed' }),
    system('init', { session_id: c.sessionId }), apiError('rate_limit', local), { type: 'result', subtype: 'success', is_error: true, result: local });
  assert.deepEqual(wait(c, 'turn-1').at(-1), { waitId: 'turn-1', state: 'failed', title: '额度不足', detail: said });
});

test('quota evidence belongs to its failed turn: normal prose, warnings, recovery, cancellation and child errors do not fail a prompt', async t => {
  for (const variant of ['prose', 'warning', 'recovered', 'cancelled', 'child']) await t.test(variant, async t => {
    const c = await setup(t); await c.open();
    const pending = c.prompt('manual'); await until(() => c.query.inputId);
    if (variant === 'prose') await c.emit(apiError(undefined, quotaReason));
    if (variant === 'warning') await c.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', utilization: 1 } });
    if (variant === 'child') await c.emit(apiError('rate_limit', quotaReason, { parent_tool_use_id: 'child' }));
    if (['recovered', 'cancelled'].includes(variant)) await c.emit(apiError('rate_limit', quotaReason),
      { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour' } });
    if (variant === 'recovered') await c.emit(apiError(undefined, 'Recovered'));
    await c.emit({ type: 'result', subtype: 'success', is_error: variant === 'cancelled', result: quotaReason,
      stop_reason: variant === 'cancelled' ? 'interrupt' : 'end_turn', user_message_uuid: c.query.inputId });
    assert.deepEqual((await pending).result, { stopReason: variant === 'cancelled' ? 'cancelled' : 'end_turn' });
    // Another failed turn must not inherit the earlier rejected window or API error.
    const before = c.query.inputId, next = c.prompt('manual'); await until(() => c.query.inputId !== before);
    await c.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['HTTP 429 Too Many Requests'], user_message_uuid: c.query.inputId });
    assert.equal((await next).error.data, undefined);
  });
});

test('a quota failure in an autonomous turn is a failed activity, and the successful task it handles stays successful', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'completed-task', task_type: 'local_bash', is_backgrounded: true }),
    system('task_notification', { task_id: 'completed-task', status: 'completed' }),
    system('init', { session_id: c.sessionId }), apiError('rate_limit', quotaReason),
    { type: 'result', subtype: 'success', is_error: true, result: quotaReason });
  assert.deepEqual(wait(c, 'completed-task').map(w => w.state), ['waiting', 'handling', 'done']);
  assert.deepEqual(wait(c, 'turn-1').map(w => w.state), ['handling', 'failed']);
  assert.deepEqual(wait(c, 'turn-1').at(-1), { waitId: 'turn-1', state: 'failed', title: '额度不足', detail: quotaReason });
  assert.deepEqual(c.said(), ['hello']);
  // A later autonomous turn starts with no quota failure carried over.
  await c.emit(system('init', { session_id: c.sessionId }), { type: 'assistant', message: { id: 'later', content: [{ type: 'text', text: '接着做' }] } },
    { type: 'result', subtype: 'success', is_error: false });
  assert.equal(wait(c, 'turn-2').at(-1).state, 'done');
});

test('quota failure keeps its classification while queued steering is dropped', async t => {
  const c = await setup(t); await c.open();
  const pending = c.prompt('hold'); await until(() => c.said().includes('holding'));
  await c.request('_session/steering', { sessionId: c.sessionId, prompt: [{ type: 'text', text: 'must not run' }] });
  await c.emit(apiError('rate_limit', quotaReason),
    { type: 'result', subtype: 'success', is_error: true, result: quotaReason, user_message_uuid: c.query.inputId });
  assert.equal((await pending).error.data._meta.coda.failure.kind, 'quota_exhausted');
  assert.ok(!c.query.entries.some(e => e.text === 'must not run'));
  assert.deepEqual((await c.prompt('after reset')).result, { stopReason: 'end_turn' });
});

test('a failed scheduled turn has a failure card while its recurring schedule remains waiting', async t => {
  const c = await setup(t); await c.open();
  await c.query.stop([{ id: 'cron', schedule: '0 9 1 1 *', recurring: true, prompt: 'check' }]);
  await c.emit(system('init', { session_id: c.sessionId }), { type: 'user', message: { role: 'user', content: 'check' }, origin: { kind: 'task-notification', subkind: 'scheduled-trigger' } },
    apiError('rate_limit', quotaReason),
    { type: 'result', subtype: 'success', is_error: true, result: quotaReason });
  assert.deepEqual(wait(c, 'cron').map(w => w.state), ['waiting', 'handling', 'waiting']);
  assert.deepEqual(wait(c, 'turn-1').at(-1), { waitId: 'turn-1', state: 'failed', title: '额度不足', detail: quotaReason });
});

test('a background command is waited on from its start; it ends as a turn takes in its end, or as the session goes idle', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('background');
  assert.deepEqual(wait(c, 'bg-1'), [{ waitId: 'bg-1', state: 'waiting', kind: 'task', title: '后台测试', stoppable: true, toolCallId: 'tool-bg' }]);
  // Where it writes, as its launch said.
  await c.emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-bg', content: 'Output is being written to: /tmp/tasks/bg-1.output' }] } });
  assert.deepEqual(wait(c, 'bg-1').at(-1), { waitId: 'bg-1', state: 'waiting', outputFile: '/tmp/tasks/bg-1.output' });
  // Ended with no turn going: it will wake Claude, so it is still waited on.
  await c.emit(system('task_notification', { task_id: 'bg-1', status: 'completed' }));
  assert.equal(wait(c, 'bg-1').at(-1).state, 'waiting');
  // Claude takes it up in a turn of its own: handled before anything said in it, and done when that turn ends.
  await c.emit(system('init', { session_id: c.sessionId, model: 'fixture-model-v1', permissionMode: 'default' }));
  await c.emit({ type: 'assistant', message: { id: 'woken', content: [{ type: 'text', text: '处理结果' }] } });
  const order = c.out.filter(m => m.method === '_coda/wait' || m.params?.update?.sessionUpdate === 'agent_message_chunk').slice(-2);
  assert.deepEqual(order.map(m => m.params.state ?? m.params.update.content.text), ['handling', '处理结果']);
  await c.emit({ type: 'result', subtype: 'success', is_error: false });
  assert.equal(wait(c, 'bg-1').at(-1).state, 'done');
  // One that ends while a turn goes is taken in by it, and ends at once.
  await c.prompt('background-second');
  const held = c.prompt('hold');
  await until(() => c.said().includes('holding'));
  await c.emit(system('task_notification', { task_id: 'bg-2', status: 'failed' }));
  assert.equal(wait(c, 'bg-2').at(-1).state, 'failed');
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } }); await held;
  // One that ends after the turn, before an idle: not woken for, it ends as the session says idle.
  await c.emit(system('task_started', { task_id: 'bg-3', task_type: 'local_bash', description: '三', is_backgrounded: true }),
    system('task_notification', { task_id: 'bg-3', status: 'killed' }));
  assert.equal(wait(c, 'bg-3').at(-1).state, 'waiting');
  await c.emit(system('session_state_changed', { state: 'idle' }));
  assert.equal(wait(c, 'bg-3').at(-1).state, 'cancelled');
  // What leaves the list of background tasks has ended; ambient ones are not waited on.
  await c.emit(system('background_tasks_changed', { tasks: [{ task_id: 'bg-4', task_type: 'local_bash' }, { task_id: 'watch', task_type: 'monitor', ambient: true }] }));
  assert.deepEqual(wait(c, 'watch'), []);
  await c.emit(system('session_state_changed', { state: 'running' }), system('background_tasks_changed', { tasks: [] }), system('session_state_changed', { state: 'idle' }));
  assert.equal(wait(c, 'bg-4').at(-1).state, 'done');
});

// A turn of Claude Code's own takes in a prompt Coda sent while it went (#222): what it handles ends before the prompt is answered.
test('a turn of Claude\'s own that takes in a prompt Coda sent meanwhile ends its own wait, and then answers the prompt once', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  const end = c.query.own(); await c.emit();
  const answered = c.prompt('运行结果'); await until(() => c.query.received.length === 2);
  await c.emit({ type: 'assistant', message: { id: 'own-said', content: [{ type: 'text', text: '看看结果' }] } });
  assert.equal(wait(c, 'turn-1').at(-1).state, 'handling');
  end(); await c.emit();
  const reply = await answered;
  assert.deepEqual(reply.result, { stopReason: 'end_turn' });
  assert.equal(c.out.filter(m => m.id === reply.id && !m.method).length, 1, 'answered once');
  const told = c.out.filter(m => (m.method === '_coda/wait' && m.params.waitId === 'turn-1') || m === reply);
  assert.deepEqual(told.map(m => m.params?.state ?? m.result.stopReason), ['handling', 'done', 'end_turn']);
  assert.ok(c.query.inbox.length === 0 && !c.session.waits.handling && !c.session.waits.unclaimed, 'nothing left open');
});

test('a background command a turn of Claude\'s own takes up ends with it, though that turn took in a prompt Coda sent meanwhile', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'bg-1', task_type: 'local_bash', description: '后台', is_backgrounded: true }),
    system('task_notification', { task_id: 'bg-1', status: 'completed' }));
  const end = c.query.own(); await c.emit();
  const answered = c.prompt('运行结果'); await until(() => c.query.received.length === 2);
  await c.emit({ type: 'assistant', message: { id: 'own-said', content: [{ type: 'text', text: '看看结果' }] } });
  assert.equal(wait(c, 'bg-1').at(-1).state, 'handling');
  end(); await c.emit();
  assert.deepEqual((await answered).result, { stopReason: 'end_turn' });
  assert.deepEqual(wait(c, 'bg-1').map(w => w.state), ['waiting', 'handling', 'done']);
  assert.ok(!c.session.waits.handling && !c.session.waits.unclaimed, 'nothing left open');
});

test('Coda stops a task through the SDK; the stop is confirmed by the task\'s own end', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('background');
  assert.deepEqual((await c.request('_coda/wait/stop', { sessionId: c.sessionId, waitId: 'bg-1' })).result, {});
  await until(() => wait(c, 'bg-1').some(w => w.state === 'cancelled'));
  assert.equal((await c.request('_coda/wait/stop', { sessionId: c.sessionId, waitId: 'bg-1' })).error.code, -32602, 'nothing left to stop');
  // One that ended and is yet to be taken in is not stopped again: it ends now, as it ended.
  await c.emit(system('task_started', { task_id: 'bg-2', task_type: 'local_bash', is_backgrounded: true }), system('task_notification', { task_id: 'bg-2', status: 'failed' }));
  assert.equal(wait(c, 'bg-2').at(-1).state, 'waiting');
  assert.deepEqual((await c.request('_coda/wait/stop', { sessionId: c.sessionId, waitId: 'bg-2' })).result, {});
  assert.equal(wait(c, 'bg-2').at(-1).state, 'failed');
});

test('a command in the foreground is its tool call, not a wait; put in the background, it is waited on', async t => {
  const c = await setup(t); await c.open();
  // A subagent in the background runs its commands while no turn goes: each ends with its call, none is left waited on.
  await c.emit(system('task_started', { task_id: 'agent-1', tool_use_id: 'agent-call', task_type: 'local_agent', description: '查', is_backgrounded: true }));
  for (const id of ['fg-1', 'fg-2'])
    await c.emit(system('task_started', { task_id: id, tool_use_id: `${id}-call`, task_type: 'local_bash', description: id, is_backgrounded: false, parent_task_id: 'agent-1' }),
      system('task_updated', { task_id: id, patch: { status: 'completed' } }), system('task_notification', { task_id: id, status: 'completed' }));
  assert.deepEqual([...new Set(c.waits().map(w => w.waitId))], ['agent-1']);
  // One past its timeout is put in the background, as begun there.
  await c.emit(system('task_started', { task_id: 'fg-3', tool_use_id: 'fg-3-call', task_type: 'local_bash', description: 'build', is_backgrounded: false }),
    system('task_updated', { task_id: 'fg-3', patch: { is_backgrounded: true } }));
  assert.deepEqual(wait(c, 'fg-3'), [{ waitId: 'fg-3', state: 'waiting', kind: 'task', title: 'build', stoppable: true, toolCallId: 'fg-3-call' }]);
  // The list of background tasks can say so first.
  await c.emit(system('task_started', { task_id: 'fg-4', run_id: 'r4', tool_use_id: 'fg-4-call', task_type: 'local_bash', description: 'test', is_backgrounded: false }),
    system('background_tasks_changed', { tasks: [{ task_id: 'fg-3', task_type: 'local_bash' }, { task_id: 'fg-4', run_id: 'r4', task_type: 'local_bash', description: 'test' }] }));
  assert.deepEqual(wait(c, 'fg-4'), [{ waitId: 'fg-4', state: 'waiting', kind: 'task', title: 'test', stoppable: true, toolCallId: 'fg-4-call' }]);
});

test('a turn of Claude\'s own handles what its opening message names, else the one wakeup due, else a wait of its own', async t => {
  const time = { at: new Date(2026, 10, 30, 10, 15, 30).getTime(), now: () => time.at };
  const c = await setup(t, { now: time.now }); await c.open();
  await c.prompt('scheduled');
  assert.deepEqual(wait(c, 'cron-1')[0], { waitId: 'cron-1', state: 'waiting', kind: 'timer', title: 'fixture followup', detail: '47 11 23 9 *',
    recurring: false, stoppable: false, at: new Date(nextRun('47 11 23 9 *', time.at)).toISOString() });
  // Two commands end; the turn that follows says which woke it.
  for (const [id, run] of [['bg-8', 'run-8'], ['bg-9', 'run-9']])
    await c.emit(system('task_started', { task_id: id, run_id: run, task_type: 'local_bash', description: id, is_backgrounded: true }), system('task_notification', { task_id: id, status: 'completed' }));
  await c.emit(system('init', { session_id: c.sessionId }), { type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-9' } });
  assert.deepEqual(['bg-8', 'bg-9'].map(id => wait(c, id).at(-1).state), ['waiting', 'handling'], 'the one it names is the one handled');
  await c.emit({ type: 'result', subtype: 'success', is_error: false });
  assert.deepEqual(['bg-8', 'bg-9'].map(id => wait(c, id).at(-1).state), ['waiting', 'done']);
  await c.emit(system('session_state_changed', { state: 'idle' }));
  // The one wakeup due: handled, and the snapshot that removes it while it is handled ends it with the turn.
  time.at = Date.parse(wait(c, 'cron-1')[0].at);
  await c.emit(system('init', { session_id: c.sessionId }));
  await c.emit({ type: 'assistant', message: { id: 'cron-turn', content: [{ type: 'text', text: '定时执行' }] } });
  assert.equal(wait(c, 'cron-1').at(-1).state, 'handling');
  await c.query.stop([]);
  assert.equal(wait(c, 'cron-1').at(-1).state, 'handling');
  await c.emit({ type: 'result', subtype: 'success', is_error: false });
  assert.equal(wait(c, 'cron-1').at(-1).state, 'done');
  // Nothing to say what woke it: a wait of the turn's own, which fails with the reason when that turn fails.
  await c.emit(system('init', { session_id: c.sessionId }), { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['出错了'], uuid: 'r' });
  const own = c.waits().filter(w => w.waitId.startsWith('turn-'));
  assert.deepEqual(own.map(({ sessionId: _, ...w }) => w), [{ waitId: 'turn-1', state: 'handling', kind: 'task', title: 'Claude 自主继续', stoppable: false }, { waitId: 'turn-1', state: 'failed', detail: '出错了' }]);
  assert.ok(!c.said().includes('出错了'));
});

test('what Claude asks in a turn of its own comes after what that turn handles, so that Coda takes it in that turn', async t => {
  const c = await setup(t); await c.open();
  await c.emit(system('init', { session_id: c.sessionId }));
  const asking = c.query.options.canUseTool('Bash', { command: 'ls' }, { signal: new AbortController().signal, toolUseID: 'own-bash' });
  const request = await c.asked('session/request_permission');
  const said = c.out.filter(m => m.method === '_coda/wait' || m === request);
  assert.deepEqual(said.map(m => m.params.state ?? m.method), ['handling', 'session/request_permission']);
  c.answer(request.id, { outcome: { outcome: 'selected', optionId: 'deny' } });
  assert.equal((await asking).behavior, 'deny');
});

test('the report a subagent that ended hands back is its turn; Claude Code\'s turn for its notice after says nothing and is not told', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  const report = id => [system('init', { session_id: c.sessionId }),
    { type: 'user', message: { role: 'user', content: `<agent-message from="${id}">` }, origin: { kind: 'peer', from: id, senderTaskId: id } }];
  const notice = run => [system('init', { session_id: c.sessionId }),
    { type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', producer: 'session-task', runId: run } },
    { type: 'result', subtype: 'success', is_error: false }];
  const reads = (id, text) => [{ type: 'assistant', message: { id, content: [{ type: 'text', text }] } }, { type: 'result', subtype: 'success', is_error: false }];
  for (const [id, run] of [['agent-1', 'run-a'], ['agent-2', 'run-b'], ['agent-3', 'run-c']])
    await c.emit(system('task_started', { task_id: id, run_id: run, tool_use_id: `${id}-call`, task_type: 'local_agent', description: id, is_backgrounded: true }));
  // Two end; the report of the second opens a turn, which is the second's alone.
  await c.emit(system('task_notification', { task_id: 'agent-1', status: 'completed' }), system('task_notification', { task_id: 'agent-2', status: 'completed' }),
    ...report('agent-2'), ...reads('read-2', '第二个查完了'));
  assert.deepEqual(['agent-1', 'agent-2'].map(id => wait(c, id).map(w => w.state)), [['waiting'], ['waiting', 'handling', 'done']]);
  // The notice of its end, which reaches no model, opens a turn that says nothing: not told at all, nor taken for the first.
  await c.emit(...notice('run-b'));
  assert.deepEqual(c.waits().filter(w => w.waitId.startsWith('turn-')), []);
  assert.deepEqual(['agent-1', 'agent-2'].map(id => wait(c, id).map(w => w.state)), [['waiting'], ['waiting', 'handling', 'done']]);
  await c.emit(...report('agent-1'), ...reads('read-1', '第一个查完了'), ...notice('run-a'));
  assert.deepEqual(wait(c, 'agent-1').map(w => w.state), ['waiting', 'handling', 'done']);
  assert.deepEqual(c.waits().filter(w => w.waitId.startsWith('turn-')), []);
  // A report that comes before its end is told names nothing ended: a turn of Claude's own, told before what it says, in
  // which the end told then is taken in.
  await c.emit(...report('agent-3'), { type: 'assistant', message: { id: 'read-3', content: [{ type: 'text', text: '第三个查完了' }] } },
    system('task_notification', { task_id: 'agent-3', status: 'completed' }), { type: 'result', subtype: 'success', is_error: false }, ...notice('run-c'));
  const told = c.out.filter(m => (m.method === '_coda/wait' && m.params.waitId === 'turn-1') || (m.method === 'session/update' && m.params.update.content?.text === '第三个查完了'));
  assert.deepEqual(told.map(m => m.params.state ?? m.params.update.sessionUpdate), ['handling', 'agent_message_chunk', 'done']);
  assert.deepEqual(wait(c, 'agent-3').map(w => w.state), ['waiting', 'done']);
  assert.equal(c.waits().filter(w => w.waitId.startsWith('turn-') && w.state === 'handling').length, 1, 'its notice after is not told either');
});

test('a subagent that says how it goes while it runs is not handled: it goes on, can be stopped, and ends as its end is told', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  const says = id => [system('init', { session_id: c.sessionId }),
    { type: 'user', message: { role: 'user', content: `<agent-message from="${id}">` }, origin: { kind: 'peer', from: id, senderTaskId: id } },
    { type: 'assistant', message: { id: `heard-${id}`, content: [{ type: 'text', text: '收到进展' }] } }, { type: 'result', subtype: 'success', is_error: false }];
  for (const id of ['agent-1', 'agent-2'])
    await c.emit(system('task_started', { task_id: id, run_id: `run-${id}`, tool_use_id: `${id}-call`, task_type: 'local_agent', description: id, is_backgrounded: true }), ...says(id));
  for (const id of ['agent-1', 'agent-2']) assert.deepEqual(wait(c, id).map(w => w.state), ['waiting'], `${id} still runs`);
  assert.deepEqual(['turn-1', 'turn-2'].map(id => wait(c, id).map(w => w.state)), [['handling', 'done'], ['handling', 'done']], 'each message a turn of Claude\'s own');
  // One fails later; the turn its notice opens takes that in.
  await c.emit(system('task_notification', { task_id: 'agent-1', status: 'failed' }), system('init', { session_id: c.sessionId }),
    { type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-agent-1' } },
    { type: 'result', subtype: 'success', is_error: false });
  assert.deepEqual(wait(c, 'agent-1').map(w => w.state), ['waiting', 'handling', 'failed']);
  // The other is still there to be stopped.
  assert.deepEqual((await c.request('_coda/wait/stop', { sessionId: c.sessionId, waitId: 'agent-2' })).result, {});
});

test('a recurring wakeup that fires waits for its next time; several of which none is due make a turn of no known cause', async t => {
  const c = await setup(t); await c.open();
  // Neither is due now: the first of January.
  await c.query.stop([{ id: 'hourly', schedule: '0 9 1 1 *', recurring: true, prompt: '看看 CI' }, { id: 'daily', schedule: '0 10 1 1 *', recurring: true, prompt: '日报' }]);
  await c.emit(system('init', { session_id: c.sessionId }), { type: 'assistant', message: { id: 'which', content: [{ type: 'text', text: '到点了' }] } },
    { type: 'result', subtype: 'success', is_error: false });
  assert.deepEqual(wait(c, 'turn-1').map(w => w.state), ['handling', 'done'], 'which of them fired is not told');
  assert.deepEqual(['hourly', 'daily'].map(id => wait(c, id).length), [1, 1]);
  // The one Claude says fired is handled, and waits again.
  await c.emit(system('init', { session_id: c.sessionId }), { type: 'user', message: { role: 'user', content: '看看 CI' }, origin: { kind: 'task-notification', subkind: 'scheduled-trigger' } });
  assert.equal(wait(c, 'hourly').at(-1).state, 'handling');
  await c.emit({ type: 'result', subtype: 'success', is_error: false });
  assert.equal(wait(c, 'hourly').at(-1).state, 'waiting');
  assert.ok(Date.parse(wait(c, 'hourly').at(-1).at) > Date.now());
  assert.equal(new Date(nextRun('0 * * * *', Date.parse('2026-10-12T10:30:00')) ).getMinutes(), 0);
  assert.equal(nextRun('*/15 9-17 * * 1-5', Date.parse('2026-10-10T12:00:00')), Date.parse('2026-10-12T09:00:00'), 'a weekday schedule skips the weekend');
  assert.equal(nextRun('0 0 31 2 *'), null, 'never');
  assert.equal(nextRun('every hour'), null);
});

test('a turn of Claude\'s own with no known cause and nothing ended takes up a wakeup only once it is due', async t => {
  const time = { at: new Date(2026, 10, 30, 10, 15, 30).getTime(), now: () => time.at };
  const c = await setup(t, { now: time.now }); await c.open();
  await c.query.stop([{ id: 'cron-once', schedule: '0 9 1 1 *', recurring: false, prompt: '以后看看' }]);
  assert.deepEqual(wait(c, 'cron-once').map(w => w.state), ['waiting']);
  const at = Date.parse(wait(c, 'cron-once')[0].at);
  assert.ok(at > time.at + 60_000, 'far from due');
  // A command ends while a turn goes, which takes in its result: nothing is left waiting to be taken up.
  const turn = c.prompt('hold'); await until(() => c.said().includes('holding'));
  await c.emit(system('task_started', { task_id: 'bg-took', task_type: 'local_bash', description: '后台', is_backgrounded: true }),
    system('task_notification', { task_id: 'bg-took', status: 'completed' }));
  c.query.cancelWait(); await turn;
  assert.deepEqual(wait(c, 'bg-took').map(w => w.state), ['waiting', 'done']);
  // A turn that names no cause, with the wakeup not due: it is none of that wakeup's.
  await c.emit(system('init', { session_id: c.sessionId }), { type: 'assistant', message: { id: 'own-1', content: [{ type: 'text', text: '自己继续' }] } },
    { type: 'result', subtype: 'success', is_error: false });
  assert.deepEqual(wait(c, 'cron-once').map(w => w.state), ['waiting']);
  assert.deepEqual(wait(c, 'turn-1').map(w => w.state), ['handling', 'done']);
  // The same turn once it is due: the one wakeup due is the one that fired.
  time.at = at;
  await c.emit(system('init', { session_id: c.sessionId }), { type: 'assistant', message: { id: 'own-2', content: [{ type: 'text', text: '定时到了' }] } },
    { type: 'result', subtype: 'success', is_error: false });
  assert.deepEqual(wait(c, 'cron-once').map(w => w.state), ['waiting', 'handling', 'done']);
  assert.ok(!c.waits().some(w => w.waitId === 'turn-2'), 'taken up, not a turn of its own');
});

test('a subagent\'s session is its launching call: what it says before its task is kept for it, its model and continued runs are told', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  const child = 'agent-call';
  await c.emit({ type: 'assistant', message: { id: 'launch', content: [{ type: 'tool_use', id: child, name: 'Agent', input: { description: '查环境', subagent_type: 'Explore' } }] } },
    { type: 'assistant', parent_tool_use_id: child, message: { id: 'c1', model: 'child-model', content: [{ type: 'text', text: '子 Agent 第一句' }] } });
  assert.deepEqual(c.updates(child), [], 'not before Coda knows the session');
  await c.emit(system('task_started', { task_id: 'agent-1', tool_use_id: child, task_type: 'local_agent', description: '查环境', is_backgrounded: true }));
  assert.deepEqual(wait(c, 'agent-1'), [{ waitId: 'agent-1', state: 'waiting', kind: 'subagent', title: '查环境', stoppable: true, childSessionId: child, toolCallId: child, model: 'child-model' }]);
  assert.deepEqual(c.said(child), ['子 Agent 第一句']);
  // Its permission requests are in its session.
  const asking = c.query.options.canUseTool('Bash', { command: 'ls' }, { signal: new AbortController().signal, toolUseID: 'child-bash', agentID: 'agent-1', suggestions: [] });
  const request = await c.asked('session/request_permission');
  assert.equal(request.params.sessionId, child);
  c.answer(request.id, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  assert.deepEqual(await asking, { behavior: 'allow', updatedInput: { command: 'ls' } });
  await c.emit({ type: 'stream_event', parent_tool_use_id: child, event: { type: 'message_start', message: { id: 'c2', model: 'next-model' } } });
  assert.deepEqual(wait(c, 'agent-1').at(-1), { waitId: 'agent-1', state: 'waiting', model: 'next-model' });
  // Ended in the turn; continued by another call it is a new run of the same session.
  const held = c.prompt('hold'); await until(() => c.said().includes('holding'));
  await c.emit(system('task_notification', { task_id: 'agent-1', status: 'completed' }));
  await c.emit(system('task_started', { task_id: 'agent-1', tool_use_id: child, task_type: 'local_agent', description: '查环境' }));
  assert.equal(wait(c, 'agent-1').at(-1).state, 'done', 'a repeated start of the same call revives nothing');
  await c.emit(system('task_started', { task_id: 'agent-1', tool_use_id: 'send-call', task_type: 'local_agent', description: '修评审' }));
  assert.deepEqual(wait(c, 'agent-1#2'), [{ waitId: 'agent-1#2', state: 'waiting', kind: 'subagent', title: '修评审', childSessionId: child, stoppable: true, model: 'next-model' }]);
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } }); await held;
});

test('a subagent listed and ended before its start is one run: its end waits for its session, and a start of that run begins none', async t => {
  const c = await setup(t); await c.open();
  const held = c.prompt('hold'); await until(() => c.said().includes('holding'));
  const child = 'agent-call';
  await c.emit(system('background_tasks_changed', { tasks: [{ task_id: 'agent-1', run_id: 'r1', task_type: 'local_agent', description: '查环境' }] }),
    { type: 'assistant', parent_tool_use_id: child, message: { id: 'c1', model: 'child-model', content: [{ type: 'text', text: '子 Agent 说完了' }] } },
    system('task_notification', { task_id: 'agent-1', status: 'completed' }));
  assert.equal(wait(c, 'agent-1').at(-1).state, 'waiting', 'not ended before its session is known');
  await c.emit(system('task_started', { task_id: 'agent-1', run_id: 'r1', tool_use_id: child, task_type: 'local_agent', description: '查环境' }));
  assert.deepEqual(wait(c, 'agent-1').slice(-2), [{ waitId: 'agent-1', state: 'waiting', childSessionId: child, toolCallId: child, model: 'child-model' },
    { waitId: 'agent-1', state: 'done' }], 'the turn going takes in its end once its session is told');
  assert.deepEqual(c.said(child), ['子 Agent 说完了']);
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } }); await held;
  // Its start comes only after the turn took in its end: nothing begins, and what it said there is passed on.
  await c.emit(system('background_tasks_changed', { tasks: [{ task_id: 'agent-2', run_id: 'r2', task_type: 'local_agent', description: '查日志' }] }),
    { type: 'assistant', parent_tool_use_id: 'late-call', message: { id: 'c2', content: [{ type: 'text', text: '迟到的身份' }] } },
    system('task_notification', { task_id: 'agent-2', status: 'completed' }), system('session_state_changed', { state: 'idle' }));
  assert.equal(wait(c, 'agent-2').at(-1).state, 'done', 'with no turn to take it in, the idle session ends it');
  await c.emit(system('task_started', { task_id: 'agent-2', run_id: 'r2', tool_use_id: 'late-call', task_type: 'local_agent', description: '查日志' }));
  assert.deepEqual([wait(c, 'agent-2').at(-1).state, c.waits().filter(w => w.waitId.startsWith('agent-1#') || w.waitId.startsWith('agent-2#'))], ['done', []]);
  assert.deepEqual(c.said('late-call'), ['迟到的身份']);
});

test('all a subagent says before its task is kept for it, however much: its text whole and once, its tools as they went', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  const child = 'agent-call', pieces = Array.from({ length: 600 }, (_, i) => String(i % 10)), stream = event => ({ type: 'stream_event', parent_tool_use_id: child, event });
  await c.emit(stream({ type: 'message_start', message: { id: 'c1', model: 'child-model' } }),
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
    ...pieces.map(text => stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })),
    { type: 'assistant', parent_tool_use_id: child, message: { id: 'c1', model: 'child-model', content: [{ type: 'text', text: pieces.join('') }] } },
    { type: 'assistant', parent_tool_use_id: child, message: { id: 'c1', model: 'child-model', content: [{ type: 'tool_use', id: 'child-tool', name: 'Bash', input: { command: 'ls' } }] } },
    { type: 'user', parent_tool_use_id: child, message: { content: [{ type: 'tool_result', tool_use_id: 'child-tool', content: 'done' }] } });
  await c.emit(system('task_started', { task_id: 'agent-1', tool_use_id: child, task_type: 'local_agent', description: '查环境' }));
  assert.equal(c.said(child).join(''), pieces.join(''));
  assert.deepEqual(c.updates(child).filter(u => u.toolCallId === 'child-tool').map(u => [u.sessionUpdate, u.status]), [['tool_call', 'in_progress'], ['tool_call_update', 'completed']]);
});

test('a subagent listed before its start is told its launching call\'s session once the start says it, and what it said there goes with it', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  const child = 'agent-call';
  // The snapshot names no tool call: the subagent is waited on, its session not yet known.
  await c.emit(system('background_tasks_changed', { tasks: [{ task_id: 'agent-1', run_id: 'r1', task_type: 'local_agent', description: '查环境' }] }),
    { type: 'assistant', parent_tool_use_id: child, message: { id: 'c1', model: 'child-model', content: [{ type: 'text', text: '子 Agent 第一句' }] } });
  assert.deepEqual(c.updates(child), []);
  await c.emit(system('task_started', { task_id: 'agent-1', run_id: 'r1', tool_use_id: child, task_type: 'local_agent', description: '查环境', is_backgrounded: true }));
  assert.deepEqual(wait(c, 'agent-1').at(-1), { waitId: 'agent-1', state: 'waiting', childSessionId: child, toolCallId: child, model: 'child-model' });
  assert.deepEqual(c.said(child), ['子 Agent 第一句']);
  const asking = c.query.options.canUseTool('Bash', { command: 'ls' }, { signal: new AbortController().signal, toolUseID: 'child-bash', agentID: 'agent-1', suggestions: [] });
  const request = await c.asked('session/request_permission');
  assert.equal(request.params.sessionId, child, 'its requests are in its session');
  c.answer(request.id, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  await asking;
  // A command listed first gets its launching call the same way.
  await c.emit(system('background_tasks_changed', { tasks: [{ task_id: 'agent-1', run_id: 'r1', task_type: 'local_agent', description: '查环境' },
    { task_id: 'bg-1', run_id: 'r2', task_type: 'local_bash', description: 'sleep' }] }));
  await c.emit(system('task_started', { task_id: 'bg-1', run_id: 'r2', tool_use_id: 'bash-call', task_type: 'local_bash', description: 'sleep' }));
  assert.deepEqual(wait(c, 'bg-1').at(-1), { waitId: 'bg-1', state: 'waiting', toolCallId: 'bash-call' });
});

test('what a subagent launches is told in its session, once a wait has told Coda that session: what it said before goes first', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  const sessions = waitId => c.waits().filter(w => w.waitId === waitId).map(w => w.sessionId);
  const at = (waitId, fields = {}) => c.out.findIndex(m => m.method === '_coda/wait' && m.params.waitId === waitId && Object.entries(fields).every(([k, v]) => m.params[k] === v));
  // A command its subagent launched while that subagent is listed with no launching call, and one whose subagent is not yet known.
  await c.emit(system('background_tasks_changed', { tasks: [{ task_id: 'agent-1', run_id: 'r1', task_type: 'local_agent', description: '查环境' }] }),
    system('task_started', { task_id: 'bg-1', tool_use_id: 'bash-1', task_type: 'local_bash', description: 'sleep', is_backgrounded: true, parent_task_id: 'agent-1' }),
    system('task_updated', { task_id: 'bg-1', patch: { description: 'sleep 60' } }),
    system('task_started', { task_id: 'bg-2', tool_use_id: 'bash-2', task_type: 'local_bash', description: 'tail', is_backgrounded: true, parent_task_id: 'agent-2' }));
  assert.deepEqual([wait(c, 'bg-1'), wait(c, 'bg-2')], [[], []], 'not before Coda knows the session');
  await c.emit(system('task_started', { task_id: 'agent-1', run_id: 'r1', tool_use_id: 'agent-call', task_type: 'local_agent', description: '查环境', is_backgrounded: true }));
  assert.deepEqual(wait(c, 'bg-1'), [{ waitId: 'bg-1', state: 'waiting', kind: 'task', title: 'sleep', stoppable: true, toolCallId: 'bash-1' },
    { waitId: 'bg-1', state: 'waiting', title: 'sleep 60' }]);
  assert.deepEqual(sessions('bg-1'), ['agent-call', 'agent-call']);
  assert.ok(at('agent-1', { childSessionId: 'agent-call' }) < at('bg-1'), 'after the wait that names the session');
  // A subagent it launches is in its session too, and what that one launched follows it into its own.
  await c.emit(system('task_started', { task_id: 'agent-2', tool_use_id: 'agent-2-call', task_type: 'local_agent', description: '看日志', is_backgrounded: true, parent_task_id: 'agent-1' }));
  assert.deepEqual(c.waits().filter(w => w.waitId === 'agent-2'), [{ sessionId: 'agent-call', waitId: 'agent-2', state: 'waiting', kind: 'subagent', title: '看日志',
    stoppable: true, childSessionId: 'agent-2-call', toolCallId: 'agent-2-call' }]);
  assert.deepEqual(c.waits().filter(w => w.waitId === 'bg-2'), [{ sessionId: 'agent-2-call', waitId: 'bg-2', state: 'waiting', kind: 'task', title: 'tail', stoppable: true, toolCallId: 'bash-2' }]);
  assert.ok(at('agent-2') < at('bg-2'));
  // Its end, as the session settles, is told there too; the main thread's own stay in the session's own.
  await c.emit(system('task_started', { task_id: 'bg-3', tool_use_id: 'bash-3', task_type: 'local_bash', description: 'build', is_backgrounded: true }),
    system('task_notification', { task_id: 'bg-1', status: 'completed' }), system('session_state_changed', { state: 'idle' }));
  assert.deepEqual(c.waits().filter(w => w.waitId === 'bg-1').at(-1), { sessionId: 'agent-call', waitId: 'bg-1', state: 'done' });
  assert.deepEqual(sessions('bg-3'), [c.sessionId]);
});

test('Coda stops what a subagent launched by that subagent\'s session', async t => {
  const c = await setup(t); await c.open();
  await c.emit(system('task_started', { task_id: 'agent-1', tool_use_id: 'agent-call', task_type: 'local_agent', description: '查环境', is_backgrounded: true }),
    system('task_started', { task_id: 'bg-1', tool_use_id: 'bash-1', task_type: 'local_bash', description: 'sleep', is_backgrounded: true, parent_task_id: 'agent-1' }));
  assert.deepEqual((await c.request('_coda/wait/stop', { sessionId: 'agent-call', waitId: 'bg-1' })).result, {});
  await until(() => wait(c, 'bg-1').some(w => w.state === 'cancelled'));
  assert.deepEqual([...new Set(c.waits().filter(w => w.waitId === 'bg-1').map(w => w.sessionId))], ['agent-call']);
  assert.equal((await c.request('_coda/wait/stop', { sessionId: 'agent-call', waitId: 'bg-1' })).error.code, -32602, 'nothing left to stop');
});

test('approvals offer allow once, each suggested rule by its whole sentence, and deny; a withdrawn one is withdrawn from Coda too', async t => {
  const c = await setup(t); await c.open();
  const reading = { type: 'addRules', destination: 'session', behavior: 'allow', rules: [{ toolName: 'Read', ruleContent: `/${homedir()}/.local/**` }] };
  const suggestions = [{ type: 'addRules', destination: 'localSettings', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'ls x' }] },
    { type: 'addDirectories', destination: 'session', directories: ['/opt/skills'] }, reading, reading,
    { type: 'addRules', destination: 'session', behavior: 'allow', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }] },
    { type: 'replaceRules', destination: 'userSettings', behavior: 'allow', rules: [{ toolName: 'WebFetch', ruleContent: 'domain:example.com' }] }];
  const asking = c.query.options.canUseTool('Bash', { command: 'ls x' }, { signal: new AbortController().signal, toolUseID: 'bash-1', decisionReason: 'outside cwd', suggestions });
  const request = await c.asked('session/request_permission');
  assert.deepEqual(request.params.options, [{ optionId: 'allow-once', name: '仅允许本次', kind: 'allow_once' },
    { optionId: 'suggestion-0', name: '允许这条完全相同的命令（本项目 · 本机）', kind: 'allow_always' },
    { optionId: 'suggestion-1', name: '允许访问目录 /opt/skills（本会话）', kind: 'allow_always' },
    { optionId: 'suggestion-2', name: '允许读取 ~/.local/**（本会话）', kind: 'allow_always' },
    { optionId: 'suggestion-3', name: '允许以此开头的命令 npm test（本会话）', kind: 'allow_always' },
    { optionId: 'suggestion-4', name: '替换现有规则为：允许访问 example.com（所有项目）', kind: 'allow_always' },
    { optionId: 'deny', name: '拒绝', kind: 'reject_once' }]);
  assert.deepEqual(request.params.toolCall, { toolCallId: 'bash-1', title: 'ls x', kind: 'execute', rawInput: { command: 'ls x' }, status: 'pending',
    content: [{ type: 'content', content: { type: 'text', text: 'outside cwd' } }] });
  c.answer(request.id, { outcome: { outcome: 'selected', optionId: 'suggestion-3' } });
  assert.deepEqual(await asking, { behavior: 'allow', updatedInput: { command: 'ls x' }, updatedPermissions: [suggestions[4]] });
  assert.equal(describeChange({ type: 'setMode', mode: 'acceptEdits', destination: 'session' }), '切换为「自动允许修改文件」模式（本会话）');
  // An option never offered, and a refusal, deny.
  const invented = c.query.options.canUseTool('Bash', {}, { signal: new AbortController().signal, toolUseID: 'bash-2' });
  c.answer((await c.asked('session/request_permission')).id, { outcome: { outcome: 'selected', optionId: 'suggestion-9' } });
  assert.equal((await invented).behavior, 'deny');
  // The SDK stops waiting (the turn was interrupted): Coda is told to stop asking, and the SDK is answered at once.
  const controller = new AbortController();
  const withdrawn = c.query.options.canUseTool('Bash', {}, { signal: controller.signal, toolUseID: 'bash-3' });
  const pending = await c.asked('session/request_permission');
  controller.abort();
  assert.equal((await withdrawn).behavior, 'deny');
  await until(() => c.out.some(m => m.method === '$/cancel_request' && m.params.requestId === pending.id));
});

const choose = (c, value) => c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'mode', value });
// What Claude Code still asks while every approval is skipped: its own safety check, told by the reason's type.
const held = (id, more = {}) => ({ signal: new AbortController().signal, toolUseID: id, suggestions: [], suppressAlwaysAllowRule: true,
  decisionReasonType: 'safetyCheck', decisionReason: 'Dangerous rm operation on possibly-empty variable path: $S/*', ...more });
// Decided without the user, or else put to them: a round trip later it is still open.
const decided = (c, asking) => Promise.race([asking, c.request('_test/written').then(() => ({ behavior: 'put to the user' }))]);

test('with every approval skipped, what Claude Code\'s safety check holds goes back to Claude with its reason, and the user is not asked', async t => {
  const c = await setup(t); await c.open();
  assert.equal((await choose(c, 'bypassPermissions')).error, undefined);
  const { canUseTool } = c.query.options;
  for (const decisionReasonType of ['safetyCheck', 'subcommandResults']) {
    const answer = await decided(c, canUseTool('Bash', { command: 'rm -rf $S/*' }, held(decisionReasonType, { decisionReasonType })));
    assert.equal(answer.behavior, 'deny');
    assert.ok(answer.message.includes('Dangerous rm operation on possibly-empty variable path: $S/*'), answer.message);
    assert.equal(answer.interrupt, undefined, 'Claude goes on');
  }
  assert.equal(c.out.some(m => m.method === 'session/request_permission'), false);
});

test('anything but that check, and that check in any other mode, is still put to the user', async t => {
  const c = await setup(t); await c.open();
  const put = async (toolName, context) => {
    const asking = c.query.options.canUseTool(toolName, { command: 'rm -rf $S/*' }, context);
    const request = await c.asked('session/request_permission');
    c.answer(request.id, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
    assert.equal((await asking).behavior, 'allow');
  };
  for (const mode of ['default', 'plan', 'auto']) {
    assert.equal((await choose(c, mode)).error, undefined);
    await put('Bash', held(mode));
  }
  assert.equal((await choose(c, 'bypassPermissions')).error, undefined);
  for (const [id, more] of Object.entries({
    'the user\'s own ask rule': { decisionReasonType: 'rule' },
    'an ask rule under the check\'s reason': { matchedAskRule: { source: 'userSettings', toolName: 'Bash', ruleContent: 'rm:*' } },
    'a hook': { decisionReasonType: 'hook' }, 'no type': { decisionReasonType: undefined }, 'no reason': { decisionReason: undefined },
  })) await put('Bash', held(id, more));
});

test('the fourth call in a row the check holds is put to the user; a call that succeeds, or the main thread\'s new turn, starts its own count again', async t => {
  const c = await setup(t); await c.open();
  assert.equal((await choose(c, 'bypassPermissions')).error, undefined);
  let calls = 0;
  const call = more => c.query.options.canUseTool('Bash', { command: 'rm -rf $S/*' }, held(`rm-${++calls}`, more));
  const returned = async (times, more) => { for (let i = 0; i < times; i++) assert.equal((await decided(c, call(more))).behavior, 'deny'); };
  const put = async (optionId, more) => {
    const asking = call(more);
    c.answer((await c.asked('session/request_permission')).id, { outcome: { outcome: 'selected', optionId } });
    return (await asking).behavior;
  };
  const asks = () => c.out.filter(m => m.method === 'session/request_permission').length;
  const ran = is_error => c.emit({ type: 'user', parent_tool_use_id: null, message: { content: [{ type: 'tool_result', tool_use_id: `ran-${calls}`, is_error, content: 'x' }] } });
  await returned(3);
  await ran(true);
  assert.equal(await put('deny'), 'deny');
  assert.equal(await put('allow-once'), 'allow', 'refused by the user, still in a row');
  // A subagent's are counted apart.
  await c.emit(system('task_started', { task_id: 'agent-1', tool_use_id: 'agent-call', task_type: 'local_agent', description: '查环境', is_backgrounded: true }));
  await returned(3, { agentID: 'agent-1' });
  assert.equal(asks(), 2);
  await ran(false);
  await returned(3);
  assert.equal(asks(), 2);
  await c.prompt('hello');
  await returned(3);
  assert.equal(asks(), 2);
  assert.equal(await put('deny', { agentID: 'agent-1' }), 'deny', 'the main thread\'s results and new turn are not the subagent\'s');
  await c.emit({ type: 'user', parent_tool_use_id: 'agent-call', message: { content: [{ type: 'tool_result', tool_use_id: 'agent-ran', content: 'x' }] } });
  await returned(3, { agentID: 'agent-1' });
  assert.equal(asks(), 3);
});

test('Claude\'s questions are a plain form: a choice per question, one of them the answer written beside it', async t => {
  const c = await setup(t); await c.open();
  const input = { questions: [{ question: '选一个', header: '方式', options: [{ label: 'A', description: '第一种' }, { label: 'B' }], multiSelect: false },
    { question: '选多个', options: [{ label: 'X' }, { label: 'Y' }], multiSelect: true }] };
  const asking = c.query.options.canUseTool('AskUserQuestion', input, { signal: new AbortController().signal, toolUseID: 'ask-1' });
  const request = await c.asked('elicitation/create');
  const choices = [{ const: 'A', title: 'A — 第一种' }, { const: 'B', title: 'B' }, { const: OTHER, title: '其他（写在下面）' }];
  assert.deepEqual(request.params, { sessionId: c.sessionId, toolCallId: 'ask-1', mode: 'form', message: 'Claude 需要你的回答', _meta: { coda: { supplement: { images: true } } },
    requestedSchema: { type: 'object', properties: {
    q0: { title: '选一个', description: '方式', type: 'string', oneOf: choices }, q0_other: { type: 'string', title: '其他' },
    q1: { title: '选多个', description: '', type: 'array', items: { anyOf: [{ const: 'X', title: 'X' }, { const: 'Y', title: 'Y' }, { const: OTHER, title: '其他（写在下面）' }] }, minItems: 1 },
    q1_other: { type: 'string', title: '其他' } }, required: ['q0', 'q1'] } });
  c.answer(request.id, { action: 'accept', content: { q0: OTHER, q0_other: 'C', q1: ['X', OTHER], q1_other: 'Z' } });
  assert.deepEqual((await asking).updatedInput.answers, { 选一个: 'C', 选多个: 'X, Z' });
  const declined = c.query.options.canUseTool('AskUserQuestion', input, { signal: new AbortController().signal, toolUseID: 'ask-2' });
  c.answer((await c.asked('elicitation/create')).id, { action: 'decline' });
  assert.deepEqual(await declined, { behavior: 'deny', message: '用户取消了问答' });
});

test('a declined question tells Claude the host\'s reason as it is; a decline without one and a cancel stay the user\'s cancel', async t => {
  const c = await setup(t); await c.open();
  const input = { questions: [{ question: '选一个', options: [{ label: 'A' }], multiSelect: false }] };
  const ask = async (response, id) => {
    const asking = c.query.options.canUseTool('AskUserQuestion', input, { signal: new AbortController().signal, toolUseID: id });
    c.answer((await c.asked('elicitation/create')).id, response);
    return asking;
  };
  assert.deepEqual(await ask({ action: 'decline', _meta: { coda: { reason: '  契约开发运行期间不找用户。\n自己定。' } } }, 'r-1'),
    { behavior: 'deny', message: '  契约开发运行期间不找用户。\n自己定。' });
  assert.deepEqual(await ask({ action: 'decline', _meta: { coda: { reason: '' } } }, 'r-2'), { behavior: 'deny', message: '用户取消了问答' });
  assert.deepEqual(await ask({ action: 'cancel', _meta: { coda: { reason: '不该用' } } }, 'r-3'), { behavior: 'deny', message: '用户取消了问答' });
  // What Coda says of a card the user did not answer and said why of.
  assert.deepEqual(await ask({ action: 'decline', _meta: { coda: { reason: '用户没有回答，原因：先别做' } } }, 'r-4'), { behavior: 'deny', message: '用户没有回答，原因：先别做' });
});

test('a picture in an option\'s preview is shown with the option; the value handed back stays its label', async t => {
  const c = await setup(t); await c.open();
  const options = [
    { label: '只有图', preview: '布局草图：\n\n![草图](/tmp/a.png)\n![第二张](/tmp/b.png)' },
    { label: '有说明', description: '左右分栏', preview: '![分栏](</tmp/two words/c.jpg> "分栏")' },
    { label: '说明里有图', description: '![已有](/tmp/d.png)', preview: '![草图](/tmp/a.png)' },
    { label: '名字里有图 ![名](/tmp/e.webp)', preview: '![草图](/tmp/a.png)' },
    { label: '说明里是网页图', description: '![网](https://example.com/w.png)', preview: '![草图](/tmp/a.png)' },
    { label: '没有本机图', description: '纯文字', preview: '```\n+---+\n```\n![网](https://example.com/w.png) `![引](/tmp/q.png)` ![文](/tmp/notes.txt) ![相](sketch.png)' },
  ];
  const titles = ['只有图 — ![草图](/tmp/a.png)', '有说明 — 左右分栏 ![分栏](</tmp/two words/c.jpg> "分栏")', '说明里有图 — ![已有](/tmp/d.png)',
    '名字里有图 ![名](/tmp/e.webp)', '说明里是网页图 — ![网](https://example.com/w.png) ![草图](/tmp/a.png)', '没有本机图 — 纯文字'];
  const input = { questions: [{ question: '选一个', options, multiSelect: false }, { question: '选多个', options, multiSelect: true }] };
  for (const context of [{}, { agentID: 'agent-1' }]) {
    const { request, answered } = await asks(c, input, context);
    const choices = [...options.map(({ label }, i) => ({ const: label, title: titles[i] })), { const: OTHER, title: '其他（写在下面）' }];
    assert.deepEqual(request.params.requestedSchema.properties.q0.oneOf, choices);
    assert.deepEqual(request.params.requestedSchema.properties.q1.items.anyOf, choices);
    c.answer(request.id, { action: 'accept', content: { q0: '只有图', q1: ['有说明', '没有本机图'] } });
    assert.deepEqual((await answered).updatedInput.answers, { 选一个: '只有图', 选多个: '有说明, 没有本机图' });
  }
});

// What the user adds to an answer (`_meta.coda.supplement`): text, written with the last question, and pictures, a message into
// the turn that asked.
const ONE = { questions: [{ question: '选一个', options: [{ label: 'A' }, { label: 'B' }], multiSelect: false }] };
const TWO = { questions: [...ONE.questions, { question: '选多个', options: [{ label: 'X' }], multiSelect: true }] };
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const picture = { type: 'image', mimeType: 'image/png', data: PIXEL };
const added = (note, ...blocks) => ({ _meta: { coda: { supplement: [{ type: 'text', text: note }, ...blocks] } } });
const accepted = (more = {}) => ({ action: 'accept', content: { q0: 'A', q1: ['X'] }, ...more });
// The message the pictures went in as, as Claude Code is given it.
const pictured = m => Array.isArray(m.message.content) && m.message.content.some(block => block.type === 'image');
const IMAGE = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PIXEL } };
async function asks(c, input = ONE, context = {}) {
  const answered = c.query.options.canUseTool('AskUserQuestion', input, { signal: new AbortController().signal, toolUseID: 'ask', ...context });
  return { request: await c.asked('elicitation/create'), answered };
}
// A turn at a tool call that goes on until `.finish-tool`, asking while it does.
async function askingTurn(t) {
  const c = await setup(t); await c.open();
  const prompt = c.prompt('tool-round');
  await until(() => c.updates().some(u => u.sessionUpdate === 'tool_call' && u.toolCallId === 'tool-round'));
  return { c, prompt };
}
const own = c => c.waits().filter(w => w.title === 'Claude 自主继续');

test('the text added to an answer is the note of the last question, said to be of the whole card where there are several', async t => {
  const c = await setup(t); await c.open();
  for (const [input, note, notes] of [
    [ONE, '先别动数据库\n- /tmp/a.log', { 选一个: { notes: '先别动数据库\n- /tmp/a.log' } }],
    [TWO, '按这个来', { 选多个: { notes: '对整张卡的补充（不只这一题）：按这个来' } }],
  ]) {
    const { request, answered } = await asks(c, input);
    c.answer(request.id, accepted(added(note)));
    const { behavior, updatedInput } = await answered;
    assert.equal(behavior, 'allow');
    assert.deepEqual(updatedInput.annotations, notes);
    assert.equal(updatedInput.answers['选一个'], 'A');
  }
  const { request, answered } = await asks(c);
  c.answer(request.id, accepted());
  assert.deepEqual((await answered).updatedInput, { ...ONE, answers: { 选一个: 'A' } });
  assert.equal(c.query.received.length, 0, 'text alone sends no message');
});

test('a subagent\'s question takes text alone: a message would go to the main thread', async t => {
  const c = await setup(t); await c.open();
  const { request, answered } = await asks(c, ONE, { agentID: 'agent-1' });
  assert.deepEqual(request.params._meta, { coda: { supplement: {} } });
  c.answer(request.id, accepted(added('看这个', picture)));
  await answered;
  assert.equal(c.query.received.length, 0);
});

test('pictures added to an answer go into the turn that asked, which takes them at its tool round and ends as usual', async t => {
  const { c, prompt } = await askingTurn(t);
  const { request, answered } = await asks(c);
  c.answer(request.id, accepted(added('看这张', picture, { type: 'image', mimeType: 'image/heic', data: 'AAAA' }, { type: 'image', mimeType: 'image/png' })));
  assert.equal((await answered).updatedInput.annotations['选一个'].notes, '看这张');
  await until(() => c.query.received.length === 2);
  const [, sent] = c.query.received;
  assert.equal(sent.priority, 'next');
  // Those the Messages API does not take are left to their paths in the text.
  assert.deepEqual(sent.message.content, [{ type: 'text', text: '用户回答提问时附上的图片：' }, IMAGE]);
  await writeFile(join(c.cwd, '.finish-tool'), '');
  assert.deepEqual((await prompt).result, { stopReason: 'end_turn' });
  assert.ok(c.said().some(said => said.startsWith('插话：') && said.includes(PIXEL)), 'taken into the turn');
  assert.deepEqual(c.updates().filter(u => u.sessionUpdate === 'user_message_chunk'), [], 'no message of the user\'s in Coda');
  assert.equal(own(c).length, 0);
  assert.deepEqual((await c.prompt('之后的一轮')).result, { stopReason: 'end_turn' });
});

test('pictures the turn ended before taking are waited for: the prompt is answered once they are taken', async t => {
  const c = await setup(t); await c.open();
  const prompt = c.prompt('until-end');
  await until(() => c.said().includes('等着结束'));
  const { request, answered } = await asks(c);
  c.answer(request.id, accepted(added('', picture)));
  await answered;
  await until(() => c.query.received.some(pictured));
  await writeFile(join(c.cwd, '.end-turn'), '');
  assert.deepEqual((await prompt).result, { stopReason: 'end_turn' });
  const ran = c.out.findIndex(m => m.params?.update?.content?.text === '看到了图片');
  assert.ok(ran >= 0 && ran < c.out.findIndex(m => m.result?.stopReason === 'end_turn'), 'answered after the turn that took them');
  assert.equal(own(c).length, 0);
});

test('a turn stopped takes the pictures not taken yet with it, and none are sent for an answer that comes after the stop', async t => {
  const c = await setup(t); await c.open();
  const prompt = c.prompt('hold');
  await until(() => c.said().includes('holding'));
  const first = await asks(c);
  c.answer(first.request.id, accepted(added('', picture)));
  await first.answered;
  await until(() => c.query.received.some(pictured));
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } });
  assert.deepEqual((await prompt).result, { stopReason: 'cancelled' });
  assert.deepEqual(c.query.interrupts, [{ cancelQueued: true }]);
  assert.deepEqual((await c.prompt('之后的一轮')).result, { stopReason: 'end_turn' });
  assert.ok(!c.said().includes('看到了图片'), 'they never ran');
  // Stopped with its card still open: the answer that crosses the stop sends nothing.
  const held = c.prompt('hold');
  await until(() => c.said().filter(said => said === 'holding').length === 2);
  const second = await asks(c);
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } });
  await until(() => c.query.interrupts.length === 2);
  c.answer(second.request.id, accepted(added('', picture)));
  await second.answered;
  assert.deepEqual((await held).result, { stopReason: 'cancelled' });
  assert.equal(c.query.received.filter(pictured).length, 1);
});

test('an answer with pictures is given once Claude Code has queued them: a stop meanwhile stops it, and it waits two seconds at most', async t => {
  const { c, prompt } = await askingTurn(t);
  const answering = async () => {
    const { request, answered } = await asks(c), asked = { given: null };
    asked.answered = answered.then(result => (asked.given = result));
    const sent = c.query.received.filter(pictured).length;
    c.answer(request.id, accepted(added('', picture)));
    await until(() => c.query.received.filter(pictured).length > sent);
    return asked;
  };
  // Claude Code is still at the pictures: the answer is not given, and is once they are queued.
  let release = c.query.slowPictures();
  const slow = await answering();
  await delay(100);
  assert.equal(slow.given, null, 'not given while the pictures are being processed');
  release();
  assert.equal((await slow.answered).behavior, 'allow');
  assert.equal(c.query.inbox.filter(pictured).length, 1, 'queued by the time the answer is given');
  // Nothing says they are queued: given all the same, after two seconds.
  release = c.query.slowPictures();
  const since = performance.now(), unsaid = await answering();
  assert.equal((await unsaid.answered).behavior, 'allow');
  assert.ok(performance.now() - since >= 1900, 'waited for, but not for ever');
  release();
  await until(() => c.query.inbox.filter(pictured).length === 2);
  // Stopped while waiting: the wait ends there, and the answer is not given.
  release = c.query.slowPictures();
  const stopped = await answering(), at = performance.now();
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } });
  assert.deepEqual(await stopped.answered, { behavior: 'deny', message: '问答已失效' });
  assert.ok(performance.now() - at < 1500, 'at once');
  release();
  await writeFile(join(c.cwd, '.finish-tool'), '');
  assert.deepEqual((await prompt).result, { stopReason: 'cancelled' });
});

test('asked in a turn of Claude\'s own, the pictures go into it; a stop drops those not taken and the next prompt is not held by them', async t => {
  const c = await setup(t); await c.open();
  const end = c.query.own();
  await c.emit();
  const { request, answered } = await asks(c);
  c.answer(request.id, accepted(added('', picture)));
  await answered;
  await until(() => c.query.received.some(pictured));
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } });
  await until(() => c.query.interrupts?.length);
  assert.deepEqual(c.query.interrupts, [{ cancelQueued: true }]);
  await until(() => c.session.steering.size === 0);
  end();
  assert.deepEqual((await c.prompt('之后的一轮')).result, { stopReason: 'end_turn' });
  assert.ok(!c.said().includes('看到了图片'));
});

test('an MCP server\'s form passes as it is, and its link is a link', async t => {
  const c = await setup(t); await c.open();
  for (const text of ['form', 'url']) {
    const prompt = c.prompt(text), request = await c.asked('elicitation/create');
    if (text === 'url') assert.deepEqual(request.params, { sessionId: c.sessionId, mode: 'url', message: '登录后确认', url: 'https://example.com/authorize', elicitationId: 'url-1' });
    else assert.deepEqual(request.params.requestedSchema.required, ['n']);
    c.answer(request.id, text === 'url' ? { action: 'accept' } : { action: 'accept', content: { n: 3 } });
    await prompt;
  }
  assert.deepEqual(c.said().map(JSON.parse), [{ action: 'accept', content: { n: 3 } }, { action: 'accept' }]);
});

// The SDK as it starts a session signed in as `email` (none: it does not say).
const signedInAs = email => {
  const base = fixtureSdk();
  return { ...base, query: options => {
    const q = base.query(options), start = q.initializationResult.bind(q);
    q.initializationResult = async () => ({ ...(await start()), account: email ? { email } : {} });
    return q;
  } };
};
// What the plugin tells, valid in the protocol's schema.
const quotas = c => c.out.filter(m => m.method === '_coda/quota').map(m => { assert.equal(agentMessageProblem(m.method, m.params), null); return m.params; });
const oneWindow = { status: 'allowed', rateLimitType: 'seven_day_sonnet', utilization: 0.4, resetsAt: 4102444800 };

test('the plan windows a session reports are told to Coda as `_coda/quota` of the account it runs as, every window of an event at once', async t => {
  const c = await setup(t, { sdk: signedInAs(' A@example.com ') }); await c.open();
  await c.prompt('rate-limit');
  assert.deepEqual(quotas(c), [{ sessionId: c.sessionId, resourceType: 'limits', accountId: accountHash('a@example.com'), windows: [
    { id: 'five_hour', label: '5 小时', usedFraction: 0.11, resetsAt: '2099-12-31T00:00:00.000Z' },
    { id: 'seven_day', label: '7 天', usedFraction: 0.91, resetsAt: '2100-01-01T00:00:00.000Z' }] }]);
  assert.ok(!JSON.stringify(c.out).includes('example.com'), 'the email itself does not leave');
  // A CLI that sends only the window that limits now: only that one, told each time it comes.
  await c.emit({ type: 'rate_limit_event', rate_limit_info: oneWindow }, { type: 'rate_limit_event', rate_limit_info: oneWindow });
  assert.deepEqual(quotas(c).slice(1).map(q => q.windows), Array(2).fill([{ id: 'seven_day_sonnet', label: 'Sonnet · 7 天', usedFraction: 0.4, resetsAt: '2100-01-01T00:00:00.000Z' }]));
  assert.equal(c.session.turnLimits, oneWindow, 'the failure classification still has what the event said');
});

test('the quota told after another login is of its account, made on a chosen service\'s model too, once back on Claude\'s own', async t => {
  const sdk = signedInAs('a@example.com'), { query } = sdk;
  // The account is the one of the token the query was started with.
  sdk.query = options => { const made = query(options), read = made.initializationResult.bind(made), token = options.options.env.CLAUDE_CODE_OAUTH_TOKEN;
    made.initializationResult = async () => { const result = await read(); return token ? { ...result, account: { ...result.account, email: 'b@example.com' } } : result; }; return made; };
  const c = await setup(t, { sdk, environment: sdkEnvironment });
  const service = await modelService(t);
  c.session.env = { ...unsigned(), ...service.env, CODA_PLUGIN_STATE: c.cwd };
  c.session.services = chosenServices(c.session.env);
  await c.open();
  await c.prompt('rate-limit');
  await storeToken('sk-ant-oat01-other', c.session.env);
  await c.prompt('rate-limit');
  assert.deepEqual(quotas(c).map(q => q.accountId), ['a@example.com', 'b@example.com'].map(accountHash));
  const model = value => c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value });
  await model('magpie/anthropic/fake/alpha');
  await dropToken(c.session.env);
  await c.prompt('rate-limit');
  assert.equal(quotas(c).length, 2);
  await model('fixture-model-v1');
  await c.prompt('rate-limit');
  assert.deepEqual(quotas(c).slice(2).map(q => q.accountId), [accountHash('a@example.com')]);
});

test('a session without an account email reports quota under a stable local identity', async t => {
  const first = await setup(t, { sdk: signedInAs(null) });
  const sameMachine = await setup(t, { sdk: signedInAs(null), env: { CODA_PLUGIN_STATE: first.cwd } });
  const otherMachine = await setup(t, { sdk: signedInAs(null) });
  const reports = [];
  for (const c of [first, sameMachine, otherMachine]) {
    await c.open();
    await c.prompt('rate-limit');
    const updates = quotas(c);
    assert.equal(updates.length, 1, 'valid windows are reported even without an email');
    assert.deepEqual(updates[0].windows.map(w => w.id), ['five_hour', 'seven_day']);
    assert.equal(c.session.window.status, 'allowed_warning');
    reports.push(updates[0].accountId);
  }
  assert.equal(reports[0], reports[1], 'sessions on the same backend share an identity');
  assert.notEqual(reports[0], reports[2], 'different backends have different identities');
});

test('a query on a chosen service\'s model does not report quota for the local Claude session', async t => {
  const service = await modelService(t);
  const c = await setup(t, { env: service.env, sdk: signedInAs(null) }); await c.open();
  await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'magpie/anthropic/fake/alpha' });
  await c.prompt('rate-limit');
  assert.deepEqual(quotas(c), []);
  await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'fixture-model-v1' });
  await c.prompt('rate-limit');
  assert.equal(quotas(c).length, 1, 'on Claude\'s own model again, it is told');
});

test('before the session has its identity nothing is told, and an event with no valid window tells nothing', async t => {
  const c = await setup(t, { sdk: signedInAs('a@example.com') });
  c.session.account = accountHash('a@example.com');
  c.session.quota(oneWindow);
  await c.open();
  assert.deepEqual(quotas(c), []);
  c.session.quota({ rateLimitType: 'overage', utilization: 0.5, resetsAt: 4102444800 });
  c.session.quota({ rateLimitType: 'seven_day', utilization: -1, resetsAt: 4102444800 });
  await c.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert.deepEqual(quotas(c), []);
  c.session.quota(oneWindow);
  await c.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(quotas(c).length, 1);
});

test('the entry speaks ACP over standard input and output with the SDK it is given, and ends with its input or a signal', { timeout: 20000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'coda-claude-stdio-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = () => {
    const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CODA_PLUGIN_STATE: cwd, ...substituted({ '@anthropic-ai/claude-agent-sdk': fixture }) } });
    t.after(() => child.kill());
    const messages = [], pending = new Map(); let stderr = '', next = 0;
    child.stderr.on('data', chunk => { stderr += chunk; });
    createInterface({ input: child.stdout }).on('line', line => {
      const message = JSON.parse(line); messages.push(message);
      if (message.id !== undefined && !message.method) { pending.get(message.id)?.(message); pending.delete(message.id); }
      if (message.method === 'session/request_permission') child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'selected', optionId: 'allow-once' } } }) + '\n');
    });
    const request = (method, params) => new Promise(resolve => { const id = ++next; pending.set(id, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
    return { child, messages, request, exit: once(child, 'exit'), stderr: () => stderr };
  };
  const p = run();
  assert.equal((await p.request('initialize', { protocolVersion: 1, clientCapabilities: {} })).result.agentCapabilities.loadSession, true);
  const { sessionId } = (await p.request('session/new', { cwd, mcpServers: [] })).result;
  // A request Coda answers while the prompt it is part of runs.
  assert.deepEqual((await p.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'permission' }] })).result, { stopReason: 'end_turn' });
  assert.ok(p.messages.some(m => m.params?.update?.content?.text?.includes('"behavior":"allow"')));
  p.child.stdin.end();
  assert.deepEqual(await p.exit, [0, null]); assert.equal(p.stderr(), '');
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    const q = run();
    await q.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    q.child.kill(signal);
    assert.deepEqual(await q.exit, [0, null]); assert.equal(q.stderr(), '');
  }
});

test('without a token file the SDK receives the user\'s existing authentication unchanged', async () => {
  const env = { HOME: '/tmp/new-coda-user', ANTHROPIC_API_KEY: 'test-only', CLAUDE_CODE_USE_VERTEX: '1' };
  assert.deepEqual(await sdkEnvironment(env), env);
  assert.notEqual(await sdkEnvironment(env), env);
});

test('a token file is confined to the SDK\'s environment and supersedes conflicting credentials', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'token'), token = 'sk-ant-oat01-test-only';
  await writeFile(path, token + '\n', { mode: 0o600 });
  const env = { CODA_CLAUDE_OAUTH_TOKEN_FILE: path, PATH: '/example',
    ANTHROPIC_API_KEY: 'api', ANTHROPIC_AUTH_TOKEN: 'bearer', ANTHROPIC_BASE_URL: 'https://invalid', ANTHROPIC_CUSTOM_HEADERS: 'Authorization: stale',
    CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1',
    CLAUDE_CODE_OAUTH_REFRESH_TOKEN: 'refresh', CLAUDE_CODE_OAUTH_SCOPES: 'old', CLAUDE_CODE_OAUTH_TOKEN: 'stale' };
  assert.deepEqual(await sdkEnvironment(env), { CODA_CLAUDE_OAUTH_TOKEN_FILE: path, PATH: '/example', CLAUDE_CODE_OAUTH_TOKEN: token });
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'stale');
  await writeFile(path, 'sk-ant-oat01-replacement');
  assert.equal((await sdkEnvironment(env)).CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-replacement');
  // The session starts its SDK with it, and a token file it cannot use stops the start.
  const c = await setup(t, { sdk: fixtureSdk() });
  c.session.environment = sdkEnvironment; c.session.env = { ...process.env, CODA_CLAUDE_OAUTH_TOKEN_FILE: path };
  await c.open();
  assert.equal(c.query.options.env.CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-replacement');
  const broken = await setup(t);
  broken.session.environment = sdkEnvironment; broken.session.env = { CODA_CLAUDE_OAUTH_TOKEN_FILE: 'relative' };
  await broken.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert.match((await broken.request('session/new', { cwd: broken.cwd, mcpServers: [] })).error.message, /must be absolute/);
});

// This machine's own environment without what it signs Claude in with.
const unsigned = () => Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC_|CLAUDE_CODE_OAUTH|CLAUDE_CODE_USE_|CODA_CLAUDE_OAUTH)/.test(name)));
test('the long-lived login stored for Coda is used where the environment names none of its own', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { HOME: '/home/someone', CODA_PLUGIN_STATE: dir }, token = 'sk-ant-oat01-stored';
  assert.deepEqual(await sdkEnvironment(env), env);
  await storeToken(token, env);
  assert.equal((await sdkEnvironment(env)).CLAUDE_CODE_OAUTH_TOKEN, token);
  for (const own of [{ ANTHROPIC_API_KEY: 'key' }, { ANTHROPIC_AUTH_TOKEN: 'bearer' }, { ANTHROPIC_BASE_URL: 'https://gateway.example' }, { CLAUDE_CODE_USE_BEDROCK: '1' }, { CLAUDE_CODE_OAUTH_TOKEN: 'given' }]) {
    assert.deepEqual(await sdkEnvironment({ ...env, ...own }), { ...env, ...own });
    assert.equal(storedLogin({ ...env, ...own }), null);
  }
  const file = join(dir, 'explicit');
  await writeFile(file, 'sk-ant-oat01-explicit', { mode: 0o600 });
  assert.equal((await sdkEnvironment({ ...env, CODA_CLAUDE_OAUTH_TOKEN_FILE: file })).CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-explicit');
  // Another once replaced, none once removed; what is no token is not stored.
  const first = storedLogin(env);
  await storeToken('sk-ant-oat01-second', env);
  assert.notEqual(storedLogin(env), first);
  await assert.rejects(storeToken('sk-ant-api03-other', env), error => !error.message.includes('sk-ant'));
  assert.equal((await sdkEnvironment(env)).CLAUDE_CODE_OAUTH_TOKEN, 'sk-ant-oat01-second');
  await dropToken(env); await dropToken(env);
  assert.deepEqual(await sdkEnvironment(env), env);
});

test('a session open while a long-lived login is stored, replaced or removed goes on with the login there is from its next input at rest', async t => {
  const c = await setup(t, { environment: sdkEnvironment });
  c.session.env = { ...unsigned(), CODA_PLUGIN_STATE: c.cwd };
  await c.open();
  const token = () => queries.get(c.sessionId).options.env.CLAUDE_CODE_OAUTH_TOKEN;
  const turn = async text => { assert.equal((await c.prompt(text)).result.stopReason, 'end_turn'); return queries.get(c.sessionId); };
  const first = await turn('one');
  assert.equal(token(), undefined);
  assert.equal(await turn('two'), first, 'the login as it was, the query stays');
  await storeToken('sk-ant-oat01-first', c.session.env);
  const second = await turn('three');
  assert.notEqual(second, first);
  assert.deepEqual([token(), second.options.resume], ['sk-ant-oat01-first', c.sessionId]);
  assert.equal(await turn('four'), second);
  // Not under what still goes on in it.
  second.system('task_started', { task_id: 'bg', task_type: 'local_bash', is_backgrounded: true });
  await storeToken('sk-ant-oat01-second', c.session.env);
  assert.equal(await turn('five'), second);
  second.system('task_notification', { task_id: 'bg', status: 'completed' });
  second.system('session_state_changed', { state: 'idle' });
  await until(() => c.session.resting);
  await turn('six');
  assert.equal(token(), 'sk-ant-oat01-second');
  // One that cannot be read: each input is refused, none goes on with the login before, until it can.
  await storeToken('sk-ant-oat01-third', c.session.env);
  await chmod(join(c.cwd, 'setup-token'), 0o644);
  const kept = queries.get(c.sessionId), given = kept.received.length;
  for (const text of ['refused', 'refused again']) {
    const { error } = await c.prompt(text);
    assert.match(error.message, /mode 0600/);
    assert.deepEqual(marked(error), { kind: 'auth_required', login: 'Anthropic OAuth' }, 'the session has not ended');
  }
  assert.deepEqual([queries.get(c.sessionId), kept.received.length], [kept, given]);
  await chmod(join(c.cwd, 'setup-token'), 0o600);
  await turn('read again');
  assert.equal(token(), 'sk-ant-oat01-third');
  await dropToken(c.session.env);
  await turn('seven');
  assert.equal(token(), undefined);
});

test('unsafe or malformed token files fail closed without echoing secrets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'sdk-auth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'token');
  const load = value => sdkEnvironment({ CODA_CLAUDE_OAUTH_TOKEN_FILE: value });
  await assert.rejects(load('relative'), /must be absolute/);
  await assert.rejects(load(path), /cannot read/);
  await assert.rejects(load(dir), /regular file/);
  await writeFile(path, 'sk-ant-oat01-secret', { mode: 0o644 });
  await assert.rejects(load(path), /mode 0600/);
  await chmod(path, 0o600);
  await symlink(path, join(dir, 'link'));
  await assert.rejects(load(join(dir, 'link')), /cannot read/);
  for (const invalid of ['', 'sk-ant-oat01-secret\nsecond-secret', ' sk-ant-oat01-secret', 'x'.repeat(8193), 'sk-ant-api03-secret']) {
    await writeFile(path, invalid);
    await assert.rejects(load(path), error => {
      assert.equal(error.message, 'Claude SDK setup token: file must contain one subscription OAuth token');
      return true;
    });
  }
});

function titles() {
  let info = {}, alive = true;
  const published = [], generated = [], renamed = [];
  const sdk = { async getSessionInfo() { return info; }, async renameSession(id, title, options) { renamed.push({ id, title, options }); info = { customTitle: title }; } };
  const query = { async generateSessionTitle(context, options) { generated.push({ context, options }); return '修复空白思考'; } };
  const title = new SessionTitle({ sdk, query, cwd: '/project', sessionId: 'session', alive: () => alive, publish: async value => published.push(value) });
  return { title, query, published, generated, renamed, setInfo: value => { info = value; }, close: () => { alive = false; } };
}

test('a title is generated once, even after its publication failed, and one the session has survives resume', async () => {
  const c = titles(); c.title.append('请修复界面上空白的思考消息。');
  let fail = true;
  c.title.publish = async title => { if (fail) { fail = false; throw new Error('temporary notification failure'); } c.published.push(title); };
  await Promise.all([c.title.refresh(), c.title.refresh(true)]);
  assert.deepEqual(c.published, []);
  await c.title.refresh(true);
  assert.deepEqual(c.published, ['修复空白思考']);
  assert.deepEqual(c.generated[0].options, { persist: false });
  assert.deepEqual(c.renamed.map(value => value.id), ['session']);
  c.title.append('another prompt'); await c.title.refresh(true);
  assert.equal(c.generated.length, 1); assert.equal(c.published.length, 1);
  const resumed = titles(); resumed.setInfo({ customTitle: '用户起的标题', summary: '原始输入' });
  resumed.title.append('enough context for a title'); await resumed.title.refresh(true);
  assert.deepEqual(resumed.published, ['用户起的标题']); assert.equal(resumed.generated.length, 0);
});

test('a failed title is tried again; a rename and the session\'s end beat a title still being generated; context is bounded', async () => {
  const c = titles(); c.title.append('enough context for a useful title');
  c.query.generateSessionTitle = async () => { throw new Error('temporary failure'); };
  await c.title.refresh(true); assert.equal(c.published.length, 0);
  c.query.generateSessionTitle = async () => { c.setInfo({ customTitle: '手动重命名' }); return '过时的生成标题'; };
  await c.title.refresh(true);
  assert.deepEqual(c.published, ['手动重命名']); assert.equal(c.renamed.length, 0);
  const closed = titles(); closed.title.append('enough context for a useful title');
  closed.query.generateSessionTitle = async () => { closed.close(); return 'too late'; };
  await closed.title.refresh(true);
  assert.equal(closed.published.length, 0); assert.equal(closed.renamed.length, 0);
  const long = titles(); long.title.append('x'.repeat(100_000));
  const bounded = long.title.context.length;
  long.title.append('newest prompt');
  assert.equal(long.title.context.length, bounded); assert.ok(long.title.context.endsWith('newest prompt'));
});

test('the session publishes its title as session info, and a stopped turn starts no title generation', async t => {
  let stored = null, calls = 0, release;
  const sdk = fixtureSdk(), make = sdk.query;
  sdk.getSessionInfo = async () => ({ customTitle: stored });
  sdk.renameSession = async (_id, title) => { stored = title; };
  sdk.query = options => Object.assign(make(options), { generateSessionTitle: () => { calls++; return new Promise(resolve => { release = resolve; }); } });
  const c = await setup(t, { sdk }); await c.open();
  const held = c.prompt('hold'); await until(() => c.said().includes('holding'));
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } }); await held;
  await delay(20); assert.equal(calls, 0);
  await c.prompt('Please fix the empty thinking messages');
  await until(() => release); release('隐藏空白思考');
  const info = await until(() => c.updates().find(u => u.sessionUpdate === 'session_info_update'));
  assert.deepEqual(info, { sessionUpdate: 'session_info_update', title: '隐藏空白思考' });
});

// A model service of another plugin, as Coda hands it to Claude's processes (docs/plugins.md「模型服务」): listing `models`,
// each an ID or the entry as listed; `env` chooses it alone.
async function modelService(t, { ref = 'magpie/anthropic', title = 'Magpie · Anthropic', models = ['fake/alpha', 'fake/beta'], path = '' } = {}) {
  const { createServer } = await import('node:http');
  const asked = [];
  const server = createServer((request, response) => {
    asked.push(request.url);
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ data: models.map(model => typeof model === 'string' ? { id: model } : model) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}${path}`, provided = { [ref]: { plugin: ref.split('/')[0], title, api: 'anthropic-messages', url } };
  return { asked, url, ref, provided, env: chosen(provided) };
}
// The services Coda hands Claude's processes, all chosen in this order.
const chosen = provided => ({ CODA_PLUGIN_SETTINGS: JSON.stringify({ 'claude.modelProviders': Object.keys(provided) }), CODA_MODEL_PROVIDERS: JSON.stringify(provided) });

test('the chosen model service\'s models are listed beside Claude\'s own; a turn on one runs in a query of its own with the service as its API', async t => {
  const service = await modelService(t);
  const c = await setup(t, { env: { ...service.env, CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' } });
  const opened = await c.open(), first = queries.get(c.sessionId);
  // Grouped by where they come from: Claude's own, then the service's under its title, each named by the model alone.
  const groups = opened.configOptions.find(o => o.id === 'model').options;
  assert.deepEqual(groups.map(g => [g.group, g.name, g.options.at(-1)]), [['claude', 'Claude', { value: 'claude-custom-1', name: 'Custom (claude-custom-1)', _meta: { coda: { shortName: 'Custom' } } }],
    ['magpie/anthropic', 'Magpie · Anthropic', { value: 'magpie/anthropic/fake/beta', name: 'fake/beta' }]]);
  assert.deepEqual(groups[1].options.map(o => o.value), ['magpie/anthropic/fake/alpha', 'magpie/anthropic/fake/beta']);
  assert.deepEqual(service.asked, ['/models?limit=1000']);
  const set = (configId, value) => c.request('session/set_config_option', { sessionId: c.sessionId, configId, value });
  await set('effort', 'high');
  // Chosen, it is the session's model at once; the query it runs in starts with the next turn, so that reading every
  // model's options (as Coda's catalog does) starts nothing.
  const chosen = (await set('model', 'magpie/anthropic/fake/alpha')).result.configOptions;
  assert.equal(chosen.find(o => o.id === 'model').currentValue, 'magpie/anthropic/fake/alpha');
  assert.equal(chosen.find(o => o.id === 'effort'), undefined, 'a service\'s model has no effort to choose');
  assert.deepEqual([queries.get(c.sessionId), first.effort], [first, null]);
  // What the session said so far goes on, the service as Claude Code's API, above the machine's settings.
  await c.prompt('hello');
  const second = queries.get(c.sessionId);
  assert.notEqual(second, first); assert.equal(first.closed, true);
  assert.deepEqual([second.options.resume, second.options.model, second.options.permissionMode], [c.sessionId, 'fake/alpha', 'default']);
  assert.deepEqual(second.options.settings, { crossSessionInbound: 'refuse', autoMemoryEnabled: false, autoDreamEnabled: false, ...serviceSettings({ url: service.url }, 'fake/alpha') });
  assert.equal(c.said().at(-1), 'hello');
  // Its init names the model as the service does: the session's model stays the service's.
  const model = () => c.updates().findLast(u => u.sessionUpdate === 'config_option_update').configOptions.find(o => o.id === 'model').currentValue;
  assert.equal(model(), 'magpie/anthropic/fake/alpha');
  // Another of the service's models runs in another query; Claude's own again in one without the service, as chosen.
  await set('model', 'magpie/anthropic/fake/beta'); await c.prompt('again');
  const third = queries.get(c.sessionId);
  assert.deepEqual([third.options.model, third.options.settings.env.ANTHROPIC_MODEL], ['fake/beta', 'fake/beta']);
  await set('mode', 'plan'); await set('model', 'other-model'); await set('effort', 'high'); await c.prompt('history');
  const fourth = queries.get(c.sessionId);
  for (const query of [first, second, third, fourth]) assert.equal(query.options.env.CLAUDE_CODE_ENTRYPOINT, 'coda');
  assert.deepEqual([fourth.options.model, fourth.options.permissionMode, fourth.options.settings], ['other-model', 'plan', { crossSessionInbound: 'refuse', autoMemoryEnabled: false, autoDreamEnabled: false, effortLevel: 'high' }]);
  assert.equal(c.said().at(-1), 'hello|again|history', 'one conversation throughout');
  assert.equal(model(), 'other-model');
  // Between Claude's own models the query itself switches, as before.
  await set('model', 'fixture-model-v1');
  assert.deepEqual([queries.get(c.sessionId), fourth.model], [fourth, 'fixture-model-v1']);
});

test('each switch of model runs with the new model\'s window or none, and a window the user set is left to stand', async t => {
  const models = [{ id: 'small', context_length: 131072 }, { id: 'large', context_length: 200000 }, 'unsaid'];
  const service = await modelService(t, { models });
  const windows = async env => {
    const c = await setup(t, { env: { ...service.env, ...env } });
    const listed = (await c.open()).configOptions.find(o => o.id === 'model').options[1].options;
    assert.deepEqual(listed[0], { value: 'magpie/anthropic/small', name: 'small' }, 'the window is not told to Coda');
    const ran = [];
    for (const model of ['magpie/anthropic/small', 'magpie/anthropic/large', 'magpie/anthropic/small', 'magpie/anthropic/unsaid', 'magpie/anthropic/large', 'other-model']) {
      await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: model });
      await c.prompt('hello');
      const { options } = queries.get(c.sessionId);
      assert.equal(options.settings.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS, undefined, 'not above the user\'s settings');
      ran.push(options.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
    }
    return ran;
  };
  assert.deepEqual(await windows({}), ['131072', '200000', '131072', undefined, '200000', undefined]);
  assert.deepEqual(await windows({ CLAUDE_CODE_MAX_CONTEXT_TOKENS: '64000' }), Array(6).fill('64000'));
});

test('the window told on a service\'s model is that model\'s, whatever the history\'s other models have', async t => {
  const service = await modelService(t);
  const c = await setup(t, { env: service.env });
  await c.open();
  await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'magpie/anthropic/fake/alpha' });
  const pending = c.prompt('manual'); await until(() => queries.get(c.sessionId).inputId);
  const query = queries.get(c.sessionId);
  query.emit({ type: 'assistant', message: { id: 'request', usage: { input_tokens: 100 }, content: [] } });
  query.emit({ type: 'result', subtype: 'success', is_error: false, user_message_uuid: query.inputId,
    modelUsage: { 'claude-custom-1': { contextWindow: 1000000 }, 'fake/alpha': { contextWindow: 131072 } } });
  await pending;
  assert.equal(c.updates().findLast(u => u.sessionUpdate === 'usage_update').size, 131072);
});

test('a service that counts a response only at its end has that count told, turn after turn; Claude\'s own models keep the start\'s', async t => {
  const service = await modelService(t);
  const c = await setup(t, { env: service.env });
  await c.open();
  const none = { input_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 };
  let asked;
  const turn = async (start, end, parent) => {
    const pending = c.prompt('manual'); await until(() => ![undefined, asked].includes(queries.get(c.sessionId).inputId));
    const query = queries.get(c.sessionId), id = crypto.randomUUID(), of = parent ? { parent_tool_use_id: parent } : {};
    const stream = event => query.emit({ type: 'stream_event', ...of, event });
    stream({ type: 'message_start', message: { id, model: 'any', usage: start } });
    query.emit({ type: 'assistant', ...of, message: { id, usage: start, content: [] } });
    stream({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: end });
    query.emit({ type: 'result', subtype: 'success', is_error: false, user_message_uuid: query.inputId,
      modelUsage: { 'fake/alpha': { contextWindow: 1000000 }, 'other-model': { contextWindow: 200000 } } });
    await pending; asked = query.inputId;
    const { used, size, _meta } = c.updates().findLast(u => u.sessionUpdate === 'usage_update');
    return [used, size, _meta?.coda?.contextTokens];
  };
  await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'magpie/anthropic/fake/alpha' });
  assert.deepEqual(await turn(none, { output_tokens: 2 }), [0, 0, undefined], 'none said, none told');
  assert.deepEqual(await turn(none, { input_tokens: 700000 }, 'child-tool'), [0, 0, undefined], 'a subagent\'s is not the session\'s');
  assert.deepEqual(await turn(none, { input_tokens: 32445, cache_read_input_tokens: 768, output_tokens: 2 }), [33213, 1000000, 33213]);
  assert.deepEqual(await turn(none, { input_tokens: 230, cache_read_input_tokens: 33024, output_tokens: 2 }), [33254, 1000000, 33254]);
  assert.deepEqual(await turn({ input_tokens: 4 }, { input_tokens: 57 }), [57, 1000000, 57], 'the start\'s was a guess');
  assert.deepEqual(await turn({ input_tokens: 200, cache_read_input_tokens: 160000 }, { input_tokens: 230, cache_read_input_tokens: null, output_tokens: 2 }),
    [160230, 1000000, 160230], 'the end corrects only what it says');
  assert.deepEqual(await turn({ input_tokens: 100 }, { output_tokens: 2 }), [100, 1000000, 100], 'the start\'s holds where the end says none');
  assert.deepEqual(await turn(none, { output_tokens: 2 }), [0, 0, undefined], 'an earlier turn\'s is not this one\'s');
  await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'other-model' });
  assert.equal((await turn({ input_tokens: 100 }, { input_tokens: 900 }))[0], 100);
});

test('a turn on a model service reached through Coda\'s injected address says that service and the model asked in its usage; an address of another shape says the session\'s model alone', async t => {
  const id = '6f1a7c52-0d3b-4e8a-9a41-2b7d5c0e9f13';
  for (const [path, told] of [[`/resources/anthropic-messages/${id}/v1`, { service: `coda://anthropic-messages/${id}`, asked: 'fake/alpha' }], ['/v1', { asked: 'magpie/anthropic/fake/alpha' }]]) {
    const service = await modelService(t, { path });
    const c = await setup(t, { env: service.env });
    await c.open();
    await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'magpie/anthropic/fake/alpha' });
    assert.deepEqual((await c.prompt('hello')).result, { stopReason: 'end_turn', usage: { totalTokens: 10, inputTokens: 10, outputTokens: 0, ...told } });
  }
});

test('the session\'s model told as asked is no longer than Coda takes, however long the service names it', async t => {
  const name = 'x'.repeat(190), service = await modelService(t, { path: '/v1', models: [name] });
  const c = await setup(t, { env: service.env });
  await c.open();
  await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: `magpie/anthropic/${name}` });
  assert.deepEqual((await c.prompt('hello')).result.usage, { totalTokens: 10, inputTokens: 10, outputTokens: 0, asked: `magpie/anthropic/${name}`.slice(0, 200) });
});

test('a session with nothing said yet starts afresh on the service\'s model, and no model of another service is chosen while what Claude runs goes on', async t => {
  const service = await modelService(t);
  const c = await setup(t, { env: service.env });
  await c.open();
  const set = (configId, value) => c.request('session/set_config_option', { sessionId: c.sessionId, configId, value });
  // Claude Code keeps no transcript of a session until it is said something.
  await rm(join(c.cwd, `.sdk-${c.sessionId}.json`));
  await set('model', 'magpie/anthropic/fake/alpha'); await c.prompt('hello');
  assert.deepEqual([queries.get(c.sessionId).options.sessionId, queries.get(c.sessionId).options.resume], [c.sessionId, undefined]);
  await c.prompt('background');
  const running = queries.get(c.sessionId);
  const refused = await set('model', 'fixture-model-v1');
  assert.equal(refused.error.code, -32602); assert.match(refused.error.message, /后台任务/);
  assert.equal((await set('model', 'magpie/anthropic/fake/alpha')).error, undefined, 'the model it runs is no switch');
  await c.prompt('next'); assert.equal(queries.get(c.sessionId), running);
});

test('a turn stopped while the session moves to the service\'s query ends cancelled, its input not given', async t => {
  const service = await modelService(t);
  const sdk = fixtureSdk(), info = sdk.getSessionInfo;
  // The move waits on the session's transcript being read; held until the stop has come.
  let release, asked;
  const reading = new Promise(resolve => { asked = resolve; });
  sdk.getSessionInfo = (...args) => { asked(); return new Promise(resolve => { release = () => resolve(info(...args)); }); };
  const c = await setup(t, { env: service.env, sdk });
  await c.open();
  await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'magpie/anthropic/fake/alpha' });
  const stopped = c.prompt('hello');
  await reading;
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } });
  await delay(50); release();
  assert.deepEqual((await stopped).result, { stopReason: 'cancelled' });
  assert.equal(c.said().includes('hello'), false, 'the input of a stopped turn is not given');
  // The next turn runs on the service's query, as chosen (its transcript was resumed: the main loop's usage says what it used).
  assert.deepEqual((await c.prompt('again')).result, { stopReason: 'end_turn', usage: { totalTokens: 10, inputTokens: 10, outputTokens: 0, asked: 'magpie/anthropic/fake/alpha' } });
  assert.equal(queries.get(c.sessionId).options.model, 'fake/alpha');
});

test('several model services chosen are a group each, in the order chosen; a turn on one\'s model runs with that service as the API', async t => {
  const magpie = await modelService(t), proxy = await modelService(t, { ref: 'proxy/anthropic', title: 'Proxy · Anthropic', models: ['fake/gamma'] });
  const c = await setup(t, { env: chosen({ ...proxy.provided, ...magpie.provided }) });
  const groups = (await c.open()).configOptions.find(o => o.id === 'model').options;
  assert.deepEqual(groups.map(g => [g.group, g.name, g.options.length]), [['claude', 'Claude', 4], ['proxy/anthropic', 'Proxy · Anthropic', 1], ['magpie/anthropic', 'Magpie · Anthropic', 2]]);
  const set = (configId, value) => c.request('session/set_config_option', { sessionId: c.sessionId, configId, value });
  await set('model', 'proxy/anthropic/fake/gamma'); await c.prompt('hello');
  assert.deepEqual([queries.get(c.sessionId).options.model, queries.get(c.sessionId).options.settings.env.ANTHROPIC_BASE_URL], ['fake/gamma', proxy.url]);
  await set('model', 'magpie/anthropic/fake/alpha'); await c.prompt('again');
  assert.deepEqual([queries.get(c.sessionId).options.model, queries.get(c.sessionId).options.settings.env.ANTHROPIC_BASE_URL], ['fake/alpha', magpie.url]);
});

test('without a model service chosen, or with one that cannot list its models, the session has Claude\'s own alone', async t => {
  const c = await setup(t, { env: chosen({ 'magpie/anthropic': { plugin: 'magpie', title: 'Magpie · Anthropic', api: 'anthropic-messages', url: 'http://127.0.0.1:1' } }) });
  const models = (await c.open()).configOptions.find(o => o.id === 'model').options.map(o => o.value);
  assert.deepEqual(models, ['fixture-model-v1', 'other-model', 'fixture-model-v1[1m]', 'claude-custom-1']);
  assert.deepEqual(queries.get(c.sessionId).options.settings, { crossSessionInbound: 'refuse', autoMemoryEnabled: false, autoDreamEnabled: false });
});

test('a query for the service\'s model that does not start ends the session: the turn fails, and the next is refused rather than left waiting', async t => {
  const service = await modelService(t);
  const sdk = fixtureSdk(), make = sdk.query;
  let started = 0, ended = 0;
  // The second query (the service's) never says it is ready, nor reads what it is given, until it is closed.
  let hung;
  sdk.query = options => {
    if (++started === 1) return make(options);
    return hung = { closed: false, initializationResult: () => new Promise(() => {}), close() { this.closed = true; this.wake?.(); },
      async *[Symbol.asyncIterator]() { await new Promise(resolve => { this.wake = resolve; }); } };
  };
  const c = await setup(t, { env: service.env, sdk, initializationTimeoutMs: 100, onEnded: () => { ended++; } });
  await c.open();
  await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'magpie/anthropic/fake/alpha' });
  const failed = await c.prompt('hello');
  assert.deepEqual([failed.error?.code, failed.error?.message], [-32001, 'Claude 初始化超时']);
  assert.deepEqual(marked(failed.error), { kind: 'session_ended', input: 'not_accepted' });
  assert.deepEqual([ended, hung.closed], [1, true], 'the session ends, as one whose query ends of itself does');
  const refused = await c.prompt('again');
  assert.deepEqual([refused.error?.code, started], [-32001, 2], 'refused at once, no other query started');
});

test('a query for the service\'s model that cannot even be started ends the session, and the next turn is refused at once', async t => {
  const service = await modelService(t);
  const sdk = fixtureSdk(), make = sdk.query;
  let started = 0, ended = 0;
  // What the SDK throws as it builds the CLI's arguments from a model it cannot pass on.
  sdk.query = options => { if (++started === 1) return make(options); throw new TypeError('args must be a string without null bytes'); };
  const c = await setup(t, { env: service.env, sdk, onEnded: () => { ended++; } });
  await c.open();
  await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'magpie/anthropic/fake/alpha' });
  const failed = await c.prompt('hello');
  assert.deepEqual([failed.error?.code, failed.error?.message], [-32603, 'args must be a string without null bytes']);
  assert.deepEqual(marked(failed.error), { kind: 'session_ended', input: 'not_accepted' });
  assert.equal(ended, 1);
  const refused = await c.prompt('again');
  assert.deepEqual([refused.error?.code, started], [-32001, 2]);
});

test('a move to the service\'s query that fails with a failure of its own keeps its kind, and takes not_accepted where the kind has an input', async t => {
  const service = await modelService(t);
  for (const [name, own, expected] of [['quota', { kind: 'quota_exhausted' }, { kind: 'quota_exhausted', input: 'not_accepted' }],
    ['service', { kind: 'service_unavailable', input: 'accepted' }, { kind: 'service_unavailable', input: 'not_accepted' }],
    ['login', { kind: 'auth_required', login: 'Anthropic OAuth' }, { kind: 'auth_required', login: 'Anthropic OAuth' }]])
    await t.test(name, async t => {
      const sdk = fixtureSdk(), info = sdk.getSessionInfo;
      let moving = false;
      sdk.getSessionInfo = (...args) => { if (moving) throw new RequestError(-32603, 'own failure', { _meta: { coda: { failure: own } } }); return info(...args); };
      const c = await setup(t, { env: service.env, sdk });
      await c.open();
      await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'magpie/anthropic/fake/alpha' });
      moving = true;
      const failed = await c.prompt('hello');
      assert.deepEqual([failed.error.code, failed.error.message, marked(failed.error)], [-32603, 'own failure', expected]);
    });
});

// A message into the turn going (docs/agent-protocol.md「插话」): sent to Claude Code marked `next`, which takes it at the turn's
// next tool round, or runs it right after a turn that ended first; either way the prompt is answered once it is taken.
const steer = (c, text) => c.request('_session/steering', { sessionId: c.sessionId, prompt: [{ type: 'text', text }], _meta: { steering: { idleBehavior: 'promptRequired' } } });

test('a message sent into the running turn is taken at its next tool round, and the turn goes on to its end', async t => {
  const c = await setup(t);
  await c.open();
  const answered = c.prompt('tool-round');
  await until(() => c.updates().some(u => u.sessionUpdate === 'tool_call' && u.toolCallId === 'tool-round'));
  assert.deepEqual((await steer(c, '只看实现')).result, { outcome: 'injected' });
  await until(() => c.query.received.length === 2);
  assert.deepEqual([c.query.received[1].priority, c.query.received[1].message.content], ['next', '只看实现']);
  await writeFile(join(c.cwd, '.finish-tool'), '');
  assert.deepEqual((await answered).result, { stopReason: 'end_turn' });
  assert.deepEqual(c.said().slice(-2), ['插话：只看实现', '工具之后的回答']);
  assert.equal(c.waits().filter(w => w.title === 'Claude 自主继续').length, 0, 'no turn of Claude\'s own');
});

test('a message the turn ended before taking runs right after as a turn of its own, which the prompt waits for', async t => {
  const c = await setup(t);
  await c.open();
  const answered = c.prompt('until-end');
  await until(() => c.said().includes('等着结束'));
  assert.deepEqual((await steer(c, '再补一句')).result, { outcome: 'injected' });
  await writeFile(join(c.cwd, '.end-turn'), '');
  assert.deepEqual((await answered).result, { stopReason: 'end_turn' });
  const said = c.out.findIndex(m => m.method === 'session/update' && m.params.update.content?.text === '再补一句');
  assert.ok(said >= 0 && said < c.out.findIndex(m => m.result?.stopReason === 'end_turn'), 'answered after the turn that took it');
  assert.equal(c.waits().filter(w => w.title === 'Claude 自主继续').length, 0, 'that turn is the prompt\'s, not Claude\'s own');
});

test('a message sent with no prompt of Coda\'s going is handed back for Coda to send', async t => {
  const c = await setup(t);
  await c.open();
  assert.deepEqual((await steer(c, '晚了')).result, { outcome: 'promptRequired', reason: 'noRunningTurn' });
  assert.equal(c.query.received.length, 0, 'nothing goes to Claude Code');
});

test('a message not taken yet when the turn is stopped goes with it, and the next prompt is answered as usual', async t => {
  const c = await setup(t);
  await c.open();
  const answered = c.prompt('hold');
  await until(() => c.said().includes('holding'));
  assert.deepEqual((await steer(c, '不用了')).result, { outcome: 'injected' });
  await until(() => c.query.received.length === 2);
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } });
  assert.deepEqual((await answered).result, { stopReason: 'cancelled' });
  assert.deepEqual(c.query.interrupts, [{ cancelQueued: true }]);
  assert.deepEqual((await c.prompt('之后的一轮')).result, { stopReason: 'end_turn' });
  assert.ok(!c.said().includes('不用了'), 'it never ran');
  assert.equal(c.waits().filter(w => w.title === 'Claude 自主继续').length, 0);
});

// Its own turn over, the prompt waits for what was said into it (held): stopped then, or failed with some not taken yet, it
// ends once Claude Code has dropped those. `hold-idle:` keeps the native side between the turn and the next.
const resulted = c => until(() => c.updates().some(u => u.sessionUpdate === 'usage_update'));

test('a prompt stopped between its own turn and the one for what was said into it ends, and that never runs', async t => {
  const c = await setup(t);
  await c.open();
  const answered = c.prompt('hold-idle:until-end');
  await until(() => c.said().includes('等着结束'));
  assert.deepEqual((await steer(c, '再补一句')).result, { outcome: 'injected' });
  await writeFile(join(c.cwd, '.end-turn'), '');
  await resulted(c);
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } });
  assert.deepEqual((await answered).result, { stopReason: 'cancelled' });
  assert.deepEqual(c.query.interrupts, [{ cancelQueued: true }]);
  await writeFile(join(c.cwd, '.release-idle'), '');
  assert.deepEqual((await c.prompt('之后的一轮')).result, { stopReason: 'end_turn' });
  assert.ok(!c.said().includes('再补一句'), 'it never ran');
  assert.equal(c.waits().filter(w => w.title === 'Claude 自主继续').length, 0);
});

test('a prompt whose own turn failed with something said into it not taken yet fails once that is dropped, and it never runs', async t => {
  const c = await setup(t);
  await c.open();
  const answered = c.prompt('hold-idle:fail-end');
  await until(() => c.said().includes('等着结束'));
  assert.deepEqual((await steer(c, '再补一句')).result, { outcome: 'injected' });
  await writeFile(join(c.cwd, '.end-turn'), '');
  assert.match((await answered).error.message, /原生这一轮失败了/);
  assert.deepEqual(c.query.interrupts, [{ cancelQueued: true }]);
  await writeFile(join(c.cwd, '.release-idle'), '');
  assert.deepEqual((await c.prompt('之后的一轮')).result, { stopReason: 'end_turn' });
  assert.ok(!c.said().includes('再补一句'), 'it never ran');
  assert.equal(c.waits().filter(w => w.title === 'Claude 自主继续').length, 0);
});

test('no more messages go into a turn at once than its result can name: one more is Coda\'s to send as the next turn', async t => {
  const c = await setup(t);
  await c.open();
  const answered = c.prompt('tool-round');
  await until(() => c.updates().some(u => u.sessionUpdate === 'tool_call' && u.toolCallId === 'tool-round'));
  const outcomes = [];
  for (let i = 1; i <= 65; i++) outcomes.push((await steer(c, `第 ${i} 条`)).result);
  assert.deepEqual(outcomes.slice(0, 32), Array(32).fill({ outcome: 'injected' }));
  assert.deepEqual(outcomes.slice(32), Array(33).fill({ outcome: 'promptRequired', reason: 'tooManyPending' }));
  await writeFile(join(c.cwd, '.finish-tool'), '');
  assert.deepEqual((await answered).result, { stopReason: 'end_turn' });
  assert.equal(c.said().filter(text => text.startsWith('插话：')).length, 32);
});

test('a prompt stopped while the turn for what was said into it is going ends with that turn, not before', async t => {
  const c = await setup(t);
  await c.open();
  const answered = c.prompt('until-end');
  await until(() => c.said().includes('等着结束'));
  // What is said into it holds its own turn until stopped.
  assert.deepEqual((await steer(c, 'hold')).result, { outcome: 'injected' });
  await writeFile(join(c.cwd, '.end-turn'), '');
  await until(() => c.said().includes('holding'));
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } });
  assert.deepEqual((await answered).result, { stopReason: 'cancelled' });
  const usage = c.out.flatMap((m, i) => m.method === 'session/update' && m.params.update.sessionUpdate === 'usage_update' ? [i] : []);
  assert.equal(usage.length, 2, 'both turns ended');
  assert.ok(usage[1] < c.out.findIndex(m => m.result?.stopReason === 'cancelled'), 'answered as the turn going ended');
});

// Compaction before the cache expires (compaction.mjs): Coda's own lifecycle process decides by what each turn tells of the
// main thread's cache, and Coda asks the session compacted (`_coda/session/compact`). A clock moved by hand, and what a
// response of the main thread says of its context and its cache.
const HOUR_CACHE = { input_tokens: 2, cache_read_input_tokens: 170000, cache_creation_input_tokens: 3000,
  cache_creation: { ephemeral_1h_input_tokens: 3000, ephemeral_5m_input_tokens: 0 } };
const MINUTE = 60_000, iso = time => new Date(time).toISOString();
async function compactable(t, { usage = HOUR_CACHE } = {}) {
  const time = { at: Date.now(), now: () => time.at };
  const c = await setup(t, { now: time.now });
  await c.open();
  c.query.usage = usage;
  return Object.assign(c, { time, ask: (sessionId = c.sessionId) => c.request('_coda/session/compact', { sessionId }),
    told: () => c.updates().filter(u => u.sessionUpdate === 'usage_update').map(u => u._meta?.coda),
    compactions: () => c.updates().filter(u => u.sessionUpdate === 'compaction_update').map(u => u.status) });
}

test('each turn tells Coda when the main thread\'s cache was last used, how large its context is and how long the cache lasts', async t => {
  const c = await compactable(t);
  await c.prompt('hello');
  const first = c.time.at;
  assert.deepEqual(c.told(), [{ lastRequestAt: iso(first), contextTokens: 173002, cacheTtl: 'PT1H' }]);
  c.time.at += 10 * MINUTE;
  c.query.usage = { ...HOUR_CACHE, cache_read_input_tokens: 1000, cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 3000 } };
  await c.prompt('again');
  assert.deepEqual(c.told().at(-1), { lastRequestAt: iso(first + 10 * MINUTE), contextTokens: 4002, cacheTtl: 'PT5M' });
  // A /compact of the user's is a turn of the session, with no request of its own: it says the session compacted since.
  c.time.at += 10 * MINUTE;
  await c.prompt('/compact');
  assert.deepEqual(c.told().at(-1), { lastRequestAt: iso(first + 10 * MINUTE), contextTokens: 9000, cacheTtl: 'PT5M', compactedAt: iso(first + 20 * MINUTE) });
  assert.equal(c.updates().findLast(u => u.sessionUpdate === 'usage_update').used, 9000, 'the meter uses the context left by compaction');
});

test('asked by Coda, a session compacts in a turn of no one\'s that says nothing, and answers how much', async t => {
  const c = await compactable(t);
  await c.prompt('hello');
  const request = c.time.at;
  c.time.at += 54 * MINUTE;
  assert.deepEqual((await c.ask()).result, { compacted: true, before: 180000, after: 9000 });
  assert.deepEqual(c.query.received.map(m => m.message.content), ['hello', '/compact']);
  assert.deepEqual(c.compactions(), ['in_progress', 'completed']);
  assert.deepEqual(c.said(), ['hello']);
  assert.deepEqual(c.waits(), []);
  // The compaction's turn is not one of the session's: its last request stays, and it says the session compacted since.
  assert.deepEqual(c.told().at(-1), { lastRequestAt: iso(request), contextTokens: 9000, cacheTtl: 'PT1H', compactedAt: iso(request + 54 * MINUTE) });
  assert.equal(c.updates().findLast(u => u.sessionUpdate === 'usage_update').used, 9000);
  // A prompt that comes while it compacts runs after it, and is answered by its own turn.
  await c.prompt('again');
  c.query.compactHeld = true;
  const asked = c.ask();
  await until(() => c.compactions().length === 3);
  const after = c.prompt('after');
  await until(() => c.query.received.length === 5);
  c.query.compactHeld = false;
  assert.deepEqual((await asked).result, { compacted: true, before: 180000, after: 9000 });
  assert.deepEqual((await after).result, { stopReason: 'end_turn' });
  assert.deepEqual(c.query.received.map(m => m.message.content), ['hello', '/compact', 'again', '/compact', 'after']);
  assert.deepEqual(c.said(), ['hello', 'again', 'after']);
});

test('when the session ends during a compaction, the prompt waiting behind it is not accepted: the turn going is the compaction\'s', async t => {
  const write = process.stderr.write;
  process.stderr.write = () => true;
  t.after(() => { process.stderr.write = write; });
  const c = await compactable(t);
  await c.prompt('hello');
  c.query.compactHeld = true;
  // The prompt comes before the compaction's init is read, so that init does not open a turn of Claude's own.
  const asked = c.session.compact({ sessionId: c.sessionId }), waiting = c.session.prompt({ prompt: [{ type: 'text', text: 'manual' }] }).catch(error => error);
  await until(() => c.query.received.length === 3 && c.compactions().length === 1);
  c.query.queue.push(() => { throw new Error('killed'); }); c.query.wake?.();
  assert.deepEqual(marked(await waiting), { kind: 'session_ended', input: 'not_accepted' });
  assert.equal((await asked).compacted, false);
});

test('compaction status and boundary finish one entry in either order; the next compaction gets its own', async t => {
  for (const compactBoundaryFirst of [false, true]) await t.test(compactBoundaryFirst ? 'boundary first' : 'status first', async t => {
    const c = await compactable(t);
    c.query.compactBoundaryFirst = compactBoundaryFirst;
    await c.prompt('hello');
    for (let i = 0; i < 2; i++) assert.deepEqual((await c.ask()).result, { compacted: true, before: 180000, after: 9000 });
    const updates = c.updates().filter(u => u.sessionUpdate === 'compaction_update');
    assert.deepEqual(updates.map(u => u.status), ['in_progress', 'completed', 'in_progress', 'completed']);
    assert.equal(updates[0].compactionId, updates[1].compactionId);
    assert.equal(updates[2].compactionId, updates[3].compactionId);
    assert.notEqual(updates[0].compactionId, updates[2].compactionId);
    assert.equal(c.told().at(-1).contextTokens, 9000);
  });
});

test('a prompt stopped while it waits behind a compaction is dropped with it, and never runs', async t => {
  const c = await compactable(t);
  await c.prompt('hello');
  c.query.compactHeld = true;
  const asked = c.ask();
  await until(() => c.compactions().length === 1);
  const queued = c.prompt('stopped');
  await until(() => c.query.received.length === 3);
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } });
  assert.deepEqual((await queued).result, { stopReason: 'cancelled' });
  assert.deepEqual((await asked).result, { compacted: false, reason: '压缩被停止' });
  assert.deepEqual(c.query.interrupts.at(-1), { cancelQueued: true });
  assert.ok(!c.query.entries.some(e => e.text === 'stopped'), 'the prompt never ran');
  assert.deepEqual((await c.prompt('next')).result, { stopReason: 'end_turn' });
  assert.deepEqual(c.said(), ['hello', 'next']);
});

test('a turn of Claude\'s own under way when Coda asks the session compacted stays its own; the compaction is the turn that names its input', async t => {
  const c = await compactable(t);
  await c.prompt('hello');
  // A background command ended, and Claude Code's turn for it is under way: what it says is not read yet when Coda asks.
  await c.emit(system('task_started', { task_id: 'bg-own', run_id: 'run-own', task_type: 'local_bash', description: '后台', is_backgrounded: true }),
    system('task_notification', { task_id: 'bg-own', status: 'completed' }));
  const release = c.query.hold();
  c.query.init();
  c.query.emit({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-own' } });
  c.query.emit({ type: 'assistant', message: { id: 'own-turn', content: [{ type: 'text', text: '后台结果看过了' }] } });
  c.query.emit({ type: 'result', subtype: 'success', is_error: false });
  const asked = c.ask();
  await until(() => c.query.received.some(m => m.message.content === '/compact'));
  release();
  assert.deepEqual((await asked).result, { compacted: true, before: 180000, after: 9000 });
  assert.deepEqual(wait(c, 'bg-own').map(w => w.state), ['waiting', 'handling', 'done']);
  assert.ok(!c.waits().some(w => w.waitId.startsWith('turn-')), 'no turn of no cause');
  assert.deepEqual(c.said(), ['hello', '后台结果看过了']);
  assert.deepEqual(c.compactions(), ['in_progress', 'completed']);
});

test('a compaction dropped with what waits behind a turn of Claude\'s own is answered as not done, and the next can be asked', async t => {
  const c = await compactable(t);
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'bg-q', run_id: 'run-q', task_type: 'local_bash', description: '后台', is_backgrounded: true }),
    system('task_notification', { task_id: 'bg-q', status: 'completed' }));
  // Claude Code's turn for it is under way: what it says is not read yet, and what is given waits behind it.
  const release = c.query.hold(), resume = c.query.pause();
  c.query.init();
  c.query.emit({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-q' } });
  const asked = c.ask();
  await until(() => c.query.received.some(m => m.message.content === '/compact'));
  const queued = c.prompt('stopped');
  await until(() => c.query.received.length === 3);
  c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } });
  assert.deepEqual((await queued).result, { stopReason: 'cancelled' });
  // Answered, rather than waited for for good.
  assert.deepEqual((await Promise.race([asked, delay(3000).then(() => ({ result: '没有答复' }))])).result, { compacted: false, reason: '压缩被取消' });
  c.query.emit({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'interrupt' });
  release(); resume();
  await until(() => wait(c, 'bg-q').at(-1).state === 'done');
  assert.equal(c.session.compacting, null);
  assert.deepEqual((await c.ask()).result, { compacted: true, before: 180000, after: 9000 });
});

test('what a turn of Claude\'s own says of compacting, before the compaction\'s turn, is not the compaction\'s answer', async t => {
  const c = await compactable(t);
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'bg-f', run_id: 'run-f', task_type: 'local_bash', description: '后台', is_backgrounded: true }),
    system('task_notification', { task_id: 'bg-f', status: 'completed' }));
  // That turn's own compacting fails, and a command's output in it is said once the turn ends.
  const release = c.query.hold();
  c.query.init();
  c.query.emit({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-f' } });
  c.query.system('status', { status: 'compacting' });
  c.query.system('status', { status: null, compact_result: 'failed', compact_error: '自动压缩失败' });
  c.query.emit({ type: 'assistant', message: { id: 'own-f', content: [{ type: 'text', text: '后台结果看过了' }] } });
  c.query.system('local_command_output', { content: '那一轮的输出' });
  c.query.emit({ type: 'result', subtype: 'success', is_error: false });
  const asked = c.ask();
  await until(() => c.query.received.some(m => m.message.content === '/compact'));
  release();
  assert.deepEqual((await asked).result, { compacted: true, before: 180000, after: 9000 });
  assert.deepEqual(c.compactions(), ['in_progress', 'failed', 'in_progress', 'completed']);
  assert.deepEqual(wait(c, 'bg-f').map(w => w.state), ['waiting', 'handling', 'done']);
  assert.deepEqual(c.said(), ['hello', '后台结果看过了', '那一轮的输出']);
});

test('a subagent going on while the session compacts opens no turn of Claude\'s own: nothing is left waiting after it', async t => {
  const c = await compactable(t);
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'sub-1', tool_use_id: 'tool-sub', task_type: 'local_agent', description: '子 Agent', is_backgrounded: true }));
  c.query.compactHeld = true;
  const asked = c.ask();
  await until(() => c.compactions().length === 1);
  // What it says, and what it asks, while the compaction goes.
  c.query.emit({ type: 'assistant', parent_tool_use_id: 'tool-sub', message: { id: 'sub-said', content: [{ type: 'text', text: '子 Agent 进展' }] } });
  const permitted = c.query.options.canUseTool('Bash', { command: 'ls' }, { signal: new AbortController().signal, agentID: 'sub-1', toolUseID: 'sub-tool' });
  const request = await c.asked('session/request_permission');
  assert.equal(request.params.sessionId, 'tool-sub');
  c.answer(request.id, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  assert.equal((await permitted).behavior, 'allow');
  c.query.compactHeld = false;
  assert.deepEqual((await asked).result, { compacted: true, before: 180000, after: 9000 });
  assert.ok(!c.session.waits.unclaimed, 'no turn of Claude\'s own left to claim');
  assert.deepEqual(c.said('tool-sub'), ['子 Agent 进展']);
  // Nothing of a turn of no cause: the next compaction is taken, and a prompt after it is only that prompt.
  assert.deepEqual((await c.ask()).result, { compacted: true, before: 180000, after: 9000 });
  assert.deepEqual((await c.prompt('after')).result, { stopReason: 'end_turn' });
  assert.ok(!c.waits().some(w => w.waitId.startsWith('turn-')), 'no turn of no cause');
});

// A compaction Coda asks for whose turn the test says (compactManual): asked, its input taken, its init said.
async function manualCompaction(c) {
  c.query.compactManual = true;
  const asked = c.ask();
  await until(() => c.session.compacting && c.query.inputId === c.session.compacting.id);
  return { asked, id: c.session.compacting.id };
}
// As a compaction Coda asked for went on a session idle, when the account's weekly limit was used up: Claude Code says the
// limit as Claude's, streamed and complete, then the result that names the compaction's input, and goes idle.
const WEEKLY = 'You\'ve hit your weekly limit · resets Dec 3, 9am';
const limited = id => [
  system('status', { status: 'compacting' }),
  { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', utilization: 1, resetsAt: 4102444800 } },
  system('status', { status: null, compact_result: 'failed', compact_error: WEEKLY }),
  { type: 'stream_event', event: { type: 'message_start', message: { id: 'limit-said' } } },
  { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
  { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: WEEKLY } } },
  { type: 'assistant', error: 'rate_limit', message: { id: 'limit-said', model: '<synthetic>', content: [{ type: 'text', text: WEEKLY }] } },
  { type: 'result', subtype: 'success', is_error: true, result: WEEKLY, user_message_uuid: id, user_message_uuids: [id], usage: {}, modelUsage: {}, total_cost_usd: 0 },
  system('session_state_changed', { state: 'idle' }),
];

test('a compaction Coda asked for that fails on a limit opens no turn of Claude\'s own: nothing handled, its error not said, and it answers why', async t => {
  await t.test('as it went', async t => {
    const c = await compactable(t);
    await c.prompt('hello');
    const { asked, id } = await manualCompaction(c);
    await c.emit(...limited(id));
    const { result } = await asked;
    assert.equal(result.compacted, false);
    assert.match(result.reason, /weekly limit/);
    assert.deepEqual(c.waits(), [], 'no turn of Claude\'s own');
    assert.deepEqual(c.said(), ['hello']);
    assert.deepEqual(c.compactions(), ['in_progress', 'failed']);
    assert.equal(c.session.execution, 'idle');
    assert.deepEqual((await c.prompt('after')).result, { stopReason: 'end_turn' });
    assert.deepEqual(c.said(), ['hello', 'after']);
    assert.deepEqual(c.waits(), []);
  });
  await t.test('only what it said says why', async t => {
    const c = await compactable(t);
    await c.prompt('hello');
    const { asked, id } = await manualCompaction(c);
    await c.emit(system('status', { status: 'compacting' }),
      { type: 'assistant', error: 'rate_limit', message: { id: 'limit-said', content: [{ type: 'text', text: WEEKLY }] } },
      { type: 'result', subtype: 'success', is_error: true, user_message_uuid: id, user_message_uuids: [id], usage: {} },
      system('session_state_changed', { state: 'idle' }));
    assert.deepEqual((await asked).result, { compacted: false, reason: WEEKLY });
    assert.deepEqual(c.waits(), []);
    assert.deepEqual(c.said(), ['hello']);
  });
});

test('a compaction failing on a limit takes up neither a task that ended nor a wakeup due', async t => {
  const c = await compactable(t);
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'bg-done', run_id: 'run-done', task_type: 'local_bash', description: '后台', is_backgrounded: true }),
    system('task_notification', { task_id: 'bg-done', status: 'completed' }));
  await c.query.stop([{ id: 'cron-due', schedule: '* * * * *', recurring: true, prompt: '每分钟看看' }]);
  const { asked, id } = await manualCompaction(c);
  await c.emit(...limited(id));
  assert.equal((await asked).result.compacted, false);
  assert.deepEqual(wait(c, 'bg-done').map(w => w.state), ['waiting', 'done'], 'let go as the session idles, never handled');
  assert.deepEqual(wait(c, 'cron-due').map(w => w.state), ['waiting']);
  assert.ok(!c.waits().some(w => w.waitId.startsWith('turn-')), 'no turn of no cause');
  assert.deepEqual(c.said(), ['hello']);
});

test('what a subagent says while a compaction fails is said in its session at once', async t => {
  const c = await compactable(t);
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'sub-1', tool_use_id: 'tool-sub', task_type: 'local_agent', description: '子 Agent', is_backgrounded: true }));
  const { asked, id } = await manualCompaction(c);
  const messages = limited(id);
  await c.emit(...messages.slice(0, -2), { type: 'assistant', parent_tool_use_id: 'tool-sub', message: { id: 'sub-said', content: [{ type: 'text', text: '子 Agent 进展' }] } });
  assert.deepEqual(c.said('tool-sub'), ['子 Agent 进展'], 'before the compaction\'s result');
  await c.emit(...messages.slice(-2));
  assert.equal((await asked).result.compacted, false);
  assert.deepEqual(wait(c, 'sub-1').map(w => w.state), ['waiting']);
  assert.ok(!c.waits().some(w => w.waitId.startsWith('turn-')), 'no turn of no cause');
  assert.deepEqual(c.said(), ['hello']);
});

test('a turn of Claude\'s own that runs ahead of a compaction is its own, said in order, whether or not it first says what woke it', async t => {
  for (const woken of [true, false]) await t.test(woken ? 'woken by a notice' : 'saying first', async t => {
    const c = await compactable(t);
    await c.prompt('hello');
    await c.emit(system('task_started', { task_id: 'bg-own', run_id: 'run-own', task_type: 'local_bash', description: '后台', is_backgrounded: true }),
      system('task_notification', { task_id: 'bg-own', status: 'completed' }));
    // Not read yet when Coda asks: the compaction runs after it.
    const release = c.query.hold();
    c.query.init();
    if (woken) c.query.emit({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-own' } });
    c.query.emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'own-turn' } } });
    c.query.emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
    c.query.emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '后台结果' } } });
    c.query.emit({ type: 'assistant', message: { id: 'own-turn', content: [{ type: 'text', text: '后台结果看过了' }] } });
    c.query.emit({ type: 'result', subtype: 'success', is_error: false });
    const asked = c.ask();
    await until(() => c.query.received.some(m => m.message.content === '/compact'));
    release();
    assert.deepEqual((await asked).result, { compacted: true, before: 180000, after: 9000 });
    assert.deepEqual(wait(c, 'bg-own').map(w => w.state), ['waiting', 'handling', 'done']);
    assert.deepEqual(c.said(), ['hello', '后台结果', '看过了']);
    const handling = c.out.findIndex(m => m.method === '_coda/wait' && m.params.state === 'handling');
    assert.ok(handling < c.out.findIndex(m => m.method === 'session/update' && m.params.update.content?.text === '后台结果'), 'what it handles comes first');
    assert.ok(!c.waits().some(w => w.waitId.startsWith('turn-')), 'no turn of no cause');
  });
});

test('as the native loop goes idle, what the main session still handles leaves it: as it ended, back to waiting, or as not known', async t => {
  const c = await compactable(t);
  // Wakeups' times are read by the session's clock: the next minute is known.
  c.time.at = new Date(2026, 10, 30, 10, 15, 30).getTime();
  await c.prompt('hello');
  // What goes on in the background throughout, and is not touched.
  await c.emit(system('task_started', { task_id: 'bg-run', task_type: 'local_bash', description: '一直在跑', is_backgrounded: true }),
    system('task_started', { task_id: 'sub-run', tool_use_id: 'tool-sub-run', task_type: 'local_agent', description: '子 Agent', is_backgrounded: true }));
  // Each turn of Claude's own misses its result, and the loop says idle.
  const leftOver = (...messages) => { c.query.init(); return c.emit(...messages, system('session_state_changed', { state: 'idle' })); };
  // A turn of no cause that said something.
  await leftOver({ type: 'assistant', message: { id: 'own-1', content: [{ type: 'text', text: '自己继续' }] } });
  // A task that ended, failed.
  await c.emit(system('task_started', { task_id: 'bg-failed', task_type: 'local_bash', description: '失败的', is_backgrounded: true }),
    system('task_notification', { task_id: 'bg-failed', status: 'failed' }));
  await leftOver({ type: 'assistant', message: { id: 'own-2', content: [{ type: 'text', text: '看失败' }] } });
  // A task named by the notice that woke it, whose end is not known.
  await c.emit(system('task_started', { task_id: 'bg-live', run_id: 'run-live', task_type: 'local_bash', description: '结果不明', is_backgrounded: true }));
  await leftOver({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-live' } });
  // A recurring wakeup due.
  await c.query.stop([{ id: 'cron-r', schedule: '* * * * *', recurring: true, prompt: '每分钟看看' }]);
  await leftOver({ type: 'assistant', message: { id: 'own-3', content: [{ type: 'text', text: '定时到了' }] } });
  assert.deepEqual(wait(c, 'turn-1').map(w => w.state), ['handling'], 'told nothing it did not know');
  assert.deepEqual(wait(c, 'bg-failed').map(w => w.state), ['waiting', 'handling', 'failed']);
  assert.deepEqual(wait(c, 'bg-live').map(w => w.state), ['waiting', 'handling']);
  const cron = wait(c, 'cron-r');
  assert.deepEqual(cron.map(w => w.state), ['waiting', 'handling', 'waiting']);
  assert.equal(cron.at(-1).at, new Date(2026, 10, 30, 10, 16).toISOString());
  assert.deepEqual(wait(c, 'bg-run').map(w => w.state), ['waiting']);
  assert.deepEqual(wait(c, 'sub-run').map(w => w.state), ['waiting']);
  assert.equal(c.session.waits.handling, false);
  // Kept by session (the main session's: none) and wait.
  assert.deepEqual([...c.session.waits.exited], ['\nturn-1', '\nbg-live']);
  assert.equal(c.session.execution, 'idle');
  // That a task not known left the list says nothing of how it went; its end, told later, does.
  await c.emit(system('background_tasks_changed', { tasks: [{ task_id: 'bg-run', task_type: 'local_bash', description: '一直在跑' }] }));
  assert.deepEqual(wait(c, 'bg-live').map(w => w.state), ['waiting', 'handling']);
  await c.emit(system('task_notification', { task_id: 'bg-live', status: 'failed' }));
  assert.deepEqual(wait(c, 'bg-live').map(w => w.state), ['waiting', 'handling', 'failed']);
  assert.deepEqual([...c.session.waits.exited], ['\nturn-1']);
  assert.deepEqual(wait(c, 'bg-run').map(w => w.state), ['waiting']);
  // No turn is left going: the session compacts, and takes a prompt.
  assert.deepEqual((await c.ask()).result, { compacted: true, before: 180000, after: 9000 });
  assert.deepEqual((await c.prompt('after')).result, { stopReason: 'end_turn' });
  assert.equal(c.session.execution, 'idle');
});

test('a prompt given while a compaction goes is told nothing the compaction said, whether it came before its init was read or after', async t => {
  for (const before of [true, false]) await t.test(before ? 'before the init' : 'after the init', async t => {
    const c = await compactable(t);
    await c.prompt('hello');
    const release = before ? c.query.hold() : null;
    const { asked, id } = await manualCompaction(c);
    if (!before) await c.emit();
    // What is given waits behind the compaction, as Claude Code runs it after.
    const resume = c.query.pause();
    const after = c.prompt('after');
    await until(() => c.query.received.length === 3);
    release?.();
    await c.emit(...limited(id));
    assert.equal((await asked).result.compacted, false);
    assert.deepEqual(c.said(), ['hello']);
    resume();
    assert.deepEqual((await after).result, { stopReason: 'end_turn' });
    assert.deepEqual(c.said(), ['hello', 'after']);
    assert.deepEqual(c.waits(), []);
  });
});

test('a turn that opens and says nothing before the loop goes idle takes up nothing, and leaves no turn going', async t => {
  const c = await compactable(t);
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'bg-idle', task_type: 'local_bash', description: '后台', is_backgrounded: true }),
    system('task_notification', { task_id: 'bg-idle', status: 'completed' }));
  await c.query.stop([{ id: 'cron-once', schedule: '47 11 23 9 *', recurring: false, prompt: '以后看看' }]);
  for (let i = 0; i < 2; i++) { c.query.init(); await c.emit(system('session_state_changed', { state: 'idle' })); }
  assert.deepEqual(wait(c, 'bg-idle').map(w => w.state), ['waiting', 'done'], 'let go as the session idles, never handled');
  assert.deepEqual(wait(c, 'cron-once').map(w => w.state), ['waiting']);
  assert.ok(!c.waits().some(w => w.waitId.startsWith('turn-')), 'no turn of no cause');
  assert.deepEqual((await c.ask()).result, { compacted: true, before: 180000, after: 9000 });
});

test('a compaction that fails says why by what its main thread said, streamed or whole, before only that it failed', async t => {
  const fails = async (t, ...said) => {
    const c = await compactable(t);
    await c.prompt('hello');
    const { asked, id } = await manualCompaction(c);
    await c.emit(system('status', { status: 'compacting' }), system('status', { status: null, compact_result: 'failed' }), ...said,
      { type: 'result', subtype: 'success', is_error: false, user_message_uuid: id, user_message_uuids: [id], usage: {} },
      system('session_state_changed', { state: 'idle' }));
    const { result } = await asked;
    assert.deepEqual(c.said(), ['hello']);
    assert.deepEqual(c.waits(), []);
    return result;
  };
  const streamed = [{ type: 'stream_event', event: { type: 'message_start', message: { id: 'limit-said' } } },
    { type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: WEEKLY.slice(0, 10) } } },
    { type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: WEEKLY.slice(10) } } }];
  await t.test('streamed only', async t => assert.deepEqual(await fails(t, ...streamed), { compacted: false, reason: WEEKLY }));
  await t.test('streamed and whole, said once', async t => assert.deepEqual(await fails(t, ...streamed,
    { type: 'assistant', error: 'rate_limit', message: { id: 'limit-said', content: [{ type: 'text', text: WEEKLY }] } }), { compacted: false, reason: WEEKLY }));
  await t.test('nothing said', async t => assert.deepEqual(await fails(t), { compacted: false, reason: '压缩失败' }));
});

test('a session that cannot compact now, or whose compaction fails or compacts nothing, says why', async t => {
  await t.test('a turn going', async t => {
    const c = await compactable(t);
    await c.prompt('hello');
    const held = c.prompt('hold'); await until(() => c.said().includes('holding'));
    assert.deepEqual((await c.ask()).result, { compacted: false, reason: '会话正在进行一轮' });
    c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } }); await held;
  });
  await t.test('a failure, and nothing to compact', async t => {
    const c = await compactable(t);
    c.query.compactFails = true;
    await c.prompt('hello');
    assert.deepEqual((await c.ask()).result, { compacted: false, reason: 'API Error' });
    assert.deepEqual(c.compactions(), ['in_progress', 'failed']);
    Object.assign(c.query, { compactFails: false, compactSays: 'Not enough messages to compact.' });
    assert.deepEqual((await c.ask()).result, { compacted: false, reason: 'Not enough messages to compact.' });
    assert.deepEqual(c.said(), ['hello']);
  });
  await t.test('another session', async t => {
    const c = await compactable(t);
    assert.equal((await c.ask('other')).error.code, -32602);
  });
});

// What the SDK sends that is not registered (registry.mjs), within a turn of Coda's: a new kind of message, of system message,
// of content block in an assistant's and in a user's message, of result; and what is registered as not shown.
const unregisteredTurn = c => [
  system('brand_new', { content: '新的提示' }), system('brand_new', { content: '又一条' }), { type: 'new_kind', data: 1 },
  system('hook_started', { hook_id: 'h' }), { type: 'tool_progress', tool_use_id: 't' }, system('post_turn_summary'),
  system('dev_intent', { kind: 'ios_app', trigger: 'xcode_project' }), { type: 'command_lifecycle', command_uuid: 'c', state: 'queued' },
  system('permission_check_status', { tool_use_id: 't', status: 'checking' }), system('permission_check_status', { tool_use_id: 't', status: 'done' }),
  system('session_title_changed', { title: '内部标题' }), system('vcs_state_changed', { kind: 'commit', cwd: '/tmp/x', branch: 'main' }),
  system('code_change_published', { provider: 'github', url: 'https://example.com/pr/1', repo: 'o/r', identifier: '1', action: 'opened' }),
  system('per_turn_effort_changed', { per_turn_effort_active: false }), system('peer_message_hold', { state: 'held', preview: '同伴消息预览' }),
  system('feedback_draft_queued', { draft_id: 'd', title: '反馈标题', details_preview: '反馈细节预览' }),
  { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: '说话' }, { type: 'novel', text: '新块里的话' }, { type: 'opaque' }, { type: 'redacted_thinking', data: 'x' }] } },
  { type: 'user', message: { content: [{ type: 'mystery', content: [{ type: 'text', text: '用户块的字' }] }, { type: 'image', source: {} }] } },
  { type: 'result', subtype: 'error_new_kind', is_error: true, errors: ['新的失败'], user_message_uuid: c.query.inputId }];
const reports = c => c.out.filter(m => m.method === '_coda/unrecognized').map(m => m.params);

test('what the SDK sends that is not registered is told to Coda once a name, its text said but a user\'s message\'s; a native tool not known is told too', async t => {
  const c = await setup(t);
  await c.open({}, { _meta: { coda: { unrecognized: {} } } });
  // The known tools one short: that one is new here. An MCP server's are the user's, never compared.
  KNOWN_TOOLS.delete('Bash'); t.after(() => KNOWN_TOOLS.add('Bash'));
  const pending = c.prompt('manual'); await until(() => c.query.inputId);
  await c.emit(system('init', { tools: ['Read', 'Bash', 'mcp__coda__send'] }), system('init', { tools: ['Bash'] }), ...unregisteredTurn(c));
  assert.equal((await pending).error.message, '新的失败', 'a result of a new subtype ends the turn as any result does');
  const sessionId = c.sessionId, lost = name => ({ sessionId, kind: 'output', name, lost: true, detail: `Claude Code 发来了入口还不认识的内容（${name}），没有显示出来` });
  assert.deepEqual(reports(c), [
    { sessionId, kind: 'tool', name: 'tool:Bash', lost: false },
    { sessionId, kind: 'output', name: 'sdk:system/brand_new', lost: false },
    lost('sdk:new_kind'),
    { sessionId, kind: 'output', name: 'block:novel', lost: false },
    lost('block:opaque'),
    // A user's message is the model's input: its text is not Claude's to say.
    lost('block:mystery'),
    { sessionId, kind: 'output', name: 'sdk:result/error_new_kind', lost: false }]);
  assert.deepEqual(c.said(), ['新的提示', '又一条', '说话', '新块里的话']);
});

test('a client that has not said it takes them is told nothing of what is not registered, which is said all the same', async t => {
  const c = await setup(t);
  await c.open();
  const pending = c.prompt('manual'); await until(() => c.query.inputId);
  await c.emit(system('init', { tools: ['BrandNewTool'] }), ...unregisteredTurn(c));
  await pending;
  assert.deepEqual(reports(c), []);
  assert.deepEqual(c.said(), ['新的提示', '又一条', '说话', '新块里的话']);
});

// What the MCP servers' environment holds (Coda's token) stays out of the command line (plugins/claude/README.md「MCP 配置不进命令行」).
const SERVERS = [{ name: 'coda', command: 'node', args: ['shim.mjs'], env: [{ name: 'CODA_TOKEN', value: 'placeholder-not-a-token' }] }];
const mcpFile = query => query.options.extraArgs['mcp-config'];

test('MCP servers go to Claude in a file only this user reads, by path: the same file in every query, deleted with the session', async t => {
  const service = await modelService(t);
  const c = await setup(t, { env: service.env });
  await c.open({ mcpServers: SERVERS });
  const first = c.query, file = mcpFile(first), dir = dirname(file);
  assert.equal(first.options.mcpServers, undefined);
  assert.deepEqual(Object.keys(first.options.extraArgs), ['mcp-config']);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { mcpServers: { coda: { command: 'node', args: ['shim.mjs'], env: { CODA_TOKEN: 'placeholder-not-a-token' } } } });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  // A query of another model service (reroute) reads the same file.
  await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'magpie/anthropic/fake/alpha' });
  await c.prompt('hello');
  const second = queries.get(c.sessionId);
  assert.notEqual(second, first);
  assert.equal(mcpFile(second), file);
  assert.equal(second.options.mcpServers, undefined);
  assert.equal(existsSync(file), true);
  await c.session.close();
  assert.equal(existsSync(dir), false);
});

test('a query that ends with an error tells the turn going and the log why as an ended session, and later prompts are refused as not accepted with that reason', async t => {
  const logged = [], write = process.stderr.write;
  process.stderr.write = chunk => { logged.push(String(chunk)); return true; };
  t.after(() => { process.stderr.write = write; });
  let ended = 0;
  const c = await setup(t, { onEnded: () => { ended++; } });
  await c.open();
  const reason = 'Claude Code process exited with code 1\nstderr: TCC denied';
  const pending = c.prompt('manual'); await until(() => c.query.inputId);
  c.query.queue.push(() => { throw new Error(reason); }); c.query.wake?.();
  const failed = await pending;
  assert.equal(failed.error.message, `Claude 会话已结束：${reason}`);
  assert.deepEqual(marked(failed.error), { kind: 'session_ended', input: 'accepted' }, 'its turn was running: the input was taken');
  assert.equal(ended, 1);
  assert.ok(logged.includes(`Claude 会话结束：${reason}\n`));
  const refused = await c.prompt('again');
  assert.deepEqual([refused.error.code, refused.error.message], [-32001, `Claude 会话未在运行：${reason}`]);
  assert.deepEqual(marked(refused.error), { kind: 'session_ended', input: 'not_accepted' });
  assert.equal(c.query.received.length, 1, 'the refused input never went into the query');
  // A setting is refused with the reason too, without a mark: it has no input.
  const config = await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'mode', value: 'plan' });
  assert.equal(config.error.message, `Claude 会话未在运行：${reason}`);
  assert.equal(config.error.data, undefined);
});

test('when the session ends with the turn over and a message of it not taken (held), the prompt is accepted and the ones queued behind it are not', async t => {
  const write = process.stderr.write;
  process.stderr.write = () => true;
  t.after(() => { process.stderr.write = write; });
  const c = await setup(t);
  await c.open();
  const first = c.prompt('hold-idle:until-end');
  await until(() => c.said().includes('等着结束'));
  assert.deepEqual((await steer(c, '再补一句')).result, { outcome: 'injected' });
  await writeFile(join(c.cwd, '.end-turn'), '');
  await resulted(c);
  const second = c.prompt('manual'); await until(() => c.session.prompts.size === 2);
  c.query.queue.push(() => { throw new Error('killed'); }); c.query.wake?.();
  assert.deepEqual(marked((await first).error), { kind: 'session_ended', input: 'accepted' });
  assert.deepEqual(marked((await second).error), { kind: 'session_ended', input: 'not_accepted' });
});

test('a query that ends without an error says so, and a session Coda closes is not logged as an end', async t => {
  const logged = [], write = process.stderr.write;
  process.stderr.write = chunk => { logged.push(String(chunk)); return true; };
  t.after(() => { process.stderr.write = write; });
  const c = await setup(t);
  await c.open();
  c.query.closed = true; c.query.wake?.();
  await until(() => c.session.phase === 'ended');
  const refused = await c.prompt('again');
  assert.equal(refused.error.message, 'Claude 会话未在运行：Claude SDK 查询结束，没有给出错误');
  assert.deepEqual(marked(refused.error), { kind: 'session_ended', input: 'not_accepted' });
  assert.deepEqual(logged, ['Claude 会话结束：Claude SDK 查询结束，没有给出错误\n']);
  const d = await setup(t);
  await d.open(); logged.length = 0;
  await d.session.close();
  assert.deepEqual(logged, []);
  assert.equal((await d.prompt('again')).error.message, 'Claude 会话未在运行：Coda 关闭了会话');
});

test('when the session ends, the prompt whose turn runs is accepted, the ones queued behind it are not, and with no turn going nothing is said', async t => {
  const write = process.stderr.write;
  process.stderr.write = () => true;
  t.after(() => { process.stderr.write = write; });
  const c = await setup(t);
  await c.open();
  const first = c.prompt('manual'); await until(() => c.query.inputId);
  const second = c.prompt('manual'); await until(() => c.query.received.length === 2);
  c.query.queue.push(() => { throw new Error('killed'); }); c.query.wake?.();
  assert.deepEqual(marked((await first).error), { kind: 'session_ended', input: 'accepted' });
  assert.deepEqual(marked((await second).error), { kind: 'session_ended', input: 'not_accepted' });
  // Given to a query that ends before any turn of it began: whether it was read cannot be told.
  const d = await setup(t);
  await d.open();
  d.send({ id: 'p', method: 'session/prompt', params: { sessionId: d.sessionId, prompt: [{ type: 'text', text: 'manual' }] } });
  await until(() => d.session.prompts.size);
  d.session.turning = false; d.session.end(d.session.query, new Error('killed'));
  assert.deepEqual(marked((await until(() => d.out.find(m => m.id === 'p'))).error), { kind: 'session_ended' });
});

test('the MCP servers\' file is deleted when the session ends of itself, and when it fails to start', async t => {
  const service = await modelService(t);
  const sdk = fixtureSdk(), make = sdk.query;
  let started = 0, ended = 0;
  sdk.query = options => { if (++started === 1) return make(options); throw new TypeError('cannot start'); };
  const c = await setup(t, { env: service.env, sdk, onEnded: () => { ended++; } });
  await c.open({ mcpServers: SERVERS });
  const dir = dirname(mcpFile(c.query));
  await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'magpie/anthropic/fake/alpha' });
  await c.prompt('hello');
  assert.equal(ended, 1);
  assert.equal(existsSync(dir), false);
  // The first query never says it is ready: the session is closed by the failed start.
  const hung = fixtureSdk(); let kept;
  hung.query = ({ options }) => { kept = options; return { closed: false, initializationResult: () => new Promise(() => {}), close() { this.closed = true; this.wake?.(); },
    async *[Symbol.asyncIterator]() { await new Promise(resolve => { this.wake = resolve; }); } }; };
  const d = await setup(t, { sdk: hung, initializationTimeoutMs: 50 });
  await d.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const failed = await d.request('session/new', { cwd: d.cwd, mcpServers: SERVERS });
  assert.equal(failed.error?.code, -32001);
  assert.equal(existsSync(dirname(kept.extraArgs['mcp-config'])), false);
});

test('a session without MCP servers makes no directory and passes no argument', async t => {
  const c = await setup(t);
  await c.open({ mcpServers: [{ name: 'remote', type: 'http', url: 'https://example.invalid', headers: [] }] });
  assert.equal(c.query.options.extraArgs, undefined);
  assert.equal(c.query.options.mcpServers, undefined);
  assert.equal(c.session.mcpDir, undefined);
  const e = await setup(t);
  await e.open();
  assert.equal(e.query.options.extraArgs, undefined);
  assert.equal(e.session.mcpDir, undefined);
});

test('ACP 2 stable v1 preserves Coda request fields through the registered parsers', async t => {
  const c = await setup(t);
  const meta = { coda: { review: { id: 'review' } }, steering: { idleBehavior: 'promptRequired' } };
  await c.request('initialize', { protocolVersion: 1, clientCapabilities: { _meta: { coda: { unrecognized: {} } } }, _meta: meta });
  assert.equal(c.session.unrecognized.taken, true);
  const sessionId = 'session', prompt = [{ type: 'text', text: 'hello', _meta: meta }];
  const base = { sessionId, _meta: meta };
  const systemPrompt = { mode: 'append', content: [{ type: 'text', text: 'instructions' }] };
  const opened = { cwd: c.cwd, mcpServers: [{ name: 'coda', command: 'node', args: ['shim.mjs'], env: [{ name: 'A', value: 'B' }], _meta: meta }],
    additionalDirectories: ['/tmp'], systemPrompt, _meta: meta };
  for (const [method, handler, params] of [
    ['session/new', 'open', opened], ['session/load', 'open', { ...opened, sessionId }],
    ['session/prompt', 'prompt', { ...base, prompt }], ['_session/steering', 'steer', { ...base, prompt }],
    ['_coda/wait/stop', 'stopWait', { ...base, waitId: 'task' }], ['_coda/session/compact', 'compact', base],
  ]) {
    let received;
    c.session[handler] = value => { received = value; return {}; };
    assert.ok((await c.request(method, params)).result, method);
    assert.deepEqual(received, params, method);
  }
  let configured;
  c.session.configure = (id, value) => { configured = [id, value]; return {}; };
  assert.ok((await c.request('session/set_config_option', { ...base, configId: 'effort', value: 'high' })).result);
  assert.deepEqual(configured, ['effort', 'high']);
  assert.ok((await c.request('session/set_mode', { ...base, modeId: 'auto' })).result);
  assert.deepEqual(configured, ['mode', 'auto']);
});

test('MCP tasks use ordinary waits when backgrounded, complete and stop by their native id', async t => {
  const c = await setup(t);
  await c.open();
  await c.emit(system('task_started', { task_id: 'mcp', task_type: 'mcp_task', tool_use_id: 'call', description: 'MCP job', is_backgrounded: false }));
  assert.deepEqual(wait(c, 'mcp'), []);
  await c.emit(system('task_updated', { task_id: 'mcp', patch: { is_backgrounded: true } }));
  assert.equal(wait(c, 'mcp')[0].kind, 'task');
  assert.equal(wait(c, 'mcp')[0].toolCallId, 'call');
  await c.emit(system('task_notification', { task_id: 'mcp', status: 'completed' }), system('session_state_changed', { state: 'idle' }));
  assert.equal(wait(c, 'mcp').at(-1).state, 'done');
  await c.emit(system('background_tasks_changed', { tasks: [{ task_id: 'mcp-stop', task_type: 'mcp_task', description: 'stop me' }] }));
  let stopped;
  c.query.stopTask = async id => { stopped = id; };
  assert.ok((await c.request('_coda/wait/stop', { sessionId: c.sessionId, waitId: 'mcp-stop' })).result);
  assert.equal(stopped, 'mcp-stop');
});

test('session writes lost is intentionally ignored after a result, without unrecognized output or changing that result', async t => {
  const c = await setup(t);
  await c.request('initialize', { protocolVersion: 1, clientCapabilities: { _meta: { coda: { unrecognized: {} } } } });
  const opened = (await c.request('session/new', { cwd: c.cwd, mcpServers: [] })).result;
  c.sessionId = opened.sessionId; c.query = queries.get(opened.sessionId);
  const result = await c.prompt('hello');
  const before = c.out.length;
  for (const error_code of ['ENOSPC', 'EDQUOT'])
    await c.emit(system('session_writes_lost', { error_code, lost: ['transcript', 'global_config'], transcript_session_ids: [c.sessionId] }));
  assert.deepEqual(result.result, { stopReason: 'end_turn' });
  assert.deepEqual(c.out.slice(before).filter(m => m.method), []);
});

test('new startup failure reasons retain their errors, and credential expiry does not alter results', async t => {
  for (const reason of [null, 'sandbox_required_unavailable', 'initialize_not_first', 'config_file_invalid']) await t.test(reason ?? 'success', async t => {
    const c = await setup(t); await c.open();
    c.session.unrecognized.taken = true;
    const pending = c.prompt('manual'); await until(() => c.query.inputId);
    await c.emit({ type: 'result', subtype: reason ? 'error_during_execution' : 'success', is_error: !!reason,
      ...(reason ? { startup_failure_reason: reason, errors: [`startup: ${reason}`] } : {}),
      credential_expires_at: '2026-12-01T00:00:00Z', user_message_uuid: c.query.inputId });
    const reply = await pending;
    if (reason) assert.equal(reply.error.message, `startup: ${reason}`);
    else assert.deepEqual(reply.result, { stopReason: 'end_turn' });
    assert.deepEqual(c.out.filter(m => m.method === '_coda/unrecognized'), []);
  });
});

test('native tools observed with SDK 0.3.322 use generic tool calls without unrecognized reports', async t => {
  const c = await setup(t); await c.open();
  c.session.unrecognized.taken = true;
  const names = ['ArtifactComments', 'ArtifactData', 'DesignSync', 'SendToProject', 'SendToProjectContext'];
  await c.emit(system('init', { tools: names }));
  for (const name of names) {
    await c.emit({ type: 'assistant', message: { id: name, content: [{ type: 'tool_use', id: name, name, input: {} }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: name, content: 'ok' }] } });
    assert.equal(c.updates().find(u => u.sessionUpdate === 'tool_call' && u.toolCallId === name).title, name);
    assert.equal(c.updates().findLast(u => u.toolCallId === name).status, 'completed');
  }
  assert.deepEqual(c.out.filter(m => m.method === '_coda/unrecognized'), []);
});

// Coda's check of how the session stands (docs/agent-protocol.md「会话状态对账」), as the protocol has its request and answer;
// read only: nothing is told meanwhile.
async function checked(c, { sessionId = c.sessionId, ...params } = {}) {
  const sent = { sessionId, ...params }, told = c.waits().length;
  assert.equal(agentMessageProblem('_coda/session/state', sent), null);
  const reply = await c.request('_coda/session/state', sent);
  assert.equal(agentResultProblem('_coda/session/state', reply.result), null, JSON.stringify(reply));
  assert.equal(c.waits().length, told, 'nothing told while checking');
  return reply.result;
}

test('_coda/session/state says the main loop running, asking, idle, or not known before the SDK says or while the session moves', async t => {
  await t.test('as the session goes', async t => {
    const c = await setup(t); await c.open();
    assert.deepEqual(await checked(c), { execution: 'unknown', waits: [] }, 'nothing said yet is not idle');
    await c.prompt('hello');
    assert.deepEqual(await checked(c), { execution: 'idle', waits: [] });
    const held = c.prompt('hold'); await until(() => c.said().includes('holding'));
    assert.equal((await checked(c)).execution, 'running');
    await c.emit(system('session_state_changed', { state: 'requires_action' }));
    assert.equal((await checked(c)).execution, 'requires_action');
    c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } }); await held;
    assert.equal((await checked(c)).execution, 'idle');
    // An approval asked of Coda, whatever the SDK last said.
    const asking = c.prompt('permission');
    const request = await c.asked('session/request_permission');
    assert.equal((await checked(c)).execution, 'requires_action');
    c.answer(request.id, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
    await asking;
    // A turn of Claude's own opened is running though the SDK has not said so.
    await c.emit(system('init', { session_id: c.sessionId }));
    assert.equal((await checked(c)).execution, 'running');
    await c.emit({ type: 'result', subtype: 'success', is_error: false }, system('session_state_changed', { state: 'idle' }));
    assert.equal((await checked(c)).execution, 'idle');
  });
  await t.test('while the session moves to another query', async t => {
    const service = await modelService(t);
    const sdk = fixtureSdk(), info = sdk.getSessionInfo;
    let release, asked;
    const reading = new Promise(resolve => { asked = resolve; });
    sdk.getSessionInfo = (...args) => { asked(); return new Promise(resolve => { release = () => resolve(info(...args)); }); };
    const c = await setup(t, { env: service.env, sdk });
    await c.open();
    await c.prompt('hello');
    await c.request('session/set_config_option', { sessionId: c.sessionId, configId: 'model', value: 'magpie/anthropic/fake/alpha' });
    const moved = c.prompt('again');
    await reading;
    assert.equal((await checked(c)).execution, 'unknown');
    release();
    assert.deepEqual((await moved).result.stopReason, 'end_turn');
  });
  await t.test('refused: a session not its own, or what is not a check', async t => {
    const c = await setup(t); await c.open();
    // A wait asked twice in one check is not one (uniqueItems).
    const twice = { sessionId: c.sessionId, handlingWaitIds: ['nope', 'bg-1', 'nope'] };
    assert.notEqual(agentMessageProblem('_coda/session/state', twice), null);
    for (const params of [{ sessionId: 'other' }, {}, { sessionId: '' }, { sessionId: c.sessionId, handlingWaitIds: 'bg-1' },
      { sessionId: c.sessionId, handlingWaitIds: [1] }, { sessionId: c.sessionId, handlingWaitIds: Array.from({ length: 201 }, (_, i) => `w-${i}`) }, twice])
      assert.equal((await c.request('_coda/session/state', params)).error.code, -32602, JSON.stringify(params).slice(0, 80));
  });
});

test('_coda/session/state checks each wait asked in the session asked: as it stands, handled while the loop goes, and not known elsewhere', async t => {
  const c = await compactable(t);
  c.time.at = new Date(2026, 10, 30, 10, 15, 30).getTime();
  await c.prompt('hello');
  // A command, a subagent and a command it launched (in its session), a command whose end is not to be known, a recurring wakeup.
  await c.emit(system('task_started', { task_id: 'bg-run', task_type: 'local_bash', description: '一直在跑', is_backgrounded: true }),
    system('task_started', { task_id: 'agent-1', tool_use_id: 'agent-call', task_type: 'local_agent', description: '子 Agent', is_backgrounded: true }),
    system('task_started', { task_id: 'child-bg', tool_use_id: 'child-bg-call', task_type: 'local_bash', description: '子 Agent 的命令', is_backgrounded: true, parent_task_id: 'agent-1' }),
    system('task_started', { task_id: 'bg-live', run_id: 'run-live', task_type: 'local_bash', description: '结果不明', is_backgrounded: true }));
  await c.query.stop([{ id: 'cron-r', schedule: '0 9 1 1 *', recurring: true, prompt: '看看' }]);
  assert.equal(c.waits().find(w => w.waitId === 'child-bg').sessionId, 'agent-call');
  const at = wait(c, 'cron-r').at(-1).at;
  assert.deepEqual(await checked(c, { handlingWaitIds: ['bg-run', 'cron-r', 'child-bg', 'nope'] }), { execution: 'idle', waits: [
    { waitId: 'bg-run', state: 'waiting' }, { waitId: 'cron-r', state: 'waiting', at }, { waitId: 'child-bg', state: 'unknown' }, { waitId: 'nope', state: 'unknown' }] });
  // A subagent's session: its own waits, never the main session's; its loop's state the SDK does not say.
  assert.deepEqual(await checked(c, { sessionId: 'agent-call', handlingWaitIds: ['child-bg', 'bg-run', 'cron-r'] }), { execution: 'unknown', waits: [
    { waitId: 'child-bg', state: 'waiting' }, { waitId: 'bg-run', state: 'unknown' }, { waitId: 'cron-r', state: 'unknown' }] });
  // A turn of Claude's own handles it: handled while the loop goes, asking included.
  c.query.init();
  await c.emit({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-live' } });
  assert.equal(wait(c, 'bg-live').at(-1).state, 'handling');
  assert.deepEqual(await checked(c, { handlingWaitIds: ['bg-live'] }), { execution: 'running', waits: [{ waitId: 'bg-live', state: 'handling' }] });
  await c.emit(system('session_state_changed', { state: 'requires_action' }));
  assert.deepEqual(await checked(c, { handlingWaitIds: ['bg-live'] }), { execution: 'requires_action', waits: [{ waitId: 'bg-live', state: 'handling' }] });
  assert.deepEqual(await checked(c, { sessionId: 'agent-call', handlingWaitIds: ['bg-live'] }), { execution: 'unknown', waits: [{ waitId: 'bg-live', state: 'unknown' }] });
  // Its result missed, the loop idle: it left with its outcome not known, in the main session only.
  await c.emit(system('session_state_changed', { state: 'idle' }));
  assert.deepEqual(await checked(c, { handlingWaitIds: ['bg-live'] }), { execution: 'idle', waits: [{ waitId: 'bg-live', state: 'ended_unknown' }] });
  assert.deepEqual(await checked(c, { sessionId: 'agent-call', handlingWaitIds: ['bg-live'] }), { execution: 'unknown', waits: [{ waitId: 'bg-live', state: 'unknown' }] });
  // Ended as they are told: failed, stopped (in the subagent's session), and a wakeup no longer listed done.
  await c.emit(system('task_notification', { task_id: 'bg-run', status: 'failed' }), system('task_notification', { task_id: 'child-bg', status: 'killed' }),
    system('session_state_changed', { state: 'idle' }));
  await c.query.stop([]);
  assert.deepEqual([wait(c, 'bg-run').at(-1).state, wait(c, 'child-bg').at(-1).state, wait(c, 'cron-r').at(-1).state], ['failed', 'cancelled', 'done']);
  assert.deepEqual(await checked(c, { handlingWaitIds: ['bg-run', 'cron-r', 'child-bg'] }), { execution: 'idle', waits: [
    { waitId: 'bg-run', state: 'failed' }, { waitId: 'cron-r', state: 'done' }, { waitId: 'child-bg', state: 'unknown' }] });
  assert.deepEqual(await checked(c, { sessionId: 'agent-call', handlingWaitIds: ['child-bg'] }), { execution: 'unknown', waits: [{ waitId: 'child-bg', state: 'cancelled' }] });
  await c.emit(system('task_notification', { task_id: 'agent-1', status: 'completed' }), system('session_state_changed', { state: 'idle' }));
  assert.deepEqual(await checked(c, { handlingWaitIds: ['agent-1'] }), { execution: 'idle', waits: [{ waitId: 'agent-1', state: 'done' }] });
});

test('a turn of Claude\'s own stopped once the loop is idle is not interrupted: what it handled ends as it ended, a recurring wakeup waits again, and what is not known is checked as ended_unknown, never told', async t => {
  const notice = { kind: 'task-notification' };
  const cases = [
    { name: 'tasks that ended', origin: notice, waits: { 'bg-ok': 'done', 'bg-bad': 'failed', 'bg-killed': 'cancelled' },
      prepare: c => c.emit(...[['bg-ok', 'completed'], ['bg-bad', 'failed'], ['bg-killed', 'killed']].flatMap(([id, status]) => [
        system('task_started', { task_id: id, task_type: 'local_bash', description: id, is_backgrounded: true }), system('task_notification', { task_id: id, status })])) },
    { name: 'a recurring wakeup', origin: notice, waits: { 'cron-r': 'waiting' },
      prepare: c => c.query.stop([{ id: 'cron-r', schedule: '* * * * *', recurring: true, prompt: '每分钟看看' }]) },
    // Nothing says it ran through: no result came.
    { name: 'a wakeup that does not recur', origin: notice, waits: { 'cron-once': 'ended_unknown' },
      prepare: c => c.query.stop([{ id: 'cron-once', schedule: '* * * * *', recurring: false, prompt: '只看一次' }]) },
    { name: 'a task whose end is not known', origin: { ...notice, runId: 'run-live' }, waits: { 'bg-live': 'ended_unknown' },
      prepare: c => c.emit(system('task_started', { task_id: 'bg-live', run_id: 'run-live', task_type: 'local_bash', description: '结果不明', is_backgrounded: true })) },
    { name: 'a turn of no known cause', origin: notice, waits: { 'turn-1': 'ended_unknown' }, prepare: async () => {},
      messages: [{ type: 'assistant', message: { id: 'own', content: [{ type: 'text', text: '自己继续' }] } }] },
    // That it left the list says nothing of how it went: its end told later does.
    { name: 'a task that only left the list of background tasks', origin: { ...notice, runId: 'run-gone' }, waits: { 'bg-gone': 'ended_unknown' },
      prepare: c => c.emit(system('task_started', { task_id: 'bg-gone', run_id: 'run-gone', task_type: 'local_bash', description: '消失的', is_backgrounded: true })),
      messages: [system('background_tasks_changed', { tasks: [] })], late: [system('task_notification', { task_id: 'bg-gone', status: 'failed' }), { 'bg-gone': 'failed' }] },
  ];
  for (const { name, origin, waits, prepare, messages = [], late } of cases) await t.test(name, async t => {
    const c = await compactable(t);
    c.time.at = new Date(2026, 10, 30, 10, 15, 30).getTime();
    await c.prompt('hello');
    await prepare(c);
    // The turn opened while a compaction Coda asked for goes, and the loop says idle before the compaction's result: what that
    // turn handles is left handled with nothing going.
    const { asked, id } = await manualCompaction(c);
    await c.emit({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin }, ...messages,
      system('session_state_changed', { state: 'idle' }), { type: 'result', subtype: 'success', is_error: false, user_message_uuids: [id] });
    await asked;
    const ids = Object.keys(waits), next = new Date(2026, 10, 30, 10, 16).toISOString();
    assert.deepEqual(ids.map(id => wait(c, id).at(-1).state), ids.map(() => 'handling'));
    const expected = ids.map(waitId => ({ waitId, state: waits[waitId], ...(waits[waitId] === 'waiting' ? { at: next } : {}) }));
    assert.deepEqual(await checked(c, { handlingWaitIds: ids }), { execution: 'idle', waits: expected });
    const interrupts = c.query.interrupts?.length ?? 0;
    c.send({ method: 'session/cancel', params: { sessionId: c.sessionId } });
    await c.request('_test/written');
    assert.equal(c.query.interrupts?.length ?? 0, interrupts, 'nothing to interrupt');
    // Told at once where it is known, and never as stopped or done where it is not.
    for (const { waitId, state, at } of expected) {
      const { state: told, at: toldAt } = wait(c, waitId).at(-1);
      assert.deepEqual([told, toldAt], [state === 'ended_unknown' ? 'handling' : state, at]);
    }
    assert.equal(c.session.waits.handling, false);
    assert.deepEqual(await checked(c, { handlingWaitIds: ids }), { execution: 'idle', waits: expected });
    if (!late) return;
    const [end, ended] = late;
    await c.emit(end);
    for (const [waitId, state] of Object.entries(ended)) assert.equal(wait(c, waitId).at(-1).state, state);
    assert.deepEqual(await checked(c, { handlingWaitIds: ids }), { execution: 'idle', waits: ids.map(waitId => ({ waitId, state: ended[waitId] })) });
    assert.deepEqual([...c.session.waits.exited], []);
  });
});

test('a handled task that only left the list of background tasks is not told done as the loop goes idle: it is ended_unknown until its end is told', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'bg-gone', run_id: 'run-gone', task_type: 'local_bash', description: '消失的', is_backgrounded: true }));
  c.query.init();
  await c.emit({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-gone' } },
    system('background_tasks_changed', { tasks: [] }));
  assert.deepEqual(await checked(c, { handlingWaitIds: ['bg-gone'] }), { execution: 'running', waits: [{ waitId: 'bg-gone', state: 'handling' }] });
  await c.emit(system('session_state_changed', { state: 'idle' }));
  assert.deepEqual(wait(c, 'bg-gone').map(w => w.state), ['waiting', 'handling']);
  assert.deepEqual(await checked(c, { handlingWaitIds: ['bg-gone'] }), { execution: 'idle', waits: [{ waitId: 'bg-gone', state: 'ended_unknown' }] });
  await c.emit(system('task_notification', { task_id: 'bg-gone', status: 'failed' }));
  assert.deepEqual(wait(c, 'bg-gone').map(w => w.state), ['waiting', 'handling', 'failed']);
  assert.deepEqual(await checked(c, { handlingWaitIds: ['bg-gone'] }), { execution: 'idle', waits: [{ waitId: 'bg-gone', state: 'failed' }] });
  assert.deepEqual([...c.session.waits.exited], []);
});

test('_coda/session/state answers what nothing else holds any more as it ended, in its own session: a turn of Claude\'s own, a subagent\'s earlier run', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  // A turn of no known cause that says something and ends; another that fails.
  await c.emit(system('init', { session_id: c.sessionId }), { type: 'assistant', message: { id: 'own-1', content: [{ type: 'text', text: '自己继续' }] } },
    { type: 'result', subtype: 'success', is_error: false }, system('session_state_changed', { state: 'idle' }));
  await c.emit(system('init', { session_id: c.sessionId }), { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['出错了'] },
    system('session_state_changed', { state: 'idle' }));
  assert.deepEqual(['turn-1', 'turn-2'].map(id => wait(c, id).at(-1).state), ['done', 'failed']);
  // A subagent that ended, continued by another call: its earlier run is a wait of its own.
  await c.emit(system('task_started', { task_id: 'agent-1', tool_use_id: 'agent-call', task_type: 'local_agent', description: '查', is_backgrounded: true }),
    system('task_notification', { task_id: 'agent-1', status: 'failed' }),
    system('task_started', { task_id: 'agent-1', tool_use_id: 'send-call', task_type: 'local_agent', description: '再查' }));
  assert.deepEqual(wait(c, 'agent-1').map(w => w.state), ['waiting', 'failed']);
  assert.deepEqual(await checked(c, { handlingWaitIds: ['turn-1', 'turn-2', 'agent-1', 'agent-1#2'] }), { execution: 'idle', waits: [
    { waitId: 'turn-1', state: 'done' }, { waitId: 'turn-2', state: 'failed', detail: '出错了' }, { waitId: 'agent-1', state: 'failed' }, { waitId: 'agent-1#2', state: 'waiting' }] });
  assert.deepEqual(await checked(c, { sessionId: 'agent-call', handlingWaitIds: ['turn-1', 'agent-1'] }), { execution: 'unknown', waits: [
    { waitId: 'turn-1', state: 'unknown' }, { waitId: 'agent-1', state: 'unknown' }] });
});

test('a subagent whose end was not known, then told, keeps that end when it is continued: its earlier run checks as it ended', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'agent-1', run_id: 'run-a', tool_use_id: 'agent-call', task_type: 'local_agent', description: '查', is_backgrounded: true }));
  c.query.init();
  // Handled, it leaves the list and the loop goes idle: its end not known, then told.
  await c.emit({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-a' } },
    system('background_tasks_changed', { tasks: [] }), system('session_state_changed', { state: 'idle' }), system('task_notification', { task_id: 'agent-1', status: 'failed' }));
  await c.emit(system('task_started', { task_id: 'agent-1', run_id: 'run-b', tool_use_id: 'send-call', task_type: 'local_agent', description: '再查' }));
  assert.deepEqual(wait(c, 'agent-1').map(w => w.state), ['waiting', 'handling', 'failed']);
  assert.deepEqual(await checked(c, { handlingWaitIds: ['agent-1', 'agent-1#2'] }), { execution: 'idle', waits: [
    { waitId: 'agent-1', state: 'failed' }, { waitId: 'agent-1#2', state: 'waiting' }] });
});

test('a subagent\'s subagent that ended and was continued before its session was known checks its earlier run as it ended, in that session', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  // The parent listed before its start: its session is not known yet, and what it launches is held.
  await c.emit(system('background_tasks_changed', { tasks: [{ task_id: 'agent-1', task_type: 'local_agent', description: '父' }] }),
    system('task_started', { task_id: 'agent-2', tool_use_id: 'nested-call', task_type: 'local_agent', description: '子', is_backgrounded: true, parent_task_id: 'agent-1' }),
    system('task_notification', { task_id: 'agent-2', status: 'completed' }),
    system('task_started', { task_id: 'agent-2', tool_use_id: 'nested-send', task_type: 'local_agent', description: '子再查', parent_task_id: 'agent-1' }));
  assert.deepEqual(wait(c, 'agent-2'), []);
  await c.emit(system('task_started', { task_id: 'agent-1', tool_use_id: 'agent-call', task_type: 'local_agent', description: '父' }));
  assert.deepEqual(c.waits().filter(w => w.waitId.startsWith('agent-2')).map(w => [w.sessionId, w.waitId, w.state]),
    [['agent-call', 'agent-2', 'waiting'], ['agent-call', 'agent-2', 'done'], ['agent-call', 'agent-2#2', 'waiting']]);
  assert.deepEqual(await checked(c, { sessionId: 'agent-call', handlingWaitIds: ['agent-2', 'agent-2#2'] }), { execution: 'unknown', waits: [
    { waitId: 'agent-2', state: 'done' }, { waitId: 'agent-2#2', state: 'waiting' }] });
  assert.deepEqual(await checked(c, { handlingWaitIds: ['agent-2'] }), { execution: 'idle', waits: [{ waitId: 'agent-2', state: 'unknown' }] });
});

test('a task that left the list of background tasks is not known to have ended any way: handled, its turn missing its result, it leaves as ended_unknown', async t => {
  await t.test('left before a turn of Claude\'s own took it up', async t => {
    const c = await setup(t); await c.open();
    await c.prompt('hello');
    await c.emit(system('task_started', { task_id: 'bg-gone', run_id: 'run-gone', task_type: 'local_bash', description: '消失的', is_backgrounded: true }),
      system('background_tasks_changed', { tasks: [] }));
    c.query.init();
    await c.emit({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-gone' } });
    assert.deepEqual(await checked(c, { handlingWaitIds: ['bg-gone'] }), { execution: 'running', waits: [{ waitId: 'bg-gone', state: 'handling' }] });
    await c.emit(system('session_state_changed', { state: 'idle' }));
    assert.deepEqual(wait(c, 'bg-gone').map(w => w.state), ['waiting', 'handling']);
    assert.equal(c.session.waits.handling, false);
    assert.deepEqual(await checked(c, { handlingWaitIds: ['bg-gone'] }), { execution: 'idle', waits: [{ waitId: 'bg-gone', state: 'ended_unknown' }] });
    // Its end told later says how.
    await c.emit(system('task_notification', { task_id: 'bg-gone', status: 'completed' }));
    assert.deepEqual(wait(c, 'bg-gone').map(w => w.state), ['waiting', 'handling', 'done']);
    assert.deepEqual(await checked(c, { handlingWaitIds: ['bg-gone'] }), { execution: 'idle', waits: [{ waitId: 'bg-gone', state: 'done' }] });
  });
  // A subagent handled that left the list, continued: its earlier run is told nothing, and checks as not known.
  for (const idleFirst of [true, false]) await t.test(idleFirst ? 'a subagent continued once the loop is idle' : 'a subagent continued in the turn that handles it', async t => {
    const c = await setup(t); await c.open();
    await c.prompt('hello');
    await c.emit(system('task_started', { task_id: 'agent-1', run_id: 'run-a', tool_use_id: 'agent-call', task_type: 'local_agent', description: '查', is_backgrounded: true }));
    c.query.init();
    await c.emit({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-a' } },
      system('background_tasks_changed', { tasks: [] }), ...idleFirst ? [system('session_state_changed', { state: 'idle' })] : []);
    await c.emit(system('task_started', { task_id: 'agent-1', run_id: 'run-b', tool_use_id: 'send-call', task_type: 'local_agent', description: '再查' }));
    if (!idleFirst) await c.emit(system('session_state_changed', { state: 'idle' }));
    assert.deepEqual(wait(c, 'agent-1').map(w => w.state), ['waiting', 'handling'], 'never told done');
    assert.deepEqual(wait(c, 'agent-1#2').map(w => w.state), ['waiting']);
    assert.equal(c.session.waits.handling, false);
    assert.deepEqual(await checked(c, { handlingWaitIds: ['agent-1', 'agent-1#2'] }), { execution: 'idle', waits: [
      { waitId: 'agent-1', state: 'ended_unknown' }, { waitId: 'agent-1#2', state: 'waiting' }] });
  });
});

test('what a turn of Claude\'s own took up in a subagent\'s session leaves it as the loop goes idle, in that session; what still goes there is not touched', async t => {
  const c = await compactable(t);
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'agent-1', tool_use_id: 'agent-call', task_type: 'local_agent', description: '子 Agent', is_backgrounded: true }),
    ...[['child-ok', 'run-ok'], ['child-gone', 'run-gone'], ['child-run', 'run-run']].map(([id, run]) => system('task_started',
      { task_id: id, run_id: run, tool_use_id: `${id}-call`, task_type: 'local_bash', description: id, is_backgrounded: true, parent_task_id: 'agent-1' })),
    system('task_notification', { task_id: 'child-ok', status: 'completed' }));
  // A turn taking up what ended, one taking up what is not known to have, each missing its result.
  for (const origin of [{ kind: 'task-notification' }, { kind: 'task-notification', runId: 'run-gone' }]) {
    c.query.init();
    await c.emit({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin });
    assert.equal(c.session.waits.handling, true);
    await c.emit(system('session_state_changed', { state: 'idle' }));
    assert.equal(c.session.waits.handling, false);
  }
  const told = id => c.waits().filter(w => w.waitId === id).map(w => [w.sessionId, w.state]);
  assert.deepEqual(told('child-ok'), [['agent-call', 'waiting'], ['agent-call', 'handling'], ['agent-call', 'done']]);
  assert.deepEqual(told('child-gone'), [['agent-call', 'waiting'], ['agent-call', 'handling']]);
  assert.deepEqual(told('child-run'), [['agent-call', 'waiting']]);
  assert.deepEqual(await checked(c, { sessionId: 'agent-call', handlingWaitIds: ['child-ok', 'child-gone', 'child-run'] }), { execution: 'unknown', waits: [
    { waitId: 'child-ok', state: 'done' }, { waitId: 'child-gone', state: 'ended_unknown' }, { waitId: 'child-run', state: 'waiting' }] });
  assert.deepEqual(await checked(c, { handlingWaitIds: ['child-gone'] }), { execution: 'idle', waits: [{ waitId: 'child-gone', state: 'unknown' }] });
  assert.deepEqual((await c.ask()).result, { compacted: true, before: 180000, after: 9000 });
});

test('what a subagent asks is its session\'s: the main session idle meanwhile is not asking, and its turn leaves as the loop goes idle', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'agent-1', tool_use_id: 'agent-call', task_type: 'local_agent', description: '子 Agent', is_backgrounded: true }));
  const asking = c.query.options.canUseTool('Bash', { command: 'ls' }, { signal: new AbortController().signal, toolUseID: 'child-bash', agentID: 'agent-1', suggestions: [] });
  const request = await c.asked('session/request_permission');
  assert.equal(request.params.sessionId, 'agent-call');
  assert.equal((await checked(c)).execution, 'idle');
  // A turn of Claude's own that says something and misses its result, while the subagent still asks.
  c.query.init();
  await c.emit({ type: 'assistant', message: { id: 'own', content: [{ type: 'text', text: '自己继续' }] } });
  assert.deepEqual(await checked(c, { handlingWaitIds: ['turn-1'] }), { execution: 'running', waits: [{ waitId: 'turn-1', state: 'handling' }] });
  await c.emit(system('session_state_changed', { state: 'idle' }));
  assert.equal(c.session.waits.handling, false);
  assert.deepEqual(await checked(c, { handlingWaitIds: ['turn-1'] }), { execution: 'idle', waits: [{ waitId: 'turn-1', state: 'ended_unknown' }] });
  c.answer(request.id, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  assert.equal((await asking).behavior, 'allow');
});

test('an MCP server\'s request while a compaction Coda asked for goes is asked of Coda, but takes the turn opened then for none of Claude\'s own', async t => {
  const c = await compactable(t);
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'bg-done', run_id: 'run-done', task_type: 'local_bash', description: '后台', is_backgrounded: true }),
    system('task_notification', { task_id: 'bg-done', status: 'completed' }));
  const { asked, id } = await manualCompaction(c);
  const messages = limited(id);
  await c.emit(...messages.slice(0, -2));
  // It says not whose it is: a subagent's MCP tool may ask.
  const answered = c.query.options.onElicitation({ mode: 'form', message: '填写数字', requestedSchema: { type: 'object', properties: { n: { type: 'integer' } } } },
    { signal: new AbortController().signal });
  const request = await c.asked('elicitation/create');
  assert.equal(request.params.sessionId, c.sessionId);
  assert.ok(!c.waits().some(w => w.state === 'handling'), 'nothing taken up');
  c.answer(request.id, { action: 'accept', content: { n: 1 } });
  assert.deepEqual(await answered, { action: 'accept', content: { n: 1 } });
  await c.emit(...messages.slice(-2));
  assert.deepEqual((await asked).result, { compacted: false, reason: WEEKLY });
  assert.deepEqual(wait(c, 'bg-done').map(w => w.state), ['waiting', 'done'], 'let go as the session idles, never handled');
  assert.ok(!c.waits().some(w => w.waitId.startsWith('turn-')), 'no turn of no cause');
  assert.deepEqual(c.said(), ['hello']);
});

test('the end of a subagent\'s earlier run told after it was continued is that run\'s, by its run id: the run that goes on is untouched', async t => {
  const c = await setup(t); await c.open();
  await c.prompt('hello');
  await c.emit(system('task_started', { task_id: 'agent-1', run_id: 'run-a', tool_use_id: 'agent-call', task_type: 'local_agent', description: '查', is_backgrounded: true }));
  c.query.init();
  await c.emit({ type: 'user', message: { role: 'user', content: '<task-notification>' }, origin: { kind: 'task-notification', runId: 'run-a' } },
    system('background_tasks_changed', { tasks: [] }), system('session_state_changed', { state: 'idle' }));
  await c.emit(system('task_started', { task_id: 'agent-1', run_id: 'run-b', tool_use_id: 'send-call', task_type: 'local_agent', description: '再查' }));
  assert.deepEqual(await checked(c, { handlingWaitIds: ['agent-1', 'agent-1#2'] }), { execution: 'idle', waits: [
    { waitId: 'agent-1', state: 'ended_unknown' }, { waitId: 'agent-1#2', state: 'waiting' }] });
  await c.emit(system('task_notification', { task_id: 'agent-1', run_id: 'run-a', status: 'failed', output_file: '', summary: '' }));
  assert.deepEqual(wait(c, 'agent-1').map(w => w.state), ['waiting', 'handling', 'failed']);
  assert.deepEqual(wait(c, 'agent-1#2').map(w => w.state), ['waiting']);
  assert.deepEqual(await checked(c, { handlingWaitIds: ['agent-1', 'agent-1#2'] }), { execution: 'idle', waits: [
    { waitId: 'agent-1', state: 'failed' }, { waitId: 'agent-1#2', state: 'waiting' }] });
  // An end of a run not the one going, told again or late, is not the one going's.
  await c.emit(system('task_updated', { task_id: 'agent-1', run_id: 'run-a', patch: { status: 'completed' } }));
  assert.deepEqual(wait(c, 'agent-1#2').map(w => w.state), ['waiting']);
  assert.equal(wait(c, 'agent-1').at(-1).state, 'failed');
  // One that names no run is the run going's, told as the loop is idle.
  await c.emit(system('task_notification', { task_id: 'agent-1', status: 'completed', output_file: '', summary: '' }), system('session_state_changed', { state: 'idle' }));
  assert.deepEqual(wait(c, 'agent-1#2').map(w => w.state), ['waiting', 'done']);
});

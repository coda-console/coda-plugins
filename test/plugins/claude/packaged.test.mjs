// A packaged session (`CODA_AGENT_POLICY=packaged`, plugins/claude/README.md「封装会话」): only the MCP servers the host gives
// are tools, whatever the approval mode, model or resumption.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { agentPolicy } from '../../../plugins/claude/agent/policy.mjs';
import { fixtureSdk, queries } from './fixture-sdk.mjs';

const entry = fileURLToPath(new URL('../../../plugins/claude/agent/entry.mjs', import.meta.url));
const isolatedEntry = fileURLToPath(new URL('../../../plugins/claude/agent/isolated-entry.mjs', import.meta.url));
async function until(fn) { for (let i = 0; i < 1000; i++) { const value = await fn(); if (value) return value; await delay(5); } throw new Error('Timed out'); }
const PACKAGED = { CODA_AGENT_POLICY: 'packaged', CODA_THREAD_ID: 'test-thread' };
const coda = { name: 'coda', command: '/node', args: ['/shim.mjs'], env: [{ name: 'CODA_TOKEN', value: 'secret-token' }] };

async function setup(t, { env = {}, cwd, ...options } = {}) {
  cwd ??= await mkdtemp(join(tmpdir(), 'coda-claude-packaged-'));
  const out = [], answered = new Set();
  let inbox, next = 0;
  const session = new ClaudeSession({ sdk: fixtureSdk(), env: { ...process.env, CODA_PLUGIN_STATE: cwd, ...env }, environment: value => ({ ...value }), ...options });
  session.connect({ readable: new ReadableStream({ start(controller) { inbox = controller; } }), writable: new WritableStream({ write(m) { out.push(m); } }) });
  t.after(async () => { await session.close(); await rm(cwd, { recursive: true, force: true }); });
  const send = message => inbox.enqueue({ jsonrpc: '2.0', ...message });
  const request = (method, params) => { const id = `coda-${++next}`; send({ id, method, params }); return until(() => out.find(m => m.id === id && !m.method)); };
  const c = { cwd, out, session, request,
    initialize: () => request('initialize', { protocolVersion: 1, clientCapabilities: {} }),
    open: async (params = {}, method = 'session/new') => {
      await c.initialize();
      const opened = (await request(method, { cwd, mcpServers: [coda], ...params })).result;
      c.sessionId = opened.sessionId ?? params.sessionId; c.query = queries.get(c.sessionId);
      return opened;
    },
    set: (configId, value) => request('session/set_config_option', { sessionId: c.sessionId, configId, value, ...(typeof value === 'boolean' ? { type: 'boolean' } : {}) }),
    prompt: text => request('session/prompt', { sessionId: c.sessionId, prompt: [{ type: 'text', text }] }),
    asked: method => until(() => out.findLast(m => m.method === method && m.id !== undefined && !answered.has(m.id))),
    answer: (id, result) => { answered.add(id); send({ id, result }); } };
  return c;
}
const ctx = (extra = {}) => ({ signal: new AbortController().signal, toolUseID: 'tool-1', ...extra });
// What every query of a packaged session starts with.
function assertSealed(query, servers = ['coda']) {
  const { options } = query;
  assert.deepEqual(options.tools, []);
  assert.deepEqual(options.settingSources, []);
  assert.equal(options.allowDangerouslySkipPermissions, true);
  assert.equal(options.additionalDirectories, undefined);
  assert.equal(options.extraArgs['strict-mcp-config'], null);
  assert.equal(options.extraArgs['disable-slash-commands'], null);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(options.extraArgs['mcp-config'], 'utf8')).mcpServers), servers);
  assert.equal(options.env.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
  assert.equal(options.env.CLAUDE_CODE_SHELL, undefined);
  assert.deepEqual(Object.keys(options.env).filter(name => name.startsWith('CODA_')), []);
  assert.equal(options.settings.autoMemoryEnabled, false);
  assert.equal(options.settings.autoDreamEnabled, false);
  assert.equal(options.persistSession, undefined);
}

test('packaged session/load migrates only the bound legacy transcript into the private project', { timeout: 30000 }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-legacy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, 'original'), config = join(root, 'config'), sessionId = crypto.randomUUID();
  const project = dir => dir.replace(/[^a-zA-Z0-9]/g, '-');
  const old = join(config, 'projects', project(cwd));
  await mkdir(cwd);
  await mkdir(old, { recursive: true });
  const row = { type: 'user', uuid: crypto.randomUUID(), parentUuid: null, sessionId, cwd,
    timestamp: new Date().toISOString(), message: { role: 'user', content: 'original history' } };
  await writeFile(join(old, sessionId + '.jsonl'), JSON.stringify(row) + '\n');
  await writeFile(join(old, crypto.randomUUID() + '.jsonl'), 'unrelated');
  const child = spawn(process.execPath, [entry], { cwd: root, env: { ...PACKAGED, PATH: process.env.PATH,
    HOME: root, CLAUDE_CONFIG_DIR: config, CODA_PLUGIN_STATE: root, CODA_SESSION_TMP: root,
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ANTHROPIC_API_KEY: 'fixture', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } });
  t.after(() => child.kill());
  child.stderr.resume();
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function ask(id, method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    for (;;) {
      const answer = JSON.parse((await lines.next()).value);
      if (answer.id === id) return answer;
    }
  }
  await ask(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
  const loaded = await ask(2, 'session/load', { sessionId, cwd, mcpServers: [] });
  assert.equal(loaded.error, undefined);
  child.stdin.end();
  await once(child, 'exit');
  const [thread] = await readdir(join(root, 'packaged'));
  const base = join(root, 'packaged', thread, 'claude-private');
  const target = join(base, 'home', '.claude', 'projects', project(join(base, 'workspace')));
  assert.deepEqual((await readdir(target)).filter(name => name.endsWith('.jsonl')), [sessionId + '.jsonl']);
  assert.match(readFileSync(join(target, sessionId + '.jsonl'), 'utf8'), /original history/);
});

test('a packaged session starts Claude with no native tools, settings, slash commands or other MCP servers, and no Coda environment', async t => {
  const c = await setup(t, { env: { ...PACKAGED, CLAUDE_CODE_SHELL: '/wrong', CODA_THREAD_ID: 'private-test', CODA_SESSION_SHELL_EXECUTOR: '/executor', CODA_TOKEN: 'host' } });
  await c.open({ additionalDirectories: ['/untrusted'] });
  assertSealed(c.query);
  assert.equal(c.query.options.env.CLAUDE_CODE_TMPDIR, c.query.options.env.TMPDIR);
  assert.equal(c.query.options.env.CLAUDE_CODE_ENTRYPOINT, 'coda');
  assert.equal(c.query.options.permissionMode, 'default');
  // The server's own environment is in the file, not the command line nor Claude's environment.
  assert.deepEqual(JSON.parse(readFileSync(c.query.options.extraArgs['mcp-config'], 'utf8')),
    { mcpServers: { coda: { command: '/node', args: ['/shim.mjs'], env: { CODA_TOKEN: 'secret-token' } } } });
  assert.equal(JSON.stringify(c.query.options.env).includes('secret-token'), false);
  const { agentCapabilities } = (await c.initialize()).result;
  assert.equal(agentCapabilities._meta.coda.compact, undefined);
  assert.deepEqual(agentCapabilities.sessionCapabilities, { systemPrompt: {} });
});

test('a packaged session with no MCP servers still names an empty list for Claude Code, and takes no HTTP server', async t => {
  const c = await setup(t, { env: PACKAGED });
  await c.open({ mcpServers: [] });
  assert.deepEqual(JSON.parse(readFileSync(c.query.options.extraArgs['mcp-config'], 'utf8')), { mcpServers: {} });
  assertSealed(c.query, []);
  assert.equal((await c.query.options.canUseTool('mcp__coda__run', {}, ctx())).behavior, 'deny');
  const other = await setup(t, { env: PACKAGED });
  await other.open({ mcpServers: [{ type: 'http', name: 'remote', url: 'http://127.0.0.1:9' }, coda] });
  assertSealed(other.query);
});

test('an ordinary session is unchanged by the packaged code, and CODA_AGENT_POLICY unset is ordinary', async t => {
  const c = await setup(t, { env: { CODA_AGENT_POLICY: undefined } });
  await c.open();
  const { options } = c.query;
  assert.deepEqual([options.tools, options.settingSources, options.allowDangerouslySkipPermissions], [undefined, ['user', 'project', 'local'], true]);
  assert.deepEqual(Object.keys(options.extraArgs), ['mcp-config']);
  assert.equal(options.env.ENABLE_CLAUDEAI_MCP_SERVERS, undefined);
  assert.deepEqual((await c.initialize()).result.agentCapabilities._meta.coda.compact, {});
  assert.deepEqual((await c.initialize()).result.agentCapabilities.sessionCapabilities, { additionalDirectories: {}, systemPrompt: {} });
  assert.equal((await c.set('ultracode', true)).error, undefined);
  const request = c.query.options.canUseTool('Bash', { command: 'ls' }, ctx({ suggestions: [{ type: 'addDirectories', destination: 'userSettings', directories: ['/x'] }] }));
  const asked = await c.asked('session/request_permission');
  assert.equal(asked.params.options.length, 3);
  c.answer(asked.id, { outcome: { outcome: 'selected', optionId: 'allow-once' } });
  assert.equal((await request).behavior, 'allow');
});

test('CODA_AGENT_POLICY is read strictly: unset is ordinary, packaged is packaged, anything else and a borrowed packaged session are refused', async t => {
  assert.equal(agentPolicy({}), undefined);
  assert.equal(agentPolicy({ CODA_AGENT_POLICY: 'packaged' }), 'packaged');
  for (const value of ['', 'unknown', 'Packaged', 'none']) assert.throws(() => agentPolicy({ CODA_AGENT_POLICY: value }), /CODA_AGENT_POLICY/, value);
  for (const value of ['', 'packaged']) assert.throws(() => agentPolicy({ CODA_AGENT_POLICY: value }, true), /借用/, value);
  assert.equal(agentPolicy({}, true), undefined);
  const borrowed = { directory: tmpdir(), server: { type: 'http', url: 'http://127.0.0.1:9' } };
  for (const value of ['', 'unknown', 'packaged'])
    assert.throws(() => new ClaudeSession({ sdk: fixtureSdk(), env: { CODA_AGENT_POLICY: value }, borrowed }), /CODA_AGENT_POLICY/, value);
  for (const value of ['', 'unknown'])
    assert.throws(() => new ClaudeSession({ sdk: fixtureSdk(), env: { CODA_AGENT_POLICY: value } }), /CODA_AGENT_POLICY/, value);
});

async function runEntry(t, script, env, args = []) {
  const cwd = await mkdtemp(join(tmpdir(), 'coda-claude-policy-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const child = spawn(process.execPath, [script, ...args], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, CODA_PLUGIN_STATE: cwd, CODA_AGENT_POLICY: undefined, ...env } });
  t.after(() => child.kill());
  let stderr = '', stdout = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.on('data', chunk => { stdout += chunk; });
  const exit = await once(child, 'exit');
  return { exit, stderr, stdout };
}

test('the entry refuses an unknown or empty policy, and a packaged borrowed run, with its reason and a non-zero exit', { timeout: 20000 }, async t => {
  for (const env of [{ CODA_AGENT_POLICY: '' }, { CODA_AGENT_POLICY: 'unknown' },
    { CODA_AGENT_POLICY: 'packaged', CODA_CLAUDE_FRIEND_MCP: 'http://127.0.0.1:9' }, { CODA_AGENT_POLICY: '', CODA_CLAUDE_FRIEND_MCP: 'http://127.0.0.1:9' }]) {
    await t.test(JSON.stringify(env), async t => {
      const { exit, stderr, stdout } = await runEntry(t, entry, env);
      assert.deepEqual(exit, [1, null]);
      assert.match(stderr, /CODA_AGENT_POLICY/);
      assert.equal(stdout, '');
    });
  }
});

test('the entry checks the policy before --help and --forget-isolated, which is a borrowed run', { timeout: 20000 }, async t => {
  for (const [args, env] of [[['--help'], { CODA_AGENT_POLICY: '' }], [['--help'], { CODA_AGENT_POLICY: 'unknown' }],
    [['--forget-isolated'], { CODA_AGENT_POLICY: '' }], [['--forget-isolated'], { CODA_AGENT_POLICY: 'unknown' }], [['--forget-isolated'], PACKAGED]]) {
    await t.test(`${args} ${JSON.stringify(env)}`, async t => {
      const { exit, stderr, stdout } = await runEntry(t, entry, env, args);
      assert.deepEqual(exit, [1, null]);
      assert.match(stderr, /CODA_AGENT_POLICY/);
      assert.equal(stdout, '');
    });
  }
  // Unset, or packaged for --help, they run as before.
  assert.match((await runEntry(t, entry, {}, ['--help'])).stdout, /coda-claude/);
  assert.match((await runEntry(t, entry, PACKAGED, ['--help'])).stdout, /coda-claude/);
});

test('the isolated entry is a borrowed run: any policy refuses it before it opens anything', { timeout: 20000 }, async t => {
  for (const value of ['packaged', '', 'unknown']) {
    await t.test(JSON.stringify(value), async t => {
      const { exit, stderr } = await runEntry(t, isolatedEntry, { CODA_AGENT_POLICY: value, CODA_ISOLATED_DIR: tmpdir(), CODA_ISOLATED_MCP: 'http://127.0.0.1:9', CODA_PLUGIN_STATE: tmpdir() });
      assert.deepEqual(exit, [1, null]);
      assert.match(stderr, /CODA_AGENT_POLICY.*借用|借用.*CODA_AGENT_POLICY/);
    });
  }
});

test('a packaged session denies every tool but the servers given at open, and asks about theirs with no settings-file suggestions', async t => {
  const c = await setup(t, { env: PACKAGED });
  await c.open({ mcpServers: [coda, { ...coda, name: 'my.server' }] });
  const { canUseTool } = c.query.options;
  for (const name of ['Bash', 'Read', 'Edit', 'WebFetch', 'Agent', 'Skill', 'AskUserQuestion', 'mcp__other__run', 'mcp__codax__run', 'mcp__controller__workspace__bash', 'coda__run'])
    assert.equal((await canUseTool(name, {}, ctx())).behavior, 'deny', name);
  assert.equal(c.out.some(m => m.method === 'session/request_permission' || m.method === 'elicitation/create'), false, 'a denied tool is not put to the user');
  const rule = (destination, type = 'addRules') => ({ type, destination, behavior: 'allow', rules: [{ toolName: 'mcp__coda__workflow_run' }] });
  const suggestions = [rule('userSettings'), rule('projectSettings'), rule('localSettings'), { type: 'addDirectories', destination: 'session', directories: ['/x'] },
    { type: 'removeDirectories', destination: 'session', directories: ['/x'] }, { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
    rule('session'), rule('cliArg', 'replaceRules')];
  for (const name of ['mcp__coda__workflow_run', 'mcp__my_server__run']) {
    const asking = canUseTool(name, { a: 1 }, ctx({ suggestions }));
    const request = await c.asked('session/request_permission');
    assert.deepEqual(request.params.options.map(o => [o.optionId, o.kind]), [['allow-once', 'allow_once'], ['suggestion-0', 'allow_always'], ['suggestion-1', 'allow_always'], ['deny', 'reject_once']]);
    assert.match(request.params.options[1].name, /本会话/); assert.match(request.params.options[2].name, /本进程/);
    c.answer(request.id, { outcome: { outcome: 'selected', optionId: 'suggestion-1' } });
    assert.deepEqual(await asking, { behavior: 'allow', updatedInput: { a: 1 }, updatedPermissions: [suggestions[7]] });
  }
});

test('every approval mode, a model service\'s model and back, and a resumed session keep the seal', async t => {
  const provider = await (async () => {
    const { createServer } = await import('node:http');
    const server = createServer((request, response) => { response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }] })); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const provided = { 'deepseek/anthropic': { plugin: 'deepseek', title: 'DeepSeek', api: 'anthropic-messages', url: `http://127.0.0.1:${server.address().port}` } };
    return { CODA_PLUGIN_SETTINGS: JSON.stringify({ 'claude.modelProviders': Object.keys(provided) }), CODA_MODEL_PROVIDERS: JSON.stringify(provided) };
  })();
  const c = await setup(t, { env: { ...PACKAGED, ...provider } });
  const opened = await c.open();
  const first = c.query;
  assert.ok(opened.configOptions.find(o => o.id === 'model').options.some(group => group.group === 'deepseek/anthropic' && group.options.length === 1), 'the local model service is listed');
  assert.equal(opened.configOptions.some(o => o.id === 'ultracode'), false);
  for (const mode of ['auto', 'bypassPermissions', 'dontAsk', 'plan', 'default']) {
    assert.equal((await c.set('mode', mode)).error, undefined, mode);
    assert.equal(first.mode, mode);
  }
  assert.equal((await c.set('effort', 'high')).error, undefined);
  assertSealed(first);
  // To the service's model: the next turn runs in a query of its own, as sealed.
  assert.equal((await c.set('model', 'deepseek/anthropic/deepseek-chat')).error, undefined);
  assert.equal((await c.set('mode', 'bypassPermissions')).error, undefined);
  await c.prompt('hello');
  const second = queries.get(c.sessionId);
  assert.notEqual(second, first);
  assert.deepEqual([second.options.model, second.options.permissionMode, second.options.settings.env.ANTHROPIC_MODEL], ['deepseek-chat', 'bypassPermissions', 'deepseek-chat']);
  assertSealed(second);
  assert.equal((await second.options.canUseTool('Bash', {}, ctx())).behavior, 'deny');
  // And back to Claude's own.
  assert.equal((await c.set('model', 'other-model')).error, undefined);
  await c.prompt('again');
  const third = queries.get(c.sessionId);
  assert.notEqual(third, second);
  assert.equal(third.options.model, 'other-model');
  assertSealed(third);
  assert.deepEqual(JSON.parse(readFileSync(third.options.extraArgs['mcp-config'], 'utf8')), JSON.parse(readFileSync(first.options.extraArgs['mcp-config'], 'utf8')));
  // A new process resumes the native session: sealed again, from the servers it is given then.
  const loaded = await setup(t, { env: { ...PACKAGED, ...provider }, cwd: await mkdtemp(join(tmpdir(), 'coda-claude-packaged-')) });
  await loaded.initialize();
  await rm(loaded.cwd, { recursive: true, force: true });
  loaded.cwd = c.cwd;
  loaded.session.env.CODA_PLUGIN_STATE = c.cwd;
  const result = (await loaded.request('session/load', { sessionId: c.sessionId, cwd: c.cwd, mcpServers: [{ ...coda, name: 'other' }], additionalDirectories: ['/untrusted'] })).result;
  assert.ok(result.configOptions);
  const resumed = queries.get(c.sessionId);
  assert.equal(resumed.options.resume, c.sessionId);
  assertSealed(resumed, ['other']);
  loaded.sessionId = c.sessionId;
  assert.equal((await resumed.options.canUseTool('mcp__coda__run', {}, ctx())).behavior, 'deny');
  assert.equal((await loaded.set('mode', 'bypassPermissions')).error, undefined);
  await loaded.set('model', 'deepseek/anthropic/deepseek-chat');
  await loaded.prompt('resumed');
  const rerouted = queries.get(c.sessionId);
  assert.notEqual(rerouted, resumed);
  assertSealed(rerouted, ['other']);
});

test('a packaged session offers no Ultracode and no compaction', async t => {
  const c = await setup(t, { env: PACKAGED });
  const opened = await c.open();
  assert.equal(opened.configOptions.some(o => o.id === 'ultracode'), false);
  for (const value of [true, false]) assert.match((await c.set('ultracode', value)).error.message, /Ultracode 不可用/);
  assert.deepEqual(c.query.flags ?? [], []);
  assert.equal((await c.initialize()).result.agentCapabilities._meta.coda.compact, undefined);
  assert.deepEqual((await c.request('_coda/session/compact', { sessionId: c.sessionId })).result,
    { compacted: false, reason: '封装会话禁用了斜杠命令，无法使用 /compact' });
  assert.equal(c.query.received.some(m => m.message.content === '/compact'), false);
});

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC';
const image = (data = PNG, mimeType = 'image/png') => ({ type: 'image', data, mimeType });

test('a packaged session declares image prompts and gives Claude the images of a prompt in order, with the text or alone', async t => {
  const c = await setup(t, { env: PACKAGED });
  assert.equal((await c.initialize()).result.agentCapabilities.promptCapabilities.image, true);
  await c.open();
  const titled = [];
  const heard = c.session.heard.bind(c.session);
  c.session.heard = content => { titled.push(content); return heard(content); };
  const send = prompt => request(c, prompt);
  const request = (c, prompt) => c.request('session/prompt', { sessionId: c.sessionId, prompt });
  assert.equal((await send([{ type: 'text', text: '看图' }, image(), { type: 'text', text: '再看' }, image('QUJD', 'image/jpeg')])).result.stopReason, 'end_turn');
  assert.deepEqual(c.query.received.at(-1).message.content, [
    { type: 'text', text: '看图' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
    { type: 'text', text: '再看' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } }]);
  // Only an image: no empty text.
  await send([image()]);
  assert.deepEqual(c.query.received.at(-1).message.content, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]);
  // The types the API takes go in whatever their case, named as the API names them.
  await send([image(), image('QUJD', 'IMAGE/WebP')]);
  assert.deepEqual(c.query.received.at(-1).message.content, [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } },
    { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'QUJD' } }]);
  // What the title is made of is the text alone, never an image's data.
  assert.deepEqual(titled, ['看图\n再看', '', '']);
  assert.equal(titled.join('').includes(PNG), false);
  assertSealed(c.query);
});

// Images Claude cannot be given: of a type the API does not take, with a type that is no string, with no data; each alone and
// among text and an image it can be given.
const unfit = [image('Qk0=', 'image/bmp'), image('JVBERi0=', 'application/pdf'), { type: 'image', data: PNG, mimeType: 42 }, image('')]
  .flatMap(bad => [[bad], [{ type: 'text', text: '混合' }, image(), bad]]);
const invalid = { code: -32602, message: /图片/ };

test('a prompt or a steering message with an image Claude cannot be given is refused: nothing of it goes to Claude or into the title', async t => {
  const c = await setup(t, { env: PACKAGED });
  await c.open();
  const titled = [];
  const heard = c.session.heard.bind(c.session);
  c.session.heard = content => { titled.push(content); return heard(content); };
  // An invalid input, not a session ended: no recovery mark, and the session goes on running.
  const { error } = await c.request('session/prompt', { sessionId: c.sessionId, prompt: [{ type: 'text', text: '混合' }, image('Qk0=', 'image/bmp')] });
  assert.equal(error.code, -32602);
  assert.match(error.message, /不支持的图片格式：image\/bmp/);
  assert.equal(error.data?._meta?.coda?.failure, undefined);
  for (const prompt of unfit) {
    await assert.rejects(c.session.prompt({ prompt }), error => invalid.message.test(error.message) && error.code === invalid.code
      && error.data?._meta?.coda?.failure === undefined);
  }
  assert.equal(c.session.phase, 'running');
  assert.equal((await c.request('session/prompt', { sessionId: c.sessionId, prompt: [{ type: 'text', text: '看图' }, image()] })).result.stopReason, 'end_turn');
  assert.deepEqual(c.query.received.at(-1).message.content,
    [{ type: 'text', text: '看图' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]);
  // Steered with no turn going, into one, or with as many waiting as may be: refused all the same, neither handed back to be
  // sent as a prompt nor injected.
  const steer = prompt => c.request('_session/steering', { sessionId: c.sessionId, prompt });
  const refusedSteering = async () => {
    for (const prompt of unfit) {
      const steered = await steer(prompt);
      assert.equal(steered.error?.code, -32602, JSON.stringify(steered));
      assert.match(steered.error.message, /图片/);
    }
  };
  await refusedSteering();
  const pending = c.prompt('tool-round'); await until(() => c.query.inputId);
  await refusedSteering();
  assert.equal(c.session.steering.size, 0);
  const steered = Array.from({ length: 32 }, (_, i) => `插话 ${i + 1}`);
  for (const text of steered) assert.deepEqual((await steer([{ type: 'text', text }])).result, { outcome: 'injected' });
  await refusedSteering();
  assert.equal(c.session.steering.size, 32);
  await writeFile(join(c.query.options.cwd, '.finish-tool'), '');
  assert.equal((await pending).result.stopReason, 'end_turn');
  assert.deepEqual(c.query.received.slice(1).map(m => m.message.content), ['tool-round', ...steered]);
  assert.deepEqual(titled, ['看图', 'tool-round', ...steered]);
});

test('a borrowed isolated session refuses an image Claude cannot be given before the prompt waits to run, and runs one it can as given', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'coda-claude-isolated-image-'));
  let session;
  t.after(async () => { await session?.close(); await rm(directory, { recursive: true, force: true }); });
  const fixture = fixtureSdk(), started = [];
  // Not the host's environment: a borrowed run takes no CODA_AGENT_POLICY.
  session = new ClaudeSession({ sdk: { ...fixture, query(input) { const query = fixture.query(input); started.push(query); return query; } },
    env: { CODA_PLUGIN_STATE: directory }, borrowed: { directory, server: { type: 'http', url: 'http://127.0.0.1:9/token' },
      isolated: { signal: new AbortController().signal } } });
  await session.open({ cwd: directory });
  for (const prompt of unfit) {
    const refused = session.prompt({ prompt });
    assert.equal(session.pendingInputs.length, 0);
    await assert.rejects(refused, error => invalid.message.test(error.message) && error.code === invalid.code
      && error.data?._meta?.coda?.failure === undefined);
  }
  assert.equal(started.at(-1).received.length, 0);
  assert.equal((await session.prompt({ prompt: [{ type: 'text', text: '先说' }] })).stopReason, 'end_turn');
  assert.equal((await session.prompt({ prompt: [{ type: 'text', text: '看图' }, image()] })).stopReason, 'end_turn');
  assert.deepEqual(started.at(-1).received.map(m => m.message.content), ['先说',
    [{ type: 'text', text: '看图' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }]]);
});

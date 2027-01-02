// A packaged Codex session (`CODA_AGENT_POLICY=packaged`, plugins/codex/README.md「封装会话」): the locked native CLI whose
// model requests carry only the tools of the stdio MCP services the host gives, whatever the mode, model, effort or resumption,
// and nothing of the machine's or the project's Codex configuration.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AgentProcess } from '../../helpers/agent.mjs';
import { assertModelTools, captureEvidence, fakeResponses } from '../../helpers/codex-responses.mjs';
import { assertNativeMcpTools, png } from './mcp-fixture.mjs';
import { stdioTools } from '../../../plugins/codex/agent/isolated-tools.mjs';
import { identity } from '../../../plugins/codex/scripts/manager.mjs';

const entry = fileURLToPath(new URL('../../../plugins/codex/agent/entry.mjs', import.meta.url));
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const MARKERS = ['skills_instructions', 'skill-creator', 'HOST-DEVELOPER-MARKER', 'HOST-MCP-MARKER', 'HOST-SKILL-MARKER', 'AGENTS-MD-MARKER', 'CODEX-MD-MARKER', 'PROJECT-CONFIG-MARKER',
  'FAILED-OPENING-INSTRUCTIONS'];
const SEALED = ['namespace:mcp__coda', 'mcp__coda.lookup'];
const LEGACY = ['namespace:coda_coda', 'coda_coda.lookup'];

// node:test runs after hooks in registration order. Stop every writer before removing the
// session (especially its SQLite files), even when a prompt assertion failed.
function sessionAgents(t, dir) {
  const agents = [];
  t.after(async () => {
    for (const agent of agents) agent.kill();
    await Promise.all(agents.map(agent => agent.exited));
    await rm(dir, { recursive: true, force: true });
  });
  return agents;
}

// The agent as the host starts it, with `loader` (a module source, or none) imported first.
async function start(agents, dir, env, loader, onMessage) {
  const imports = [];
  if (loader) {
    const file = join(dir, `loader-${Math.random().toString(36).slice(2)}.mjs`);
    await writeFile(file, loader);
    imports.push('--import', pathToFileURL(file).href);
  }
  const agent = new AgentProcess({ onMessage, command: `exec ${[process.execPath, ...imports, entry].map(quote).join(' ')}`, cwd: env.PROJECT ?? dir,
    env: { PATH: process.env.PATH, HOME: join(dir, 'home'), CODA_AGENT_POLICY: 'packaged', CODA_PLUGIN_STATE: join(dir, 'state'), ...env } });
  agents.push(agent);
  return agent;
}

for (const [why, env, loader, refusal] of [
  ['an unknown policy', { CODA_AGENT_POLICY: 'sealed' }, null, /CODA_AGENT_POLICY 的值「sealed」无法识别/],
  ['an unsupported OS', {}, "Object.defineProperty(process, 'platform', { value: 'freebsd' });", /封装 Codex 拒绝启动：隔离 Codex 不支持此平台：freebsd-/],
  ['a binary that cannot start', {}, `
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (!url.endsWith('/isolated-config.mjs')) return loaded;
      return { ...loaded, source: loaded.source.toString().replace('command: executable', 'command: "/nonexistent/codex"') };
    } });`, /封装 Codex 拒绝启动：无法启动 Codex/],
]) {
  test(`a packaged session refuses to start on ${why}`, { timeout: 15_000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'coda-codex-packaged-refused-'));
    const agents = sessionAgents(t, dir);
    const agent = await start(agents, dir, env, loader);
    assert.deepEqual(await agent.exited, { code: 1, signal: null });
    assert.match(agent.stderr, refusal);
  });
}

// The effort a request runs at: a lite request keeps its first `reasoning` and says each change as a `configuration_update` item.
const effortOf = body => body.input.findLast(item => item.type === 'configuration_update' && item.reasoning)?.reasoning.effort ?? body.reasoning?.effort;
const jwt = claims => ['{"alg":"none"}', JSON.stringify(claims), 'sig'].map(part => Buffer.from(part).toString('base64url')).join('.');
const accessToken = (seconds, account = 'acct-packaged') => jwt({ exp: Math.floor(Date.now() / 1000) + seconds, 'https://api.openai.com/auth': { chatgpt_account_id: account, chatgpt_plan_type: 'pro', chatgpt_user_id: 'user-packaged' } });
const chatgptLogin = access => ({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, last_refresh: new Date().toISOString(),
  tokens: { access_token: access, id_token: jwt({ email: 'owner@example.com' }), refresh_token: 'host-refresh-token', account_id: 'acct-packaged' } });
// What the machine and the project have that a packaged session must not see: Codex's own login (which it is signed in with,
// through tokens), configuration with developer instructions and an MCP service, Skills, AGENTS.md and CODEX.md. An `expiring`
// login has under a minute left; `login` is the auth.json there is, if any. With either the machine's config.toml is no TOML at
// all: a Codex that read it would not start.
async function hostFiles(dir, expiring, login) {
  const home = join(dir, 'home'), project = join(dir, 'project');
  const access = accessToken(expiring ? 30 : 3600);
  for (const path of ['.codex/skills/host-skill', '.agents/skills/agents-skill']) await mkdir(join(home, path), { recursive: true });
  for (const path of ['.codex', '.agents/skills/project-skill']) await mkdir(join(project, path), { recursive: true });
  if (login !== null) await writeFile(join(home, '.codex/auth.json'), JSON.stringify(login ?? chatgptLogin(access)));
  const config = marker => `developer_instructions = "${marker} HOST-DEVELOPER-MARKER"\n[features]\nshell_tool = true\n[mcp_servers.host]\ncommand = "/bin/echo"\nargs = ["HOST-MCP-MARKER"]\n`;
  await writeFile(join(home, '.codex/config.toml'), config('home') + (expiring || login !== undefined ? '[[[ not toml\n' : ''));
  await writeFile(join(project, '.codex/config.toml'), config('PROJECT-CONFIG-MARKER'));
  for (const path of [join(home, '.codex/skills/host-skill'), join(home, '.agents/skills/agents-skill'), join(project, '.agents/skills/project-skill')])
    await writeFile(join(path, 'SKILL.md'), '---\nname: marker-skill\ndescription: HOST-SKILL-MARKER\n---\nHOST-SKILL-MARKER\n');
  await writeFile(join(project, 'AGENTS.md'), 'AGENTS-MD-MARKER');
  await writeFile(join(project, 'CODEX.md'), 'CODEX-MD-MARKER');
  return { project, access };
}

// The host's `coda` service: a stdio MCP server with one tool, which writes down its process ID as it starts, and each call and
// the token it was given. `mode`: `other` lists another tool, `exits` ends once it has listed its tools, `broken` ends at once,
// `mute` closes its output as it is called, and goes on running; `stubborn` ignores SIGTERM and ends only as its input does, and
// `deaf` ignores SIGTERM and the end of its input alike.
const MCP_SERVER = `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
const [calls, pids, mode] = process.argv.slice(2);
const contract = join(dirname(pids), 'contract.json');
appendFileSync(pids, process.pid + '\\n');
if (mode === 'broken') process.exit(1);
if (mode === 'stubborn' || mode === 'deaf') process.on('SIGTERM', () => {});
if (mode === 'deaf') setInterval(() => {}, 60_000);
const say = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
createInterface({ input: process.stdin }).on('close', () => { if (mode === 'stubborn') process.exit(0); }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'initialize') say({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'coda', version: '1' } } });
  else if (method === 'tools/list') {
    say({ id, result: { tools: existsSync(contract) ? JSON.parse(readFileSync(contract)) : [{ name: mode === 'other' ? 'other_lookup' : 'lookup', description: 'Look up an evaluation case', inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } }] } });
    if (mode === 'exits') process.stdout.end(() => process.exit(0));
  }
  else if (method === 'tools/call' && mode === 'mute') {
    process.stdout.end();
    setInterval(() => {}, 60_000);
  }
  else if (method === 'tools/call') {
    appendFileSync(calls, JSON.stringify({ arguments: params.arguments, token: process.env.CODA_TOKEN, cwd: process.cwd() }) + '\\n');
    const key = params.arguments.id;
    if (key === 'failure') say({ id, result: { isError: true, content: [{ type: 'text', text: 'case unavailable' }] } });
    else say({ id, result: { content: [{ type: 'text', text: 'case ' + key + ' is ready' },
      ...(key === 'image' ? [{ type: 'image', mimeType: 'image/png', data: ${JSON.stringify(png)} }] : [])] } });
  } else if (id !== undefined) say({ id, error: { code: -32601, message: 'Method not found' } });
});`;

// A `coda` stdio MCP service as the host gives it, from `dir`, in `mode`.
const codaService = (dir, mode = '') => ({ name: 'coda', command: process.execPath, args: [join(dir, 'mcp.mjs'), join(dir, 'calls.jsonl'), join(dir, 'pids'), mode],
  env: [{ name: 'CODA_TOKEN', value: 'coda-token' }] });
// The process IDs of the `coda` services started from `dir`, in order; whether one still runs, after `ms` (two seconds).
const servicePids = async dir => (await readFile(join(dir, 'pids'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(Number);
async function running(pid, ms = 2000) {
  for (let i = 0; i < ms / 20; i++) {
    try { process.kill(pid, 0); } catch { return false; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return true;
}
async function mcpDir(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'coda-codex-packaged-mcp-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'mcp.mjs'), MCP_SERVER);
  return dir;
}

// One packaged session's harness: the host's files, the `coda` service, Responses servers for Codex's own models (`own`, as
// ChatGPT's backend and its sign-in) and two model services; `services` are those chosen in Coda, `settings` the plugin's others,
// `login` the machine's auth.json (none: null), `osascript` a program in place of macOS's `osascript` (fakeKeychain), `adapter` a
// `[before, after]` replacement in the locked codex-acp's source, and `env` more of the host's. A model request on Codex's own
// models that `h.refuse` says yes to is answered 401. Started by default as a session whose `CODA_SESSION_TMP` is `session-tmp`.
async function packagedSession(t, services, { expiring = false, settings = {}, login, osascript, adapter, routingProxy = false, env: more = {} } = {}) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'coda-codex-packaged-')));
  const agents = sessionAgents(t, dir);
  const { project, access } = await hostFiles(dir, expiring, login);
  const renewed = accessToken(3600);
  const calls = join(dir, 'calls.jsonl'), sessionTmp = join(dir, 'session-tmp');
  await writeFile(join(dir, 'mcp.mjs'), MCP_SERVER);
  const updates = [];
  const h = { dir, calls, project, access, callTool: false, updates };
  const selectTool = body => h.callTool && body.input.findLastIndex(item => item.type === 'function_call_output')
    < body.input.findLastIndex(item => item.role === 'user')
    ? typeof h.callTool === 'object' ? h.callTool
      : { name: 'lookup', namespace: h.legacy ? 'coda_coda' : 'mcp__coda', arguments: { id: h.callTool === true ? 'case-7' : h.callTool } }
    : undefined;
  const proxyOrigin = 'http://codex-routing.invalid';
  const routingPath = (routingProxy ? proxyOrigin : '') + '/backend-api/wham/accounts/check';
  const servers = {
    own: await fakeResponses(t, [], selectTool, { [routingPath]: () => h.routing ?? { account_ordering: ['acct-packaged', 'acct-other'],
      accounts: ['acct-packaged', 'acct-other'].map(id => ({ id, plan_type: 'pro', workspace_backend_origin: 'https://chatgpt.com', account_routing_override: 'NO_CONSTRAINT' })) },
      '/oauth/token': () => {
        h.renewing?.();
        return { access_token: renewed, id_token: jwt({ email: 'owner@example.com' }), refresh_token: 'renewed-refresh-token' };
      } }, request => h.refuse?.(request) ?? false),
    first: await fakeResponses(t, ['test-first'], selectTool),
    second: await fakeResponses(t, ['test-second'], selectTool),
  };
  const providers = {};
  for (const name of ['first', 'second']) {
    await writeFile(join(dir, `${name}-key`), `key-${name}`);
    providers[name] = { api: 'openai-responses', url: servers[name].url, keyFile: join(dir, `${name}-key`) };
  }
  // Codex's own models are served, and its login renewed, by `own` here instead of ChatGPT's backend and sign-in service.
  const own = servers.own.url;
  const chatgpt = (routingProxy ? proxyOrigin : new URL(own).origin) + '/backend-api';
  const loader = `
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (${JSON.stringify(!!osascript)} && url.endsWith('/agent/keychain.mjs')) {
        const source = loaded.source.toString(), anchor = "const OSASCRIPT = '/usr/bin/osascript';";
        if (!source.includes(anchor)) throw new Error('missing osascript anchor');
        return { ...loaded, source: source.replace(anchor, ${JSON.stringify(`const OSASCRIPT = ${JSON.stringify(osascript ?? '')};`)}) };
      }
      if (${JSON.stringify(!!adapter)} && url.endsWith('/codex-acp/dist/index.js')) {
        const source = loaded.source.toString(), [before, after] = ${JSON.stringify(adapter ?? [])};
        if (source.split(before).length !== 2) throw new Error('missing adapter anchor');
        return { ...loaded, source: source.replace(before, () => after) };
      }
      if (process.env.FIXTURE_LEGACY_START && url.endsWith('/agent/sealed-adapter.mjs')) {
        const source = loaded.source.toString();
        return { ...loaded, source: source.replace('if (resume && runtime.tools.hasManifest(params.threadId)) return runtime.tools.thread(params, true, send, restored);',
          'if (!resume || runtime.tools.hasManifest(params.threadId)) return runtime.tools.thread(params, resume, send, restored);') };
      }
      if (process.env.FIXTURE_LEGACY_START && url.endsWith('/agent/sealed-entry.mjs')) {
        return { ...loaded, source: loaded.source.toString().replace("legacy = message.method !== 'session/new' && tools.hasManifest(params.sessionId);", 'legacy = true;') };
      }
      if (!url.endsWith('/isolated-config.mjs')) return loaded;
      const source = loaded.source.toString();
      const config = 'export const packagedConfig = catalog => ({', env = "LANG: 'en_US.UTF-8',";
      if (!source.includes(config) || !source.includes(env)) throw new Error('missing config anchor');
      return { ...loaded, source: source.replace(config, config +
        ' openai_base_url: ${JSON.stringify(own)}, chatgpt_base_url: ${JSON.stringify(chatgpt)},')
        .replace(env, env + ${JSON.stringify(` CODEX_REFRESH_TOKEN_URL_OVERRIDE: ${JSON.stringify(own.replace(/\/v1$/, '/oauth/token'))},`)}) };
    } });`;
  const env = { PROJECT: project,
    CODEX_CONFIG: JSON.stringify({ features: { shell_tool: true }, web_search: 'live', developer_instructions: 'HOST-DEVELOPER-MARKER' }),
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'codex.modelProviders': services, ...settings }),
    CODA_MODEL_PROVIDERS: JSON.stringify(providers),
    ...routingProxy && { HTTP_PROXY: new URL(own).origin, NO_PROXY: '127.0.0.1' }, ...more };
  const systemPrompt = { mode: 'append', content: [{ type: 'text', text: 'PACKAGED-SYSTEM-PROMPT' }] };
  const authorization = { own: `Bearer ${expiring ? renewed : access}`, first: 'Bearer key-first', second: 'Bearer key-second' };
  let agent;
  const reply = (method, params) => agent.request(method, params, { timeout: 20_000 });
  const ask = async (method, params) => {
    const answer = await reply(method, params);
    assert.ok(answer.result, `${method}: ${JSON.stringify(answer.error)} ${agent.stderr}`);
    return answer.result;
  };
  Object.assign(h, {
    ask, reply, servers, renewed, authorization, routingPath,
    notify: (method, params) => agent.notify(method, params),
    // The agent of the session `identity` (its CODA_SESSION_TMP or CODA_THREAD_ID), after the one before ends with its input.
    async start(identity = { CODA_SESSION_TMP: sessionTmp }, legacyStart = false) {
      if (agent) assert.notEqual(await agent.closeInput(20_000), null, 'the agent did not end with its input');
      agent = await start(agents, dir, { ...env, ...identity, ...legacyStart && { FIXTURE_LEGACY_START: '1' } }, loader, message => {
        if (message.method === 'session/update') updates.push(message.params.update);
      });
      return ask('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true } })
        .catch(error => { throw new Error(`${error.message}\n${agent.stderr}`); });
    },
    open: async (method = 'session/new', mode) => {
      const opened = await ask(method, { cwd: project, mcpServers: [codaService(dir, mode)], systemPrompt, ...h.sessionId && { sessionId: h.sessionId } });
      h.sessionId ??= opened.sessionId;
      return opened;
    },
    params: (mode, more) => ({ cwd: project, mcpServers: [codaService(dir, mode)], systemPrompt, ...more }),
    set: (configId, value) => ask('session/set_config_option', { sessionId: h.sessionId, configId, value }),
    // A prompt, whose model requests (ChatGPT's backend is also told of Codex's analytics) all go to `on`, on `model` at `effort`,
    // with the host's tools alone (`tools`), Coda's session instructions and nothing of the host's files.
    async prompt(phase, { on, model = 'gpt-6.3-astra', effort, count = 1, tools = h.legacy ? LEGACY : SEALED, blocks = [{ type: 'text', text: phase }] }) {
      const starts = Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, server.requests.length]));
      assert.equal((await ask('session/prompt', { sessionId: h.sessionId, prompt: blocks })).stopReason, 'end_turn');
      let sent;
      for (const [name, server] of Object.entries(servers)) {
        const requests = server.requests.slice(starts[name]).filter(request => request.path === '/v1/responses');
        assert.equal(requests.length, name === on ? count : 0, `${phase} on ${name}`);
        if (name !== on) continue;
        captureEvidence(t, phase, requests);
        (h.legacy ? assertModelTools : assertNativeMcpTools)(requests, tools);
        for (const request of requests) {
          assert.equal(request.body.model, model);
          if (effort) assert.equal(effortOf(request.body), effort, phase);
          assert.equal(request.authorization, authorization[name]);
          const body = JSON.stringify(request.body);
          for (const marker of MARKERS) assert.ok(!body.includes(marker), `${phase}: ${marker} reached the model`);
          assert.ok(body.includes('PACKAGED-SYSTEM-PROMPT'), `${phase}: the session instructions are missing`);
          assert.ok(!body.includes('<permissions instructions>'), `${phase}: permissions instructions reached the model`);
        }
        sent = requests;
      }
      return sent;
    },
    // The login stays in memory and the session writes its history to its private home.
    async assertIsolated() {
      const home = join(sessionTmp, 'codex-packaged', 'home');
      assert.ok((await readdir(join(home, 'sessions'))).length, 'the session was not kept in its own home');
      for (const name of ['auth.json', 'config.toml', 'AGENTS.md']) await assert.rejects(readFile(join(home, name)), { code: 'ENOENT' });
      assert.deepEqual(await readdir(join(sessionTmp, 'codex-packaged', 'workspace')), []);
    },
  });
  return h;
}
const option = (options, id) => options.find(each => each.id === id);

test('a packaged session with no MCP sends developer instructions and no tools or permissions instructions',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, []);
    await h.start();
    h.sessionId = (await h.ask('session/new', { ...h.params(''), mcpServers: [] })).sessionId;
    await h.prompt('a clean first turn', { on: 'own', tools: [] });
    await h.assertIsolated();
  });

test('a workspace routing discovery failure reaches Coda as a temporary error before input is accepted',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, ['first']);
    h.routing = 'invalid workspace routing response';
    await h.start();
    await h.open();
    const answer = await h.reply('session/prompt', { sessionId: h.sessionId, prompt: [{ type: 'text', text: 'first turn' }] });
    assert.ok(h.servers.own.seen.some(request => request.path === h.routingPath));
    assert.equal(h.servers.own.requests.filter(request => request.path === '/v1/responses').length, 0);
    assert.match(answer.error?.message ?? '', /^封装 Codex 没能登录 Codex 账号：workspace routing discovery failed/);
    assert.deepEqual(answer.error.data?._meta?.coda?.failure, { kind: 'service_unavailable', input: 'not_accepted' });
  });

test('a packaged session discovers workspace routing through the host HTTP proxy',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, [], { routingProxy: true });
    await h.start();
    await h.open();
    assert.ok(h.servers.own.seen.some(request => request.path === h.routingPath));
    await h.prompt('after proxied workspace discovery', { on: 'own' });
  });

test('a packaged session on a ChatGPT account keeps only the host MCP tools through new, a tool call, effort, mode, close, load and another process',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, []);
    const initialized = await h.start();
    assert.deepEqual(initialized.agentCapabilities._meta.coda, { waits: {} });
    // The handshake declares only what the entry takes: no sign-in or sign-out, providers, fork, delete, goal, or MCP but stdio.
    const { agentCapabilities: declared } = initialized;
    assert.deepEqual(initialized.authMethods, []);
    assert.deepEqual(Object.keys(declared).sort(), ['_meta', 'loadSession', 'mcpCapabilities', 'promptCapabilities', 'sessionCapabilities']);
    assert.deepEqual(declared.mcpCapabilities, { acp: false, http: false, sse: false });
    assert.deepEqual(Object.keys(declared.sessionCapabilities).sort(), ['close', 'list', 'resume', 'systemPrompt']);
    assert.deepEqual(Object.keys(declared._meta), ['coda']);
    assert.deepEqual(initialized._meta, { steering: { supported: true } });
    const opened = await h.open();
    assert.equal(option(opened.configOptions, 'model').currentValue, 'gpt-6.3-astra');
    const efforts = option(opened.configOptions, 'reasoning_effort');
    assert.deepEqual(efforts.options.map(each => each.value), ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
    assert.equal(efforts.currentValue, 'low');
    await h.prompt('session/new', { on: 'own', effort: 'low' });

    h.callTool = true;
    const [, followUp] = await h.prompt('native MCP → stdio tool call', { on: 'own', count: 2 });
    h.callTool = false;
    assert.match(JSON.stringify(followUp.body.input.find(item => item.type === 'function_call_output')), /case case-7 is ready/);
    assert.deepEqual((await readFile(h.calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line)), [{ arguments: { id: 'case-7' }, token: 'coda-token', cwd: h.project }]);

    await h.set('reasoning_effort', 'high');
    await h.prompt('thought_level: high', { on: 'own', effort: 'high' });
    await h.ask('session/set_mode', { sessionId: h.sessionId, modeId: 'agent-full-access' });
    await h.prompt('session/set_mode: agent-full-access', { on: 'own', effort: 'high' });
    await h.set('mode', 'agent');
    await h.prompt('mode: agent', { on: 'own', effort: 'high' });
    await h.set('reasoning_effort', 'xhigh');
    await h.prompt('thought_level: xhigh', { on: 'own', effort: 'xhigh' });

    await h.ask('session/close', { sessionId: h.sessionId });
    await h.open('session/load');
    await h.set('reasoning_effort', 'high');
    await h.prompt('session/load', { on: 'own', effort: 'high' });

    await h.start();
    const loaded = await h.open('session/load');
    assert.equal(option(loaded.configOptions, 'model').currentValue, 'gpt-6.3-astra');
    await h.set('reasoning_effort', 'high');
    await h.prompt('session/load in another process', { on: 'own', effort: 'high' });
    await h.assertIsolated();
  });

test('native stdio MCP refreshes a changed contract on hot resume and cold load', { timeout: 15_000 }, async t => {
  const h = await packagedSession(t, []);
  const schema = name => ({ type: 'object', properties: { [name]: { type: 'string' } }, required: [name] });
  const tool = (name, description, parameter) => ({ name, description, inputSchema: schema(parameter) });
  const set = tools => writeFile(join(h.dir, 'contract.json'), JSON.stringify(tools));
  await set([tool('lookup', 'Initial contract', 'id'), tool('obsolete', 'Initial only', 'id')]);
  await h.start();
  await h.open();
  await h.prompt('before changes', { on: 'own', tools: [...SEALED, 'mcp__coda.obsolete'] });
  await assert.rejects(readdir(join(h.dir, 'session-tmp', 'codex-packaged', 'tool-manifests')), { code: 'ENOENT' });

  for (const [open, version, retired] of [['session/resume', 'hot', 'obsolete'], ['session/load', 'cold', 'extra_hot']]) {
    const current = [tool('lookup', 'Changed contract ' + version, 'key_' + version), tool('extra_' + version, 'New tool', 'id')];
    await set(current);
    if (version === 'cold') await h.start();
    await h.open(open);
    const [request] = await h.prompt(version, { on: 'own', tools: [...SEALED, 'mcp__coda.extra_' + version] });
    const body = JSON.stringify(request.body);
    assert.match(body, new RegExp('Changed contract ' + version));
    assert.match(body, new RegExp('key_' + version));
    assert.ok(!body.includes('mcp__coda.' + retired));
    assert.ok(!body.includes('"name":"' + retired + '"'));
  }
});

test('native stdio MCP forwards PNG output and preserves successful and failed ACP tool details', { timeout: 15_000 }, async t => {
  const h = await packagedSession(t, ['first']);
  await h.start();
  await h.open();
  await h.set('model', 'first/test-first');
  for (const key of ['image', 'failure']) {
    h.callTool = key;
    const from = h.updates.length;
    const [, followUp] = await h.prompt('tool result ' + key, { on: 'first', model: 'test-first', count: 2 });
    const updates = h.updates.slice(from);
    const terminal = updates.find(update => update.sessionUpdate === 'tool_call_update' && update.rawOutput);
    assert.deepEqual(terminal?.rawInput, { server: 'coda', tool: 'lookup', arguments: { id: key } });
    const { result, error } = terminal.rawOutput;
    assert.equal(error, null);
    if (key === 'image') {
      assert.equal(terminal.status, 'completed');
      assert.deepEqual(result.content[1], { type: 'image', mimeType: 'image/png', data: png });
      assert.ok(followUp.body.input.some(item => item.type === 'function_call_output'
        && item.output.some(part => part.type === 'input_image' && part.image_url === 'data:image/png;base64,' + png)));
    } else {
      assert.equal(terminal.status, 'failed');
      assert.deepEqual(result.content, [{ type: 'text', text: 'case unavailable' }]);
    }
  }
});

test('the tool-only stdio service leaves native resources empty and unreadable', { timeout: 15_000 }, async t => {
  const h = await packagedSession(t, ['first']);
  await h.start();
  await h.open();
  await h.set('model', 'first/test-first');
  for (const [name, argumentsValue, expected] of [
    ['list_mcp_resources', {}, /"resources":\s*\[\]/],
    ['list_mcp_resource_templates', {}, /"resourceTemplates":\s*\[\]/],
    ['read_mcp_resource', { server: 'coda', uri: 'coda://private' }, /Method not found/],
  ]) {
    h.callTool = { name, arguments: argumentsValue };
    const [, followUp] = await h.prompt(name, { on: 'first', model: 'test-first', count: 2 });
    const { output } = followUp.body.input.findLast(item => item.type === 'function_call_output');
    assert.match(output, expected);
  }
});

test('a historical dynamicTools session resumes in the normal packaged runtime and reports rawOutput', { timeout: 15_000 }, async t => {
  const h = await packagedSession(t, []);
  h.legacy = true;
  await h.start(undefined, true);
  await h.open();
  await h.prompt('persist old session', { on: 'own' });
  const [manifest] = JSON.parse(await readFile(join(h.dir, 'session-tmp', 'codex-packaged', 'tool-manifests', h.sessionId + '.json')));
  assert.equal(manifest.name, 'coda_coda');
  await h.start();
  await h.open('session/load');
  h.callTool = true;
  const from = h.updates.length;
  await h.prompt('call the historical tool', { on: 'own', count: 2 });
  const terminal = h.updates.slice(from).find(update => update.sessionUpdate === 'tool_call_update' && update.rawOutput);
  assert.equal(terminal?.status, 'completed');
  assert.deepEqual(terminal.rawOutput.contentItems, [{ type: 'inputText', text: 'case case-7 is ready' }]);
  assert.equal(terminal.rawOutput.success, true);
  assert.equal(typeof terminal.rawOutput.durationMs, 'number');
});

// Each request goes where its model is served, with that one's credentials alone: Codex's own models to Codex's backend with
// the Codex login, a service's to that service with its key.
test('a packaged session passes the image blocks of a prompt to the model as input images, with text or alone, and still no native tools',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, []);
    const initialized = await h.start();
    assert.equal(initialized.agentCapabilities.promptCapabilities.image, true);
    await h.open();
    // Codex decodes and re-encodes images itself, so this is a real 8x8 PNG.
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC';
    const images = request => request.body.input.flatMap(item => item.content ?? []).filter(part => part.type === 'input_image').map(part => part.image_url);
    const [withText] = await h.prompt('image with text', { on: 'own', blocks: [{ type: 'text', text: 'what is this?' }, { type: 'image', data: png, mimeType: 'image/png' }] });
    assert.equal(images(withText).length, 1);
    assert.match(images(withText)[0], /^data:image\/png;base64,/);
    const [alone] = await h.prompt('image alone', { on: 'own', blocks: [{ type: 'image', data: png, mimeType: 'image/png' }] });
    // The history of the first prompt goes with it.
    assert.equal(images(alone).length, 2);
    assert.match(images(alone).at(-1), /^data:image\/png;base64,/);
  });

test('a packaged session on model services sends Codex\'s own models to Codex and each service\'s to it, with only the host MCP tools',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, ['first', 'second']);
    await h.start();
    await h.open();
    await h.prompt('session/new', { on: 'own' });
    await h.set('reasoning_effort', 'high');
    await h.prompt('thought_level: high', { on: 'own', effort: 'high' });
    await h.set('model', 'second/test-second');
    await h.prompt('model service: second', { on: 'second', model: 'test-second' });
    await h.set('model', 'first/test-first');
    await h.prompt('model service: first', { on: 'first', model: 'test-first' });
    await h.set('model', 'gpt-6.3-astra');
    await h.set('reasoning_effort', 'high');
    await h.prompt('model: back to gpt-6.3-astra', { on: 'own', effort: 'high' });
    await h.start();
    await h.open('session/load');
    await h.set('reasoning_effort', 'high');
    await h.prompt('session/load in another process', { on: 'own', effort: 'high' });
    await h.set('model', 'second/test-second');
    await h.prompt('model service: second in another process', { on: 'second', model: 'test-second' });
    await h.assertIsolated();
  });

// The speeds of this machine's Codex account (its models_cache.json, read outside the sandbox) reach a packaged session, an Ultrafast
// tier the CLI's own snapshot lacks included, and travel to the request; nothing else of the cache does. A cache that is no JSON
// is the CLI's own speeds.
test('a packaged session offers the account\'s cached speeds, Ultrafast included, and sends the one chosen',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, []);
    const tier = (id, name) => ({ id, name, description: `${name} tier` });
    await writeFile(join(h.dir, 'home', '.codex', 'models_cache.json'), JSON.stringify({ client_version: '0.172.0', models: [{ slug: 'gpt-6.2-sol',
      service_tiers: [tier('priority', 'Fast'), tier('ultrafast', 'Ultrafast')], additional_speed_tiers: ['fast', 'ultrafast'],
      base_instructions: 'HOST-CACHE-MARKER', shell_type: 'shell', supports_search_tool: true, experimental_supported_tools: ['js_repl'] }] }));
    await h.start();
    await h.open();
    const options = await h.set('model', 'gpt-6.2-sol');
    assert.deepEqual(option(options.configOptions, 'service-tier').options.map(each => each.value), ['default', 'priority', 'ultrafast']);
    await h.set('service-tier', 'ultrafast');
    const [sent] = await h.prompt('service-tier: ultrafast', { on: 'own', model: 'gpt-6.2-sol' });
    assert.equal(sent.body.service_tier, 'ultrafast');
    assert.ok(!JSON.stringify(sent.body).includes('HOST-CACHE-MARKER'));
    const [file] = (await readdir(join(h.dir, 'session-tmp', 'codex-packaged'))).filter(name => /^model-catalog-.*\.json$/.test(name));
    const sol = JSON.parse(await readFile(join(h.dir, 'session-tmp', 'codex-packaged', file), 'utf8')).models.find(model => model.slug === 'gpt-6.2-sol');
    assert.deepEqual(sol.additional_speed_tiers, ['fast', 'ultrafast']);
    assert.deepEqual([sol.shell_type, sol.supports_search_tool, sol.experimental_supported_tools], ['disabled', false, []]);

    await writeFile(join(h.dir, 'home', '.codex', 'models_cache.json'), '{ not json');
    await h.start();
    const reopened = await h.open('session/load');
    assert.deepEqual(option(reopened.configOptions, 'service-tier').options.map(each => each.value), ['default', 'priority']);
  });

// The packaged session's stdio MCP services without Codex: a call on one that is gone fails at once, a set that does not
// start in full stops what it started, and closing stops what was kept.
async function stagedTools(t) {
  const dir = await mcpDir(t), tools = stdioTools(dir);
  const stage = tools.stage;
  tools.stage = (list, cwd) => stage(list, cwd, true);
  t.after(() => tools.close());
  const opened = async set => {
    await set.servers;
    const threadId = randomUUID();
    await tools.thread({}, false, async () => ({ thread: { id: threadId } }));
    tools.settle(set, true);
    return threadId;
  };
  return { dir, tools, opened };
}
const token = { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) };

test('a call on a stdio MCP service that exited after listing its tools fails at once, and so does every call after', { timeout: 10_000 }, async t => {
  const { dir, tools, opened } = await stagedTools(t);
  const threadId = await opened(tools.stage([codaService(dir, 'exits')], dir));
  const [pid] = await servicePids(dir);
  assert.equal(await running(pid), false);
  const call = { threadId, namespace: 'coda_coda', tool: 'lookup', arguments: { id: 'case-7' } };
  for (let each = 0; each < 2; each++) {
    const started = Date.now(), result = await tools.call(call, token);
    assert.equal(result.success, false);
    assert.ok(Date.now() - started < 1000, 'the call waited on a service that is gone');
  }
  await assert.rejects(readFile(join(dir, 'calls.jsonl')), { code: 'ENOENT' });
});

test('a call in flight on a stdio MCP service that closes its output but goes on running fails at once, and so does every call after', { timeout: 10_000 }, async t => {
  const { dir, tools, opened } = await stagedTools(t);
  const threadId = await opened(tools.stage([codaService(dir, 'mute')], dir));
  const call = { threadId, namespace: 'coda_coda', tool: 'lookup', arguments: { id: 'case-7' } };
  for (let each = 0; each < 2; each++) {
    const started = Date.now(), result = await tools.call(call, token);
    assert.equal(result.success, false);
    assert.match(result.contentItems[0].text, /MCP 服务 coda 的输出已关闭/);
    assert.ok(Date.now() - started < 1000, 'the call waited on a service whose output is closed');
  }
});

test('a thread resumed by an opening that then fails goes on calling the services it had, not those of the opening', { timeout: 10_000 }, async t => {
  const { dir, tools, opened } = await stagedTools(t);
  const threadId = await opened(tools.stage([codaService(dir)], dir));
  const failing = tools.stage([codaService(dir)], dir, threadId);
  await failing.servers;
  await tools.thread({ threadId }, true, async () => ({ thread: { id: threadId } }));
  tools.settle(failing, false);
  const [kept, stopped] = await servicePids(dir);
  assert.equal(await running(stopped), false);
  assert.equal(await running(kept), true);
  const result = await tools.call({ threadId, namespace: 'coda_coda', tool: 'lookup', arguments: { id: 'case-7' } }, token);
  assert.deepEqual(result, { success: true, contentItems: [{ type: 'inputText', text: 'case case-7 is ready' }] });
});

// codex-acp's own resume of the session open, on an app-server it restarted for a model service: `restored`.
const restore = (tools, threadId) => tools.thread({ threadId }, true, async () => ({ thread: { id: threadId } }), true);

test('the session open, restored by codex-acp while another session opens on other services, goes on with its own, not the opening\'s', { timeout: 10_000 }, async t => {
  const { dir, tools, opened } = await stagedTools(t);
  const threadId = await opened(tools.stage([codaService(dir)], dir));
  const opening = tools.stage([codaService(dir, 'other')], dir);
  await opening.servers;
  // Checked against, and calling, the services the session was opened with.
  await restore(tools, threadId);
  const call = (thread, tool) => tools.call({ threadId: thread, namespace: 'coda_coda', tool, arguments: { id: 'case-7' } }, token);
  assert.deepEqual(await call(threadId, 'lookup'), { success: true, contentItems: [{ type: 'inputText', text: 'case case-7 is ready' }] });
  const other = randomUUID();
  await tools.thread({}, false, async () => ({ thread: { id: other } }));
  tools.settle(opening, true);
  assert.equal((await call(threadId, 'other_lookup')).contentItems[0].text, '工具未协商');
  assert.equal((await call(other, 'other_lookup')).success, true);
});

for (const [why, mode] of [['other services', 'other'], ['services that fail to start', 'broken']]) {
  test(`the session open, restored by codex-acp while the host loads that very session on ${why}, goes on with its own`, { timeout: 10_000 }, async t => {
    const { dir, tools, opened } = await stagedTools(t);
    const threadId = await opened(tools.stage([codaService(dir)], dir));
    const loading = tools.stage([codaService(dir, mode)], dir);
    await loading.servers.catch(() => {});
    await restore(tools, threadId);
    tools.settle(loading, false);
    const result = await tools.call({ threadId, namespace: 'coda_coda', tool: 'lookup', arguments: { id: 'case-7' } }, token);
    assert.deepEqual(result, { success: true, contentItems: [{ type: 'inputText', text: 'case case-7 is ready' }] });
  });
}

test('a thread is restored only when codex-acp resumes it for a model provider, however long that takes, never for an opening', async () => {
  const { codaSealed, sealRuntime } = await import('../../../plugins/codex/agent/sealed-adapter.mjs');
  const asked = [];
  sealRuntime({ tools: { hasManifest: () => false, nativeConfig: restored => { asked.push(restored); return {}; } } });
  const connection = { sendRequest: async method => method === 'thread/loaded/list' ? { data: [] } : {} };
  const resume = () => codaSealed.thread(connection, { method: 'thread/resume', params: {} });
  await codaSealed.restoring(async () => { await new Promise(resolve => setTimeout(resolve, 10)); await resume(); });
  await resume();
  await codaSealed.thread(connection, { method: 'thread/start', params: {} });
  assert.deepEqual(asked, [true, false, false]);
});

// However the services of a session are stopped, one that ignores SIGTERM ends as its input does, and one that ignores both
// is killed once it outlives the grace period.
for (const [why, stop] of [
  ['its session closes', async ({ tools, opened }, set) => tools.release(await opened(set))],
  ['another session opens in its place', async ({ dir, tools, opened }, set) => { await opened(set); await opened(tools.stage([codaService(dir)], dir)); }],
  ['its opening fails', async ({ tools }, set) => { await set.servers; tools.settle(set, false); }],
]) {
  test(`a stdio MCP service that ignores SIGTERM ends as its input is closed once ${why}`, { timeout: 10_000 }, async t => {
    const staged = await stagedTools(t);
    await stop(staged, staged.tools.stage([codaService(staged.dir, 'stubborn')], staged.dir));
    const [pid] = await servicePids(staged.dir);
    assert.equal(await running(pid, 1000), false);
  });
}

test('a stdio MCP service that ignores SIGTERM and the end of its input is killed once it outlives the grace period', { timeout: 10_000 }, async t => {
  const { dir, tools, opened } = await stagedTools(t);
  const threadId = await opened(tools.stage([codaService(dir, 'deaf')], dir));
  const [pid] = await servicePids(dir);
  // Should it outlive the test, it would hold the test's process up.
  t.after(() => { try { process.kill(pid, 'SIGKILL'); } catch {} });
  tools.release(threadId);
  tools.release(threadId);
  assert.equal(await running(pid, 1000), true);
  assert.equal(await running(pid, 3000), false);
});

test('a resume names its manifest by a thread ID that is a UUID, and nothing else is read as one', { timeout: 10_000 }, async t => {
  const { dir, tools } = await stagedTools(t);
  // What a path out of the manifests would reach, and what a UUID in an array of one would, each taken for a manifest with nothing to check.
  const threadId = randomUUID();
  await writeFile(join(dir, 'outside.json'), '[]');
  await mkdir(join(dir, 'tool-manifests'));
  await writeFile(join(dir, 'tool-manifests', `${threadId}.json`), '[]');
  let asked = false;
  for (const named of ['../outside', [threadId]])
    await assert.rejects(tools.thread({ threadId: named }, true, async () => { asked = true; }), /会话标识无效/);
  assert.equal(asked, false);
});

test('a session opening whose second stdio MCP service fails stops the first, and a closed session stops what it kept', { timeout: 10_000 }, async t => {
  const { dir, tools, opened } = await stagedTools(t);
  assert.throws(() => tools.stage([{ name: 'remote', type: 'http', url: 'http://127.0.0.1:1/mcp', headers: [] }], dir), /只接受宿主交来的 stdio MCP 服务/);
  assert.throws(() => tools.stage([codaService(dir), codaService(dir)], dir), /MCP 服务名无效或重复/);
  for (const bad of [{ args: [join(dir, 'mcp.mjs'), 1] }, { args: 'mcp.mjs' }, { env: { CODA_TOKEN: 'coda-token' } }, { env: [{ name: 'CODA_TOKEN' }] }])
    assert.throws(() => tools.stage([codaService(dir), { ...codaService(dir), name: 'bad', ...bad }], dir), /MCP 服务的 args 或 env 无效/);
  assert.deepEqual(await servicePids(dir), []);
  const failing = tools.stage([codaService(dir), { ...codaService(dir, 'broken'), name: 'broken' }], dir);
  await assert.rejects(failing.servers, /MCP 服务 broken 无法启动/);
  tools.settle(failing, false);
  const [first, broken] = await servicePids(dir);
  assert.equal(await running(first), false);
  assert.equal(await running(broken), false);

  const kept = tools.stage([codaService(dir)], dir);
  const threadId = await opened(kept);
  const [, , pid] = await servicePids(dir);
  assert.equal(await running(pid), true);
  tools.release(threadId);
  assert.equal(await running(pid), false);
  assert.equal((await tools.call({ threadId, namespace: 'coda_coda', tool: 'lookup', arguments: { id: 'case-7' } }, token)).contentItems[0].text, '工具未协商');
});

test('packaged sessions keep their histories apart: another session neither lists nor loads one, the same session does in another process',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, ['first']);
    const a = { CODA_THREAD_ID: 'thread-a' }, b = { CODA_THREAD_ID: 'thread-b' };
    await h.start(a);
    await h.open();
    await h.prompt('session A', { on: 'own' });
    const listed = async () => (await h.ask('session/list', { cwd: h.project })).sessions.map(session => session.sessionId);
    assert.deepEqual(await listed(), [h.sessionId]);

    await h.start(b);
    assert.deepEqual(await listed(), []);
    const loaded = await h.reply('session/load', h.params('', { sessionId: h.sessionId }));
    assert.ok(loaded.error, 'session B loaded session A');

    await h.start(a);
    assert.deepEqual(await listed(), [h.sessionId]);
    await h.open('session/load');
    await h.prompt('session A again', { on: 'own' });
    const state = join(h.dir, 'state', 'packaged', 'sessions');
    assert.equal((await readdir(state)).length, 2);
  });

test('a failed session/load stops only the MCP services it started, and session/close stops the session\'s at once',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, ['first']);
    h.legacy = true;
    await h.start(undefined, true);
    await h.open();
    const [kept] = await servicePids(h.dir);
    const refused = await h.reply('session/load', h.params('other', { sessionId: h.sessionId }));
    assert.match(refused.error?.message ?? '', /工具列表已变更/);
    const [, other] = await servicePids(h.dir);
    assert.equal(await running(other), false);
    assert.equal(await running(kept), true);
    // Refused here, for its session instructions, an opening starts no service and stops none.
    const instructions = await h.reply('session/new', h.params('', { systemPrompt: { mode: 'replace', content: [{ type: 'text', text: 'x' }] } }));
    assert.match(instructions.error?.message ?? '', /会话指令只支持 append 模式/);
    const resumed = await h.reply('session/resume', h.params('', { sessionId: h.sessionId, systemPrompt: { mode: 'replace', content: [] } }));
    assert.match(resumed.error?.message ?? '', /会话指令只支持 append 模式/);
    const args = await h.reply('session/load', { ...h.params(''), sessionId: h.sessionId, mcpServers: [{ ...codaService(h.dir), args: [join(h.dir, 'mcp.mjs'), 7] }] });
    assert.equal(args.error?.code, -32602);
    // A session ID that is no UUID string, a path above all, or none where one is to be named, is refused before a service starts
    // or a file is read by it: a UUID in an array of one, which would read as one, too.
    for (const [method, sessionId] of [['session/load', `../../../${h.sessionId}`], ['session/resume', 'not-a-session'], ['session/close', '../x'],
      ['session/load', undefined], ['session/resume', undefined], ['session/close', undefined],
      ['session/load', [h.sessionId]], ['session/resume', [h.sessionId]], ['session/close', [h.sessionId]], ['session/load', 7]]) {
      const named = sessionId === undefined ? {} : { sessionId };
      const refusal = await h.reply(method, method === 'session/close' ? named : { ...h.params(''), ...named });
      assert.equal(refusal.error?.code, -32602, `${method} ${JSON.stringify(sessionId)}`);
      assert.match(refusal.error.message, /会话标识无效/);
    }
    h.callTool = true;
    const [, followUp] = await h.prompt('a tool call after the failed load', { on: 'own', count: 2 });
    h.callTool = false;
    assert.match(JSON.stringify(followUp.body.input.find(item => item.type === 'function_call_output')), /case case-7 is ready/);
    assert.equal((await servicePids(h.dir)).length, 2, 'the opening refused here started a service');
    assert.equal(await running(kept), true);

    await h.ask('session/close', { sessionId: h.sessionId });
    assert.equal(await running(kept), false);
  });

test('a session/load that fails leaves the session\'s own instructions to what it goes on with, on a move to a model service too',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, ['first']);
    h.legacy = true;
    await h.start(undefined, true);
    await h.open();
    const other = { mode: 'append', content: [{ type: 'text', text: 'FAILED-OPENING-INSTRUCTIONS' }] };
    const refused = await h.reply('session/load', h.params('other', { sessionId: h.sessionId, systemPrompt: other }));
    assert.match(refused.error?.message ?? '', /工具列表已变更/);
    // The move resumes the thread, which has had no turn yet, with the instructions it carries: those its first turn is told,
    // the session's, never those of the opening that failed.
    await h.set('model', 'first/test-first');
    const [moved] = await h.prompt('moved to a model service after the failed load', { on: 'first', model: 'test-first' });
    const developer = moved.body.input.filter(item => item.role === 'developer').map(item => JSON.stringify(item.content)).join('\n');
    assert.match(developer, /PACKAGED-SYSTEM-PROMPT/);
    await h.set('model', 'gpt-6.3-astra');
    await h.prompt('back on Codex after the failed load', { on: 'own' });
  });

test('openings asked at once are taken one at a time: a failing one stops only its services, the one after keeps its own',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, ['first']);
    h.legacy = true;
    await h.start(undefined, true);
    await h.open();
    const [first] = await servicePids(h.dir);
    const [refused, opened] = await Promise.all([
      h.reply('session/load', h.params('other', { sessionId: h.sessionId })),
      h.reply('session/new', h.params('')),
    ]);
    assert.match(refused.error?.message ?? '', /工具列表已变更/);
    assert.ok(opened.result?.sessionId, JSON.stringify(opened.error));
    const [, other, second] = await servicePids(h.dir);
    assert.equal(await running(first), false);
    assert.equal(await running(other), false);
    assert.equal(await running(second), true);
    h.sessionId = opened.result.sessionId;
    h.callTool = true;
    const [, followUp] = await h.prompt('a tool call on the session opened last', { on: 'own', count: 2 });
    assert.match(JSON.stringify(followUp.body.input.find(item => item.type === 'function_call_output')), /case case-7 is ready/);
  });

test('a session opened in place of another closes it: what names the one replaced is refused, and the new one moves to a model service on its own tools',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, ['first']);
    await h.start();
    await h.open();
    const replaced = h.sessionId;
    h.sessionId = (await h.ask('session/new', h.params('other'))).sessionId;
    for (const [method, params] of [['session/prompt', { prompt: [{ type: 'text', text: 'on the session replaced' }] }],
      ['session/set_config_option', { configId: 'model', value: 'first/test-first' }], ['session/set_mode', { modeId: 'agent' }]]) {
      const refused = await h.reply(method, { sessionId: replaced, ...params });
      assert.equal(refused.error?.code, -32002, `${method}: ${JSON.stringify(refused)}`);
    }
    await h.set('model', 'first/test-first');
    await h.prompt('moved to a model service on the session opened last', { on: 'first', model: 'test-first', tools: ['namespace:mcp__coda', 'mcp__coda.other_lookup'] });
  });

test('a session/close that codex-acp answers with an error still stops the session\'s services, and what names the session after is refused',
  { timeout: 60_000 }, async t => {
    // As the locked codex-acp does, the session is forgotten whatever its close met.
    const h = await packagedSession(t, ['first'], { adapter: ['      await this.codexClient.threadUnsubscribe({ threadId: sessionId });', '      throw new Error("CLOSE-FAILED");'] });
    h.legacy = true;
    await h.start(undefined, true);
    await h.open();
    const [kept] = await servicePids(h.dir);
    const closed = await h.reply('session/close', { sessionId: h.sessionId });
    assert.match(JSON.stringify(closed.error), /CLOSE-FAILED/);
    assert.equal(await running(kept), false);
    const refused = await h.reply('session/prompt', { sessionId: h.sessionId, prompt: [{ type: 'text', text: 'on the session closed' }] });
    assert.equal(refused.error?.code, -32002, JSON.stringify(refused));
  });

test('a packaged session renews an expiring ChatGPT login in a temporary home, with nothing of the machine\'s Codex but its auth.json',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, [], { expiring: true });
    await h.start();
    await h.open();
    await h.prompt('after the renewal', { on: 'own' });
    const renewals = h.servers.own.requests.filter(request => request.path === '/oauth/token');
    assert.equal(renewals.length, 1, JSON.stringify(renewals));
    assert.match(renewals[0].text, /host-refresh-token/);
    const login = JSON.parse(await readFile(join(h.dir, 'home', '.codex', 'auth.json'), 'utf8'));
    assert.equal(login.tokens.access_token, h.renewed);
    assert.equal(login.tokens.refresh_token, 'renewed-refresh-token');
    assert.equal(login.tokens.account_id, 'acct-packaged');
  });

test('a renewal does not write back over a login replaced while it was under way, and the session goes on with the new one',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, [], { expiring: true });
    const file = join(h.dir, 'home', '.codex', 'auth.json'), access = accessToken(3600, 'acct-other');
    const other = JSON.stringify({ auth_mode: 'chatgpt', OPENAI_API_KEY: null, last_refresh: new Date().toISOString(),
      tokens: { access_token: access, id_token: jwt({ email: 'other@example.com' }), refresh_token: 'other-refresh-token', account_id: 'acct-other' } });
    h.renewing = () => writeFileSync(file, other);
    h.authorization.own = `Bearer ${access}`;
    await h.start();
    await h.open();
    await h.prompt('on the login that replaced the renewed one', { on: 'own' });
    assert.equal(h.servers.own.requests.filter(request => request.path === '/oauth/token').length, 1);
    assert.equal(await readFile(file, 'utf8'), other);
  });

test('a close answered while the next session opens stops only the closed session\'s services, and an opening without an ID holds nothing up',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, ['first']);
    await h.start();
    await h.open();
    const [first] = await servicePids(h.dir);
    h.notify('session/new', h.params(''));
    const [closed, opened] = await Promise.all([h.reply('session/close', { sessionId: h.sessionId }), h.reply('session/new', h.params(''))]);
    assert.ok(closed.result, JSON.stringify(closed.error));
    assert.ok(opened.result?.sessionId, JSON.stringify(opened.error));
    const pids = await servicePids(h.dir);
    assert.equal(pids.length, 2, 'the services started are not the closed session\'s and the new one\'s alone');
    assert.equal(await running(first), false);
    assert.equal(await running(pids[1]), true);
    h.sessionId = opened.result.sessionId;
    h.callTool = true;
    const [, followUp] = await h.prompt('a tool call on the session opened as the other closed', { on: 'own', count: 2 });
    assert.match(JSON.stringify(followUp.body.input.find(item => item.type === 'function_call_output')), /case case-7 is ready/);
  });

// The managed accounts of「多账号」below the session's plugin state in `dir`, each signed in there, the first chosen; `choose` chooses
// another, as the resources page does.
async function managedAccounts(dir, accounts, firstExpiresIn) {
  const state = join(dir, 'state', 'accounts'), access = {};
  for (const account of accounts) {
    const home = join(state, 'accounts', identity(account));
    await mkdir(home, { recursive: true });
    access[account] = accessToken(account === accounts[0] ? firstExpiresIn : 3600, account);
    await writeFile(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', last_refresh: new Date().toISOString(), tokens: { access_token: access[account],
      id_token: jwt({ email: `${account}@example.com` }), refresh_token: `refresh-${account}`, account_id: account } }));
  }
  await writeFile(join(state, 'accounts.json'), JSON.stringify({ version: 1, accounts: accounts.map(account =>
    ({ identity: identity(account), alias: `${account}@example.com`, chatgptAccountId: account, instanceId: randomUUID() })) }));
  const choose = account => writeFile(join(state, 'selection.json'), JSON.stringify({ account: identity(account) }));
  await choose(accounts[0]);
  return { access, choose };
}

test('a packaged session renews the chosen managed account in isolation, then switches accounts between turns',
  { timeout: 60_000 }, async t => {
    const h = await packagedSession(t, [], { settings: { 'codex.multipleAccounts': true } });
    const { access, choose } = await managedAccounts(h.dir, ['acct-packaged', 'acct-other'], 30);
    const managedHome = join(h.dir, 'state', 'accounts', 'accounts', identity('acct-packaged'));
    await writeFile(join(managedHome, 'config.toml'), '[[[ not toml');
    await h.start();
    await h.open();
    h.authorization.own = `Bearer ${h.renewed}`;
    await h.prompt('on renewed account A', { on: 'own' });
    const renewal = h.servers.own.requests.find(request => request.path === '/oauth/token');
    assert.match(renewal?.text ?? '', /refresh-acct-packaged/);
    assert.equal(JSON.parse(await readFile(join(managedHome, 'auth.json'), 'utf8')).tokens.access_token, h.renewed);
    await choose('acct-other');
    h.authorization.own = `Bearer ${access['acct-other']}`;
    await h.prompt('on account B, chosen after the turn on A', { on: 'own' });
    await h.assertIsolated();
  });

// A program in place of macOS's `osascript` (in a directory of its own) as keychain.mjs runs it: it writes down what it is asked
// (its arguments too), keeps the item Codex keeps its login in (`login` to begin with, none: null) whatever account it is asked
// for, and answers as Security.framework does there; an op that `fail` names (`{ op, status, stdout, stderr }`) it fails as a
// process that exits with `status`, saying `stdout` and `stderr`.
async function fakeKeychain(t, login, fail) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'coda-codex-keychain-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const program = join(dir, 'osascript'), asked = join(dir, 'asked.jsonl'), item = join(dir, 'item');
  if (login) await writeFile(item, JSON.stringify(login));
  await writeFile(program, `#!${process.execPath}
const fs = require('node:fs'), asked = JSON.parse(fs.readFileSync(0, 'utf8')), fail = ${JSON.stringify(fail ?? null)};
fs.appendFileSync(${JSON.stringify(asked)}, JSON.stringify({ ...asked, argv: process.argv.slice(2) }) + '\\n');
if (fail?.op === asked.op) { process.stdout.write(fail.stdout ?? ''); process.stderr.write(fail.stderr ?? ''); process.exit(fail.status); }
const answer = value => process.stdout.write(JSON.stringify(value));
if (asked.op === 'write') { fs.writeFileSync(${JSON.stringify(item)}, asked.text); answer({ status: 0 }); }
else if (fs.existsSync(${JSON.stringify(item)})) answer({ status: 0, data: fs.readFileSync(${JSON.stringify(item)}).toString('base64') });
else answer({ status: -25300 });
`, { mode: 0o755 });
  return { program, item: () => readFile(item, 'utf8'),
    asked: async () => (await readFile(asked, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) };
}
// The keychain account the locked CLI keeps the login of the Codex home `home` under.
const keychainAccount = async home => `cli|${createHash('sha256').update(await realpath(home)).digest('hex').slice(0, 16)}`;

for (const [why, login, env] of [
  ['its auth.json\'s API key', { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-host-login', tokens: null, last_refresh: null }, {}],
  ['the host\'s OPENAI_API_KEY, with no login', null, { OPENAI_API_KEY: 'sk-host-env' }],
]) {
  test(`a packaged session signs Codex in with ${why}, and reads nothing of the machine's Codex configuration`,
    { timeout: 60_000 }, async t => {
      const keychain = await fakeKeychain(t, null);
      const h = await packagedSession(t, [], { login, env, osascript: keychain.program });
      h.authorization.own = `Bearer ${login?.OPENAI_API_KEY ?? env.OPENAI_API_KEY}`;
      await h.start();
      await h.open();
      await h.prompt('on an API key', { on: 'own' });
      await h.assertIsolated();
    });
}

test('a packaged session signs Codex in with the login this machine keeps in the keychain, read by the host alone',
  { skip: process.platform !== 'darwin', timeout: 60_000 }, async t => {
    const access = accessToken(3600), keychain = await fakeKeychain(t, chatgptLogin(access));
    const h = await packagedSession(t, [], { login: null, osascript: keychain.program });
    h.authorization.own = `Bearer ${access}`;
    await h.start();
    await h.open();
    await h.prompt('on the keychain login', { on: 'own' });
    await h.assertIsolated();
    const account = await keychainAccount(join(h.dir, 'home', '.codex'));
    assert.ok((await keychain.asked()).length);
    for (const { argv, ...asked } of await keychain.asked()) {
      assert.deepEqual(asked, { op: 'read', service: 'Codex Auth', account });
      assert.deepEqual(argv.slice(0, 3), ['-l', 'JavaScript', '-e']);
    }
  });

test('with only model services and no Codex login a packaged session opens, loads and goes on their models; a turn on Codex\'s own asks for the login',
  { timeout: 60_000 }, async t => {
    const keychain = await fakeKeychain(t, null);
    const h = await packagedSession(t, ['first'], { login: null, osascript: keychain.program });
    await h.start();
    const opened = await h.open();
    assert.ok(option(opened.configOptions, 'model').options.some(group => group.options?.some(each => each.value === 'first/test-first')));
    await h.set('model', 'first/test-first');
    await h.prompt('on the model service, with no Codex login', { on: 'first', model: 'test-first' });
    await h.set('model', 'gpt-6.3-astra');
    const before = h.servers.own.requests.length;
    const refused = await h.reply('session/prompt', { sessionId: h.sessionId, prompt: [{ type: 'text', text: 'on Codex\'s own' }] });
    assert.match(refused.error?.message ?? '', /没能登录 Codex 账号：这台机器没有 Codex 登录/);
    assert.equal(refused.error.code, -32000);
    assert.deepEqual(refused.error.data?._meta?.coda?.failure, { kind: 'auth_required', login: 'Codex 账号' });
    assert.equal(h.servers.own.requests.length, before, 'Codex\'s own endpoint was asked');
    await h.start();
    await h.open('session/load');
    await h.set('model', 'first/test-first');
    await h.prompt('on the model service after a load in another process', { on: 'first', model: 'test-first' });
  });

test('a machine login changed between turns is signed in again for the next, and one removed fails the next turn on Codex\'s own',
  { timeout: 60_000 }, async t => {
    const keychain = await fakeKeychain(t, null);
    const apiKeyLogin = key => ({ auth_mode: 'apikey', OPENAI_API_KEY: key, tokens: null, last_refresh: null });
    const h = await packagedSession(t, ['first'], { login: apiKeyLogin('sk-host-login'), osascript: keychain.program });
    const file = join(h.dir, 'home', '.codex', 'auth.json');
    h.authorization.own = 'Bearer sk-host-login';
    await h.start();
    await h.open();
    await h.prompt('on the first API key', { on: 'own' });
    await writeFile(file, JSON.stringify(apiKeyLogin('sk-host-replaced')));
    h.authorization.own = 'Bearer sk-host-replaced';
    await h.prompt('on the API key that replaced it', { on: 'own' });
    await rm(file);
    const before = h.servers.own.requests.length;
    const refused = await h.reply('session/prompt', { sessionId: h.sessionId, prompt: [{ type: 'text', text: 'after the login was removed' }] });
    assert.match(refused.error?.message ?? '', /没能登录 Codex 账号：这台机器没有 Codex 登录/);
    assert.equal(h.servers.own.requests.length, before, 'Codex\'s own endpoint was asked');
    await h.set('model', 'first/test-first');
    await h.prompt('on the model service after the login was removed', { on: 'first', model: 'test-first' });
  });

// An access token of `user` in the workspace `acct-packaged` (naming the user's ID unless `named` is false), and the login of that
// user as Codex keeps it.
const userToken = (user, named = true) => jwt({ exp: Math.floor(Date.now() / 1000) + 3600, nonce: user,
  'https://api.openai.com/auth': { chatgpt_account_id: 'acct-packaged', chatgpt_plan_type: 'pro', ...named && { chatgpt_user_id: user } } });
const userLogin = (access, user) => ({ ...chatgptLogin(access),
  tokens: { ...chatgptLogin(access).tokens, id_token: jwt({ email: `${user}@example.com` }), refresh_token: `${user}-refresh-token` } });

test('a machine ChatGPT login replaced by another user\'s of the same workspace between turns is signed in again, the next turn on the new user\'s tokens',
  { timeout: 60_000 }, async t => {
    const [userA, userB] = [userToken('user-a'), userToken('user-b')];
    const h = await packagedSession(t, [], { login: chatgptLogin(userA) });
    h.authorization.own = `Bearer ${userA}`;
    await h.start();
    await h.open();
    await h.prompt('on user A', { on: 'own' });
    await writeFile(join(h.dir, 'home', '.codex', 'auth.json'), JSON.stringify(userLogin(userB, 'user-b')));
    h.authorization.own = `Bearer ${userB}`;
    await h.prompt('on user B of the same workspace, put in place after the turn on A', { on: 'own' });
  });

// Users told apart by their user IDs, or, with none in their tokens, by their emails alone.
for (const [why, named] of [['by user ID', true], ['by email, with no user ID', false]]) {
test(`a renewal Codex asks mid-turn once another user of the same workspace (${why}) took the machine login is refused, the new user's tokens left to the next turn`,
  { timeout: 60_000 }, async t => {
    const [userA, userB] = [userToken('user-a', named), userToken('user-b', named)];
    const h = await packagedSession(t, [], { login: userLogin(userA, 'user-a') });
    h.authorization.own = `Bearer ${userA}`;
    await h.start();
    await h.open();
    await h.prompt('on user A', { on: 'own' });
    // User A's token is rejected once, as user B signs in on this machine while A's turn is under way: Codex asks for it renewed.
    let rejected = false;
    h.refuse = request => {
      if (rejected || request.authorization !== `Bearer ${userA}`) return false;
      writeFileSync(join(h.dir, 'home', '.codex', 'auth.json'), JSON.stringify(userLogin(userB, 'user-b')));
      return rejected = true;
    };
    const [requests, seen] = [h.servers.own.requests.length, h.servers.own.seen.length];
    const answer = await h.reply('session/prompt', { sessionId: h.sessionId, prompt: [{ type: 'text', text: 'on user A, as user B signs in' }] });
    assert.ok(rejected);
    // The renewal refused, the turn goes on with the token A's turn began with and B's never reaches Codex's own endpoint.
    assert.ok(!h.servers.own.seen.slice(seen).some(request => request.authorization === `Bearer ${userB}`), 'user B\'s token was handed to user A\'s turn');
    const during = h.servers.own.requests.slice(requests);
    assert.equal(during.filter(request => request.path === '/oauth/token').length, 0);
    assert.deepEqual(during.filter(request => request.path === '/v1/responses').map(request => request.authorization), [`Bearer ${userA}`, `Bearer ${userA}`]);
    assert.equal(answer.result?.stopReason, 'end_turn', JSON.stringify(answer));
    h.refuse = null;
    h.authorization.own = `Bearer ${userB}`;
    await h.prompt('on user B, as the next turn begins', { on: 'own' });
  });
}

test('a turn signed in to a login that says no user, though user A was chosen, has no renewal mid-turn, not even once A is back',
  { timeout: 60_000 }, async t => {
    const token =(nonce, seconds = 3600, user = 'user-a') => jwt({ exp: Math.floor(Date.now() / 1000) + seconds, nonce,
      'https://api.openai.com/auth': { chatgpt_account_id: 'acct-packaged', chatgpt_plan_type: 'pro', ...user && { chatgpt_user_id: user } } });
    const [first, expiring, unknown, back] = [token('first'), token('expiring', 30), token('unknown', 3600, null), token('back')];
    const h = await packagedSession(t, [], { login: userLogin(first, 'user-a') });
    const auth = join(h.dir, 'home', '.codex', 'auth.json'), put = login => writeFileSync(auth, JSON.stringify(login));
    h.authorization.own = `Bearer ${first}`;
    await h.start();
    await h.open();
    // User A is chosen as the turn begins, about to expire; while it is renewed, a login with neither a user ID nor an email takes
    // its place, and is what the turn is signed in to.
    put(userLogin(expiring, 'user-a'));
    h.renewing = () => put({ ...chatgptLogin(unknown), tokens: { ...chatgptLogin(unknown).tokens, id_token: jwt({}) } });
    // Its token is rejected once, as user A's login is put back: Codex asks for it renewed.
    let rejected = false;
    h.refuse = request => {
      if (rejected || request.authorization !== `Bearer ${unknown}`) return false;
      put(userLogin(back, 'user-a'));
      return rejected = true;
    };
    const seen = h.servers.own.seen.length;
    const answer = await h.reply('session/prompt', { sessionId: h.sessionId, prompt: [{ type: 'text', text: 'on a login that says no user' }] });
    assert.ok(rejected, JSON.stringify(answer));
    assert.ok(!h.servers.own.seen.slice(seen).some(request => request.authorization === `Bearer ${back}`), 'user A\'s token was handed to a turn on a login that says no user');
    assert.equal(answer.result?.stopReason, 'end_turn', JSON.stringify(answer));
  });

test('a keychain that cannot be read is said by its exit code alone, not taken for no login and passed over for the host\'s OPENAI_API_KEY',
  { skip: process.platform !== 'darwin', timeout: 60_000 }, async t => {
    const keychain = await fakeKeychain(t, null, { op: 'read', status: 1, stdout: 'KEYCHAIN-STDOUT-SECRET', stderr: 'execution error: KEYCHAIN-STDERR-SECRET (-25308)\n' });
    const h = await packagedSession(t, ['first'], { login: null, osascript: keychain.program, env: { OPENAI_API_KEY: 'sk-host-env' } });
    await h.start();
    await h.open();
    const before = h.servers.own.requests.length;
    const refused = await h.reply('session/prompt', { sessionId: h.sessionId, prompt: [{ type: 'text', text: 'on a locked keychain' }] });
    assert.match(refused.error?.message ?? '', /读不了钥匙串里的 Codex 登录（退出码 1）/);
    assert.doesNotMatch(JSON.stringify(refused), /KEYCHAIN-STD(OUT|ERR)-SECRET/);
    assert.equal(h.servers.own.requests.length, before, 'Codex\'s own endpoint was asked');
  });

// A login of more than 6 KiB and of more than one line, as Codex may keep it in the keychain.
const keychainLogin = access => ({ ...chatgptLogin(access), padding: `${'é'.repeat(1000)}\n${'x'.repeat(5000)}` });

test('a keychain login of more than 6 KiB renewed in a temporary home is written back whole on osascript\'s input, never on its command line',
  { skip: process.platform !== 'darwin', timeout: 60_000 }, async t => {
    const login = keychainLogin(accessToken(30)), keychain = await fakeKeychain(t, login);
    const h = await packagedSession(t, [], { expiring: true, login: null, osascript: keychain.program });
    await h.start();
    await h.open();
    await h.prompt('after the renewal of the keychain login', { on: 'own' });
    const text = await keychain.item(), written = JSON.parse(text);
    assert.ok(Buffer.byteLength(text) > 6 * 1024);
    assert.deepEqual({ ...written, tokens: undefined, last_refresh: undefined }, { ...login, tokens: undefined, last_refresh: undefined });
    assert.equal(written.tokens.access_token, h.renewed);
    assert.equal(written.tokens.refresh_token, 'renewed-refresh-token');
    const writes = (await keychain.asked()).filter(asked => asked.op === 'write');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].text, text);
    for (const { argv } of await keychain.asked()) assert.ok(!argv.join(' ').includes('refresh-token'), 'a login went on osascript\'s command line');
  });

test('a renewed keychain login that cannot be written back fails the sign-in by an exit code alone, nothing of what osascript said',
  { skip: process.platform !== 'darwin', timeout: 60_000 }, async t => {
    const secret = Buffer.from('renewed-refresh-token').toString('hex');
    const keychain = await fakeKeychain(t, keychainLogin(accessToken(30)), { op: 'write', status: 1, stdout: `STDOUT-${secret}`, stderr: `execution error: STDERR-${secret}\n` });
    const h = await packagedSession(t, [], { expiring: true, login: null, osascript: keychain.program });
    await h.start();
    const refused = await h.reply('session/new', h.params(''));
    assert.match(refused.error?.message ?? '', /续期后的 Codex 登录没能写回钥匙串（退出码 1）/);
    assert.ok(!JSON.stringify(refused).includes(secret), JSON.stringify(refused));
    assert.equal((await keychain.asked()).filter(asked => asked.op === 'write').length, 1);
  });

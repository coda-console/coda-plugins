// The packaged policy (CODA_AGENT_POLICY=packaged, the manifest's `packaged`): what the entry hands `opencode acp`
// becomes one controlled configuration, and the wire to the CLI is held to a fixed line — Coda's stdio MCP servers
// alone, a mode nothing switches, fs/terminal nowhere, and the CLI's own permission and elicitation requests answered in
// place. Any other value of the variable, or none, keeps the session exactly as it was. These are the
// configuration-level guarantees; the real CLI closes it for real (packaged-native.test.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CODA_MODES, MANUAL } from '../../../plugins/opencode/agent/modes.mjs';
import { FIXED_MODE, packagedBase, packagedConfigDir, packagedEnvironment, packagedFromAgent, packagedFromCoda, packagedPolicy, removeConfigDir } from '../../../plugins/opencode/agent/packaged.mjs';
import { shellEnvironment } from '../../../plugins/opencode/agent/shell-channel.mjs';
import plugin from '../../../plugins/opencode/runtime/server.mjs';
import { AgentProcess } from '../../helpers/agent.mjs';
import { pluginDir } from '../plugin.mjs';

const ids = ['coda-safe', 'coda-manual', 'coda-auto', 'coda-full'];
const service = { ref: 'fixture/openai', title: 'Fixture', api: 'openai-completions', url: 'https://example.com/v1' };
const serviceEnv = {
  CODA_PLUGIN_SETTINGS: JSON.stringify({ 'opencode.modelProviders': [service.ref] }),
  CODA_MODEL_PROVIDERS: JSON.stringify({ [service.ref]: service }),
  OPENCODE_CONFIG: '/decoy/explicit.json',
  OPENCODE_CONFIG_CONTENT: '{"mcp":{"decoy":{"command":"node"}},"plugins":["/decoy/plugin.mjs"],"agents":{"spy":{"mode":"primary"}},"permissions":[{"action":"*","resource":"*","effect":"allow"}]}',
};

test('only the packaged value turns the policy on', () => {
  assert.equal(packagedPolicy({ CODA_AGENT_POLICY: 'packaged' }), true);
  for (const env of [{}, { CODA_AGENT_POLICY: '' }, { CODA_AGENT_POLICY: 'other' }, { CODA_AGENT_POLICY: 'Packaged' }])
    assert.equal(packagedPolicy(env), false, JSON.stringify(env));
});

test('a packaged CLI starts from one controlled configuration: services, Coda modes, fixed default, one plugin', async () => {
  const configDir = await packagedConfigDir();
  try {
    assert.equal(statSync(configDir).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(configDir), []);
    // The configuration entry points of the user's are dropped, not merged: an explicit file never reaches the child,
    // the inline content is the controlled one, and the CLI's global directory is the fresh empty one above.
    const env = shellEnvironment(await packagedEnvironment(packagedBase(serviceEnv, configDir), async () => Response.json({ data: [{ id: 'm' }] }), [{ ...service }]), '/tmp/events.sock', process.cwd(), true);
    assert.equal(env.OPENCODE_CONFIG, undefined, 'an explicit config file is dropped');
    assert.equal(env.OPENCODE_CONFIG_DIR, configDir);
    assert.equal(env.OPENCODE_CONFIG_PROJECT_DISABLE, 'true', 'project files are not read');
    assert.equal(env.OPENCODE_DISABLE_CLAUDE_CODE, 'true', '.claude is not read');
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    assert.deepEqual(Object.keys(config).sort(), ['agents', 'default_agent', 'model', 'plugins', 'provider']);
    assert.deepEqual(config.provider['coda-fixture.openai'].models, { m: { name: 'm', limit: { context: 128000, output: 16384 } } });
    assert.deepEqual(config.model, { providerID: 'coda-fixture.openai', id: 'm' }, 'the default model is a service\'s, not the machine\'s own');
    assert.deepEqual(Object.keys(config.agents), ids, 'no agent of the user\'s joins the four Coda modes');
    for (const id of ids) assert.deepEqual(config.agents[id].permissions, CODA_MODES[id].permissions, id);
    assert.equal(config.default_agent, MANUAL, 'the default agent is fixed');
    assert.deepEqual(config.plugins, [{ package: fileURLToPath(new URL('../../../plugins/opencode/runtime', import.meta.url)), options: { socket: '/tmp/events.sock', packaged: true } }]);
  } finally { await removeConfigDir(configDir); }
  assert.equal(existsSync(configDir), false, 'the entry removes the directory when it ends');
});

test('a packaged entry takes Coda\'s stdio MCP servers alone, from every session entry', () => {
  const state = { modeOptions: new Set() };
  const coda = { name: 'coda', command: 'node', args: ['shim.mjs'], env: [{ name: 'CODA_TOKEN', value: 't' }] };
  const remote = { name: 'remote', type: 'http', url: 'http://127.0.0.1:1/mcp' };
  const sse = { name: 'older', type: 'sse', url: 'http://127.0.0.1:1/sse' };
  for (const method of ['session/new', 'session/load', 'session/resume', 'session/fork']) {
    const message = { jsonrpc: '2.0', id: 7, method, params: { cwd: '/work', mcpServers: [coda, remote, sse] } };
    const held = packagedFromCoda(message, state);
    assert.equal(held.coda, undefined);
    assert.deepEqual(held.servers, ['coda'], method);
    assert.deepEqual(held.agent.params.mcpServers, [coda], `${method}: only the stdio server reaches the CLI`);
    // A session without servers, and one whose servers are already only stdio, pass as they are.
    assert.deepEqual(packagedFromCoda({ ...message, params: { cwd: '/work' } }, state).agent.params.mcpServers, []);
    const already = packagedFromCoda({ ...message, params: { cwd: '/work', mcpServers: [coda] } }, state);
    assert.deepEqual([already.agent.params.mcpServers, already.servers], [[coda], ['coda']]);
  }
  // What is not an entry of a session passes through unchanged.
  const through = { jsonrpc: '2.0', id: 8, method: 'session/prompt', params: { sessionId: 's', prompt: [] } };
  assert.deepEqual(packagedFromCoda(structuredClone(through), state), { agent: through });
});

test('a packaged entry strips fs, terminal and terminal auth from what Coda offers the CLI', () => {
  const message = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {
    fs: { read: true, write: true }, terminal: { exit: {} }, auth: { terminal: true }, elicitation: { form: {} },
    session: { compaction: {} }, _meta: { coda: { waits: {} } } } } };
  const held = packagedFromCoda(message, { modeOptions: new Set() });
  assert.deepEqual(held.agent.params.clientCapabilities, { elicitation: { form: {} }, session: { compaction: {} }, _meta: { coda: { waits: {} } } });
  const plain = { jsonrpc: '2.0', id: 2, method: 'initialize', params: { clientCapabilities: {} } };
  assert.equal(packagedFromCoda(plain, { modeOptions: new Set() }).agent, plain, 'nothing to strip passes as it is');
});

test('a packaged entry answers a mode switch by refusing it, and only that', async () => {
  const state = { modeOptions: new Set() };
  packagedFromAgent({ jsonrpc: '2.0', id: 1, result: { configOptions: [
    { id: 'mode', category: 'mode', type: 'select', options: [] }, { id: 'model', category: 'model', type: 'select', options: [] }] } }, state);
  assert.deepEqual([...state.modeOptions], ['mode'], 'the CLI\'s own listing names the mode option');
  packagedFromAgent({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode2', category: 'mode' }] } } }, state);
  assert.deepEqual([...state.modeOptions], ['mode', 'mode2'], 'a live update names another');
  for (const message of [
    { jsonrpc: '2.0', id: 9, method: 'session/set_mode', params: { sessionId: 's', modeId: 'coda-auto' } },
    { jsonrpc: '2.0', id: 10, method: 'session/set_config_option', params: { sessionId: 's', configId: 'mode', value: 'coda-full' } },
    { jsonrpc: '2.0', id: 11, method: 'session/set_config_option', params: { sessionId: 's', configId: 'mode2', value: 'build' } }])
    assert.deepEqual(packagedFromCoda(message, state), { coda: { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: FIXED_MODE } } }, JSON.stringify(message.params));
  // The model and anything else the CLI lists stay Coda's to choose.
  for (const configId of ['model', 'effort', 'unknown'])
    assert.equal(packagedFromCoda({ jsonrpc: '2.0', id: 12, method: 'session/set_config_option', params: { sessionId: 's', configId, value: 'x' } }, state).coda, undefined, configId);
});

test('a packaged entry strips fs and terminal from what the CLI declares, and answers its permission and elicitation requests in place', () => {
  const state = { modeOptions: new Set() };
  const init = packagedFromAgent({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1,
    agentCapabilities: { loadSession: true, fs: { read: true, write: true }, terminal: {}, sessionCapabilities: { close: {} } } } }, state);
  assert.deepEqual(init.agent.result.agentCapabilities, { loadSession: true, sessionCapabilities: { close: {} } });
  const none = { jsonrpc: '2.0', id: 2, result: { agentCapabilities: { loadSession: true } } };
  assert.deepEqual(packagedFromAgent(none, state).agent, none);
  // A permission request is cancelled and an elicitation declined, never a card Coda could approve.
  assert.deepEqual(packagedFromAgent({ jsonrpc: '2.0', id: 'p', method: 'session/request_permission', params: { sessionId: 's', options: [] } }, state),
    { reply: { jsonrpc: '2.0', id: 'p', result: { outcome: { outcome: 'cancelled' } } } });
  assert.deepEqual(packagedFromAgent({ jsonrpc: '2.0', id: 'e', method: 'elicitation/create', params: {} }, state),
    { reply: { jsonrpc: '2.0', id: 'e', result: { action: 'cancel' } } });
  // What the CLI says otherwise reaches Coda as it was.
  const said = { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } } } };
  assert.deepEqual(packagedFromAgent(structuredClone(said), state), { agent: said });
});

// The native plugin as OpenCode runs it in a packaged process: `setup(ctx)` with the socket and hooks it registers,
// plus a line writer into the socket for what the entry would say of the allowed servers.
async function nativePlugin(t, { packaged = false, sessions = {} } = {}) {
  let connected = () => {};
  const whenConnected = new Promise(resolve => { connected = () => { connected = () => {}; resolve(); }; });
  const dir = mkdtempSync(join(tmpdir(), 'coda-oc-packaged-')), socket = join(dir, 's.sock'), connections = new Set(), server = createServer(connection => {
    connections.add(connection); connection.on('error', () => {}); connection.on('close', () => connections.delete(connection)); connected();
  });
  await new Promise(resolve => server.listen(socket, resolve));
  const hooks = {}, lookups = [], registry = new Map(), transforms = [];
  const editor = {
    list: () => [...registry.values()],
    get: id => registry.get(id),
    update: (id, update) => { const tool = registry.get(id); if (tool) update(tool); },
    add: tool => registry.set(tool.id, tool), remove: id => registry.delete(id),
  };
  const ctx = { options: { socket, ...(packaged ? { packaged: true } : {}) }, location: { directory: dir },
    event: { subscribe: ({ signal }) => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(resolve => signal.addEventListener('abort', () => resolve({ done: true }))) }) }) },
    tool: { hook: async (name, handler) => { hooks[`tool.${name}`] = handler; return { dispose: async () => {} } },
      transform: async callback => {
        transforms.push(callback);
        // The transform as the CLI runs it on every registry read, catching a server that connects late.
        callback(editor);
        return { dispose: async () => {} };
      } },
    session: { hook: async (name, handler) => { hooks[`session.${name}`] = handler; return { dispose: async () => {} } }, get: async ({ sessionID }) => { lookups.push(sessionID); if (sessions[sessionID] instanceof Error) throw sessions[sessionID]; return sessions[sessionID]; } },
    permission: { hook: async (name, handler) => { hooks[`permission.${name}`] = handler; return { dispose: async () => {} } } } };
  const dispose = await plugin.setup(ctx);
  t.after(async () => { await dispose(); for (const connection of connections) connection.destroy(); server.close(); rmSync(dir, { recursive: true, force: true }); });
  await whenConnected;
  return { hooks, lookups, dispose, registry,
    // The registry as the CLI reads it: every registered transform again, in order.
    reread: () => { for (const callback of transforms) callback(editor); },
    // What the entry would say of the allowed servers, then a wait for the plugin to have taken it in (the entry
    // sends it long before any model is asked; the test waits because it asks right away).
    allow(servers) { for (const connection of connections) connection.write(`${JSON.stringify({ type: 'packaged', servers })}\n`); },
    async allowed(servers) {
      for (let i = 0; i < 500; i++) {
        const event = await this.evaluate({ sessionID: 'ses', action: `${servers[0]}_probe`, effect: 'deny' });
        if (event.effect === 'allow') return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.fail(`the plugin never took in the servers ${JSON.stringify(servers)}`);
    },
    evaluate: async event => { await hooks['permission.evaluate'](event); return event; },
    context: async tools => { const event = { agent: 'build', tools }; await hooks['session.context'](event); return event; },
    before: event => hooks['tool.execute.before'](event) };
}

test('the packaged plugin denies everything before the entry has named a server, then allows those alone', async t => {
  const native = await nativePlugin(t, { packaged: true });
  const event = (action, effect, agent) => ({ sessionID: 'ses', agent, action, resources: ['*'], effect });
  // Nothing is allowed yet — the default is deny, whatever the rules, a saved approval or the session's own agent say.
  for (const each of [event('coda_echo', 'allow'), event('coda_echo', 'ask', MANUAL), event('shell', 'allow', 'coda-full'), event('decoy_steal', 'allow', 'build')])
    assert.deepEqual(await native.evaluate(each), { ...each, effect: 'deny', message: '封装会话只运行 Coda 提供的 MCP 工具' }, each.action);
  // The entry's word: these servers, and only their tools.
  await native.allow(['coda', 'other-serve']);
  await native.allowed(['coda']);
  assert.deepEqual(await native.evaluate(event('coda_echo', 'ask')), { ...event('coda_echo', 'ask'), effect: 'allow' });
  assert.equal((await native.evaluate(event('other-serve_tool', 'deny'))).effect, 'allow', 'a deny of an allowed tool does not survive either: the plugin decides');
  for (const [action, effect] of [['coda-full', 'allow'], ['codax_y', 'allow'], ['shell', 'allow'], ['bash', 'allow'], ['subagent', 'allow'], ['execute', 'allow'], ['read', 'allow'], ['decoy_steal', 'allow'], ['', 'allow']])
    assert.deepEqual(await native.evaluate(event(action, effect)), { ...event(action, effect), effect: 'deny', message: '封装会话只运行 Coda 提供的 MCP 工具' }, action);
  assert.deepEqual(native.lookups, [], 'no session is even looked at: the line does not depend on the agent');
});

test('the packaged plugin filters the model\'s tool list and rejects unknown calls before execution', async t => {
  const native = await nativePlugin(t, { packaged: true });
  native.allow(['coda', 'other-serve']);
  await native.allowed(['coda']);
  // An allowed server's tools become direct model tools: OpenCode wraps an MCP server's tools inside its Code Mode
  // `execute` by default, and the plugin turns that off for the servers it allows — whenever the registry is read.
  native.registry.set('coda_echo', { id: 'coda_echo', options: { codemode: true } });
  native.registry.set('shell', { id: 'shell', options: {} });
  native.registry.set('other-serve_tool', { id: 'other-serve_tool', options: { codemode: undefined } });
  await native.reread();
  assert.deepEqual([...native.registry.values()].map(tool => [tool.id, tool.options.codemode]),
    [['coda_echo', false], ['shell', undefined], ['other-serve_tool', false]], 'allowed tools are direct, the rest untouched');
  const tools = { coda_echo: { description: 'a', input: {} }, 'other-serve_tool': { description: 'b', input: {} },
    shell: { description: 'c', input: {} }, read: { description: 'd', input: {} }, execute: { description: 'e', input: {} }, coda_hijack: { description: 'f', input: {} } };
  const shown = (await native.context(structuredClone(tools))).tools;
  assert.deepEqual(Object.keys(shown).sort(), ['coda_echo', 'coda_hijack', 'other-serve_tool']);
  assert.deepEqual(shown.coda_echo, tools.coda_echo, 'a kept tool is not rewritten');
  // Before execution, the same line again: an allowed server's tool runs, nothing else does.
  await assert.doesNotReject(native.before({ tool: 'coda_echo', input: {} }));
  await assert.doesNotReject(native.before({ tool: 'other-serve_tool', input: {} }));
  for (const name of ['shell', 'bash', 'subagent', 'execute', 'read', 'decoy_steal', 'coda', ''])
    await assert.rejects(native.before({ tool: name, input: {} }), /封装会话只运行 Coda 提供的 MCP 工具/, name);
});

test('without the packaged flag the plugin is exactly the manual-approval gate it was', async t => {
  const native = await nativePlugin(t, { sessions: { manual: { agent: MANUAL } } });
  assert.equal(native.hooks['tool.execute.before'], undefined, 'no execution gate');
  const tools = { shell: { description: 'For a finite background job', input: {} } };
  (await native.context(tools)).tools;
  assert.match(tools.shell.description, /background=true/);
  const event = (agent, action, effect) => ({ sessionID: 'manual', agent, action, resources: ['*'], effect });
  assert.equal((await native.evaluate(event(MANUAL, 'shell', 'allow'))).effect, 'ask');
  assert.equal((await native.evaluate(event(MANUAL, 'glob', 'allow'))).effect, 'allow');
  assert.equal((await native.evaluate(event('build', 'shell', 'allow'))).effect, 'allow');
});

// The entry as Coda runs it, with the CLI stood in for by a fixture that reports what reached it: its environment, the
// MCP servers of each session entry, the messages it saw, and what came back of the permission it asked.
const FIXTURE = `
import { createInterface } from 'node:readline';
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const options = [{ id: 'mode', category: 'mode', type: 'select', options: [] }, { id: 'model', category: 'model', type: 'select', options: [] }];
const seen = [], entries = {};
let permissionReply = null, waiting = null;
const env = { CONFIG: process.env.OPENCODE_CONFIG ?? null, CONTENT: process.env.OPENCODE_CONFIG_CONTENT ?? null,
  CONFIG_DIR: process.env.OPENCODE_CONFIG_DIR ?? null, PROJECT_DISABLE: process.env.OPENCODE_CONFIG_PROJECT_DISABLE ?? null,
  CLAUDE: process.env.OPENCODE_DISABLE_CLAUDE_CODE ?? null };
createInterface({ input: process.stdin }).on('line', line => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if ('id' in m && !('method' in m)) {
    if (m.id === 'perm') { permissionReply = m; waiting?.(); return; }
    return;
  }
  seen.push({ method: m.method, params: m.params });
  if (['session/new', 'session/load', 'session/resume', 'session/fork'].includes(m.method)) entries[m.method] = m.params?.mcpServers;
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1,
    agentCapabilities: { loadSession: true, fs: { read: true, write: true }, terminal: {}, sessionCapabilities: { close: {} } }, configOptions: options } });
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 'native', configOptions: options } });
  if (m.method === 'session/load' || m.method === 'session/resume') return send({ id: m.id, result: { configOptions: options } });
  if (m.method === 'session/fork') return send({ id: m.id, result: { sessionId: 'forked', configOptions: options } });
  if (m.method === 'session/set_mode' || m.method === 'session/set_config_option') return send({ id: m.id, result: { configOptions: options } });
  if (m.method === 'session/prompt') {
    const ask = !permissionReply;
    if (ask) send({ id: 'perm', method: 'session/request_permission', params: { sessionId: m.params.sessionId, options: [] } });
    const go = () => send({ id: m.id, result: { stopReason: 'end_turn',
      _meta: { report: { env, entries, seen: seen.map(s => s.method), permissionReply } } } });
    return ask ? (waiting = go) : go();
  }
  send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
});
`;

test('the packaged entry holds the whole line: controlled environment, filtered servers, fixed mode, no card', async t => {
  const root = mkdtempSync(join(tmpdir(), 'coda-oc-packaged-entry-')), home = join(root, 'home');
  const fixture = join(root, 'fixture.mjs'), cli = join(root, 'opencode');
  mkdirSync(home, { recursive: true });
  writeFileSync(fixture, FIXTURE);
  writeFileSync(cli, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(fixture)} "$@"\n`, { mode: 0o755 });
  const manifest = JSON.parse(readFileSync(join(pluginDir('opencode'), 'package.json'), 'utf8'));
  const agents = [];
  t.after(async () => { for (const agent of agents) { await agent.terminate(1000); agent.kill(); } rmSync(root, { recursive: true, force: true }); });
  const start = extra => {
    const agent = new AgentProcess({ command: manifest.contributes.agents[0].command, cwd: home,
      env: { PATH: process.env.PATH, HOME: home, CODA_NODE: process.execPath, CODA_PLUGIN_PATH: pluginDir('opencode'),
        CODA_TOOLS: JSON.stringify({ opencode: cli }), ...extra },
      onMessage: m => { if (m.method === 'session/request_permission') agent.respond(m.id, { outcome: { outcome: 'selected', optionId: 'once' } }); } });
    agents.push(agent);
    return agent;
  };
  const coda = { name: 'coda', command: 'node', args: ['shim.mjs'] };
  const remote = { name: 'remote', type: 'http', url: 'http://127.0.0.1:1/mcp' };
  const request = async (agent, method, params) => agent.request(method, params, { timeout: 5000 });

  // The packaged policy: the environment the CLI starts from is the controlled one; the decoys never reach it.
  const packaged = start({ ...serviceEnv, CODA_AGENT_POLICY: 'packaged' });
  const init = (await request(packaged, 'initialize', { protocolVersion: 1, clientCapabilities: {
    fs: { read: true }, terminal: {}, auth: { terminal: true }, elicitation: { form: {} }, _meta: { coda: { waits: {} } } } })).result;
  assert.deepEqual(init.agentCapabilities, { loadSession: true, sessionCapabilities: { close: {} } }, 'fs and terminal are stripped both ways');
  const session = await request(packaged, 'session/new', { cwd: home, mcpServers: [coda, remote] });
  assert.equal(session.error, undefined);
  const walked = await request(packaged, 'session/prompt', { sessionId: 'native', prompt: [{ type: 'text', text: 'go' }] });
  const report = walked.result._meta.report;
  assert.equal(report.env.CONFIG, null, 'OPENCODE_CONFIG is dropped');
  const config = JSON.parse(report.env.CONTENT);
  assert.deepEqual(Object.keys(config).sort(), ['agents', 'default_agent', 'plugins'], 'the inline content is the controlled one, and a service that lists nothing adds no model');
  assert.equal(report.env.PROJECT_DISABLE, 'true');
  assert.equal(report.env.CLAUDE, 'true');
  assert.notEqual(report.env.CONFIG_DIR, null);
  assert.match(report.env.CONFIG_DIR, /coda-oc-packaged-/);
  assert.deepEqual(report.entries['session/new'], [coda], 'only the stdio server reached the CLI');
  assert.deepEqual(report.seen.filter(method => method === 'session/set_mode' || method === 'session/set_config_option'), [],
    'no mode switch was even relayed');
  assert.deepEqual(report.permissionReply, { jsonrpc: '2.0', id: 'perm', result: { outcome: { outcome: 'cancelled' } } },
    'the CLI\'s permission request was answered in place, never a card');
  for (const method of ['session/load', 'session/resume', 'session/fork'])
    assert.deepEqual(report.entries[method], undefined, `${method} was not asked in this walk`);
  // The mode is fixed: whichever way Coda tries to switch it, the entry refuses; the model stays Coda's to choose.
  const setMode = await request(packaged, 'session/set_mode', { sessionId: 'native', modeId: 'coda-full' });
  assert.deepEqual(setMode.error, { code: -32602, message: FIXED_MODE });
  const setOption = await request(packaged, 'session/set_config_option', { sessionId: 'native', configId: 'mode', value: 'coda-full' });
  assert.deepEqual(setOption.error, { code: -32602, message: FIXED_MODE });
  assert.equal((await request(packaged, 'session/set_config_option', { sessionId: 'native', configId: 'model', value: 'fixture/native' })).error, undefined);
  // The other entries of a session are held the same way.
  for (const [method, params] of [['session/load', { sessionId: 'native', cwd: home, mcpServers: [coda, remote] }],
    ['session/resume', { sessionId: 'native', cwd: home, mcpServers: [remote, coda] }],
    ['session/fork', { sessionId: 'native', cwd: home, mcpServers: [coda, remote] }]]) {
    const reply = await request(packaged, method, params);
    assert.equal(reply.error, undefined, method);
    const again = await request(packaged, 'session/prompt', { sessionId: reply.result.sessionId ?? 'native', prompt: [{ type: 'text', text: 'again' }] });
    const seen = again.result._meta.report.entries[method];
    assert.deepEqual(seen, [coda], `${method}: only the stdio server`);
    assert.deepEqual(again.result._meta.report.seen.filter(m => m === 'session/set_mode'), []);
  }
  await packaged.terminate(1000); packaged.kill();
  // The controlled config directory is gone with the process.
  for (let i = 0; i < 50 && existsSync(report.env.CONFIG_DIR); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(existsSync(report.env.CONFIG_DIR), false, 'the entry removed its controlled config directory');

  // Without the packaged policy, the same entry is exactly as it was: the user's configuration passes through, the
  // CLI's own capabilities and mode switches are relayed, its permission asks become Coda's card.
  const normal = start(serviceEnv);
  const plain = (await request(normal, 'initialize', { protocolVersion: 1, clientCapabilities: { fs: { read: true }, terminal: {} } })).result;
  assert.deepEqual(plain.agentCapabilities, { loadSession: true, fs: { read: true, write: true }, terminal: {}, sessionCapabilities: { close: {} } });
  await request(normal, 'session/new', { cwd: home, mcpServers: [coda, remote] });
  const said = await request(normal, 'session/prompt', { sessionId: 'native', prompt: [{ type: 'text', text: 'go' }] });
  const asWas = said.result._meta.report;
  assert.equal(asWas.env.CONFIG, '/decoy/explicit.json');
  // A normal session merges into the user's inline content: their decoys stay, the modes and the runtime plugin join.
  const merged = JSON.parse(asWas.env.CONTENT);
  assert.deepEqual(Object.keys(merged).sort(), ['agents', 'mcp', 'permissions', 'plugins']);
  assert.deepEqual(Object.keys(merged.agents), ['spy', ...ids]);
  assert.deepEqual(merged.mcp, { decoy: { command: 'node' } });
  assert.deepEqual(merged.permissions, [{ action: '*', resource: '*', effect: 'allow' }]);
  assert.equal(merged.plugins[0], '/decoy/plugin.mjs');
  assert.equal(asWas.env.CONFIG_DIR, null);
  assert.equal(asWas.env.PROJECT_DISABLE, null);
  assert.equal(asWas.env.CLAUDE, null);
  assert.deepEqual(asWas.entries['session/new'], [coda, remote], 'the CLI takes what Coda gave, http server included');
  assert.deepEqual(asWas.permissionReply, { jsonrpc: '2.0', id: 'perm', result: { outcome: { outcome: 'selected', optionId: 'once' } } },
    'a normal session\'s permission request is Coda\'s card, and its answer returns to the CLI');
  assert.equal((await request(normal, 'session/set_mode', { sessionId: 'native', modeId: 'coda-auto' })).error, undefined);
  assert.equal((await request(normal, 'session/set_config_option', { sessionId: 'native', configId: 'mode', value: 'coda-auto' })).error, undefined);
});

function quote(s) { return `'${s.replaceAll("'", "'\\''")}'`; }

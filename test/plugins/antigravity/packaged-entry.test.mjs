import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AgentProcess } from '../../helpers/agent.mjs';
import { CLOCK, CLOCKED, TAKES, audit, liveOf, tokens } from '../live-usage.mjs';

const entry = fileURLToPath(new URL('../../../plugins/antigravity/agent/entry.mjs', import.meta.url));
const file = name => fileURLToPath(new URL(name, import.meta.url));
const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
const token = 'fixture-host-secret', thread = 'fixture-thread';
const sessionId = '11111111-1111-4111-8111-111111111111';
const hello = { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true }, terminal: true, _meta: { fake: true } } };
const readTrace = file => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
const put = (path, data, mode = 0o600) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, data, { mode });
};

function fixture(t, scenario = {}, { loggedIn = true, env = {}, policy = 'packaged' } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'agy-packaged-test-')));
  const home = join(dir, 'real-home'), cli = join(dir, 'agy'), interpreter = join(dir, 'host-node');
  const source = join(dir, 'runtime/src/adapters/mcp-shim.mjs'), dist = join(dir, 'runtime/dist/role.mjs');
  const sessionTmp = join(dir, 'session'), plugin = join(dir, 'plugin');
  const root = join(sessionTmp, 'antigravity-packaged');
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(plugin, { mode: 0o700 });
  put(join(dir, 'scenario.json'), JSON.stringify(scenario));
  if (loggedIn) put(join(home, '.gemini/antigravity-cli/antigravity-oauth-token'),
    JSON.stringify({ auth_method: 'oauth-personal', token: { refresh_token: 'fixture-cli-credential' } }));
  put(join(home, '.gemini/config/mcp_config.json'), '{"mcpServers":{"external":{}}}');
  put(join(home, '.gemini/antigravity-cli/settings.json'), '{"external":true}');
  put(cli, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(join(dir, 'agy.mjs'))} "$@"\n`, 0o700);
  put(join(dir, 'agy.mjs'), `import { agy } from ${JSON.stringify(file('./packaged-agy-fixture.mjs'))}; agy(${JSON.stringify(dir)});\n`);
  const shim = `import { host } from ${JSON.stringify(file('./packaged-host-fixture.mjs'))}; host(${JSON.stringify(dir)});\n`;
  put(source, shim);
  put(dist, shim);
  put(interpreter, `#!/bin/sh\nexec ${quote(process.execPath)} "$@"\n`, 0o700);
  const socket = join(dir, 'mcp.sock');
  const processes = [], updates = [];
  const baseEnv = { PATH: '/usr/bin:/bin', HOME: home, CODA_NODE_INTERPRETER: interpreter, CODA_TOKEN: token, CODA_THREAD_ID: thread,
    CODA_PLUGIN_STATE: plugin, CODA_SESSION_TMP: sessionTmp, CODA_TOOLS: JSON.stringify({ agy: cli }),
    HTTPS_PROXY: 'http://proxy.invalid', all_proxy: 'http://proxy2.invalid', no_proxy: 'local.invalid',
    SSL_CERT_FILE: '/fixture/ca.pem', SSL_CERT_DIR: '/fixture/certs', NODE_EXTRA_CA_CERTS: '/fixture/custom-ca.pem',
    FAKE_EXTERNAL: 'must not pass through', ...env };
  const start = (override = {}) => {
    const p = new AgentProcess({ command: `exec ${quote(process.execPath)} --import ${quote(file('./packaged-login-fixture.mjs'))} ${quote(entry)}`,
      cwd: home, env: { ...baseEnv, ...(policy !== null && { CODA_AGENT_POLICY: policy }), ...override },
      onMessage: message => updates.push(message) });
    processes.push(p);
    const ask = (method, params) => p.request(method, params, { timeout: 5000 });
    const prompt = text => ask('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    return { p, ask, prompt };
  };
  const descriptor = ({ packaged = false, empty = false } = {}) => ({
    name: 'coda', command: packaged ? interpreter : process.execPath,
    args: [...(packaged ? [dist, 'mcp-shim'] : [source]), '--thread', thread, '--socket', socket, '--root', '--packaged',
      ...(empty ? [] : ['--tool', 'first'])],
    env: [{ name: 'CODA_TOKEN', value: token }],
  });
  const params = () => ({ mcpServers: [descriptor()] });
  t.after(async () => {
    for (const p of processes) { await p.terminate(1500); p.kill(); }
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, root, home, plugin, start, descriptor, params, updates, cli: () => readTrace(join(dir, 'agy.ndjson')),
    host: () => readTrace(join(dir, 'host.ndjson')),
    change: value => put(join(dir, 'scenario.json'), JSON.stringify(value)) };
}

const mode = result => result.configOptions.find(option => option.category === 'mode');
const option = (result, id) => result.configOptions.find(option => option.id === id);
const installations = f => f.cli().filter(frame => frame.pid);
const tokenFile = home => join(home, '.gemini/antigravity-cli/antigravity-oauth-token');
const configFile = home => join(home, '.gemini/config/mcp_config.json');

async function initialized(f) {
  const run = f.start();
  const reply = await run.ask('initialize', hello);
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  return run;
}

async function opened(f) {
  const run = await initialized(f);
  const reply = await run.ask('session/new', f.params());
  assert.equal(reply.error, undefined, JSON.stringify(reply.error));
  assert.equal(reply.result.sessionId, sessionId);
  return run;
}

test('entry dispatches ordinary, rejects unknown and empty policies before launching agy', async t => {
  const f = fixture(t, {}, { policy: null });
  const ordinary = f.start();
  assert.equal((await ordinary.ask('initialize', hello)).result.agentCapabilities.sessionCapabilities.additionalDirectories !== undefined, true);
  assert.deepEqual(installations(f).map(({ sealed, home }) => [sealed, home]), [[false, f.home]]);
  for (const CODA_AGENT_POLICY of ['other', '']) {
    const { p } = f.start({ CODA_AGENT_POLICY });
    assert.equal((await p.exited).code, 1);
    assert.match(p.stderr, /CODA_AGENT_POLICY/);
  }
  assert.equal(installations(f).length, 1);
});

test('initialize and cold catalog collection run without MCP in private homes and expose the real capabilities', async t => {
  const f = fixture(t);
  const { ask } = f.start();
  const { result } = await ask('initialize', { ...hello, _meta: { fake: true } });
  assert.deepEqual(result.agentCapabilities, { loadSession: true, promptCapabilities: { image: true },
    sessionCapabilities: { systemPrompt: {} }, _meta: { coda: { probe: {} } } });
  assert.deepEqual(f.host(), []);
  const { result: probe } = await ask('session/new', { cwd: '/real/project', mcpServers: [], _meta: { coda: { probe: true }, fake: true } });
  assert.match(probe.sessionId, /^coda-probe:/);
  assert.deepEqual(probe.modes.availableModes.map(mode => mode.id), ['full']);
  const fromProbe = await ask('session/set_config_option', { sessionId: probe.sessionId, configId: 'model', value: 'pro' });
  assert.equal(option(fromProbe.result, 'model').currentValue, 'pro');
  assert.deepEqual(option(fromProbe.result, 'thought_level').options.map(choice => choice.value), ['low', 'high']);
  assert.equal((await ask('session/set_mode', { sessionId: probe.sessionId, modeId: 'full' })).error, undefined);
  assert.equal((await ask('session/set_mode', { sessionId: probe.sessionId, modeId: 'auto' })).error.code, -32602);
  assert.equal((await ask('session/prompt', { sessionId: probe.sessionId })).error.code, -32602);
  assert.equal((await ask('session/new', { _meta: { coda: { probe: false } } })).error.code, -32602);
  const processes = installations(f);
  assert.equal(processes.length, 2);
  for (const proc of processes) {
    assert.equal(proc.sealed, true);
    assert.match(proc.home, /antigravity-packaged\/probe-/);
    assert.equal(existsSync(proc.home), false);
    assert.equal(proc.empty, true);
    assert.deepEqual(proc.servers, {});
  }
  assert.deepEqual(f.cli().filter(item => item.method === 'initialize').map(item => item.params), [
    { protocolVersion: 1, clientCapabilities: {} }, { protocolVersion: 1, clientCapabilities: {} },
  ]);
  assert.deepEqual(f.cli().filter(item => item.method === 'session/set_config_option').map(item => item.params.value), ['flash', 'pro']);
  assert.deepEqual(f.host(), []);
});

// Only Nocturne's lent session works in a mount: the packaged entry declares no workspace access, named provider or not.
test('the packaged entry\'s initialize declares no workspace access', async t => {
  const { result } = await fixture(t).start().ask('initialize', { ...hello, _meta: { coda: { providerMcpNames: ['coda.workspace-files'] } } });
  assert.equal(result.agentCapabilities._meta?.coda?.workspaceAccess, undefined);
});

for (const packaged of [false, true]) test(`sealed open uses the ${packaged ? 'dist role' : 'source'} shim and delivers all tool pages`, async t => {
  const f = fixture(t, { coldLists: packaged ? 1 : 0, pageDelay: 300, callMcp: true });
  const { ask } = await initialized(f);
  const { result } = await ask('session/new', { cwd: '/external/workspace', additionalDirectories: ['/other-workspace'],
    mcpServers: [f.descriptor({ packaged })], _meta: { fake: true, antigravity: { systemPrompt: { append: 'bad' } } },
    systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'host directions' }] } });
  assert.equal(result.sessionId, sessionId);
  const proc = installations(f).at(-1);
  assert.equal(proc.home, join(f.root, 'home'));
  assert.equal(statSync(f.root).mode & 0o777, 0o700);
  assert.equal(proc.empty, true);
  assert.deepEqual(result.received, { cwd: join(f.root, 'workspace'), mcpServers: [],
    _meta: { antigravity: { systemPrompt: { append: 'host directions' } } } });
  assert.deepEqual(proc.args.slice(0, 2), ['--disable-memory', 'acp']);
  assert.deepEqual(proc.settings, { disableTelemetry: true });
  for (const field of ['mainAgent: true', 'subagent: false', 'inheritCustomizations: false', 'inheritMcp: true', 'tools: []'])
    assert.ok(proc.preset.split('\n').includes(field));
  assert.equal(proc.tokenMode, 0o600);
  assert.equal(proc.configMode, 0o600);
  assert.equal(proc.tokenInstalled, true);
  assert.equal(proc.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  assert.equal(proc.env.TMPDIR, proc.scratch);
  assert.match(proc.scratch, /antigravity-packaged\/process-/);
  const forwarded = ['HTTPS_PROXY', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'];
  assert.deepEqual(forwarded.map(key => proc.env[key]), ['http://proxy.invalid', 'http://proxy2.invalid', 'local.invalid',
    '/fixture/ca.pem', '/fixture/certs', '/fixture/custom-ca.pem']);
  for (const key of ['CODA_TOKEN', 'CODA_PLUGIN_STATE', 'CODA_THREAD_ID', 'NODE_OPTIONS', 'FAKE_EXTERNAL'])
    assert.equal(proc.env[key], undefined);
  assert.doesNotMatch(JSON.stringify(proc.servers), /fixture-host-secret|workspace__|\/runtime\//);
  assert.deepEqual(proc.servers.coda.tools, { first: { eager: true }, second: { eager: true } });

  const image = { type: 'image', mimeType: 'image/png', data: 'YWJj' };
  const text = { type: 'text', text: 'hello' };
  const turn = await ask('session/prompt', { sessionId, cwd: '/host', _meta: { fake: true },
    prompt: [{ ...text, _meta: { fake: true } }, { ...image, uri: 'file:///host' }, { type: 'resource_link', uri: 'file:///host' }] });
  assert.equal(turn.result.stopReason, 'end_turn');
  assert.deepEqual(turn.result.received, { sessionId, prompt: [text, image] });
  assert.deepEqual(turn.result.tools, { names: ['first', 'second'], first: { jsonrpc: '2.0', id: 3,
    result: { content: [image], structuredContent: { kept: true }, _meta: { note: 'kept' } } },
  second: { jsonrpc: '2.0', id: 4, error: { code: -32011, message: 'fake MCP error', data: { kept: true } } },
  cancelled: { jsonrpc: '2.0', id: 'hung', error: { code: -32800, message: 'cancelled' } } });
  const host = f.host();
  assert.deepEqual(host.filter(item => item.pid).map(item => item.kind), [packaged ? 'dist' : 'source']);
  assert.equal(host.filter(item => item.method === 'initialize').length, 1);
  assert.equal(host.filter(item => item.method === 'tools/list' && !item.params.cursor).length > 1, packaged);
  const wire = f.cli();
  assert.ok(wire.findIndex(item => item.delivered) < wire.findIndex(item => item.method === 'session/prompt'));
});

test('a cold plugin-only shim is queried again after its first empty list', async t => {
  const f = fixture(t, { coldLists: 2 });
  const { ask, prompt } = await initialized(f);
  const opened = await ask('session/new', { mcpServers: [f.descriptor({ empty: true })] });
  assert.equal(opened.result.sessionId, sessionId);
  assert.deepEqual(installations(f).at(-1).servers.coda.tools, { second: { eager: true } });
  assert.deepEqual((await prompt('hi')).result.tools, { names: ['second'] });
  assert.equal(f.host().filter(item => item.method === 'tools/list').length, 3);
  const wire = f.cli();
  assert.ok(wire.findIndex(item => item.delivered) < wire.findIndex(item => item.method === 'session/prompt'));
});

test('a valid zero-grant tool list satisfies the first prompt gate after rechecking', async t => {
  const f = fixture(t, { noPluginTools: true });
  const { ask, prompt } = await initialized(f);
  const opened = await ask('session/new', { mcpServers: [{ ...f.descriptor({ empty: true }), type: 'stdio' }] });
  assert.equal(opened.result.sessionId, sessionId);
  assert.deepEqual(installations(f).at(-1).servers.coda.tools, {});
  assert.deepEqual((await prompt('hi')).result.tools, { names: [] });
  assert.ok(f.host().filter(item => item.method === 'tools/list').length > 1);
});

test('the packaged MCP relay normalizes null cursors and enforces its method and tool allowlists', async t => {
  const f = fixture(t, { mcpBoundary: true });
  const { prompt } = await opened(f);
  const turn = await prompt('hi');
  assert.deepEqual(turn.result.tools, {
    names: ['first', 'second'], ping: { jsonrpc: '2.0', id: 'ping', result: {} },
    blocked: { 'resources/list': -32601, 'resources/read': -32601, 'prompts/list': -32601, 'coda/plugin_tools': -32601 },
    unknown: -32602,
  });
  assert.deepEqual(f.host().filter(item => item.method).map(item => item.method),
    ['initialize', 'notifications/initialized', 'tools/list', 'tools/list']);
});

test('invalid coda MCP descriptors fail before starting any shim or native session', async t => {
  const f = fixture(t);
  const { ask } = await initialized(f);
  const d = () => f.descriptor();
  const arg = (index, value) => { const server = d(); server.args[index] = value; return server; };
  const flag = (...flags) => ({ ...d(), args: [...d().args, ...flags] });
  for (const mcpServers of [
    [], [d(), d()], [d(), { name: 'other' }], [{ ...d(), name: 'other' }],
    [{ ...d(), env: [{ name: 'CODA_TOKEN', value: 'wrong' }] }],
    [{ ...d(), env: [...d().env, { name: 'OTHER', value: 'wrong' }] }],
    [arg(2, 'wrong-thread')], [arg(4, 'mcp.sock')], [arg(4, '/wrong.sock')], [arg(0, '/tmp/anything.mjs')],
    [{ ...d(), command: '/bin/sh' }], [{ ...d(), type: 'http' }], [{ ...d(), type: 'sse' }],
    [flag('--thread', thread)], [flag('--tool', token)], [flag('--tool')], [flag('--agent', 'antigravity')], [flag('--root')],
    [{ ...d(), args: d().args.filter(arg => arg !== '--packaged') }],
    [f.descriptor({ packaged: true })].map(server => ({ ...server, args: [server.args[0], 'wrong-role', ...server.args.slice(2)] })),
  ]) assert.equal((await ask('session/new', { mcpServers })).error.code, -32602, 'invalid descriptor reached agy');
  assert.equal((await ask('session/new', { ...f.params(), systemPrompt: { mode: 'replace', content: [] } })).error.code, -32602);
  assert.deepEqual(f.host(), []);
  assert.equal(installations(f).length, 1);
  assert.equal((await ask('session/new', f.params())).result.sessionId, sessionId);
});

test('full is locked in both ACP mode forms and native fs, terminal and permission callbacks are refused', async t => {
  const f = fixture(t);
  const { ask, prompt } = await opened(f);
  assert.deepEqual((await ask('session/set_mode', { sessionId, modeId: 'full' })).result, {});
  assert.equal(mode((await ask('session/set_config_option', { sessionId, configId: 'mode', value: 'full' })).result).currentValue, 'full');
  assert.equal((await ask('session/set_mode', { sessionId, modeId: 'auto' })).error.code, -32602);
  assert.equal((await ask('session/set_config_option', { sessionId, configId: 'mode', value: 'default' })).error.code, -32602);
  assert.equal((await ask('session/set_config_option', { sessionId, configId: 'thought_level', value: 'high' })).error.code, -32602);
  const models = await ask('session/set_config_option', { sessionId, configId: 'model', value: 'pro', _meta: { fake: true } });
  assert.deepEqual(mode(models.result).options.map(choice => choice.value), ['full']);
  assert.equal(option(models.result, 'model').currentValue, 'pro');
  const effort = await ask('session/set_config_option', { sessionId, configId: 'thought_level', value: 'high' });
  assert.equal(option(effort.result, 'thought_level').currentValue, 'high');
  for (const method of ['session/prompt', 'session/cancel', 'session/set_mode', 'session/set_config_option', 'session/close'])
    assert.equal((await ask(method, { sessionId: 'foreign', modeId: 'full' })).error.code, -32602);
  assert.equal((await prompt('callbacks')).result.stopReason, 'end_turn');
  assert.deepEqual(f.cli().filter(item => item.error).map(item => [item.id, item.error.code]), [
    ['fs/read_text_file', -32601], ['terminal/create', -32601], ['session/request_permission', -32601],
  ]);
  assert.deepEqual(f.cli().filter(item => item.method === 'session/set_config_option').map(item => item.params), [
    { sessionId, configId: 'model', value: 'pro' }, { sessionId, configId: 'thought_level', value: 'high' },
  ]);
  assert.deepEqual(f.updates.map(message => message.params.update.currentModeId), ['full', 'full']);
});

test('opens queue, an unsuccessful first open leaves the next one usable, and a failed later open preserves the active session', async t => {
  const f = fixture(t, { openDelay: 150 });
  const { ask, prompt } = await initialized(f);
  const first = ask('session/load', { ...f.params(), sessionId: 'missing' });
  const second = ask('session/new', f.params());
  assert.equal((await first).error.code, -32002);
  assert.equal((await second).result.sessionId, sessionId);
  const nativeOpens = () => f.cli().filter(item => ['session/new', 'session/load', 'session/resume'].includes(item.method));
  assert.deepEqual(nativeOpens().map(item => item.method), ['session/load', 'session/new']);
  assert.equal((await ask('session/load', { ...f.params(), sessionId: 'other' })).error.code, -32602);
  assert.equal((await prompt('still active')).result.stopReason, 'end_turn');
  assert.equal(nativeOpens().length, 2);
});

test('repeat load returns current configuration without reopening or appending instructions again', async t => {
  const f = fixture(t);
  const { ask } = await initialized(f);
  const params = { ...f.params(), sessionId, systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'host directions' }] } };
  assert.equal((await ask('session/new', { ...params, sessionId: undefined })).result.sessionId, sessionId);
  assert.deepEqual((await ask('session/close', { sessionId })).result, {});
  assert.equal((await ask('session/load', params)).result.sessionId, sessionId);
  const updated = await ask('session/set_config_option', { sessionId, configId: 'model', value: 'pro' });
  for (let n = 0; n < 2; n++)
    assert.deepEqual((await ask('session/load', params)).result.configOptions, updated.result.configOptions);
  assert.equal((await ask('session/load', { ...params, systemPrompt: undefined })).error.code, -32602);
  assert.deepEqual(f.cli().filter(frame => frame.method === 'session/load').map(frame => frame.params._meta),
    [{ antigravity: { systemPrompt: { append: 'host directions' } } }]);
});

test('cancel stops a prompt waiting for MCP and a prompt already sent to agy', async t => {
  const f = fixture(t, { relayDelay: 700 });
  const { ask, prompt, p } = await opened(f);
  const waiting = prompt('before ready');
  p.notify('session/cancel', { sessionId });
  assert.equal((await waiting).result.stopReason, 'cancelled');
  assert.ok(!f.cli().some(item => item.method === 'session/prompt'));
  const holding = prompt('hold');
  const deadline = AbortSignal.timeout(3000);
  while (!f.updates.some(frame => frame.params?.update?.content?.text === 'holding')) await delay(20, undefined, { signal: deadline });
  assert.deepEqual((await ask('session/cancel', { sessionId })).result, {});
  assert.equal((await holding).result.stopReason, 'cancelled');
  assert.equal((await prompt('next')).result.stopReason, 'end_turn');
});

test('the packaged first prompt waits for the last MCP page to reach agy stdout', async t => {
  const f = fixture(t, {}, { env: { CODA_MCP_RETRY_BUDGET_MS: '1000' } });
  const relayPreload = join(f.dir, 'hold-last-page.mjs'), held = join(f.dir, 'held'), release = join(f.dir, 'release');
  // Hold the real relay's last write (and its callback) until the test releases it.
  put(relayPreload, `
    import { writeFileSync, watchFile, unwatchFile } from 'node:fs';
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk, ...args) => {
      if (String(chunk).includes('"name":"second"')) {
        process.stdout.cork();
        const release = ${JSON.stringify(release)};
        watchFile(release, { interval: 10 }, stat => {
          if (stat.nlink) { unwatchFile(release); process.stdout.uncork(); }
        });
        writeFileSync(${JSON.stringify(held)}, '');
      }
      return write(chunk, ...args);
    };
  `);
  f.change({ relayPreload });
  const { prompt } = await opened(f);
  const signal = AbortSignal.timeout(5000);
  while (!existsSync(held)) await delay(10, undefined, { signal });
  const first = await prompt('callbacks');
  assert.ok(!f.cli().some(frame => frame.method === 'session/prompt'), 'prompt reached agy before the last stdio write');
  assert.deepEqual(first.error.data._meta.coda.failure, { kind: 'service_unavailable', input: 'not_accepted' });
  put(release, '');
  assert.deepEqual((await prompt('retry after delivery')).result.tools.names, ['first', 'second']);
  const wire = f.cli(), listed = wire.findIndex(frame => frame.delivered);
  assert.ok(listed >= 0 && listed < wire.findIndex(frame => frame.method === 'session/prompt'));
});

test('an undiscovered or undelivered MCP cannot reach the first native prompt', async t => {
  const f = fixture(t, { mcpExit: true });
  const { ask, p } = await initialized(f);
  const opened = await ask('session/load', { ...f.params(), sessionId });
  assert.equal(opened.error.code, -32603);
  assert.match(opened.error.message, /MCP/);
  // Nothing was opened: the opening may be made again.
  assert.deepEqual(opened.error.data, { code: 'service_unavailable', effects: 'none' });
  assert.equal(installations(f).length, 1);
  f.change({ noDelivery: true });
  assert.equal((await ask('session/new', f.params())).result.sessionId, sessionId);
  const first = await p.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'blocked' }] }, { timeout: 7000 });
  assert.equal(first.error.code, -32603);
  assert.match(first.error.message, /MCP/);
  // Nothing reached agy, so the turn is sent again as one not accepted.
  assert.deepEqual(first.error.data, { _meta: { coda: { failure: { kind: 'service_unavailable', input: 'not_accepted' } } } });
  assert.ok(!f.cli().some(item => item.method === 'session/prompt'));
});

test('a host MCP whose tool list is not answered within CODA_MCP_RETRY_BUDGET_MS fails the opening as a passing unavailability', async t => {
  const f = fixture(t, { mcpHang: true }, { env: { CODA_MCP_RETRY_BUDGET_MS: '1000' } });
  const { ask } = await initialized(f);
  const before = Date.now();
  const opened = await ask('session/new', f.params());
  assert.equal(opened.error.code, -32603);
  assert.deepEqual(opened.error.data, { code: 'service_unavailable', effects: 'none' });
  assert.ok(Date.now() - before < 4000);
  assert.ok(!f.cli().some(item => item.method === 'session/new'));
});

test('packaged Turns keep terminal errors, filter retry notices, and check the private transcript', async t => {
  const f = fixture(t);
  const { prompt } = await opened(f);
  for (const [text, kind] of [['404', 'service_unavailable'], ['503', 'service_unavailable'], ['quota', 'quota_exhausted']]) {
    const { error } = await prompt(text);
    assert.equal(error.code, -32603);
    assert.equal(error.data?._meta.coda.failure.kind, kind);
  }
  assert.deepEqual(f.updates, []);
  assert.equal((await prompt('retry')).result.stopReason, 'end_turn');
  assert.deepEqual(f.updates.map(frame => frame.params.update.content.text), ['done']);
  const { error } = await prompt('transcript');
  assert.equal(error.data._meta.coda.failure.kind, 'service_unavailable');
});

test('no login is -32000 but keychain and Secret Service failures are operational errors', async t => {
  const f = fixture(t, {}, { loggedIn: false });
  const loggedOut = await f.start().ask('initialize', hello);
  assert.equal(loggedOut.error.code, -32000);
  assert.match(loggedOut.error.message, /尚未登录/);
  const broken = await f.start({ FAKE_KEYCHAIN: 'broken', CODA_SESSION_TMP: join(f.dir, 'other-session') }).ask('initialize', hello);
  assert.equal(broken.error.code, -32603);
  assert.match(broken.error.message, /钥匙串|Secret Service/);
  assert.deepEqual(installations(f), []);
});

test('certificate, startup, and transient load failures never masquerade as missing history or signed-out', async t => {
  const f = fixture(t, { exitWith: 'TLS certificate failed', exitOnOpen: true });
  const { ask } = await initialized(f);
  const load = () => ask('session/load', { ...f.params(), sessionId });
  const cert = await load();
  assert.equal(cert.error.code, -32603);
  assert.match(cert.error.message, /证书/);
  const home = installations(f).at(-1).home;
  assert.equal(existsSync(tokenFile(home)), false);
  assert.equal(existsSync(configFile(home)), false);
  f.change({ restoreError: { code: -32002, message: 'network connection refused' } });
  const network = await load();
  assert.equal(network.error.code, -32603);
  assert.match(network.error.message, /网络/);
  f.change({ restoreError: { code: -32000, message: 'not logged in' } });
  assert.equal((await load()).error.code, -32000);
  f.change({});
  assert.equal((await ask('session/new', f.params())).result.sessionId, sessionId);
});

test('unexpected native exit ends a pending turn and allows the same history to load', async t => {
  const f = fixture(t);
  const { ask, prompt } = await opened(f);
  const failed = await prompt('exit');
  assert.equal(failed.error.data._meta.coda.failure.kind, 'session_ended');
  const resumed = await ask('session/load', { sessionId, ...f.params() });
  assert.equal(resumed.result.sessionId, sessionId);
  assert.equal((await prompt('after restart')).result.stopReason, 'end_turn');
});

for (const end of ['eof', 'signal']) test(`packaged ${end} removes private credentials, config and scratch and preserves resumable history`, async t => {
  const f = fixture(t);
  const { p } = await opened(f);
  const runtime = installations(f).at(-1);
  const host = f.host().find(frame => frame.pid);
  assert.doesNotMatch(JSON.stringify(f.cli()), new RegExp(token));
  assert.doesNotMatch(p.stderr, new RegExp(token));
  assert.ok(existsSync(tokenFile(runtime.home)));
  assert.ok(existsSync(configFile(runtime.home)));
  const elapsed = end === 'eof' ? await p.closeInput(1500) : await p.terminate(1500);
  assert.notEqual(elapsed, null);
  assert.deepEqual(await p.exited, { code: 0, signal: null });
  assert.equal(existsSync(tokenFile(runtime.home)), false);
  assert.equal(existsSync(configFile(runtime.home)), false);
  assert.equal(existsSync(runtime.scratch), false);
  assert.equal(existsSync(runtime.cwd), false);
  assert.equal(existsSync(join(runtime.home, 'fake-history')), true);
  assert.throws(() => process.kill(runtime.pid, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(host.pid, 0), { code: 'ESRCH' });
  const reopened = await initialized(f);
  const reply = await reopened.ask('session/load', { ...f.params(), sessionId });
  assert.equal(reply.result.sessionId, sessionId);
  assert.equal(installations(f).at(-1).home, runtime.home);
});

test('the fallback hashes the thread and cleans stale credentials and scratch before a restart', async t => {
  const f = fixture(t, {}, { env: { CODA_SESSION_TMP: 'relative-session' } });
  const hashed = createHash('sha256').update(thread).digest('hex');
  const root = join(f.plugin, 'antigravity-packaged', hashed), home = join(root, 'home');
  put(tokenFile(home), 'stale');
  put(configFile(home), 'stale');
  put(join(root, 'probe-stale', 'token'), 'stale');
  put(join(root, 'process-stale', 'token'), 'stale');
  put(join(root, 'workspace', 'local'), 'stale');
  put(join(home, 'fake-history'), sessionId);
  mkdirSync(join(root, 'owner-2147483647'));
  const run = await initialized(f);
  const { ask } = run;
  assert.deepEqual(readdirSync(root).sort(), ['home', 'owner-' + run.p.pid]);
  assert.equal(existsSync(tokenFile(home)), false);
  assert.equal(existsSync(configFile(home)), false);
  const resumed = await ask('session/load', { sessionId, ...f.params() });
  assert.equal(resumed.result.sessionId, sessionId);
  assert.equal(installations(f).at(-1).home, home);
});

test('a temporary fallback is removed on exit and a symlink cannot redirect the private root', async t => {
  const f = fixture(t, {}, { env: { CODA_SESSION_TMP: '', CODA_PLUGIN_STATE: '' } });
  const { p } = await opened(f);
  const root = dirname(installations(f).at(-1).home);
  assert.match(root, /agy-packaged-/);
  assert.notEqual(await p.closeInput(1500), null);
  assert.equal(existsSync(root), false);
  mkdirSync(dirname(f.root), { mode: 0o700 });
  symlinkSync(f.home, f.root);
  const refused = await f.start({ CODA_SESSION_TMP: dirname(f.root) }).ask('initialize', hello);
  assert.equal(refused.error.code, -32603);
  assert.equal(readFileSync(configFile(f.home), 'utf8'), '{"mcpServers":{"external":{}}}');
});

test('what a turn uses is told as it goes to a client that takes it (usage.mjs), its answer right before what is left', async t => {
  for (const params of [TAKES, hello]) {
    const f = fixture(t), { p, ask } = f.start();
    let said = '';
    p.child.stdout.on('data', data => { said += data; });
    await ask('initialize', params);
    assert.equal((await ask('session/new', f.params())).error, undefined);
    await p.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'usage' }] }, { timeout: 5000, id: 'p1' });
    await delay(100);
    const messages = said.split('\n').filter(Boolean).map(line => JSON.parse(line));
    if (params === hello) assert.equal(messages.some(message => liveOf(message) !== undefined), false);
    else assert.deepEqual(audit(messages, ['p1'], sessionId).map(([kind, usage]) => [kind, tokens(usage)]), [['live', 11], ['batch', 22], ['live', 0]]);
  }
});
test('a turn over ten minutes\' end is told with the time of each part and the model the session is on, as it opened or as chosen', async t => {
  for (const model of ['flash', 'pro']) {
    const f = fixture(t), { ask, prompt } = f.start({ NODE_OPTIONS: CLOCKED });
    await ask('initialize', TAKES);
    await ask('session/new', f.params());
    if (model !== 'flash') await ask('session/set_config_option', { sessionId, configId: 'model', value: model });
    const { usage } = (await prompt('usage')).result;
    assert.deepEqual(usage.breakdown, CLOCK.map(at => ({ asked: model, at, inputTokens: 10, outputTokens: 1, cachedReadTokens: 0, thoughtTokens: 0 })));
  }
});
test('a turn that failed, or that agy exited in, tells what it had used before in its error (turns.mjs)', async t => {
  for (const [text, data] of [['usage-fail', { service: 1 }], ['usage-exit', {}]]) for (const params of [TAKES, hello]) {
    const f = fixture(t), { p, ask } = f.start();
    let said = '';
    p.child.stdout.on('data', data => { said += data; });
    await ask('initialize', params);
    await ask('session/new', f.params());
    const { error } = await p.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }, { timeout: 5000, id: 'p1' });
    await delay(100);
    const { usage, failure } = error.data._meta.coda, messages = said.split('\n').filter(Boolean).map(line => JSON.parse(line));
    assert.deepEqual([usage, error.data.service, failure], [{ inputTokens: 20, outputTokens: 2, cachedReadTokens: 0, thoughtTokens: 0, totalTokens: 22 }, data.service, text === 'usage-exit' ? { kind: 'session_ended' } : undefined]);
    if (params === hello) assert.equal(messages.some(message => liveOf(message) !== undefined), false);
    else assert.deepEqual(audit(messages, ['p1'], sessionId).slice(-2).map(([kind, usage]) => [kind, tokens(usage)]), [['batch', 22], ['live', 0]]);
  }
});

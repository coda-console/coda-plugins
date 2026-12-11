import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFrames, writeFrames } from '@coda-console/protocol/frames';
import { assertModelTools, captureEvidence, fakeResponses } from '../../helpers/codex-responses.mjs';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { AccountIpcServer } from '../../../plugins/codex/lib/ipc.mjs';
import { registerIsolated, KIND } from '../../../plugins/codex/lib/isolated-runtime.mjs';
import { FRAME_BYTES, openIsolated } from '../../../plugins/codex/lib/isolated-session.mjs';
import { reverseTools } from '../../../plugins/codex/agent/isolated-tools.mjs';
import { isolatedCommand, packagedConfig, nativeCodex } from '../../../plugins/codex/agent/isolated-config.mjs';
import { assertNativeMcpTools, png } from './mcp-fixture.mjs';

const NOTES = ['namespace:mcp__notes', 'mcp__notes.echo'];

const nativeId = randomUUID(), bridgeId = randomUUID();
const native = { kind: 'coda/agent@1', id: nativeId, owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'codex', agent: 'codex' } };
const bridge = { kind: 'friends/agent-bridge@1', id: bridgeId, owner: TEST_OWNER, plugin: 'friends', spec: {} };
const backend = { machine: TEST_OWNER };
const peer = { rootAuthor: 'ed25519:' + 'a'.repeat(64), machine: 'ed25519:' + 'b'.repeat(64) };
const friend = { plugin: 'friends', machine: 'gateway', role: 'backend', delegatedFriend: peer };
const principal = ['friend', peer.rootAuthor, peer.machine];
const revocation = 'codex/friend-runtime@1';
const runtime = { name: KIND, streams: { 'runtime-out': { shape: 'read' }, 'runtime-in': { shape: 'write' } } };
const rpc = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });
const grant = { id: randomUUID(), from: 0, to: 100, limit: 1 };

async function fixture(t, { records = [native, bridge], ...options } = {}) {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'coda-isolated-codex-')));
  const mock = createMockCoda({ plugin: { id: 'codex', state }, records, protocols: [runtime] });
  const { coda } = mock;
  coda.query = async (record, operation, input) => {
    assert.deepEqual(record, { kind: bridge.kind, id: bridge.id });
    assert.equal(operation, 'execution-grant');
    assert.ok(input.authorizationId === null || input.authorizationId === grant.id);
    assert.equal(input.target, (await coda.list(KIND))[0].id);
    return { ...grant, subject: { kind: 'rootAuthor', key: peer.rootAuthor }, isolation: peer };
  };
  const stop = await registerIsolated(coda, { platform: 'darwin', ...options });
  t.after(async () => {
    await stop?.();
    mock.close();
    await rm(state, { recursive: true, force: true });
  });
  const [record] = await coda.list(KIND);
  const ref = record && { kind: KIND, id: record.id };
  const participant = randomUUID(), connection = randomUUID();
  const admit = (caller, principal, authorizationId = null, participantId = participant) =>
    mock.contribute(KIND, 'execution-grant', { record: ref, caller, principal, authorizationId, participant: participantId });
  const revoke = async (caller, identity = peer) => mock.call({ kind: revocation, id: (await coda.list(revocation))[0].id },
    'forget-isolated', { runtime: ref.id, participant, peer: identity }, { caller });
  return { coda, mock, ref, record, participant, connection, admit, revoke };
}

test('Darwin and Linux publish the native runtime and revocation record', async t => {
  for (const platform of ['darwin', 'linux']) {
    const f = await fixture(t, { platform });
    assert.equal(f.record.spec.isolated, true);
    assert.equal(f.record.spec.nativeAgent, nativeId);
    assert.equal(f.record.spec.platform, platform);
    assert.equal((await f.coda.list(revocation)).length, 1);
  }
  assert.equal((await fixture(t, { records: [{ ...native, owner: 'another-machine' }] })).ref, undefined);
});

test('execution grants bind authenticated Core identities, Friends subjects and the existing directory scope', async t => {
  const f = await fixture(t);
  for (const caller of [
    { machine: TEST_OWNER, local: true }, { machine: TEST_OWNER, role: 'client' },
    { machine: 'other' }, { machine: 'other', role: 'backend', plugin: 'friends' },
    { machine: 'other', role: 'backend', plugin: 'codex' }, { friend: peer },
    { ...friend, friend: peer }, { ...friend, plugin: 'foreign' },
  ]) assert.equal(await f.admit(caller, principal), null);
  assert.equal(await f.admit(friend, ['friend', 'fake', peer.machine]), null);
  assert.equal(await f.admit({ ...friend, delegatedFriend: { ...peer, rootAuthor: 'fake' } }, ['friend', 'fake', peer.machine]), null);
  assert.deepEqual(await f.admit(friend, principal), { ...grant, scope: JSON.stringify(principal) });
  const local = await f.admit(backend, ['backend', TEST_OWNER]);
  assert.equal(local.id, f.ref.id);
  assert.equal(local.scope, JSON.stringify(['core', TEST_OWNER]));
  assert.equal(await f.admit(backend, ['backend', 'other']), null);
  assert.equal(await f.admit(backend, ['backend', TEST_OWNER], grant.id), null);
  const stopped = [];
  f.coda.isolated = { async stop(input) { stopped.push(input); } };
  await assert.rejects(f.revoke({ ...backend, plugin: 'foreign' }), { code: 'forbidden' });
  assert.deepEqual(await f.revoke({ ...backend, plugin: 'friends' }), {});
  assert.deepEqual(stopped, [{ runtime: f.ref.id, scope: JSON.stringify(principal), participant: f.participant }]);
  assert.equal(await f.admit(friend, principal), null);
});

test('the Core adapter rejects ACP frames larger than the runtime limit',
  { timeout: 5000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'coda-codex-isolated-frame-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const entry = new URL('../../../plugins/codex/agent/core-isolated-entry.mjs', import.meta.url);
    const child = spawn(process.execPath, [fileURLToPath(entry)], {
      signal: t.signal, env: { ...process.env, CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: 'http://127.0.0.1:1/mcp' },
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', part => { stderr += part; });
    child.stdout.resume();
    const closed = once(child, 'close');
    child.stdin.end(JSON.stringify(rpc(1, 'initialize', { protocolVersion: 1, padding: 'x'.repeat(FRAME_BYTES) })) + '\n');
    assert.equal((await closed)[0], 1);
    assert.match(stderr, /too_large/);
  });

test('the native CLI launches directly with private directories and only the network settings from the host', () => {
  const network = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy',
    'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'].map(name => [name, 'host-' + name]));
  const host = { ...network, HOME: '/host', CODEX_HOME: '/host/.codex', TMPDIR: '/host/tmp', PATH: '/host/bin',
    CODA_PLUGIN_STATE: '/host/plugin', OPENAI_API_KEY: 'host-key', CODEX_API_KEY: 'host-codex-key', CODEX_CONFIG: 'host-config', CODEX_REFRESH_TOKEN_URL_OVERRIDE: 'host-url', CODA_TOKEN: 'host-token' };
  const plan = isolatedCommand({ executable: '/native/codex', root: '/private-session',
    config: packagedConfig('/private-session/catalog.json'), host });
  assert.equal(plan.command, '/native/codex');
  assert.equal(plan.cwd, '/private-session/workspace');
  assert.equal(plan.args[0], 'app-server');
  for (const value of ['include_permissions_instructions=false', 'project_doc_max_bytes=0',
    'approval_policy="never"', 'sandbox_mode="read-only"']) assert.ok(plan.args.includes(value), value);
  assert.deepEqual(plan.env, { ...network, HOME: '/private-session/home', CODEX_HOME: '/private-session/home',
    TMPDIR: '/private-session/tmp', PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' });
});

test('the borrow launcher preserves the Node adapter environment allowlist', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'coda-codex-borrow-launch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const host = Object.fromEntries(['HOME', 'CODEX_HOME', 'OPENAI_API_KEY', 'CODA_PLUGIN_STATE', 'CODA_PLUGIN_SETTINGS',
    'CODA_MODEL_PROVIDERS', 'PATH', 'TMPDIR', 'LANG', 'LC_ALL', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS']
    .map(name => [name, 'test-' + name]));
  const unrelated = { CODA_TOKEN: 'test-token', CODEX_API_KEY: 'test-codex-key', NODE_OPTIONS: 'test-node-options' };
  const original = Object.fromEntries(Object.keys({ ...host, ...unrelated }).map(name => [name, process.env[name]]));
  const unavailable = new Error('stop after inspecting the launch');
  const stop = new AbortController();
  Object.assign(process.env, host, unrelated);
  try {
    await assert.rejects(openIsolated({ async spawn(command, args, { cwd, env }) {
      assert.equal(command, process.execPath);
      const root = await realpath(directory);
      assert.equal(args[1], root);
      assert.equal(cwd, join(root, 'workspace'));
      for (const [name, value] of Object.entries(host)) assert.equal(env[name], value, name);
      for (const name of Object.keys(unrelated)) assert.ok(!Object.hasOwn(env, name), name);
      throw unavailable;
    } }, { directory, signal: stop.signal, stop, forward: () => assert.fail('no MCP request is expected') }), unavailable);
  } finally {
    for (const [name, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('nativeCodex resolves the locked macOS and Linux packages to their native executables', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'coda-native-codex-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [platform, arch, target] of [
    ['darwin', 'arm64', 'aarch64-apple-darwin'], ['darwin', 'x64', 'x86_64-apple-darwin'],
    ['linux', 'arm64', 'aarch64-unknown-linux-musl'], ['linux', 'x64', 'x86_64-unknown-linux-musl'],
  ]) {
    const dir = join(root, platform + '-' + arch);
    await mkdir(join(dir, 'vendor', target, 'bin'), { recursive: true });
    const bin = join(dir, 'vendor', target, 'bin', 'codex');
    await writeFile(bin, '');
    assert.equal(nativeCodex(platform, arch, name => {
      assert.equal(name, `@openai/codex-${platform}-${arch}/package.json`);
      return join(dir, 'package.json');
    }), bin);
  }
  assert.throws(() => nativeCodex('linux', 'ia32'), /不支持此平台：linux-ia32/);
});

async function nativeSession(t, { catalogOverride, initialModel = 'first/test-first', notes = true, login = 'apiKey', legacy = false } = {}) {
  const updates = [], callbacks = [];
  const mcp = { tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object' } }] };
  const select = body => body.input.findLastIndex(item => item.type === 'function_call_output') < body.input.findLastIndex(item => item.role === 'user')
    ? mcp.call : undefined;
  const account = 'acct-borrowed';
  const jwt = claims => ['{"alg":"none"}', JSON.stringify(claims), 'sig'].map(part => Buffer.from(part).toString('base64url')).join('.');
  const access = jwt({ exp: Math.floor(Date.now() / 1000) + 3600,
    'https://api.openai.com/auth': { chatgpt_account_id: account, chatgpt_plan_type: 'pro', chatgpt_user_id: 'user-borrowed' } });
  const own = await fakeResponses(t, [], select, { '/backend-api/wham/accounts/check': {
    account_ordering: [account], accounts: [{ id: account, plan_type: 'pro',
      workspace_backend_origin: 'https://chatgpt.com', account_routing_override: 'NO_CONSTRAINT' }],
  } });
  const first = await fakeResponses(t, ['test-first', 'test-other'], select);
  const second = await fakeResponses(t, ['test-second'], select);
  const providers = Object.fromEntries(Object.entries({ first, second }).map(([name, { url }]) =>
    [name, { api: 'openai-responses', url }]));
  const serviceState = await mkdtemp(join(tmpdir(), 'coda-isolated-codex-services-'));
  t.after(() => rm(serviceState, { recursive: true, force: true }));
  for (const [name, provider] of Object.entries(providers)) {
    provider.keyFile = join(serviceState, name);
    await writeFile(provider.keyFile, 'key-' + name);
  }
  const home = join(serviceState, 'host-codex');
  await mkdir(home);
  await writeFile(join(home, 'config.toml'), '[[[ HOST-CONFIG-MARKER');
  await writeFile(join(home, 'models_cache.json'), JSON.stringify({ models: [{
    slug: 'gpt-6.2-sol', service_tiers: [{ id: 'ultrafast', name: 'Ultrafast', description: 'Fastest' }],
    additional_speed_tiers: ['ultrafast'], base_instructions: 'HOST-CACHE-MARKER',
  }] }));
  if (login === 'chatgpt') await writeFile(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', last_refresh: new Date().toISOString(),
    tokens: { access_token: access, id_token: jwt({ email: 'owner@example.com' }), refresh_token: 'host-refresh-token', account_id: account } }));
  if (login === 'managed') {
    const bridge = new AccountIpcServer(serviceState, {
      selected: () => ({ id: 'chosen' }),
      lease: id => {
        assert.equal(id, 'chosen');
        return { tokens: { accessToken: access, chatgptAccountId: account, chatgptPlanType: 'pro' } };
      },
    });
    await bridge.start();
    t.after(() => bridge.stop());
  }

  const loader = join(serviceState, 'loader.mjs');
  await writeFile(loader, `
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (process.env.FIXTURE_LEGACY_START && url.endsWith('/sealed-adapter.mjs')) {
        return { ...loaded, source: loaded.source.toString().replace(
          'if (resume && runtime.tools.hasManifest(params.threadId)) return runtime.tools.thread(params, true, send, restored);',
          'if (!resume || runtime.tools.hasManifest(params.threadId)) return runtime.tools.thread(params, resume, send, restored);') };
      }
      if (!url.endsWith('/isolated-config.mjs')) return loaded;
      let source = loaded.source.toString();
      const anchor = 'export const packagedConfig = catalog => ({';
      if (!source.includes(anchor)) throw new Error('missing config anchor');
      source = source.replace(anchor, anchor + ' openai_base_url: ${JSON.stringify(own.url)}, chatgpt_base_url: ${JSON.stringify(new URL(own.url).origin + '/backend-api')},');
      const override = ${JSON.stringify(catalogOverride ?? null)};
      if (override) source = source.replace('apply_patch_tool_type: null', override);
      return { ...loaded, source };
    } });
  `);
  const children = [];
  const f = await fixture(t);
  const grantScope = (await f.admit(backend, ['backend', TEST_OWNER])).scope;
  const hash = createHash('sha256').update(grantScope).digest('hex');
  const directory = join(f.coda.plugin.state, 'isolated-sessions', hash, f.participant);
  async function start(legacyStart = false) {
    const stop = new AbortController();
    const pending = new Map();
    const nativeRuntime = await openIsolated({
      frames: { read: readFrames },
      async spawn(command, args, options) {
        const child = spawn(command, ['--import', pathToFileURL(loader).href, ...args],
          { ...options, detached: true, env: {
            PATH: process.env.PATH, HOME: serviceState, CODEX_HOME: home, CODA_PLUGIN_STATE: serviceState,
            ...login === 'apiKey' && { OPENAI_API_KEY: 'borrowed-api-key' },
            ...legacyStart && { FIXTURE_LEGACY_START: '1' },
            CODEX_CONFIG: JSON.stringify({ features: { shell_tool: true }, web_search: 'live' }),
            CODA_PLUGIN_SETTINGS: JSON.stringify({ 'codex.modelProviders': ['first', 'second'],
              ...login === 'managed' && { 'codex.accountHosting': 'remote' } }),
            CODA_MODEL_PROVIDERS: JSON.stringify(providers),
          } });
        child.exited = new Promise(resolve => child.once('close', resolve));
        children.push(child);
        return child;
      },
    }, { directory, stop, signal: stop.signal,
      async forward({ server, body }) {
        const { id, method, params } = JSON.parse(body);
        callbacks.push([server, method]);
        if (id === undefined) return { status: 202, body: '' };
        let result, error;
        if (method === 'initialize')
          result = { protocolVersion: '2025-03-26', capabilities: { tools: {}, resources: {} }, serverInfo: { name: server, version: '1' } };
        else if (method === 'tools/list') result = { tools: mcp.tools };
        else if (method === 'tools/call' && params.arguments.key === 'image')
          result = { content: [{ type: 'image', mimeType: 'image/png', data: png }] };
        else if (method === 'tools/call') error = { code: -32001, message: 'note unavailable' };
        else assert.fail('unexpected forwarded method ' + method);
        return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, result, error }) };
      },
    });
    const reading = (async () => {
      for await (const message of nativeRuntime.output) {
        if (message.method === 'session/update') updates.push(message.params.update);
        else pending.get(message.id)?.resolve(message);
      }
    })().catch(error => {
      if (stop.signal.aborted) return;
      for (const waiter of pending.values()) waiter.reject(error);
    });
    let next = 0;
    const reply = async (method, params) => {
      const id = ++next, waiter = Promise.withResolvers();
      pending.set(id, waiter);
      try {
        await nativeRuntime.send(rpc(id, method, params));
        return await waiter.promise;
      } finally { pending.delete(id); }
    };
    const send = async (method, params) => {
      const answer = await reply(method, params);
      assert.ok(answer.result, JSON.stringify(answer));
      if (initialModel && ['session/new', 'session/load', 'session/resume'].includes(method)) {
        const sessionId = answer.result.sessionId ?? params.sessionId;
        await send('session/set_config_option', { sessionId, configId: 'model', value: initialModel });
      }
      return answer.result;
    };
    const run = { send, reply, reading, async stop() { stop.abort(); await nativeRuntime.done; } };
    t.after(() => run.stop());
    const initialized = await send('initialize', { protocolVersion: 1 });
    return { ...run, initialized };
  }
  let active = await start(legacy);
  f.coda.isolated = { async stop(input) {
    assert.deepEqual(input, { runtime: f.ref.id, scope: grantScope, participant: f.participant });
    await active.stop();
  } };
  const send = (method, params) => active.send(method, params);
  const restart = async () => { await active.stop(); active = await start(); };
  const session = { cwd: '/project', mcpServers: [{ name: 'injected', type: 'http', url: providers.second.url, headers: [] }],
    _meta: { coda: { friendMcpNames: notes ? ['notes', 'controller'] : [] } },
    systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'BORROWED-SYSTEM-PROMPT' }] } };
  const opened = await send('session/new', session);
  return { f, children, callbacks, reading: active.reading, session, sessionId: opened.sessionId, opened,
    send, reply: (method, params) => active.reply(method, params), initialized: active.initialized, restart, first, second, own, access, mcp, updates };
}

test('native CLI keeps reverse MCP only through new, mode, model, provider restart, resume and load, then forget leaves no process group',
  { timeout: 15_000 }, async t => {
    const version = spawnSync(nativeCodex(), ['--version'], { encoding: 'utf8' });
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout.trim(), 'codex-cli 0.172.0');
    t.diagnostic(version.stdout.trim());
    const { f, children, callbacks, reading, session, sessionId, send, own, first, second } = await nativeSession(t, { initialModel: null });
    const prompt = async (phase, kind = 'own', model = 'gpt-6.2-sol') => {
      const starts = { own: own.requests.length, first: first.requests.length, second: second.requests.length };
      const result = await send('session/prompt', { sessionId, prompt: [{ type: 'text', text: phase }] });
      assert.equal(result.stopReason, 'end_turn');
      for (const [name, capture] of Object.entries({ own, first, second })) {
        const requests = capture.requests.slice(starts[name]);
        assert.equal(requests.length, name === kind ? 1 : 0, phase + ' on ' + name);
        if (name !== kind) continue;
        captureEvidence(t, phase, requests);
        assertNativeMcpTools(requests, NOTES);
        assert.equal(requests[0].body.model, model);
        assert.ok(!JSON.stringify(requests[0].body).includes('<permissions instructions>'), phase);
        assert.equal(requests[0].authorization, kind === 'own' ? 'Bearer borrowed-api-key' : 'Bearer key-' + kind);
      }
    };
    await prompt('session/new');
    await send('session/set_mode', { sessionId, modeId: 'agent-full-access' });
    await prompt('session/set_mode');
    await send('session/set_config_option', { sessionId, configId: 'collaboration_mode', value: 'plan' });
    await prompt('collaboration_mode: plan');
    await send('session/set_config_option', { sessionId, configId: 'collaboration_mode', value: 'default' });
    await send('session/set_config_option', { sessionId, configId: 'model', value: 'first/test-first' });
    await prompt('providers.mjs: select first', 'first', 'test-first');
    await send('session/set_config_option', { sessionId, configId: 'model', value: 'first/test-other' });
    await prompt('model: change on same provider', 'first', 'test-other');
    await send('session/set_config_option', { sessionId, configId: 'model', value: 'second/test-second' });
    await prompt('providers.mjs: switch to second', 'second', 'test-second');
    await send('session/set_config_option', { sessionId, configId: 'model', value: 'gpt-6.2-sol' });
    await prompt('providers.mjs: switch back');
    for (const method of ['session/resume', 'session/load']) {
      await send('session/close', { sessionId });
      await send(method, { ...session, sessionId });
      await prompt(method);
    }
    assert.ok(callbacks.some(([server, method]) => server === 'notes' && method === 'tools/list'));
    assert.ok(callbacks.every(([server]) => server === 'notes'));
    assert.equal(children.length, 1);
    const [{ pid, spawnargs }] = children;
    const root = spawnargs.at(-2);
    const catalog = (await readdir(root)).find(name => name.startsWith('model-catalog-'));
    assert.ok(JSON.parse(await readFile(join(root, catalog))).models.every(m => m.shell_type === 'disabled' && m.apply_patch_tool_type === null));
    const processes = spawnSync('/bin/ps', ['-axo', 'pgid=,command='], { encoding: 'utf8' });
    assert.equal(processes.status, 0);
    assert.ok(processes.stdout.split('\n').some(line => line.trim().startsWith(pid + ' ') && line.includes('/bin/codex app-server')));
    for (let call = 0; call < 2; call++)
      assert.deepEqual(await f.mock.call(f.ref, 'forget', { participant: f.participant }, { caller: { ...backend, plugin: 'coda' } }), {});
    await reading;
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    await assert.rejects(readFile(join(root, catalog)), { code: 'ENOENT' });
  });

test('borrowed ACP forwards native system instructions on new and cold load, and exposes the bundled effort and cached speed',
  { timeout: 15_000 }, async t => {
    const { initialized, opened, session, sessionId, send, own, restart, children } =
      await nativeSession(t, { notes: false, initialModel: null });
    assert.deepEqual(initialized.agentCapabilities.sessionCapabilities.systemPrompt, {});
    assert.deepEqual(Object.keys(initialized.agentCapabilities.sessionCapabilities).sort(), ['close', 'list', 'resume', 'systemPrompt']);
    assert.deepEqual(initialized._meta.steering, { supported: true });
    assert.deepEqual(initialized.agentCapabilities._meta.coda.waits, {});
    assert.deepEqual(opened.configOptions.find(option => option.id === 'reasoning_effort').options.map(each => each.value),
      ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    assert.ok(opened.configOptions.find(option => option.id === 'service-tier').options.some(each => each.value === 'ultrafast'));
    await send('session/set_config_option', { sessionId, configId: 'service-tier', value: 'ultrafast' });
    const steer = await send('_session/steering', { sessionId, prompt: [{ type: 'text', text: 'steer' }] });
    assert.equal(steer.outcome, 'promptRequired');
    assert.equal(own.requests.length, 0);

    async function prompt(marker) {
      await send('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'User message' }] });
      const request = own.requests.at(-1), body = request.body;
      assertNativeMcpTools([request], []);
      assert.equal(body.input.filter(item => item.role === 'developer' && JSON.stringify(item.content).includes(marker)).length, 1, marker);
      assert.ok(body.input.filter(item => item.role === 'user').every(item => !JSON.stringify(item).includes('BORROWED-')));
      assert.doesNotMatch(JSON.stringify(body), /<permissions instructions>|HOST-(CONFIG|CACHE)-MARKER/);
      assert.equal(request.authorization, 'Bearer borrowed-api-key');
      return body;
    }
    assert.equal((await prompt('BORROWED-SYSTEM-PROMPT')).service_tier, 'ultrafast');
    const changed = { ...session, systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'BORROWED-COLD-PROMPT' }] } };
    for (const [method, params, marker] of [
      ['session/load', session, 'BORROWED-SYSTEM-PROMPT'],
      ['session/resume', session, 'BORROWED-SYSTEM-PROMPT'],
      ['session/load', changed, 'BORROWED-COLD-PROMPT'],
      ['session/resume', changed, 'BORROWED-COLD-PROMPT'],
    ]) {
      await restart();
      await send(method, { ...params, sessionId });
      await prompt(marker);
    }
    const root = children[0].spawnargs.at(-2);
    await restart();
    await rm(join(root, `developer-instructions-${sessionId}.sha256`));
    await send('session/load', { ...session, sessionId, systemPrompt: { mode: 'append',
      content: [{ type: 'text', text: 'BORROWED-LEGACY-PROMPT' }] } });
    await prompt('BORROWED-LEGACY-PROMPT');
    await assert.rejects(readFile(join(root, 'home', 'auth.json')), { code: 'ENOENT' });
  });

for (const login of ['chatgpt', 'managed']) {
  test(`borrowed Codex signs in to its own model endpoint with the ${login} account`, { timeout: 15_000 }, async t => {
    const { sessionId, send, own, access, first, second } = await nativeSession(t, { login, initialModel: null });
    await send('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Use the signed-in account' }] });
    const requests = own.requests.filter(request => request.path === '/v1/responses');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].authorization, 'Bearer ' + access);
    assertNativeMcpTools(requests, NOTES);
    assert.equal(first.requests.length + second.requests.length, 0);
  });
}

test('borrowed Codex can use a model service signed out and classifies the missing login on switching back',
  { timeout: 15_000 }, async t => {
    const { send, reply, session, sessionId, first, own, restart } = await nativeSession(t, { login: null });
    const prompt = { sessionId, prompt: [{ type: 'text', text: 'Use this model' }] };
    await send('session/prompt', prompt);
    assert.equal(first.requests.at(-1).authorization, 'Bearer key-first');
    await send('session/set_config_option', { sessionId, configId: 'model', value: 'gpt-6.2-sol' });
    const { error } = await reply('session/prompt', prompt);
    assert.equal(error.code, -32000);
    assert.deepEqual(error.data?._meta?.coda?.failure, { kind: 'auth_required', login: 'Codex 账号' });
    assert.equal(own.requests.length, 0);
    await restart();
    await send('session/load', { ...session, sessionId });
    await send('session/prompt', prompt);
    assert.equal(first.requests.length, 2);
  });

test('borrowed Codex resumes a historical dynamicTools transcript under the shared entry', { timeout: 15_000 }, async t => {
  const { send, session, sessionId, first, mcp, restart, updates } = await nativeSession(t, { legacy: true });
  const prompt = text => send('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
  await prompt('Write a historical transcript');
  await restart();
  await send('session/load', { ...session, sessionId });
  mcp.call = { name: 'echo', namespace: 'coda_notes', arguments: { key: 'image' } };
  await prompt('Call the historical tool');
  assertModelTools(first.requests, ['namespace:coda_notes', 'coda_notes.echo']);
  assert.ok(updates.some(update => update.sessionUpdate === 'tool_call_update' && JSON.stringify(update.rawOutput ?? {}).includes(png)));
});

test('native HTTP MCP refreshes changed tools and granted services on hot and cold recovery', { timeout: 15_000 }, async t => {
  const { send, session, sessionId, first, mcp, children, restart } = await nativeSession(t);
  const prompt = async text => {
    await send('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    return first.requests.at(-1);
  };
  mcp.tools.push({ name: 'obsolete', inputSchema: { type: 'object' } });
  assertNativeMcpTools([await prompt('before changes')], [...NOTES, 'mcp__notes.obsolete']);
  await assert.rejects(readFile(join(children[0].spawnargs.at(-2), 'tool-manifests', sessionId + '.json')), { code: 'ENOENT' });

  for (const [open, version, server] of [['session/load', 'hot', 'notes'], ['session/resume', 'cold', 'reports']]) {
    const inputSchema = { type: 'object', properties: { [version]: { type: 'string' } }, required: [version] };
    mcp.tools = [{ name: 'echo', description: 'Echo revised ' + version, inputSchema }, { name: version, description: 'New tool', inputSchema }];
    if (version === 'cold') await restart();
    await send(open, { ...session, sessionId, _meta: { coda: { friendMcpNames: [server, 'controller'] } } });
    const request = await prompt(version);
    assertNativeMcpTools([request], ['namespace:mcp__' + server, 'mcp__' + server + '.echo', 'mcp__' + server + '.' + version]);
    const tool = request.body.tools.find(each => each.name === 'mcp__' + server).tools.find(each => each.name === 'echo');
    assert.equal(tool.description, 'Echo revised ' + version);
    assert.deepEqual(tool.parameters.required, [version]);
  }

  await send('session/resume', { ...session, sessionId });
  const request = await prompt('change grant while loaded');
  assertNativeMcpTools([request], [...NOTES, 'mcp__notes.cold']);
});

test('native HTTP MCP preserves ACP tool details and forwards PNG output after provider replacement', { timeout: 15_000 }, async t => {
  const { send, sessionId, second, mcp, updates } = await nativeSession(t);
  await send('session/set_config_option', { sessionId, configId: 'model', value: 'second/test-second' });
  for (const key of ['image', 'failure']) {
    mcp.call = { name: 'echo', namespace: 'mcp__notes', arguments: { key } };
    const from = updates.length, start = second.requests.length;
    await send('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'call ' + key }] });
    const requests = second.requests.slice(start);
    assert.equal(requests.length, 2);
    assertNativeMcpTools(requests, NOTES);
    const terminal = updates.slice(from).find(update => update.sessionUpdate === 'tool_call_update' && update.rawOutput);
    assert.deepEqual(terminal?.rawInput, { server: 'notes', tool: 'echo', arguments: { key } });
    if (key === 'image') {
      assert.equal(terminal.status, 'completed');
      assert.deepEqual(terminal.rawOutput.result.content, [{ type: 'image', mimeType: 'image/png', data: png }]);
      assert.ok(requests[1].body.input.some(item => item.type === 'function_call_output'
        && item.output.some(part => part.type === 'input_image' && part.image_url === 'data:image/png;base64,' + png)));
    } else {
      assert.equal(terminal.status, 'failed');
      assert.match(terminal.rawOutput.error.message, /note unavailable/);
    }
  }
});

test('the borrowed MCP router keeps native resource calls from reaching the named service', { timeout: 15_000 }, async t => {
  const { send, sessionId, first, mcp, callbacks } = await nativeSession(t);
  for (const [name, argumentsValue, expected] of [
    ['list_mcp_resources', {}, /"resources":\s*\[\]/],
    ['list_mcp_resource_templates', {}, /"resourceTemplates":\s*\[\]/],
    ['read_mcp_resource', { server: 'notes', uri: 'notes://private' }, /隔离 MCP 只提供工具/],
  ]) {
    mcp.call = { name, arguments: argumentsValue };
    await send('session/prompt', { sessionId, prompt: [{ type: 'text', text: name }] });
    const output = first.requests.at(-1).body.input.findLast(item => item.type === 'function_call_output');
    assert.match(output.output, expected);
  }
  assert.ok(callbacks.every(([, method]) => !method.startsWith('resources/')));
});

test('native CLI hands ACP image blocks to the model as ordered input_image data URLs',
  { timeout: 15_000 }, async t => {
    const jpeg = '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A7iiiiv8AQA+XP//Z';
    const { sessionId, send, first } = await nativeSession(t);
    const result = await send('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Describe the images' },
      { type: 'image', mimeType: 'image/png', data: png }, { type: 'image', mimeType: 'image/jpeg', data: jpeg }] });
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(first.requests.length, 1);
    captureEvidence(t, 'image prompt', first.requests);
    assertNativeMcpTools(first.requests, NOTES);
    const user = first.requests[0].body.input.filter(item => item.role === 'user' && item.content.some(part => part.text === 'Describe the images'));
    assert.equal(user.length, 1);
    assert.deepEqual(user[0].content.filter(part => part.type === 'input_image').map(part => part.image_url),
      ['data:image/png;base64,' + png, 'data:image/jpeg;base64,' + jpeg]);
  });

for (const [layout, override, leakage] of [
  ['top-level', "apply_patch_tool_type: 'freeform'", /unexpected custom:apply_patch at tools\[\d+\]/],
  ['nested', "apply_patch_tool_type: 'freeform', use_responses_lite: true", /unexpected custom:apply_patch at input\[\d+\]\.tools\[/],
]) {
  test(`native CLI leakage control catches apply_patch in ${layout} declarations`,
    { timeout: 15_000 }, async t => {
      const { sessionId, send, first } = await nativeSession(t, { catalogOverride: override });
      const result = await send('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Leakage control' }] });
      assert.equal(result.stopReason, 'end_turn');
      assert.equal(first.requests.length, 1);
      captureEvidence(t, 'apply_patch enabled: ' + layout, first.requests);
      const expected = NOTES;
      assert.throws(() => assertNativeMcpTools(first.requests, expected), { name: 'AssertionError', message: leakage });
      if (layout === 'nested') {
        // A nonempty top-level list must not mask either nested declaration field.
        const [{ path, body }] = first.requests;
        const { tools } = body.input.find(item => item.type === 'additional_tools');
        const notes = tools.find(tool => tool.name === 'mcp__notes');
        const functions = tools.find(tool => tool.name === 'functions');
        for (const key of ['tools', 'additional_tools']) {
          const mixed = { ...body, tools: [notes], input: [{ type: 'additional_tools', [key]: [functions] }] };
          assert.throws(() => assertModelTools([{ path, body: mixed }], [...expected, 'namespace:functions']),
            new RegExp('unexpected custom:apply_patch at input\\[0\\]\\.' + key + '\\['));
        }
      }
    });
}

const coreSource = process.env.CODA_CORE_57_SRC;
test('Core 57 signs quota denials and lookups, deduplicates by provider and execution, and only sends accepted prompts',
  { skip: !coreSource && 'set CODA_CORE_57_SRC to the pinned Core source directory' }, async t => {
    const load = file => import(pathToFileURL(join(coreSource, file)).href);
    const { RuntimeExecutions, executionHash, readExecutionFrame } = await load('components/session-config/runtime-executions.mjs');
    const { generateIdentity } = await load('domain/accord.mjs');
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE runtime_executions (
        provider_id TEXT, execution_id TEXT, authorization_id TEXT, target_id TEXT, caller TEXT,
        participant_id TEXT, turn_id TEXT, prompt_hash TEXT, started_at INTEGER, ended_at INTEGER, state TEXT,
        usage_json TEXT, route_json TEXT, PRIMARY KEY (provider_id, execution_id)
      )`);
    const store = {
      run: (sql, ...args) => db.prepare(sql).run(...args),
      one(sql, ...args) {
        const row = db.prepare(sql).get(...args);
        return row && Object.fromEntries(Object.entries(row).map(([key, value]) => [
          key.replace(/_json$/, '').replace(/_([a-z])/g, (_, next) => next.toUpperCase()),
          key.endsWith('_json') ? JSON.parse(value) : value,
        ]));
      },
      tx(work) {
        db.exec('BEGIN');
        try { const result = work(); db.exec('COMMIT'); return result; }
        catch (error) { db.exec('ROLLBACK'); throw error; }
      },
    };
    const received = [];
    const f = await fixture(t);
    let outputFrames;
    const adapter = new ReadableStream({ start(output) {
      outputFrames = output;
      output.enqueue({ ready: true });
    } });
    const controller = new AbortController(), { signal } = controller;
    t.after(() => controller.abort());
    const identity = generateIdentity();
    const core = new RuntimeExecutions({ store, identity: () => identity, now: () => 50,
      grant: (held, caller, serialized, participant, authorizationId) => f.admit(caller, JSON.parse(serialized), authorizationId, participant) });
    const stream = (name, input, frame, caller = friend) => core.stream(f.ref, name, {
      input, caller, signal, ...(frame && { body: writeFrames([frame]) }),
    }, async ({ body }) => {
      if (name === 'runtime-out') return new Response(writeFrames(adapter));
      for await (const { acp } of readFrames(body)) {
        received.push(acp.id);
        outputFrames.enqueue({ acp: { jsonrpc: '2.0', id: acp.id, result: { stopReason: 'end_turn' } } });
      }
      return new Response(null, { status: 204 });
    });
    const output = await stream('runtime-out', { participant: f.participant, connection: f.connection });
    const frames = readFrames(output.body);
    assert.deepEqual((await frames.next()).value, { ready: true });
    const turn = () => ({
      acp: rpc(randomUUID(), 'session/prompt', { sessionId: randomUUID(), prompt: [] }), execution: { turnId: randomUUID() },
    });
    const send = frame => stream('runtime-in', { connection: f.connection }, frame);
    const first = turn(), second = turn();
    assert.equal((await send(first)).status, 204);
    const accepted = (await frames.next()).value;
    assert.equal(accepted.execution.fact.state, 'completed');
    assert.equal(accepted.acp.id, first.acp.id);
    const retry = await send(first);
    assert.equal(retry.status, 200);
    assert.equal((await readExecutionFrame(retry.body)).fact.state, 'completed');
    const denied = await send(second);
    assert.equal(denied.status, 200);
    const receipt = await readExecutionFrame(denied.body);
    const binding = { executionId: second.acp.id, participantId: f.participant, turnId: second.execution.turnId, promptHash: executionHash(second.acp) };
    const route = { providerId: f.ref.id, providerAuthor: identity.author, principal: JSON.stringify(principal) };
    assert.equal(core.accept(route, binding, receipt).state, 'not_started');
    assert.deepEqual(received, [first.acp.id]);
    const { participantId: participant, executionId, turnId, promptHash } = binding;
    const lookup = await stream('runtime-result', { participant, executionId }, { turnId, promptHash });
    assert.equal(core.accept(route, binding, await readExecutionFrame(lookup.body)).state, 'not_started');
    await assert.rejects(stream('runtime-result', { participant, executionId }, { turnId, promptHash }, backend), { code: 'not_found' });
    assert.equal((await core.query(f.ref.id, executionId)).state, 'not_started');
    const otherId = randomUUID();
    assert.equal(core.reserve(otherId, binding, JSON.stringify(principal), grant).opened, true);
    assert.equal((await core.query(otherId, executionId)).state, 'running');
    await frames.return();
  });

test('dynamic tool dispatch only forwards negotiated calls and rejects stale resumed schemas', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coda-isolated-tool-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let advertised = ['echo'], nextPage, failure;
  let arrived;
  const invoked = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') return res.end('["notes"]');
    assert.equal(req.url, '/notes');
    const { id, method, params } = JSON.parse(await new Response(req).text());
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    if (method === 'tools/call') {
      invoked.push(params.name);
      if (failure === 'http') return res.writeHead(502).end();
      if (failure === 'disconnect') return res.destroy();
      if (failure === 'rpc') return res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32001, message: 'note unavailable' } }));
      if (failure === 'wait') { arrived.resolve(); return; }
    }
    const result = method === 'initialize' ? { protocolVersion: '2025-03-26' } : method === 'tools/list'
      ? { tools: (params.cursor ? nextPage : advertised).map(name => ({ name, inputSchema: { type: 'object' } })),
        nextCursor: !params.cursor && nextPage ? 'next' : undefined }
      : { content: [{ type: 'text', text: params.arguments.text }] };
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const tools = reverseTools(root, 'http://127.0.0.1:' + server.address().port + '/'), threadId = randomUUID();
  const request = async params => {
    assert.deepEqual(params.dynamicTools[0].tools.map(({ name }) => name), ['echo']);
    return { thread: { id: threadId } };
  };
  await tools.thread({}, false, request);
  const token = { onCancellationRequested: () => ({ dispose() {} }) };
  const call = { threadId, namespace: 'coda_notes', tool: 'echo', arguments: { text: 'hello' } };
  assert.deepEqual(await tools.call(call, token), { success: true, contentItems: [{ type: 'inputText', text: 'hello' }] });
  assert.equal((await tools.call({ ...call, tool: 'shell' }, token)).success, false);
  assert.deepEqual(invoked, ['echo']);
  const resume = () => tools.thread({ threadId }, true, () => assert.fail('invalid transcript reopened'));
  for (const [name, message] of [
    ['mcp', /"mcp".*保留/], ['mcp__private', /"mcp__private".*保留/],
    ['bad.name', /"bad.name".*名称无效/], ['x'.repeat(129), /名称无效/],
  ]) {
    advertised = [name];
    await assert.rejects(resume(), message);
  }
  advertised = ['echo'];
  nextPage = ['echo'];
  await assert.rejects(resume(), /"echo".*重名/);
  nextPage = undefined;
  advertised = ['new-tool'];
  await assert.rejects(resume(), /工具列表已变更/);

  const failed = async (kind, message, cancellation = token) => {
    failure = kind;
    const result = await tools.call(call, cancellation);
    assert.equal(result.success, false);
    assert.match(result.contentItems[0].text, message);
  };
  await failed('disconnect', /HTTP 传输失败.*notes tools\/call/);
  await failed('http', /HTTP 502.*notes tools\/call/);
  await failed('rpc', /JSON-RPC 错误 -32001：note unavailable/);
  let cancel;
  arrived = Promise.withResolvers();
  const cancelled = failed('wait', /工具调用已取消/, { onCancellationRequested(fn) { cancel = fn; return { dispose() {} }; } });
  await arrived.promise;
  cancel();
  await cancelled;

  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', ms => timeout(ms === 900_000 ? 20 : ms));
  arrived = Promise.withResolvers();
  await failed('wait', /工具调用超时/);
});

test('a resumed isolated session accepts new workspace tools and optional parameters but nothing revoked or narrowed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coda-isolated-tool-growth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
  const old = [
    { name: 'workspace__read_file', description: 'Read', inputSchema: schema({ path: { type: 'string' } }, ['path']) },
    { name: 'workspace__bash', description: 'Run', inputSchema: schema({ command: { type: 'string' } }, ['command']) },
    { name: 'echo', description: 'Echo', inputSchema: schema({ text: { type: 'string' } }, ['text']) },
  ];
  let listed = old;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') return res.end('["workspace"]');
    const { id, method } = JSON.parse(await new Response(req).text());
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: listed } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const tools = reverseTools(root, 'http://127.0.0.1:' + server.address().port + '/'), threadId = randomUUID();
  await tools.thread({}, false, async () => ({ thread: { id: threadId } }));
  const resume = () => tools.thread({ threadId }, true, async () => ({ thread: { id: threadId } }));
  const edit = (name, change) => old.map(tool => tool.name === name ? change(tool) : tool);
  const withSchema = (name, change) => edit(name, tool => ({ ...tool, inputSchema: change(tool.inputSchema) }));

  listed = old;
  await resume();
  listed = [...old, { name: 'workspace__bash_output', description: 'Output', inputSchema: schema({ id: { type: 'string' } }, ['id']) },
    { name: 'workspace__bash_stop', description: 'Stop', inputSchema: schema({ id: { type: 'string' } }, ['id']) }];
  await resume();
  listed = withSchema('workspace__bash', input => ({ ...input, properties: { ...input.properties,
    description: { type: 'string' }, timeout: { type: 'number' }, run_in_background: { type: 'boolean' } } }));
  await resume();
  listed = edit('workspace__bash', tool => ({ ...tool, description: 'Run, or in the background' }));
  await resume();

  const refused = async tools => { listed = tools; await assert.rejects(resume(), /工具列表已变更/); };
  await refused(old.filter(tool => tool.name !== 'workspace__bash'));
  await refused(withSchema('workspace__bash', input => ({ ...input, properties: { ...input.properties, timeout: { type: 'number' } }, required: ['command', 'timeout'] })));
  await refused(withSchema('workspace__bash', input => ({ ...input, properties: { command: { type: 'number' } } })));
  await refused(withSchema('workspace__bash', input => ({ ...input, required: [] })));
  await refused(withSchema('workspace__bash', input => ({ ...input, properties: {} })));
  await refused(withSchema('workspace__bash', input => ({ ...input, additionalProperties: true })));
  await refused(edit('echo', tool => ({ ...tool, description: 'Echo, reworded' })));
  await refused(withSchema('echo', input => ({ ...input, properties: { ...input.properties, loud: { type: 'boolean' } } })));
  await refused([...old, { name: 'other_tool', description: 'New', inputSchema: schema({}) }]);
  await refused(old.map(tool => tool.name === 'echo' ? { ...tool, name: 'workspace__echo' } : tool));
});

test('a resumed isolated session holds a named MCP service to what was saved, even for tools named like the workspace ones', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coda-isolated-named-growth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
  const report = { name: 'workspace__report', description: 'Report', inputSchema: schema({ id: { type: 'string' } }, ['id']) };
  const read = { name: 'workspace__read_file', description: 'Read', inputSchema: schema({ path: { type: 'string' } }, ['path']) };
  let services = { workspace: [read], reports: [report] };
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify(Object.keys(services)));
    const { id, method } = JSON.parse(await new Response(req).text());
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: services[req.url.slice(1)] } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const tools = reverseTools(root, 'http://127.0.0.1:' + server.address().port + '/'), threadId = randomUUID();
  await tools.thread({}, false, async () => ({ thread: { id: threadId } }));
  const resume = () => tools.thread({ threadId }, true, async () => ({ thread: { id: threadId } }));
  const refused = async next => { services = next; await assert.rejects(resume(), /工具列表已变更/); };

  await resume();
  services = { workspace: [read, { ...report, name: 'workspace__bash' }], reports: [report] };
  await resume();
  await refused({ workspace: [read], reports: [{ ...report, inputSchema: schema({ id: { type: 'string' }, note: { type: 'string' } }, ['id']) }] });
  await refused({ workspace: [read], reports: [report, { ...report, name: 'workspace__other' }] });
  await refused({ workspace: [read], reports: [report], audit: [{ ...report, name: 'workspace__audit' }] });
});

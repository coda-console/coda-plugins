import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readFrames } from '@coda-console/protocol/frames';
import { activate, deactivate, OUTDATED, readLogin, signIn } from '../../../plugins/antigravity/friend-runtime.mjs';
import { candidate, layerFixture, probe } from '../../helpers/nocturne-fixture.mjs';
import { workspaceExample } from './lend-example.mjs';
import { release } from './release.mjs';
import { locate, runLend } from '../../../plugins/antigravity/agent/lend.mjs';
import { LIMITS } from '../../../plugins/antigravity/agent/catalog.mjs';
import { createMockCoda } from '../../helpers/mock-coda.mjs';
import { AgentProcess } from '../../helpers/agent.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/antigravity/package.json', import.meta.url)));
const kind = 'antigravity/friend-runtime@1';
const fixtureToken = JSON.stringify({ token: { refresh_token: 'fixture-only' }, auth_method: 'oauth-personal' });
const runtime = 'coda/agent-runtime@1';

test('Claude and Antigravity leave runtime streams to Core and resolve grants with the authenticated subject', async () => {
  for (const id of ['claude', 'antigravity']) {
    const path = new URL(`../../../plugins/${id}/`, import.meta.url);
    const { contributes } = JSON.parse(await readFile(new URL('package.json', path)));
    assert.deepEqual(contributes.friendStreams.find(one => one.kind === runtime)?.streams, ['runtime-out', 'runtime-in', 'runtime-result']);
    const { registerRuntime } = await import(new URL('isolated-runtime.mjs', path));
    const agent = id === 'claude' ? 'claude-sdk' : id;
    // Antigravity marks the directory of a session opened by the direct route under its state.
    const state = await mkdtemp(join(tmpdir(), 'agy-grant-state-'));
    const host = createMockCoda({ plugin: { id, state } });
    const streams = [];
    const target = randomUUID(), native = randomUUID(), participant = randomUUID(), bridge = randomUUID();
    const bridgeKind = 'friends/agent-bridge@1';
    const rootAuthor = 'certified-root', machine = 'entry-machine', grant = { id: randomUUID(), from: 1, to: 10, limit: 3, totalLimit: 7 };
    const coda = { ...host.coda,
      list: async kind => kind === 'coda/agent@1'
        ? [{ local: true, id: native, plugin: 'coda', spec: { plugin: id, agent } }] : [{ local: true, id: bridge, plugin: 'friends' }],
      put: async (record, { spec }) => {
        assert.equal(record.kind, runtime);
        assert.equal(spec.nativeAgent, native);
        return { id: target, owner: 'owner' };
      },
      stream: async (kind, name, handler) => { streams.push(name); return host.coda.stream(kind, name, handler); },
      query: async (ref, name, input) => {
        assert.deepEqual(ref, { kind: bridgeKind, id: bridge });
        assert.equal(name, 'execution-grant');
        assert.equal(input.target, target);
        assert.equal(input.participant, participant);
        assert.ok(input.authorizationId === null || input.authorizationId === grant.id);
        return { subject: { kind: 'rootAuthor', key: rootAuthor }, ...grant };
      },
    };
    const dispose = await registerRuntime(coda, { agent, title: id });
    try {
      assert.deepEqual(streams, []);
      const admit = input => host.contribute(runtime, 'execution-grant', input);
      const input = { record: { kind: runtime, id: target }, principal: ['friend', rootAuthor, 'project-machine'], participant, authorizationId: null };
      const scoped = { ...grant, scope: JSON.stringify(['friend', rootAuthor, machine, target]) };
      assert.deepEqual(await admit({ ...input, caller: { friend: { rootAuthor, machine } } }), scoped);
      assert.deepEqual(await admit({ ...input, authorizationId: grant.id, caller: { delegatedFriend: { rootAuthor, machine } } }), scoped);
      assert.equal(await admit({ ...input, caller: { friend: { machine, author: rootAuthor } } }), null);
      assert.equal(await admit({ ...input, caller: { machine, rootAuthor, plugin: 'friends' } }), null);
      assert.equal(await admit({ ...input, caller: { friend: { rootAuthor: 'other', machine } } }), null);
    } finally {
      dispose();
      await host.close();
      await rm(state, { recursive: true, force: true });
    }
  }
});

test('only the Antigravity credential envelope is accepted', () => {
  assert.equal(signIn(fixtureToken), fixtureToken);
  assert.equal(signIn('go-keyring-base64:' + Buffer.from(fixtureToken).toString('base64')), fixtureToken);
  assert.equal(signIn('{"token":{"access_token":"x"}}'), null);
  assert.equal(signIn('{"auth_method":"x","token":"x"}'), null);
});

async function refused(t, missing, message) {
  t.mock.property(process, 'platform', 'darwin');
  const state = await mkdtemp(join(tmpdir(), 'agy-old-layer-'));
  const layer = await release(state, missing);
  const { descriptor } = workspaceExample();
  assert.deepEqual(descriptor.requires, ['credentials', 'workspace', 'mcp-forward', 'credential-writeback']);
  assert.equal(descriptor.credentials[0].writeback, true);
  assert.ok(descriptor.startupFiles.includes('.gemini/settings.json'));
  const result = await locate(layer, descriptor);
  assert.equal(result.supported, false);
  assert.deepEqual(result.missing, [missing]);
  const host = createMockCoda({ plugin: { id: 'antigravity', state, protocols: manifest.contributes.protocols } });
  t.after(async () => { await deactivate(); await host.close(); await rm(state, { recursive: true, force: true }); });
  bind(host.coda);
  const probeLaunch = t.mock.fn();
  await activate(host.coda, { probeLaunch });
  await probe(host, [candidate(layer)]);
  await t.waitFor(async () => {
    const { readiness } = (await host.coda.list(runtime))[0].spec;
    assert.equal(readiness.installed, false);
    assert.deepEqual(readiness.catalog, { state: 'error', reason: message });
  }, { timeout: 5000 });
  assert.equal(probeLaunch.mock.callCount(), 0);
  for (const method of ['initialize', 'session/new', 'session/load', 'session/resume']) {
    const entry = promisify(execFile)(process.execPath, ['plugins/antigravity/agent/isolated-entry.mjs'], { env: {
      ...layerFixture(layer.path, layer.sha256), CODA_ISOLATED_DIR: state, CODA_ISOLATED_MCP: 'unused',
      CODA_TOOLS: JSON.stringify({ agy: process.execPath }),
    } });
    const id = 'first';
    entry.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method }) + '\n');
    await assert.rejects(entry, error => {
      assert.equal(error.code, 1);
      assert.deepEqual(JSON.parse(error.stdout), { jsonrpc: '2.0', id, error: { code: -32603, message } });
      return true;
    });
  }
}

for (const missing of ['mcp-forward', 'credential-writeback']) {
  test(`a runner without ${missing} fails discovery and answers the first ACP request exactly once`, t =>
    refused(t, missing, `出借端 Nocturne 缺少 ${missing}（Nocturne 6ca095a，Antigravity ${manifest.version}）`));
}

test('the friend catalog reuses models across login changes but rejects a tampered Nocturne', async t => {
  t.mock.property(process, 'platform', 'darwin');
  const dir = await mkdtemp(join(tmpdir(), 'agy-friend-catalog-'));
  const layer = await release(dir);
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols } });
  t.after(async () => { await deactivate(); await host.close(); await rm(dir, { recursive: true, force: true }); });
  let login = null;
  const { coda } = host;
  const latest = async () => (await coda.list(runtime))[0].spec;
  const probeDirs = [];
  let sent = '';
  const source = join(dir, 'agy');
  await writeFile(source, 'agy');
  bind(coda, source);
  await activate(coda, { recheckLogin: async () => login, probeLaunch: async ({ descriptor }, { directory, input, output, signal, onReadiness }) => {
    assert.deepEqual(descriptor.requires, ['credentials', 'credential-writeback']);
    probeDirs.push(directory);
    onReadiness({ installed: true, credentials: { state: 'ready' } });
    const child = spawn(process.execPath, [FIXTURE, 'acp'], { env: { HOME: directory } });
    input.on('data', chunk => { sent += chunk; });
    input.pipe(child.stdin);
    child.stdout.pipe(output);
    signal.addEventListener('abort', () => child.stdin.end());
    await once(child, 'close');
  } });
  const catalog = await probe(host, [candidate(layer)]);
  assert.equal(existsSync(probeDirs[0]), false);
  // A directory the guest has: Nocturne makes its TMPDIR there.
  assert.match(sent, /"cwd":"\/workspace\/view\/home\/\.tmp"/);
  assert.deepEqual(catalog.readiness, { installed: true, published: true, credentials: { state: 'ready' }, catalog: { state: 'ready' } });
  assert.equal(catalog.defaultModel, 'm');
  assert.deepEqual(catalog.models.map(({ id, efforts }) => [id, efforts.map(effort => effort.id)]), [
    ['m', ['low', 'medium', 'high']], ['xh', ['low', 'medium', 'high', 'xhigh']], ['none', []],
  ]);
  await new Promise(resolve => setImmediate(resolve));
  // A resource change after logout is only a hint. The read-only login check decides.
  await coda.put({ kind: 'coda/resource@1', key: 'account' }, { spec: { type: 'account', resources: [] } });
  await t.waitFor(async () => assert.equal((await latest()).readiness.credentials.state, 'missing'));
  login = fixtureToken;
  await coda.put({ kind: 'coda/resource@1', key: 'account' }, { spec: { type: 'account', resources: [{}] } });
  await t.waitFor(async () => assert.equal((await latest()).readiness.credentials.state, 'ready'));
  assert.deepEqual((await latest()).models, catalog.models);
  assert.equal(probeDirs.length, 1);
  await writeFile(source, 'updated agy');
  await probe(host, [candidate(layer)]);
  assert.equal(probeDirs.length, 2);
  await writeFile(join(dir, 'nocturne'), 'NOCTURNE');
  const invalid = await probe(host, [candidate(layer)]);
  assert.equal(invalid.readiness.installed, false);
  assert.equal(invalid.readiness.catalog.state, 'error');
  assert.match(invalid.readiness.catalog.reason, /Nocturne 制品摘要不符/);
  assert.deepEqual(invalid.models, []);
  assert.equal(probeDirs.length, 2);
  const missing = await probe(host, []);
  assert.equal(missing.readiness.installed, false);
  assert.match(missing.readiness.catalog.reason, /未安装/);
  assert.equal(missing.capabilities.isolation, 'os-sandbox');
  const disabled = { ...candidate(layer), status: { enabled: false, state: 'ready' } };
  assert.match((await probe(host, [disabled])).readiness.catalog.reason, /未放行/);
  disabled.status.state = 'needs-setup';
  assert.match((await probe(host, [disabled])).readiness.catalog.reason, /待初始化/);
  assert.equal(existsSync(probeDirs[0]), false);
});

const FIXTURE = fileURLToPath(new URL('fixture.mjs', import.meta.url));

test('a borrowed prompt ending in a colon is delivered once, with the runner diagnostics', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-borrowed-prompt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const text = '请拍板议题 2 的方向：';
  const turn = { updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }] };
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  const layer = await release(dir, undefined, [
    'echo \'{"jsonrpc":"2.0","method":"state","params":{"phase":"running"}}\' >&4',
    `export FAKE_AGY_TURN=${quote(JSON.stringify(turn))}`,
    `exec ${quote(process.execPath)} ${quote(FIXTURE)} acp`,
  ].join('\n'));
  const messages = [];
  const child = new AgentProcess({ command: manifest.contributes.agents[0].isolated.command, cwd: dir,
    env: { ...layerFixture(layer.path, layer.sha256), HOME: dir, CODA_ISOLATED_DIR: dir, CODA_ISOLATED_MCP: 'unused',
      CODA_NODE: process.execPath, CODA_PLUGIN_PATH: fileURLToPath(new URL('../../../plugins/antigravity/', import.meta.url)),
      CODA_TOOLS: JSON.stringify({ agy: process.execPath }) }, onMessage: message => messages.push(message) });
  t.after(async () => { await child.terminate(1500); child.kill(); });
  const request = async (method, params) => (await child.request(method, params, { timeout: 5000 })).result;
  await request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const { sessionId } = await request('session/new', { cwd: '/work', mcpServers: [] });
  const params = { sessionId, prompt: [{ type: 'text', text: 'go' }] };
  const result = await request('session/prompt', params);
  assert.equal(result.stopReason, 'end_turn');
  assert.deepEqual(result.received, params);
  assert.deepEqual(messages.map(m => m.params.update.content.text), [text]);
  assert.equal(result._meta.coda.runtimeDiagnostics.runnerVersion, '6ca095a');
});

function bind(coda, agy = process.execPath) {
  coda.spawn = (command, args) => {
    const child = spawn(command, args, { env: { CODA_TOOLS: JSON.stringify({ agy }) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.exited = once(child, 'close').then(([code, signal]) => ({ code, signal }));
    return child;
  };
}

for (const [installed, reason] of [[false, 'Nocturne 需要 Apple 芯片、macOS 26 以上'], [true, '出借机 Antigravity 模型目录探测失败']])
test(`catalog refuses a failed probe without local details: ${reason}`, async t => {
  t.mock.property(process, 'platform', 'darwin');
  const state = await mkdtemp(join(tmpdir(), 'agy-friend-binding-'));
  const host = createMockCoda({ plugin: { id: 'antigravity', state, protocols: manifest.contributes.protocols } });
  t.after(async () => { await deactivate(); await host.close(); await rm(state, { recursive: true, force: true }); });
  const { coda } = host;
  bind(coda);
  const layer = await release(state);
  await activate(coda, { probeLaunch: async ({ descriptor }, { onReadiness }) => {
    assert.equal(descriptor.harness.source, process.execPath);
    onReadiness({ installed, credentials: { state: 'error' }, catalog: installed ? { state: 'probing' } : { state: 'error', reason } });
  } });
  const { readiness } = await probe(host, [candidate(layer)]);
  assert.deepEqual(readiness, { installed: false, published: true, credentials: { state: 'error' }, catalog: { state: 'error', reason } });
});

// A friend runtime whose probes are contributed as Core does, with what each contribution answers.
async function lender(t, probeLaunch, run) {
  t.mock.property(process, 'platform', 'darwin');
  const dir = await mkdtemp(join(tmpdir(), 'agy-friend-retry-'));
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols } });
  t.after(async () => { await deactivate(); await host.close(); await rm(dir, { recursive: true, force: true }); });
  const layer = await release(dir, undefined, run);
  const source = join(dir, 'agy');
  await writeFile(source, 'agy');
  bind(host.coda, source);
  await activate(host.coda, { probeLaunch, recheckLogin: async () => fixtureToken });
  const latest = async () => (await host.coda.list(runtime))[0];
  const { id } = await latest();
  const contribute = candidates => host.contribute(runtime, 'sandbox-catalog', { record: { kind: runtime, id }, candidates });
  return { dir, host, layer, contribute, spec: async () => (await latest()).spec };
}

// As runLend reports a guest that started with its login.
const loggedIn = { installed: true, published: true, credentials: { state: 'ready' }, catalog: { state: 'probing' } };
const unreachable = '出借机 Antigravity 模型目录探测失败';
const aborted = async signal => {
  // AbortSignal.timeout does not keep the process alive by itself.
  const alive = setInterval(() => {}, 1000);
  try { if (!signal.aborted) await once(signal, 'abort'); } finally { clearInterval(alive); }
};
async function healthy({ directory, input, output, signal }) {
  const child = spawn(process.execPath, [FIXTURE, 'acp'], { env: { HOME: directory } });
  input.pipe(child.stdin);
  child.stdout.pipe(output);
  signal.addEventListener('abort', () => child.stdin.end());
  await once(child, 'close');
}
// Answers each ACP request of the probe with what `results` has for its method.
const answering = results => async ({ input, output, signal }) => {
  input.on('data', chunk => {
    const { id, method } = JSON.parse(chunk);
    output.write(JSON.stringify({ jsonrpc: '2.0', id, ...results[method] }) + '\n');
  });
  await aborted(signal);
};

for (const [name, broken] of [
  ['the ACP stream ends early', () => {}],
  ['an ACP request fails', answering({ initialize: { error: { code: -32603, message: 'network is unreachable' } } })],
  ['discovery times out', ({ signal }) => aborted(signal)],
  // What the runner answers open requests with as it ends on its own: no `reason`, as the guest had started.
  ['the guest exits midway', answering({ initialize: { error: { code: -32603, message: 'agy 在 Nocturne 内以 1 退出',
    data: { nocturne: { exit: 1, signal: null } } } } })],
]) test(`a transient catalog failure asks Core to probe again: ${name}`, async t => {
  let guest = broken;
  const { layer, contribute, spec } = await lender(t, async (_, run) => { run.onReadiness(loggedIn); await guest(run); });
  if (name === 'discovery times out') t.mock.property(LIMITS, 'collect', 100);
  assert.deepEqual(await contribute([candidate(layer)]), { retry: true });
  const failed = await spec();
  assert.deepEqual(failed.readiness,
    { installed: false, published: true, credentials: { state: 'ready' }, catalog: { state: 'error', reason: unreachable } });
  assert.deepEqual(failed.models, []);
  t.mock.restoreAll();
  t.mock.property(process, 'platform', 'darwin');
  guest = healthy;
  assert.equal(await contribute([candidate(layer)]), undefined);
  const recovered = await spec();
  assert.equal(recovered.readiness.catalog.state, 'ready');
  assert.deepEqual(recovered.models.map(model => model.id), ['m', 'xh', 'none']);
});

test('a deterministic catalog failure does not ask Core to probe again', async t => {
  let report = loggedIn, guest = () => assert.fail('the guest must not start');
  const probeLaunch = t.mock.fn(async (_, run) => { run.onReadiness(report); await guest(run); });
  const { dir, host, layer, contribute, spec } = await lender(t, probeLaunch);
  const good = candidate(layer);
  const refusedWith = async (candidates, reason) => {
    assert.equal(await contribute(candidates), undefined, String(reason));
    const { readiness, models } = await spec();
    assert.equal(readiness.installed, false);
    assert.equal(readiness.catalog.state, 'error');
    assert.match(readiness.catalog.reason, reason);
    assert.deepEqual(models, []);
  };
  await refusedWith([], /未安装 Nocturne/);
  await refusedWith([{ ...good, status: { enabled: false, state: 'ready' } }], /未放行/);
  await refusedWith([{ ...good, status: { enabled: true, state: 'needs-setup' } }], /待初始化/);
  await refusedWith([{ ...good, status: { enabled: true, state: 'unavailable', reasonCode: 'platform-unsupported' } }], /平台不符/);
  await refusedWith([{ ...good, spec: { ...good.spec, interface: 'lend@2' } }], /版本不匹配/);
  await refusedWith([{ ...good, resolved: { ...good.resolved, manifestSha256: '0'.repeat(64) } }], /清单摘要不符/);
  await mkdir(join(dir, 'old'));
  await refusedWith([candidate(await release(join(dir, 'old'), 'mcp-forward'))], /缺少 mcp-forward/);
  bind(host.coda, '');
  await refusedWith([good], /没有可用的 Antigravity/);
  bind(host.coda, join(dir, 'absent'));
  await refusedWith([good], /无法核对出借机的 Antigravity/);
  // Asking for the binding itself fails.
  host.coda.spawn = () => {
    const child = spawn(process.execPath, ['-e', 'process.exit(1)'], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.exited = once(child, 'close').then(([code, signal]) => ({ code, signal }));
    return child;
  };
  await refusedWith([good], /模型目录探测失败/);
  assert.equal(probeLaunch.mock.callCount(), 0);
  bind(host.coda, join(dir, 'agy'));
  report = { installed: false, credentials: { state: 'error' }, catalog: { state: 'error', reason: '出借运行器启动失败' } };
  guest = () => {};
  await refusedWith([good], /出借运行器启动失败/);
  // agy answers, with a configuration that is not what the catalog is read from.
  report = loggedIn;
  guest = answering({ initialize: { result: { agentCapabilities: {} } }, 'session/new': { result: { sessionId: 's' } } });
  await refusedWith([good], /模型目录探测失败/);
  assert.equal(probeLaunch.mock.callCount(), 2);
});

// Nocturne can refuse a start with an ACP error on stdout first: the control channel's readiness follows as it exits.
const lateRefusal = '出借运行器未就绪';
for (const [name, data, late] of [
  ['the readiness of the refusal follows the ACP error', undefined, true],
  ['the ACP error says the runner refused', { nocturne: { reason: 'preflight' } }, false],
  ['both', { nocturne: { reason: 'preflight' } }, true],
]) test(`a refused start does not ask Core to probe again: ${name}`, async t => {
  const { layer, contribute, spec } = await lender(t, async (_, run) => {
    run.onReadiness(loggedIn);
    run.input.once('data', chunk => run.output.write(JSON.stringify(
      { jsonrpc: '2.0', id: JSON.parse(chunk).id, error: { code: -32603, message: 'refused', data } }) + '\n'));
    await aborted(run.signal);
    await new Promise(resolve => setImmediate(resolve));
    if (late) run.onReadiness({ installed: false, published: true, credentials: { state: 'error' },
      catalog: { state: 'error', reason: lateRefusal } });
  });
  assert.equal(await contribute([candidate(layer)]), undefined);
  const { readiness, models } = await spec();
  assert.deepEqual(readiness.catalog, { state: 'error', reason: late ? lateRefusal : unreachable });
  assert.equal(readiness.installed, false);
  assert.deepEqual(models, []);
});

test('a discovery that times out before the runner reports anything asks Core to probe again', async t => {
  const { layer, contribute, spec } = await lender(t, (_, run) => aborted(run.signal));
  t.mock.property(LIMITS, 'collect', 100);
  assert.deepEqual(await contribute([candidate(layer)]), { retry: true });
  assert.deepEqual((await spec()).readiness,
    { installed: false, published: true, credentials: { state: 'error' }, catalog: { state: 'error', reason: unreachable } });
});

// A probe of an agy with one model, whose thinking levels after it is set are `levels`.
const configured = levels => {
  const configOptions = options => [
    { id: 'model', category: 'model', type: 'select', currentValue: 'm', options: [{ value: 'm' }] },
    { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'low', options },
  ];
  return answering({ initialize: { result: { agentCapabilities: {} } },
    'session/new': { result: { sessionId: 's', configOptions: configOptions([{ value: 'low' }]) } },
    'session/set_config_option': { result: { configOptions: configOptions(levels) } } });
};

for (const [name, levels] of [
  ['a null choice', [{ value: 'low' }, null]],
  ['a null choice in a group', [{ group: 'g', options: [{ value: 'low' }, null] }]],
  ['a choice without a value', [{ value: 'low' }, { name: 'High' }]],
  ['a choice whose name is not text', [{ value: 'low' }, { value: 'high', name: 1 }]],
]) test(`a configuration with ${name} does not ask Core to probe again`, async t => {
  const guest = configured(levels);
  const { layer, contribute, spec } = await lender(t, async (_, run) => { run.onReadiness(loggedIn); await guest(run); });
  assert.equal(await contribute([candidate(layer)]), undefined);
  const { readiness, models } = await spec();
  assert.deepEqual(readiness,
    { installed: false, published: true, credentials: { state: 'ready' }, catalog: { state: 'error', reason: unreachable } });
  assert.deepEqual(models, []);
});

test('grouped thinking levels are read as the choices of their groups', async t => {
  const guest = configured([{ group: 'g', name: 'G', options: [{ value: 'low', name: 'Low' }, { value: 'high' }] }]);
  const { layer, contribute, spec } = await lender(t, async (_, run) => { run.onReadiness(loggedIn); await guest(run); });
  assert.equal(await contribute([candidate(layer)]), undefined);
  const { readiness, models } = await spec();
  assert.equal(readiness.catalog.state, 'ready');
  assert.deepEqual(models.map(({ id, efforts }) => [id, efforts]), [['m', [{ id: 'low', name: 'Low' }, { id: 'high' }]]]);
});

// A readiness notification on the runner's control channel.
const tell = params => `echo '${JSON.stringify({ jsonrpc: '2.0', method: 'readiness', params })}' >&4`;
const unstarted = '出借运行器启动失败';

for (const [name, run, answer, reason] of [
  ['that a signal ends before it reports anything', 'kill -TERM $$', { retry: true }, unstarted],
  ['that a signal ends once it has reported a ready guest', `${tell({ installed: true, credentials: 'ready' })}; kill -KILL $$`,
    { retry: true }, unstarted],
  ['that refuses and is then ended by a signal', `${tell({ installed: false, message: lateRefusal })}; kill -TERM $$`, undefined, lateRefusal],
  ['that refuses and exits', `${tell({ installed: false, message: lateRefusal })}; exit 69`, undefined, lateRefusal],
  ['that exits 66', 'exit 66', undefined, '出借运行器与插件版本不匹配'],
  ['that exits 69', 'exit 69', undefined, '出借运行器未就绪'],
]) test(`through runLend, a runner ${name} ${answer ? 'asks' : 'does not ask'} Core to probe again`, async t => {
  const { layer, contribute, spec } = await lender(t, runLend, run);
  assert.deepEqual(await contribute([candidate(layer)]), answer);
  const { readiness, models } = await spec();
  assert.equal(readiness.installed, false);
  assert.deepEqual(readiness.catalog, { state: 'error', reason });
  assert.deepEqual(models, []);
});

test('a cancelled catalog probe does not ask Core to probe again', async t => {
  const started = Promise.withResolvers();
  const { layer, contribute } = await lender(t, async (_, run) => {
    run.onReadiness(loggedIn);
    started.resolve();
    await aborted(run.signal);
  });
  const pending = contribute([candidate(layer)]);
  await started.promise;
  await deactivate();
  assert.equal(await pending, undefined);
});

// A borrower whose Coda predates the Nocturne lending still opens the friend stream (acp-out/acp-in, session-v2): nothing is started
// for it at the lender, no agy, no Nocturne, no process of any kind, and nothing is kept; its first request is answered that the
// borrower is to update, and the stream ends.
test('the friend stream of older borrowers starts nothing: its first request is answered that the borrower must update, and the stream ends', async t => {
  t.mock.property(process, 'platform', 'darwin');
  const dir = await mkdtemp(join(tmpdir(), 'agy-friend-outdated-'));
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols } });
  t.after(async () => { await deactivate(); await host.close(); await rm(dir, { recursive: true, force: true }); });
  const spawned = [], probed = [];
  host.coda.spawn = (...args) => { spawned.push(args); throw new Error('出借端不该启动任何进程'); };
  const children = () => promisify(execFile)('pgrep', ['-P', String(process.pid)]).then(({ stdout }) => stdout.trim().split('\n'), () => []);
  const id = await activate(host.coda, { probeLaunch: run => probed.push(run) });
  assert.equal((await probe(host, [])).readiness.catalog.state, 'error');
  const before = await children();
  const ref = { kind, id }, caller = { caller: { plugin: 'friends' } };
  const url = 'http://stream/?' + new URLSearchParams({ connection: randomUUID(), grant: randomUUID(), participant: randomUUID(), bridge: randomUUID() });
  const write = message => host.stream(ref, 'session', new Request(url, { method: 'POST', body: JSON.stringify(message) + '\n' }), caller);
  const frames = readFrames((await host.stream(ref, 'session', new Request(url), caller)).body);
  t.after(() => frames.return().catch(() => {}));
  assert.deepEqual((await frames.next()).value, { ready: true });
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, _meta: { coda: { friendMcpNames: ['workspace', 'coda'] } } } };
  assert.equal((await write(initialize)).status, 204);
  assert.deepEqual((await frames.next()).value, { jsonrpc: '2.0', id: 1, error: { code: -32603, message: OUTDATED } });
  assert.equal((await frames.next()).done, true);
  // The link went with its stream.
  await assert.rejects(write({ ...initialize, id: 2 }), { code: 'not_found' });
  assert.deepEqual([spawned, probed], [[], []]);
  assert.deepEqual(await children(), before);
  assert.equal(existsSync(join(dir, 'friend-sessions')), false);
});

async function loginHome(t, token) {
  const home = await mkdtemp(join(tmpdir(), 'agy-login-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  if (token !== undefined) {
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), token);
  }
  return home;
}
const keychainToken = JSON.stringify({ token: { refresh_token: 'keychain-only' }, auth_method: 'oauth-personal' });
const answer = (calls, stdout) => async (command, args) => {
  calls.push([command, ...args]);
  if (stdout === undefined) throw Object.assign(new Error('not found'), { code: command === '/usr/bin/security' ? 44 : 1 });
  return { stdout };
};

test('on Linux the login is the token file first, then the Secret Service', async t => {
  const calls = [];
  const signal = new AbortController().signal;
  assert.equal(await readLogin(signal, { platform: 'linux', homeDir: await loginHome(t, fixtureToken), run: answer(calls, keychainToken) }), fixtureToken);
  assert.deepEqual(calls, []);
  // A missing or invalid file falls back to `secret-tool`.
  for (const token of [undefined, '{"token":"x"}']) {
    calls.length = 0;
    assert.equal(await readLogin(signal, { platform: 'linux', homeDir: await loginHome(t, token), run: answer(calls, keychainToken) }), keychainToken);
    assert.deepEqual(calls, [['secret-tool', 'lookup', 'service', 'gemini', 'username', 'antigravity']]);
  }
  assert.equal(await readLogin(signal, { platform: 'linux', homeDir: await loginHome(t), run: answer([], undefined) }), null);
});

test('on macOS the login is the keychain first, then the token file', async t => {
  const calls = [];
  const signal = new AbortController().signal;
  assert.equal(await readLogin(signal, { platform: 'darwin', homeDir: await loginHome(t, fixtureToken), run: answer(calls, keychainToken) }), keychainToken);
  assert.deepEqual(calls, [['/usr/bin/security', 'find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w']]);
  assert.equal(await readLogin(signal, { platform: 'darwin', homeDir: await loginHome(t, fixtureToken), run: answer([], undefined) }), fixtureToken);
  assert.equal(await readLogin(signal, { platform: 'darwin', homeDir: await loginHome(t, fixtureToken), run: answer([], 'not a login') }), fixtureToken);
  assert.equal(await readLogin(signal, { platform: 'darwin', homeDir: await loginHome(t), run: answer([], undefined) }), null);
  assert.equal(await readLogin(signal, { platform: 'win32', homeDir: await loginHome(t, fixtureToken), run: answer([], keychainToken) }), null);
});

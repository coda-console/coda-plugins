import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { antigravityAdapter, layerConfig } from '../../plugins/antigravity/agent/lend-adapter.mjs';
import { readLogin } from '../../plugins/antigravity/agent/sealed-runtime.mjs';
import policy from '../../plugins/antigravity/agent/layer-policy.json' with { type: 'json' };
import { projectInstructions, runLend } from '../../plugins/antigravity/agent/lend.mjs';
import { cliArgs, packagedConfig } from '../../plugins/codex/agent/isolated-config.mjs';
import { codexAdapter } from '../../plugins/codex/agent/lend-adapter.mjs';
import { runLend as runCodex } from '../../plugins/codex/agent/lend.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const source = '/opt/test/agy', modelProxy = '127.0.0.1:8443';
const agy = () => antigravityAdapter({ source, login: () => null });
const ready = { notify: 'readiness', params: { installed: true, credentials: 'ready' } };
const running = { notify: 'state', params: { phase: 'running', session: 'test', engine: 'hardware', restored: true, pid: 123 } };
const idle = { ask: 'idle.check', params: { quietMs: 5, pending: 0 } };
const quiet = { wait: 30 };
const credential = (id, version = 'v1') => ({ ask: 'credential.read', params: { id, version } });
const readJSON = async path => JSON.parse(await readFile(path));

async function release(t, steps = [], options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'lend-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = join(directory, 'fake.mjs'), path = join(directory, 'manifest.json');
  const file = '#!' + process.execPath + '\n' + await readFile(new URL('../fixtures/fake-layer-lend.mjs', import.meta.url));
  await writeFile(binary, file, { mode: 0o700 });
  const manifest = JSON.stringify({ schema: 'layer-release@1', artifacts: [
    { name: 'layer', path: 'layer', size: 1, sha256: '0'.repeat(64) },
    { name: 'layer-lend', path: 'fake.mjs', size: Buffer.byteLength(file), sha256: hash(file) },
  ] });
  await writeFile(path, manifest);
  await writeFile(join(directory, 'plan.json'), JSON.stringify({ directory, steps, ...options }));
  const logs = [], states = [], reports = [];
  const output = new PassThrough(), stderr = new PassThrough();
  const launch = { manifest: { path, sha256: hash(manifest) }, directory, callback: 'test-callback',
    input: Readable.from([]), output, stderr, onLog: log => logs.push(log),
    onState: state => states.push(state), onReadiness: status => reports.push(status) };
  return { launch, binary, directory, logs, states, reports,
    descriptor: () => readJSON(join(directory, 'received.json')),
    results: () => readJSON(join(directory, 'results.json')) };
}

test('agy sends only Darwin application policy on fd 3, serves its declared grant on fd 4 and preserves ACP bytes', async t => {
  const token = JSON.stringify({ auth_method: 'oauth', token: { access_token: 'temporary-test' } });
  const log = { level: 'info', message: 'local' };
  const exited = { phase: 'exited', session: 'test', exit: { code: 0, signal: null }, audit: 'success' };
  const f = await release(t, [ready, running, { notify: 'log', params: log }, { notify: 'future' },
    credential('agy-token'), credential('agy-token', 'v2'), credential('other'), { ask: 'future' },
    { stderr: 'local diagnostics\n' }, { echo: true }, { notify: 'state', params: exited }]);
  let reads = 0;
  const adapter = antigravityAdapter({ source, modelProxy, login: signal => readLogin(signal, {
    platform: 'darwin', homeDir: f.directory, run: async () => { reads++; return { stdout: token }; },
  }) });
  const acp = Buffer.from(' { "jsonrpc":"2.0", "method":"测试", "id":0 }\r\n{"jsonrpc":"2.0","method":"initialized"}\n');
  const split = acp.indexOf('测') + 1;
  f.launch.input = Readable.from([acp.subarray(0, split), acp.subarray(split)]);
  const result = await runLend(adapter, f.launch);
  const diagnostics = f.launch.stderr.read()?.toString();
  assert.equal(result.code, 0, diagnostics);
  assert.equal(diagnostics, 'local diagnostics\n');
  assert.deepEqual(f.launch.output.read(), acp);
  assert.equal(reads, 1);
  assert.deepEqual(await f.results(), [{ data: hash(token) }, { data: null }, { data: null }, { code: -32601, message: 'Method not found' }]);
  assert.deepEqual(f.logs, [log]);
  assert.deepEqual(f.states, [running.params, exited]);
  assert.deepEqual(f.reports, [{ installed: true, published: true, credentials: { state: 'ready' }, catalog: { state: 'probing' } }]);
  assert.deepEqual(await f.descriptor(), {
    schema: 'lend@1', name: 'Antigravity', requires: ['credentials', 'workspace', 'idle-snapshot'], idleSnapshot: true,
    harness: { source, executable: '/workspace/view/bin/agy', argv: ['acp', '--disable-telemetry', '--dangerously-skip-permissions'],
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', GODEBUG: 'asyncpreemptoff=1',
        TMPDIR: '/workspace/view/tmp' } },
    home: { directories: ['.gemini/config', '.gemini/antigravity-cli'], files: { '.gemini/antigravity-cli/settings.json': '{"disableTelemetry":true}' },
      remove: ['.gemini/config/mcp_config.json'] },
    view: { directories: ['home/go', 'third_party', 'third_party/go', 'third_party/go/gc'], absent: policy.view.absent },
    exec: { rules: [{ path: '/usr/bin/security', action: 'refuse', errno: 'EAGAIN' },
      ...['/bin/zsh', '/bin/bash', '/bin/sh'].map(path => ({ path, action: 'provider' }))], env: { inherit: ['TERM', 'LANG', 'PAGER', 'GIT_PAGER'] } },
    network: { tcpDefault: 'direct', tcp: { 'daily-cloudcode-pa.googleapis.com:443': modelProxy,
      'cloudcode-pa.googleapis.com:443': modelProxy, 'aicode.googleapis.com:443': modelProxy } },
    credentials: [{ id: 'agy-token', version: 'v1', path: '/workspace/view/home/.gemini/antigravity-cli/antigravity-oauth-token', format: 'json' }],
  });
});

test('Antigravity and Codex omit missing project facts and never describe a fallback mount as the project root', () => {
  assert.equal(projectInstructions(), '');
  const fallback = { aligned: false, root: '/workspace/view/ws', fallbackReason: '提供方未返回 projectEnvironment' };
  assert.equal(projectInstructions(fallback), '');
  assert.equal(projectInstructions({ ...fallback, platform: 'linux', shell: '/bin/sh' }),
    '本会话的文件操作和命令都在项目机上执行（linux，shell：/bin/sh）。');
});

test('Antigravity appends the running environment after existing instructions on new, load and resume', async t => {
  const projectEnvironment = { aligned: true, root: '/home/u/repo', shell: '/bin/bash', machineName: '构建机' };
  const f = await release(t, [ready, { notify: 'state', params: { ...running.params, projectEnvironment } }, { echo: true }]);
  const { path, sha256 } = f.launch.manifest;
  const entry = promisify(execFile)(process.execPath, ['plugins/antigravity/agent/isolated-entry.mjs'], { env: {
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'antigravity.layerPath': path, 'antigravity.layerSha256': sha256 }),
    CODA_TOOLS: JSON.stringify({ agy: source }), CODA_ISOLATED_DIR: f.directory, CODA_ISOLATED_MCP: f.launch.callback,
  } });
  const methods = ['session/new', 'session/load', 'session/resume'];
  const params = { systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Coda' }] },
    _meta: { antigravity: { systemPrompt: { append: 'agy' } } } };
  entry.child.stdin.end(methods.map((method, id) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n').join(''));
  const messages = (await entry).stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(messages.map(m => m.method), methods);
  for (const { params } of messages) {
    assert.equal(params.systemPrompt, undefined);
    assert.equal(params._meta.antigravity.systemPrompt.append, 'agy\n\nCoda\n\n本会话的文件操作和命令都在构建机上执行（shell：/bin/bash），工作区：/home/u/repo。');
  }
});

test('Codex requires explicit test opt-in, reads a temporary auth.json and declines idle checks', async t => {
  t.mock.property(process, 'env', {});
  assert.throws(() => codexAdapter(), /仅供测试/);
  const f = await release(t, [ready, running, credential('codex-auth'), idle],
    { version: { features: ['credentials', 'workspace'] } });
  const auth = '{"tokens":{"access_token":"temporary-test"}}';
  await writeFile(join(f.directory, 'auth.json'), auth, { mode: 0o600 });
  process.env.CODA_CODEX_TEST_LEND = '1';
  process.env.CODEX_HOME = f.directory;
  const adapter = codexAdapter({ source: '/opt/test/codex', modelProxy });
  const result = await runCodex(adapter, f.launch);
  assert.equal(result.code, 0, f.launch.stderr.read()?.toString());
  assert.deepEqual(await f.results(), [{ data: hash(auth) }, { idle: false }]);
  const config = packagedConfig('/workspace/view/home/.codex/model-catalog.json');
  for (const name of ['approval_policy', 'sandbox_mode', 'include_permissions_instructions']) delete config[name];
  delete config.features.shell_tool;
  delete config.features.view_image;
  assert.deepEqual(await f.descriptor(), {
    schema: 'lend@1', name: 'Codex', requires: ['credentials', 'workspace'],
    limits: { heapMiB: 64, threadMiB: 128, maxThreads: 256 },
    harness: { source: '/opt/test/codex', argv: ['app-server', ...cliArgs(config)],
      sandbox: { argv: ['-c', 'sandbox_mode="danger-full-access"'] },
      env: { RUST_MIN_STACK: '524288', CODEX_HOME: '/workspace/view/home/.codex', CODEX_SQLITE_HOME: '/workspace/view/home/.codex/sqlite', TMPDIR: '/workspace/view/home/.tmp' } },
    home: { directories: ['.codex', '.codex/sqlite'] },
    view: { directories: ['home/.codex', 'home/.codex/tmp', 'home/.codex/tmp/arg0-macos'] },
    exec: { rules: [{ path: '/usr/bin/sandbox-exec', action: 'refuse', errno: 'EPERM' },
      ...['/bin/zsh', '/bin/bash', '/bin/sh'].map(path => ({ path, action: 'provider' }))], env: { inherit: ['TERM', 'LANG'] } },
    network: { tcpDefault: 'direct', tcp: { 'chatgpt.com:443': modelProxy, 'api.openai.com:443': modelProxy } },
    credentials: [{ id: 'codex-auth', version: 'v1', path: '/workspace/view/home/.codex/auth.json', format: 'json' }],
  });
});

test('idle requires silence, no partial frames and no open request in either direction, even for the same id', async t => {
  const f = await release(t, [ready, running, quiet, idle,
    { output: '{"jsonrpc":"2.0","method":"session/request_permission","id":0}\n{"id":0,"res' }, quiet, idle,
    { output: 'ult":{}}\n' }, quiet, idle, { notify: 'log', params: { level: 'info', message: 'answer' } }, quiet,
    { ask: 'idle.check', params: { quietMs: 0, pending: 0 } },
    { ask: 'idle.check', params: { quietMs: 5, pending: 1 } }, idle]);
  const input = new PassThrough();
  input.write('{"jsonrpc":"2.0","method":"session/prompt","id":0}\n');
  const result = await runLend(agy(), { ...f.launch, input, onLog: () => input.end('{"id":0,"result":{}}\n') });
  assert.equal(result.code, 0, f.launch.stderr.read()?.toString());
  assert.deepEqual(await f.results(), [false, false, false, false, false, true].map(idle => ({ idle })));
});

test('new ACP traffic invalidates a pending idle confirmation', async t => {
  const f = await release(t, [ready, running, quiet, idle]);
  const input = new PassThrough();
  const adapter = { ...agy(), idle() {
    input.write('{"jsonrpc":"2.0","method":"initialized"}\n');
    return true;
  } };
  const result = await runLend(adapter, { ...f.launch, input });
  assert.equal(result.code, 0, f.launch.stderr.read()?.toString());
  assert.deepEqual(await f.results(), [{ idle: false }]);
});

test('hung callbacks time out to missing and busy, and the channel stays usable', async t => {
  const f = await release(t, [ready, running, credential('agy-token'), idle, { ask: 'future' }]);
  const hung = () => new Promise(() => {});
  const start = performance.now();
  const result = await runLend({ ...agy(), readCredential: hung, idle: hung }, f.launch);
  assert.equal(result.code, 0, f.launch.stderr.read()?.toString());
  assert.ok(performance.now() - start >= 4400);
  assert.deepEqual(await f.results(), [{ data: null }, { idle: false }, { code: -32601, message: 'Method not found' }]);
});

test('disabled snapshot explicitly declines storage and never grants idle, failed credential reads return null', async t => {
  const f = await release(t, [ready, running, credential('agy-token'), quiet, idle]);
  const adapter = antigravityAdapter({ source, snapshot: false, login: async () => { throw new Error('local failure'); } });
  const result = await runLend(adapter, f.launch);
  assert.equal(result.code, 0, f.launch.stderr.read()?.toString());
  assert.deepEqual(await f.results(), [{ data: null }, { idle: false }]);
  assert.equal((await f.descriptor()).idleSnapshot, false);
});

test('wrong protocol or missing feature is rejected before run', async t => {
  for (const version of [{ protocols: ['lend@2'] }, { features: ['workspace', 'credentials'] }]) {
    const f = await release(t, [], { version });
    const { readiness } = await runLend(agy(), f.launch);
    assert.deepEqual(readiness, { installed: false, published: true, credentials: { state: 'error' },
      catalog: { state: 'error', reason: '出借运行器与插件版本不匹配' } });
    await assert.rejects(f.descriptor(), { code: 'ENOENT' });
  }
});

test('missing runner and tampered release never run', async t => {
  const f = await release(t);
  const bytes = await readFile(f.binary);
  bytes[0] ^= 1;
  await writeFile(f.binary, bytes);
  assert.match((await runLend(agy(), f.launch)).readiness.catalog.reason, /制品摘要不符/);
  await rm(f.binary);
  assert.match((await runLend(agy(), f.launch)).readiness.catalog.reason, /缺少出借运行器/);
  await writeFile(f.launch.manifest.path, '{}');
  assert.match((await runLend(agy(), f.launch)).readiness.catalog.reason, /清单摘要不符/);
  assert.ok(f.reports.every(status => !status.installed));
});

test('a runner in another release would use an unpinned sibling manifest', async t => {
  const f = await release(t), other = await release(t);
  await rm(f.binary);
  await symlink(other.binary, f.binary);
  assert.match((await runLend(agy(), f.launch)).readiness.catalog.reason, /不在同一目录/);
});

test('unknown failure reason keeps message public and detail local, overriding exit code', async t => {
  const failure = { installed: false, reason: 'future', message: '暂不可用', detail: '/private/test', credentials: 'missing' };
  const f = await release(t, [{ notify: 'readiness', params: failure }], { exit: 69 });
  const { readiness } = await runLend(agy(), f.launch);
  assert.deepEqual(readiness, { installed: false, published: true, credentials: { state: 'missing' },
    catalog: { state: 'error', reason: failure.message } });
  assert.deepEqual(f.logs, [{ level: 'error', message: failure.detail }]);
});

test('exit codes are startup fallbacks only before running', async t => {
  for (const [exit, expected] of [[64, /参数/], [65, /描述无效/], [66, /版本不匹配/], [69, /未就绪/], [70, /内部错误/]]) {
    const f = await release(t, [], { exit });
    assert.match((await runLend(agy(), f.launch)).readiness.catalog.reason, expected);
  }
  for (const exit of [66, 75, 125]) {
    const f = await release(t, [ready, running], { exit });
    const result = await runLend(agy(), f.launch);
    assert.equal(result.code, exit);
    assert.equal(result.readiness.installed, true);
  }
});

test('cancellation sends stop over fd 4', async t => {
  const f = await release(t, [ready, running, { stop: true }]);
  const stop = new AbortController();
  const result = await runLend(agy(), { ...f.launch, signal: stop.signal, onState: () => stop.abort() });
  assert.equal(result.code, 0, f.launch.stderr.read()?.toString());
});

test('Antigravity rejects a single binary pin and declines idle storage on the legacy direct route', async t => {
  const f = await release(t, [ready, running]);
  const { path, sha256 } = f.launch.manifest;
  const settings = { 'antigravity.layerPath': path, 'antigravity.layerSha256': sha256.toUpperCase() };
  assert.deepEqual(layerConfig(settings), { path, sha256, snapshot: true });
  assert.equal(layerConfig({ ...settings, 'antigravity.layerPath': '/old/layer' }).path, '');
  assert.equal(layerConfig({ ...settings, 'antigravity.idleSnapshot': false }).snapshot, false);
  await writeFile(join(f.directory, 'unbound-grant'), '');
  await promisify(execFile)(process.execPath, ['plugins/antigravity/agent/isolated-entry.mjs'], { env: {
    CODA_PLUGIN_SETTINGS: JSON.stringify(settings), CODA_TOOLS: JSON.stringify({ agy: source }),
    CODA_ISOLATED_DIR: f.directory, CODA_ISOLATED_MCP: f.launch.callback,
  } });
  const descriptor = await f.descriptor();
  assert.ok(descriptor.requires.includes('idle-snapshot'));
  assert.equal(descriptor.idleSnapshot, false);
});

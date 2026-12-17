import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { antigravityAdapter, layerConfig } from '../../plugins/antigravity/agent/lend-adapter.mjs';
import policy from '../../plugins/antigravity/agent/layer-policy.json' with { type: 'json' };
import { replaceCredentialFile } from '../../plugins/antigravity/agent/lend-file.mjs';
import { projectInstructions, runLend } from '../../plugins/antigravity/agent/lend.mjs';
import { cliArgs, packagedConfig } from '../../plugins/codex/agent/isolated-config.mjs';
import { codexAdapter, lendSession, testManifest } from '../../plugins/codex/agent/lend-adapter.mjs';
import { runLend as runCodex } from '../../plugins/codex/agent/lend.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const source = '/opt/test/agy', modelProxy = '127.0.0.1:8443';
const agy = () => antigravityAdapter({ source, storage: { platform: 'test' } });
const ready = { notify: 'readiness', params: { installed: true, credentials: 'ready' } };
const running = { notify: 'state', params: { phase: 'running', session: 'test', engine: 'hardware', restored: true, pid: 123 } };
const idle = { ask: 'idle.check', params: { quietMs: 5, pending: 0 } };
const quiet = { wait: 30 };
const credential = (id, version = 'v1') => ({ ask: 'credential.read', params: { id, version } });
const readJSON = async path => JSON.parse(await readFile(path));

async function release(t, steps = [], options = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lend-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = `@coda-console/layer-${process.platform}-${process.arch}`;
  const directory = join(root, 'node_modules', name);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'package.json'), JSON.stringify({ name, type: 'module' }));
  const binary = join(directory, 'layer-lend'), path = join(directory, 'manifest.json');
  const file = '#!' + process.execPath + '\nwriteFileSync(new URL("started", import.meta.url), "yes");\n'
    + await readFile(new URL('../fixtures/fake-layer-lend.mjs', import.meta.url));
  const layer = '#!/bin/sh\n: > "${0%/*}/started"\nexit 0\n';
  await writeFile(binary, file, { mode: 0o700 });
  await writeFile(join(directory, 'layer'), layer, { mode: 0o700 });
  const manifest = JSON.stringify({ schema: 'layer-release@1', artifacts: [
    { name: 'layer', path: 'layer', size: layer.length, sha256: hash(layer) },
    { name: 'layer-lend', path: 'layer-lend', size: Buffer.byteLength(file), sha256: hash(file) },
  ] });
  await writeFile(path, manifest);
  await writeFile(join(directory, 'plan.json'), JSON.stringify({ directory, steps, ...options }));
  const logs = [], states = [], reports = [];
  const output = new PassThrough(), stderr = new PassThrough();
  const launch = { manifest: { path, sha256: hash(manifest) }, directory, callback: 'test-callback',
    input: Readable.from([]), output, stderr, onLog: log => logs.push(log),
    onState: state => states.push(state), onReadiness: status => reports.push(status) };
  const installed = { from: join(root, 'agent/lend.mjs'), pin: launch.manifest.sha256 };
  return { launch, binary, directory, logs, states, reports, installed,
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
  const adapter = antigravityAdapter({ source, modelProxy, storage: {
    platform: 'darwin', homeDir: f.directory, run: async () => { reads++; return { stdout: token }; },
  } });
  const acp = Buffer.from(' { "jsonrpc":"2.0", "method":"测试", "id":0 }\r\n{"jsonrpc":"2.0","method":"initialized"}\n');
  const split = acp.indexOf('测') + 1;
  f.launch.input = Readable.from([acp.subarray(0, split), acp.subarray(split)]);
  const result = await runLend(adapter, f.launch);
  const diagnostics = f.launch.stderr.read()?.toString();
  assert.equal(result.code, 0, diagnostics);
  assert.equal(diagnostics, 'local diagnostics\n');
  assert.deepEqual(f.launch.output.read(), acp);
  assert.equal(reads, 1);
  const [login, ...others] = await f.results();
  assert.equal(login.data, hash(token));
  assert.match(login.revision, /^keychain:[a-f0-9-]{36}$/);
  assert.deepEqual(others, [{ data: null }, { data: null }, { code: -32601, message: 'Method not found' }]);
  assert.deepEqual(f.logs, [log]);
  assert.deepEqual(f.states, [running.params, exited]);
  assert.deepEqual(f.reports, [{ installed: true, published: true, credentials: { state: 'ready' }, catalog: { state: 'probing' } }]);
  assert.deepEqual(await f.descriptor(), {
    schema: 'lend@1', name: 'Antigravity', requires: ['credentials', 'workspace', 'idle-snapshot', 'credential-writeback'], idleSnapshot: true,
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
    credentials: [{ id: 'agy-token', version: 'v1', path: '/workspace/view/home/.gemini/antigravity-cli/antigravity-oauth-token', format: 'json', writeback: true }],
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
    { version: { features: ['credentials', 'workspace', 'credential-writeback'] } });
  const auth = '{"tokens":{"access_token":"temporary-test"}}';
  await writeFile(join(f.directory, 'auth.json'), auth, { mode: 0o600 });
  process.env.CODA_CODEX_TEST_LEND = '1';
  process.env.CODEX_HOME = f.directory;
  const adapter = codexAdapter({ source: '/opt/test/codex', modelProxy });
  const manifest = testManifest(f.installed);
  assert.deepEqual(manifest, f.launch.manifest);
  const result = await runCodex(adapter, { ...f.launch, manifest });
  assert.equal(result.code, 0, f.launch.stderr.read()?.toString());
  const { revision } = await adapter.readCredential();
  assert.ok(revision && Buffer.byteLength(revision) <= 256);
  assert.deepEqual(await f.results(), [{ data: hash(auth), revision }, { idle: false }]);
  const config = packagedConfig('/workspace/view/home/.codex/model-catalog.json');
  for (const name of ['approval_policy', 'sandbox_mode', 'include_permissions_instructions']) delete config[name];
  delete config.features.shell_tool;
  delete config.features.view_image;
  assert.deepEqual(await f.descriptor(), {
    schema: 'lend@1', name: 'Codex', requires: ['credentials', 'workspace', 'credential-writeback'],
    limits: { heapMiB: 64, threadMiB: 128, maxThreads: 256 },
    harness: { source: '/opt/test/codex', argv: ['app-server', ...cliArgs(config)],
      sandbox: { argv: ['-c', 'sandbox_mode="danger-full-access"'] },
      env: { RUST_MIN_STACK: '524288', CODEX_HOME: '/workspace/view/home/.codex', CODEX_SQLITE_HOME: '/workspace/view/home/.codex/sqlite', TMPDIR: '/workspace/view/home/.tmp' } },
    home: { directories: ['.codex', '.codex/sqlite'] },
    view: { directories: ['home/.codex', 'home/.codex/tmp', 'home/.codex/tmp/arg0-macos'] },
    exec: { rules: [{ path: '/usr/bin/sandbox-exec', action: 'refuse', errno: 'EPERM' },
      ...['/bin/zsh', '/bin/bash', '/bin/sh'].map(path => ({ path, action: 'provider' }))], env: { inherit: ['TERM', 'LANG'] } },
    network: { tcpDefault: 'direct', tcp: { 'chatgpt.com:443': modelProxy, 'api.openai.com:443': modelProxy } },
    credentials: [{ id: 'codex-auth', version: 'v1', path: '/workspace/view/home/.codex/auth.json', format: 'json', writeback: true, stagingPrefix: '.auth-' }],
  });
});

const encode = text => Buffer.from(text).toString('base64');
const agyToken = access_token => JSON.stringify({ auth_method: 'oauth', token: { access_token } });
const agyCommit = (expectedRevision, data) => ({ id: 'agy-token', version: 'v1', operationId: 'op1', expectedRevision, data });

test('credential file cleanup preserves the write error if the temporary file is already gone', async t => {
  const home = await mkdtemp(join(tmpdir(), 'lend-write-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const failure = new Error('write failed');
  async function* interrupted() {
    yield Buffer.from('partial');
    const [temporary] = await readdir(home);
    await rm(join(home, temporary));
    throw failure;
  }
  await assert.rejects(replaceCredentialFile(join(home, 'login'), interrupted()), error => error === failure);
  assert.deepEqual(await readdir(home), []);
});

test('Antigravity binds revisions to the original store, atomically replaces files and preserves keyring wrapping', async t => {
  const homeDir = await mkdtemp(join(tmpdir(), 'agy-login-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const dir = join(homeDir, '.gemini', 'antigravity-cli'), path = join(dir, 'antigravity-oauth-token');
  await mkdir(dir, { recursive: true });
  const original = agyToken('before'), next = agyToken('after');
  await writeFile(path, original);
  const before = await stat(path);
  let item = null;
  const keychain = { read: () => item, write: value => { item = value; } };
  const adapter = antigravityAdapter({ source, storage: { platform: 'darwin', homeDir, keychain } });
  const file = await adapter.readCredential();
  assert.equal(file.data, encode(original));
  assert.match(file.revision, /^file:/);
  item = 'go-keyring-base64:' + encode(original);
  const key = await adapter.readCredential();
  assert.equal(key.data, file.data);
  assert.match(key.revision, /^keychain:/);
  const saved = await adapter.commitCredential(agyCommit(file.revision, encode(next)));
  assert.equal(saved.result, 'committed');
  assert.notEqual(saved.revision, file.revision);
  assert.notEqual((await stat(path)).ino, before.ino);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(await readFile(path, 'utf8'), next);
  assert.equal(item, 'go-keyring-base64:' + encode(original));
  const updated = await adapter.commitCredential(agyCommit(key.revision, encode(next)));
  assert.equal(updated.result, 'committed');
  assert.equal(item, 'go-keyring-base64:' + encode(next));
  assert.deepEqual(await adapter.readCredential(), { data: encode(next), revision: updated.revision });
  item = agyToken('local');
  assert.deepEqual(await adapter.commitCredential(agyCommit(updated.revision, encode(original))), { result: 'conflict' });
  assert.equal(item, agyToken('local'));
  await writeFile(path, 'changed');
  assert.deepEqual(await adapter.commitCredential(agyCommit(saved.revision, encode(original))), { result: 'conflict' });
  assert.equal(await readFile(path, 'utf8'), 'changed');
  assert.equal((await adapter.commitCredential(agyCommit(null, encode(next)))).result, 'committed');
  assert.equal(item, next);
});

test('Antigravity rejects invalid JSON, deletion and Linux Secret Service writes', async t => {
  const homeDir = await mkdtemp(join(tmpdir(), 'agy-secret-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  const adapter = antigravityAdapter({ source, storage: { platform: 'linux', homeDir,
    run: async () => ({ stdout: agyToken('secret') }) } });
  const { revision } = await adapter.readCredential();
  assert.match(revision, /^secret:/);
  for (const [data, reason] of [[encode('{'), 'Antigravity 令牌不是合法 JSON'], [null, '借用会话不删除出借机登录'],
    [encode(agyToken('new')), 'Linux 出借尚未开放写回']]) {
    assert.deepEqual(await adapter.commitCredential(agyCommit(revision, data)), { result: 'rejected', reason });
  }
});

test('Antigravity reports a denied keychain and a timeout without exposing command errors', async t => {
  const data = encode(agyToken('new'));
  const f = await release(t, [ready, running, ...['denied', 'timeout', 'retry'].map(operationId => ({
    ask: 'credential.commit', params: { ...agyCommit(null, data), operationId },
  }))]);
  const faults = [];
  let writes = 0, item = agyToken('old');
  const keychain = { read: () => item, write(value) {
    if (++writes === 1) throw new Error('private');
    if (writes === 2) return new Promise(() => {});
    item = value;
  } };
  const adapter = antigravityAdapter({ source, storage: { platform: 'darwin', homeDir: f.directory, keychain },
    report: reason => faults.push(reason) });
  const result = await runLend(adapter, f.launch);
  assert.equal(result.code, 0);
  const [denied, timeout, retry] = await f.results();
  assert.deepEqual(denied, { code: -32603, message: '凭据写回失败' });
  assert.deepEqual(timeout, denied);
  assert.equal(retry.result, 'committed');
  assert.equal(item, agyToken('new'));
  assert.match(faults[0], /钥匙串拒绝/);
  assert.doesNotMatch(faults[0], /private/);
  assert.equal(faults[1], '出借机写回 Antigravity 登录超时');
  assert.equal(faults.length, 2);
});

test('Antigravity surfaces a writeback conflict on the first prompt reply only, even if agy reported success', async t => {
  const reply = id => JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } }) + '\n';
  const f = await release(t, [ready, running, { echo: true },
    { ask: 'credential.commit', params: agyCommit('file:stale', encode(agyToken('next'))) },
    { output: reply(1) + reply(2) }]);
  const { path, sha256 } = f.launch.manifest;
  const entry = promisify(execFile)(process.execPath, ['plugins/antigravity/agent/isolated-entry.mjs'], { env: {
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'antigravity.layerPath': path, 'antigravity.layerSha256': sha256 }),
    CODA_ANTIGRAVITY_TEST_LOGIN: join(f.directory, 'login'), CODA_TOOLS: JSON.stringify({ agy: source }),
    CODA_ISOLATED_DIR: f.directory, CODA_ISOLATED_MCP: f.launch.callback,
  } });
  entry.child.stdin.end([1, 2].map(id => JSON.stringify({ jsonrpc: '2.0', id, method: 'session/prompt' }) + '\n').join(''));
  const [, , first, second] = (await entry).stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(await f.results(), [{ result: 'conflict' }]);
  assert.equal(first.error.code, -32603);
  assert.match(first.error.message, /写回冲突/);
  assert.deepEqual(second, JSON.parse(reply(2)));
});

const commit = (expectedRevision, data) => ({ id: 'codex-auth', version: 'v1', operationId: 'op1', expectedRevision, data });

async function writableCodex(t, steps = []) {
  const f = await release(t, [ready, running, ...steps],
    { version: { features: ['credentials', 'workspace', 'credential-writeback'] } });
  t.mock.property(process, 'env', { CODA_CODEX_TEST_LEND: '1', CODEX_HOME: f.directory });
  const states = [];
  const adapter = codexAdapter({ source: '/opt/test/codex', report: state => states.push(state) });
  return { ...f, adapter, states, path: join(f.directory, 'auth.json') };
}

test('Codex writes only valid JSON, advances the revision and rejects deletion and stale writes', async t => {
  const { adapter, path } = await writableCodex(t);
  assert.deepEqual(await adapter.readCredential(), { data: null });
  const first = await adapter.commitCredential(commit(null, encode('{}')));
  assert.equal(first.result, 'committed');
  const data = encode('{"generation":2}');
  const second = await adapter.commitCredential(commit(first.revision, data));
  assert.equal(second.result, 'committed');
  assert.notEqual(second.revision, first.revision);
  assert.deepEqual(await adapter.readCredential(), { data, revision: second.revision });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await adapter.commitCredential(commit(second.revision, encode('{')))).result, 'rejected');
  assert.deepEqual(await adapter.commitCredential(commit(second.revision, null)),
    { result: 'rejected', reason: '借用会话不删除出借机登录' });
  assert.equal(await readFile(path, 'base64'), data);
  await writeFile(path, '{"generation":3}');
  assert.deepEqual(await adapter.commitCredential(commit(second.revision, data)), { result: 'conflict' });
  assert.deepEqual(await readJSON(path), { generation: 3 });
});

// Signal after acquiring the real locks. Only replace the file once the test releases the writer.
async function writer(t, directory, both) {
  const child = spawn('/usr/bin/python3', ['-IS', '-c', `
import fcntl, os, sys
if len(sys.argv) > 1:
    first = open('auth.lock', 'a')
    fcntl.flock(first, fcntl.LOCK_EX)
second = open('auth.json.lock', 'a')
fcntl.flock(second, fcntl.LOCK_EX | fcntl.LOCK_NB)
print('locked', flush=True)
if sys.stdin.readline():
    with open('.auth-writer', 'w') as f:
        f.write('{"host":true}')
    os.replace('.auth-writer', 'auth.json')
`, ...both ? ['both'] : []], { cwd: directory });
  t.after(() => child.stdin.end());
  await once(child.stdout, 'data');
  return child;
}

test('Codex re-reads under both locks after another process replaces the original', async t => {
  const { adapter, directory, path, states } = await writableCodex(t);
  await writeFile(path, '{}');
  const { revision } = await adapter.readCredential();
  const child = await writer(t, directory, true);
  const pending = adapter.commitCredential(commit(revision, encode('{"guest":true}')));
  const waiting = Symbol();
  assert.equal(await Promise.race([pending, delay(200, waiting)]), waiting);
  child.stdin.end('replace\n');
  assert.deepEqual(await pending, { result: 'conflict' });
  assert.match(states.at(-1).fault, /写回冲突/);
  const latest = await adapter.readCredential();
  assert.notEqual(latest.revision, revision);
  assert.equal(latest.data, encode('{"host":true}'));
});

test('Codex reports a writeback conflict once and lets the next turn refresh without an ACP error reply', async t => {
  const { adapter, path, states } = await writableCodex(t);
  const session = lendSession();
  await writeFile(path, '{}');
  const { revision } = await adapter.readCredential();
  await writeFile(path, '{"host":true}');
  const data = encode('{"refreshed":true}');
  assert.equal((await adapter.commitCredential(commit(revision, data))).result, 'conflict');
  Object.assign(session.lend, states.at(-1));
  const start = () => session.ready(null, { method: 'turn/start' });
  assert.throws(start, /写回冲突/);
  assert.doesNotThrow(start);
  const latest = await adapter.readCredential();
  assert.equal((await adapter.commitCredential(commit(latest.revision, data))).result, 'committed');
  assert.equal(await readFile(path, 'base64'), data);
});

test('Codex answers credential.commit with a JSON-RPC error before the runner deadline on a busy second lock', async t => {
  const f = await writableCodex(t, [{ ask: 'credential.commit', params: commit(null, encode('{}')) }]);
  await writer(t, f.directory, false);
  let start;
  const result = await runCodex({ ...f.adapter, commitCredential(...args) {
    start = performance.now();
    return f.adapter.commitCredential(...args);
  } }, f.launch);
  assert.ok(performance.now() - start < 4500);
  assert.equal(result.code, 0);
  assert.deepEqual(await f.results(), [{ code: -32603, message: '凭据写回失败' }]);
  assert.match(f.states.at(-1).fault, /写回.*超时/);
  assert.deepEqual(await f.adapter.readCredential(), { data: null });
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

test('hung callbacks time out to a read error and busy, and the channel stays usable', async t => {
  const f = await release(t, [ready, running, credential('agy-token'), idle, { ask: 'future' }]);
  const hung = () => new Promise(() => {});
  const start = performance.now();
  const result = await runLend({ ...agy(), readCredential: hung, idle: hung }, f.launch);
  assert.equal(result.code, 0, f.launch.stderr.read()?.toString());
  assert.ok(performance.now() - start >= 4200);
  assert.deepEqual(await f.results(), [{ code: -32603, message: '凭据读取失败' }, { idle: false }, { code: -32601, message: 'Method not found' }]);
});

test('disabled snapshot explicitly declines storage and never grants idle, failed credential reads return an RPC error', async t => {
  const f = await release(t, [ready, running, credential('agy-token'), quiet, idle]);
  const adapter = antigravityAdapter({ source, snapshot: false, storage: { tokenFile: f.directory } });
  const result = await runLend(adapter, f.launch);
  assert.equal(result.code, 0, f.launch.stderr.read()?.toString());
  assert.deepEqual(await f.results(), [{ code: -32603, message: '凭据读取失败' }, { idle: false }]);
  assert.equal((await f.descriptor()).idleSnapshot, false);
});

test('wrong protocol or missing feature is rejected before run', async t => {
  for (const version of [{ protocols: ['lend@2'] }, { features: ['workspace', 'credentials', 'idle-snapshot'] }]) {
    const f = await release(t, [], { version });
    const { readiness } = await runLend(agy(), f.launch);
    assert.deepEqual(readiness, { installed: false, published: true, credentials: { state: 'error' },
      catalog: { state: 'error', reason: '出借运行器与插件版本不匹配' } });
    await assert.rejects(f.descriptor(), { code: 'ENOENT' });
  }
});

test('both plugins lock the same Layer release and use its manifest pin by default', async t => {
  const name = '@coda-console/layer-darwin-arm64';
  const f = await release(t);
  const { from } = f.installed;
  t.mock.property(process, 'env', { CODA_CODEX_TEST_LEND: '1' });
  const pins = [];
  for (const [id, manifest] of [['antigravity', layerConfig({}, { from })], ['codex', testManifest({ from })]]) {
    const dir = new URL(`../../plugins/${id}/`, import.meta.url);
    const pkg = await readJSON(new URL('package.json', dir));
    const lock = await readJSON(new URL('package-lock.json', dir));
    assert.deepEqual(await readJSON(new URL('npm-shrinkwrap.json', dir)), lock);
    assert.ok(pkg.files.includes('npm-shrinkwrap.json'));
    const version = pkg.optionalDependencies[name];
    assert.match(version, /^\d+\.\d+\.\d+$/);
    assert.equal(lock.packages[''].optionalDependencies[name], version);
    const entry = lock.packages['node_modules/' + name];
    assert.equal(entry.version, version);
    assert.match(entry.integrity, /^sha512-/);
    assert.equal(manifest.path, f.launch.manifest.path);
    assert.equal(manifest.sha256, pkg.layerManifestSha256);
    assert.match(manifest.sha256, /^[0-9a-f]{64}$/);
    pins.push([entry, manifest.sha256]);
  }
  assert.deepEqual(pins[0], pins[1]);
});

test('Antigravity locates the pinned platform release from its plugin and rejects incomplete overrides', async t => {
  const f = await release(t, [ready, running]);
  const { path, sha256 } = f.launch.manifest;
  const manifest = layerConfig({}, f.installed);
  assert.deepEqual(manifest, { path, sha256, snapshot: true });
  assert.equal((await runLend(agy(), { ...f.launch, manifest })).code, 0);
  for (const [settings, reason] of [
    [{ 'antigravity.layerPath': path }, /同时填写/],
    [{ 'antigravity.layerSha256': sha256 }, /同时填写/],
    [{ 'antigravity.layerPath': path, 'antigravity.layerSha256': '0'.repeat(64) }, /清单摘要不符/],
  ]) {
    const { readiness } = await runLend(agy(), { ...f.launch, manifest: layerConfig(settings) });
    assert.equal(readiness.installed, false);
    assert.match(readiness.catalog.reason, reason);
  }
});

test('Codex test overrides must be paired and take precedence over the package', async t => {
  const f = await release(t);
  const { path, sha256 } = f.launch.manifest;
  t.mock.property(process, 'env', { CODA_CODEX_TEST_LEND: '1' });
  process.env.CODA_CODEX_TEST_MANIFEST = path;
  assert.match(testManifest(f.installed).message, /同时填写/);
  process.env.CODA_CODEX_TEST_SHA256 = sha256.toUpperCase();
  assert.deepEqual(testManifest(), { path, sha256 });
  delete process.env.CODA_CODEX_TEST_MANIFEST;
  assert.match(testManifest(f.installed).message, /同时填写/);
});

test('tampering with any release file prevents even the runner version query', async t => {
  for (const [name, before, after, reason] of [
    ['manifest.json', 'layer-release@1', 'layer-release@2', /清单摘要不符/],
    ['layer-lend', '"yes"', '"YES"', /运行器制品摘要不符/],
    ['layer', 'exit 0', 'exit 1', /Layer制品摘要不符/],
  ]) {
    const f = await release(t);
    const target = join(f.directory, name);
    // Preserve file length and keep the executable probes runnable.
    const original = await readFile(target, 'utf8');
    await writeFile(target, original.replace(before, after));
    const { readiness } = await runLend(agy(), { ...f.launch, manifest: layerConfig({}, f.installed) });
    assert.equal(readiness.installed, false);
    assert.match(readiness.catalog.reason, reason);
    await assert.rejects(readFile(join(f.directory, 'started')), { code: 'ENOENT' });
  }
});

test('missing runner is not ready', async t => {
  const f = await release(t);
  await rm(f.binary);
  assert.match((await runLend(agy(), f.launch)).readiness.catalog.reason, /缺少出借运行器/);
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
  assert.match(layerConfig({ ...settings, 'antigravity.layerPath': '/old/layer' }).message, /manifest.json/);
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

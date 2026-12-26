import { candidate, layerFixture, mcp, mirrored } from '../helpers/nocturne-fixture.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import { antigravityAdapter, layerConfig } from '../../plugins/antigravity/agent/lend-adapter.mjs';
import policy from '../../plugins/antigravity/agent/layer-policy.json' with { type: 'json' };
import { replaceCredentialFile } from '../../plugins/antigravity/agent/lend-file.mjs';
import { compatibility, locate, readBinding, reasons, runLend, selectLayer, takeCandidates } from '../../plugins/antigravity/agent/lend.mjs';
import { claudeDescriptor } from '../../plugins/claude/agent/layer.mjs';
import { runLend as runClaude } from '../../plugins/claude/agent/lend.mjs';
import { cliArgs, packagedConfig } from '../../plugins/codex/agent/isolated-config.mjs';
import { codexAdapter } from '../../plugins/codex/agent/lend-adapter.mjs';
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
const startupFiles = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.codeium.yaml', '.mcp.json', '.git', '.gitignore', '.gemini/settings.json'];

async function release(t, steps = [], options = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'lend-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const binary = join(directory, 'nocturne-lend'), path = join(directory, 'manifest.json');
  const file = '#!' + process.execPath + '\nwriteFileSync(new URL("started", import.meta.url), "yes");\n'
    + (options.versionError ? 'if (process.argv[2] === "version") process.exit(1);\n' : '')
    + await readFile(new URL('../fixtures/fake-nocturne-lend.mjs', import.meta.url));
  const layer = '#!/bin/sh\n: > "${0%/*}/started"\nexit 0\n';
  await writeFile(binary, file, { mode: 0o700 });
  await writeFile(join(directory, 'nocturne'), layer, { mode: 0o700 });
  const manifest = JSON.stringify({ schema: 'nocturne-release@1', artifacts: [
    { name: 'nocturne', path: 'nocturne', size: layer.length, sha256: hash(layer) },
    { name: 'nocturne-lend', path: 'nocturne-lend', size: Buffer.byteLength(file), sha256: hash(file) },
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
    schema: 'lend@1', name: 'Antigravity', requires: ['credentials', 'workspace', 'idle-snapshot', 'mcp-forward', 'credential-writeback'], idleSnapshot: true,
    harness: { source, executable: '/workspace/view/bin/agy', argv: ['acp', '--disable-telemetry', '--dangerously-skip-permissions'],
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', GODEBUG: 'asyncpreemptoff=1' } },
    home: { directories: ['.gemini/config', '.gemini/antigravity-cli'], files: { '.gemini/antigravity-cli/settings.json': '{"disableTelemetry":true}' } },
    view: { directories: ['home/go', 'third_party', 'third_party/go', 'third_party/go/gc'], absent: policy.view.absent },
    exec: { rules: [{ path: '/usr/bin/security', action: 'refuse', errno: 'EAGAIN' },
      ...['/bin/zsh', '/bin/bash', '/bin/sh'].map(path => ({ path, action: 'provider' }))], env: { inherit: ['TERM', 'LANG', 'PAGER', 'GIT_PAGER'] } },
    network: { tcpDefault: 'direct', tcp: { 'daily-cloudcode-pa.googleapis.com:443': modelProxy,
      'cloudcode-pa.googleapis.com:443': modelProxy, 'aicode.googleapis.com:443': modelProxy } },
    credentials: [{ id: 'agy-token', version: 'v1', path: '/workspace/view/home/.gemini/antigravity-cli/antigravity-oauth-token', format: 'json', writeback: true,
      stagingPrefix: 'antigravity-oauth-token.tmp-' }],
    startupFiles,
  });
});

test('the startup files go only to a runner with startup-files, the description otherwise as it is', async t => {
  // macOS's Nocturne 2.2.0 has none, and refuses a description with a field it does not know.
  const older = ['workspace', 'transparent-stdio', 'credentials', 'idle-snapshot', 'mcp-forward', 'credential-writeback'];
  const claude = claudeDescriptor({ command: '/sdk/claude', args: [], env: { ANTHROPIC_API_KEY: 'sk-ant-fake' } }, '/home', { linux: false, sha256: 'a'.repeat(64) });
  for (const [run, adapter] of [[runLend, agy()], [runClaude, { descriptor: claude, idle: () => false }]]) {
    const { startupFiles: named, ...plain } = adapter.descriptor;
    assert.ok(named.length);
    for (const [features, expected] of [[[...older, 'startup-files'], adapter.descriptor], [older, plain]]) {
      const f = await release(t, [], { version: { features } });
      assert.equal((await run(adapter, f.launch)).code, 0, f.launch.stderr.read()?.toString());
      assert.deepEqual(await f.descriptor(), expected);
    }
    // The adapter's own description is left whole for its next run.
    assert.deepEqual(adapter.descriptor.startupFiles, named);
  }
  assert.ok(!('startupFiles' in antigravityAdapter({ source, catalog: true }).descriptor));
});

test('the runner is given this user\'s XDG_RUNTIME_DIR where there is one', async t => {
  const env = { ...process.env };
  t.mock.property(process, 'env', env);
  for (const [value, runtimeDir] of [['/run/user/1000', '/run/user/1000'], [undefined, null], ['', null]]) {
    if (value === undefined) delete env.XDG_RUNTIME_DIR; else env.XDG_RUNTIME_DIR = value;
    const f = await release(t, [], { runtimeDir });
    assert.equal((await runLend(agy(), f.launch)).code, 0, f.launch.stderr.read()?.toString());
  }
});

test('Antigravity replaces MCP configuration per generation and rejects stale confirmations', async t => {
  const state = (generation, mcpServers) => ({ notify: 'state', params: { ...running.params, generation, mcpServers } });
  const confirm = (generation, session = 'test') => ({ ask: 'mcp.ready', params: { session, generation } });
  const f = await release(t, [
    state(1, [{ name: 'old', url: 'http://old' }]), confirm(1),
    state(2, []), confirm(1), confirm(2, 'other'), confirm(2),
  ]);
  const config = join(f.directory, 'home/.gemini/config');
  await mkdir(config, { recursive: true });
  assert.equal((await runLend(agy(), f.launch)).code, 0);
  const stale = { code: -32603, message: 'MCP 配置代次不符' };
  assert.deepEqual(await f.results(), [{}, stale, stale, {}]);
  assert.deepEqual(await readJSON(join(config, 'mcp_config.json')), { mcpServers: {} });
});

test('Antigravity fails mcp.ready if the guest configuration cannot be written', async t => {
  const params = { session: 'test', generation: 1 };
  const f = await release(t, [{ notify: 'state', params: { ...running.params, ...params, mcpServers: [] } },
    { ask: 'mcp.ready', params }]);
  await mkdir(join(f.directory, 'home/.gemini/config/mcp_config.json'), { recursive: true });
  assert.equal((await runLend(agy(), f.launch)).code, 0);
  assert.deepEqual(await f.results(), [{ code: -32603, message: 'MCP 配置写入失败' }]);
});

const workspaceHint = '原生文件工具只能访问工作区。读取工作区外的文件请用 cat、head 等命令。';
const wholeHint = '原生文件工具可访问项目机上的任意路径。';
const supported = { version: { features: ['workspace', 'credentials', 'idle-snapshot', 'mcp-forward', 'credential-writeback', 'project-root',
  'startup-files'] } };

test('project instructions omit absent environments and describe the actual file scope', async () => {
  for (const plugin of ['antigravity', 'claude', 'codex']) {
    const { projectInstructions } = await import(`../../plugins/${plugin}/agent/lend.mjs`);
    assert.equal(projectInstructions(), '');
    const project = { aligned: true, root: '/repo' };
    assert.equal(projectInstructions(project), '命令在项目机上执行，工作区：/repo。' + workspaceHint);
    assert.equal(projectInstructions({ ...project, fileScope: 'project-root' }), '命令在项目机上执行，工作区：/repo。' + wholeHint);
    const fallback = { aligned: false, root: '/workspace/view/ws' };
    assert.equal(projectInstructions(fallback), '命令在项目机上执行。' + workspaceHint);
    assert.equal(projectInstructions({ ...fallback, fileScope: 'unknown', platform: 'linux', shell: '/bin/sh' }),
      '命令在项目机上执行（linux，shell：/bin/sh）。' + workspaceHint);
  }
});

function isolated(f, env = {}) {
  const { path, sha256 } = f.launch.manifest;
  return promisify(execFile)(process.execPath, ['plugins/antigravity/agent/isolated-entry.mjs'], { env: {
    ...layerFixture(path, sha256),
    CODA_TOOLS: JSON.stringify({ agy: source }), CODA_ISOLATED_DIR: f.directory, CODA_ISOLATED_MCP: f.launch.callback, ...env,
  } });
}

for (const [name, options, reason = '出借运行器与插件版本不匹配'] of [
  ['failed version query', { versionError: true }, '无法查询出借运行器版本'],
  ['other protocol', { version: { ...supported.version, protocols: ['lend@2'] } }],
  ['wrong schema', { version: { ...supported.version, schema: 'nocturne-lend-version@2' } }, '无法查询出借运行器版本'],
  ['invalid features', { version: { features: 'project-root' } }, '无法查询出借运行器版本'],
  ['missing mcp-forward', { version: { features: ['workspace', 'credentials', 'idle-snapshot', 'credential-writeback'] } }, '出借端 Nocturne 缺少 mcp-forward'],
  ['missing required feature', { version: { features: ['workspace', 'credentials', 'idle-snapshot', 'project-root'] } }, '出借端 Nocturne 缺少 mcp-forward、credential-writeback'],
]) test(`Antigravity refuses to start for ${name} even when requesting project-root`, async t => {
  const f = await release(t, [running], options);
  const entry = isolated(f);
  entry.child.stdin.write('{"jsonrpc":"2.0","id":0,"method":"initialize"}\n');
  const error = { code: -32603, message: reason };
  await assert.rejects(entry, { code: 1, stderr: reason + '\n', stdout: JSON.stringify({ jsonrpc: '2.0', id: 0, error }) + '\n' });
  await assert.rejects(f.descriptor(), { code: 'ENOENT' });
});

// Before 2.7.0's startup-files, and without project-root.
const oldRunner = { version: { features: ['workspace', 'credentials', 'idle-snapshot', 'mcp-forward', 'credential-writeback'] } };

for (const [name, options, env, omitted = []] of [
  ['old runner', oldRunner, {}, ['startupFiles', 'projectRoot']],
  ['packaged', supported, { CODA_AGENT_POLICY: 'packaged' }],
  ['sealed', supported, { CODA_ANTIGRAVITY_TEST_LOGIN: '/test/no-login' }],
  ['offline profile', supported, { CODA_ANTIGRAVITY_TEST_PROFILE: 'plugins/antigravity/agent/layer-policy.json' }],
]) test(`Antigravity keeps the original descriptor for ${name}`, async t => {
  const f = await release(t, [running], options);
  const entry = isolated(f, env);
  entry.child.stdin.end('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  await entry;
  const sent = await f.descriptor(), expected = agy().descriptor;
  for (const field of omitted) {
    assert.ok(!(field in sent), field);
    delete expected[field];
  }
  assert.deepEqual(sent, expected);
});

test('Antigravity catalog never asks for project files', async t => {
  const f = await release(t, [running], supported);
  const adapter = antigravityAdapter({ source, catalog: true, requestProjectRoot: true });
  assert.equal((await runLend(adapter, f.launch)).code, 0);
  const descriptor = await f.descriptor();
  assert.deepEqual(descriptor.requires, ['credentials', 'credential-writeback']);
  assert.ok(!('projectRoot' in descriptor));
});

for (const fileScope of ['project-root', undefined]) test(`Antigravity requests project-root but tells new, load and resume the actual scope (${fileScope ?? 'workspace'})`, async t => {
  const projectEnvironment = { aligned: true, root: '/home/u/repo', shell: '/bin/bash', machineName: '构建机', fileScope };
  const f = await release(t, [ready, { notify: 'state', params: { ...running.params, projectEnvironment } }, { echo: true }], supported);
  const entry = isolated(f);
  const methods = ['session/new', 'session/load', 'session/resume'];
  const params = { systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Coda' }] },
    _meta: { antigravity: { systemPrompt: { append: 'agy' } } } };
  entry.child.stdin.write('{"jsonrpc":"2.0","id":"init","method":"initialize"}\n');
  entry.child.stdin.end(methods.map((method, id) => JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n').join(''));
  const [, ...messages] = (await entry).stdout.trim().split('\n').map(JSON.parse);
  const { descriptor } = agy();
  const requested = await f.descriptor();
  assert.ok(requested.requires.includes('project-root'));
  assert.deepEqual(requested, { ...descriptor, requires: [...descriptor.requires, 'project-root'], projectRoot: true });
  assert.deepEqual(messages.map(m => m.method), methods);
  for (const { params } of messages) {
    assert.equal(params.systemPrompt, undefined);
    assert.equal(params._meta.antigravity.systemPrompt.append,
      'agy\n\nCoda\n\n命令在构建机上执行（shell：/bin/bash），工作区：/home/u/repo。' + (fileScope ? wholeHint : workspaceHint));
  }
});

test('Codex requires explicit test opt-in, uses ephemeral auth without file credentials and declines idle checks', async t => {
  t.mock.property(process, 'env', {});
  assert.throws(() => codexAdapter(), /仅供测试/);
  const f = await release(t, [ready, running, idle], { version: { features: ['workspace'] } });
  process.env.CODA_CODEX_TEST_LEND = '1';
  process.env.CODEX_HOME = f.directory;
  const adapter = codexAdapter({ source: '/opt/test/codex', modelProxy });
  const result = await runCodex(adapter, f.launch);
  assert.equal(result.code, 0, f.launch.stderr.read()?.toString());
  assert.deepEqual(await f.results(), [{ idle: false }]);
  const config = packagedConfig('/workspace/view/home/.codex/model-catalog.json');
  for (const name of ['approval_policy', 'sandbox_mode', 'include_permissions_instructions']) delete config[name];
  config.cli_auth_credentials_store = 'ephemeral';
  delete config.features.shell_tool;
  delete config.features.view_image;
  assert.deepEqual(await f.descriptor(), {
    schema: 'lend@1', name: 'Codex', requires: ['workspace'],
    limits: { heapMiB: 64, threadMiB: 128, maxThreads: 256 },
    harness: { source: '/opt/test/codex', argv: ['app-server', ...cliArgs(config)],
      sandbox: { argv: ['-c', 'sandbox_mode="danger-full-access"'] },
      env: { RUST_MIN_STACK: '524288', CODEX_HOME: '/workspace/view/home/.codex', CODEX_SQLITE_HOME: '/workspace/view/home/.codex/sqlite', TMPDIR: '/workspace/view/home/.tmp' } },
    home: { directories: ['.codex', '.codex/sqlite'] },
    view: { directories: ['home/.codex', 'home/.codex/tmp', 'home/.codex/tmp/arg0-macos'] },
    exec: { rules: [{ path: '/usr/bin/sandbox-exec', action: 'refuse', errno: 'EPERM' },
      ...['/bin/zsh', '/bin/bash', '/bin/sh'].map(path => ({ path, action: 'provider' }))], env: { inherit: ['TERM', 'LANG'] } },
    network: { tcpDefault: 'direct', tcp: { 'chatgpt.com:443': modelProxy, 'api.openai.com:443': modelProxy } },
    credentials: [],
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
    ...layerFixture(path, sha256),
    CODA_ANTIGRAVITY_TEST_LOGIN: join(f.directory, 'login'), CODA_TOOLS: JSON.stringify({ agy: source }),
    CODA_ISOLATED_DIR: f.directory, CODA_ISOLATED_MCP: f.launch.callback,
  } });
  entry.child.stdin.end([1, 2].map(id => JSON.stringify({ jsonrpc: '2.0', id, method: 'session/prompt' }) + '\n').join(''));
  const [, , first, second] = (await entry).stdout.trim().split('\n').map(JSON.parse);
  assert.deepEqual(await f.results(), [{ result: 'conflict' }]);
  assert.equal(first.error.code, -32603);
  assert.match(first.error.message, /写回冲突/);
  assert.deepEqual(second, { jsonrpc: '2.0', id: 2, result: { stopReason: 'end_turn',
    _meta: { coda: { runtimeDiagnostics: { v: 1, substrate: 'nocturne', engine: 'hardware', runnerVersion: 'test', restored: true } } } } });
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

test('a run without idle snapshots pipes bytes unread and never says idle', async t => {
  const bytes = Buffer.from([0xff, 0xfe, 0x7b, 0x00, 0xe6, 0xb5, 0x80]);
  for (const descriptor of [{ requires: ['workspace'] }, { requires: ['workspace', 'idle-snapshot'], idleSnapshot: false }]) {
    const f = await release(t, [ready, running, quiet, idle, { notify: 'log', params: { level: 'info', message: 'send' } },
      { echo: true }, quiet, idle]);
    const input = new PassThrough();
    const result = await runLend({ descriptor: { schema: 'lend@1', name: 'test', ...descriptor }, idle: () => true },
      { ...f.launch, input, onLog: () => {
        input.write(bytes.subarray(0, 6));
        setImmediate(() => input.end(bytes.subarray(6)));
      } });
    assert.equal(result.code, 0, f.launch.stderr.read()?.toString());
    assert.deepEqual(f.launch.output.read(), bytes);
    assert.deepEqual(await f.results(), [{ idle: false }, { idle: false }]);
  }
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
      catalog: { state: 'error', reason: version.protocols ? '出借运行器与插件版本不匹配' : '出借端 Nocturne 缺少 mcp-forward、credential-writeback' } });
    await assert.rejects(f.descriptor(), { code: 'ENOENT' });
  }
});

test('only Nocturne ships the platform package', async () => {
  const name = '@coda-console/nocturne-darwin-arm64';
  const provider = await readJSON(new URL('../../plugins/nocturne/package.json', import.meta.url));
  assert.equal(provider.optionalDependencies[name], '2.2.0');
  for (const id of ['antigravity', 'claude', 'codex']) {
    const dir = new URL(`../../plugins/${id}/`, import.meta.url);
    const pkg = await readJSON(new URL('package.json', dir));
    const lock = await readJSON(new URL('package-lock.json', dir));
    if (id !== 'claude') {
      assert.deepEqual(await readJSON(new URL('npm-shrinkwrap.json', dir)), lock);
      assert.ok(pkg.files.includes('npm-shrinkwrap.json'));
    }
    assert.equal(pkg.engines.coda, 96);
    assert.equal(lock.version, pkg.version);
    assert.equal(pkg.layerManifestSha256, undefined);
    assert.ok(!JSON.stringify([pkg, lock]).includes(name));
  }
});

test('Core snapshots are consumed once, ordered by stable identity and constrained by bindings', async t => {
  const f = await release(t);
  const env = layerFixture(f.launch.manifest.path, f.launch.manifest.sha256);
  const candidates = takeCandidates(env);
  assert.deepEqual(env, {});
  const other = { ...candidate(f.launch.manifest), provider: 'another' };
  const select = (items, binding) => selectLayer(items, agy().descriptor, undefined, { binding });
  const first = await select([...candidates, other]);
  assert.equal(first.identity.provider, 'nocturne');
  assert.deepEqual((await select([other, ...candidates.reverse()])).identity, first.identity);
  assert.equal((await select([other], first.identity)).code, 'binding-mismatch');
  const upgraded = candidate((await release(t)).launch.manifest);
  assert.ok((await select([upgraded], first.identity)).supported);
});

const bound = JSON.stringify({ provider: 'nocturne', implementation: 'nocturne' });
const boundMirror = JSON.stringify({ provider: 'nocturne', implementation: 'nocturne', engine: 'mirror' });

test('`engine-mirror` puts new sessions and those already on it on the mirror engine; otherwise no `engine` appears', async t => {
  const f = await release(t);
  const item = candidate(f.launch.manifest), file = join(f.directory, 'sandbox.json');
  for (const [name, offered, binding, identity] of [
    ['no mark, new', item, null, bound],
    ['mark, new', mirrored(item), null, boundMirror],
    ['mark, bound without an engine', mirrored(item), bound, bound],
    ['mark, bound to mirror', mirrored(item), boundMirror, boundMirror],
    ['no mark, bound to mirror', item, boundMirror, bound],
    ['mark, bound to another engine', mirrored(item), boundMirror.replace('"mirror"', '"software"'), bound],
  ]) {
    if (binding) await writeFile(file, binding);
    else await rm(file, { force: true });
    const read = await readBinding(file);
    if (binding) assert.equal(JSON.stringify(read), binding === boundMirror ? boundMirror : bound, name);
    const selected = await selectLayer([offered], agy().descriptor, undefined, { binding: read });
    // The identity is what the binding file and the catalog's cache key hold.
    assert.equal(JSON.stringify(selected.identity), identity, name);
    for (const part of [selected, selected.release]) {
      assert.equal(part.engine, identity === boundMirror ? 'mirror' : undefined, name);
      assert.equal('engine' in part, identity === boundMirror, name);
    }
  }
});

test('the description names the mirror engine however the runner was located, and is otherwise byte for byte as it was', async t => {
  for (const [offer, engine] of [[item => item, {}], [mirrored, { engine: 'mirror' }]])
    for (const requestProjectRoot of [false, true])
      for (const way of ['located', 'manifest']) {
        const f = await release(t, [], supported);
        const adapter = antigravityAdapter({ source, storage: { platform: 'test' }, requestProjectRoot });
        const selected = await selectLayer([offer(candidate(f.launch.manifest))], adapter.descriptor, undefined, { requestProjectRoot });
        const launch = way === 'located' ? { ...f.launch, located: selected } : { ...f.launch, manifest: selected.release };
        assert.equal((await runLend(adapter, launch)).code, 0);
        const { descriptor } = adapter;
        assert.equal(await readFile(join(f.directory, 'received.json'), 'utf8'), JSON.stringify({ ...descriptor,
          ...requestProjectRoot && { requires: [...descriptor.requires, 'project-root'], projectRoot: true }, ...engine }));
      }
});

test('Antigravity keeps the mirror engine with the binding and goes on by it', async t => {
  const reply = '{"jsonrpc":"2.0","id":1,"result":{}}\n';
  const f = await release(t, [running, { output: reply }]);
  const file = join(f.directory, 'sandbox.json'), item = candidate(f.launch.manifest);
  for (const [method, offered, engine, written, forget] of [
    ['session/load', mirrored(item), undefined, bound], // from before bindings
    ['session/new', mirrored(item), 'mirror', boundMirror, true],
    ['session/load', mirrored(item), 'mirror', boundMirror],
    ['session/load', item, undefined, bound],
  ]) {
    if (forget) await rm(file);
    const entry = isolated(f, { CODA_AGENT_SANDBOX_CANDIDATES: JSON.stringify([mcp, offered]) });
    entry.child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method }) + '\n');
    assert.equal((await entry).stdout, reply);
    assert.equal((await f.descriptor()).engine, engine);
    assert.equal(await readFile(file, 'utf8'), written);
  }
});

test('missing and unapproved snapshots allow fallback, enabled security failures never do', async () => {
  const select = (...items) => selectLayer([mcp, ...items], agy().descriptor);
  assert.equal((await select()).code, 'provider-missing');
  for (const [enabled, state, reasonCode, failureCode, code, fallback] of [
    [true, 'unavailable', 'artifact-missing', 'artifact-missing', 'artifact-missing', true],
    [true, 'unavailable', 'artifact-invalid', 'artifact-missing', 'artifact-invalid', false],
    [true, 'ready', undefined, 'artifact-invalid', 'artifact-invalid', false],
    [false, 'unavailable', 'not-enabled', undefined, 'not-enabled', true],
    [false, 'needs-setup', undefined, undefined, 'needs-setup', true],
    [true, 'needs-setup', 'identity-unavailable', 'artifact-missing', 'needs-setup', false],
    [true, 'unavailable', 'seccomp-unavailable', 'artifact-missing', 'unavailable', false],
  ]) {
    const result = await select({ provider: 'nocturne', spec: { implementation: 'nocturne', interface: 'lend@1',
      isolation: 'process-sandbox', workspace: 'native-fs' }, verified: false, failureCode, status: { enabled, state, reasonCode } });
    assert.equal(result.code, code);
    assert.equal(result.fallback, fallback);
  }
});

test('all public Nocturne compatibility reasons pass the backend safeReason filter', () => {
  for (const code of Object.keys(reasons)) {
    const result = compatibility(code, '6ca095a', agy().descriptor.requires);
    assert.equal(result.supported, false);
    assert.equal(result.code, code);
    assert.match(result.message, /^[\p{L}\p{N} ，。！？、：,.!?()（）_-]{1,200}$/u);
    assert.doesNotMatch(result.message, /undefined|bearer|token|secret|password|api.?key|[a-z0-9_-]{24}/i);
  }
});

test('Core files manifests accept binaries within subdirectories and Node or Go architecture', async t => {
  const f = await release(t);
  const { path } = f.launch.manifest;
  const { artifacts } = await readJSON(path);
  const bin = join(f.directory, 'bin');
  await mkdir(bin);
  const binaries = {};
  for (const entry of artifacts) {
    const target = join(bin, entry.name);
    await rename(join(f.directory, entry.path), target);
    binaries[entry.name] = target;
    entry.path = 'bin/' + entry.name;
  }
  await rename(join(f.directory, 'plan.json'), join(bin, 'plan.json'));
  t.mock.property(process, 'arch', 'x64');
  for (const arch of ['amd64', 'x64']) {
    const bytes = JSON.stringify({ schema: 'nocturne-release@1', files: artifacts, platform: process.platform + '/' + arch });
    await writeFile(path, bytes);
    const item = candidate({ path, sha256: hash(bytes) });
    item.resolved.binaries = binaries;
    assert.equal((await selectLayer([item], agy().descriptor)).binary, binaries['nocturne-lend']);
  }
});

test('a platform mismatch prevents execution even with a matching digest', async t => {
  const f = await release(t);
  const { path } = f.launch.manifest;
  const bytes = JSON.stringify({ ...await readJSON(path), platform: 'other/arm64' });
  await writeFile(path, bytes);
  const result = await locate({ path, sha256: hash(bytes) }, agy().descriptor);
  assert.equal(result.code, 'platform-mismatch');
  await assert.rejects(readFile(join(f.directory, 'started')), { code: 'ENOENT' });
});

test('feature refusal uses only plugin requirements and short versions', async t => {
  const f = await release(t, [], { version: { version: '/private/user', features: ['credentials', 'credential-writeback'] } });
  const result = await locate(f.launch.manifest, agy().descriptor);
  assert.deepEqual(result, { supported: false, code: 'feature-missing', version: '', missing: ['workspace', 'idle-snapshot', 'mcp-forward'],
    message: '出借端 Nocturne 缺少 workspace、idle-snapshot、mcp-forward' });
});

for (const method of ['initialize', 'session/new', 'session/load', 'session/resume']) test(`Antigravity forwards the first ${method} unchanged and keeps the next frame`, async t => {
  const f = await release(t, [ready, running, { echo: true }]);
  const entry = isolated(f);
  const raw = `  { "jsonrpc":"2.0", "id":"测试", "method":"${method}" }\n{"method":"initialized"}\n`;
  entry.child.stdin.write(raw.slice(0, 7));
  entry.child.stdin.end(raw.slice(7));
  assert.equal((await entry).stdout, raw);
});

test('Antigravity checks the binding again on cold load after initialize', async t => {
  const init = '{"jsonrpc":"2.0","id":1,"result":{}}\n';
  const f = await release(t, [running, { output: init }, { echo: true }]);
  const entry = isolated(f);
  entry.child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  await once(entry.child.stdout, 'data');
  await writeFile(join(f.directory, 'sandbox.json'), JSON.stringify({ provider: 'other', implementation: 'nocturne' }));
  entry.child.stdin.end('{"jsonrpc":"2.0","id":2,"method":"session/load"}\n{"jsonrpc":"2.0","id":3,"method":"session/resume"}\n');
  const replies = (await entry).stdout.trim().split('\n').map(JSON.parse).filter(frame => frame.id !== 1);
  assert.deepEqual(replies.map(frame => frame.id), [2, 3]);
  for (const frame of replies) assert.match(frame.error.message, /绑定.*不匹配/);
});

test('Antigravity binds a legacy load after success and accepts a provider upgrade', async t => {
  const reply = '{"jsonrpc":"2.0","id":1,"result":{}}\n';
  const f = await release(t, [running, { output: reply }]);
  for (const versionRoot of ['old', 'new']) {
    const item = candidate(f.launch.manifest);
    item.resolved.versionRoot = versionRoot;
    const entry = isolated(f, { CODA_AGENT_SANDBOX_CANDIDATES: JSON.stringify([mcp, item]) });
    entry.child.stdin.end('{"jsonrpc":"2.0","id":1,"method":"session/load"}\n');
    assert.equal((await entry).stdout, reply);
    assert.deepEqual(await readJSON(join(f.directory, 'sandbox.json')), { provider: 'nocturne', implementation: 'nocturne' });
  }
});

test('Codex test entry refuses missing verified external candidates over ACP', async t => {
  const f = await release(t);
  const entry = promisify(execFile)(process.execPath, ['plugins/codex/agent/core-isolated-entry.mjs'], { env: {
    CODA_ISOLATED_DIR: f.directory, CODA_ISOLATED_MCP: 'unused', CODA_CODEX_TEST_LEND: '1',
    CODA_AGENT_SANDBOX_CANDIDATES: JSON.stringify([mcp]),
  } });
  entry.child.stdin.end('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  await assert.rejects(entry, error => {
    assert.equal(error.code, 1);
    assert.match(JSON.parse(error.stdout).error.message, /未安装/);
    return true;
  });
});

test('the Codex test entry sends its startup files only to a runner with startup-files', async t => {
  const named = ['.git', '.git/HEAD', '.codex', '.codex/config.toml', '.codex/hooks.json', '.codex/rules', '.codex/agents',
    '.codex/skills', '.agents/skills'];
  for (const [features, expected] of [[['workspace', 'startup-files'], named], [['workspace'], undefined]]) {
    const f = await release(t, [], { version: { features } });
    const { path, sha256 } = f.launch.manifest;
    const entry = promisify(execFile)(process.execPath, ['plugins/codex/agent/core-isolated-entry.mjs'], { env: {
      ...layerFixture(path, sha256), CODA_CODEX_TEST_LEND: '1', CODA_ISOLATED_DIR: f.directory, CODA_ISOLATED_MCP: f.launch.callback,
      HOME: f.directory, CODEX_HOME: f.directory, CODA_PLUGIN_STATE: f.directory,
    } });
    // The runner takes the description and ends, which answers the request.
    entry.child.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}\n');
    entry.child.stdout.once('data', () => entry.child.stdin.end());
    await entry.catch(() => {});
    assert.deepEqual((await f.descriptor()).startupFiles, expected);
  }
});

test('tampering with any release file prevents even the runner version query', async t => {
  for (const [name, before, after, reason] of [
    ['manifest.json', 'nocturne-release@1', 'nocturne-release@2', /清单摘要不符/],
    ['nocturne-lend', '"yes"', '"YES"', /运行器制品摘要不符/],
    ['nocturne', 'exit 0', 'exit 1', /Nocturne 制品摘要不符/],
  ]) {
    const f = await release(t);
    const target = join(f.directory, name);
    // Preserve file length and keep the executable probes runnable.
    const original = await readFile(target, 'utf8');
    await writeFile(target, original.replace(before, after));
    const { readiness } = await runLend(agy(), f.launch);
    assert.equal(readiness.installed, false);
    assert.match(readiness.catalog.reason, reason);
    await assert.rejects(readFile(join(f.directory, 'started')), { code: 'ENOENT' });
  }
});

test('missing runner is not ready', async t => {
  const f = await release(t);
  await rm(f.binary);
  assert.match((await runLend(agy(), f.launch)).readiness.catalog.reason, /缺少 Nocturne 制品/);
});

test('a runner in another release would use an unpinned sibling manifest', async t => {
  const f = await release(t), other = await release(t);
  await rm(f.binary);
  await symlink(other.binary, f.binary);
  assert.match((await runLend(agy(), f.launch)).readiness.catalog.reason, /清单无效/);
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

test('Antigravity declines idle storage on the legacy direct route', async t => {
  const f = await release(t, [ready, running]);
  assert.equal(layerConfig({ 'antigravity.idleSnapshot': false }).snapshot, false);
  await writeFile(join(f.directory, 'unbound-grant'), '');
  const entry = isolated(f);
  entry.child.stdin.end('{"jsonrpc":"2.0","id":1,"method":"initialize"}\n');
  await entry;
  const descriptor = await f.descriptor();
  assert.ok(descriptor.requires.includes('idle-snapshot'));
  assert.equal(descriptor.idleSnapshot, false);
});

// The borrowed entry: upstream error notices are the turn's error, and a sanitized runtime summary rides on the final answer of each prompt.
const NETWORK = 'There was a network issue connecting to the server, please try again.';
const features = ['workspace', 'credentials', 'idle-snapshot', 'mcp-forward', 'credential-writeback'];
const netStats = { scope: 'generation', tcpLimit: 0, dialTimeout: 1, dialFailed: 2, tcpReadError: 3, tcpWriteError: 4, tcpRestoreReset: 5, dnsNameLimit: 1_000_000,
  rxBytesBucket: '1MiB-16MiB', txBytesBucket: '<64KiB' };
const generation = { ...running.params, generation: 3 };
const identity = { v: 1, substrate: 'nocturne', engine: 'hardware', runnerVersion: 'test', generation: 3, restored: true };
const update = (text, sessionId = 's1') => JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId,
  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } }) + '\n';
const finish = (reply, id = 1) => JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\n';

// Plays one prompt of session `s1` against a runner that says `output` after the prompt arrived, then `serve`s network.stats.
async function prompted(t, { output, serve, stats = true, state = generation, ids = [1] }) {
  const f = await release(t, [ready, { notify: 'state', params: state }, { consume: true }, { output },
    ...(serve ? [{ serve }] : [])], { version: { features: stats ? [...features, 'net-stats'] : features } });
  const entry = isolated(f);
  // The first frame is read apart from the rest; a prompt behind an initialize is what a real session sends.
  entry.child.stdin.end('{"jsonrpc":"2.0","id":0,"method":"initialize"}\n'
    + ids.map(id => JSON.stringify({ jsonrpc: '2.0', id, method: 'session/prompt', params: { sessionId: 's1' } }) + '\n').join(''));
  const { stdout, stderr } = await entry;
  return { messages: stdout.trim().split('\n').map(JSON.parse), stderr };
}

for (const text of [`⚠ ${NETWORK}`, `\n⚠ ${NETWORK}\n`, NETWORK]) test(`Antigravity borrowed turn ends in a plain error for ${JSON.stringify(text)}`, async t => {
  const { messages, stderr } = await prompted(t, { output: update(text) + finish({ result: { stopReason: 'end_turn' } }), serve: { result: { network: netStats } } });
  assert.equal(messages.length, 1);
  const [{ error, result }] = messages;
  assert.equal(result, undefined);
  assert.deepEqual([error.code, error.message], [-32603, NETWORK]);
  assert.deepEqual(error.data, { _meta: { coda: { runtimeDiagnostics: { ...identity, network: netStats } } } });
  assert.match(stderr, /network issue/);
});

test('Antigravity borrowed turn does not mistake text quoting the network sentence for an error, and the answer carries the summary', async t => {
  const quoting = `The log says "${NETWORK}"`;
  const { messages } = await prompted(t, { output: update(quoting) + update(`⚠ ${NETWORK}\nthen more`) + update('done')
    + finish({ result: { stopReason: 'end_turn', other: 1, _meta: { keep: true, coda: { kept: 2 } } } }), serve: { result: { network: netStats } } });
  assert.equal(messages.length, 4, 'every update before the answer stays before it');
  assert.deepEqual(messages.slice(0, 3).map(m => m.params.update.content.text), [quoting, `⚠ ${NETWORK}\nthen more`, 'done']);
  assert.deepEqual(messages[3], { jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn', other: 1,
    _meta: { keep: true, coda: { kept: 2, runtimeDiagnostics: { ...identity, network: netStats } } } } });
});

test('Antigravity borrowed native error keeps its fields next to the summary', async t => {
  const { messages } = await prompted(t, { output: finish({ error: { code: -32000, message: 'boom', data: { keep: 1, _meta: { coda: { failure: { kind: 'x' } }, other: 2 } } } }),
    serve: { result: { network: netStats } } });
  assert.deepEqual(messages, [{ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'boom',
    data: { keep: 1, _meta: { other: 2, coda: { failure: { kind: 'x' }, runtimeDiagnostics: { ...identity, network: netStats } } } } } }]);
});

test('Antigravity borrowed summary omits network for a runner without net-stats but keeps version and generation', async t => {
  const { messages } = await prompted(t, { output: finish({ result: { stopReason: 'end_turn' } }), stats: false });
  assert.deepEqual(messages, [{ jsonrpc: '2.0', id: 1, result: { stopReason: 'end_turn', _meta: { coda: { runtimeDiagnostics: identity } } } }]);
  const { messages: software } = await prompted(t, { output: finish({ result: { stopReason: 'end_turn' } }), stats: false,
    state: { ...running.params, engine: 'software', restored: false, generation: 0 } });
  assert.deepEqual(software[0].result._meta.coda.runtimeDiagnostics, { ...identity, engine: 'software', restored: false, generation: 0 });
});

test('Antigravity borrowed turn answers quietly when network.stats times out or fails', async t => {
  const answer = finish({ result: { stopReason: 'end_turn' } });
  for (const serve of [{ hang: true }, { error: { code: -32601, message: 'Method not found' } }, { result: {} }]) {
    const started = performance.now();
    const { messages } = await prompted(t, { output: answer, serve });
    assert.deepEqual(messages[0].result, { stopReason: 'end_turn', _meta: { coda: { runtimeDiagnostics: identity } } }, JSON.stringify(serve));
    if (serve.hang) assert.ok(performance.now() - started >= 200);
  }
});

test('Antigravity borrowed summary keeps only whitelisted network fields and refuses unexpected values', async t => {
  const run = async network => (await prompted(t, { output: finish({ result: { stopReason: 'end_turn' } }), serve: { result: { network } } }))
    .messages[0].result._meta.coda.runtimeDiagnostics;
  assert.deepEqual(await run({ ...netStats, host: '10.0.0.1', extra: { a: 1 } }), { ...identity, network: netStats });
  for (const bad of [{ ...netStats, scope: 'process' }, { ...netStats, dialFailed: 1_000_001 }, { ...netStats, dialFailed: -1 }, { ...netStats, tcpLimit: 1.5 },
    { ...netStats, tcpLimit: '1' }, { ...netStats, rxBytesBucket: '10.0.0.1' }, { ...netStats, txBytesBucket: undefined }, 'x', null])
    assert.deepEqual(await run(bad), identity, JSON.stringify(bad));
});

test('Antigravity borrowed summary drops generation metadata that is out of range', async t => {
  const { messages } = await prompted(t, { output: finish({ result: { stopReason: 'end_turn' } }), stats: false,
    state: { ...running.params, engine: 'vm', restored: 'yes', generation: 1_000_001 } });
  assert.deepEqual(messages[0].result._meta.coda.runtimeDiagnostics, { v: 1, substrate: 'nocturne', runnerVersion: 'test' });
});

test('Antigravity borrowed summary also reaches an error whose data is null, and leaves data that is not an object alone', async t => {
  const diagnostics = { ...identity, network: netStats };
  const run = async data => (await prompted(t, { output: finish({ error: { code: -32000, message: 'boom', data } }), serve: { result: { network: netStats } } })).messages[0].error;
  assert.deepEqual(await run(null), { code: -32000, message: 'boom', data: { _meta: { coda: { runtimeDiagnostics: diagnostics } } } });
  for (const data of ['text', [1], 7]) assert.deepEqual(await run(data), { code: -32000, message: 'boom', data });
});

test('Antigravity borrowed turn still screens what the runner said before exiting while the summary was being sampled', async t => {
  // The first answer waits for network.stats; the runner exits right after reading that request, with the second turn's notice and answer already buffered.
  const answer = finish({ result: { stopReason: 'end_turn' } });
  const second = update(`⚠ ${NETWORK}`) + finish({ result: { stopReason: 'end_turn' } }, 2);
  const { messages } = await prompted(t, { ids: [1, 2], output: answer + second, serve: { hang: true } });
  assert.equal(messages.length, 2);
  assert.equal(messages[0].id, 1);
  assert.equal(messages[0].result.stopReason, 'end_turn');
  assert.deepEqual([messages[1].id, messages[1].result, messages[1].error.code, messages[1].error.message], [2, undefined, -32603, NETWORK]);
});

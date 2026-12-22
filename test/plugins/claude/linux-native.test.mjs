// A borrowed Claude session in Nocturne's native sandbox on a Linux x64 lender (README「Linux 原生沙箱」), through a fake
// `nocturne-lend` whose sessions' HOMEs are in a store of its own, found by CODA_ISOLATED_DIR alone, as under another UID.
import { candidate, mcp, probe as sandboxProbe } from '../../helpers/nocturne-fixture.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, hash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { claudeDescriptor, layerUnready, lendProcess } from '../../../plugins/claude/agent/layer.mjs';
import { nocturne } from '../../../plugins/claude/agent/lend.mjs';
import { SandboxHistory, bindingPath } from '../../../plugins/claude/agent/linux.mjs';
import { privateLayout } from '../../../plugins/claude/agent/private.mjs';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { activate, deactivate } from '../../../plugins/claude/friend-runtime.mjs';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { resolveFrom } from '../plugin.mjs';

const linux = { linux: true };
const FEATURES = ['workspace', 'transparent-stdio', 'credentials', 'credential-writeback', 'linux-native'];
const KEY = { ANTHROPIC_API_KEY: 'sk-ant-fake' };
const PASSED = { supported: { ok: true }, ready: { ok: true }, startable: { ok: true }, readiness: { installed: true } };
const refusedAt = (level, reason, message) => ({ ...PASSED, [level]: { ok: false }, readiness: { installed: false, reason, message, detail: 'private-detail' } });

const scratches = [];
after(() => Promise.all(scratches.map(path => rm(path, { recursive: true, force: true }))));
async function scratch() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'claude-linux-')));
  scratches.push(directory);
  return directory;
}
const onLinux = (t, arch = 'x64') => { t.mock.property(process, 'platform', 'linux'); t.mock.property(process, 'arch', arch); };

// `check`: the report `check` prints (a string: as it is; null: it hangs) and `code`, its status; `forget`: that one's status.
async function fakeRunner({ features = FEATURES, root = '/', check = PASSED, code = 0, forget = 0 } = {}) {
  const dir = await scratch(), log = join(dir, 'calls.jsonl'), store = join(dir, 'store');
  await mkdir(store);
  await writeFile(join(dir, 'nocturne'), 'nocturne', { mode: 0o755 });
  await writeFile(join(dir, 'nocturne-lend'), `#!${process.execPath}
import { spawn } from 'node:child_process';
import { hash } from 'node:crypto';
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const [command, operation, path] = process.argv.slice(2), session = process.env.CODA_ISOLATED_DIR;
const kept = session && join(${JSON.stringify(store)}, hash('sha256', session)), home = kept && join(kept, 'home');
const descriptor = ['check', 'run'].includes(command) ? JSON.parse(readFileSync(3, 'utf8')) : undefined;
if (command !== 'version') appendFileSync(${JSON.stringify(log)}, JSON.stringify({ command, operation, path, session, descriptor }) + '\\n');
if (command === 'version') {
  console.log(JSON.stringify({ schema: 'nocturne-lend-version@1', version: '2.3.0', protocols: ['lend@1'], features: ${JSON.stringify(features)} }));
} else if (command === 'check') {
  const report = ${JSON.stringify(check)};
  if (report === null) setInterval(() => {}, 1000);
  else console.log(typeof report === 'string' ? report : JSON.stringify({ schema: 'nocturne-lend-check@1', ...report }));
  process.exitCode = ${code};
} else if (command === 'forget') {
  if (!${forget}) rmSync(kept, { recursive: true, force: true });
  process.exitCode = ${forget};
} else if (command === 'home') {
  const file = join(home, path);
  if (operation === 'put') writeFileSync(file, readFileSync(0));
  else if (existsSync(file)) process.stdout.write(readFileSync(file));
  else process.exitCode = 2;
} else {
  const root = ${JSON.stringify(root)}, local = value => value.replaceAll('/workspace/view/home', home);
  for (const name of ['.tmp', ...descriptor.home.directories]) mkdirSync(join(home, name), { recursive: true });
  for (const [name, text] of Object.entries(descriptor.home.files)) writeFileSync(join(home, name), local(text));
  const channel = createWriteStream(null, { fd: 4 });
  const notify = (method, params) => channel.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\\n');
  notify('readiness', { installed: true });
  const env = { HOME: home, TMPDIR: join(home, '.tmp'), PATH: '/usr/bin:/bin',
    ...Object.fromEntries(Object.entries(descriptor.harness.env).map(([name, value]) => [name, local(value)])) };
  const child = spawn(descriptor.harness.source, descriptor.harness.argv.map(local), { cwd: root, env, stdio: ['pipe', 'pipe', 'inherit'] });
  notify('state', { phase: 'running', projectEnvironment: { aligned: true, root } });
  process.stdin.pipe(child.stdin);
  child.stdout.pipe(process.stdout);
  child.on('close', code => channel.end(() => process.exit(code ?? 1)));
}
`, { mode: 0o755 });
  const artifacts = await Promise.all(['nocturne', 'nocturne-lend'].map(async name => {
    const bytes = await readFile(join(dir, name));
    return { name, path: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  }));
  const manifest = JSON.stringify({ schema: 'nocturne-release@1', artifacts });
  await writeFile(join(dir, 'manifest.json'), manifest);
  return { binary: join(dir, 'nocturne-lend'), manifest: { path: join(dir, 'manifest.json'), sha256: hash('sha256', manifest) },
    home: directory => join(store, hash('sha256', directory), 'home'),
    calls: async command => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(call => !command || call.command === command) };
}
const enabled = runner => [mcp, candidate(runner.manifest)];
// A session about to be opened on the layer `unready` chooses.
const opening = (directory, unready) => new ClaudeSession({ sdk: { getSessionInfo: async () => undefined }, env: { ...KEY },
  borrowed: { directory, isolated: { suspend() {} }, layer: { ...linux, unready } } });
const disabled = runner => [mcp, { ...candidate(runner.manifest), status: { enabled: false, state: 'unavailable', reasonCode: 'not-enabled' } }];

// The CLI beside the SDK, for the checks that never run it.
const cli = 'synthetic Claude CLI', fixture = new URL('./fixture-sdk.mjs', import.meta.url).href;
async function fakeCli(t) {
  const binary = join(await scratch(), 'claude');
  await writeFile(binary, cli);
  const hooks = registerHooks({ resolve(id, context, next) {
    if (id === '@anthropic-ai/claude-agent-sdk' && /\/(sign-in|friend-runtime)\.mjs$/.test(context.parentURL)) return { shortCircuit: true, url: fixture };
    if (context.parentURL === fixture && id.startsWith('@anthropic-ai/claude-agent-sdk-')) return { shortCircuit: true, url: pathToFileURL(binary).href };
    return next(id, context);
  } });
  t.after(() => hooks.deregister());
  return binary;
}

test('the Linux description: the runner\'s fields alone, literal loopback URLs, the CLI\'s digest', async t => {
  const dir = await scratch(), home = join(dir, 'claude-private', 'home'), config = join(dir, 'mcp.json');
  await writeFile(config, JSON.stringify({ mcpServers: { controller: { type: 'http', url: 'http://127.0.0.1:4100/abc' }, other: { type: 'http', url: 'http://localhost:4100/abc/other' } } }));
  const launch = { command: '/sdk/claude', args: ['--mcp-config', config, '--debug-file', join(home, 'debug.log')],
    env: { ...KEY, ANTHROPIC_BASE_URL: 'http://localhost:4200/v1', CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_SECURESTORAGE_CONFIG_DIR: '/home/lender/.claude',
      CODA_TOKEN: 'secret', PATH: '/usr/bin', SHELL: '/bin/bash', TZ: 'Asia/Tokyo' } };
  const sha256 = 'a'.repeat(64), expected = {
    schema: 'lend@1', name: 'Claude Code', requires: ['workspace', 'transparent-stdio', 'linux-native'],
    harness: { source: '/sdk/claude', sha256, jit: true, argv: ['--mcp-config', '/workspace/view/home/.coda-mcp.json', '--debug-file', '/workspace/view/home/debug.log'],
      env: { ...KEY, ANTHROPIC_BASE_URL: 'http://127.0.0.1:4200/v1', CLAUDE_CONFIG_DIR: '/workspace/view/home/.claude', SHELL: '/bin/bash', TZ: 'Asia/Tokyo',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } },
    home: { directories: ['.claude'], files: { '.coda-mcp.json': JSON.stringify({ mcpServers: {
      controller: { type: 'http', url: 'http://127.0.0.1:4100/abc' }, other: { type: 'http', url: 'http://127.0.0.1:4100/abc/other' } } }) } },
    network: { tcpDefault: 'deny', tcp: { 'loopback.layer.test:4100': '127.0.0.1:4100', 'loopback.layer.test:4200': '127.0.0.1:4200' } },
    limits: { memoryMiB: 768, pids: 256, tmpBytes: 67108864, homeBytes: 536870912, homeFiles: 16384, timeout: '4h' },
  };
  assert.deepEqual(claudeDescriptor(launch, home, { ...linux, sha256 }), expected);
  assert.equal(claudeDescriptor({ ...launch, env: { ...launch.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0' } }, home, linux)
    .harness.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '0');
  // By the machine's own platform where the caller does not say.
  onLinux(t);
  assert.deepEqual(claudeDescriptor(launch, home, { sha256 }), expected);
});

test('only x64 has the Linux sandbox', t => {
  onLinux(t, 'arm64');
  assert.deepEqual(claudeDescriptor({ command: '/sdk/claude', args: [], env: KEY }, '/home').requires, ['workspace', 'transparent-stdio']);
});

test('the Linux grants: Anthropic\'s own API, the https address set, or the loopback one; never plain http elsewhere', () => {
  const tcp = base => claudeDescriptor({ command: '/sdk/claude', args: [], env: { ...KEY, ...base && { ANTHROPIC_BASE_URL: base } } }, '/home', linux).network.tcp;
  const same = target => ({ [target]: target });
  assert.deepEqual(tcp(), same('api.anthropic.com:443'));
  assert.deepEqual(tcp('https://models.example/v1'), same('models.example:443'));
  assert.deepEqual(tcp('https://models.example:8443'), same('models.example:8443'));
  assert.deepEqual(tcp('http://127.0.0.1'), { 'loopback.layer.test:80': '127.0.0.1:80' });
  for (const [base, dialed] of [['http://LOCALHOST:4200', 'http://127.0.0.1:4200'], ['https://LOCALHOST:4200', 'https://127.0.0.1:4200'],
    ['HTTP://LocalHost:4200/v1', 'http://127.0.0.1:4200/v1'], ['HTTPS://LocalHost/v1', 'https://127.0.0.1:443/v1']]) {
    const { harness, network } = claudeDescriptor({ command: '/sdk/claude', args: [], env: { ...KEY, ANTHROPIC_BASE_URL: base } }, '/home', linux);
    const { port } = new URL(dialed);
    assert.equal(harness.env.ANTHROPIC_BASE_URL, dialed);
    assert.deepEqual(network.tcp, { [`loopback.layer.test:${port || 443}`]: `127.0.0.1:${port || 443}` });
  }
  assert.throws(() => tcp('http://models.example'), /只支持 https 或本机回环/);
  assert.throws(() => tcp('http://127.0.0.1.example'), /只支持 https 或本机回环/);
});

test('a login the sandbox does not take may run app-sealed, any other want only where not let lend; a bound session never', async t => {
  await fakeCli(t);
  const runner = await fakeRunner();
  const unready = (candidates, env, binding) => layerUnready(candidates, undefined, env, binding, linux);
  const plain = { ...KEY, ANTHROPIC_BASE_URL: 'http://example.com/v1' }, invalid = { ...KEY, ANTHROPIC_BASE_URL: 'models' };
  const unsupported = enabled(runner).map(each => each === mcp ? each
    : { ...each, status: { enabled: true, state: 'unavailable', reasonCode: 'platform-unsupported' } });
  for (const [candidates, env, code, message, fallback = true] of [
    [[mcp], KEY, 'provider-missing', /未安装/],
    [disabled(runner), KEY, 'not-enabled', /尚未放行/],
    [disabled(runner), plain, 'plain-endpoint', /https/],
    [disabled(runner), invalid, 'plain-endpoint', /https/],
    [enabled(runner), {}, 'native-login', /原生登录/],
    [enabled(runner), { ...KEY, CLAUDE_CODE_USE_BEDROCK: '1' }, 'cloud-login', /Bedrock/],
    [enabled(runner), { ...KEY, CLAUDE_CODE_USE_VERTEX: 'true' }, 'cloud-login', /Vertex/],
    [enabled(runner), { CLAUDE_CODE_USE_FOUNDRY: '1' }, 'cloud-login', /Foundry/],
    [enabled(runner), plain, 'plain-endpoint', /https/, false],
    [enabled(runner), invalid, 'plain-endpoint', /https/, false],
    [unsupported, KEY, 'platform-mismatch', /平台不符/, false],
    // One not let lend, though preferred, does not speak for one that is.
    [[...disabled(runner), { ...unsupported[1], provider: 'another' }], KEY, 'platform-mismatch', /平台不符/, false],
  ]) {
    const free = await unready(candidates, env), bound = await unready(candidates, env, nocturne);
    assert.deepEqual([!!free.supported, free.code, free.fallback], [false, code, fallback], code);
    assert.match(free.message, message);
    assert.deepEqual([!!bound.supported, bound.fallback], [false, false], code);
  }
  assert.deepEqual(await runner.calls(), []);
  // A new session is refused with it, never run app-sealed.
  for (const [candidates, env, reason] of [[enabled(runner), plain, 'plain-endpoint'], [unsupported, KEY, 'platform-mismatch']]) {
    const directory = await scratch(), session = opening(directory, () => unready(candidates, env));
    await assert.rejects(session.open({ cwd: directory }), { code: -32603, data: { reason } });
    assert.equal(session.lent, undefined);
  }
  // Without a platform package (arm64) it may.
  onLinux(t, 'arm64');
  const arm = await layerUnready(unsupported, undefined, KEY);
  assert.deepEqual([arm.code, arm.fallback], ['platform-mismatch', true]);
  // A setup token overrides the cloud and the address both (auth.mjs).
  const token = await unready(enabled(runner), { CODA_CLAUDE_OAUTH_TOKEN_FILE: '/setup', CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_BASE_URL: 'http://models.example' });
  assert.equal(token.supported, true);
  const [{ descriptor }] = await runner.calls('check');
  assert.deepEqual(descriptor.network.tcp, { 'api.anthropic.com:443': 'api.anthropic.com:443' });
});

test('the check takes the CLI\'s digest on descriptor 3, the session\'s directory only for a session', async t => {
  await fakeCli(t);
  const runner = await fakeRunner(), directory = await scratch();
  const catalog = await layerUnready(enabled(runner), undefined, KEY, undefined, linux);
  const session = await layerUnready(enabled(runner), undefined, KEY, nocturne, { ...linux, directory });
  for (const selected of [catalog, session]) {
    assert.equal(selected.supported, true);
    assert.equal(selected.sha256, hash('sha256', cli));
    assert.deepEqual(selected.identity, nocturne);
  }
  const calls = await runner.calls();
  assert.deepEqual(calls.map(call => [call.command, call.session]), [['check', undefined], ['check', directory]]);
  assert.equal(calls[0].descriptor.harness.sha256, hash('sha256', cli));
});

const UNAVAILABLE = /不可用或安全检查失败/;
for (const [name, options, code, message, unlisted = true] of [
  ['busy', { check: refusedAt('startable', 'busy', '本机唯一的会话名额已被占用'), code: 69 }, 'busy', '本机唯一的会话名额已被占用', false],
  ['engine-changed', { check: refusedAt('startable', 'engine-changed', ' 会话由另一版引擎建立 '), code: 69 }, 'engine-changed', '会话由另一版引擎建立', false],
  ['userns-unavailable', { check: refusedAt('ready', 'userns-unavailable', '本机不许 Nocturne 建立命名空间'), code: 69 }, 'userns-unavailable', '本机不许 Nocturne 建立命名空间'],
  ['a refused description', { check: refusedAt('supported', 'descriptor-invalid', '插件给出的适配器描述无效'), code: 65 }, 'descriptor-invalid', '插件给出的适配器描述无效'],
  ['a code without a message', { check: refusedAt('ready', 'busy') }, 'busy', 'Nocturne 预检拒绝（busy）'],
  ['a code or a message out of shape', { check: refusedAt('ready', 'Not A Code', '原因\nprivate-detail') }, 'unavailable', UNAVAILABLE],
  ['a refusal without a reason', { check: { ...PASSED, ready: { ok: false } }, code: 69 }, 'unavailable', UNAVAILABLE],
  ['a level not plainly true', { check: { ...PASSED, ready: { ok: 'false' } } }, 'unavailable', UNAVAILABLE],
  ['a session\'s level not plainly true', { check: { ...PASSED, startable: { ok: 1 } } }, 'unavailable', UNAVAILABLE, false],
  ['no JSON', { check: 'oops' }, 'unavailable', UNAVAILABLE],
  ['another schema', { check: { ...PASSED, schema: 'nocturne-lend-check@2' } }, 'unavailable', UNAVAILABLE],
  ['no answer in time', { check: null }, 'unavailable', UNAVAILABLE],
  ['a status against its report', { code: 70 }, 'unavailable', UNAVAILABLE, false],
  ['a runner without linux-native', { features: FEATURES.slice(0, -1) }, 'feature-missing', /linux-native/],
]) test(`once let lend, ${name} refuses the session and never falls back`, async t => {
  await fakeCli(t);
  const runner = await fakeRunner(options), directory = await scratch(), candidates = enabled(runner);
  const unready = where => layerUnready(candidates, undefined, KEY, undefined, { ...linux, checkTimeoutMs: options.check === null ? 1000 : undefined, ...where });
  const refused = await unready({ directory });
  assert.deepEqual([!!refused.supported, refused.code, refused.fallback], [false, code, false]);
  if (message instanceof RegExp) assert.match(refused.message, message); else assert.equal(refused.message, message);
  assert.doesNotMatch(JSON.stringify(refused), /private-detail/);
  // What is this session's or this round's alone does not take the machine off the catalog.
  assert.equal(!!(await unready()).supported, !unlisted);
  const session = Object.create(ClaudeSession.prototype);
  session.borrowed = { directory, isolated: {}, layer: { ...linux, unready: async () => refused } };
  await assert.rejects(session.chooseLayer({ root: '/repo' }), { message: refused.message });
});

for (const [name, said, message] of [
  ['with its message', '会话由另一版引擎建立', '会话由另一版引擎建立'],
  ['without one', undefined, 'Nocturne 预检拒绝（engine-changed）'],
]) test(`a cold resume refused as engine-changed, ${name}, says the code and keeps the binding`, async t => {
  await fakeCli(t);
  const runner = await fakeRunner({ check: refusedAt('startable', 'engine-changed', said), code: 69 });
  const directory = await scratch(), id = randomUUID(), file = bindingPath(directory, id);
  await writeFile(file, JSON.stringify(nocturne));
  const session = opening(directory, (signal, binding) => layerUnready(enabled(runner), signal, KEY, binding, { ...linux, directory }));
  const error = await session.open({ cwd: directory }, id).then(assert.fail, error => error);
  assert.deepEqual([error.code, error.data], [-32603, { reason: 'engine-changed' }]);
  assert.ok(error.message.endsWith(`这个会话在 Nocturne 里建立，Nocturne 未就绪：${message}`), error.message);
  assert.doesNotMatch(error.message, /private-detail/);
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(nocturne));
});

test('damaged artifacts and a project machine without a workspace refuse the session too', async t => {
  await fakeCli(t);
  const runner = await fakeRunner(), directory = await scratch();
  const damaged = await layerUnready([mcp, candidate({ ...runner.manifest, sha256: '0'.repeat(64) })], undefined, KEY, undefined, linux);
  assert.deepEqual([damaged.code, damaged.fallback], ['manifest-digest-mismatch', false]);
  const session = Object.create(ClaudeSession.prototype);
  session.borrowed = { directory, isolated: {}, layer: { ...linux, unready: () => layerUnready(enabled(runner), undefined, KEY, undefined, { ...linux, directory }) } };
  await assert.rejects(session.chooseLayer({}), { message: '项目机没有给出工作区' });
  assert.equal(session.lent, undefined);
});

test('once let lend, missing artifacts refuse the session, whichever way Core says so; not let lend, they do not', async () => {
  const runner = await fakeRunner(), ready = candidate(runner.manifest);
  const reported = { ...ready, status: { enabled: true, state: 'unavailable', reasonCode: 'artifact-missing' } };
  const unresolved = { ...ready, verified: false, failureCode: 'artifact-missing', resolved: undefined };
  const unready = (candidates, binding) => layerUnready(candidates, undefined, KEY, binding, linux);
  for (const missing of [reported, unresolved]) {
    for (const binding of [undefined, nocturne]) {
      const refused = await unready([mcp, missing], binding);
      assert.deepEqual([refused.supported, refused.code, refused.fallback], [false, 'artifact-missing', false]);
    }
    const off = await unready([mcp, { ...missing, status: { ...missing.status, enabled: false } }]);
    assert.deepEqual([off.code, off.fallback], ['not-enabled', true]);
    // Another provider, not let lend, does not speak for it.
    const other = { ...ready, provider: 'another', status: { enabled: false, state: 'unavailable', reasonCode: 'not-enabled' } };
    for (const candidates of [[mcp, missing, other], [mcp, { ...missing, provider: 'another' }, ...disabled(runner)]]) {
      const refused = await unready(candidates);
      assert.deepEqual([refused.code, refused.fallback], ['artifact-missing', false]);
    }
  }
});

for (const [name, options, candidates, isolation, installed, reason] of [
  ['ready', {}, enabled, 'os-sandbox', true, 'Nocturne 就绪，借用经 Nocturne 运行'],
  ['not let lend', {}, disabled, 'app-sealed', true, 'Nocturne 未就绪（出借机尚未放行 Nocturne），借用走 app-sealed 隔离运行'],
  ['let lend but unready', { check: refusedAt('ready', 'limits-unavailable', '设不了会话的硬限额'), code: 69 }, enabled, 'app-sealed', false, '设不了会话的硬限额'],
]) test(`the Linux catalog says what the lender does: ${name}`, async t => {
  await fakeCli(t);
  onLinux(t);
  const state = await scratch(), runner = await fakeRunner(options);
  t.mock.property(process, 'env', { HOME: state, ...KEY });
  const native = { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'claude', agent: 'claude-sdk' } };
  const host = createMockCoda({ plugin: { id: 'claude', state }, records: [native] });
  t.after(async () => { await deactivate(); await host.close(); });
  await activate(host.coda);
  const { capabilities, readiness } = await sandboxProbe(host, candidates(runner));
  assert.equal(capabilities.isolation, isolation);
  assert.equal(readiness.installed, installed);
  assert.equal(readiness.catalog.reason, reason);
});

// The plugin on a lender, a Linux one once the test says so, and `make`: a borrower's session directory there, with `forget`, as Core has it forgotten.
async function lender(t, options) {
  await fakeCli(t);
  const state = await scratch();
  const host = createMockCoda({ plugin: { id: 'claude', state } });
  t.after(async () => { await deactivate(); await host.close(); });
  host.coda.isolated = { async stop() {} };
  host.coda.spawn = () => ({ stdout: { resume() {} }, stderr: { resume() {} }, exited: Promise.resolve({ code: 0 }) });
  await activate(host.coda, options);
  const kind = 'coda/agent-runtime@1', [{ id }] = await host.coda.list(kind);
  const machine = 'ed25519:' + '1'.repeat(64);
  const make = async () => {
    const participant = randomUUID();
    const directory = join(state, 'isolated-sessions', hash('sha256', JSON.stringify(['core', machine, id])), participant);
    await mkdir(directory, { recursive: true });
    return { directory, forget: () => host.call({ kind, id }, 'forget', { participant }, { caller: { machine, plugin: 'coda' } }) };
  };
  return { host, make };
}

test('forgetting a session has the runner forget it first; one it cannot forget is kept for another try', async t => {
  onLinux(t);
  t.mock.property(process, 'env', { ...KEY });
  const lending = await lender(t), { host } = lending, failing = await fakeRunner({ forget: 70 }), runner = await fakeRunner();
  const make = async (bound, identity = nocturne) => {
    const session = await lending.make();
    if (bound) await writeFile(bindingPath(session.directory, randomUUID()), JSON.stringify(identity));
    return session;
  };
  const session = await make(true);
  await mkdir(runner.home(session.directory), { recursive: true });
  await sandboxProbe(host, enabled(failing));
  await assert.rejects(session.forget(), { code: 'service_unavailable' });
  assert.ok((await stat(session.directory)).isDirectory());
  await sandboxProbe(host, enabled(runner));
  await session.forget();
  await assert.rejects(stat(session.directory), { code: 'ENOENT' });
  await assert.rejects(stat(runner.home(session.directory)), { code: 'ENOENT' });
  // Another provider's session is that one's runner's to forget, not Nocturne's.
  const other = await fakeRunner(), foreign = await make(true, { provider: 'another', implementation: 'own' });
  const { spec, ...rest } = candidate(other.manifest);
  await sandboxProbe(host, [...enabled(runner), { ...rest, provider: 'another', spec: { ...spec, implementation: 'own' } }]);
  await foreign.forget();
  assert.deepEqual((await other.calls('forget')).map(call => call.session), [foreign.directory]);
  // One that never ran in the sandbox is not the runner's.
  const sealed = await make(false);
  await sealed.forget();
  await assert.rejects(stat(sealed.directory), { code: 'ENOENT' });
  assert.deepEqual((await runner.calls('forget')).map(call => call.session), [session.directory]);
});

test('with no runner to forget it, a bound session is kept until one is back', async t => {
  onLinux(t);
  t.mock.property(process, 'env', { ...KEY });
  // The system's runner is absent too, whatever this machine has installed.
  const lending = await lender(t, { systemRunner: join(await scratch(), 'nocturne-lend') }), runner = await fakeRunner();
  const session = await lending.make(), binding = bindingPath(session.directory, randomUUID());
  await writeFile(binding, JSON.stringify(nocturne));
  await mkdir(runner.home(session.directory), { recursive: true });
  await sandboxProbe(lending.host, enabled(runner));
  await chmod(runner.binary, 0o644);
  await assert.rejects(session.forget(), { code: 'service_unavailable' });
  assert.equal(await readFile(binding, 'utf8'), JSON.stringify(nocturne));
  assert.ok((await stat(runner.home(session.directory))).isDirectory());
  const sealed = await lending.make();
  await sealed.forget();
  await assert.rejects(stat(sealed.directory), { code: 'ENOENT' });
  await chmod(runner.binary, 0o755);
  await session.forget();
  await assert.rejects(stat(session.directory), { code: 'ENOENT' });
  await assert.rejects(stat(runner.home(session.directory)), { code: 'ENOENT' });
});

test('a history kept by the runner: stale tools go once, a missing one is skipped, any other failure says so', async () => {
  const runner = await fakeRunner(), directory = await scratch(), id = randomUUID(), cwd = '/srv/my.repo';
  const history = () => new SandboxHistory({ runner: runner.binary, directory });
  // The runner's answer stands over what the binding says.
  const missing = new SandboxHistory({ runner: runner.binary, directory, metadata: { hasHistory: true } });
  await missing.refreshTools(id, cwd);
  assert.equal(await missing.exists(id, cwd), false);
  assert.deepEqual((await runner.calls()).map(call => call.operation), ['get', 'get']);

  const projects = join(runner.home(directory), '.claude/projects/-srv-my-repo'), file = join(projects, id + '.jsonl');
  await mkdir(projects, { recursive: true });
  const said = JSON.stringify({ type: 'user', message: { content: '说了 "prompt_snapshot"' } });
  await writeFile(file, said + '\n' + JSON.stringify({ attachment: { type: 'prompt_snapshot', tools: [{ name: 'old' }], kept: 1 } }) + '\n');
  await history().refreshTools(id, cwd);
  const fresh = said + '\n' + JSON.stringify({ attachment: { type: 'prompt_snapshot', tools: [], kept: 1 } }) + '\n';
  assert.equal(await readFile(file, 'utf8'), fresh);
  const again = history();
  await again.refreshTools(id, cwd);
  assert.equal(await again.exists(id, cwd), true);
  const calls = await runner.calls('home');
  assert.deepEqual(calls.map(call => call.operation), ['get', 'get', 'get', 'put', 'get', 'get']);
  assert.ok(calls.every(call => call.session === directory && call.path === `.claude/projects/-srv-my-repo/${id}.jsonl`));

  await assert.rejects(new SandboxHistory({ runner: '/usr/bin/false', directory }).refreshTools(id, cwd), /无法读写/);
  await assert.rejects(new SandboxHistory({ runner: '/nowhere', directory }).refreshTools(id, cwd), { code: 'ENOENT' });
});

test('what the lender keeps of a session changes only once it is written', async () => {
  const directory = await scratch(), id = randomUUID(), file = bindingPath(directory, id);
  const history = new SandboxHistory({ runner: '/nowhere', directory: join(directory, 'absent'), metadata: { ...nocturne } });
  await assert.rejects(history.save(id, { title: 'lost', hasHistory: true }), { code: 'ENOENT' });
  assert.deepEqual(history.metadata, nocturne);
  history.directory = directory;
  await Promise.all([history.renameSession(id, 'kept'), history.save(id, { hasHistory: true })]);
  assert.deepEqual(history.metadata, { ...nocturne, title: 'kept', hasHistory: true });
  assert.deepEqual(JSON.parse(await readFile(file)), history.metadata);
});

// The model: a title for a request without tools, else one numbered answer.
async function model(t) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) return response.end('{}');
    const payload = JSON.parse(raw), titling = JSON.stringify(payload.system ?? '').includes('title');
    if (!titling) requests.push(payload);
    const answer = titling ? JSON.stringify({ title: 'Synthetic title' }) : 'DONE_' + requests.length;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: 'msg', type: 'message', role: 'assistant', model: payload.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: answer } });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } });
    event('message_stop', {});
    response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { requests, url: `http://127.0.0.1:${server.address().port}` };
}
async function controller(t, broken) {
  const server = createServer(async (request, response) => {
    if (broken) return response.writeHead(500).end();
    let raw = ''; for await (const chunk of request) raw += chunk;
    if (request.method !== 'POST') return response.writeHead(405).end();
    const { id, method, params } = JSON.parse(raw);
    if (id === undefined) return response.writeHead(202).end();
    const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'controller', version: '1' } }
      : method === 'tools/list' ? { tools: [] } : {};
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { type: 'http', url: `http://127.0.0.1:${server.address().port}/controller` };
}

// Sessions borrowed in `directory`, through the CLI of the SDK itself: `start` one the project machine gives the workspace `given`.
async function borrowing(t, { directory, runner, server, url, budget }) {
  const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')).href);
  const env = { PATH: process.env.PATH, HOME: directory, CODA_PLUGIN_STATE: directory, DISABLE_AUTOUPDATER: '1', ANTHROPIC_BASE_URL: url, CODA_MCP_RETRY_BUDGET_MS: budget, ...KEY };
  const layout = await privateLayout(env, directory);
  t.mock.property(process, 'env', { ...process.env, CLAUDE_CONFIG_DIR: layout.env.CLAUDE_CONFIG_DIR });
  const quiet = new Writable({ write(chunk, encoding, done) { done(); } });
  const start = given => {
    const titles = [];
    const session = new ClaudeSession({ sdk, env, layout, environment: value => ({ ...value }),
      borrowed: { directory, server, isolated: { signal: new AbortController().signal, settled: () => true, suspend() {}, resume() {} },
        initializeProvider: async () => ({ _meta: { coda: { projectEnvironment: { root: given } } } }),
        layer: { ...linux, unready: (signal, binding) => layerUnready(enabled(runner), signal, env, binding, { ...linux, directory }),
          spawn: (launch, onRunning, manifest, sha256) => lendProcess(launch, { ...linux, manifest, callback: 'http://127.0.0.1:9/callback',
            home: layout.env.HOME, directory, sha256, onRunning, stderr: quiet }) } } });
    session.client = { notify: async (method, { update }) => { if (update?.sessionUpdate === 'session_info_update') titles.push(update.title); } };
    t.after(() => session.close());
    const open = resume => session.open({ cwd: directory, _meta: { coda: { providerMcpNames: ['coda.workspace-files'], friendMcpNames: ['workspace'] } } }, resume);
    const say = async text => {
      const answer = await session.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text }] });
      while (session.phase !== 'sleeping') await delay(20, undefined, { signal: t.signal });
      return answer.stopReason;
    };
    return { session, titles, open, say };
  };
  return { sdk, start };
}

test('a session whose first run failed after the runner made its HOME is still the runner\'s to forget', { timeout: 60_000 }, async t => {
  const root = await scratch(), runner = await fakeRunner({ root });
  const { host, make } = await lender(t), { directory, forget } = await make();
  await sandboxProbe(host, enabled(runner));
  const { start } = await borrowing(t, { directory, runner, server: await controller(t, true), url: 'http://127.0.0.1:9', budget: '500' });
  await assert.rejects(start(root).open(), /controller/);
  assert.equal((await runner.calls('run')).length, 1);
  assert.ok((await stat(runner.home(directory))).isDirectory());
  onLinux(t);
  await forget();
  assert.deepEqual((await runner.calls('forget')).map(call => call.session), [directory]);
  await assert.rejects(stat(runner.home(directory)), { code: 'ENOENT' });
  await assert.rejects(stat(directory), { code: 'ENOENT' });
});

test('a session across UIDs: resumed each turn and once reopened, by its binding\'s cwd, history and title', { timeout: 240_000 }, async t => {
  const directory = await scratch(), root = join(await scratch(), 'repo'), moved = join(await scratch(), 'elsewhere');
  await mkdir(root);
  const runner = await fakeRunner({ root }), endpoint = await model(t), server = await controller(t);
  const { sdk, start } = await borrowing(t, { directory, runner, server, url: endpoint.url });
  const saved = async id => JSON.parse(await readFile(bindingPath(directory, id)));

  const first = start(root);
  const { sessionId } = await first.open();
  assert.deepEqual(await saved(sessionId), { ...nocturne, cwd: root });
  assert.equal(await first.say('hello first turn'), 'end_turn');
  assert.deepEqual(first.titles, ['Synthetic title']);
  assert.deepEqual(await saved(sessionId), { ...nocturne, cwd: root, hasHistory: true, title: 'Synthetic title' });
  assert.equal(await first.say('hello second turn'), 'end_turn');
  await first.session.close();
  const runs = await runner.calls('run');
  assert.deepEqual(runs.map(run => run.session), [directory, directory]);
  assert.ok(runs[1].descriptor.harness.argv.includes(`--resume=${sessionId}`));
  assert.match(runs[0].descriptor.harness.sha256, /^[a-f0-9]{64}$/);
  // Nothing of it is on the lender's side.
  assert.equal(await sdk.getSessionInfo(sessionId), undefined);

  // Tools a prompt recorded go before the session is resumed; where it runs is its binding's, whatever the project machine says now.
  const file = join(runner.home(directory), '.claude/projects', root.replace(/[^a-zA-Z0-9]/g, '-'), sessionId + '.jsonl');
  const stale = JSON.stringify({ attachment: { type: 'prompt_snapshot', tools: [{ name: 'stale_tool' }] } });
  await writeFile(file, await readFile(file, 'utf8') + stale + '\n');
  const again = start(moved);
  await again.open(sessionId);
  assert.equal(again.session.cwd, root);
  assert.ok(!(await readFile(file, 'utf8')).includes('stale_tool'));
  assert.equal(await again.say('hello third turn'), 'end_turn');
  assert.deepEqual(again.titles, ['Synthetic title']);
  const { messages } = endpoint.requests.at(-1);
  for (const text of ['hello first turn', 'hello second turn', 'hello third turn']) assert.ok(JSON.stringify(messages).includes(text), text);
  await again.session.close();
  // Before the second turn, then as it was reopened.
  assert.deepEqual((await runner.calls('home')).map(call => call.operation), ['get', 'get', 'put', 'get']);
  // A binding that says there is a history does not stand in for the file.
  await rm(file);
  await assert.rejects(start(root).open(sessionId), { message: '原生 Claude 会话不存在' });

  // One closed before its first turn has nothing to resume.
  const empty = start(root);
  const { sessionId: unused } = await empty.open();
  await empty.session.close();
  await assert.rejects(start(root).open(unused), { message: '原生 Claude 会话不存在' });
});

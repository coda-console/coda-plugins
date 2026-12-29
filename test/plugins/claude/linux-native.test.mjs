// A borrowed Claude session in Nocturne's native sandbox on a Linux x64 lender (README「Linux 原生沙箱」), through a fake
// `nocturne-lend` which, as the real one, keeps a session's HOME at `home` in CODA_ISOLATED_DIR, under this user.
import { candidate, mcp, probe as sandboxProbe } from '../../helpers/nocturne-fixture.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, hash, randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import files, { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { claudeDescriptor, layerUnready, lendProcess } from '../../../plugins/claude/agent/layer.mjs';
import { storeToken } from '../../../plugins/claude/agent/auth.mjs';
import { lendAuth } from '../../../plugins/claude/agent/lend-auth.mjs';
import { nocturne } from '../../../plugins/claude/agent/lend.mjs';
import { SandboxHistory, bindingPath } from '../../../plugins/claude/agent/linux.mjs';
import { privateLayout } from '../../../plugins/claude/agent/private.mjs';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { activate, deactivate } from '../../../plugins/claude/friend-runtime.mjs';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { resolveFrom } from '../plugin.mjs';

const linux = { linux: true };
const SETTING = { 'claude.lendIsolation': 'nocturne' };
const FEATURES = ['workspace', 'transparent-stdio', 'credentials', 'credential-writeback', 'linux-native', 'linux-exec', 'startup-files'];
const STARTUP = ['AGENTS.md', 'CLAUDE.md', 'CLAUDE.local.md', 'GEMINI.md', '.mcp.json', '.git', '.gitignore', '.ignore', '.rgignore',
  '.claude/CLAUDE.md', '.claude/settings.json', '.claude/settings.local.json', '.claude/rules', '.claude/agents', '.claude/commands',
  '.claude/skills', '.claude/output-styles', '.claude/scheduled_tasks.json', '.claude/workflows'];
const KEY = { ANTHROPIC_API_KEY: 'sk-ant-fake' };
// The guest's `git`: hidden, or run by the project machine where it says so and the runner can have it (layer.mjs).
const GIT = ['/usr/bin/git', '/bin/git'];
const HIDDEN = GIT.map(path => ({ path, action: 'refuse', errno: 'ENOENT' }));
const READ = GIT.map(path => ({ path, action: 'provider-read', program: 'git', local: '/bin/false', argv0: 'false' }));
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

// `check`: the report `check` prints (a string: as it is; null: it hangs) and `code`, its status; `run`: what `run` does instead of
// the harness.
async function fakeRunner({ features = FEATURES, version = '2.7.0', root = '/', check = PASSED, code = 0, run = '' } = {}) {
  const dir = await scratch(), log = join(dir, 'calls.jsonl');
  await writeFile(join(dir, 'nocturne'), 'nocturne', { mode: 0o755 });
  await writeFile(join(dir, 'nocturne-lend'), `#!${process.execPath}
import { spawn } from 'node:child_process';
import { appendFileSync, createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [command] = process.argv.slice(2), session = process.env.CODA_ISOLATED_DIR;
const home = session && join(session, 'home');
// macOS adds its own.
const environment = Object.keys(process.env).filter(name => !name.startsWith('__')).sort(), runtime = process.env.XDG_RUNTIME_DIR;
const descriptor = ['check', 'run'].includes(command) ? JSON.parse(readFileSync(3, 'utf8')) : undefined;
if (command !== 'version') appendFileSync(${JSON.stringify(log)}, JSON.stringify({ command, session, descriptor, environment, runtime }) + '\\n');
if (command === 'version') {
  console.log(JSON.stringify({ schema: 'nocturne-lend-version@1', version: ${JSON.stringify(version)}, protocols: ['lend@1'], features: ${JSON.stringify(features)} }));
} else if (command === 'check') {
  const report = ${JSON.stringify(check)};
  if (report === null) setInterval(() => {}, 1000);
  else console.log(typeof report === 'string' ? report : JSON.stringify({ schema: 'nocturne-lend-check@1', ...report }));
  process.exitCode = ${code};
} else if (command !== 'run') {
  process.exitCode = 64;
} else if (${!!run}) {
${run}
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
    calls: async command => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line))
      .filter(call => !command || call.command === command) };
}
const sandboxHome = directory => join(directory, 'home');
const enabled = runner => [mcp, candidate(runner.manifest)];
// A session about to be opened on the layer `unready` chooses.
const opening = (directory, unready) => new ClaudeSession({ sdk: { getSessionInfo: async () => undefined }, env: { ...KEY }, isolation: 'nocturne',
  borrowed: { directory, isolated: {}, layer: { ...linux, unready } } });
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
    schema: 'lend@1', name: 'Claude Code', requires: ['workspace', 'transparent-stdio', 'linux-native', 'linux-exec', 'startup-files'],
    harness: { source: '/sdk/claude', sha256, jit: true, argv: ['--mcp-config', '/workspace/view/home/.coda-mcp.json', '--debug-file', '/workspace/view/home/debug.log'],
      env: { ...KEY, ANTHROPIC_BASE_URL: 'http://127.0.0.1:4200/v1', CLAUDE_CONFIG_DIR: '/workspace/view/home/.claude', SHELL: '/bin/bash', TZ: 'Asia/Tokyo',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1',
        CLAUDE_CODE_SHELL_PREFIX: claudeDescriptor(launch, home, { linux: false }).harness.env.CLAUDE_CODE_SHELL_PREFIX } },
    exec: { rules: [{ path: '/bin/zsh', action: 'provider' }, ...HIDDEN], env: { inherit: ['TERM', 'LANG'] } },
    home: { directories: ['.claude'], files: { '.claude/shell-snapshots': '', '.coda-mcp.json': JSON.stringify({ mcpServers: {
      controller: { type: 'http', url: 'http://127.0.0.1:4100/abc' }, other: { type: 'http', url: 'http://127.0.0.1:4100/abc/other' } } }) } },
    network: { tcpDefault: 'deny', tcp: { 'loopback.layer.test:4100': '127.0.0.1:4100', 'loopback.layer.test:4200': '127.0.0.1:4200' } },
    limits: { memoryMiB: 768, pids: 256, tmpBytes: 67108864, homeBytes: 536870912, homeFiles: 16384, timeout: '4h' },
    startupFiles: STARTUP,
  };
  assert.deepEqual(claudeDescriptor(launch, home, { ...linux, sha256 }), expected);
  // A runner with `timeout-optional` is given no limit on how long the session runs; one without has to be given one.
  const { timeout, ...lasting } = expected.limits;
  assert.deepEqual(claudeDescriptor(launch, home, { ...linux, sha256, untimed: true }), { ...expected, limits: lasting });
  assert.equal(JSON.stringify(claudeDescriptor(launch, home, { ...linux, sha256, execRead: false, gitRead: false })),
    JSON.stringify(claudeDescriptor(launch, home, { ...linux, sha256 })));
  // With `exec-read`: rg's rule and the variable that has Claude Code take it, together; `linux-exec` is required already.
  assert.deepEqual(claudeDescriptor(launch, home, { ...linux, sha256, execRead: true }), { ...expected,
    harness: { ...expected.harness, env: { ...expected.harness.env, USE_BUILTIN_RIPGREP: '0' } },
    exec: { ...expected.exec, rules: [...expected.exec.rules,
      { path: '/usr/bin/rg', action: 'provider-read', program: 'rg', local: '/sdk/claude', argv0: 'rg' }] } });
  // `git` run by the project machine takes the place of its being hidden, and nothing else changes.
  assert.deepEqual(claudeDescriptor(launch, home, { ...linux, sha256, gitRead: true }),
    { ...expected, exec: { ...expected.exec, rules: [{ path: '/bin/zsh', action: 'provider' }, ...READ] } });
  assert.equal(claudeDescriptor({ ...launch, env: { ...launch.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '0' } }, home, linux)
    .harness.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '0');
  // By the machine's own platform where the caller does not say.
  onLinux(t);
  assert.deepEqual(claudeDescriptor(launch, home, { sha256 }), expected);
  // What lend@1 takes: canonical relative paths of 1 to 128 bytes and 4 segments at most, 64 at most.
  assert.ok(STARTUP.length <= 64);
  for (const path of STARTUP) {
    const parts = path.split('/');
    assert.ok(Buffer.byteLength(path) <= 128 && parts.length <= 4 && !path.includes('\\') && parts.every(part => !['', '.', '..'].includes(part)), path);
  }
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

test('whatever the sandbox lacks or does not take refuses the session, new or bound, and nothing falls back', async t => {
  await fakeCli(t);
  const runner = await fakeRunner();
  const unready = (candidates, env, binding) => layerUnready(candidates, undefined, env, binding, linux);
  const plain = { ...KEY, ANTHROPIC_BASE_URL: 'http://example.com/v1' }, invalid = { ...KEY, ANTHROPIC_BASE_URL: 'models' };
  const [, ready] = enabled(runner);
  const unsupported = { ...ready, status: { enabled: true, state: 'unavailable', reasonCode: 'platform-unsupported' } };
  for (const [candidates, env, code, message, bound = code] of [
    [[mcp], KEY, 'provider-missing', /未安装/, 'binding-mismatch'],
    // Another provider's sandbox is not Nocturne's.
    [[mcp, { ...ready, provider: 'another' }], KEY, 'provider-missing', /未安装/, 'binding-mismatch'],
    // A Nocturne plugin that still has a switch of its own (1.5.0), left off.
    [disabled(runner), KEY, 'not-enabled', /尚未放行/],
    [[mcp, { ...ready, status: { enabled: true, state: 'needs-setup' } }], KEY, 'needs-setup', /待初始化/],
    [[mcp, unsupported], KEY, 'platform-mismatch', /平台不符/],
    [enabled(runner), plain, 'plain-endpoint', /https/],
    [enabled(runner), invalid, 'plain-endpoint', /https/],
    [enabled(runner), { ...KEY, CLAUDE_CODE_USE_BEDROCK: '1' }, 'cloud-login', /Bedrock/],
    [enabled(runner), { ...KEY, CLAUDE_CODE_USE_VERTEX: 'true' }, 'cloud-login', /Vertex/],
    [enabled(runner), { CLAUDE_CODE_USE_FOUNDRY: '1' }, 'cloud-login', /Foundry/],
    [enabled(runner), { CLAUDE_CODE_CUSTOM_OAUTH_URL: 'https://login.example' }, 'custom-oauth-url', /自定义 OAuth 刷新地址/],
  ]) {
    for (const [binding, expected] of [[undefined, code], [nocturne, bound]]) {
      const refused = await unready(candidates, env, binding);
      assert.deepEqual([refused.supported, refused.code, refused.fallback], [false, expected, false], code);
      if (!binding) assert.match(refused.message, message);
    }
    const directory = await scratch(), session = opening(directory, () => unready(candidates, env));
    await assert.rejects(session.open({ cwd: directory }), { code: -32603, data: { reason: code } });
    assert.equal(session.lent, undefined);
  }
  assert.deepEqual(await runner.calls(), []);
  // A setup token overrides the cloud and the address both (auth.mjs).
  const token = await unready(enabled(runner), { CODA_CLAUDE_OAUTH_TOKEN_FILE: '/setup', CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_BASE_URL: 'http://models.example' });
  assert.equal(token.supported, true);
  const [{ descriptor }] = await runner.calls('check');
  assert.deepEqual(descriptor.network.tcp, { 'api.anthropic.com:443': 'api.anthropic.com:443' });
  // So does the one stored for Coda, under what the environment says itself: no credentials of the lender's file are asked for.
  const state = await scratch(), own = async env => { await unready(enabled(runner), { CODA_PLUGIN_STATE: state, ...env }); return (await runner.calls('check')).at(-1).descriptor.credentials; };
  assert.ok(await own({}));
  await storeToken('sk-ant-oat01-stored', { CODA_PLUGIN_STATE: state });
  assert.equal(await own({}), undefined);
});

test('a native login on Linux: the file alone, its refresh address, and a runner that takes it', async t => {
  await fakeCli(t);
  const describe = env => claudeDescriptor({ command: '/sdk/claude', args: [], env }, '/home', linux);
  const same = (...targets) => Object.fromEntries(targets.map(target => [target, target]));
  const { requires, credentials, network } = describe({});
  assert.deepEqual(requires, ['workspace', 'transparent-stdio', 'linux-native', 'linux-exec', 'startup-files', 'credentials', 'credential-writeback']);
  assert.deepEqual(credentials, [{ id: 'login', version: 'v1', format: 'json', writeback: true,
    path: '/workspace/view/home/.claude/.credentials.json', stagingPrefix: '.credentials.json.' }]);
  assert.deepEqual(network.tcp, same('api.anthropic.com:443', 'platform.claude.com:443'));
  assert.deepEqual(describe({ ANTHROPIC_BASE_URL: 'https://models.example' }).network.tcp, same('models.example:443', 'platform.claude.com:443'));
  assert.equal(describe(KEY).credentials, undefined);

  const runner = await fakeRunner();
  assert.equal((await layerUnready(enabled(runner), undefined, {}, undefined, linux)).supported, true);
  assert.deepEqual((await runner.calls('check'))[0].descriptor.credentials, credentials);
  // A runner that says it has startup-files yet takes no login.
  const old = await fakeRunner({ features: ['workspace', 'transparent-stdio', 'linux-native', 'linux-exec', 'startup-files'] });
  const refused = await layerUnready(enabled(old), undefined, {}, undefined, linux);
  assert.deepEqual([refused.code, refused.fallback], ['feature-missing', false]);
  assert.match(refused.message, /原生登录需要 Nocturne 运行器 2\.4\.0.*升级/);
  // An explicit token still runs on it.
  assert.equal((await layerUnready(enabled(old), undefined, KEY, undefined, linux)).supported, true);
});

test('a runner that does not forward commands on Linux is to be upgraded, whichever the login', async t => {
  await fakeCli(t);
  const runner = await fakeRunner({ features: FEATURES.filter(feature => feature !== 'linux-exec') });
  for (const env of [KEY, {}]) {
    const refused = await layerUnready(enabled(runner), undefined, env, undefined, linux);
    assert.deepEqual([refused.supported, refused.code, refused.fallback], [false, 'feature-missing', false]);
    assert.equal(refused.message, 'Linux 原生命令转发需要 Nocturne 运行器 2.5.0 或更新版本，请升级本机 Nocturne（当前 2.7.0）');
  }
  assert.deepEqual(await runner.calls(), []);
});

test('a runner without startup-files, which keeps the HOMEs under a UID of its own, is refused for 2.7.0, and never started', async t => {
  await fakeCli(t);
  for (const [version, lacks] of [
    ['2.6.0', ['startup-files']],
    ['2.4.0', ['startup-files', 'linux-exec']],
    ['2.3.0', ['startup-files', 'linux-exec', 'credentials', 'credential-writeback']],
  ]) {
    const runner = await fakeRunner({ version, features: FEATURES.filter(feature => !lacks.includes(feature)) });
    for (const env of [KEY, {}]) for (const binding of [undefined, nocturne]) {
      const refused = await layerUnready(enabled(runner), undefined, env, binding, linux);
      assert.deepEqual([refused.supported, refused.code, refused.fallback], [false, 'feature-missing', false]);
      assert.equal(refused.message, `Linux 原用户直启需要 Nocturne 运行器 2.7.0 或更新版本，请升级本机 Nocturne（当前 ${version}）`);
    }
    assert.deepEqual(await runner.calls(), []);
  }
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
  assert.deepEqual(calls[0].descriptor.startupFiles, STARTUP);
  assert.deepEqual(calls[0].descriptor.exec.rules.map(rule => rule.action), ['provider', 'refuse', 'refuse']);
  assert.equal(calls[0].descriptor.harness.env.USE_BUILTIN_RIPGREP, undefined);
});

test('the check of a runner with `exec-read` is of the description it will run, rg\'s rule in it', async t => {
  await fakeCli(t);
  const runner = await fakeRunner({ features: [...FEATURES, 'exec-read'] });
  const selected = await layerUnready(enabled(runner), undefined, KEY, undefined, linux);
  assert.equal(selected.supportsExecRead, true);
  const [{ descriptor }] = await runner.calls('check');
  assert.deepEqual(descriptor.exec.rules.map(rule => rule.action), ['provider', 'refuse', 'refuse', 'provider-read']);
  assert.equal(descriptor.harness.env.USE_BUILTIN_RIPGREP, '0');
});

test('the guest\'s `git` is run by a project machine that says it runs it, on a runner with `exec-read`, and is hidden otherwise', async t => {
  await fakeCli(t);
  const reads = await fakeRunner({ features: [...FEATURES, 'exec-read'] }), older = await fakeRunner(), directory = await scratch();
  const root = '/Users/me/repo', says = { root, readonlyPrograms: ['rg', 'git'] };
  for (const [runner, facts, gitRead] of [
    [reads, says, true],
    [older, says, false],
    // A catalog's probe, an older Coda on the project machine, one that does not run `git`, and a fact out of shape.
    [reads, undefined, false],
    [reads, { root }, false],
    [reads, { root, readonlyPrograms: ['rg'] }, false],
    [reads, { root, readonlyPrograms: 'git' }, false],
  ]) {
    const selected = await layerUnready(enabled(runner), undefined, KEY, undefined, { ...linux, directory, facts });
    assert.deepEqual([selected.supported, selected.gitRead], [true, gitRead], JSON.stringify(facts));
    // The check is of the description it will run.
    const { rules } = (await runner.calls('check')).at(-1).descriptor.exec;
    assert.deepEqual(rules.filter(rule => GIT.includes(rule.path)), gitRead ? READ : HIDDEN, JSON.stringify(facts));
  }
});

// What the project machine says of itself where it gives the session a directory of its own.
const TMP = '/Users/me/state/tmp/session-1', FACTS = { root: '/Users/me/repo', sessionTmp: TMP };
test('a session\'s own directory on the project machine: Claude Code\'s temporary files are there, that machine\'s tree around it', async t => {
  await fakeCli(t);
  const tree = await fakeRunner({ features: [...FEATURES, 'machine-tree'] }), older = await fakeRunner();
  const launch = { command: '/sdk/claude', args: [], env: { ...KEY, CLAUDE_CODE_TMPDIR: '/lender/tmp' } };
  const env = tmp => claudeDescriptor(launch, '/home', { ...linux, tmp }).harness.env;
  assert.equal(env().CLAUDE_CODE_TMPDIR, '/workspace/view/home/.tmp');
  assert.deepEqual(env(TMP), { ...env(), CLAUDE_CODE_TMPDIR: TMP, CLAUDE_CODE_SHELL_PREFIX: env().CLAUDE_CODE_SHELL_PREFIX.replace('/workspace/view/home', TMP) });
  // A path that would have to be quoted in the prefix stays out of it: the command then writes Claude Code's file there itself.
  assert.deepEqual(env("/Users/a b'/tmp"), { ...env(), CLAUDE_CODE_TMPDIR: "/Users/a b'/tmp" });
  assert.deepEqual(claudeDescriptor(launch, '/home', { ...linux, tmp: TMP }).requires.at(-1), 'machine-tree');

  const directory = await scratch();
  const choose = (runner, facts) => layerUnready(enabled(runner), undefined, KEY, undefined, { ...linux, directory, facts });
  const asked = async runner => (await runner.calls('check')).at(-1).descriptor;
  const chosen = await choose(tree, FACTS);
  assert.deepEqual([chosen.supported, chosen.tmp], [true, TMP]);
  assert.equal((await asked(tree)).harness.env.CLAUDE_CODE_TMPDIR, undefined);
  assert.ok((await asked(tree)).requires.includes('machine-tree'));
  // Any other directory of its root is that machine's, one the lender's own files are in too.
  const other = { root: '/var/lib/repo', sessionTmp: '/var/lib/coda/tmp/session-1' };
  assert.equal((await choose(tree, other)).tmp, other.sessionTmp);
  // An older Coda on the project machine, an older runner here, and paths the sandbox has for itself: as before.
  for (const [runner, facts] of [[tree, undefined], [tree, { root: FACTS.root }], [older, FACTS], [tree, { ...FACTS, root: '/workspace/repo' }],
    [tree, { ...FACTS, sessionTmp: '/run/user/1000/coda/session-1' }], [tree, { ...FACTS, root: '/usr/src/repo' }]]) {
    const plain = await choose(runner, facts);
    assert.deepEqual([plain.supported, plain.tmp], [true, undefined], JSON.stringify(facts));
    assert.ok(!(await asked(runner)).requires.includes('machine-tree'));
  }
  // What else is wanting is said as ever.
  const old = await fakeRunner({ version: '2.6.0', features: FEATURES.filter(feature => feature !== 'startup-files') });
  assert.match((await choose(old, FACTS)).message, /2\.7\.0/);
});

test('the check is told this user\'s XDG_RUNTIME_DIR where there is one, and nothing else of the environment', async t => {
  await fakeCli(t);
  const runner = await fakeRunner(), directory = await scratch();
  const env = { ...process.env };
  t.mock.property(process, 'env', env);
  for (const value of ['/run/user/1000', undefined, '']) {
    if (value === undefined) delete env.XDG_RUNTIME_DIR; else env.XDG_RUNTIME_DIR = value;
    await layerUnready(enabled(runner), undefined, KEY, undefined, { ...linux, directory });
  }
  assert.deepEqual((await runner.calls('check')).map(call => [call.environment, call.runtime]), [
    [['CODA_ISOLATED_DIR', 'XDG_RUNTIME_DIR'], '/run/user/1000'],
    [['CODA_ISOLATED_DIR'], undefined],
    [['CODA_ISOLATED_DIR'], undefined],
  ]);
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
  ['a runner without linux-native', { features: FEATURES.filter(feature => feature !== 'linux-native') }, 'feature-missing', /linux-native/],
]) test(`${name} refuses the session and never falls back`, async t => {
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
  session.isolation = 'nocturne';
  session.borrowed = { directory, isolated: {}, layer: { ...linux, unready: async () => refused } };
  await assert.rejects(session.chooseLayer({ root: '/repo' }), { message: refused.message, data: { reason: code } });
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
  session.isolation = 'nocturne';
  session.borrowed = { directory, isolated: {}, layer: { ...linux, unready: () => layerUnready(enabled(runner), undefined, KEY, undefined, { ...linux, directory }) } };
  await assert.rejects(session.chooseLayer({}), { message: '项目机没有给出工作区', data: { reason: 'workspace-missing' } });
  assert.equal(session.lent, undefined);
});

test('missing artifacts refuse the session, whichever way Core says so', async () => {
  const runner = await fakeRunner(), ready = candidate(runner.manifest);
  const reported = { ...ready, status: { enabled: true, state: 'unavailable', reasonCode: 'artifact-missing' } };
  const unresolved = { ...ready, verified: false, failureCode: 'artifact-missing', resolved: undefined };
  for (const missing of [reported, unresolved]) {
    for (const binding of [undefined, nocturne]) {
      const refused = await layerUnready([mcp, missing], undefined, KEY, binding, linux);
      assert.deepEqual([refused.supported, refused.code, refused.fallback], [false, 'artifact-missing', false]);
    }
  }
});

for (const [name, options, candidates, settings, isolation, state, reason] of [
  ['ready', {}, enabled, SETTING, 'os-sandbox', 'ready', 'Nocturne 就绪，借用经 Nocturne 运行'],
  ['a Nocturne plugin still switched off', {}, disabled, SETTING, 'os-sandbox', 'error', '出借机尚未放行 Nocturne'],
  ['unready', { check: refusedAt('ready', 'limits-unavailable', '设不了会话的硬限额'), code: 69 }, enabled, SETTING, 'os-sandbox', 'error', '设不了会话的硬限额'],
  ['a reason too long', { check: refusedAt('ready', 'limits-unavailable', '长'.repeat(300)), code: 69 }, enabled, SETTING, 'os-sandbox', 'error', '长'.repeat(200)],
  ['the built-in MCP, whatever Nocturne is', { check: null }, enabled, {}, 'app-sealed', 'ready', undefined],
  ['the built-in MCP, a setting unknown', { check: null }, enabled, { 'claude.lendIsolation': 'other' }, 'app-sealed', 'ready', undefined],
]) test(`the Linux catalog says what the lender does: ${name}`, async t => {
  await fakeCli(t);
  onLinux(t);
  const directory = await scratch(), runner = await fakeRunner(options);
  t.mock.property(process, 'env', { HOME: directory, ...KEY });
  const native = { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'claude', agent: 'claude-sdk' } };
  const host = createMockCoda({ plugin: { id: 'claude', state: directory }, records: [native], settings });
  t.after(async () => { await deactivate(); await host.close(); });
  await activate(host.coda);
  await sandboxProbe(host, candidates(runner));
  // The models are found meanwhile.
  await t.waitFor(async () => {
    const { capabilities, readiness } = (await host.coda.list('coda/agent-runtime@1'))[0].spec;
    assert.equal(capabilities.isolation, isolation);
    assert.deepEqual([readiness.installed, readiness.catalog.state, readiness.catalog.reason], [state === 'ready', state, reason]);
  }, { timeout: 10_000 });
  if (isolation === 'app-sealed') assert.deepEqual(await runner.calls(), []);
});

// The plugin on a lender, a Linux one once the test says so, and `make`: a borrower's session directory there, with `forget`, as Core has it forgotten.
async function lender(t) {
  await fakeCli(t);
  const state = await scratch();
  const host = createMockCoda({ plugin: { id: 'claude', state } });
  t.after(async () => { await deactivate(); await host.close(); });
  host.coda.isolated = { async stop() {} };
  host.coda.spawn = () => ({ stdout: { resume() {} }, stderr: { resume() {} }, exited: Promise.resolve({ code: 0 }) });
  await activate(host.coda);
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

test('forgetting a session removes its sandbox HOME and bindings with it, asking no runner and following no link', async t => {
  onLinux(t);
  t.mock.property(process, 'env', { ...KEY });
  const lending = await lender(t), runner = await fakeRunner(), outside = await scratch(), kept = join(outside, 'kept');
  await writeFile(kept, 'lender');
  for (const candidates of [enabled(runner), [mcp]]) {
    await sandboxProbe(lending.host, candidates);
    const { directory, forget } = await lending.make(), projects = join(sandboxHome(directory), '.claude/projects/-repo');
    await mkdir(projects, { recursive: true });
    await writeFile(join(projects, randomUUID() + '.jsonl'), '{}\n');
    await writeFile(bindingPath(directory, randomUUID()), JSON.stringify(nocturne));
    await symlink(outside, join(sandboxHome(directory), 'away'));
    await symlink(kept, join(sandboxHome(directory), 'file'));
    await forget();
    await assert.rejects(stat(directory), { code: 'ENOENT' });
  }
  assert.equal(await readFile(kept, 'utf8'), 'lender');
  assert.deepEqual(await runner.calls(), []);
});

const PROJECTS = '.claude/projects/-srv-my-repo';
const snapshot = JSON.stringify({ attachment: { type: 'prompt_snapshot', tools: [{ name: 'old' }], kept: 1 } });

test('the history in the sandbox\'s HOME: stale tools go once, a missing one is skipped, anything else in its place says so', async () => {
  const directory = await scratch(), id = randomUUID(), cwd = '/srv/my.repo';
  const history = () => new SandboxHistory({ directory });
  // The file's word stands over what the binding says, and looking for it makes nothing.
  const missing = new SandboxHistory({ directory, metadata: { hasHistory: true } });
  await missing.refreshTools(id, cwd);
  assert.equal(await missing.exists(id, cwd), false);
  assert.deepEqual(await readdir(directory), []);

  const projects = join(sandboxHome(directory), PROJECTS), file = join(projects, id + '.jsonl');
  await mkdir(projects, { recursive: true });
  const said = JSON.stringify({ type: 'user', message: { content: '说了 "prompt_snapshot"' } });
  await writeFile(file, said + '\n' + snapshot + '\n', { mode: 0o644 });
  await history().refreshTools(id, cwd);
  assert.equal(await readFile(file, 'utf8'), said + '\n' + JSON.stringify({ attachment: { type: 'prompt_snapshot', tools: [], kept: 1 } }) + '\n');
  const written = await stat(file);
  assert.equal(written.mode & 0o777, 0o600);
  await history().refreshTools(id, cwd);
  assert.equal((await stat(file)).ino, written.ino);
  assert.equal(await history().exists(id, cwd), true);
  assert.deepEqual(await readdir(projects), [id + '.jsonl']);
  // A session id that is not one names no file.
  assert.equal(await history().exists('../-srv-my-repo/' + id, cwd), false);

  await rm(file);
  await mkdir(file);
  await assert.rejects(history().exists(id, cwd), /无法读写/);
  await rm(file, { recursive: true });
  assert.equal(spawnSync('mkfifo', [file]).status, 0);
  await assert.rejects(history().refreshTools(id, cwd), /无法读写/);
});

test('no link the guest left in its HOME is followed, on the way to the history or at its end', async () => {
  const id = randomUUID(), cwd = '/srv/my.repo', names = ['home', ...PROJECTS.split('/'), id + '.jsonl'];
  for (let i = 0; i < names.length; i++) {
    // The lender's own files, laid out as the link needs to lead to one.
    const directory = await scratch(), outside = await scratch(), target = join(outside, ...names.slice(i));
    const reached = join(outside, ...names.slice(i)), link = join(directory, ...names.slice(0, i + 1));
    await mkdir(join(reached, '..'), { recursive: true });
    await writeFile(reached, snapshot + '\n');
    await mkdir(join(link, '..'), { recursive: true });
    await symlink(join(outside, names[i]), link);
    const history = new SandboxHistory({ directory });
    await assert.rejects(history.exists(id, cwd), /无法读写/, names[i]);
    await assert.rejects(history.refreshTools(id, cwd), /无法读写/, names[i]);
    assert.equal(await readFile(target, 'utf8'), snapshot + '\n');
  }
});

// A lender's file login: `other` is what else Claude Code keeps in the file.
const other = { mcpOAuth: { server: { accessToken: 'mcp-secret' } }, organizationUuid: 'org' };
const token = accessToken => ({ claudeAiOauth: { accessToken, refreshToken: 'refresh-' + accessToken } });
const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64');
async function login({ linked } = {}) {
  const storage = await scratch(), file = join(storage, '.credentials.json');
  const directory = linked ? await scratch() : storage, target = join(directory, linked ? 'kept.json' : '.credentials.json');
  const write = value => writeFile(target, typeof value === 'string' ? value : JSON.stringify(value));
  await write({ ...other, ...token('one') });
  if (linked) await symlink(target, file);
  let said = '';
  const auth = () => lendAuth({ CLAUDE_SECURESTORAGE_CONFIG_DIR: storage }, { write: text => { said += text; } },
    () => assert.fail('Linux has no /usr/bin/security'));
  return { file, target, lock: join(directory, '.storage-write.lock'), directory, write, auth, said: () => said,
    read: async () => JSON.parse(await readFile(target, 'utf8')) };
}

test('a Linux guest is given the Claude login alone, and what it writes back leaves the rest of the lender\'s file', async t => {
  onLinux(t);
  for (const linked of [false, true]) {
    const f = await login({ linked }), auth = f.auth();
    const first = await auth.readCredential();
    assert.equal(first.data, encoded(token('one')));
    // The lender's own changes beside the login are neither a conflict nor lost.
    await f.write({ ...other, added: 1, ...token('one') });
    assert.deepEqual(await auth.readCredential(), first);
    const saved = await auth.commitCredential({ expectedRevision: first.revision, data: encoded({ ...token('two'), mcpOAuth: 'guest' }) });
    assert.equal(saved.result, 'committed');
    assert.notEqual(saved.revision, first.revision);
    assert.deepEqual(await f.read(), { ...other, added: 1, ...token('two') });
    assert.deepEqual(await auth.readCredential(), { data: encoded(token('two')), revision: saved.revision });
    assert.equal((await stat(f.target)).mode & 0o777, 0o600);
    assert.equal((await lstat(f.file)).isSymbolicLink(), linked);
    // Neither the lock nor a temporary file is left.
    assert.deepEqual(await readdir(f.directory), [linked ? 'kept.json' : '.credentials.json']);
  }
});

test('a Linux login that is absent, not one, or damaged', async t => {
  onLinux(t);
  const f = await login(), auth = f.auth();
  for (const value of [other, { claudeAiOauth: {} }, { claudeAiOauth: null }, { claudeAiOauth: ['x'] }]) {
    await f.write(value);
    assert.deepEqual(await auth.readCredential(), { data: null });
  }
  for (const text of ['sk-ant-secret', '[]', 'null']) {
    await f.write(text);
    await assert.rejects(auth.readCredential(), error => /凭据文件无效/.test(error.message) && !error.message.includes('sk-ant'));
  }
  await rm(f.target);
  assert.deepEqual(await auth.readCredential(), { data: null });
});

test('a Linux write-back is refused for a deletion, a login that is none or gone, and conflicts with one changed', async t => {
  onLinux(t);
  const f = await login(), one = f.auth(), two = f.auth();
  const [first, second] = [await one.readCredential(), await two.readCredential()];
  const commit = (auth, { revision }, data) => auth.commitCredential({ expectedRevision: revision, data });
  assert.equal((await commit(one, first, null)).result, 'rejected');
  assert.match(f.said(), /不删除/);
  for (const data of [encoded(other), encoded([]), encoded({ claudeAiOauth: {} }), Buffer.from('oops').toString('base64')])
    assert.deepEqual(await commit(one, first, data), { result: 'rejected', reason: 'Claude 登录凭据格式无效' });
  assert.deepEqual(await f.read(), { ...other, ...token('one') });
  // Two sessions refresh at once: one is written, the other told so.
  const results = await Promise.all([commit(one, first, encoded(token('a'))), commit(two, second, encoded(token('b')))]);
  assert.deepEqual(results.map(({ result }) => result).sort(), ['committed', 'conflict']);
  assert.deepEqual(await f.read(), { ...other, ...token(results[0].result === 'committed' ? 'a' : 'b') });
  const gone = { result: 'rejected', reason: '出借机 Claude 登录已退出' };
  const latest = await one.readCredential();
  await f.write(other);
  assert.deepEqual(await commit(one, latest, encoded(token('c'))), gone);
  assert.deepEqual(await f.read(), other);
  await rm(f.target);
  assert.deepEqual(await commit(one, latest, encoded(token('c'))), gone);
  assert.deepEqual(await readdir(f.directory), []);
});

test('a Linux write-back waits for Claude Code\'s own lock, compares under it, and takes over one left for 15 s', async t => {
  onLinux(t);
  const f = await login(), auth = f.auth(), first = await auth.readCredential();
  const commit = signal => auth.commitCredential({ expectedRevision: first.revision, data: encoded(token('two')) }, signal);
  await mkdir(f.lock);
  await assert.rejects(commit(AbortSignal.timeout(150)));
  assert.ok((await stat(f.lock)).isDirectory(), 'the lock of another is left');
  // What its holder wrote meanwhile is seen.
  const waiting = commit();
  await delay(100);
  await f.write({ ...other, ...token('host') });
  await rm(f.lock, { recursive: true });
  assert.deepEqual(await waiting, { result: 'conflict' });
  await f.write({ ...other, ...token('one') });
  const { revision } = await auth.readCredential();
  await mkdir(f.lock);
  const old = new Date(Date.now() - 16_000);
  await utimes(f.lock, old, old);
  assert.equal((await auth.commitCredential({ expectedRevision: revision, data: encoded(token('two')) })).result, 'committed');
  await assert.rejects(stat(f.lock), { code: 'ENOENT' });
});

for (const at of ['stat', 'readdir']) test(`of two that find one lock abandoned, only one commits at a time, the other held at its ${at}`, async t => {
  onLinux(t);
  const f = await login(), auths = [f.auth(), f.auth()];
  const firsts = await Promise.all(auths.map(auth => auth.readCredential()));
  await mkdir(f.lock);
  await writeFile(join(f.lock, 'holder-old'), '');
  const old = new Date(Date.now() - 16_000);
  for (const path of [join(f.lock, 'holder-old'), f.lock]) await utimes(path, old, old);
  if (at === 'readdir') await rm(join(f.lock, 'holder-old')).then(() => utimes(f.lock, old, old));
  // Both have seen it abandoned before either goes on, and the second goes on only with the first in the middle of its commit.
  const seen = Promise.withResolvers(), committing = Promise.withResolvers();
  let looked = 0, inside = 0, most = 0, commits = 0;
  const look = files[at], rename = files.rename;
  const mocks = [t.mock.method(files, at, async (path, ...rest) => {
    const result = await look(path, ...rest);
    if (path !== f.lock || ++looked > 2) return result;
    if (looked === 2) { seen.resolve(); await committing.promise; } else await seen.promise;
    return result;
  }), t.mock.method(files, 'rename', async (from, to) => {
    if (to !== f.target) return rename(from, to);
    commits++;
    most = Math.max(most, ++inside);
    committing.resolve();
    await delay(200);
    await rename(from, to);
    inside--;
  })];
  syncBuiltinESMExports();
  t.after(() => { for (const { mock } of mocks) mock.restore(); syncBuiltinESMExports(); });
  const results = await Promise.all(auths.map((auth, i) =>
    auth.commitCredential({ expectedRevision: firsts[i].revision, data: encoded(token('new' + i)) })));
  assert.deepEqual([commits, most], [1, 1]);
  assert.deepEqual(results.map(({ result }) => result).sort(), ['committed', 'conflict']);
  assert.deepEqual(await f.read(), { ...other, ...token('new' + results.findIndex(({ result }) => result === 'committed')) });
  assert.deepEqual(await readdir(f.directory), ['.credentials.json']);
});

test('a lock abandoned by its age alone, its holder there, is waited for; one taken over meanwhile is not its former holder\'s to release', async t => {
  onLinux(t);
  const f = await login(), auth = f.auth(), { revision } = await auth.readCredential();
  const commit = signal => auth.commitCredential({ expectedRevision: revision, data: encoded(token('two')) }, signal);
  const theirs = join(f.lock, 'holder-theirs'), old = new Date(Date.now() - 16_000);
  await mkdir(f.lock);
  await writeFile(theirs, '');
  await utimes(f.lock, old, old);
  await assert.rejects(commit(AbortSignal.timeout(150)));
  assert.deepEqual(await readdir(f.directory), ['.credentials.json', '.storage-write.lock']);
  assert.deepEqual(await readdir(f.lock), ['holder-theirs']);

  await rm(f.lock, { recursive: true });
  const { rename } = files;
  const taken = t.mock.method(files, 'rename', async (from, to) => {
    await rename(from, to);
    if (to !== f.target) return;
    const [mine] = await readdir(f.lock);
    await rm(join(f.lock, mine));
    await writeFile(theirs, '');
  });
  syncBuiltinESMExports();
  t.after(() => { taken.mock.restore(); syncBuiltinESMExports(); });
  assert.equal((await commit()).result, 'committed');
  assert.deepEqual(await readdir(f.lock), ['holder-theirs']);
});

for (const [name, operation, abandoned, result] of [
  ['the look after its holder is written fails', 'readdir', false, 'EIO'],
  ['its staging directory cannot be removed', 'rm', false, 'committed'],
  ['it was taken over and its staging directory cannot be removed', 'rm', true, 'committed'],
]) test(`a lock is released though ${name}`, async t => {
  onLinux(t);
  const f = await login(), auth = f.auth(), old = new Date(Date.now() - 16_000);
  const commit = async accessToken => auth.commitCredential({ expectedRevision: (await auth.readCredential()).revision, data: encoded(token(accessToken)) });
  if (abandoned) await mkdir(f.lock).then(() => utimes(f.lock, old, old));
  const original = files[operation];
  let failed = 0;
  const failing = t.mock.method(files, operation, async (path, ...rest) => {
    if (!path.startsWith(f.lock)) return original(path, ...rest);
    failed++;
    throw Object.assign(new Error('injected'), { code: 'EIO' });
  });
  syncBuiltinESMExports();
  t.after(() => { failing.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(await commit('two').then(({ result }) => result, error => error.code), result);
  assert.equal(failed, 1);
  failing.mock.restore();
  syncBuiltinESMExports();
  await assert.rejects(stat(f.lock), { code: 'ENOENT' });
  assert.equal((await commit('three')).result, 'committed');
});

// A run that, its input ended, takes `ms` to write a refreshed login back and says what came of it; one told to stop says so.
const refreshing = ms => `
  const { Socket } = await import('node:net');
  const { createInterface } = await import('node:readline');
  const channel = new Socket({ fd: 4 }), send = message => channel.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
  let revision;
  createInterface({ input: channel }).on('line', line => {
    const { id, method, result, error } = JSON.parse(line);
    if (method === 'stop') { console.log('stopped'); process.exit(0); }
    if (id === 1) { revision = result.revision; send({ method: 'state', params: { phase: 'running' } }); }
    if (id === 2) { console.log(error ? 'failed' : result.result); process.exit(0); }
  });
  send({ method: 'readiness', params: { installed: true } });
  send({ id: 1, method: 'credential.read', params: { id: 'login', version: 'v1' } });
  process.stdin.resume().on('end', () => setTimeout(() => send({ id: 2, method: 'credential.commit', params: { id: 'login', version: 'v1',
    expectedRevision: revision, data: ${JSON.stringify(encoded(token('refreshed')))} } }), ${ms}));`;

test('a native login refreshed as its run is told to end is written back within 3 s; killed, or told again, it stops at once', { timeout: 60_000 }, async t => {
  onLinux(t);
  // The window passes only as the test says, however loaded the machine.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = await login(), home = await scratch();
  const started = async ms => {
    const runner = await fakeRunner({ run: refreshing(ms) }), running = Promise.withResolvers();
    const child = lendProcess({ command: '/sdk/claude', args: [], env: { CLAUDE_SECURESTORAGE_CONFIG_DIR: f.directory } },
      { ...linux, manifest: runner.manifest, directory: home, home, callback: 'http://127.0.0.1:9', onRunning: running.resolve });
    let said = '';
    child.stdout.on('data', chunk => { said += chunk; });
    const exited = once(child, 'exit');
    await running.promise;
    return { child, said: () => said, async ended() { await exited; return said.trim(); } };
  };
  const quick = await started(500);
  assert.equal(quick.child.kill('SIGTERM'), true);
  assert.equal(quick.child.killed, true);
  assert.equal(await quick.ended(), 'committed');
  assert.deepEqual(await f.read(), { ...other, ...token('refreshed') });

  const [slow, killed, twice] = await Promise.all([started(60_000), started(60_000), started(60_000)]);
  killed.child.kill('SIGKILL');
  twice.child.kill();
  twice.child.kill();
  assert.deepEqual(await Promise.all([killed.ended(), twice.ended()]), ['stopped', 'stopped']);
  slow.child.kill();
  t.mock.timers.tick(2999);
  await once(AbortSignal.timeout(200), 'abort');
  assert.equal(slow.said(), '');
  t.mock.timers.tick(1);
  assert.equal(await slow.ended(), 'stopped');
});

test('the isolated entry takes the setting it is started with, and says why Nocturne refuses', { timeout: 60_000 }, async t => {
  const entry = fileURLToPath(new URL('../../../plugins/claude/agent/isolated-entry.mjs', import.meta.url)), home = await scratch();
  const child = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'inherit'], env: { PATH: '/usr/bin:/bin', HOME: home, ...KEY,
    CODA_PLUGIN_STATE: home, CODA_ISOLATED_DIR: join(home, 'session'), CODA_ISOLATED_MCP: 'http://127.0.0.1:9',
    CODA_PLUGIN_SETTINGS: JSON.stringify(SETTING), CODA_AGENT_SANDBOX_CANDIDATES: JSON.stringify([mcp]) } });
  t.after(() => child.kill());
  let said = '';
  child.stdout.on('data', chunk => { said += chunk; });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/project', mcpServers: [] } }) + '\n');
  await t.waitFor(() => assert.ok(said.includes('\n')), { timeout: 30_000 });
  const { id, error } = JSON.parse(said.split('\n')[0]);
  assert.deepEqual([id, error], [1, { code: -32603, message: '出借机未安装 Nocturne 沙箱提供方', data: { reason: 'provider-missing' } }]);
});

test('what the lender keeps of a session changes only once it is written', async () => {
  const directory = await scratch(), id = randomUUID(), file = bindingPath(directory, id);
  const history = new SandboxHistory({ directory: join(directory, 'absent'), metadata: { ...nocturne } });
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
    // Claude Code asks a model it is moved to one token before it takes it.
    if (!payload.stream) return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'msg', type: 'message', role: 'assistant',
      model: payload.model, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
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
async function borrowing(t, { directory, runner, server, url, budget, names = ['workspace'], now, sessionTmp, readonlyPrograms }) {
  const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')).href);
  const env = { PATH: process.env.PATH, HOME: directory, CODA_PLUGIN_STATE: directory, DISABLE_AUTOUPDATER: '1', ANTHROPIC_BASE_URL: url, CODA_MCP_RETRY_BUDGET_MS: budget, ...KEY };
  const layout = await privateLayout(env, directory);
  t.mock.property(process, 'env', { ...process.env, CLAUDE_CONFIG_DIR: layout.env.CLAUDE_CONFIG_DIR });
  const quiet = new Writable({ write(chunk, encoding, done) { done(); } });
  const start = given => {
    const titles = [];
    const session = new ClaudeSession({ sdk, env, layout, environment: value => ({ ...value }), isolation: 'nocturne', now,
      borrowed: { directory, server, isolated: { signal: new AbortController().signal },
        initializeProvider: async () => ({ _meta: { coda: { projectEnvironment: { root: given, sessionTmp, readonlyPrograms } } } }),
        layer: { ...linux, unready: (signal, binding, facts) => layerUnready(enabled(runner), signal, env, binding, { ...linux, directory, facts }),
          spawn: (launch, onRunning, chosen) => lendProcess(launch, { ...linux, ...chosen, callback: 'http://127.0.0.1:9/callback',
            home: layout.env.HOME, directory, onRunning, stderr: quiet }) } } });
    session.client = { notify: async (method, { update }) => { if (update?.sessionUpdate === 'session_info_update') titles.push(update.title); } };
    t.after(() => session.close());
    const open = resume => session.open({ cwd: directory, _meta: { coda: { providerMcpNames: ['coda.workspace-files'], friendMcpNames: names } } }, resume);
    const say = async text => (await session.prompt({ sessionId: session.sessionId, prompt: [{ type: 'text', text }] })).stopReason;
    // Its Claude Code exits while nothing runs, and with it the runner's run.
    const exits = async () => { session.query.close(); while (session.phase !== 'sleeping') await delay(20, undefined, { signal: t.signal }); };
    return { session, titles, open, say, exits };
  };
  return { sdk, start };
}

test('a session whose first run failed after the runner made its HOME is forgotten whole', { timeout: 60_000 }, async t => {
  const root = await scratch(), runner = await fakeRunner({ root });
  const { host, make } = await lender(t), { directory, forget } = await make();
  await sandboxProbe(host, enabled(runner));
  const { start } = await borrowing(t, { directory, runner, server: await controller(t, true), url: 'http://127.0.0.1:9', budget: '500', names: ['workspace', 'coda'] });
  await assert.rejects(start(root).open(), /coda/);
  assert.equal((await runner.calls('run')).length, 1);
  assert.ok((await stat(sandboxHome(directory))).isDirectory());
  onLinux(t);
  await forget();
  await assert.rejects(stat(directory), { code: 'ENOENT' });
});

test('a session on a runner with `exec-read` is run with rg\'s rule', { timeout: 120_000 }, async t => {
  const directory = await scratch(), root = join(await scratch(), 'repo');
  await mkdir(root);
  const runner = await fakeRunner({ root, features: [...FEATURES, 'exec-read'] }), endpoint = await model(t), server = await controller(t);
  const { start } = await borrowing(t, { directory, runner, server, url: endpoint.url });
  const session = start(root);
  await session.open();
  assert.equal(await session.say('hello'), 'end_turn');
  const [{ descriptor }] = await runner.calls('run');
  assert.equal(descriptor.harness.env.USE_BUILTIN_RIPGREP, '0');
  assert.equal(descriptor.exec.rules.at(-1).action, 'provider-read');
  assert.deepEqual(descriptor.exec.rules.filter(rule => GIT.includes(rule.path)), HIDDEN);
});

test('a session whose project machine runs `git` for it is run with git\'s rules', { timeout: 120_000 }, async t => {
  const directory = await scratch(), root = join(await scratch(), 'repo');
  await mkdir(root);
  const runner = await fakeRunner({ root, features: [...FEATURES, 'exec-read'] }), endpoint = await model(t), server = await controller(t);
  const { start } = await borrowing(t, { directory, runner, server, url: endpoint.url, readonlyPrograms: ['git'] });
  const session = start(root);
  await session.open();
  assert.equal(await session.say('hello'), 'end_turn');
  const [{ descriptor }] = await runner.calls('run');
  assert.deepEqual(descriptor.exec.rules.filter(rule => GIT.includes(rule.path)), READ);
});

test('a session whose project machine gives it a directory keeps Claude Code\'s temporary files there, and is told how to search that machine', { timeout: 120_000 }, async t => {
  const directory = await scratch(), root = join(await scratch(), 'repo'), sessionTmp = await scratch();
  await mkdir(root);
  const runner = await fakeRunner({ root, features: [...FEATURES, 'machine-tree'] }), endpoint = await model(t), server = await controller(t);
  const { start } = await borrowing(t, { directory, runner, server, url: endpoint.url, sessionTmp });
  const session = start(root);
  await session.open();
  assert.equal(await session.say('hello'), 'end_turn');
  const [{ descriptor }] = await runner.calls('run');
  assert.ok(descriptor.requires.includes('machine-tree'));
  assert.equal(descriptor.harness.env.CLAUDE_CODE_TMPDIR, sessionTmp);
  assert.match(JSON.stringify(endpoint.requests.at(-1)), /工作区以外的目录/);
});

test('a run in the Linux sandbox past an hour is another before the next turn, going on as the session is set, but not while a task goes on', { timeout: 120_000 }, async t => {
  const directory = await scratch(), root = join(await scratch(), 'repo');
  await mkdir(root);
  const runner = await fakeRunner({ root }), endpoint = await model(t), server = await controller(t);
  let minutes = 0;
  const { start } = await borrowing(t, { directory, runner, server, url: endpoint.url, now: () => minutes * 60_000 });
  const { session, open, say } = start(root), { sessionId } = await open();
  const runs = () => runner.calls('run');
  assert.equal(await say('hello first turn'), 'end_turn');
  await session.configure('mode', 'plan');
  const before = endpoint.requests.at(-1).model;
  await session.configure('model', session.models.find(({ id }) => id !== session.current.model).id);
  minutes = 60;
  assert.equal(await say('hello within the hour'), 'end_turn');
  const chosen = endpoint.requests.at(-1).model;
  assert.notEqual(chosen, before);
  minutes = 61;
  session.waits.started({ task_id: 'bg', task_type: 'local_bash', is_backgrounded: true });
  assert.equal(await say('hello beside a task'), 'end_turn');
  assert.equal((await runs()).length, 1);
  session.waits.ended('bg', 'completed');
  session.waits.settled();
  assert.equal(await say('hello past the hour'), 'end_turn');
  const [, renewed, ...more] = await runs();
  assert.deepEqual(more, []);
  assert.ok(renewed.descriptor.harness.argv.includes(`--resume=${sessionId}`));
  const { model: ran, messages } = endpoint.requests.at(-1);
  assert.equal(ran, chosen);
  assert.equal(session.current.mode, 'plan');
  assert.match(renewed.descriptor.harness.argv.join(' '), /--permission-mode[ =]plan/);
  for (const text of ['hello first turn', 'hello within the hour', 'hello beside a task']) assert.ok(JSON.stringify(messages).includes(text), text);
  // Its hour runs from its own start.
  minutes = 121;
  assert.equal(await say('hello again'), 'end_turn');
  assert.equal((await runs()).length, 2);
  assert.equal(renewed.descriptor.limits.timeout, '4h');
});

test('a run in the Linux sandbox of a runner with timeout-optional has no limit and is never another for its age', { timeout: 120_000 }, async t => {
  const directory = await scratch(), root = join(await scratch(), 'repo');
  await mkdir(root);
  const runner = await fakeRunner({ root, features: [...FEATURES, 'timeout-optional'] }), endpoint = await model(t), server = await controller(t);
  let hours = 0;
  const { start } = await borrowing(t, { directory, runner, server, url: endpoint.url, now: () => hours * 3600_000 });
  const { open, say } = start(root);
  await open();
  assert.equal(await say('hello first turn'), 'end_turn');
  hours = 5;
  assert.equal(await say('hello five hours on'), 'end_turn');
  assert.deepEqual((await runner.calls('run')).map(run => 'timeout' in run.descriptor.limits), [false]);
});

test('a session in the Linux sandbox: one run for its turns, resumed once that has exited and once reopened, by its binding\'s cwd, history and title', { timeout: 240_000 }, async t => {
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
  assert.equal((await runner.calls('run')).length, 1);
  await first.exits();
  assert.equal(await first.say('hello after its exit'), 'end_turn');
  await first.session.close();
  const runs = await runner.calls('run');
  assert.deepEqual(runs.map(run => run.session), [directory, directory]);
  assert.ok(runs[1].descriptor.harness.argv.includes(`--resume=${sessionId}`));
  assert.match(runs[0].descriptor.harness.sha256, /^[a-f0-9]{64}$/);
  // Nothing of it is on the lender's side.
  assert.equal(await sdk.getSessionInfo(sessionId), undefined);

  // Tools a prompt recorded go before the session is resumed; where it runs is its binding's, whatever the project machine says now.
  const file = join(sandboxHome(directory), '.claude/projects', root.replace(/[^a-zA-Z0-9]/g, '-'), sessionId + '.jsonl');
  const stale = JSON.stringify({ attachment: { type: 'prompt_snapshot', tools: [{ name: 'stale_tool' }] } });
  await writeFile(file, await readFile(file, 'utf8') + stale + '\n');
  const again = start(moved);
  await again.open(sessionId);
  assert.equal(again.session.cwd, root);
  assert.ok(!(await readFile(file, 'utf8')).includes('stale_tool'));
  assert.equal(await again.say('hello third turn'), 'end_turn');
  assert.deepEqual(again.titles, ['Synthetic title']);
  const { messages } = endpoint.requests.at(-1);
  for (const text of ['hello first turn', 'hello second turn', 'hello after its exit', 'hello third turn']) assert.ok(JSON.stringify(messages).includes(text), text);
  await again.session.close();
  // The history was read here: the runner was asked to check and run alone.
  assert.deepEqual([...new Set((await runner.calls()).map(call => call.command))].sort(), ['check', 'run']);
  // A binding that says there is a history does not stand in for the file.
  await rm(file);
  await assert.rejects(start(root).open(sessionId), { message: '原生 Claude 会话不存在' });

  // One closed before its first turn has nothing to resume.
  const empty = start(root);
  const { sessionId: unused } = await empty.open();
  await empty.session.close();
  await assert.rejects(start(root).open(unused), { message: '原生 Claude 会话不存在' });
});

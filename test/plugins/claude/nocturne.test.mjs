// A borrowed Claude session in Nocturne (lend@1 transparent-stdio, README「Nocturne 出借」): the description of the SDK's launch, the
// choice between Nocturne and app-sealed, and turns through a fake `nocturne-lend` that runs the locked CLI on this machine.
import { candidate, mcp, probe as sandboxProbe } from '../../helpers/nocturne-fixture.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, hash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs, { rmSync } from 'node:fs';
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { sdkEnvironment } from '../../../plugins/claude/agent/auth.mjs';
import { lendAuth } from '../../../plugins/claude/agent/lend-auth.mjs';
import { ClaudeSession } from '../../../plugins/claude/agent/session.mjs';
import { privateLayout } from '../../../plugins/claude/agent/private.mjs';
import { claudeBinary } from '../../../plugins/claude/scripts/sign-in.mjs';
import { claudeDescriptor, currentLogin, layerUnready, lendProcess } from '../../../plugins/claude/agent/layer.mjs';
import { activate, deactivate } from '../../../plugins/claude/friend-runtime.mjs';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { resolveFrom } from '../plugin.mjs';
import { FILES_SERVER, fakeProject, refusal } from '../antigravity/fake-project-files.mjs';

// The Mac lender's way, whatever runs the tests: linux-native.test.mjs has the Linux one.
const mac = { linux: false };
const SETTING = { 'claude.lendIsolation': 'nocturne' };
const onMac = t => t.mock.property(process, 'platform', 'darwin');
const layerMessage = async (manifest, signal, env) => (await layerUnready([candidate(manifest)], signal, env, undefined, mac)).message;
const PROVIDER = 'coda.workspace-files';
const FORWARDED = { path: '/bin/zsh', action: 'provider' };
const FEATURES = ['credentials', 'credential-writeback', 'workspace', 'transparent-stdio', 'project-root', 'mcp-forward', 'linux-native',
  'exec-read', 'startup-files'];
const without = feature => FEATURES.filter(name => name !== feature);
const GIT = ['/usr/bin/git', '/bin/git'];
const GIT_READ = GIT.map(path => ({ path, action: 'provider-read', program: 'git', local: '/usr/bin/false', argv0: 'false' }));

// Removed as the file ends: a test's `after`s run in order, so one here would come before its session is closed, while Claude
// Code may still be writing into the directory.
const scratches = new Set();
process.once('exit', () => { for (const directory of scratches) rmSync(directory, { recursive: true, force: true }); });
async function scratch() {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'claude-layer-')));
  scratches.add(directory);
  return directory;
}

const cli = 'synthetic Claude CLI', sha256 = hash('sha256', cli);
const fixtureSdk = new URL('./fixture-sdk.mjs', import.meta.url).href;

// A release directory whose `nocturne-lend` reports `features` and, on `run`, logs the description it is given and runs the
// harness here, where it is of the pinned digest: the guest's HOME is `$CODA_ISOLATED_DIR/home` (said to the SDK by its guest path),
// its cwd `root`, its TCP redirections made back into addresses. `locked` leaves the CLI
// the locked SDK's. With `project` (fake-project-files.mjs), the shell its `exec.rules` forward, found by its bare name first on the
// PATH, is started there through `files__spawn`, as that machine's login shell; every other one runs here.
async function fakeRelease(t, features, root, { locked, project } = {}) {
  const dir = await scratch(), log = join(dir, 'runs.jsonl');
  const binary = join(dir, 'claude');
  await writeFile(binary, cli);
  // Redirect only the readiness probe. Turn tests still launch the locked SDK's CLI.
  const hooks = !locked && registerHooks({ resolve(id, context, next) {
    if (id === '@anthropic-ai/claude-agent-sdk' && (context.parentURL.endsWith('/scripts/sign-in.mjs') || context.parentURL.endsWith('/friend-runtime.mjs')))
      return { shortCircuit: true, url: fixtureSdk };
    if (context.parentURL === fixtureSdk && id.startsWith('@anthropic-ai/claude-agent-sdk-')) return { shortCircuit: true, url: pathToFileURL(binary).href };
    return next(id, context);
  } });
  if (hooks) t.after(() => hooks.deregister());
  const script = `#!${process.execPath}
import { spawn } from 'node:child_process';
import { appendFileSync, createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hash } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
if (process.argv[2] === 'version') {
  console.log(JSON.stringify({ schema: 'nocturne-lend-version@1', protocols: ['lend@1'], features: ${JSON.stringify(features)} }));
  process.exit(0);
}
const descriptor = JSON.parse(readFileSync(3, 'utf8'));
const home = join(process.env.CODA_ISOLATED_DIR, 'home'), root = ${JSON.stringify(root)};
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ descriptor, callback: process.env.CODA_ISOLATED_MCP, pid: process.pid }) + '\\n');
const host = value => Object.entries(descriptor.network?.tcp ?? {}).reduce((text, [from, to]) => text.replaceAll(from, to), value)
  .replaceAll('/workspace/view/home', home);
for (const name of ['.tmp', ...descriptor.home?.directories ?? []]) mkdirSync(join(home, name), { recursive: true });
for (const [name, text] of Object.entries(descriptor.home?.files ?? {})) writeFileSync(join(home, name), host(text));
const channel = createWriteStream(null, { fd: 4 });
const notify = (method, params) => channel.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\\n');
const { source, sha256 } = descriptor.harness;
if (sha256 && hash('sha256', readFileSync(source)) !== sha256) {
  notify('readiness', { installed: false, message: '出借机的 Claude Code 与插件钉住的摘要不符' });
  channel.end(() => process.exit(69));
  await new Promise(() => {});
}
notify('readiness', { installed: true });
const PATH = ${JSON.stringify(project ? `${join(dir, 'project')}:/usr/bin:/bin` : '/usr/bin:/bin')};
// Claude Code's shell is a login one, whose /etc/profile here (none in the guest) sets a PATH of its own.
writeFileSync(join(home, '.bash_profile'), \`PATH='\${PATH}'\\n\`);
const env = { HOME: home, TMPDIR: join(home, '.tmp'), PATH,
  ...Object.fromEntries(Object.entries(descriptor.harness.env).map(([name, value]) => [name, host(value)])) };
const child = spawn(descriptor.harness.source, descriptor.harness.argv.map(host), { cwd: root, env, stdio: ['pipe', 'pipe', 'inherit'] });
notify('state', { phase: 'running', projectEnvironment: { aligned: true, root, shell: '/bin/bash', platform: 'linux' } });
createInterface({ input: process.stdin }).on('line', line => child.stdin.write(line.replaceAll('/workspace/view/home', home) + '\\n')).on('close', () => child.stdin.end());
createInterface({ input: child.stdout }).on('line', line => process.stdout.write(line.replaceAll(home, '/workspace/view/home') + '\\n'));
child.on('close', code => {
  notify('state', { phase: 'exited', exit: { code, signal: null } });
  channel.end(() => process.exit(code ?? 1));
});
`;
  await writeFile(join(dir, 'nocturne-lend'), script);
  await chmod(join(dir, 'nocturne-lend'), 0o755);
  if (project) {
    await mkdir(join(dir, 'project'));
    await writeFile(join(dir, 'project', basename(FORWARDED.path)), `#!${process.execPath}
const call = async (op, args) => {
  const response = await fetch(${JSON.stringify(`${project.url}/${FILES_SERVER}`)}, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'files__' + op, arguments: args } }) });
  return JSON.parse((await response.json()).result.content[0].text);
};
(async () => {
  const { error, process: id } = await call('spawn', { path: '/bin/bash', argv: ['/bin/bash', ...process.argv.slice(2)], cwd: '', env: {}, stdout: 'pipe', stderr: 'pipe' });
  if (error) { console.error(error); process.exit(126); }
  await Promise.all(['stdout', 'stderr'].map(async stream => {
    for (let said; !(said = await call('output', { process: id, stream, length: 65536 })).eof;) process[stream].write(Buffer.from(said.data, 'base64'));
  }));
  process.exit((await call('wait', { process: id })).exit ?? 1);
})();
`, { mode: 0o755 });
  }
  await writeFile(join(dir, 'nocturne'), 'nocturne', { mode: 0o755 });
  const artifact = async name => {
    const bytes = await readFile(join(dir, name));
    return { name, path: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const manifest = JSON.stringify({ schema: 'nocturne-release@1', artifacts: [await artifact('nocturne-lend'), await artifact('nocturne')] });
  await writeFile(join(dir, 'manifest.json'), manifest);
  const runs = async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { dir, binary, manifest: { path: join(dir, 'manifest.json'), sha256: hash('sha256', manifest) }, runs };
}

test('the SDK\'s launch as a lend@1 description: the guest\'s paths, its loopback by name, only Claude Code\'s variables', async t => {
  const dir = await scratch(), home = join(dir, 'claude-private', 'home');
  await mkdir(join(dir, 'claude-tmp', 'mcp'), { recursive: true });
  const config = join(dir, 'claude-tmp', 'mcp', 'mcp.json');
  await writeFile(config, JSON.stringify({ mcpServers: { controller: { type: 'http', url: 'http://127.0.0.1:4100/abc', timeout: 660000 },
    other: { type: 'http', url: 'http://127.0.0.1:4100/abc/other' } } }));
  const command = '/sdk/claude-agent-sdk-darwin-arm64/claude';
  const descriptor = claudeDescriptor({ command, args: ['--output-format', 'stream-json', '--resume=11111111-1111-4111-8111-111111111111',
    '--mcp-config', config, '--debug-file', join(home, 'debug.log'), '--settings', '{"a":1}'],
  env: { PATH: '/usr/bin', HOME: home, TMPDIR: join(dir, 'claude-tmp'), PWD: join(dir, 'claude-private', 'workspace'), USER: 'lender',
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_CODE_TMPDIR: join(dir, 'claude-tmp'), CLAUDE_SECURESTORAGE_CONFIG_DIR: '/Users/lender/.claude',
    CLAUDE_CODE_ENTRYPOINT: 'coda', ANTHROPIC_API_KEY: 'sk-ant-fake', ANTHROPIC_BASE_URL: 'http://localhost:4200', CODA_TOKEN: 'secret',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false', SHELL: '/bin/bash', TZ: 'Asia/Tokyo', LANG: 'zh_CN.UTF-8' } }, home, mac);
  assert.deepEqual(descriptor.requires, ['workspace', 'transparent-stdio']);
  // Nothing the runner refuses the description for.
  assert.deepEqual(Object.keys(descriptor), ['schema', 'name', 'requires', 'harness', 'home', 'view', 'exec', 'network', 'startupFiles']);
  assert.deepEqual(Object.keys(descriptor.harness), ['source', 'sha256', 'argv', 'env']);
  assert.equal(descriptor.harness.source, command);
  assert.deepEqual(descriptor.harness.argv, ['--output-format', 'stream-json', '--resume=11111111-1111-4111-8111-111111111111',
    '--mcp-config', '/workspace/view/home/.coda-mcp.json', '--debug-file', '/workspace/view/home/debug.log', '--settings', '{"a":1}']);
  const { CLAUDE_CODE_SHELL_PREFIX: prefix, ...guestEnv } = descriptor.harness.env;
  assert.match(prefix, /^\/bin\/sh -c '.*; exec zsh "-c" "\$s"' sh$/);
  assert.ok(!prefix.slice(prefix.indexOf(' -c') + 3).includes(' -'));
  assert.deepEqual(guestEnv, { CLAUDE_CONFIG_DIR: '/workspace/view/home/.claude', CLAUDE_CODE_TMPDIR: '/workspace/view/home/.tmp',
    CLAUDE_CODE_ENTRYPOINT: 'coda', ANTHROPIC_API_KEY: 'sk-ant-fake', ANTHROPIC_BASE_URL: 'http://loopback.nocturne.test:4200',
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false', SHELL: '/bin/bash', TZ: 'Asia/Tokyo', CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1' });
  assert.deepEqual(JSON.parse(descriptor.home.files['.coda-mcp.json']), { mcpServers: {
    controller: { type: 'http', url: 'http://loopback.nocturne.test:4100/abc', timeout: 660000 },
    other: { type: 'http', url: 'http://loopback.nocturne.test:4100/abc/other' } } });
  assert.deepEqual(descriptor.home.directories, ['.claude']);
  assert.deepEqual(descriptor.network, { tcp: { 'loopback.nocturne.test:4100': '127.0.0.1:4100', 'loopback.nocturne.test:4200': '127.0.0.1:4200' } });
  assert.equal(descriptor.credentials, undefined);
  assert.equal(descriptor.home.files['.claude/shell-snapshots'], '');
  // Named for a runner that reads ahead, never required.
  assert.ok(descriptor.startupFiles.includes('CLAUDE.md') && descriptor.startupFiles.includes('.claude/settings.json'));
  assert.ok(descriptor.startupFiles.includes('.claude/skills'));
  assert.deepEqual(descriptor.exec, { rules: [{ path: '/usr/bin/security', action: 'refuse', errno: 'ENOENT' }, FORWARDED], env: { inherit: ['TERM', 'LANG'] } });
  for (const path of ['/bin', '/bin/sh', '/bin/bash', '/bin/zsh']) assert.ok(!descriptor.view.absent.includes(path));
  assert.ok(!JSON.stringify(descriptor).includes(dir));
});

test('only native login grants security and the fallback file, under the guest identity', async () => {
  const home = await scratch(), env = { HOME: home, USER: 'lender', CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CLAUDE_SECURESTORAGE_CONFIG_DIR: '/storage' };
  const describe = env => claudeDescriptor({ command: '/sdk/claude', args: [], env }, home, mac);
  const descriptor = describe(env);
  assert.deepEqual(descriptor.requires, ['workspace', 'transparent-stdio', 'credentials', 'credential-writeback']);
  assert.deepEqual(descriptor.exec.rules, [{ path: '/usr/bin/security', action: 'provider' }, FORWARDED]);
  assert.ok(!descriptor.view.absent.includes('/usr/bin/security'));
  assert.deepEqual(descriptor.credentials, [{ id: 'login', version: 'v1', format: 'json', writeback: true,
    path: '/workspace/view/home/.claude/.credentials.json', keychainService: 'Claude Code-credentials-a77a4a5f',
    keychainAccount: descriptor.harness.env.USER }]);
  assert.ok(descriptor.harness.env.USER);
  assert.doesNotMatch(JSON.stringify(descriptor), /lender|storage/);
  const file = join(home, 'token');
  await writeFile(file, 'sk-ant-oat01-synthetic', { mode: 0o600 });
  const token = await sdkEnvironment({ ...env, CODA_CLAUDE_OAUTH_TOKEN_FILE: file, CLAUDE_CODE_USE_VERTEX: '1' });
  for (const [name, source] of [['ANTHROPIC_AUTH_TOKEN', { ...env, ANTHROPIC_AUTH_TOKEN: 'synthetic' }], ['CLAUDE_CODE_OAUTH_TOKEN', token]]) {
    const launch = describe(source);
    assert.equal(launch.credentials, undefined);
    assert.equal(launch.harness.env[name], source[name]);
    assert.equal(launch.exec.rules[0].action, 'refuse');
  }
});

test('on macOS the guest\'s `git` is run by the project machine only where that machine says so and the runner takes a local of its own', async t => {
  const { manifest } = await fakeRelease(t, [...FEATURES, 'exec-read-local'], '/'), older = await fakeRelease(t, FEATURES, '/');
  const bare = await fakeRelease(t, [...without('exec-read'), 'exec-read-local'], '/');
  const home = await scratch(), root = '/Users/me/repo', says = { root, readonlyPrograms: ['git'] };
  for (const env of [{ ANTHROPIC_API_KEY: 'k' }, { CLAUDE_CONFIG_DIR: join(home, '.claude') }]) {
    const describe = gitRead => claudeDescriptor({ command: '/sdk/claude', args: [], env }, home, { ...mac, gitRead });
    const plain = describe(false), reads = describe(true);
    assert.equal(JSON.stringify(describe(undefined)), JSON.stringify(plain));
    assert.ok(GIT.every(path => plain.view.absent.includes(path)));
    assert.ok(plain.exec.rules.every(rule => !GIT.includes(rule.path)));
    // Those two alone leave what is absent, and their rules alone join the others.
    assert.deepEqual(reads, { ...plain, view: { absent: plain.view.absent.filter(path => !GIT.includes(path)) },
      exec: { ...plain.exec, rules: [...plain.exec.rules, ...GIT_READ] } });
  }
  for (const [release, facts, gitRead] of [
    [manifest, says, true],
    // A runner of before: it would refuse the whole description.
    [older.manifest, says, false],
    [bare.manifest, says, false],
    [manifest, undefined, false],
    [manifest, { root }, false],
    [manifest, { root, readonlyPrograms: ['rg'] }, false],
    [manifest, { root, readonlyPrograms: 'git' }, false],
  ]) {
    const selected = await layerUnready([candidate(release)], undefined, { ANTHROPIC_API_KEY: 'k' }, undefined, { ...mac, facts });
    assert.deepEqual([selected.supported, selected.gitRead], [true, gitRead], JSON.stringify(facts));
  }
});

test('on macOS the description is the same with and without `exec-read`', async () => {
  const home = await scratch();
  for (const env of [{ ANTHROPIC_API_KEY: 'k' }, { CLAUDE_CONFIG_DIR: join(home, '.claude') }]) {
    const describe = execRead => claudeDescriptor({ command: '/sdk/claude', args: [], env }, home, { ...mac, execRead });
    const reads = describe(true);
    assert.equal(JSON.stringify(reads), JSON.stringify(describe(false)));
    assert.equal(reads.harness.env.USE_BUILTIN_RIPGREP, undefined);
    assert.ok(reads.exec.rules.every(rule => rule.action !== 'provider-read'));
  }
});

const encoded = value => Buffer.from(value).toString('base64');

test('native login reads and refreshes the lender keychain with an opaque revision, never deletes', async t => {
  onMac(t);
  const directory = await scratch();
  for (const [override, suffix] of [[undefined, '-01d0ea69'], ['/storage', '-3718024f'], ['', '']]) {
    const layout = await privateLayout({ CLAUDE_CONFIG_DIR: '/config', CLAUDE_SECURESTORAGE_CONFIG_DIR: override }, directory);
    const service = 'Claude Code-credentials' + suffix;
    let value = '{"login":1}', writes = 0, log = '';
    const auth = lendAuth({ ...layout.env, USER: 'lender' }, { write: text => { log += text; } }, async (args, signal, input) => {
      if (!input) {
        assert.deepEqual(args, ['find-generic-password', '-a', 'lender', '-w', '-s', service]);
        return value;
      }
      assert.deepEqual(args, ['-i']);
      assert.equal(input, 'add-generic-password -U -a "lender" -s "' + service + '" -X "' + Buffer.from('{"login":2}').toString('hex') + '"\n');
      writes++;
      value = '{"login":2}';
    });
    const first = await auth.readCredential();
    assert.equal(first.data, encoded(value));
    const saved = await auth.commitCredential({ expectedRevision: first.revision, data: encoded('{"login":2}') });
    assert.equal(saved.result, 'committed');
    assert.notEqual(saved.revision, first.revision);
    assert.deepEqual(await auth.readCredential(), { data: encoded('{"login":2}'), revision: saved.revision });
    value = '{"login":3}';
    assert.equal((await auth.commitCredential({ expectedRevision: saved.revision, data: first.data })).result, 'conflict');
    const latest = await auth.readCredential();
    assert.equal((await auth.commitCredential({ expectedRevision: latest.revision, data: null })).result, 'rejected');
    assert.match(log, /不删除/);
    assert.equal(value, '{"login":3}');
    assert.equal(writes, 1);
  }
});

test('the lender\'s login is another once it is renewed, replaced or gone, and is not read where Claude Code is given its credentials', async t => {
  onMac(t);
  const env = { CLAUDE_SECURESTORAGE_CONFIG_DIR: await scratch(), USER: 'lender' };
  let item = { claudeAiOauth: { accessToken: 'one' }, mcpOAuth: { a: 1 } };
  let reads = 0;
  const login = given => currentLogin({ ...env, ...given }, undefined, async () => {
    reads++;
    if (item) return JSON.stringify(item);
    throw Object.assign(new Error('not found'), { code: 44 });
  });
  const first = await login();
  assert.match(first, /^[a-f0-9]{64}$/);
  item = { ...item, mcpOAuth: { a: 2 } };
  assert.equal(await login(), first);
  // When its subscription was last verified is no other login, whether that appears, changes or goes; its other fields are.
  for (const at of [1, 2, undefined]) {
    item = { claudeAiOauth: { accessToken: 'one', subscriptionTypeVerifiedAt: at } };
    assert.equal(await login(), first);
  }
  for (const other of [{ expiresAt: 1 }, { subscriptionType: 'max' }, { subscriptionTypeSource: 'synthetic' }]) {
    item = { claudeAiOauth: { accessToken: 'one', ...other } };
    assert.notEqual(await login(), first);
  }
  item = { claudeAiOauth: { accessToken: 'two' } };
  assert.match(await login(), /^[a-f0-9]{64}$/);
  assert.notEqual(await login(), first);
  reads = 0;
  assert.equal(await login({ ANTHROPIC_API_KEY: 'synthetic' }), undefined);
  assert.equal(reads, 0);
  item = null;
  assert.equal(await login(), undefined);
});

test('a fallback file commit updates only the original file and refuses deletion or a changed login source', async t => {
  onMac(t);
  const storage = await scratch(), file = join(storage, '.credentials.json');
  let item;
  const auth = lendAuth({ CLAUDE_SECURESTORAGE_CONFIG_DIR: storage, USER: 'lender' }, quiet, async () => {
    if (item) return item;
    throw Object.assign(new Error('not found'), { code: 44 });
  });
  assert.deepEqual(await auth.readCredential(), { data: null });
  await writeFile(file, '{"login":1}');
  const first = await auth.readCredential();
  assert.equal(first.data, encoded('{"login":1}'));
  const saved = await auth.commitCredential({ expectedRevision: first.revision, data: encoded('{"login":2}') });
  assert.equal(saved.result, 'committed');
  assert.equal((await auth.commitCredential({ expectedRevision: saved.revision, data: null })).result, 'rejected');
  item = '{"login":2}';
  assert.equal((await auth.commitCredential({ expectedRevision: saved.revision, data: first.data })).result, 'conflict');
  assert.equal(await readFile(file, 'utf8'), '{"login":2}');
});

test('lendProcess reports login marks matching currentLogin only on committed writeback, not on read, conflict, or rejection', { timeout: 30_000 }, async t => {
  onMac(t);
  const dir = await scratch(), home = join(dir, 'home'), storage = join(dir, 'storage');
  await mkdir(home);
  await mkdir(storage);
  const runnerScript = `#!${process.execPath}
import { Socket } from 'node:net';
import { createInterface } from 'node:readline';
if (process.argv[2] === 'version') {
  console.log(JSON.stringify({ schema: 'nocturne-lend-version@1', protocols: ['lend@1'], features: ${JSON.stringify(FEATURES)} }));
  process.exit(0);
}
const channel = new Socket({ fd: 4 }), send = message => channel.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const outcomes = [];
let rev1, rev2;
createInterface({ input: channel }).on('line', line => {
  const { id, result } = JSON.parse(line);
  if (id === 1) {
    if (!result.data) { console.log(JSON.stringify({ read: result })); process.exit(0); }
    rev1 = result.revision;
    send({ id: 2, method: 'credential.commit', params: { id: 'login', version: 'v1', expectedRevision: rev1,
      data: Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: 'two' }, mcpOAuth: { a: 2 } })).toString('base64') } });
  } else if (id === 2) {
    outcomes.push(result.result);
    rev2 = result.revision;
    send({ id: 3, method: 'credential.commit', params: { id: 'login', version: 'v1', expectedRevision: rev1,
      data: Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: 'stale' } })).toString('base64') } });
  } else if (id === 3) {
    outcomes.push(result.result);
    send({ id: 4, method: 'credential.commit', params: { id: 'login', version: 'v1', expectedRevision: rev2, data: null } });
  } else if (id === 4) {
    outcomes.push(result.result);
    send({ id: 5, method: 'credential.read', params: { id: 'login', version: 'v1' } });
  } else if (id === 5) {
    console.log(JSON.stringify({ outcomes, readAfterCommit: Boolean(result.data) }));
    process.exit(0);
  }
});
send({ method: 'readiness', params: { installed: true } });
send({ id: 1, method: 'credential.read', params: { id: 'login', version: 'v1' } });
`;
  await writeFile(join(dir, 'nocturne-lend'), runnerScript, { mode: 0o755 });
  await writeFile(join(dir, 'nocturne'), 'nocturne', { mode: 0o755 });
  const artifact = async name => {
    const bytes = await readFile(join(dir, name));
    return { name, path: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const manifestText = JSON.stringify({ schema: 'nocturne-release@1', artifacts: [await artifact('nocturne-lend'), await artifact('nocturne')] });
  await writeFile(join(dir, 'manifest.json'), manifestText);
  const manifest = { path: join(dir, 'manifest.json'), sha256: hash('sha256', manifestText) };

  let item = JSON.stringify({ claudeAiOauth: { accessToken: 'one' }, mcpOAuth: { a: 1 } });
  const security = async (_args, _signal, input) => {
    if (!input) {
      if (item !== null) return item;
      throw Object.assign(new Error('not found'), { code: 44 });
    }
    const hex = input.match(/-X "([0-9a-f]+)"/i)?.[1];
    item = Buffer.from(hex, 'hex').toString('utf8');
  };
  const env = { HOME: home, USER: 'lender', CLAUDE_CONFIG_DIR: join(home, '.claude'), CLAUDE_SECURESTORAGE_CONFIG_DIR: storage };
  const runOnce = async () => {
    const reported = [];
    let out = '';
    const child = lendProcess({ command: '/sdk/claude', args: [], env }, { manifest, callback: 'http://127.0.0.1:9/callback',
      home, onLogin: mark => reported.push(mark), security, stderr: quiet, ...mac });
    child.stdout.on('data', chunk => { out += chunk; });
    const [code] = await once(child, 'exit');
    assert.equal(code, 0);
    return { reported, payload: JSON.parse(out.trim()) };
  };

  const expectedFirst = await currentLogin(env, undefined, security);
  const firstRun = await runOnce();
  const expectedSecond = await currentLogin(env, undefined, security);
  assert.deepEqual(firstRun.payload, { outcomes: ['committed', 'conflict', 'rejected'], readAfterCommit: true });
  assert.notEqual(expectedSecond, expectedFirst);
  assert.deepEqual(firstRun.reported, [expectedSecond]);

  item = null;
  const loggedOutRun = await runOnce();
  assert.deepEqual(loggedOutRun.payload.read, { data: null });
  assert.deepEqual(loggedOutRun.reported, []);
});

test('a credential.read after an external login change or logout does not mask restarting the CLI on the next prompt', { timeout: 30_000 }, async t => {
  onMac(t);
  const dir = await scratch(), sessionDir = join(dir, 'session'), storage = join(dir, 'storage');
  await mkdir(sessionDir);
  await mkdir(storage);
  const runnerScript = `#!${process.execPath}
import { Socket } from 'node:net';
import { createInterface } from 'node:readline';
if (process.argv[2] === 'version') {
  console.log(JSON.stringify({ schema: 'nocturne-lend-version@1', protocols: ['lend@1'], features: ${JSON.stringify(FEATURES)} }));
  process.exit(0);
}
const channel = new Socket({ fd: 4 }), send = message => channel.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
let nextId = 1, revision;
const pending = new Map();
createInterface({ input: channel }).on('line', line => {
  const { id, method, result } = JSON.parse(line);
  if (method === 'stop') process.exit(0);
  const kind = pending.get(id);
  if (!kind) return;
  pending.delete(id);
  if (kind === 'read') {
    revision = result.revision;
    console.log('read:' + Boolean(result.data));
  } else if (kind === 'commit') {
    if (result.revision) revision = result.revision;
    console.log('commit:' + result.result);
  }
});
createInterface({ input: process.stdin }).on('line', line => {
  const id = nextId++;
  if (line === 'read') {
    pending.set(id, 'read');
    send({ id, method: 'credential.read', params: { id: 'login', version: 'v1' } });
  } else if (line.startsWith('commit:')) {
    const token = line.slice('commit:'.length);
    pending.set(id, 'commit');
    send({ id, method: 'credential.commit', params: { id: 'login', version: 'v1', expectedRevision: revision,
      data: Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: token, subscriptionTypeVerifiedAt: 1 }, mcpOAuth: { a: 1 } })).toString('base64') } });
  }
});
send({ method: 'readiness', params: { installed: true } });
send({ method: 'state', params: { phase: 'running', projectEnvironment: { aligned: true, root: ${JSON.stringify(sessionDir)} } } });
`;
  await writeFile(join(dir, 'nocturne-lend'), runnerScript, { mode: 0o755 });
  await writeFile(join(dir, 'nocturne'), 'nocturne', { mode: 0o755 });
  const artifact = async name => {
    const bytes = await readFile(join(dir, name));
    return { name, path: name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  };
  const manifestText = JSON.stringify({ schema: 'nocturne-release@1', artifacts: [await artifact('nocturne-lend'), await artifact('nocturne')] });
  await writeFile(join(dir, 'manifest.json'), manifestText);
  const manifest = { path: join(dir, 'manifest.json'), sha256: hash('sha256', manifestText) };

  let item = JSON.stringify({ claudeAiOauth: { accessToken: 'account-a' } });
  const security = async (_args, _signal, input) => {
    if (!input) {
      if (item !== null) return item;
      throw Object.assign(new Error('not found'), { code: 44 });
    }
    const hex = input.match(/-X "([0-9a-f]+)"/i)?.[1];
    item = Buffer.from(hex, 'hex').toString('utf8');
  };

  const { fixtureSdk: makeFixtureSdk } = await import('./fixture-sdk.mjs');
  const fixture = makeFixtureSdk(), launches = [];
  const env = { HOME: sessionDir, USER: 'lender', CLAUDE_SECURESTORAGE_CONFIG_DIR: storage };
  const layout = await privateLayout(env, sessionDir);
  const askRunner = (child, command) => new Promise(resolve => {
    let buffer = '';
    const onData = chunk => {
      buffer += chunk;
      const nl = buffer.indexOf('\n');
      if (nl !== -1) { child.stdout.off('data', onData); resolve(buffer.slice(0, nl)); }
    };
    child.stdout.on('data', onData);
    child.stdin.write(command + '\n');
  });
  const sdk = { ...fixture, query(input) {
    const query = fixture.query(input);
    const child = input.options.spawnClaudeCodeProcess({ command: '/sdk/claude', args: [], cwd: sessionDir, env: input.options.env });
    const close = query.close.bind(query);
    query.close = () => { close(); child.kill(); };
    launches.push({ query, child });
    return query;
  } };
  const session = new ClaudeSession({ sdk, env, layout, environment: value => ({ ...value }), isolation: 'nocturne', borrowed: {
    directory: sessionDir, login: (given, signal) => currentLogin(given, signal, security),
    server: { type: 'http', url: 'http://127.0.0.1:9/token' }, isolated: { signal: new AbortController().signal },
    initializeProvider: async () => ({ _meta: { coda: { projectEnvironment: { root: sessionDir } } } }),
    layer: {
      linux: false,
      unready: async () => ({ supported: true, identity: { provider: 'nocturne', implementation: 'nocturne' },
        release: manifest, sha256: '1'.repeat(64), supportsExecRead: false, untimed: true, gitRead: false }),
      spawn: (launch, onRunning, chosen) => lendProcess(launch, { ...chosen, callback: 'http://127.0.0.1:9/callback',
        home: layout.env.HOME, onRunning, security, stderr: quiet, ...mac }),
    },
  } });
  t.after(() => session.close());
  session.client = { notify: async () => {} };
  const logged = [], write = process.stderr.write;
  process.stderr.write = text => { logged.push(String(text)); return true; };
  t.after(() => { process.stderr.write = write; });
  const { sessionId } = await session.open({ cwd: sessionDir, ...opening });

  // Sandbox #1 reads Account A and commits a self-refresh to A2: next prompt keeps the hot CLI.
  assert.equal(await askRunner(launches[0].child, 'read'), 'read:true');
  assert.equal(await askRunner(launches[0].child, 'commit:account-a-refreshed'), 'commit:committed');
  assert.equal((await say(session, sessionId, 'first')).stopReason, 'end_turn');
  assert.equal(launches.length, 1);
  assert.deepEqual(JSON.parse(item), { claudeAiOauth: { accessToken: 'account-a-refreshed', subscriptionTypeVerifiedAt: 1 }, mcpOAuth: { a: 1 } });

  // Another session verifies the subscription again, and nothing else: the hot CLI stays.
  item = JSON.stringify({ claudeAiOauth: { accessToken: 'account-a-refreshed', subscriptionTypeVerifiedAt: 2 }, mcpOAuth: { a: 1 } });
  assert.equal((await say(session, sessionId, 'verified again')).stopReason, 'end_turn');
  assert.equal(launches.length, 1);
  assert.deepEqual(logged, []);

  // Lender switches externally to Account B, and sandbox #1 triggers credential.read (e.g. Credential.Stat) before the next prompt.
  item = JSON.stringify({ claudeAiOauth: { accessToken: 'account-b' } });
  assert.equal(await askRunner(launches[0].child, 'read'), 'read:true');
  assert.equal((await say(session, sessionId, 'second')).stopReason, 'end_turn');
  assert.equal(launches.length, 2);

  // Lender logs out externally, and sandbox #2 triggers credential.read before the next prompt.
  item = null;
  assert.equal(await askRunner(launches[1].child, 'read'), 'read:false');
  assert.equal((await say(session, sessionId, 'third')).stopReason, 'end_turn');
  assert.equal(launches.length, 3);
  // Why, once each runs, and nothing of the logins.
  while (logged.length < 2) await delay(5, undefined, { signal: t.signal });
  assert.deepEqual(logged, Array(2).fill('Claude CLI 重新拉起：登录标记变化\n'));
});

test('cloud credentials keep Claude out of Nocturne unless a setup token overrides them', async t => {
  const { manifest } = await fakeRelease(t, FEATURES, '/');
  for (const name of ['Bedrock', 'Vertex', 'Foundry']) {
    const env = { ['CLAUDE_CODE_USE_' + name.toUpperCase()]: '1' };
    assert.match(await layerMessage(manifest, undefined, env), new RegExp(name + '.*凭据文件'));
    assert.equal(await layerMessage(manifest, undefined, { ...env, CODA_CLAUDE_OAUTH_TOKEN_FILE: '/setup' }), undefined);
  }
});

test('Nocturne is ready only with the pinned artifacts and a runner that speaks transparent stdio', async t => {
  assert.equal(await layerMessage((await fakeRelease(t, FEATURES, '/')).manifest, undefined, {}), undefined);
  // The released 1.1.0 has no transparent-stdio.
  assert.equal(await layerMessage((await fakeRelease(t, without('transparent-stdio'), '/')).manifest), '出借端 Nocturne 缺少 transparent-stdio');
  assert.equal((await layerUnready([mcp], undefined, {}, undefined, mac)).code, 'provider-missing');
  const { manifest } = await fakeRelease(t, FEATURES, '/');
  assert.equal(await layerMessage({ ...manifest, sha256: '0'.repeat(64) }), '出借运行器制品清单摘要不符');
});

test('enabled sandbox failures block Claude catalog and new sessions without exposing provider messages', async t => {
  onMac(t);
  const state = await scratch();
  const host = createMockCoda({ plugin: { id: 'claude', state }, settings: SETTING });
  t.after(async () => { await deactivate(); await host.close(); });
  await activate(host.coda);
  for (const [status, failureCode] of [
    [{ state: 'ready' }, 'artifact-invalid'],
    [{ state: 'needs-setup' }, 'artifact-missing'],
    [{ state: 'unavailable', reasonCode: 'identity-unavailable' }, 'artifact-missing'],
  ]) {
    const item = { provider: 'nocturne', verified: false, failureCode,
      spec: { implementation: 'nocturne', workspace: 'native-fs', isolation: 'vm', interface: 'lend@1' },
      status: { ...status, enabled: true, message: '/private/secret' } };
    const candidates = [mcp, item];
    const { readiness } = await sandboxProbe(host, candidates);
    assert.equal(readiness.installed, false);
    assert.equal(readiness.catalog.state, 'error');
    assert.doesNotMatch(readiness.catalog.reason, /private|secret|app-sealed/);
    const session = Object.create(ClaudeSession.prototype);
    session.isolation = 'nocturne';
    session.borrowed = { isolated: {}, layer: { unready: () => layerUnready(candidates, undefined, {}) } };
    await assert.rejects(session.chooseLayer({ root: '/repo' }), { message: readiness.catalog.reason });
  }
});

for (const [name, reason] of [
  ['a CLI that can be read'],
  ['a CLI that cannot be read', /^出借机预检 Claude 失败，可重试$/],
]) test(`Claude's admission to Nocturne: ${name} determines the session route and catalog reason`, async t => {
  onMac(t);
  const release = await fakeRelease(t, FEATURES, '/'), { manifest } = release;
  if (reason) await rm(release.binary);
  const state = await scratch();
  t.mock.property(process, 'env', { HOME: state, CODA_PLUGIN_STATE: state });
  const native = { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'claude', agent: 'claude-sdk' } };
  const host = createMockCoda({ plugin: { id: 'claude', state }, records: [native], settings: SETTING });
  t.after(async () => { await deactivate(); await host.close(); });
  await activate(host.coda);
  const { readiness, capabilities } = await sandboxProbe(host, [mcp, candidate(manifest)]);
  assert.equal(capabilities.isolation, 'os-sandbox');
  assert.equal(readiness.installed, !reason);
  const session = Object.create(ClaudeSession.prototype);
  const result = await layerUnready([candidate(manifest)]);
  session.isolation = 'nocturne';
  session.borrowed = { isolated: {}, layer: { unready: async () => result } };
  if (reason) {
    assert.match(result.message, reason);
    await assert.rejects(session.chooseLayer({ root: '/repo' }), { message: result.message, data: { reason: result.code } });
  } else await session.chooseLayer({ root: '/repo' });
  assert.equal(!!session.lent, !reason);
  assert.equal(session.layer?.sha256, reason ? undefined : sha256);
  assert.equal(readiness.catalog.reason, reason ? result.message : 'Nocturne 就绪，借用经 Nocturne 运行');
});

test('Claude reads the CLI once until the SDK replaces its binary', async t => {
  const { binary, manifest } = await fakeRelease(t, FEATURES, '/');
  const env = { CODA_PLUGIN_STATE: await scratch() };
  const reads = t.mock.method(fs, 'createReadStream');
  syncBuiltinESMExports();
  t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(await layerMessage(manifest, undefined, env), undefined);
  assert.equal(await layerMessage(manifest, undefined, env), undefined);
  assert.equal(reads.mock.callCount(), 1);
  await writeFile(binary, 'replacement');
  assert.equal(await layerMessage(manifest, undefined, env), undefined);
  assert.equal(reads.mock.callCount(), 2);
});

test('a CLI replaced after its preflight is refused at the launch', async t => {
  onMac(t);
  const release = await fakeRelease(t, FEATURES, await scratch());
  const selected = await layerUnready([candidate(release.manifest)], undefined, {}, undefined, mac);
  await writeFile(release.binary, 'replaced');
  const child = lendProcess({ command: release.binary, args: [], env: { ANTHROPIC_API_KEY: 'sk-ant-fake' } },
    { manifest: selected.release, callback: 'http://127.0.0.1:9/callback', home: join(await scratch(), 'home'), stderr: quiet,
      sha256: selected.sha256, ...mac });
  await assert.rejects(once(child, 'exit'), { message: '出借机的 Claude Code 与插件钉住的摘要不符' });
  const [{ descriptor }] = await release.runs();
  assert.equal(descriptor.harness.sha256, sha256);
});

test('the setting alone chooses between Nocturne and the built-in MCP; a session goes on only the way it began', async () => {
  const directory = await scratch(), root = '/home/u/repo', lender = '/lender/private/workspace';
  let asked;
  async function choose({ isolation = 'nocturne', unready, code, given = { root }, resume, sealed, kept }) {
    asked = 0;
    const session = Object.create(ClaudeSession.prototype);
    Object.assign(session, { isolation, cwd: lender, borrowed: { directory, isolated: { signal: AbortSignal.timeout(1000) },
      layer: { unready: async () => { asked++; return unready ? { message: unready, code } : { supported: true }; } } },
    sdk: { getSessionInfo: async (id, options) => options?.dir ? sealed : kept } });
    try { await session.chooseLayer(given, resume); }
    catch (error) { assert.equal(error.code, -32603); return [error.data?.reason, error.message]; }
    return { lent: !!session.lent, cwd: session.cwd };
  }
  assert.deepEqual(await choose({}), { lent: true, cwd: root });
  assert.deepEqual(await choose({ unready: '出借机缺少 Nocturne 制品', code: 'artifact-missing' }), ['artifact-missing', '出借机缺少 Nocturne 制品']);
  assert.deepEqual(await choose({ given: null }), ['workspace-missing', '项目机没有给出工作区']);
  assert.deepEqual(await choose({ resume: 'id', kept: { cwd: '/workspace/view/ws' } }), { lent: true, cwd: '/workspace/view/ws' });
  assert.deepEqual(await choose({ resume: 'id', kept: { cwd: root }, unready: '出借机缺少 Nocturne 制品', code: 'artifact-missing' }),
    ['artifact-missing', '这个会话在 Nocturne 里建立，Nocturne 未就绪：出借机缺少 Nocturne 制品']);
  const [reason, message] = await choose({ resume: 'id', sealed: { cwd: lender } });
  assert.equal(reason, 'isolation-mismatch');
  assert.match(message, /在「内置 MCP」中建立，当前出借隔离方式为「Nocturne 系统沙箱」/);
  assert.equal(asked, 0);

  const out = { lent: false, cwd: lender }, isolation = 'app-sealed';
  assert.deepEqual(await choose({ isolation }), out);
  assert.deepEqual(await choose({ isolation, resume: 'id', sealed: { cwd: lender } }), out);
  assert.equal((await choose({ isolation, resume: 'id', kept: { cwd: root } }))[0], 'isolation-mismatch');
  // By its binding, readable or not, and the binding stays.
  for (const text of ['{"provider":"nocturne","implementation":"nocturne"}', 'damaged']) {
    const file = join(directory, 'sandbox-bound.json');
    await writeFile(file, text);
    const [reason, message] = await choose({ isolation, resume: 'bound', sealed: { cwd: lender } });
    assert.equal(reason, 'isolation-mismatch');
    assert.match(message, /在「Nocturne 系统沙箱」中建立，当前出借隔离方式为「内置 MCP」，请在出借机切回「Nocturne 系统沙箱」/);
    assert.equal(await readFile(file, 'utf8'), text);
  }
  assert.equal(asked, 0);
});

test('a session\'s way of lending is the plugin\'s setting as its process was given it, the built-in MCP where unset or unknown', () => {
  const isolation = text => new ClaudeSession({ env: { CODA_PLUGIN_SETTINGS: text } }).isolation;
  assert.equal(isolation(JSON.stringify(SETTING)), 'nocturne');
  for (const text of [undefined, '', '{}', 'oops', '{"claude.lendIsolation":"vm"}']) assert.equal(isolation(text), 'app-sealed', text);
});

// One SSE answer `DONE_<n>` per main-thread request, or the next of `calls` (a tool's name and input, or what makes them of the request); what each was sent is kept.
async function model(t, calls = []) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let raw = ''; for await (const chunk of request) raw += chunk;
    if (!request.url.startsWith('/v1/messages') || request.url.includes('count_tokens')) return response.end('{}');
    const payload = JSON.parse(raw);
    requests.push(payload);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    event('message_start', { message: { id: 'msg', type: 'message', role: 'assistant', model: payload.model, content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
    const next = payload.tools?.some(tool => tool.name === 'Bash') && calls.shift(), call = typeof next === 'function' ? next(payload) : next;
    if (call) {
      event('content_block_start', { index: 0, content_block: { type: 'tool_use', id: 'call_' + requests.length, name: call[0], input: {} } });
      event('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call[1]) } });
    } else {
      event('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      event('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'DONE_' + requests.length } });
    }
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } });
    event('message_stop', {});
    response.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { requests, url: `http://127.0.0.1:${server.address().port}` };
}

// The controller's loopback as Claude Code reaches it: an MCP server with no tools.
async function controller(t) {
  const server = createServer(async (request, response) => {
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

// The isolated entry's session (isolated-entry.mjs) over the locked SDK, with `release` as its Nocturne.
async function lent(t, { directory, release, endpoint, server, root, stderr, isolation = 'nocturne', now, readonlyPrograms }) {
  const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')).href);
  const host = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(PATH|LANG|LC_\w+|USER|LOGNAME)$/.test(name)));
  const env = { ...host, SHELL: '/bin/zsh', HOME: directory, CODA_PLUGIN_STATE: directory, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1', ANTHROPIC_BASE_URL: endpoint.url, ANTHROPIC_API_KEY: 'sk-ant-api03-fake' };
  const layout = await privateLayout(env, directory);
  // The SDK's history helpers read the entry's environment (private.mjs prepareEntry).
  process.env.CLAUDE_CONFIG_DIR = layout.env.CLAUDE_CONFIG_DIR;
  const facts = { root, platform: 'linux', machineName: '构建机', loginShell: '/bin/bash', readonlyPrograms };
  const session = new ClaudeSession({ sdk, env, layout, environment: value => ({ ...value }), titleWaitMs: 50, isolation, now,
    borrowed: { directory, server, isolated: { signal: new AbortController().signal },
      initializeProvider: async () => ({ _meta: { coda: { projectEnvironment: facts } } }),
      layer: { unready: (signal, binding, facts) => layerUnready(release ? [candidate(release.manifest)] : [mcp],
        signal, env, binding, { ...mac, facts }),
        spawn: (launch, onRunning, chosen) => lendProcess(launch, { ...chosen, callback: 'http://127.0.0.1:9/callback',
          home: layout.env.HOME, onRunning, stderr, ...mac }) } } });
  session.client = { notify: async () => {} };
  t.after(() => session.close());
  return { session, layout };
}
const opening = { _meta: { coda: { providerMcpNames: [PROVIDER], friendMcpNames: ['workspace'] } } };
// Its Claude Code exits between a borrower's turns, and with it the run it is in.
async function exits(t, session) {
  session.query.close();
  while (session.phase !== 'sleeping') await delay(20, undefined, { signal: t.signal });
}
const say = (session, sessionId, text) => session.prompt({ sessionId, prompt: [{ type: 'text', text }] });
const asked = (requests, text) => requests.filter(payload => JSON.stringify(payload.messages).includes(text));
const quiet = new Writable({ write(chunk, encoding, done) { done(); } });

test('turns in Nocturne: one `nocturne-lend run` for them all, and one after it has exited resuming them from the private HOME by the mounted cwd', { timeout: 180_000 }, async t => {
  const directory = await scratch(), root = join(await scratch(), 'repo');
  await mkdir(root);
  const release = await fakeRelease(t, FEATURES, root, { locked: true }), endpoint = await model(t), server = await controller(t);
  let hours = 0;
  const logged = [], write = process.stderr.write;
  process.stderr.write = text => { logged.push(String(text)); return true; };
  t.after(() => { process.stderr.write = write; });
  const restarts = () => logged.filter(text => text.startsWith('Claude CLI'));
  const { session, layout } = await lent(t, { directory, release, endpoint, server, root, stderr: quiet, now: () => hours * 3600_000 });
  const { sessionId } = await session.open({ cwd: directory, ...opening });
  assert.equal(session.lent, true);
  assert.equal((await say(session, sessionId, 'hello one')).stopReason, 'end_turn');
  // On a Mac a run has a week, and is not renewed.
  hours = 5;
  assert.equal((await say(session, sessionId, 'hello two')).stopReason, 'end_turn');
  assert.equal((await release.runs()).length, 1);
  await exits(t, session);
  assert.equal((await say(session, sessionId, 'hello three')).stopReason, 'end_turn');
  const runs = await release.runs();
  assert.equal(runs.length, 2, JSON.stringify(runs.map(run => run.descriptor.harness.argv)));
  const [first, second] = runs.map(run => run.descriptor);
  assert.ok(first.harness.argv.includes(`--session-id=${sessionId}`) || first.harness.argv.includes(sessionId), first.harness.argv.join(' '));
  assert.ok(second.harness.argv.includes(`--resume=${sessionId}`), second.harness.argv.join(' '));
  // The SDK starts the very file that was preflighted, pinned by its digest.
  const preflighted = createHash('sha256').update(await readFile(claudeBinary())).digest('hex');
  for (const descriptor of [first, second]) {
    assert.equal(descriptor.harness.source, claudeBinary());
    assert.equal(descriptor.harness.sha256, preflighted);
    assert.deepEqual(descriptor.requires, ['workspace', 'transparent-stdio']);
    assert.equal(descriptor.harness.env.SHELL, '/bin/bash');
    assert.equal(descriptor.harness.env.CLAUDE_CONFIG_DIR, '/workspace/view/home/.claude');
    assert.ok(!JSON.stringify(descriptor).includes(directory), JSON.stringify(descriptor));
  }
  // The history is the mounted cwd's, in the private HOME; each turn was sent those before.
  assert.equal(session.cwd, root);
  assert.ok((await sdkInfo(layout, sessionId, root)), '私有 HOME 里没有按挂载根记下的会话');
  const [turn] = asked(endpoint.requests, 'hello three');
  const said = JSON.stringify(turn.messages);
  for (const text of ['hello one', 'hello two', 'DONE_']) assert.ok(said.includes(text), said.slice(0, 2000));
  // Claude Code is told the project machine's directory, not the lender's private one.
  const system = turn.system.map(block => block.text).join('\n');
  assert.ok(system.includes(root), system.slice(0, 3000));
  assert.ok(!system.includes(layout.cwd) && !system.includes(directory), system.slice(0, 3000));
  assert.deepEqual(restarts(), ['Claude CLI 重新拉起：进程退出\n']);
  // One refused before it runs was not started again.
  await exits(t, session);
  session.layer = { ...session.layer, release: { ...session.layer.release, path: join(directory, 'missing.json') } };
  await assert.rejects(say(session, sessionId, 'hello four'));
  assert.equal((await release.runs()).length, 2);
  assert.deepEqual(restarts(), ['Claude CLI 重新拉起：进程退出\n']);
  // The runner exits after the Claude Code it ran: neither run is left.
  await session.close();
  for (const { pid } of runs) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('a session on a Mac whose project machine runs `git` for it is run with git\'s rules', { timeout: 120_000 }, async t => {
  const directory = await scratch(), root = join(await scratch(), 'repo');
  await mkdir(root);
  const release = await fakeRelease(t, [...FEATURES, 'exec-read-local'], root, { locked: true }), endpoint = await model(t), server = await controller(t);
  const { session } = await lent(t, { directory, release, endpoint, server, root, stderr: quiet, readonlyPrograms: ['git'] });
  const { sessionId } = await session.open({ cwd: directory, ...opening });
  assert.equal((await say(session, sessionId, 'hello')).stopReason, 'end_turn');
  const [{ descriptor }] = await release.runs();
  assert.deepEqual(descriptor.exec.rules.filter(rule => GIT.includes(rule.path)), GIT_READ);
  assert.ok(GIT.every(path => !descriptor.view.absent.includes(path)));
});

async function sdkInfo(layout, id, dir) {
  const sdk = await import(pathToFileURL(resolveFrom('claude', '@anthropic-ai/claude-agent-sdk')).href);
  return sdk.getSessionInfo(id, { dir });
}

test('a session through the built-in MCP and one in Nocturne each go on only under the setting they began with', { timeout: 240_000 }, async t => {
  const directory = await scratch(), root = join(await scratch(), 'repo');
  await mkdir(root);
  const endpoint = await model(t), server = await controller(t);
  const locked = { locked: true };
  const ready = await fakeRelease(t, FEATURES, root, locked), old = await fakeRelease(t, without('transparent-stdio'), root, locked);
  let said = '';
  const stderr = new Writable({ write(chunk, encoding, done) { said += chunk; done(); } });
  const write = process.stderr.write;
  process.stderr.write = text => { said += text; return true; };
  t.after(() => { process.stderr.write = write; });
  const at = (isolation, release) => lent(t, { directory, release, endpoint, server, root, stderr, isolation });
  const refused = async (isolation, release, id, expected) => {
    const { session } = await at(isolation, release);
    await assert.rejects(session.open({ cwd: directory, ...opening }, id), expected);
  };

  // Nocturne is ready, and not asked.
  const sealed = await at('app-sealed', ready);
  const { sessionId: before } = await sealed.session.open({ cwd: directory, ...opening });
  assert.equal(sealed.session.lent, undefined);
  assert.doesNotMatch(said, /app-sealed/);
  assert.equal((await say(sealed.session, before, 'sealed one')).stopReason, 'end_turn');
  await sealed.session.close();
  await refused('nocturne', ready, before, { code: -32603, data: { reason: 'isolation-mismatch' } });
  const again = await at('app-sealed', ready);
  await again.session.open({ cwd: directory, ...opening }, before);
  assert.equal(again.session.cwd, again.layout.cwd);
  assert.equal((await say(again.session, before, 'sealed two')).stopReason, 'end_turn');
  assert.ok(JSON.stringify(asked(endpoint.requests, 'sealed two')[0].messages).includes('sealed one'));
  await again.session.close();
  assert.equal((await ready.runs()).length, 0);

  const fresh = await at('nocturne', ready);
  const { sessionId: inLayer } = await fresh.session.open({ cwd: directory, ...opening });
  assert.equal(fresh.session.lent, true);
  const binding = join(directory, 'sandbox-' + inLayer + '.json'), bound = { provider: 'nocturne', implementation: 'nocturne' };
  assert.deepEqual(JSON.parse(await readFile(binding)), bound);
  assert.equal((await say(fresh.session, inLayer, 'layer one')).stopReason, 'end_turn');
  await fresh.session.close();
  await refused('app-sealed', ready, inLayer, { code: -32603, data: { reason: 'isolation-mismatch' } });
  assert.deepEqual(JSON.parse(await readFile(binding)), bound);
  // The refusal left its history: another release of the same provider goes on with it.
  const resumed = await at('nocturne', await fakeRelease(t, FEATURES, root, locked));
  await resumed.session.open({ cwd: directory, ...opening }, inLayer);
  assert.equal(resumed.session.lent, true);
  await resumed.session.close();
  await refused('nocturne', old, inLayer,
    { message: '这个会话在 Nocturne 里建立，Nocturne 未就绪：出借端 Nocturne 缺少 transparent-stdio', data: { reason: 'feature-missing' } });
  // A new one is refused as well.
  await refused('nocturne', old, undefined, { data: { reason: 'feature-missing' } });
  assert.deepEqual(JSON.parse(await readFile(binding)), bound);
  await refused('nocturne', undefined, undefined, { data: { reason: 'provider-missing' } });
});

test('a launch whose MCP configuration cannot be read fails with why, and the session still closes', { timeout: 120_000 }, async t => {
  assert.throws(() => lendProcess({ command: '/sdk/claude', args: ['--mcp-config', '/nowhere/mcp.json'], env: {} },
    { manifest: {}, callback: 'http://127.0.0.1:9', home: '/nowhere/home' }), { code: 'ENOENT' });
  const directory = await scratch(), root = join(await scratch(), 'repo');
  await mkdir(root);
  const release = await fakeRelease(t, FEATURES, root, { locked: true }), endpoint = await model(t), server = await controller(t);
  const { session } = await lent(t, { directory, release, endpoint, server, root, stderr: quiet });
  const { sessionId } = await session.open({ cwd: directory, ...opening });
  assert.equal((await say(session, sessionId, 'hello one')).stopReason, 'end_turn');
  await exits(t, session);
  // The wake's launch reads a configuration no longer there: the input is refused with it, and no run starts.
  rmSync(session.mcpDir, { recursive: true, force: true });
  await assert.rejects(say(session, sessionId, 'hello two'), error => /ENOENT/.test(error.message) && /mcp\.json/.test(error.message));
  assert.equal((await release.runs()).length, 1);
  await Promise.race([session.close(), new Promise((_, reject) => setTimeout(() => reject(new Error('会话关闭挂住')), 10_000).unref())]);
});

// What Claude is given back for each tool it called, in order.
const results = requests => requests.findLast(payload => payload.tools?.length).messages.flatMap(message => Array.isArray(message.content) ? message.content : [])
  .filter(block => block.type === 'tool_result').map(block => [block.is_error === true, [block.content].flat().map(part => part.text ?? part).join('')]);

// A session whose Claude calls each of `calls` (model), its commands on a project machine; the cards it asks of Coda, and its modes as told.
async function working(t, calls) {
  const project = await fakeProject(t), root = await realpath(project.dir), directory = await scratch();
  const endpoint = await model(t, calls), release = await fakeRelease(t, FEATURES, root, { locked: true, project });
  const { session, layout } = await lent(t, { directory, release, endpoint, server: await controller(t), root, stderr: quiet });
  const modes = [], cards = [];
  session.client = {
    notify: async (method, { update }) => { if (update?.sessionUpdate === 'config_option_update') modes.push(update.configOptions[0].currentValue); },
    request: async (method, params) => { cards.push(params); return { outcome: { outcome: 'selected', optionId: 'allow-once' } }; },
  };
  const { sessionId } = await session.open({ cwd: directory, ...opening });
  return { project, root, layout, session, release, modes, cards, results: () => results(endpoint.requests), turn: async text => {
    assert.equal((await say(session, sessionId, text)).stopReason, 'end_turn');
  } };
}
const bash = command => ['Bash', { command, description: 'x' }];

test('a session in Nocturne compacts as Coda asks, in the run it has, and goes on', { timeout: 120_000 }, async t => {
  const { session, turn, release } = await working(t, []);
  await turn('hello');
  const { sessionId } = session;
  while (session.sessionState({ sessionId }).execution !== 'idle') await new Promise(resolve => setTimeout(resolve, 10));
  const { compacted, reason } = await session.compact({ sessionId });
  assert.equal(compacted, true, reason);
  await turn('goes on');
  assert.equal((await release.runs()).length, 1);
});

test('Claude Code\'s own Bash in Nocturne: each command one start on the project machine, whole, without the guest\'s cwd file or a snapshot', { timeout: 120_000 }, async t => {
  const commands = ['printf %s "$BASH_EXECUTION_STRING"', 'exit 0', 'printf out; exit 7', `printf '%s|' "a  b" 'c"d' "e'f" '$x'`, 'printf one\nprintf two', "printf 'b\\na\\n' | sort",
    "cat <<'EOF'\n$HOME && pwd -P\nEOF", 'pwd'];
  const { project, root, layout, cards, turn, results } = await working(t, commands.map(bash));
  await turn('go');
  const [[, script], ...said] = results();
  assert.match(script, /eval /);
  assert.doesNotMatch(script, /pwd|-cwd|\/bin\/sh -c/);
  assert.deepEqual(said.map(([, text]) => text), ['(Bash completed with no output)', 'Exit code 7\nout', 'a  b|c"d|e\'f|$x|', 'onetwo', 'a\nb', '$HOME && pwd -P', root]);
  assert.deepEqual(said.map(([failed]) => failed), [false, true, false, false, false, false, false]);
  assert.equal(await readFile(join(layout.env.CLAUDE_CONFIG_DIR, 'shell-snapshots'), 'utf8'), '');
  // What Claude Code starts by itself stays in the guest.
  assert.equal(project.spawned.length, commands.length);
  assert.deepEqual(cards, []);
});

test('a project machine that asks (`manual`) is asked once a command, the first of each run too; one declined fails', { timeout: 120_000 }, async t => {
  const { project, session, cards, turn, results } = await working(t, [bash('printf one'), null, bash('printf two')]);
  const asked = [];
  let approved = true;
  project.hold = async (op, { argv }) => {
    if (op !== 'spawn') return;
    asked.push(argv);
    if (!approved) throw refusal('EACCES');
  };
  await turn('first');
  assert.deepEqual(results(), [[false, 'one']]);
  assert.equal(asked.length, 1, JSON.stringify(asked));
  approved = false;
  await exits(t, session);
  await turn('second');
  assert.equal(asked.length, 2, JSON.stringify(asked));
  for (const [i, [shell, flag, script, ...rest]] of asked.entries()) {
    assert.deepEqual([shell, flag, rest], ['/bin/bash', '-c', []]);
    assert.ok(script.includes(['printf one', 'printf two'][i]), script);
    assert.doesNotMatch(script, /pwd|-cwd|\/bin\/sh -c/);
  }
  const [failed, text] = results().at(-1);
  assert.equal(failed, true);
  assert.match(text, /EACCES/);
  assert.equal(project.spawned.length, 1);
  assert.deepEqual(cards, []);
});

test('a read-only project machine (`safe`) refuses commands and writes, and Claude is not asked about them', { timeout: 120_000 }, async t => {
  let file;
  const { project, root, cards, turn, results } = await working(t, [bash('printf ran'), () => ['Write', { file_path: file, content: 'a' }]]);
  file = join(root, 'a.txt');
  project.setMode('safe');
  // The mount here is a plain directory: one that takes no writes stands for its EROFS.
  await chmod(root, 0o555);
  await turn('go');
  const [command, write] = results();
  assert.equal(command[0], true);
  assert.match(command[1], /EACCES/);
  assert.equal(write[0], true);
  assert.deepEqual(await readdir(root), []);
  assert.deepEqual(project.spawned, []);
  assert.deepEqual(cards, []);
});

test('plan mode in Nocturne: one Claude begins is told, runs no command and writes only its plan, and its approval goes back to the mode before', { timeout: 120_000 }, async t => {
  let file;
  const { project, root, session, modes, cards, turn, results } = await working(t, [['EnterPlanMode', {}], () => ['Write', { file_path: file, content: 'a' }], bash('printf ran'),
    payload => ['Write', { file_path: /[^"\s]+\/\.claude\/plans\/[\w-]+\.md/.exec(JSON.stringify(payload))[0], content: 'the whole plan' }], ['ExitPlanMode', {}], bash('printf ran'),
    null, bash('printf ran')]);
  file = join(root, 'a.txt');
  await turn('go');
  assert.deepEqual(modes.filter((mode, i) => mode !== modes[i - 1]), ['default', 'plan', 'default']);
  assert.equal(cards.length, 1);
  assert.match(JSON.stringify(cards[0].toolCall), /the whole plan/);
  assert.deepEqual(cards[0].options.map(option => option.kind), ['allow_once', 'reject_once']);
  const said = results();
  assert.deepEqual(said.map(([failed]) => failed), [false, true, true, false, false, false]);
  for (const i of [1, 2]) assert.match(said[i][1], /当前审批模式不允许这个操作/);
  assert.equal(said[5][1], 'ran');
  assert.equal(project.spawned.length, 1);
  assert.deepEqual(await readdir(root), []);
  // Nor in a turn started in `dontAsk`.
  await session.configure('mode', 'dontAsk');
  await turn('again');
  assert.equal(results().at(-1)[0], true);
  assert.equal(project.spawned.length, 1);
});

test('a session begun with the controller\'s tools goes on in Nocturne with Claude Code\'s own', { timeout: 120_000 }, async t => {
  const directory = await scratch(), root = join(await scratch(), 'repo');
  await mkdir(root);
  const endpoint = await model(t), release = await fakeRelease(t, FEATURES, root, { locked: true }), at = { directory, release, endpoint, server: await controller(t), root, stderr: quiet };
  const first = await lent(t, at);
  const { sessionId } = await first.session.open({ cwd: directory, ...opening });
  assert.equal((await say(first.session, sessionId, 'hello one')).stopReason, 'end_turn');
  await first.session.close();
  // The history as an earlier version left it: the tools it recorded, and a call of one.
  const old = 'mcp__controller__workspace__bash';
  const file = join(first.layout.env.CLAUDE_CONFIG_DIR, 'projects', root.replace(/[^a-zA-Z0-9]/g, '-'), sessionId + '.jsonl');
  const rows = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse), last = rows.findLast(row => row.type === 'assistant');
  const timestamp = new Date().toISOString(), called = { ...last, timestamp, uuid: randomUUID(), parentUuid: rows.findLast(row => row.uuid).uuid, message: { ...last.message, id: 'msg_old', content: [{ type: 'tool_use', id: 'old_call', name: old, input: { command: 'pwd' } }] } };
  const answered = { ...rows.find(row => row.type === 'user'), timestamp, uuid: randomUUID(), parentUuid: called.uuid, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old_call', content: 'old answer' }] } };
  await appendFile(file, [{ attachment: { type: 'prompt_snapshot', tools: [{ name: old }] } }, called, answered].map(row => JSON.stringify(row) + '\n').join(''));

  const { session } = await lent(t, at);
  await session.open({ cwd: directory, ...opening }, sessionId);
  const snapshots = (await readFile(file, 'utf8')).trim().split('\n').map(JSON.parse).filter(row => row.attachment?.type === 'prompt_snapshot');
  assert.ok(!JSON.stringify(snapshots).includes(old));
  assert.equal((await say(session, sessionId, 'hello two')).stopReason, 'end_turn');
  const turn = asked(endpoint.requests, 'hello two').find(payload => payload.tools?.length), names = turn.tools.map(tool => tool.name);
  for (const name of ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash']) assert.ok(names.includes(name), names.join());
  assert.ok(!names.some(name => name.startsWith('mcp__controller__')), names.join());
  const said = JSON.stringify(turn.messages);
  for (const text of ['hello one', 'old answer']) assert.ok(said.includes(text), text);
});

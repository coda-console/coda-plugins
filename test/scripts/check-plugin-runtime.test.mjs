import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runtime } from '../../scripts/lib/plugin-runtime/environment.mjs';
import { checkModule } from '../../scripts/lib/plugin-runtime/module.mjs';
import { report } from '../../scripts/lib/plugin-runtime/report.mjs';

const run = promisify(execFile);
const CLI = fileURLToPath(new URL('../../scripts/check-plugin-runtime.mjs', import.meta.url));
const memory = fileURLToPath(new URL('../../plugins/memory/', import.meta.url));
const agentFixture = readFileSync(new URL('../helpers/plugin-runtime-agent.mjs', import.meta.url), 'utf8');

async function cli(args, code = 0, { nodeArgs = [], ...options } = {}) {
  const answer = await run(process.execPath, [...nodeArgs, CLI, ...args], options).catch(error => {
    if (typeof error.code !== 'number') throw error;
    return error;
  });
  assert.equal(answer.code ?? 0, code, answer.stderr || answer.stdout);
  if (!args.includes('--json') || code === 2) return answer;
  assert.ok(answer.stdout, answer.stderr);
  return JSON.parse(answer.stdout);
}

function plugin(t, { settings = {}, contributes = {}, ...fields } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-runtime-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manifest = { id: 'fixture', type: 'module', ...fields, contributes: {
    configuration: { properties: Object.fromEntries(Object.entries(settings).map(([key, value]) => [key, { default: value }])) },
    ...contributes,
  } };
  const file = (name, contents) => {
    const path = join(dir, name);
    writeFileSync(path, contents, { mode: 0o755 });
    return path;
  };
  file('package.json', JSON.stringify(manifest));
  return { dir, file, manifest };
}

test('CLI forms, default directory, reports and exit codes', async t => {
  await Promise.all(['-h', '--help'].map(async help => assert.match((await cli([help])).stdout, /用法/)));
  await Promise.all([
    [], ['--json'], ['--sealed', '--live'], ['--unknown'], ['a', 'b', '--module'],
    ['--agent', '--agent-id'], ['--agent', '--agent-id', 'bad id'], ['--module', '--agent-id', 'fixture'],
    ['--agent', '--prompt', 'hi'], ['--live', '--prompt='],
  ].map(async args => assert.match((await cli(args, 2)).stderr, /用法/)));
  const { dir } = plugin(t);
  const result = await cli(['--sealed', '--json'], 1, { cwd: dir });
  assert.deepEqual(Object.keys(result), ['ok', 'dir', 'pluginId', 'results', 'summary']);
  assert.equal(result.dir, realpathSync(dir));
  assert.equal(result.pluginId, 'fixture');
  assert.equal(result.ok, false);
  assert.equal(result.results[0].rule, 'sealed.pending');
  assert.deepEqual(result.summary, { pass: 0, fail: 1, unverified: 0 });
  assert.match((await cli([join(dir, 'missing'), '--module', '--json'], 1)).results[0].message, /package.json/);
});

const injected = [
  'CODA_TOKEN', 'CODA_THREAD_ID', 'CODA_AGENT_POLICY', 'CODA_STEP_TOKEN', 'CODA_SESSION_TOKEN',
  'CODA_PLUGIN_SECRETS', 'CODA_WORKFLOW_ID', 'CODA_MCP_SESSION', 'CODA_ARTIFACTS', 'CODA_WORKSPACE', 'CODA_MODEL_PROVIDERS',
];

function resourcePlugin(t, mode) {
  const command = "resource's output.mjs";
  const { dir, file } = plugin(t, { settings: { mode, count: 0 }, contributes: {
    records: [{ kind: 'coda/resource@1', command }],
  } });
  const observation = join(dir, 'observed.json');
  file(command, `#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
const { CODA_NODE, CODA_PLUGIN_PATH, CODA_PLUGIN_STATE, CODA_PLUGIN_SETTINGS, CODA_GROUPS_STATE, CODA_TOOLS, CODA_RECORD_KIND,
  HOME, TMPDIR, HTTPS_PROXY, SSL_CERT_FILE, CODA_SOCKET, XDG_CONFIG_HOME } = process.env;
assert.equal(CODA_NODE, process.execPath);
assert.equal(realpathSync(CODA_PLUGIN_PATH), process.cwd());
assert.equal(CODA_RECORD_KIND, 'coda/resource@1');
assert.equal(readFileSync(0, 'utf8'), '{}');
assert.ok(statSync(CODA_PLUGIN_STATE).isDirectory());
assert.ok(statSync(TMPDIR).isDirectory());
for (const key of ${JSON.stringify(injected)}) assert.equal(process.env[key], undefined, key);
assert.deepEqual(JSON.parse(CODA_GROUPS_STATE).groups, []);
assert.deepEqual(JSON.parse(CODA_TOOLS), {});
assert.equal(JSON.parse(CODA_PLUGIN_SETTINGS).count, 0);
writeFileSync(${JSON.stringify(observation)}, JSON.stringify({ state: CODA_PLUGIN_STATE, tmp: TMPDIR,
  HOME, HTTPS_PROXY, SSL_CERT_FILE, CODA_SOCKET, XDG_CONFIG_HOME, fixtureKey: process.env.OPENAI_API_KEY === 'fixture-key' }));
switch (JSON.parse(CODA_PLUGIN_SETTINGS).mode) {
  case 'overflow': process.stderr.write('x'.repeat(1024 * 1024 + 1)); break;
  case 'bad-record': console.log('[{}]'); break;
  case 'failed': console.log(JSON.stringify({ error: { message: 'fixture command failed' } })); process.exitCode = 13; break;
  default: console.log(JSON.stringify([{ key: 'fixture', spec: { type: 'fixture', title: 'Fixture', resources: [] } }]));
}
`);
  return { dir, file, observation };
}

test('resource command receives the host environment and validates records and output bounds', async t => {
  await Promise.all([
    ['ok', null], ['bad-record', /key/], ['overflow', /超过 1 MiB/], ['failed', /fixture command failed/],
  ].map(async ([mode, issue]) => {
    const { dir, observation } = resourcePlugin(t, mode);
    const home = join(dir, 'caller-home'), callerState = join(home, 'caller-state');
    mkdirSync(callerState, { recursive: true });
    const caller = { HOME: home, HTTPS_PROXY: 'http://proxy.invalid:8080', SSL_CERT_FILE: join(home, 'ca.pem'),
      CODA_SOCKET: join(home, 'coda.sock'), XDG_CONFIG_HOME: join(home, 'config') };
    const env = { ...process.env, ...caller, ...Object.fromEntries(injected.map(key => [key, 'injected'])),
      TMPDIR: dir, CODA_PLUGIN_STATE: callerState, OPENAI_API_KEY: 'fixture-key' };
    const result = await cli([dir, '--resources', '--json'], issue ? 1 : 0, { env });
    if (issue) assert.match(result.results[0].message, issue);
    else assert.match(result.results[0].message, /1 条记录符合 coda\/resource@1/);
    const { state, tmp, fixtureKey, ...retained } = JSON.parse(readFileSync(observation, 'utf8'));
    assert.deepEqual(retained, caller);
    assert.equal(fixtureKey, true);
    assert.notEqual(state, callerState);
    assert.notEqual(tmp, dir);
    assert.equal(existsSync(state), false);
    assert.equal(existsSync(tmp), false);
    assert.ok(existsSync(callerState));
  }));
});

test('an empty HOME and XDG environment is opt-in, with separate disposable workspaces', async t => {
  const { dir, manifest } = plugin(t);
  const context = runtime(dir, manifest);
  const normal = context.workspace(), clean = context.workspace({ cleanHome: true });
  const paths = [clean.env.HOME, clean.env.XDG_CONFIG_HOME, clean.env.XDG_CACHE_HOME, clean.env.XDG_DATA_HOME, clean.env.XDG_STATE_HOME];
  try {
    assert.equal(normal.env.HOME, process.env.HOME);
    assert.notEqual(clean.env.HOME, normal.env.HOME);
    assert.equal(clean.env.SHELL, undefined);
    assert.notEqual(normal.env.CODA_PLUGIN_STATE, clean.env.CODA_PLUGIN_STATE);
    assert.notEqual(normal.cwd, clean.cwd);
    for (const path of [...paths, normal.cwd, clean.cwd]) assert.deepEqual(readdirSync(path), []);
  } finally {
    await context.close();
  }
  for (const path of [...paths, normal.cwd, clean.cwd]) assert.equal(existsSync(path), false);
});

test('cleanup tolerates an exited group returning EPERM and reports a failed removal as JSON', async t => {
  await Promise.all([false, true].map(async failRemoval => {
    const { dir, file, observation } = resourcePlugin(t, 'ok');
    const preload = file('cleanup.mjs', `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const kill = process.kill, remove = fs.rmSync;
      let sawEPERM = false, attempts = 0;
      process.kill = (pid, signal) => {
        if (pid < 0 && signal === 'SIGTERM') {
          sawEPERM = true;
          throw Object.assign(new Error('group already gone'), { code: 'EPERM' });
        }
        return kill(pid, signal);
      };
      fs.rmSync = (path, options) => {
        assert.ok(sawEPERM);
        assert.ok(options.maxRetries > 0 && options.retryDelay > 0);
        if (${failRemoval} && attempts++ === 0) throw new Error('fixture removal failed');
        return remove(path, options);
      };
      syncBuiltinESMExports();
    `);
    const result = await cli([dir, '--resources', '--json'], failRemoval ? 1 : 0, { nodeArgs: ['--import', preload] });
    assert.equal(result.results[0].rule, 'resources.records');
    if (failRemoval) assert.match(result.results[1].message, /fixture removal failed/);
    const { state, tmp } = JSON.parse(readFileSync(observation, 'utf8'));
    assert.equal(existsSync(state), false);
    assert.equal(existsSync(tmp), false);
  }));
});

const kind = 'fixture/work@1';
function modulePlugin(t, source, implementation = { kind, commands: { external: 'tool.sh' } }) {
  const fixture = plugin(t, { main: 'main.mjs', settings: { zero: 0 }, contributes: {
    protocols: [{ name: kind, operations: { read: {}, external: {}, host: { codaOnly: true } }, streams: { watch: {} } }],
    protocolImplementations: [implementation],
  } });
  fixture.file('main.mjs', source);
  return fixture;
}

test('module checks operations and streams both ways, including command implementations', async t => {
  const handler = `coda.handle('${kind}', 'read', () => {});`;
  const stream = `coda.stream('${kind}', 'watch', () => {});`;
  const good = modulePlugin(t, `import assert from 'node:assert/strict';
    export async function activate(coda) {
      assert.deepEqual(await coda.settings.get(), { zero: 0 });
      ${handler} ${stream}
    }
    export function deactivate() {}`);
  assert.match((await cli([good.dir, '--module'])).stdout, /1 个操作、1 个流/);
  const bad = modulePlugin(t, `export function activate(coda) {
    coda.handle('${kind}', 'external', () => {});
    coda.stream('other/work@1', 'extra', () => {});
  }
  export function deactivate() { throw new Error('fixture deactivate'); }`);
  const { results } = await cli([bad.dir, '--module', '--json'], 1);
  for (const [rule, part] of [
    ['module.unregistered', '/read'], ['module.unregistered', '/watch'], ['module.unlisted', '/external'],
    ['module.unlisted', '/extra'], ['module.deactivate', 'fixture deactivate'],
  ]) assert.ok(results.some(item => item.rule === rule && item.message.includes(part)), part);
  const missing = modulePlugin(t, 'export function activate() {}', 'other/work@1');
  assert.equal((await cli([missing.dir, '--module', '--json'], 1)).summary.unverified, 1);
  const thrown = modulePlugin(t, 'export function activate() { throw new Error("fixture activate"); }');
  assert.match((await cli([thrown.dir, '--module', '--json'], 1)).results[0].message, /fixture activate/);
});

test('optional implementations accept absent and valid registrations and reject unknown names', async t => {
  const kind = 'remote-exec/machine@1';
  await Promise.all([
    ['', []],
    [`coda.handle('${kind}', 'exec', () => {}); coda.stream('${kind}', 'pull', () => {});`, []],
    [`coda.handle('${kind}', 'bogus', () => {}); coda.stream('${kind}', 'bogus', () => {});`, ['操作', '流']],
  ].map(async ([registrations, invalid]) => {
    const { dir, file } = plugin(t, { main: 'main.mjs', contributes: { optionalProtocolImplementations: [kind] } });
    file('main.mjs', `export function activate(coda) { ${registrations} }`);
    const { results } = await cli([dir, '--module', '--json'], invalid.length ? 1 : 0);
    const failures = results.filter(item => item.status !== 'pass');
    assert.deepEqual(failures.map(item => item.rule), invalid.map(() => 'module.unlisted'));
    for (const [i, label] of invalid.entries()) assert.ok(failures[i].message.includes(`${label}：${kind}/bogus`));
  }));
});

test('memory module passes against the repository manifest', async () => {
  const result = await cli([memory, '--module', '--json']);
  assert.equal(result.pluginId, 'memory');
  assert.ok(result.results.some(item => item.rule === 'module.registered' && item.status === 'pass'));
});

function lingeringModule(t, hang) {
  const { dir, file, manifest } = modulePlugin(t, '');
  const ready = join(dir, 'ready.json'), term = join(dir, 'term'), child = join(dir, 'child.mjs');
  file('child.mjs', `import { writeFileSync } from 'node:fs';
    process.on('SIGTERM', () => writeFileSync(${JSON.stringify(term)}, 'TERM'));
    writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ pid: process.pid, state: process.env.CODA_PLUGIN_STATE, tmp: process.env.TMPDIR, work: process.cwd() }));
    setInterval(() => {}, 1000);
  `);
  file('main.mjs', `import { spawn } from 'node:child_process';
    import { existsSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    export async function activate(coda) {
      coda.handle('${kind}', 'read', () => {});
      coda.stream('${kind}', 'watch', () => {});
      spawn(process.execPath, [${JSON.stringify(child)}], { stdio: 'ignore' }).unref();
      while (!existsSync(${JSON.stringify(ready)})) await delay(10);
      ${hang ? 'while (true) {}' : ''}
    }
  `);
  return { dir, manifest, ready, term };
}

async function assertClean({ ready, term }) {
  const { pid, state: stateDir, tmp, work } = JSON.parse(readFileSync(ready, 'utf8'));
  assert.equal(readFileSync(term, 'utf8'), 'TERM');
  for (const path of [stateDir, tmp, work]) assert.equal(existsSync(path), false);
  for (let attempt = 0; attempt < 40; attempt++) {
    let state;
    try { state = execFileSync('/bin/ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim(); }
    catch (error) { if (error.status === 1) return; throw error; }
    // An orphan already killed may briefly still be a zombie awaiting reaping.
    if (!state || state.startsWith('Z')) return;
    await delay(20);
  }
  assert.fail(`子进程 ${pid} 仍在运行`);
}

test('a synchronous module hang times out and kills the process group, including a child ignoring TERM', async t => {
  const fixture = lingeringModule(t, true);
  const context = runtime(fixture.dir, fixture.manifest), out = report(fixture.dir);
  try { await checkModule(context, context.workspace(), out.scope('module'), 800); }
  finally { await context.close(); }
  assert.match(out.finish('fixture').results[0].message, /activate 超时/);
  await assertClean(fixture);
});

test('the checker cleans up after normal completion and SIGTERM', async t => {
  const finished = lingeringModule(t, false);
  await cli([finished.dir, '--module']);
  await assertClean(finished);
  const interrupted = lingeringModule(t, true);
  const child = spawn(process.execPath, [CLI, interrupted.dir, '--module'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGTERM'));
  const closed = once(child, 'close');
  for (let attempt = 0; !existsSync(interrupted.ready) && attempt < 100; attempt++) await delay(10);
  assert.ok(existsSync(interrupted.ready));
  child.kill('SIGTERM');
  for (let attempt = 0; !existsSync(interrupted.term) && attempt < 100; attempt++) await delay(10);
  child.kill('SIGINT');
  assert.deepEqual(await closed, [143, null]);
  await assertClean(interrupted);
});

function agentPlugin(t, scenario, extra = {}) {
  const command = 'exec "$CODA_NODE" "$CODA_PLUGIN_PATH/agent.mjs"';
  const safe = ['missing-mode', 'safe-string'].includes(scenario) ? 'safe' : ['safe'];
  const { dir, file, manifest } = plugin(t, { settings: { scenario, expectedPrompt: 'custom prompt' }, contributes: {
    agents: [{ id: 'other', command: 'exit 9' }, { id: 'fixture', command,
      modes: { manual: 'ask', auto: 'auto', full: 'full', safe } }], ...extra,
  } });
  file('agent.mjs', agentFixture);
  return { dir, file, manifest };
}

test('agent filtering, initialize, mode catalog, configuration probe and extension failures', async t => {
  await Promise.all([
    ['ok', null], ['safe-string', null], ['missing-mode', /safe=safe/], ['bad-extension', /waits/], ['wrong-version', /协议版本/],
    ['bad-config', /default/], ['signed-out', /需要登录/], ['probe-work', /探测期间/],
  ].map(async ([scenario, expected]) => {
    const { dir } = agentPlugin(t, scenario);
    const result = await cli([dir, '--agent', '--agent-id', 'fixture', '--json'], expected ? 1 : 0);
    if (expected) assert.ok(result.results.some(item => item.status !== 'pass' && expected.test(item.message)), JSON.stringify(result));
    else assert.deepEqual(result.results.map(item => item.rule), ['agent.initialize', 'agent.probe', 'agent.modes']);
    if (scenario === 'signed-out') assert.equal(result.summary.unverified, 1);
    if (scenario === 'ok') assert.match((await cli([dir, '--agent', '--agent-id', 'unknown', '--json'], 1)).results[0].message, /unknown/);
  }));
});

test('Agent tools use default settings and the first compatible executable, with clear diagnostics when unavailable', async t => {
  const { dir, file, manifest } = agentPlugin(t, 'ok', { agentTools: { fixture: ['fixture-cli'] } });
  const old = file('too-old', '#!/bin/sh\necho 1.9.0\n');
  const current = file('compatible', '#!/bin/sh\n[ "$1 $VERSION_MODE" = "--version check" ] || exit 7\necho 1.10.0\n');
  manifest.contributes.tools = { 'fixture-cli': {
    find: [old, current], version: ['--version'], versionEnv: { VERSION_MODE: 'check' }, minimum: '1.10.0', setting: 'toolFile',
  } };
  manifest.contributes.agents[1].command = `test "$CODA_TOOLS" = '${JSON.stringify({ 'fixture-cli': current })}' && ${manifest.contributes.agents[1].command}`;
  const args = [dir, '--agent', '--agent-id', 'fixture', '--json'];
  file('package.json', JSON.stringify(manifest));
  await cli(args);
  manifest.contributes.configuration.properties.toolFile = { default: old };
  file('package.json', JSON.stringify(manifest));
  assert.match((await cli(args, 1)).results[0].message, /必需工具 fixture-cli.*1\.9\.0.*1\.10\.0/);
  delete manifest.contributes.tools;
  file('package.json', JSON.stringify(manifest));
  assert.match((await cli(args, 1)).results[0].message, /必需工具 fixture-cli.*未在 contributes.tools 中声明/);
});

test('live sends instructions, a custom prompt, cancellation and a resumed turn over a fresh connection', async t => {
  await Promise.all([
    ['ok', null], ['fallback', null], ['bad-instructions', 'live.instructions'], ['bad-wait', 'agent.notification'],
    ['bad-cancel', 'live.cancel'], ['early-turn', 'live.cancel'], ['bad-load', 'agent.rpc'],
  ].map(async ([scenario, issue]) => {
    const { dir } = agentPlugin(t, scenario);
    const result = await cli([dir, '--live', '--agent-id', 'fixture', '--prompt', 'custom prompt', '--json'], issue ? 1 : 0);
    if (issue) assert.ok(result.results.some(item => item.status !== 'pass' && item.rule === issue), JSON.stringify(result));
    else {
      assert.deepEqual(result.results.filter(item => item.level === 'live').map(item => item.rule),
        ['live.instructions', 'live.prompt', 'live.cancel', 'live.load', 'live.waits']);
      assert.match(result.results.at(-1).message, /2 条/);
    }
  }));
});

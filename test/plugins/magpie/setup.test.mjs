// The Magpie plugin's setup, run as Coda runs it from its manifest, from a copy of the plugin whose model services point at
// a gateway the test stands in, and magpie by a script Coda hands over (CODA_TOOLS); the setup installs nothing itself.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { manifest, pluginEnv, run } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { align, ALIGN, NO_MAGPIE, SELF_SWITCH } from '../../../plugins/magpie/scripts/setup.mjs';

// A gateway that answers its model list once `ready()` says so, and refuses until then; or, given `page`, another app that
// answers every path with it.
async function gateway(t, ready = () => true, page = null) {
  const server = createServer((req, res) => { res.statusCode = page || ready() ? 200 : 503; res.end(page ?? '{"object":"list","data":[]}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return `127.0.0.1:${server.address().port}`;
}
function machine(t) {
  const home = mkdtempSync(join(tmpdir(), 'coda-magpie-setup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
// The plugin, its model services moved to `address`, set up on the machine at `home`.
function setup(home, address, env = {}) {
  const copy = join(home, 'plugin');
  cpSync(pluginDir('magpie'), copy, { recursive: true });
  const declared = manifest('magpie');
  for (const provider of declared.contributes.modelProviders) provider.url = provider.url.replace('127.0.0.1:3425', address);
  writeFileSync(join(copy, 'package.json'), JSON.stringify(declared));
  return run(declared.contributes.setup.command, { ...pluginEnv('magpie', { HOME: home, CODA_NODE: process.execPath, PATH: '/bin', ...env }),
    CODA_PLUGIN_PATH: copy }, { timeoutMs: 40_000 });
}

// A magpie at `dir` of `home` that writes down in `log` what it is asked (`record`, shell that has LOG for the file: by default
// its arguments). Its path, and CODA_TOOLS handing it over.
function magpie(home, log, record = 'echo "$@" >> "$LOG"', dir = 'tools') {
  mkdirSync(join(home, dir), { recursive: true });
  const path = join(home, dir, 'magpie');
  writeFileSync(path, `#!/bin/sh\nLOG='${log}'\n${record}\nexit 0\n`, { mode: 0o755 });
  return { path, CODA_TOOLS: JSON.stringify({ magpie: path }) };
}
const said = log => existsSync(log) ? readFileSync(log, 'utf8') : '';

test('a gateway that already answers where the model services point is left as it is, told whether to read the agents\' sign-ins', async t => {
  const home = machine(t), log = join(home, 'magpie.log'), address = await gateway(t);
  const { CODA_TOOLS } = magpie(home, log);
  const ran = await setup(home, address, { CODA_TOOLS });
  assert.deepEqual([ran.code, ran.stdout.trim(), ran.stderr], [0, `Magpie 网关 http://${address}`, '']);
  assert.equal(said(log), 'accounts discovery on\n', 'on, as Magpie has it unless the setting says off');
  assert.equal((await setup(home, address, { CODA_TOOLS, CODA_PLUGIN_SETTINGS: '{"magpie.accountDiscovery":false}' })).code, 0);
  assert.equal(said(log), 'accounts discovery on\naccounts discovery off\n');
});

test('the magpie Coda hands over is the one run, not another on the PATH or in ~/.local/bin', async t => {
  const home = machine(t), log = join(home, 'magpie.log'), address = await gateway(t);
  magpie(home, log, 'echo "decoy $@" >> "$LOG"', '.local/bin');
  magpie(home, log, 'echo "decoy $@" >> "$LOG"', 'bin');
  const { CODA_TOOLS } = magpie(home, log);
  const ran = await setup(home, address, { CODA_TOOLS, PATH: `${join(home, 'bin')}:/bin` });
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(said(log), 'accounts discovery on\n');
});

test('with no magpie handed over, setup says to repair the plugin, whether a gateway answers or not, and runs nothing else', async t => {
  const home = machine(t), log = join(home, 'magpie.log');
  magpie(home, log, 'echo "decoy $@" >> "$LOG"', '.local/bin');
  magpie(home, log, 'echo "decoy $@" >> "$LOG"', 'bin');
  for (const address of [await gateway(t), await gateway(t, () => false)]) {
    const ran = await setup(home, address, { PATH: `${join(home, 'bin')}:/bin` });
    assert.deepEqual([ran.code, ran.stderr.trim()], [1, NO_MAGPIE]);
  }
  assert.equal(said(log), '');
  assert.equal(NO_MAGPIE, '这台机器上没有可用的 magpie：到 Coda 的插件页，在 Magpie 插件上点「修复」');
});

test('without a gateway, the machine\'s magpie is told the setting and made a service, and setup waits for it to answer', async t => {
  const home = machine(t), log = join(home, 'magpie.log');
  const address = await gateway(t, () => said(log).includes('daemon install'));
  const { CODA_TOOLS } = magpie(home, log);
  const ran = await setup(home, address, { CODA_TOOLS, CODA_PLUGIN_SETTINGS: '{"magpie.accountDiscovery":false}' });
  assert.deepEqual([ran.code, ran.stdout.trim(), ran.stderr], [0, `Magpie 网关 http://${address}`, '']);
  assert.equal(said(log), 'accounts discovery off\ndaemon install\n', 'before its gateway first reads a sign-in');
});

test('the service is given the PATH Coda gives for programs that are not its own, which magpie reading Coda\'s folders at login can hang on', async t => {
  const home = machine(t), log = join(home, 'magpie.log');
  const address = await gateway(t, () => existsSync(log));
  const { CODA_TOOLS } = magpie(home, log, '[ "$1" != daemon ] || echo "$PATH" >> "$LOG"');
  const ran = await setup(home, address, { CODA_TOOLS, CODA_USER_PATH: `${join(home, 'tools')}:/bin`, PATH: [join(home, 'state/credential-commands'), join(home, 'tools'), '/bin'].join(':') });
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(said(log).trim(), `${join(home, 'tools')}:/bin`);
});

test('a MAGPIE_ADDR elsewhere is refused, even with a gateway answering there', async t => {
  const home = machine(t), elsewhere = await gateway(t), address = await gateway(t, () => false);
  const ran = await setup(home, address, { MAGPIE_ADDR: elsewhere });
  assert.equal(ran.code, 1);
  assert.equal(ran.stderr.trim(), `MAGPIE_ADDR=${elsewhere} 让 Magpie 网关不在 ${address}，而插件的模型服务指向那里：去掉它再安装`);
});

test('another app answering on the gateway\'s port is not taken for the gateway', async t => {
  const home = machine(t), address = await gateway(t, undefined, '<!doctype html><title>app</title>');
  const ran = await setup(home, address);
  assert.equal(ran.code, 1);
  assert.equal(ran.stderr.trim(), `${address} 上的服务不是 Magpie 网关（它的 /v1/models 不是模型列表）：先停掉它再安装`);
});

test('existing model services use the standard gateway and a configured borrowed Claude service stays local', () => {
  const { modelProviders, configuration } = manifest('magpie').contributes;
  const borrowing = modelProviders.find(provider => provider.id === 'borrowed-claude');
  assert.deepEqual([...new Set(modelProviders.filter(provider => provider !== borrowing).map(provider => new URL(provider.url).host))], ['127.0.0.1:3425']);
  assert.equal(borrowing.scope, 'local');
  assert.equal(borrowing.api, 'anthropic-messages');
  assert.equal(borrowing.url, '${config:magpie.borrowedClaudeGateway}');
  assert.equal(configuration.properties['magpie.borrowedClaudeGateway'].default, '');
});

// A gateway already serving its model list whose `GET /` says what `state` holds (`{ version, serves }`; the version before,
// `was`, until `until`; each answer `late` ms late), and nothing there no answer to it. `ready()`: when the model list answers.
async function running(t, state, ready = () => true) {
  const server = createServer((req, res) => {
    if (req.url !== '/') { res.statusCode = ready() ? 200 : 503; res.end('{"object":"list","data":[]}'); return; }
    const now = existsSync(state) ? JSON.parse(readFileSync(state, 'utf8')) : null;
    if (!now) { res.statusCode = 503; res.end(); return; }
    setTimeout(() => res.end(JSON.stringify({ version: now.until > Date.now() ? now.was : now.version, serves: now.serves })), now.late ?? 0);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `127.0.0.1:${server.address().port}`;
}
// Written whole: a file in the same folder renamed over it, so that the gateway never reads half of it.
const put = (file, value) => { writeFileSync(`${file}.tmp`, JSON.stringify(value)); renameSync(`${file}.tmp`, file); };
// A magpie whose program on disk is `disk`: it writes down in `log` what it is asked (with, asked its version, whether the sign-ins
// stay unread and whether its standard input ends at once; given `daemon`, the PATH), and `daemon restart` ends with `restart`,
// making the gateway of `state` say `restarted` 300 ms later (null: it stops answering; 'same': the version it had; default: `disk`),
// each answer `late` ms late; `daemon install` ends with `install`. `stubborn`: the command it is (`--version` or `daemon`) ignores TERM, writes `ready` to `<log>.ready` once it does,
// and ends by itself after STUBBORN_ENDS ms, writing `ended by itself` there: only being killed first keeps that line away.
// Well past the limit the test gives, so a program that is not killed at it ends the call later and visibly.
const STUBBORN_ENDS = 10_000;
function aligned(home, log, state, { disk = '0.1.5300', restart = 0, restarted, late = 0, install = 0, stubborn = null } = {}) {
  mkdirSync(join(home, 'tools'), { recursive: true });
  const path = join(home, 'tools/magpie');
  writeFileSync(path, `#!${process.execPath}
const { appendFileSync, fstatSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2), state = ${JSON.stringify(state)};
let stdin = 'eof';
try { if (fstatSync(0).rdev !== statSync('/dev/null').rdev || !fstatSync(0).isCharacterDevice()) stdin = 'open'; } catch {}
const note = { args };
if (args[0] === '--version') Object.assign(note, { accounts: process.env.MAGPIE_NO_ACCOUNTS, stdin });
if (args[0] === 'daemon') Object.assign(note, { stdin, path: process.env.PATH });
appendFileSync(${JSON.stringify(log)}, JSON.stringify(note) + '\\n');
if (args[0] === ${JSON.stringify(stubborn)}) {
  process.on('SIGTERM', () => {});
  appendFileSync(${JSON.stringify(`${log}.ready`)}, 'ready\\n');
  setTimeout(() => { appendFileSync(${JSON.stringify(`${log}.ready`)}, 'ended by itself\\n'); process.exit(0); }, ${STUBBORN_ENDS});
}
else {
if (args[0] === '--version') { console.log('magpie ${disk}'); process.exit(0); }
if (args.join(' ') === 'daemon restart') {
  const was = JSON.parse(readFileSync(state, 'utf8')), restarted = ${JSON.stringify(restarted === undefined ? disk : restarted)};
  if (restarted === null) rmSync(state);
  else { writeFileSync(state + '.tmp', JSON.stringify({ ...was, version: restarted === 'same' ? was.version : restarted, was: was.version, until: Date.now() + 300, late: ${late} })); renameSync(state + '.tmp', state); }
  console.error('restart: done ' + ${restart});
  process.exit(${restart});
}
if (args.join(' ') === 'daemon install') process.exit(${install});
process.exit(0);
}
`, { mode: 0o755 });
  return { path, CODA_TOOLS: JSON.stringify({ magpie: path }) };
}
const notes = log => said(log).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
const PATHS = { CODA_USER_PATH: '/opt/user/bin:/bin', PATH: '/bin' };

test('an old gateway its service runs, the program on disk another version: restarted once onto it, waited for until it says the new one, before the new program sets anything', async t => {
  const home = machine(t), log = join(home, 'magpie.log'), state = join(home, 'state.json'), address = await running(t, state);
  put(state, { version: '0.1.1330', serves: 'serve' });
  const { CODA_TOOLS } = aligned(home, log, state);
  // Another magpie on the PATH, which is not the one to run.
  magpie(home, log, 'echo \'{"args":["decoy"]}\' >> "$LOG"', 'bin');
  const ran = await setup(home, address, { CODA_TOOLS, ...PATHS, PATH: `${join(home, 'bin')}:/bin` });
  assert.deepEqual([ran.code, ran.stdout.trim(), ran.stderr], [0, `Magpie 网关 http://${address}`, '']);
  assert.deepEqual(notes(log), [{ args: ['--version'], accounts: '1', stdin: 'eof' },
    // With the PATH the service keeps, as `magpie daemon install` is run.
    { args: ['daemon', 'restart'], stdin: 'eof', path: PATHS.CODA_USER_PATH },
    { args: ['accounts', 'discovery', 'on'] }]);
  assert.equal(JSON.parse(readFileSync(state, 'utf8')).version, '0.1.5300');
});

test('not restarted: an old gateway whose program on disk says its own version (not upgraded) or an older one, one at SELF_SWITCH or above, one the app holds', async t => {
  for (const [gate, disk, versionAsked] of [[{ version: '0.1.1330', serves: 'serve' }, '0.1.1330', true], [{ version: '0.1.1330', serves: 'serve' }, '0.1.1200', true], [{ version: SELF_SWITCH, serves: 'serve' }, '0.1.5300', false],
    [{ version: '0.1.6000', serves: 'serve' }, '0.1.6100', false], [{ version: '0.1.1330', serves: 'app' }, '0.1.5300', false]]) {
    const home = machine(t), log = join(home, 'magpie.log'), state = join(home, 'state.json'), address = await running(t, state);
    put(state, gate);
    const ran = await setup(home, address, { ...aligned(home, log, state, { disk }), ...PATHS });
    assert.deepEqual([ran.code, ran.stderr], [0, ''], JSON.stringify(gate));
    assert.deepEqual(notes(log).map(note => note.args[0]), [...(versionAsked ? ['--version'] : []), 'accounts'], JSON.stringify(gate));
  }
});

test('a gateway this setup has just started with `daemon install` is not restarted', async t => {
  const home = machine(t), log = join(home, 'magpie.log'), state = join(home, 'state.json');
  const address = await running(t, state, () => said(log).includes('"install"'));
  put(state, { version: '0.1.1330', serves: 'serve' });
  const ran = await setup(home, address, { ...aligned(home, log, state), ...PATHS });
  assert.deepEqual([ran.code, ran.stderr], [0, '']);
  assert.deepEqual(notes(log).map(note => note.args.join(' ')), ['accounts discovery on', 'daemon install']);
});

test('a restart that fails does not fail the setup: one line says why, that the old one still serves and that the next setup tries again', async t => {
  const home = machine(t), log = join(home, 'magpie.log'), state = join(home, 'state.json'), address = await running(t, state);
  put(state, { version: '0.1.1330', serves: 'serve' });
  const ran = await setup(home, address, { ...aligned(home, log, state, { restart: 2, restarted: 'same' }), ...PATHS });
  assert.deepEqual([ran.code, ran.stdout.trim(), ran.stderr],
    [0, `Magpie 网关 http://${address}`, '重启网关：magpie daemon restart 退出码 2：restart: done 2；网关仍在用旧版本运行，下次准备时会再试\n']);
  // The sign-ins are still set after it.
  assert.deepEqual(notes(log).map(note => note.args[0]), ['--version', 'daemon', 'accounts']);
});

// The restart stopped the old service and the new one did not come up: the gateway answers no more.
const gone = log => !said(log).includes('"restart"');
test('a gateway the failed restart took away, which `daemon install` does not bring back either, fails the setup, saying it went with the restart', async t => {
  const home = machine(t), log = join(home, 'magpie.log'), state = join(home, 'state.json'), address = await running(t, state, () => gone(log));
  put(state, { version: '0.1.1330', serves: 'serve' });
  const ran = await setup(home, address, { ...aligned(home, log, state, { restart: 1, restarted: null, install: 1 }), ...PATHS });
  assert.deepEqual([ran.code, ran.stdout, ran.stderr], [1, '',
    '重启网关后网关不再应答（magpie daemon restart 退出码 1：restart: done 1）；没能让 Magpie 网关常驻（magpie daemon install 退出码 1）\n']);
  assert.deepEqual(notes(log).map(note => note.args.join(' ')), ['--version', 'daemon restart', 'accounts discovery on', 'daemon install']);
});

test('a gateway the failed restart took away is made a service again, and setup ends well once it answers', async t => {
  const home = machine(t), log = join(home, 'magpie.log'), state = join(home, 'state.json');
  const address = await running(t, state, () => gone(log) || said(log).includes('"install"'));
  put(state, { version: '0.1.1330', serves: 'serve' });
  const ran = await setup(home, address, { ...aligned(home, log, state, { restart: 1, restarted: null }), ...PATHS });
  assert.deepEqual([ran.code, ran.stdout.trim()], [0, `Magpie 网关 http://${address}`], ran.stderr);
  assert.deepEqual(notes(log).map(note => note.args.join(' ')), ['--version', 'daemon restart', 'accounts discovery on', 'daemon install']);
});

test('a magpie that ignores TERM is killed at its time: asked its version, it says none and nothing is restarted; restarting, it is said not to have ended', async t => {
  // The limit leaves a busy machine the time to start the program (its `ready`) before it is killed.
  const limits = { ...ALIGN, version: 5_000, restart: 5_000 };
  for (const [stubborn, check] of [['--version', result => assert.equal(result, 'left')],
    ['daemon', async promise => assert.rejects(promise, { message: 'magpie daemon restart 5 秒内没有结束' })]]) {
    const home = machine(t), log = join(home, 'magpie.log'), state = join(home, 'state.json'), address = await running(t, state);
    put(state, { version: '0.1.1330', serves: 'serve' });
    const aligning = align({ magpie: aligned(home, log, state, { stubborn }).path, gateway: address, env: PATHS, limits });
    if (stubborn === 'daemon') await check(aligning); else check(await aligning);
    assert.equal(said(`${log}.ready`), 'ready\n', 'it started, and was killed before it could end by itself');
    assert.deepEqual(notes(log).map(note => note.args[0]), stubborn === 'daemon' ? ['--version', 'daemon'] : ['--version']);
  }
});

test('after the restart, the gateway not back, back late or still the old version within the one deadline is said, each for what it is', async t => {
  // An answer later than the deadline counts as none, however soon the probe is sent.
  const limits = { ...ALIGN, back: 2_000, every: 100 };
  for (const [options, reason] of [[{ restarted: null }, '网关 2 秒内没有重新应答'], [{ late: 4_000 }, '网关 2 秒内没有重新应答'],
    [{ restarted: 'same' }, '网关重启后仍是 0.1.1330']]) {
    const home = machine(t), log = join(home, 'magpie.log'), state = join(home, 'state.json'), address = await running(t, state);
    put(state, { version: '0.1.1330', serves: 'serve' });
    await assert.rejects(align({ magpie: aligned(home, log, state, options).path, gateway: address, env: PATHS, limits }), { message: reason, was: '0.1.1330' }, JSON.stringify(options));
  }
});

// The「Kimi」type's sign-in and install (scripts/sign-in.mjs, install.mjs, the `sign-in` and `install` operations of
// `coda/resource@1`) run as Coda runs them, with a Kimi CLI (the one in CODA_TOOLS) and a `coda` standing in for the real ones. What the sign-in waits for
// is never the clock: the CLI waits for the login to have dealt with what it printed (a file the login notes it in), the login's 20
// seconds for a link end when the test says so, and the CLI ends once the test says it is confirmed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { barePath, endWait, fakeCoda, manifest, operation, pluginEnv, probed } from '../command.mjs';
import { install } from '../../../plugins/kimi/scripts/install.mjs';

const lastLine = text => text.split('\n').map(line => line.trim()).filter(Boolean).at(-1);
const link = 'https://www.kimi.com/code/authorize_device?user_code=AXWD-2GDC';

// A machine's home with a Kimi CLI, handed over in CODA_TOOLS, printing what `kimi login` 2.1.1 does, in pieces: the first ends
// inside the link. FAKE_SILENT: says nothing of a link, and 0 when it is ended; FAKE_REFUSE: ends 1 with that line once all is
// printed; FAKE_END: ends 0 at once; FAKE_OTHER_STREAM: says a whole line on the other stream between the pieces. Else it ends 0
// once `confirmed` is there. It notes how it was run and which `open` and `xdg-open` it would find.
async function machine(t, extra = {}) {
  const home = await mkdtemp(join(tmpdir(), 'coda-kimi-sign-in-')), state = join(home, 'state');
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.kimi-code/bin'), { recursive: true });
  await mkdir(state);
  await writeFile(join(home, '.kimi-code/bin/kimi'), `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const home = process.env.HOME, ack = process.env.TEST_START_ACK;
const found = spawnSync('/bin/sh', ['-c', 'command -v open; command -v xdg-open'], { encoding: 'utf8' }).stdout.trim().split('\\n');
writeFileSync(join(home, 'invocation.json'), JSON.stringify({ args: process.argv.slice(2), color: process.env.NO_COLOR, found }));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const heard = () => existsSync(ack) ? readFileSync(ack, 'utf8') : '';
const write = (stream, text) => new Promise(resolve => process[stream].write(text, resolve));
// Waits until the login has dealt with what was printed.
const until = async text => { while (!heard().includes(text)) await sleep(10); };
if (process.env.FAKE_SILENT) { console.error('Contacting kimi.com...'); process.on('SIGTERM', () => { console.error('登录已取消'); process.exit(0); }); setInterval(() => {}, 1000); }
else {
  await write('stderr', 'Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=AXWD-');
  await until('user_code=AXWD-');
  writeFileSync(join(home, 'reported-early'), String(heard().includes('[run coda')));
  if (process.env.FAKE_OTHER_STREAM) { await write('stdout', 'Checking the network...\\n'); await until('Checking the network...'); }
  await write('stderr', '2GDC\\nIf the browser did not open, paste the URL above and enter code: AXWD-2GDC\\nWaiting for authorization to complete…');
  if (process.env.FAKE_REFUSE) { console.error('\\n' + process.env.FAKE_REFUSE); process.exit(1); }
  if (process.env.FAKE_END) process.exit(0);
  while (!existsSync(join(home, 'confirmed'))) await sleep(10);
}
`, { mode: 0o755 });
  const watch = { ack: join(home, 'ack'), gate: join(home, 'gate') };
  const env = pluginEnv('kimi', { HOME: home, CODA_PLUGIN_STATE: state, CODA_TOOLS: JSON.stringify({ kimi: join(home, '.kimi-code/bin/kimi') }), ...extra, ...(extra.FAKE_CODA_AFTER_EXIT ? { FAKE_CODA_AFTER_EXIT: watch.ack } : {}) });
  const coda = await fakeCoda(home, probed(env, watch));
  return { home, state, coda, watch, login: operation(t, 'kimi', 'scripts/sign-in.mjs', coda.env) };
}
const reported = async coda => { for (let i = 0; i < 1000; i++) { const calls = await coda.calls(); if (calls.length) return calls; await delay(10); } throw new Error('没等到登录报告'); };

test('the Kimi sign-in reports the link and code of the CLI\'s device login whole, opens no browser on the machine, and ends well once it is confirmed', async t => {
  const { home, state, coda, login } = await machine(t);
  assert.deepEqual(await reported(coda), [{ command: 'progress', input: { url: link, code: 'AXWD-2GDC' } }]);
  assert.equal(await readFile(join(home, 'reported-early'), 'utf8'), 'false', 'nothing was reported of a link cut short');
  // `kimi login` opens the link with whichever `open` is first on its PATH: do-nothing ones, in the plugin's own state.
  const { args, color, found } = JSON.parse(await readFile(join(home, 'invocation.json'), 'utf8'));
  assert.deepEqual([args, color], [['login'], '1']);
  assert.deepEqual(found.map(path => dirname(path)), [join(state, 'no-browser'), join(state, 'no-browser')]);
  assert.equal(await readFile(found[0], 'utf8'), '#!/bin/sh\nexit 0\n');
  await writeFile(join(home, 'confirmed'), '');
  assert.equal(await login.ended, 0, login.stderr);
  assert.equal(login.stdout, '{}\n');
  assert.equal((await coda.calls()).length, 1, 'once');
});

test('a line is read from one stream only: the other stream speaking in the middle of the link does not cut it', async t => {
  const { home, coda, login } = await machine(t, { FAKE_OTHER_STREAM: '1' });
  assert.deepEqual(await reported(coda), [{ command: 'progress', input: { url: link, code: 'AXWD-2GDC' } }]);
  await writeFile(join(home, 'confirmed'), '');
  assert.equal(await login.ended, 0, login.stderr);
});

test('a login the CLI ends without confirmation fails with the last line it said', async t => {
  const { login } = await machine(t, { FAKE_REFUSE: 'Error: authorization expired' });
  assert.equal(await login.ended, 1);
  assert.equal(lastLine(login.stderr), 'Error: authorization expired');
  assert.equal(login.stdout, '');
});

test('a CLI that prints no link in time is given up on with what it said then, not what it says when ended, even when it ends 0', async t => {
  const { login, coda, watch } = await machine(t, { FAKE_SILENT: '1' });
  await endWait(watch, 'Contacting kimi.com...');
  assert.equal(await login.ended, 1);
  assert.equal(login.stdout, '');
  assert.equal(lastLine(login.stderr), 'Contacting kimi.com...');
  assert.deepEqual(await coda.calls(), []);
});

test('the report is waited for before the login is settled, and one that fails fails the login, the CLI ended well or not', async t => {
  // The CLI ends 0 as soon as it has printed all; the report fails only once the login has dealt with that exit.
  const { login, coda } = await machine(t, { FAKE_END: '1', FAKE_CODA_FAIL: 'progress', FAKE_CODA_AFTER_EXIT: '1' });
  assert.equal(await login.ended, 1);
  assert.equal(login.stdout, '');
  assert.equal(lastLine(login.stderr), 'coda progress 没有成功');
  assert.deepEqual(await coda.calls(), []);
});

test('without a Kimi CLI handed over in CODA_TOOLS the sign-in says so, though one is in ~/.kimi-code/bin', async t => {
  const home = await mkdtemp(join(tmpdir(), 'coda-kimi-sign-in-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.kimi-code/bin'), { recursive: true });
  await writeFile(join(home, '.kimi-code/bin/kimi'), `#!/bin/sh\n: > "${home}/ran"\n`, { mode: 0o755 });
  const env = pluginEnv('kimi', { HOME: home, CODA_PLUGIN_STATE: home });
  delete env.CODA_TOOLS;
  const login = operation(t, 'kimi', 'scripts/sign-in.mjs', env);
  assert.equal(await login.ended, 1);
  assert.equal(login.stderr.trim(), '这台机器上找不到 Kimi CLI');
  assert.equal(existsSync(join(home, 'ran')), false);
});

test('the sign-in runs the CLI in CODA_TOOLS, not the one in ~/.kimi-code/bin', async t => {
  const home = await mkdtemp(join(tmpdir(), 'coda-kimi-sign-in-')), bin = join(home, 'bin'), state = join(home, 'state');
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.kimi-code/bin'), { recursive: true }); await mkdir(bin); await mkdir(state);
  await writeFile(join(home, '.kimi-code/bin/kimi'), `#!/bin/sh\necho home > "${home}/ran"\n`, { mode: 0o755 });
  await writeFile(join(bin, 'kimi'), `#!/bin/sh
echo "chosen $@" > "${home}/ran"
printf 'Opening browser for Kimi device login: https://www.kimi.com/code/authorize_device?user_code=AXWD-2GDC\\n' >&2
`, { mode: 0o755 });
  const coda = await fakeCoda(home, pluginEnv('kimi', { HOME: home, CODA_PLUGIN_STATE: state, CODA_TOOLS: JSON.stringify({ kimi: join(bin, 'kimi') }) })), login = operation(t, 'kimi', 'scripts/sign-in.mjs', coda.env);
  assert.equal(await login.ended, 0, login.stderr);
  assert.equal((await readFile(join(home, 'ran'), 'utf8')).trim(), 'chosen login');
});

test('the install command is the one the `install` operation runs', () => {
  const { commands } = manifest('kimi').contributes.protocolImplementations.find(one => one.kind === 'coda/resource@1');
  assert.equal(commands.install, 'scripts/install.mjs');
  assert.equal(manifest('kimi').contributes.tools.kimi.install, 'exec "$CODA_NODE" "$CODA_PLUGIN_PATH/scripts/install.mjs"');
});

// bash as Kimi's installer is fetched by it: a bash here notes how it was run, and runs `script`.
async function installer(t, script) {
  const home = await mkdtemp(join(tmpdir(), 'coda-kimi-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, 'fake-bin');
  await mkdir(bin);
  await writeFile(join(bin, 'bash'), `#!/bin/sh\n${script}`, { mode: 0o755 });
  return { home, install: operation(t, 'kimi', 'scripts/install.mjs', { ...pluginEnv('kimi', { HOME: home }), PATH: await barePath(home, bin, join(home, '.kimi-code/bin'), '/usr/bin', '/bin') }) };
}

test('Kimi is installed by its own installer at the version checked, touching nothing else, and the result is {}', async t => {
  const { home, install } = await installer(t, `printf '%s\\n' "$KIMI_NO_MODIFY_PATH" "$PATH" "$2" "$KIMI_VERSION" > "$HOME/installed"`);
  assert.equal(await install.ended, 0, install.stderr);
  assert.equal(install.stdout, '{}\n');
  const [noModify, path, script, version] = (await readFile(join(home, 'installed'), 'utf8')).trim().split('\n');
  assert.equal(noModify, '1');
  assert.ok(!path.split(':').includes(join(home, '.kimi-code/bin')), 'its directory is left off PATH, so an older kimi is not renamed');
  assert.equal(script, 'set -o pipefail; curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash');
  assert.equal(version, '2.1.1');
});

test('an installer that fails fails the install with a line of its own, and nothing on standard output', async t => {
  const { install } = await installer(t, 'exit 3');
  assert.equal(await install.ended, 1);
  assert.equal(install.stdout, '');
  assert.equal(install.stderr.trim(), 'Kimi 安装器失败（退出码 3）');
});

test('what the install says when the installer ends: well, with a code, by a signal, or never starting', () => {
  assert.equal(install(() => ({ status: 0 })), null);
  assert.equal(install(() => ({ status: 22 })), 'Kimi 安装器失败（退出码 22）');
  assert.equal(install(() => ({ status: null, signal: 'SIGTERM' })), 'Kimi 安装器失败（被信号 SIGTERM 结束）');
  assert.equal(install(() => ({ status: null, signal: null, error: Object.assign(new Error('spawn sh ENOENT'), { code: 'ENOENT' }) })), 'Kimi 安装器没能启动：ENOENT');
});

// The「Grok」type's sign-in and install (scripts/sign-in.mjs, install.mjs, the `sign-in` and `install` operations of
// `coda/resource@1`) run as Coda runs them, with a Grok CLI and a `coda` standing in for the real ones. What the sign-in waits for is
// never the clock: the CLI waits for the login to have dealt with what it printed (a file the login notes it in), the login's 20
// seconds for a link end when the test says so, and the CLI ends once the test says it is confirmed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { resourceRecords } from '../../helpers/resources.mjs';
import { barePath, endWait, fakeCoda, manifest, operation, pluginEnv, probed, run } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { browserLink, deviceCode } from '../../../plugins/grok/scripts/device-login.mjs';

const lastLine = text => text.split('\n').map(line => line.trim()).filter(Boolean).at(-1);
const link = 'https://accounts.x.ai/oauth2/device?user_code=ABCD-EF12';

// A machine's home with a Grok CLI where its installer puts it, printing what `grok login --device-auth` 1.0 does, in pieces: the
// first ends inside the link. FAKE_SILENT: says nothing of a link, and 0 when it is ended; FAKE_REFUSE: ends 1 with that line once
// all is printed; FAKE_END: ends 0 at once; FAKE_OTHER_STREAM: says a whole line on the other stream between the pieces. Else it
// ends 0 once `confirmed` is there. The other modes are named in the CLI below.
async function machine(t, extra = {}) {
  const home = await mkdtemp(join(tmpdir(), 'coda-grok-sign-in-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.grok/bin'), { recursive: true });
  await writeFile(join(home, '.grok/bin/grok'), `#!${process.execPath}
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const home = process.env.HOME, ack = process.env.TEST_START_ACK;
writeFileSync(join(home, 'invocation.json'), JSON.stringify({ args: process.argv.slice(2), browser: process.env.BROWSER, color: process.env.NO_COLOR }));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const heard = () => existsSync(ack) ? readFileSync(ack, 'utf8') : '';
const write = (stream, text) => new Promise(resolve => process[stream].write(text, resolve));
// Waits until the login has dealt with what was printed.
const until = async text => { while (!heard().includes(text)) await sleep(10); };
const early = name => writeFileSync(join(home, name), String(heard().includes('[run coda')));
const v2 = 'https://cursor.com/api/auth/login?redirect_uri=%2Fdone&force_authkit=0';
const finish = async () => { while (!existsSync(join(home, 'confirmed'))) await sleep(10); };
// FAKE_V2: what grok 2.0 prints on stderr, in pieces (the first ends inside the link, the second before the wait line).
// FAKE_V2_OTHER_STREAM: says a whole line on the other stream between the pieces. FAKE_OLD_SPLIT: a link without a code, the code
// in a later piece. FAKE_NOISE: help links and a loopback link, no login link. FAKE_WAITING: a wait line and no link.
if (process.env.FAKE_V2) {
  await write('stderr', 'Open this URL in a browser to sign in:\\n\\n  ' + v2.slice(0, 40));
  await until(v2.slice(0, 40));
  early('reported-early');
  if (process.env.FAKE_V2_OTHER_STREAM) { await write('stdout', 'Checking the network...\\n'); await until('Checking the network...'); }
  await write('stderr', v2.slice(40) + '\\n\\n');
  await until(v2.slice(-12));
  await sleep(50);
  early('reported-before-wait');
  await write('stderr', 'Waiting for the sign-in to finish...\\n');
  await finish();
}
else if (process.env.FAKE_OLD_SPLIT) {
  await write('stderr', 'To sign in, open this URL in your browser:\\n\\n  https://accounts.x.ai/oauth2/device\\n\\n');
  await until('/oauth2/device');
  await sleep(50);
  early('reported-early');
  await write('stderr', 'Confirm this code in your browser:\\n\\n  ABCD-EF12\\n\\nWaiting for authorization...\\n');
  await finish();
}
else if (process.env.FAKE_NOISE) {
  await write('stderr', 'Error: cannot reach the service, see https://status.x.ai\\nOpen this URL in a browser to sign in:\\n\\n  https://localhost/callback\\n\\nWaiting for the sign-in to finish...\\n');
  process.on('SIGTERM', () => { console.error('登录已取消'); process.exit(0); }); setInterval(() => {}, 1000);
}
else if (process.env.FAKE_WAITING) {
  await write('stderr', 'Waiting for the sign-in to finish...\\n');
  process.on('SIGTERM', () => { console.error('Cancelled'); process.exit(0); }); setInterval(() => {}, 1000);
}
else if (process.env.FAKE_SILENT) { console.error('Contacting x.ai...'); process.on('SIGTERM', () => { console.error('登录已取消'); process.exit(0); }); setInterval(() => {}, 1000); }
else {
  await write('stderr', '\\nTo sign in, open this URL in your browser:\\n\\n  https://accounts.x.ai/oauth2/device?user_code=ABCD-');
  await until('user_code=ABCD-');
  writeFileSync(join(home, 'reported-early'), String(heard().includes('[run coda')));
  if (process.env.FAKE_OTHER_STREAM) { await write('stdout', 'Checking the network...\\n'); await until('Checking the network...'); }
  await write('stderr', 'EF12\\n\\nConfirm this code in your browser:\\n\\n  \\x1b[1mABCD-EF12\\x1b[0m\\n\\nWaiting for authorization...\\n');
  if (process.env.FAKE_REFUSE) { console.error(process.env.FAKE_REFUSE); process.exit(1); }
  if (process.env.FAKE_END) process.exit(0);
  while (!existsSync(join(home, 'confirmed'))) await sleep(10);
}
`, { mode: 0o755 });
  const watch = { ack: join(home, 'ack'), gate: join(home, 'gate') };
  const env = pluginEnv('grok', { HOME: home, ...extra, ...(extra.FAKE_CODA_AFTER_EXIT ? { FAKE_CODA_AFTER_EXIT: watch.ack } : {}) });
  const coda = await fakeCoda(home, probed(env, watch));
  return { home, coda, watch, login: operation(t, 'grok', 'scripts/sign-in.mjs', coda.env) };
}
const reported = async coda => { for (let i = 0; i < 1000; i++) { const calls = await coda.calls(); if (calls.length) return calls; await delay(10); } throw new Error('没等到登录报告'); };

test('the Grok sign-in reports the link and code of the CLI\'s device login whole, uncoloured, opening no browser, and ends well once it is confirmed', async t => {
  const { home, coda, login } = await machine(t);
  assert.deepEqual(await reported(coda), [{ command: 'progress', input: { url: link, code: 'ABCD-EF12' } }]);
  assert.equal(await readFile(join(home, 'reported-early'), 'utf8'), 'false', 'nothing was reported of a link cut short');
  assert.deepEqual(JSON.parse(await readFile(join(home, 'invocation.json'), 'utf8')), { args: ['login', '--device-auth'], browser: '/usr/bin/true', color: '1' });
  await writeFile(join(home, 'confirmed'), '');
  assert.equal(await login.ended, 0, login.stderr);
  assert.equal(login.stdout, '{}\n');
  assert.equal((await coda.calls()).length, 1, 'once');
});

test('a line is read from one stream only: the other stream speaking in the middle of the link does not cut it', async t => {
  const { home, coda, login } = await machine(t, { FAKE_OTHER_STREAM: '1' });
  assert.deepEqual(await reported(coda), [{ command: 'progress', input: { url: link, code: 'ABCD-EF12' } }]);
  await writeFile(join(home, 'confirmed'), '');
  assert.equal(await login.ended, 0, login.stderr);
});

const v2link = 'https://cursor.com/api/auth/login?redirect_uri=%2Fdone&force_authkit=0';

test('the browser link of the Grok 2.0 CLI is reported alone once its wait line is there, not while it is cut short or the wait is not yet said, and the login ends well once confirmed', async t => {
  const { home, coda, login } = await machine(t, { FAKE_V2: '1' });
  assert.deepEqual(await reported(coda), [{ command: 'progress', input: { url: v2link } }]);
  assert.equal(await readFile(join(home, 'reported-early'), 'utf8'), 'false', 'nothing was reported of a link cut short');
  assert.equal(await readFile(join(home, 'reported-before-wait'), 'utf8'), 'false', 'nothing was reported before the wait line');
  await writeFile(join(home, 'confirmed'), '');
  assert.equal(await login.ended, 0, login.stderr);
  assert.equal(login.stdout, '{}\n');
  assert.equal((await coda.calls()).length, 1, 'once');
});

test('the browser link is read from one stream only: the other stream speaking in the middle of it does not cut it', async t => {
  const { home, coda, login } = await machine(t, { FAKE_V2: '1', FAKE_V2_OTHER_STREAM: '1' });
  assert.deepEqual(await reported(coda), [{ command: 'progress', input: { url: v2link } }]);
  await writeFile(join(home, 'confirmed'), '');
  assert.equal(await login.ended, 0, login.stderr);
});

test('a link without a code is not reported alone while a device code may still follow it: the link and code are reported whole', async t => {
  const { home, coda, login } = await machine(t, { FAKE_OLD_SPLIT: '1' });
  assert.deepEqual(await reported(coda), [{ command: 'progress', input: { url: 'https://accounts.x.ai/oauth2/device', code: 'ABCD-EF12' } }]);
  assert.equal(await readFile(join(home, 'reported-early'), 'utf8'), 'false', 'nothing was reported of the link before its code');
  await writeFile(join(home, 'confirmed'), '');
  assert.equal(await login.ended, 0, login.stderr);
  assert.equal((await coda.calls()).length, 1, 'once');
});

test('a help link in an error or a loopback link is no login link: nothing is reported, and the login times out saying what the CLI said', async t => {
  const { login, coda, watch } = await machine(t, { FAKE_NOISE: '1' });
  await endWait(watch, 'Waiting for the sign-in to finish...');
  assert.equal(await login.ended, 1);
  assert.equal(login.stdout, '');
  assert.equal(lastLine(login.stderr), '等待 Grok 返回登录链接超时（最后输出：Waiting for the sign-in to finish...）');
  assert.deepEqual(await coda.calls(), []);
});

test('a wait for the sign-in without a link times out with the timeout said, not the wait line, and what the CLI says when ended does not replace it', async t => {
  const { login, coda, watch } = await machine(t, { FAKE_WAITING: '1' });
  await endWait(watch, 'Waiting for the sign-in to finish...');
  assert.equal(await login.ended, 1);
  assert.equal(login.stdout, '');
  assert.match(login.stderr, /^等待 Grok 返回登录链接超时（最后输出：Waiting for the sign-in to finish\.\.\.）/);
  assert.equal(lastLine(login.stderr), '等待 Grok 返回登录链接超时（最后输出：Waiting for the sign-in to finish...）');
  assert.deepEqual(await coda.calls(), []);
});

test('what the CLI printed is read whole line by line: a bad link before the login link, a link cut short, loopback and plain-http links', () => {
  const intro = 'Open this URL in a browser to sign in:\n\n  ', wait = '\nWaiting for the sign-in to finish...\n';
  assert.deepEqual(browserLink(intro + v2link + '\n' + wait), { url: v2link });
  assert.equal(browserLink(intro + v2link + wait.slice(0, 12)), null, 'the wait line is not whole');
  assert.equal(browserLink(intro + v2link), null, 'the link is not whole');
  assert.equal(browserLink(`${intro}https://[::1]:80/x\n${wait}`), null);
  assert.equal(browserLink(`${intro}http://cursor.com/x\n${wait}`), null);
  assert.equal(browserLink(`${intro}https://127.0.0.1/x\n${wait}`), null);
  assert.equal(browserLink(`See https://status.x.ai\n${v2link}\n${wait}`), null, 'no introduction');
  assert.equal(browserLink(`${intro}${v2link}\nWaiting for authorization...\n`)?.url, v2link);
  assert.deepEqual(deviceCode('see https://\nhttps://accounts.x.ai/d?user_code=ABCD-EF12\n'), { url: 'https://accounts.x.ai/d?user_code=ABCD-EF12', code: 'ABCD-EF12' });
  assert.equal(deviceCode(`${intro}${v2link}\n${wait}`), null);
  // An unrelated link before the one that carries the code is not the login link, with or without the code on a line of its own.
  const device = 'https://accounts.x.ai/oauth2/device?user_code=ABCD-EF12';
  assert.deepEqual(deviceCode(`Note: https://status.x.ai\n\n  ${device}\n\n  ABCD-EF12\n`), { url: device, code: 'ABCD-EF12' });
  assert.equal(deviceCode('Note: https://status.x.ai\n  ABCD-EF12\n'), null, 'a notice\'s link is not paired with a code');
  const plain = 'https://accounts.x.ai/oauth2/device';
  assert.deepEqual(deviceCode(`Note: https://status.x.ai\n\nTo sign in, open this URL in your browser:\n\n  ${plain}\n\nConfirm this code in your browser:\n\n  ABCD-EF12\n\nWaiting for authorization...\n`), { url: plain, code: 'ABCD-EF12' }, 'the link the login introduces');
  assert.equal(deviceCode(`ABCD-EF12\n\nTo sign in, open this URL in your browser:\n\n  ${plain}\n`), null, 'a code before the link is not its code');
  assert.equal(deviceCode(`To sign in, open this URL in your browser:\nSee https://status.x.ai\n  ${plain}\n  ABCD-EF12\n`), null, 'only the first line after the introduction is the link');
  const loopbacks = ['localhost', 'LOCALHOST.', 'sub.localhost', '127.0.0.1', '127.0.0.2', '127.1', '0.0.0.0', '[::1]', '[::]', '[::ffff:127.0.0.0]', '[::ffff:127.0.0.1]', '[::ffff:127.255.255.255]', '[::ffff:0.0.0.0]'];
  for (const host of loopbacks) {
    assert.equal(deviceCode(`https://${host}/device?user_code=ABCD-EF12\n`), null, host);
    assert.equal(deviceCode(`To sign in, open this URL in your browser:\n\n  https://${host}/device\n\n  ABCD-EF12\n\nWaiting for authorization...\n`), null, host);
  }
  assert.deepEqual(deviceCode(`https://localhost/device?user_code=ABCD-EF12\n${device}\n`), { url: device, code: 'ABCD-EF12' }, 'a loopback link is skipped for the real one');
  // Only the first line after the introduction can be the link: a loopback link is not skipped for a help link after it.
  assert.equal(browserLink(`${intro}https://localhost/callback\nSee https://docs.x.ai/help\n${wait}`), null);
  assert.equal(browserLink(`${intro}Visit https://docs.x.ai/help\n${v2link}\n${wait}`), null);
  assert.deepEqual(browserLink(`${intro}\n\n${v2link}\n${wait}`), { url: v2link }, 'blank lines are skipped');
  for (const host of loopbacks) assert.equal(browserLink(`${intro}https://${host}/x\n${wait}`), null, host);
  // Hosts that only look like loopback ones are hosts: a name, or an IPv4-mapped 0.127.0.1.
  for (const host of ['127.login.example.com', 'localhost.example.com', '[::ffff:7f:1]']) {
    assert.deepEqual(browserLink(`${intro}https://${host}/x\n${wait}`), { url: `https://${host}/x` }, host);
    assert.deepEqual(deviceCode(`https://${host}/device?user_code=ABCD-EF12\n`), { url: `https://${host}/device?user_code=ABCD-EF12`, code: 'ABCD-EF12' }, host);
  }
});

test('a login the CLI ends without confirmation fails with the last line it said', async t => {
  const { login } = await machine(t, { FAKE_REFUSE: 'Error: access_denied' });
  assert.equal(await login.ended, 1);
  assert.equal(lastLine(login.stderr), 'Error: access_denied');
  assert.equal(login.stdout, '');
});

test('a CLI that prints no link in time is given up on with what it said then, not what it says when ended, even when it ends 0', async t => {
  const { login, coda, watch } = await machine(t, { FAKE_SILENT: '1' });
  await endWait(watch, 'Contacting x.ai...');
  assert.equal(await login.ended, 1);
  assert.equal(login.stdout, '');
  assert.equal(lastLine(login.stderr), '等待 Grok 返回登录链接超时（最后输出：Contacting x.ai...）');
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

test('without a Grok CLI the sign-in says so', async t => {
  const home = await mkdtemp(join(tmpdir(), 'coda-grok-sign-in-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const login = operation(t, 'grok', 'scripts/sign-in.mjs', { ...pluginEnv('grok', { HOME: home }), PATH: await barePath(home) });
  assert.equal(await login.ended, 1);
  assert.equal(login.stderr.trim(), '这台机器上找不到 Grok CLI');
});

// A bash that notes how it was run instead of fetching Grok's installer.
async function installer(t, script) {
  const home = await mkdtemp(join(tmpdir(), 'coda-grok-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, 'fake-bin');
  await mkdir(bin);
  await writeFile(join(bin, 'bash'), `#!/bin/sh\n${script}`, { mode: 0o755 });
  return { home, install: operation(t, 'grok', 'scripts/install.mjs', pluginEnv('grok', { HOME: home, PATH: `${bin}:/usr/bin:/bin`, SHELL: '/bin/zsh' })) };
}

// What an installer run here leaves in ~/.grok/bin: a `grok` whose version says `grok <said>`, or (null) one that does not start.
const leaves = said => `mkdir -p "$HOME/.grok/bin"; printf '#!/bin/sh\\n${said ? `echo grok ${said}` : 'exit 1'}\\n' > "$HOME/.grok/bin/grok"; chmod 755 "$HOME/.grok/bin/grok"\n`;

test('Grok is installed by its own installer, touching no shell configuration, and the result is {}', async t => {
  const { home, install } = await installer(t, `${leaves('1.0.52')}printf '%s\\n' "$SHELL" "$PATH" "$2" > "$HOME/installed"`);
  assert.equal(await install.ended, 0, install.stderr);
  assert.equal(install.stdout, '{}\n');
  const [shell, path, script] = (await readFile(join(home, 'installed'), 'utf8')).trimEnd().split('\n');
  assert.equal(shell, '', 'no shell configuration to update');
  assert.equal(path.split(':')[0], join(home, '.grok/bin'), 'nothing to link into ~/.local/bin');
  assert.equal(script, 'set -o pipefail; curl -fsSL https://x.ai/cli/install.sh | bash');
});

test('an installer that fails fails the install with a line of its own', async t => {
  const { install } = await installer(t, 'exit 3');
  assert.equal(await install.ended, 1);
  assert.equal(install.stdout, '');
  assert.equal(install.stderr.trim(), '安装失败（退出码 3）');
});

test('an installer that ends well but leaves no CLI that starts, or one too old, fails the install with the reason the setup would give', async t => {
  for (const [script, reason] of [
    ['exit 0', '安装后这台机器上没有 Grok CLI'],
    [leaves(null), home => `安装后Grok CLI 无法运行（${join(home, '.grok/bin/grok')}）`],
    [leaves('1.0.51'), '安装后Grok CLI 1.0.51 低于所需的 1.0.52'],
    [leaves('grok'), home => `安装后读不出 Grok CLI 的版本（${join(home, '.grok/bin/grok')}）`],
  ]) {
    const { home, install } = await installer(t, script);
    assert.equal(await install.ended, 1, script);
    assert.equal(install.stdout, '');
    assert.equal(install.stderr.trim(), typeof reason === 'function' ? reason(home) : reason);
  }
});

// What the first-choice path may hold that is no CLI (a leftover that cannot run), with a `grok` on the PATH that is: the record, the
// sign-in and the setup all take the one that runs, and say "not installed" only when there is none.
test('a file that cannot run on the first-choice path does not hide the Grok CLI on the PATH, in the record, the sign-in and the setup', async t => {
  const home = await mkdtemp(join(tmpdir(), 'coda-grok-leftover-')), bin = join(home, 'bin'), noInstaller = join(home, 'no-installer');
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.grok/bin'), { recursive: true });
  await mkdir(bin); await mkdir(noInstaller); await mkdir(join(home, 'alone'));
  await writeFile(join(home, '.grok/bin/grok'), '#!/bin/sh\nexit 1\n', { mode: 0o644 });
  // The one that runs says its version (the setup asks), and prints a device login and ends.
  await writeFile(join(bin, 'grok'), `#!/bin/sh
[ "$1" = --version ] && { echo 'grok 1.0.52'; exit 0; }
echo "$@" > "${home}/ran"
printf '\\nhttps://accounts.x.ai/oauth2/device?user_code=ABCD-EF12\\n' >&2
`, { mode: 0o755 });
  // An installer that would be run for a CLI not found is a failure here, not the network.
  await writeFile(join(noInstaller, 'bash'), `#!/bin/sh\n: > "${home}/installer-ran"\nexit 1\n`, { mode: 0o755 });
  // Everything the lookup reads is in the test's own directory: the home, the first-choice path under it, and the PATH.
  const path = await barePath(home, noInstaller, bin), env = { ...pluginEnv('grok', { HOME: home, GROK_HOME: '' }), PATH: path };
  const [record] = await resourceRecords(pluginDir('grok'), { env });
  assert.equal(record.spec.signIn.installed, true);
  const coda = await fakeCoda(home, env), login = operation(t, 'grok', 'scripts/sign-in.mjs', coda.env);
  assert.equal(await login.ended, 0, login.stderr);
  assert.equal((await readFile(join(home, 'ran'), 'utf8')).trim(), 'login --device-auth');
  const setup = await run(manifest('grok').contributes.setup.command, { ...env, CODA_NODE: process.execPath });
  assert.deepEqual([setup.code, setup.stdout.trim()], [0, 'Grok CLI 1.0.52'], setup.stderr);
  assert.equal(existsSync(join(home, 'installer-ran')), false, 'nothing was installed');
  // With none on the PATH, the leftover alone is not an installed CLI.
  const [alone] = await resourceRecords(pluginDir('grok'), { env: { ...env, PATH: await barePath(join(home, 'alone'), noInstaller) } });
  assert.equal(alone.spec.signIn.installed, false);
});

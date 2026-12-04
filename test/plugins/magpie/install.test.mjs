// The `install` of the Magpie plugin's `magpie` tool: Magpie's installer where Coda hands over no magpie, else `magpie update` of the
// one it hands over, and nothing else: no gateway is asked or restarted (setup.mjs moves a gateway over). magpie and the installer are
// scripts of the test's: nothing of the machine's Magpie is run or asked, and nothing reaches the network.
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { manifest, pluginEnv, run } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { install, installer, LIMITS, told } from '../../../plugins/magpie/scripts/install.mjs';

function machine(t) {
  const dir = mkdtempSync(join(tmpdir(), 'coda-magpie-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, log: join(dir, 'log') };
}
// magpie: writes down what it is asked, with whether its standard input ends at once (`eof`); `update` ends with `code`, saying `said`.
function magpie({ dir, log }, { code = 0, said = '✓ updated to 0.1.5300', name = 'magpie' } = {}) {
  const path = join(dir, name);
  writeFileSync(path, `#!${process.execPath}
const { appendFileSync, fstatSync, statSync } = require('node:fs');
// Closed, or /dev/null: what is read ends at once. Anything else is not read, which could wait.
let stdin = 'eof';
try { if (fstatSync(0).rdev !== statSync('/dev/null').rdev || !fstatSync(0).isCharacterDevice()) stdin = 'open'; } catch {}
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: process.argv.slice(2), stdin }) + '\\n');
if (process.argv[2] === 'update') { console.log(${JSON.stringify(said)}); process.exit(${code}); }
process.exit(9);
`, { mode: 0o755 });
  return path;
}
const asked = ({ log }) => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
const ENV = { PATH: '/usr/bin:/bin' };
async function failure(promise) {
  try { await promise; } catch (error) { return told(error); }
  assert.fail('it did not fail');
}

test('with no magpie handed over, Magpie\'s installer runs, on Linux for the terminal build, and no magpie is run', async t => {
  const m = machine(t), fake = join(m.dir, 'installer');
  writeFileSync(fake, `#!/bin/sh\necho "installer $*" >> '${m.log}'\n`, { mode: 0o755 });
  assert.equal(await install({ magpie: null, command: [fake, '--tui'], env: ENV }), 'installed');
  assert.equal(readFileSync(m.log, 'utf8'), 'installer --tui\n');
  assert.deepEqual(installer('linux').slice(-1), ['--tui']);
  assert.ok(!installer('darwin').includes('--tui'));
  assert.match(installer('darwin')[2], /curl -fsSL https:\/\/usemagpie\.ai\/install\.sh \| sh/);
  writeFileSync(fake, '#!/bin/sh\necho "curl: (6) Could not resolve host" >&2\nexit 6\n');
  assert.equal(await failure(install({ magpie: null, command: [fake], env: ENV })), '安装：Magpie 安装器 退出码 6：curl: (6) Could not resolve host');
});

test('with magpie handed over: magpie update, standard input closed, and nothing more', async t => {
  const m = machine(t);
  assert.equal(await install({ magpie: magpie(m), env: ENV }), 'updated');
  assert.deepEqual(asked(m), [{ args: ['update'], stdin: 'eof' }]);
});

test('an update that does not end in its time is killed and said', async t => {
  const m = machine(t), slow = join(m.dir, 'slow');
  writeFileSync(slow, `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`, { mode: 0o755 });
  assert.equal(await failure(install({ magpie: slow, limits: { ...LIMITS, update: 300 }, env: ENV })), '升级：magpie update 0 秒内没有结束');
});

test('run as Coda runs the manifest\'s install: the magpie of CODA_TOOLS, not another on the PATH, no gateway asked; a failure is one line of standard error, no prefix', async t => {
  const m = machine(t), copy = join(m.dir, 'plugin'), bin = join(m.dir, 'bin');
  // A gateway where the model services point, which writes down any request.
  const requests = [];
  const server = createServer((req, res) => { requests.push(req.url); res.end('{"version":"0.1.1330","serves":"serve"}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  cpSync(pluginDir('magpie'), copy, { recursive: true });
  const declared = manifest('magpie');
  for (const provider of declared.contributes.modelProviders) provider.url = provider.url.replace('127.0.0.1:3425', `127.0.0.1:${server.address().port}`);
  writeFileSync(join(copy, 'package.json'), JSON.stringify(declared));
  const failing = magpie(m, { code: 1, said: 'nope', name: 'failing' });
  // The one on the PATH would pass.
  mkdirSync(bin);
  magpie({ ...m, dir: bin });
  const ran = await run(declared.contributes.tools.magpie.install, { ...pluginEnv('magpie', { CODA_NODE: process.execPath, PATH: `${bin}:/bin` }),
    CODA_PLUGIN_PATH: copy, CODA_TOOLS: JSON.stringify({ magpie: failing }) });
  assert.deepEqual([ran.code, ran.stderr], [1, '升级：magpie update 退出码 1：nope\n']);
  assert.deepEqual(asked(m), [{ args: ['update'], stdin: 'eof' }]);
  assert.deepEqual(requests, []);
});

test('the manifest declares magpie for Coda to find, ask with the sign-ins unread, install and upgrade', () => {
  const { engines, contributes: { tools } } = manifest('magpie');
  assert.ok(engines.coda >= 42);
  assert.deepEqual(tools.magpie, {
    find: ['~/.local/bin/magpie', 'magpie', '/Applications/magpie.app/Contents/MacOS/magpie', '~/Applications/magpie.app/Contents/MacOS/magpie'],
    version: ['--version'], versionEnv: { MAGPIE_NO_ACCOUNTS: '1' }, recommended: '0.1.5226',
    install: 'exec "$CODA_NODE" "$CODA_PLUGIN_PATH/scripts/install.mjs"' });
  // Each step within the ten minutes Coda gives an install command.
  assert.ok(LIMITS.installer < 10 * 60_000 && LIMITS.update < 10 * 60_000);
});

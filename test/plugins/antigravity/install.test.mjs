// The install command (scripts/install.mjs: Google's installer where Coda hands over no `agy`, `agy update` of the one it hands over),
// the manifest's declaration of the tool, and the entry relaying Coda's instructions (the entry's own: entry.test.mjs).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acpArgs } from '../../../plugins/antigravity/scripts/agy.mjs';
import { install } from '../../../plugins/antigravity/scripts/install.mjs';
import { manifest, operation, pluginEnv } from '../command.mjs';
import { relaysInstructions } from '../relay.mjs';

test('only an older agy rejecting the memory flag runs without it', () => {
  const args = ['acp', '--agent', 'fixture'];
  const probe = result => acpArgs('agy', args, {}, (binary, argv) => {
    assert.deepEqual(argv, ['--disable-memory', 'acp', '--help']);
    return result;
  });
  assert.deepEqual(probe({ status: 2, stderr: 'flags provided but not defined: -disable-memory\nUsage of agy:' }), args);
  for (const status of [0, 1, null]) assert.deepEqual(probe({ status }), ['--disable-memory', ...args]);
});

test('the entry relays agy acp from the CLI in CODA_TOOLS and forwards Coda instructions unchanged', t =>
  relaysInstructions(t, 'antigravity', 'bin/agy', ['--disable-memory', 'acp'], { list: {}, delete: {} }, { tool: 'agy' }));

test('the manifest declares the agy tool, found where Google\'s installer puts it and then on the PATH, asked its version with auto-update off, and the Antigravity agent needs it', () => {
  const { engines, contributes } = manifest('antigravity');
  assert.equal(engines.coda, 108);
  assert.equal(contributes.setup, undefined);
  assert.deepEqual(contributes.tools, { agy: { find: ['~/.local/bin/agy', 'agy'], minimum: '1.5.20', version: ['--version'],
    versionEnv: { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, install: 'exec "$CODA_NODE" "$CODA_PLUGIN_PATH/scripts/install.mjs"' } });
  assert.deepEqual(contributes.agentTools, { [contributes.agents[0].id]: ['agy'] });
  const { commands } = contributes.protocolImplementations.find(one => one.kind === 'coda/resource@1');
  assert.equal(commands.install, 'scripts/install.mjs', 'the resource page\'s install is the same script');
});

// A home with profiles and a fake curl that serves Google's installer in place of Google's: it notes the HOME and arguments it runs
// with, edits the profiles of that HOME as `agy install` does, and puts an `agy` in --dir. `tools`: what Coda hands over (CODA_TOOLS).
// Nothing runs until `start()`: what a test needs in place (a fake `agy`, another `curl`) is written first.
async function machine(t, tools) {
  const home = await mkdtemp(join(tmpdir(), 'coda-antigravity-install-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const profile of ['.bashrc', '.zshrc', '.profile']) await writeFile(join(home, profile), `# ${profile}\n`);
  await mkdir(join(home, 'fake-bin'));
  await writeFile(join(home, 'fake-bin/curl'), `#!/bin/sh
cat <<'EOT'
echo "$HOME|$*" > "${home}/ran"
echo 'export PATH=x' >> "$HOME/.bashrc"
mkdir -p "$2" && printf '%s\\n' '#!/bin/sh' 'echo 1.5.20' > "$2/agy" && chmod +x "$2/agy"
EOT
`, { mode: 0o755 });
  const env = pluginEnv('antigravity', { HOME: home, CODA_NODE: process.execPath, PATH: `${join(home, 'fake-bin')}:/usr/bin:/bin` });
  delete env.CODA_TOOLS;
  if (tools) env.CODA_TOOLS = JSON.stringify(tools(home));
  return { home, start: () => operation(t, 'antigravity', 'scripts/install.mjs', env) };
}

test('without an agy handed over, Google\'s installer runs under a temporary HOME, the binary going to the real ~/.local/bin, and the shell profiles are left alone', async t => {
  const { home, start } = await machine(t), ran = start();
  assert.equal(await ran.ended, 0, ran.stderr);
  assert.equal(ran.stdout, '{}\n');
  const [installerHome, args] = (await readFile(join(home, 'ran'), 'utf8')).trimEnd().split('|');
  assert.notEqual(installerHome, home, 'the installer runs with another HOME');
  assert.equal(args, `--dir ${join(home, '.local/bin')}`);
  assert.equal(existsSync(installerHome), false, 'and it is removed');
  assert.equal(existsSync(join(home, '.local/bin/agy')), true);
  for (const profile of ['.bashrc', '.zshrc', '.profile']) assert.equal(await readFile(join(home, profile), 'utf8'), `# ${profile}\n`, profile);
});

// The installer does nothing where the agy it would write exists, so an agy that is handed over, too old or broken, is updated by its own
// `agy update`, and the installer is not run.
test('with an agy handed over, that one is run with `update` and Google\'s installer is not run', async t => {
  const { home, start } = await machine(t, home => ({ agy: join(home, 'elsewhere/agy') }));
  await mkdir(join(home, 'elsewhere'));
  await writeFile(join(home, 'elsewhere/agy'), `#!/bin/sh\necho "$@" > "${home}/updated"\n`, { mode: 0o755 });
  const ran = start();
  assert.equal(await ran.ended, 0, ran.stderr);
  assert.equal(ran.stdout, '{}\n');
  assert.equal((await readFile(join(home, 'updated'), 'utf8')).trim(), 'update');
  assert.equal(existsSync(join(home, 'ran')), false, 'the installer did not run');
});

test('a failing installer fails the install with a line of its own, and nothing on standard output', async t => {
  const { home, start } = await machine(t);
  await writeFile(join(home, 'fake-bin/curl'), '#!/bin/sh\nexit 22\n', { mode: 0o755 });
  const failed = start();
  assert.equal(await failed.ended, 1);
  assert.equal(failed.stdout, '');
  assert.equal(failed.stderr.trim(), 'Antigravity 安装器失败（退出码 22）');
});

test('a failing update fails the install with a line of its own, and nothing on standard output', async t => {
  const { home, start } = await machine(t, home => ({ agy: join(home, 'agy') }));
  await writeFile(join(home, 'agy'), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  const failed = start();
  assert.equal(await failed.ended, 1);
  assert.equal(failed.stdout, '');
  assert.equal(failed.stderr.trim(), 'agy update失败（退出码 3）');
});

test('what the install says when the installer or the update ends: well, with a code, by a signal, too slowly, or never starting', () => {
  const never = () => { throw new Error('not run'); };
  assert.equal(install(null, { installer: () => ({ status: 0 }), update: never }), null);
  assert.equal(install('/x/agy', { installer: never, update: path => ({ status: path === '/x/agy' ? 0 : 1 }) }), null);
  assert.equal(install(null, { installer: () => ({ status: 22 }) }), 'Antigravity 安装器失败（退出码 22）');
  assert.equal(install('/x/agy', { update: () => ({ status: 1 }) }), 'agy update失败（退出码 1）');
  assert.equal(install('/x/agy', { update: () => ({ status: null, signal: 'SIGKILL' }) }), 'agy update失败（被信号 SIGKILL 结束）');
  assert.equal(install('/x/agy', { update: () => ({ status: null, signal: 'SIGTERM', error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) }) }), 'agy update超时');
  assert.equal(install(null, { installer: () => ({ status: null, signal: null, error: Object.assign(new Error('spawn bash ENOENT'), { code: 'ENOENT' }) }) }), 'Antigravity 安装器没能启动：ENOENT');
});

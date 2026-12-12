import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findPi,
  legacyManagedPi,
  managedPi,
  managedPrefix,
  MIN_PI_VERSION,
  PACKAGE,
  PI_SERIES,
  VERIFIED_PI_VERSION,
  resolvePiLaunch,
} from '../../../plugins/pi/agent/pi-command.mjs';
import { RollbackError } from '../../../plugins/pi/agent/pi-runtime.mjs';
import { setup } from '../../../plugins/pi/agent/setup.mjs';

const home = '/home/me';
const state = '/state/pi-plugin';
const node = '/coda/node/bin/node';
const own = managedPi({}, home);
const npmActual = join(home, '.local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js');

function machine({
  versions = {},
  updateResult = { version: '1.5.0', path: own, installed: true },
  realpath = path => path,
} = {}) {
  const ran = [];
  const said = [];
  const updates = [];
  let updated = false;
  return {
    ran,
    said,
    updates,
    options: {
      node,
      run: (command, args) => {
        ran.push([command, ...args]);
        if (updated && command === updateResult.path) return { status: 0, stdout: `${updateResult.version}\n` };
        return versions[command]?.() ?? { status: null, error: new Error('ENOENT') };
      },
      update: options => {
        updates.push(options);
        if (updateResult instanceof Error) throw updateResult;
        updated = true;
        return updateResult;
      },
      realpath,
      say: line => said.push(line),
      fail: line => said.push(`! ${line}`),
    },
  };
}

test('Pi lookup uses explicit settings, PATH, common installs, managed ~/.local and the legacy state copy', () => {
  const find = (settings, usable, read = () => []) => findPi(settings, {
    env: { PATH: '/a:/b', CODA_PLUGIN_STATE: state },
    home,
    usable: path => usable.includes(path),
    read,
  });
  assert.equal(find({ 'pi.commandPath': '/opt/pi' }, []), '/opt/pi');
  assert.equal(find({}, ['/b/pi', own]), '/b/pi');
  assert.equal(find({ 'pi.commandPath': 'pi' }, [own]), own);
  assert.equal(find({}, [legacyManagedPi({ CODA_PLUGIN_STATE: state })]), legacyManagedPi({ CODA_PLUGIN_STATE: state }));
  assert.equal(find({}, []), 'pi');
});

test('Pi lookup also finds nvm, fnm and asdf installs when Coda did not inherit their PATH', () => {
  const nvm = join(home, '.nvm/versions/node');
  const fnm = join(home, '.local/share/fnm/node-versions');
  const requested = [];
  const read = (path) => {
    requested.push(path);
    if (path === nvm) return [{ name: 'v22.9.0', isDirectory: () => true }, { name: 'v22.10.0', isDirectory: () => true }];
    if (path === fnm) return [{ name: 'v24.1.0', isDirectory: () => true }];
    return [];
  };
  const nvmPi = join(nvm, 'v22.10.0/bin/pi');
  assert.equal(findPi({}, { env: {}, home, read, usable: path => path === nvmPi }), nvmPi);
  assert.ok(requested.includes(fnm));
});

test('Pi lookup finds an fnm install in its macOS data directory', () => {
  const fnm = join(home, 'Library/Application Support/fnm/node-versions');
  const read = path => path === fnm ? [{ name: 'v24.1.0', isDirectory: () => true }] : [];
  const fnmPi = join(fnm, 'v24.1.0/installation/bin/pi');
  assert.equal(findPi({}, { env: {}, home, read, usable: path => path === fnmPi }), fnmPi);
});

test('automatic launch resolution is the machine Pi rather than a plugin-private package', () => {
  assert.equal(resolvePiLaunch({}, {
    env: { PATH: '/usr/local/bin' },
    home,
    usable: path => path === '/usr/local/bin/pi',
  }), '/usr/local/bin/pi');
});

test('the managed runtime is a normal npm prefix at ~/.local', () => {
  assert.equal(managedPrefix({}, home), join(home, '.local'));
  assert.equal(managedPrefix({ CODA_PI_PREFIX: '/managed' }, home), '/managed');
  assert.equal(managedPi({}, home), join(home, '.local/bin/pi'));
  assert.equal(legacyManagedPi({ CODA_PLUGIN_STATE: state }), join(state, 'pi/bin/pi'));
});

test('a pi file on PATH that cannot execute is skipped', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pi-path-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const brokenDir = join(dir, 'broken');
  const workingDir = join(dir, 'working');
  await mkdir(brokenDir);
  await mkdir(workingDir);
  const broken = join(brokenDir, 'pi');
  const working = join(workingDir, 'pi');
  await writeFile(broken, '#!/bin/sh\n');
  await writeFile(working, '#!/bin/sh\necho 1.5.0\n');
  await chmod(working, 0o755);
  assert.equal(findPi({}, { env: { PATH: `${brokenDir}:${workingDir}` }, home: dir }), working);
});

test('an existing supported Pi is taken over without invoking npm', () => {
  const m = machine({ versions: { '/usr/local/bin/pi': () => ({ status: 0, stdout: 'pi 1.5.0\n' }) } });
  assert.equal(setup({ env: {}, home, ...m.options, find: () => '/usr/local/bin/pi' }), 0);
  assert.deepEqual(m.ran, [['/usr/local/bin/pi', '--version']]);
  assert.equal(m.updates.length, 0);
  assert.deepEqual(m.said, ['已有 Pi 1.5.0 可用：/usr/local/bin/pi']);
});

test('setup cleans a stale committed backup before taking over the existing Pi', async t => {
  const runtimeHome = await mkdtemp(join(tmpdir(), 'pi-setup-recovery-'));
  t.after(() => rm(runtimeHome, { recursive: true, force: true }));
  const prefix = join(runtimeHome, '.local');
  const runtimeCommand = managedPi({}, runtimeHome);
  const runtimeActual = join(prefix, `lib/node_modules/${PACKAGE}/dist/bundle/cli.js`);
  const backup = join(prefix, '.coda-pi-backup-stale');
  const lock = join(prefix, '.coda-pi-update.lock');
  await mkdir(backup, { recursive: true });
  await mkdir(lock, { recursive: true });
  await writeFile(join(backup, 'transaction.json'), JSON.stringify({
    schemaVersion: 1,
    phase: 'committed',
    states: [],
  }));
  await writeFile(join(lock, 'owner-999999999-0f0f'), '');
  const m = machine({
    versions: { [runtimeCommand]: () => ({ status: 0, stdout: '1.5.0\n' }) },
    realpath: path => path === runtimeCommand ? runtimeActual : path,
  });

  assert.equal(setup({
    env: {},
    home: runtimeHome,
    ...m.options,
    find: () => runtimeCommand,
  }), 0);
  await assert.rejects(stat(backup), error => error.code === 'ENOENT');
  await assert.rejects(stat(lock), error => error.code === 'ENOENT');
  assert.deepEqual(m.said, [`已有 Pi 1.5.0 可用：${runtimeCommand}`]);
});

test('a missing Pi installs the verified series into ~/.local/bin', () => {
  const m = machine({ updateResult: { version: VERIFIED_PI_VERSION, path: own, installed: true } });
  assert.equal(setup({ env: {}, home, ...m.options, find: () => m.updates.length ? own : 'pi' }), 0);
  assert.equal(m.updates.length, 1);
  assert.equal(m.updates[0].series, PI_SERIES);
  assert.equal(m.said[0], `安装 Pi ${PI_SERIES}.x 到 ${own}`);
  assert.equal(m.said.at(-1), `已安装 Pi ${VERIFIED_PI_VERSION}：${own}`);
});

test('a leftover pi.updateLatest value is ignored: setup behaves exactly as without it', () => {
  const external = '/opt/homebrew/bin/pi';
  const npmGlobal = '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js';
  const scenarios = [
    ['missing', 0, { find: m => m.updates.length ? own : 'pi' }],
    ['in the series', 0, {
      versions: { [external]: () => ({ status: 0, stdout: `${MIN_PI_VERSION}\n` }) },
      realpath: () => npmGlobal,
      find: () => external,
    }],
    ['below the series, npm', 0, {
      versions: { [external]: () => ({ status: 0, stdout: '1.2.0\n' }) },
      updateResult: { version: '1.5.0', path: external },
      realpath: () => npmGlobal,
      find: () => external,
    }],
    ['below the series, custom', 1, {
      versions: { '/custom/pi': () => ({ status: 0, stdout: '1.2.0\n' }) },
      find: () => '/custom/pi',
    }],
    ['below the series, explicit path', 1, {
      versions: { [external]: () => ({ status: 0, stdout: '1.2.0\n' }) },
      realpath: () => npmGlobal,
      settings: { 'pi.commandPath': external },
      find: () => external,
    }],
  ];
  const outcome = (machineOptions, find, pluginSettings) => {
    const m = machine(machineOptions);
    const env = pluginSettings === undefined ? {} : { CODA_PLUGIN_SETTINGS: pluginSettings };
    const code = setup({ env, home, ...m.options, find: () => find(m) });
    return { code, said: m.said, series: m.updates.map(update => update.series), ran: m.ran };
  };
  for (const [name, code, { find, settings = {}, ...machineOptions }] of scenarios) {
    const baseline = outcome(machineOptions, find, JSON.stringify(settings));
    assert.equal(baseline.code, code, name);
    assert.ok(baseline.said.length > 0, name);
    for (const stored of [true, false, 'true', 'yes', 1, null]) {
      const given = outcome(machineOptions, find, JSON.stringify({ ...settings, 'pi.updateLatest': stored }));
      assert.deepEqual(given, baseline, `${name}: pi.updateLatest ${JSON.stringify(stored)}`);
    }
  }
  // Corrupt settings fall back to empty settings instead of throwing.
  for (const [name, , { find, settings, ...machineOptions }] of scenarios) {
    if (settings) continue;
    assert.deepEqual(outcome(machineOptions, find, '{not json'), outcome(machineOptions, find, undefined), `${name}: corrupt JSON`);
  }
});

test('an automatically discovered npm copy below the minimum is upgraded in place', () => {
  const m = machine({
    versions: { [own]: () => ({ status: 0, stdout: '1.0.9\n' }) },
    realpath: path => path === own ? npmActual : path,
  });
  assert.equal(setup({ env: {}, home, ...m.options, find: () => own }), 0);
  assert.equal(m.updates.length, 1);
  assert.equal(m.updates[0].series, PI_SERIES);
  assert.equal(m.said.at(-1), `已升级到兼容版本 Pi 1.5.0：${own}`);
});

const forbiddenGuidance = ['跟随最新版', '留为 pi 让插件自动安装'];

test('an explicit npm path below the series is protected, and the guidance says to clear pi.commandPath', () => {
  const old = machine({
    versions: { [own]: () => ({ status: 0, stdout: '1.0.9\n' }) },
    realpath: path => path === own ? npmActual : path,
  });
  const env = { CODA_PLUGIN_SETTINGS: JSON.stringify({ 'pi.commandPath': own }) };
  assert.equal(setup({ env, home, ...old.options, find: () => own }), 1);
  assert.equal(old.updates.length, 0);
  assert.equal(old.said.length, 1);
  const line = old.said[0];
  assert.ok(line.startsWith(`! Pi 1.0.9（${own}）不满足最低版本 ${MIN_PI_VERSION}（需要该版本或更新的稳定版）`));
  assert.match(line, new RegExp(`你在 pi\\.commandPath 里指定的，插件不会改动它.*升到 ${PI_SERIES} 或更新.*清空 pi\\.commandPath`));
  assert.ok(!line.includes('低于最低版本'));
  for (const text of forbiddenGuidance) assert.ok(!line.includes(text), text);
});

test('a recognized npm global install below the series is upgraded in its own prefix to the series', () => {
  const external = '/opt/homebrew/bin/pi';
  const m = machine({
    versions: { [external]: () => ({ status: 0, stdout: '1.2.0\n' }) },
    updateResult: { version: '1.5.0', path: external },
    realpath: () => '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
  });
  assert.equal(setup({ env: {}, home, ...m.options, find: () => external }), 0);
  assert.equal(m.updates.length, 1);
  assert.equal(m.updates[0].series, PI_SERIES);
  assert.equal(m.said[0], `更新 Pi ${PI_SERIES}.x 到 /opt/homebrew`);
  assert.equal(m.said.at(-1), `已升级到兼容版本 Pi 1.5.0：${external}`);
});

test('an existing Pi inside the series is never touched, whatever installed it', () => {
  const external = '/opt/homebrew/bin/pi';
  for (const [name, realpath] of [
    ['npm', () => '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'],
    ['Homebrew', path => path === external ? '/opt/homebrew/Cellar/pi-coding-agent/1.5.0/bin/pi' : path],
    ['custom', path => path],
  ]) {
    const m = machine({ versions: { [external]: () => ({ status: 0, stdout: `${PI_SERIES}.3\n` }) }, realpath });
    assert.equal(setup({ env: {}, home, ...m.options, find: () => external }), 0, name);
    assert.equal(m.updates.length, 0, name);
    assert.deepEqual(m.said, [`已有 Pi ${PI_SERIES}.3 可用：${external}`], name);
  }
});

test('a Homebrew formula below the series is upgraded through brew and reports where it went', () => {
  const external = '/opt/homebrew/bin/pi';
  const m = machine({
    versions: { [external]: () => ({ status: 0, stdout: '1.2.0\n' }) },
    updateResult: { version: '1.5.0', path: external },
    realpath: path => path === external ? '/opt/homebrew/Cellar/pi-coding-agent/1.2.0/bin/pi' : path,
  });
  assert.equal(setup({ env: {}, home, ...m.options, find: () => external }), 0);
  assert.equal(m.updates.length, 1);
  assert.deepEqual(m.said, [
    '更新 Pi latest 到 Homebrew（brew upgrade pi-coding-agent）',
    `已升级到兼容版本 Pi 1.5.0：${external}`,
  ]);
});

test('pnpm 11 and environment-configured Bun and pnpm homes are searched', () => {
  const find = (env, path) => findPi({}, { env, home, usable: candidate => candidate === path });
  for (const path of [join(home, 'Library/pnpm/bin/pi'), join(home, '.local/share/pnpm/bin/pi')]) {
    assert.equal(find({}, path), path);
  }
  assert.equal(find({ PNPM_HOME: '/pnpm-home' }, '/pnpm-home/bin/pi'), '/pnpm-home/bin/pi');
  assert.equal(find({ PNPM_HOME: '/pnpm-home' }, '/pnpm-home/pi'), '/pnpm-home/pi');
  assert.equal(find({ BUN_INSTALL: '/bun-home' }, '/bun-home/bin/pi'), '/bun-home/bin/pi');
});

test('custom installers are taken over but never overwritten or falsely reported as updatable', () => {
  const current = machine({ versions: { '/custom/pi': () => ({ status: 0, stdout: '1.5.0\n' }) } });
  assert.equal(setup({ env: {}, home, ...current.options, find: () => '/custom/pi' }), 0);
  assert.equal(current.updates.length, 0);

  for (const answer of [{ status: 0, stdout: '1.0.9\n' }, { status: 1 }]) {
    const external = machine({ versions: { '/custom/pi': () => answer } });
    assert.equal(setup({ env: {}, home, ...external.options, find: () => '/custom/pi' }), 1);
    assert.equal(external.updates.length, 0);
  }

  // Automatically discovered, below the series and not upgradable: the source is the problem.
  for (const reported of ['1.0.9', `${MIN_PI_VERSION}-beta.1`]) {
    const old = machine({ versions: { '/custom/pi': () => ({ status: 0, stdout: `${reported}\n` }) } });
    assert.equal(setup({ env: {}, home, ...old.options, find: () => '/custom/pi' }), 1);
    assert.equal(old.updates.length, 0);
    assert.equal(old.said.length, 1);
    const line = old.said[0];
    assert.ok(line.startsWith(`! Pi ${reported}（/custom/pi）不满足最低版本 ${MIN_PI_VERSION}（需要该版本或更新的稳定版）`), line);
    assert.match(line, new RegExp(`来源无法自动升级.*升到 ${PI_SERIES} 或更新.*改用 npm、Homebrew、Bun 或 pnpm 安装`));
    assert.ok(!line.includes('低于最低版本'));
    assert.ok(!line.includes('清空 pi.commandPath'));
    for (const text of forbiddenGuidance) assert.ok(!line.includes(text), text);
  }
});

test('a Pi that cannot run is reported by the outer branches, without touching it', () => {
  const unrunnable = { '/custom/pi': () => ({ status: 1 }) };
  const explicit = machine({ versions: unrunnable });
  const env = { CODA_PLUGIN_SETTINGS: JSON.stringify({ 'pi.commandPath': '/custom/pi' }) };
  assert.equal(setup({ env, home, ...explicit.options, find: () => '/custom/pi' }), 1);
  assert.equal(explicit.updates.length, 0);
  assert.deepEqual(explicit.said, ['! 设置里的 Pi 路径无法运行：/custom/pi。请改正 pi.commandPath，或改回 pi 使用自动发现/插件安装。']);

  const discovered = machine({ versions: unrunnable });
  assert.equal(setup({ env: {}, home, ...discovered.options, find: () => '/custom/pi' }), 1);
  assert.equal(discovered.updates.length, 0);
  assert.deepEqual(discovered.said, ['! 找到的 Pi /custom/pi 无法运行。请修复或删除它，或在 pi.commandPath 中指定另一个 Pi。']);

  // An upgradable discovered install that cannot run is reinstalled instead.
  const npmOwned = machine({ versions: { [own]: () => ({ status: 1 }) }, realpath: path => path === own ? npmActual : path });
  setup({ env: {}, home, ...npmOwned.options, find: () => own });
  assert.equal(npmOwned.updates.length, 1);
});

test('a custom executable at the managed path is treated as external', () => {
  const m = machine({ versions: { [own]: () => ({ status: 0, stdout: '1.0.9\n' }) } });
  assert.equal(setup({ env: {}, home, ...m.options, find: () => own, realpath: path => path }), 1);
  assert.equal(m.updates.length, 0);
});

test('installer failures become the final setup line', () => {
  const m = machine({ updateResult: new Error('network unavailable') });
  assert.equal(setup({ env: {}, home, ...m.options, find: () => 'pi' }), 1);
  assert.match(m.said.at(-1), /^! 安装 Pi 失败：network unavailable/);
});

test('an update failure keeps a Pi that turned supported meanwhile', () => {
  const external = '/opt/homebrew/bin/pi';
  let probes = 0;
  const m = machine({
    versions: { [external]: () => ({ status: 0, stdout: ++probes === 1 ? '1.2.0\n' : '1.5.0\n' }) },
    updateResult: new Error('npm registry unavailable'),
    realpath: () => '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
  });
  assert.equal(setup({ env: {}, home, ...m.options, find: () => external }), 0);
  assert.equal(m.updates.length, 1);
  assert.match(m.said.at(-1), /继续使用已有的 Pi 1\.5\.0.*npm registry unavailable/);
});

test('a failed rollback fails setup even though the Pi seen before the update was supported', () => {
  const external = '/opt/homebrew/bin/pi';
  const m = machine({
    versions: { [external]: () => ({ status: 0, stdout: '1.2.0\n' }) },
    updateResult: new RollbackError('安装完成，但 /opt/homebrew/bin/pi 无法运行；恢复原 Pi 安装失败：EIO'),
    realpath: () => '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
  });
  assert.equal(setup({ env: {}, home, ...m.options, find: () => external }), 1);
  assert.match(m.said.at(-1), /^! 更新 Pi 失败：.*恢复原 Pi 安装失败/);
});

test('an update failure keeps a Pi only if it still runs afterwards', () => {
  const external = '/opt/homebrew/bin/pi';
  let probes = 0;
  const m = machine({
    versions: { [external]: () => (++probes === 1 ? { status: 0, stdout: '1.2.0\n' } : { status: 1 }) },
    updateResult: new Error('npm registry unavailable'),
    realpath: () => '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
  });
  assert.equal(setup({ env: {}, home, ...m.options, find: () => external }), 1);
  assert.equal(probes, 2);
  assert.match(m.said.at(-1), /^! 更新 Pi 失败：npm registry unavailable/);
});

// The layout 0.3.x setup left: `npm install --global --prefix $CODA_PLUGIN_STATE/pi`.
async function legacyInstall(t, version) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pi-legacy-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const stateDir = join(root, 'state');
  const prefix = join(stateDir, 'pi');
  const bundle = join(prefix, 'lib/node_modules', PACKAGE, 'dist/bundle');
  await mkdir(bundle, { recursive: true });
  await writeFile(join(bundle, 'cli.js'), '#!/usr/bin/env node\n');
  await chmod(join(bundle, 'cli.js'), 0o755);
  await mkdir(join(prefix, 'bin'));
  await symlink(`../lib/node_modules/${PACKAGE}/dist/bundle/cli.js`, join(prefix, 'bin/pi'));
  const env = { CODA_PLUGIN_STATE: stateDir, PATH: '' };
  const command = legacyManagedPi(env);
  // Only this temporary tree exists, whatever Pi the test machine has of its own.
  const find = (settings, options) => findPi(settings, {
    ...options,
    usable: path => path.startsWith(root) && existsSync(path),
  });
  const m = machine({
    versions: { [command]: () => ({ status: 0, stdout: `${version}\n` }) },
    updateResult: { version: '1.5.0', path: command },
    realpath: realpathSync,
  });
  return { root, prefix, env, command, find, m };
}

test('a Pi installed by the 0.3 plugin is found in its real npm prefix and kept', async t => {
  const legacy = await legacyInstall(t, MIN_PI_VERSION);
  assert.equal(legacy.find({}, { env: legacy.env, home: legacy.root }), legacy.command);
  assert.equal(setup({ env: legacy.env, home: legacy.root, ...legacy.m.options, find: legacy.find }), 0);
  assert.equal(legacy.m.updates.length, 0);
  assert.deepEqual(legacy.m.said, [`已有 Pi ${MIN_PI_VERSION} 可用：${legacy.command}`]);
});

test('a too-old 0.3 plugin copy is updated in its own prefix and verified where it starts', async t => {
  const legacy = await legacyInstall(t, '1.0.9');
  assert.equal(setup({ env: legacy.env, home: legacy.root, ...legacy.m.options, find: legacy.find }), 0);
  assert.equal(legacy.m.updates.length, 1);
  assert.equal(legacy.m.said[0], `更新 Pi ${PI_SERIES}.x 到 ${legacy.prefix}`);
  assert.equal(legacy.m.said.at(-1), `已升级到兼容版本 Pi 1.5.0：${legacy.command}`);
});

test('an explicit 0.3 path below the series is left alone and fails with guidance', async t => {
  const legacy = await legacyInstall(t, '1.0.9');
  const env = {
    ...legacy.env,
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'pi.commandPath': legacy.command }),
  };
  assert.equal(setup({ env, home: legacy.root, ...legacy.m.options, find: legacy.find }), 1);
  assert.equal(legacy.m.updates.length, 0);
  assert.match(legacy.m.said.at(-1), new RegExp(`^! Pi 1\\.0\\.9（${legacy.command}）不满足最低版本 ${MIN_PI_VERSION.replaceAll('.', '\\.')}.*清空 pi\\.commandPath`));
});

test('a failed update of a too-old 0.3 copy fails setup', async t => {
  const legacy = await legacyInstall(t, '1.0.9');
  const m = machine({
    versions: { [legacy.command]: () => ({ status: 0, stdout: '1.0.9\n' }) },
    updateResult: new Error('migration failed'),
    realpath: realpathSync,
  });
  assert.equal(setup({ env: legacy.env, home: legacy.root, ...m.options, find: legacy.find }), 1);
  assert.match(m.said.at(-1), /更新 Pi 失败：migration failed/);
});

test('a Pi newer than the verified series is used with an unverified note, never refused', () => {
  const [major, minor] = PI_SERIES.split('.').map(Number);
  const note = /高于本插件验证过的 \d+\.\d+ 系列，仍可使用但尚未验证/;
  for (const newer of [`${major}.${minor + 1}.0`, `${major}.${minor + 7}.3`, `${major + 1}.0.0`]) {
    const m = machine({ versions: { '/usr/local/bin/pi': () => ({ status: 0, stdout: `pi ${newer}\n` }) } });
    assert.equal(setup({ env: {}, home, ...m.options, find: () => '/usr/local/bin/pi' }), 0);
    assert.equal(m.updates.length, 0);
    assert.deepEqual(m.said.slice(0, 1), [`已有 Pi ${newer} 可用：/usr/local/bin/pi`]);
    assert.equal(m.said.length, 2);
    assert.match(m.said[1], note);
    assert.ok(m.said[1].includes(`Pi ${newer}`) && m.said[1].includes(`${PI_SERIES} 系列`) && m.said[1].includes('更新'));
    assert.ok(m.said.every(line => !line.startsWith('!')));
  }
  // Any patch of the verified series is verified: no note.
  for (const verified of [MIN_PI_VERSION, `${PI_SERIES}.9`]) {
    const m = machine({ versions: { '/usr/local/bin/pi': () => ({ status: 0, stdout: `${verified}\n` }) } });
    assert.equal(setup({ env: {}, home, ...m.options, find: () => '/usr/local/bin/pi' }), 0);
    assert.deepEqual(m.said, [`已有 Pi ${verified} 可用：/usr/local/bin/pi`]);
  }
});

test('a tool-managed Pi below the series is upgraded to what the tool offers, and a newer result carries the note', () => {
  const [major, minor] = PI_SERIES.split('.').map(Number);
  const newer = `${major}.${minor + 1}.0`;
  const external = '/opt/homebrew/bin/pi';
  const m = machine({
    versions: { [external]: () => ({ status: 0, stdout: '1.2.0\n' }) },
    updateResult: { version: newer, path: external },
    realpath: path => path === external ? '/opt/homebrew/Cellar/pi-coding-agent/1.2.0/bin/pi' : path,
  });
  // Homebrew cannot pin a series: the tool installs what it offers.
  assert.equal(setup({ env: {}, home, ...m.options, find: () => external }), 0);
  assert.equal(m.updates[0].series, null);
  assert.equal(m.said[0], '更新 Pi latest 到 Homebrew（brew upgrade pi-coding-agent）');
  assert.equal(m.said[1], `已升级到兼容版本 Pi ${newer}：${external}`);
  assert.match(m.said[2], /尚未验证/);
  assert.equal(m.said.length, 3);
});

test('a failed update that leaves a newer-than-verified Pi still carries the note and succeeds', () => {
  const [major, minor] = PI_SERIES.split('.').map(Number);
  const newer = `${major}.${minor + 1}.0`;
  const external = '/opt/homebrew/bin/pi';
  let probes = 0;
  const m = machine({
    versions: { [external]: () => ({ status: 0, stdout: ++probes === 1 ? '1.2.0\n' : `${newer}\n` }) },
    updateResult: new Error('npm registry unavailable'),
    realpath: () => '/opt/homebrew/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
  });
  assert.equal(setup({ env: {}, home, ...m.options, find: () => external }), 0);
  assert.match(m.said[0], /更新 Pi .* 到/);
  assert.match(m.said[1], /更新 Pi 失败，继续使用已有的 Pi/);
  assert.match(m.said[2], /尚未验证/);
});

test('manifest and minimum-version metadata agree with the managed local runtime', async () => {
  const root = join(import.meta.dirname, '../../../plugins/pi');
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  assert.equal(manifest.version.split('.').slice(0, 2).join('.'), PI_SERIES);
  assert.match(manifest.devDependencies[PACKAGE], new RegExp(`^${PI_SERIES.replace('.', '\\.')}\\.\\d+$`));
  assert.equal(manifest.dependencies[PACKAGE], undefined);
  assert.equal(manifest.devDependencies[PACKAGE], VERIFIED_PI_VERSION);
  assert.equal(lock.packages[''].devDependencies[PACKAGE], VERIFIED_PI_VERSION);
  assert.equal(lock.packages[`node_modules/${PACKAGE}`].version, VERIFIED_PI_VERSION);
  assert.equal(manifest.contributes.panels, undefined);
  assert.equal(manifest.contributes.configuration.properties['pi.updateLatest'], undefined);
  assert.equal(manifest.contributes.setup.command,
    'exec "$CODA_NODE" "$CODA_PLUGIN_PATH/agent/setup.mjs"');
  // The verified Pi is the dev dependency above; CI checks the plugin against it.
  const ci = await readFile(join(root, '../../.github/workflows/ci.yml'), 'utf8');
  assert.match(ci, /node plugins\/pi\/scripts\/check-pi-compat\.mjs --pi plugins\/pi\/node_modules\/\.bin\/pi/);
  assert.match(manifest.contributes.configuration.properties['pi.commandPath'].description, /PATH.*npm.*Homebrew/);
  // The series policy is explained where users read it; there is no setting to follow latest.
  assert.match(manifest.contributes.agents[0].setupHint, /验证过的系列.*X\.Y.*新于该系列的 Pi 照常使用/s);
  const readme = await readFile(join(root, 'README.md'), 'utf8');
  assert.match(readme, /版本约定.*X\.Y\.Z.*验证过的 Pi 系列/s);
  assert.match(readme, /为什么不是「版本号严格等于 Pi 版本」/);
  assert.match(readme, /想用新于验证系列的 Pi，等插件跟进新系列/);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].version, manifest.version);
});

test('resource-page runtime controls remain absent', async () => {
  const root = join(import.meta.dirname, '../../../plugins/pi');
  for (const path of [
    'agent/pi-runtime-panel.mjs',
    'agent/pi-runtime-action.mjs',
    'agent/pi-install.mjs',
    'agent/pi-install/package.json',
    'agent/pi-install/package-lock.json',
  ]) {
    await assert.rejects(stat(join(root, path)), error => error.code === 'ENOENT');
  }
});

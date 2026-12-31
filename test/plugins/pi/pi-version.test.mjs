import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, chmod, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { piVersion } from "../../../plugins/pi/agent/pi-command.mjs";

async function scriptPi(dir, body) {
  const bin = join(dir, "bin");
  await mkdir(bin, { recursive: true });
  const path = join(bin, "pi");
  await writeFile(path, "#!/bin/sh\n" + body, { mode: 0o755 });
  return path;
}

test("piVersion reads the binary's own version", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-version-"));
  try {
    const pi = await scriptPi(dir, "echo 1.1.0\n");
    assert.equal(await piVersion(pi), "1.1.0");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("piVersion takes the bare version out of decorated output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-version-"));
  try {
    const pi = await scriptPi(dir, "echo 'pi 2.3.1 (abc123)'\n");
    assert.equal(await piVersion(pi), "2.3.1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("piVersion falls back when the binary cannot run", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-version-"));
  try {
    const pi = await scriptPi(dir, "exit 1\n");
    assert.equal(await piVersion(pi, { fallback: () => "0.2.1" }), "0.2.1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("piVersion falls back when the binary is not executable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-version-"));
  try {
    const path = join(dir, "pi");
    await writeFile(path, "#!/bin/sh\necho 1.0.0\n", { mode: 0o644 });
    assert.equal(await piVersion(path, { fallback: () => "0.2.1" }), "0.2.1");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("piVersion caches per command", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-version-"));
  try {
    const pi = await scriptPi(dir, "echo 3.0.0\n");
    assert.equal(await piVersion(pi), "3.0.0");
    await chmod(pi, 0o000);
    assert.equal(await piVersion(pi, { fallback: () => "stale" }), "3.0.0");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("piVersion runs a plugin-managed launch through CODA_NODE", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-version-managed-"));
  try {
    const cli = join(dir, "cli.js");
    await writeFile(cli, "console.log('1.4.0');\n");
    assert.equal(await piVersion({
      command: process.execPath,
      prefixArgs: [cli],
      cliPath: cli,
      kind: "managed",
    }), "1.4.0");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("piVersion finds node through the injected PATH for an absolute Pi command", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-version-path-"));
  try {
    const nodeDir = join(dir, "node-bin");
    const piDir = join(dir, "pi-bin");
    await mkdir(nodeDir);
    await mkdir(piDir);
    await symlink(process.execPath, join(nodeDir, "node"));
    const pi = join(piDir, "pi");
    await writeFile(pi, "#!/usr/bin/env node\nconsole.log('1.4.0');\n", { mode: 0o755 });
    assert.equal(await piVersion(pi, {
      env: { PATH: nodeDir },
      node: join(nodeDir, "node"),
    }), "1.4.0");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("piVersion retries after a transient version-check failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-version-retry-"));
  try {
    const pi = join(dir, "pi");
    await writeFile(pi, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    assert.equal(await piVersion(pi), null);
    await writeFile(pi, "#!/bin/sh\necho 1.4.0\n", { mode: 0o755 });
    assert.equal(await piVersion(pi), "1.4.0");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the plugin version fallback ends at 'unknown' when package.json cannot be read", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-version-"));
  try {
    const pi = await scriptPi(dir, "exit 1\n");
    // Mirrors entry.mjs' pluginVersion(): read, parse, and fall through to 'unknown' when either fails.
    const pluginVersion = async pluginPath => {
      try { return JSON.parse(await readFile(join(pluginPath, "package.json"), "utf8")).version ?? "unknown"; }
      catch { return "unknown"; }
    };
    assert.equal(await pluginVersion(join(dir, "no-such-plugin")), "unknown");
    await writeFile(join(dir, "package.json"), JSON.stringify({ version: "9.9.9" }));
    assert.equal(await pluginVersion(dir), "9.9.9");
    // piVersion with a failing command resolves through the fallback instead of throwing.
    assert.equal(await piVersion(pi, { fallback: () => pluginVersion(dir) }), "9.9.9");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runtime version floor rejects old, unknown and prerelease versions with upgrade guidance', async () => {
  const { supportedVersion, assertPiVersion, MIN_PI_VERSION } = await import('../../../plugins/pi/agent/pi-command.mjs');
  const [major, minor] = MIN_PI_VERSION.split('.').map(Number);
  const below = `${major}.${minor - 1}.99`;
  for (const value of [null,'?',below,'1.5.0','1.5.1','1.0.99',`${MIN_PI_VERSION}-beta.1`,'garbage']) {
    assert.equal(supportedVersion(value),false);
    assert.throws(()=>assertPiVersion(value,'/external/pi'),error=>{
      assert.match(error.message,new RegExp(`^Pi .*（/external/pi）不满足最低版本 ${MIN_PI_VERSION.replaceAll('.', '\\.')}（需要该版本或更新的稳定版）。.*原来的安装工具升级.*pi\\.commandPath 里指向受支持的 Pi`,'s'));
      for (const text of ['跟随最新版','留为 pi 让插件自动安装','低于最低版本']) assert.ok(!error.message.includes(text),text);
      return true;
    });
  }
  for (const value of [MIN_PI_VERSION,`${major}.${minor}.3`,`${major}.${minor + 6}.0`,`${major + 1}.0.0`,`${MIN_PI_VERSION}+build`]) assert.equal(supportedVersion(value),true);
});

test('the CLI floor and series are independent of the plugin version', async () => {
  const { MIN_PI_VERSION, PI_SERIES } = await import('../../../plugins/pi/agent/pi-command.mjs');
  assert.equal(PI_SERIES, '1.5');
  assert.equal(MIN_PI_VERSION, '1.5.2');
});

test('Pi versions are classified against a series as unsupported, verified or unverified', async () => {
  const { piVersionStatus, unverifiedNotice, PI_SERIES } = await import('../../../plugins/pi/agent/pi-command.mjs');
  const status = piVersionStatus;
  for (const version of ['1.4.9', '1.0.0', '0.9.0', '1.4.99+build']) assert.equal(status(version), 'unsupported', version);
  for (const version of [null, undefined, '', 'garbage', '1.5', '1.5.0-beta.1', '1.6.0-rc.1']) assert.equal(status(version), 'unsupported', String(version));
  for (const version of ['1.5.2', '1.5.12', '1.5.2+build']) assert.equal(status(version), 'verified', version);
  for (const version of ['1.6.0', '1.10.0', '1.99.9', '2.0.0', '3.1.4']) assert.equal(status(version), 'unverified', version);
  const [major, minor] = PI_SERIES.split('.').map(Number);
  assert.equal(unverifiedNotice(`${PI_SERIES}.2`), null);
  assert.equal(unverifiedNotice(`${major}.${minor - 1}.0`), null);
  assert.match(unverifiedNotice(`${major}.${minor + 1}.0`), new RegExp(`^Pi ${major}\\.${minor + 1}\\.0 高于本插件验证过的 ${major}\\.${minor} 系列，仍可使用但尚未验证；建议去「设置 › 环境」更新 Pi 插件。$`));
});

test('version number segments take no leading zeros: 01.5.0 is not 1.5', async () => {
  const { piVersionStatus, supportedVersion, parsePiVersion, versionOf } = await import('../../../plugins/pi/agent/pi-command.mjs');
  for (const version of ['01.5.0', '1.05.0', '1.5.00', '1.5.01', '00.5.0']) {
    assert.equal(piVersionStatus(version), 'unsupported', version);
    assert.equal(supportedVersion(version), false, version);
    assert.equal(parsePiVersion(version), null, version);
    assert.equal(parsePiVersion(`pi ${version}`), null, version);
    assert.equal(versionOf('/pi', { run: () => ({ status: 0, stdout: version }) }), null, version);
  }
  // Ordinary numbers, including multi-digit and zero segments, are unchanged.
  for (const version of ['1.5.2', '1.5.12']) assert.equal(piVersionStatus(version), 'verified');
  assert.equal(piVersionStatus('1.10.0'), 'unverified');
  assert.equal(piVersionStatus('1.5.2+build'), 'verified');
  assert.equal(parsePiVersion('pi 1.10.0'), '1.10.0');
  assert.equal(parsePiVersion('v1.5.12'), '1.5.12');
  assert.equal(parsePiVersion('1.5.0-beta.1'), '1.5.0-beta.1');
  assert.equal(versionOf('/pi', { run: () => ({ status: 0, stdout: 'pi 1.5.12' }) }), '1.5.12');
});

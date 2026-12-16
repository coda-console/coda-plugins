// stage-observe-vm.mjs：按锁定表下载、核对、解出二进制；摘要不符、大小不符、成员缺失都失败，且不写任何文件。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pendingPlatforms, stage } from '../scripts/stage-observe-vm.mjs';
import { LOCK } from '../scripts/lib/observe-vm.mjs';

const sha256 = data => createHash('sha256').update(data).digest('hex');
const LICENSE = Buffer.from('Apache License fixture\n');
const BINARY = Buffer.from('#!/bin/sh\necho fixture-vm\n');

// 小夹具：真的 tar.gz，成员名可换。
function archive(t, member = 'victoria-metrics-prod') {
  const dir = mkdtempSync(join(tmpdir(), 'stage-vm-fixture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, member), BINARY);
  const file = join(dir, 'a.tar.gz'), result = spawnSync('tar', ['-czf', file, '-C', dir, member]);
  assert.equal(result.status, 0);
  return readFileSync(file);
}

function setup(t, { data = archive(t), mutate = () => {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'stage-vm-root-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'plugins/observe-vm-linux-x64'), { recursive: true });
  const entry = { asset: 'victoria-metrics-linux-amd64-v9.9.9.tar.gz', bytes: data.length, sha256: sha256(data), member: 'victoria-metrics-prod' };
  const lock = { version: '9.9.9', license: { url: 'https://example.test/LICENSE', bytes: LICENSE.length, sha256: sha256(LICENSE) }, platforms: { 'linux-x64': entry } };
  mutate(lock);
  const bodies = new Map([[lock.license.url, LICENSE], [`https://github.com/VictoriaMetrics/VictoriaMetrics/releases/download/v9.9.9/${entry.asset}`, data]]);
  const fetch = async url => bodies.has(url) ? { ok: true, status: 200, arrayBuffer: async () => bodies.get(url) } : { ok: false, status: 404 };
  return { root, lock, fetch, dir: join(root, 'plugins/observe-vm-linux-x64') };
}

test('stage 核对通过后放入可执行的二进制与 LICENSE', async t => {
  t.mock.method(console, 'log', () => {});
  const { root, lock, fetch, dir } = setup(t);
  await stage(['linux-x64'], { lock, root, fetch });
  assert.deepEqual(readFileSync(join(dir, 'bin/victoria-metrics')), BINARY);
  assert.equal(statSync(join(dir, 'bin/victoria-metrics')).mode & 0o777, 0o755);
  assert.deepEqual(readFileSync(join(dir, 'LICENSE')), LICENSE);
});

test('stage：归档的 SHA-256 不符就失败，什么都不写', async t => {
  const { root, lock, fetch, dir } = setup(t, { mutate: lock => { lock.platforms['linux-x64'].sha256 = '0'.repeat(64); } });
  await assert.rejects(stage(['linux-x64'], { lock, root, fetch }), /victoria-metrics-linux-amd64-v9\.9\.9\.tar\.gz 的 SHA-256 不符/);
  assert.equal(existsSync(join(dir, 'bin')), false);
  assert.equal(existsSync(join(dir, 'LICENSE')), false);
});

test('stage：归档大小不符就失败（先于摘要报）', async t => {
  const { root, lock, fetch, dir } = setup(t, { mutate: lock => { lock.platforms['linux-x64'].bytes += 1; lock.platforms['linux-x64'].sha256 = '0'.repeat(64); } });
  await assert.rejects(stage(['linux-x64'], { lock, root, fetch }), /大小不符：锁定表 \d+ 字节，实际 \d+ 字节/);
  assert.equal(existsSync(join(dir, 'bin')), false);
});

test('stage：归档里没有锁定表写的成员就失败，列出实际成员', async t => {
  const { root, lock, fetch, dir } = setup(t, { data: archive(t, 'other-binary') });
  await assert.rejects(stage(['linux-x64'], { lock, root, fetch }), /没有成员 victoria-metrics-prod（有：other-binary）/);
  assert.equal(existsSync(join(dir, 'bin')), false);
});

test('stage：LICENSE 摘要不符、下载失败、平台不在锁定表里都失败', async t => {
  const bad = setup(t, { mutate: lock => { lock.license.sha256 = '1'.repeat(64); } });
  await assert.rejects(stage(['linux-x64'], { lock: bad.lock, root: bad.root, fetch: bad.fetch }), /LICENSE 的 SHA-256 不符/);
  const gone = setup(t);
  gone.lock.license.url = 'https://example.test/missing';
  await assert.rejects(stage(['linux-x64'], { lock: gone.lock, root: gone.root, fetch: gone.fetch }), /下载 LICENSE 失败：.* 返回 404/);
  const { root, lock, fetch } = setup(t);
  await assert.rejects(stage(['darwin-arm64'], { lock, root, fetch }), /锁定表里没有平台 darwin-arm64/);
});

test('锁定表：三个平台都有资产名、字节数、完整 SHA-256 与成员名，资产名带锁定的版本', () => {
  assert.deepEqual(Object.keys(LOCK.platforms), ['darwin-arm64', 'linux-x64', 'linux-arm64']);
  for (const { asset, bytes, sha256, member } of Object.values(LOCK.platforms)) {
    assert.ok(asset.endsWith(`-v${LOCK.version}.tar.gz`) && bytes > 0 && /^[0-9a-f]{64}$/.test(sha256) && member);
  }
  assert.match(LOCK.license.sha256, /^[0-9a-f]{64}$/);
});

test('stage：待发清单里没有子包（空平台）时一次下载都不发起；pendingPlatforms 只挑出 VM 子包', async t => {
  const { root, lock } = setup(t);
  await stage([], { lock, root, fetch: () => assert.fail('不该下载') });
  assert.deepEqual(pendingPlatforms([{ name: '@coda-console/claude', version: '1.0.0' }, { name: '@coda-console/observe-vm-linux-x64', version: '1.0.1' }, { name: '@coda-console/observe', version: '1.0.0' }]), ['linux-x64']);
  assert.deepEqual(pendingPlatforms([]), []);
});

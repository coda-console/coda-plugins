import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { RELEASE } from '../scripts/lib/platform-package.mjs';
import { stage } from '../scripts/stage-nocturne.mjs';

const digest = data => ({ bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });

function fixture(t, extra = []) {
  const root = mkdtempSync(join(tmpdir(), 'stage-nocturne-')), dir = join(root, 'out');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(dir);
  const files = {};
  for (const [name, { mode }] of Object.entries(RELEASE.files)) {
    writeFileSync(join(root, name), name);
    chmodSync(join(root, name), mode);
    files[name] = { mode, ...digest(name) };
  }
  const data = execFileSync('tar', ['-cf', '-', '-C', root, ...Object.keys(files), ...extra]);
  const release = { url: RELEASE.url, ...digest(data), files };
  return { dir, release, data, fetch: async url => { assert.equal(url, RELEASE.url); return new Response(data); } };
}

test('Nocturne 暂存保留三个成员的原始内容和权限', async t => {
  const options = fixture(t);
  await stage(options);
  for (const [name, { mode }] of Object.entries(RELEASE.files)) {
    const path = join(options.dir, name);
    assert.equal(readFileSync(path, 'utf8'), name);
    assert.equal(statSync(path).mode & 0o777, Number.parseInt(mode, 8));
  }
});

test('Nocturne 拒绝同大小但被篡改的归档', async t => {
  const options = fixture(t);
  options.data[512] ^= 1;
  await assert.rejects(stage(options), /归档 SHA-256 不符/);
  assert.deepEqual(readdirSync(options.dir), []);
});

test('Nocturne 拒绝重复成员', async t => {
  await assert.rejects(stage(fixture(t, ['nocturne'])), /归档成员不符/);
});

test('Nocturne 任意成员大小、摘要或权限不符时不暂存任何文件', async t => {
  for (const [name, change, problem] of [
    ['nocturne', { bytes: 0 }, /nocturne 大小不符/],
    ['nocturne-lend', { mode: '0644' }, /nocturne-lend 权限不符/],
    ['manifest.json', { sha256: '0'.repeat(64) }, /manifest.json SHA-256 不符/],
  ]) {
    const options = fixture(t);
    Object.assign(options.release.files[name], change);
    await assert.rejects(stage(options), problem);
    assert.deepEqual(readdirSync(options.dir), []);
  }
});

test('只有待发清单里有 Nocturne 才下载', () => {
  const run = name => execFileSync(process.execPath, ['--import', './test/fixtures/no-network.mjs', 'scripts/stage-nocturne.mjs',
    '--pending', JSON.stringify([{ name }])], { encoding: 'utf8', stdio: 'pipe' });
  assert.match(run('@coda-console/observe'), /不下载/);
  assert.throws(() => run('@coda-console/nocturne-darwin-arm64'), /访问了网络：https:\/\/github.com\/coda-console\/coda-plugins\/releases\/download\//);
});

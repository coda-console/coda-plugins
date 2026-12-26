import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NOCTURNE_PACKAGES, NOCTURNE_RELEASES, RELEASE } from '../scripts/lib/platform-package.mjs';
import { stage } from '../scripts/stage-nocturne.mjs';

const digest = data => ({ bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') });

function fixture(t, extra = [], source = RELEASE) {
  const root = mkdtempSync(join(tmpdir(), 'stage-nocturne-')), dir = join(root, 'out');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(dir);
  const files = {};
  for (const [name, { mode }] of Object.entries(source.files)) {
    writeFileSync(join(root, name), name);
    chmodSync(join(root, name), mode);
    files[name] = { mode, ...digest(name) };
  }
  const data = execFileSync('tar', ['-cf', '-', '-C', root, ...Object.keys(files), ...extra]);
  const release = { url: source.url, ...digest(data), files };
  return { dir, release, data, fetch: async url => { assert.equal(url, source.url); return new Response(data); } };
}

for (const pkg of NOCTURNE_PACKAGES) {
  test(`${pkg.id} 暂存保留全部成员的原始内容和权限`, async t => {
    const options = fixture(t, [], NOCTURNE_RELEASES[pkg.id]);
    await stage({ pkg, ...options });
    for (const [name, { mode }] of Object.entries(options.release.files)) {
      const path = join(options.dir, name);
      assert.equal(readFileSync(path, 'utf8'), name);
      assert.equal(statSync(path).mode & 0o777, Number.parseInt(mode, 8));
    }
  });
}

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
    ['pvm', { sha256: '0'.repeat(64) }, /pvm SHA-256 不符/],
    ['manifest.json', { sha256: '0'.repeat(64) }, /manifest.json SHA-256 不符/],
  ]) {
    const options = fixture(t);
    Object.assign(options.release.files[name], change);
    await assert.rejects(stage(options), problem);
    assert.deepEqual(readdirSync(options.dir), []);
  }
});

test('CLI 按待发包精准下载，未传 --pending 则暂存双平台，始终不改写主插件清单', t => {
  const { dir } = fixture(t);
  mkdirSync(join(dir, 'scripts/lib'), { recursive: true });
  for (const file of ['stage-nocturne.mjs', 'lib/platform-package.mjs', 'lib/observe-vm.mjs', 'observe-vm-lock.json'])
    copyFileSync(new URL(`../scripts/${file}`, import.meta.url), join(dir, 'scripts', file));
  mkdirSync(join(dir, 'plugins/nocturne'), { recursive: true });
  const artifacts = join(dir, 'plugins/nocturne/artifacts.json');
  writeFileSync(artifacts, '保持原样');
  const archives = {};
  for (const { id } of NOCTURNE_PACKAGES) {
    const out = join(dir, 'plugins', id);
    mkdirSync(out);
    const { data, release } = fixture(t, [], NOCTURNE_RELEASES[id]);
    writeFileSync(join(out, 'release.json'), JSON.stringify(release));
    writeFileSync(join(dir, `${id}.tar`), data);
    archives[release.url] = `${id}.tar`;
  }
  writeFileSync(join(dir, 'fetch.mjs'), `
    import { readFileSync } from 'node:fs';
    globalThis.fetch = async url => {
      console.log(url);
      return new Response(readFileSync(${JSON.stringify(archives)}[url]));
    };
  `);
  const run = name => {
    const args = name ? ['--pending', JSON.stringify([{ name }])] : [];
    const output = execFileSync(process.execPath, ['--import', './fetch.mjs', 'scripts/stage-nocturne.mjs', ...args], { cwd: dir, encoding: 'utf8' });
    assert.equal(readFileSync(artifacts, 'utf8'), '保持原样');
    return output.trim().split('\n');
  };
  assert.deepEqual(run('@coda-console/observe'), ['没有待发的 Nocturne 子包，不下载']);
  const urls = lines => lines.filter(line => line.startsWith('https://'));
  for (const { name, id, assets } of NOCTURNE_PACKAGES) {
    assert.deepEqual(urls(run(name)), [NOCTURNE_RELEASES[id].url]);
    for (const asset of assets) assert.equal(readFileSync(join(dir, 'plugins', id, asset), 'utf8'), asset);
  }
  assert.deepEqual(urls(run()), NOCTURNE_PACKAGES.map(({ id }) => NOCTURNE_RELEASES[id].url));
});

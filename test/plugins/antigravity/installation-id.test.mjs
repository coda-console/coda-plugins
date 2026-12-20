import assert from 'node:assert/strict';
import { lstatSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { antigravityAdapter } from '../../../plugins/antigravity/agent/lend-adapter.mjs';
import { prepare } from '../../../plugins/antigravity/agent/sealed-runtime.mjs';

const id = 'ABCDEF12-3456-4789-abcd-ABCDEF123456';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'agy-installation-id-'));
  const native = join(root, 'native');
  await mkdir(join(native, '.gemini/antigravity-cli'), { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, native, source: join(native, '.gemini/antigravity-cli/installation_id') };
}

function lend(f, installationIdRead) {
  return antigravityAdapter({ source: '/opt/test/agy', homeDir: f.native, storage: { platform: 'test' }, installationIdRead }).descriptor;
}

async function sealed(f, value, installationIdRead) {
  const run = { directory: join(f.root, `run-${Math.random().toString(16).slice(2)}`) };
  await mkdir(run.directory, { mode: 0o700 });
  await prepare(run, { kind: 'packaged', token: '{}', homeDir: f.native, installationIdRead });
  const target = join(run.home, '.gemini/antigravity-cli/installation_id');
  if (value === undefined) await assert.rejects(readFile(target), { code: 'ENOENT' });
  else assert.equal(await readFile(target, 'utf8'), value);
  return { run, target };
}

async function setNative(f, value) {
  await rm(f.source, { recursive: true, force: true });
  if (value?.kind === 'directory') await mkdir(f.source);
  else if (value?.kind === 'link') await symlink(value.target, f.source);
  else if (value !== undefined) await writeFile(f.source, value);
}

test('both paths read only installation_id and do not read credentials', async t => {
  const f = await fixture(t);
  const credential = join(f.native, '.gemini/antigravity-cli/antigravity-oauth-token');
  const otherCredential = join(f.native, 'credentials.json');
  await writeFile(credential, 'fixture-token');
  await writeFile(otherCredential, '{}');
  await writeFile(f.source, id);

  const lendReads = [];
  const lendRead = (path, options) => {
    lendReads.push(String(path));
    if (String(path) === credential || String(path) === otherCredential) throw new Error('credential read');
    return readFileSync(path, options);
  };
  assert.equal(lend(f, { lstat: lstatSync, readFile: lendRead }).home.files['.gemini/antigravity-cli/installation_id'], id);
  assert.deepEqual(lendReads, [f.source]);

  const sealedReads = [];
  const sealedRead = async (path, options) => {
    sealedReads.push(String(path));
    if (String(path) === credential || String(path) === otherCredential) throw new Error('credential read');
    return readFile(path, options);
  };
  await sealed(f, id, { readFile: sealedRead });
  assert.deepEqual(sealedReads, [f.source]);
});

test('valid ids are copied by both paths and the native file stays byte- and mtime-identical', async t => {
  const f = await fixture(t);
  await writeFile(f.source, `  ${id}\n`);
  const before = await stat(f.source);
  assert.equal(lend(f).home.files['.gemini/antigravity-cli/installation_id'], id);
  const { target } = await sealed(f, id);
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  const after = await stat(f.source);
  assert.equal(await readFile(f.source, 'utf8'), `  ${id}\n`);
  assert.equal(after.mtimeMs, before.mtimeMs);
});

test('damaged, non-UUID, oversized, missing, directory and linked native ids are skipped', async t => {
  const f = await fixture(t);
  const linked = join(f.root, 'linked-id');
  await writeFile(linked, id);
  for (const value of ['broken', '12345678-1234-1234-1234-12345678901', 'x'.repeat(1025), undefined,
    { kind: 'directory' }, { kind: 'link', target: linked }]) {
    await setNative(f, value);
    assert.equal(lend(f).home.files['.gemini/antigravity-cli/installation_id'], undefined);
    await sealed(f, undefined);
  }
});

test('sealed private values are overwritten only by valid native ids', async t => {
  const f = await fixture(t);
  const { run, target } = await sealed(f, undefined);
  await writeFile(target, 'PRIVATE-OLD-ID');
  await writeFile(f.source, id);
  await prepare(run, { kind: 'packaged', token: '{}', homeDir: f.native });
  assert.equal(await readFile(target, 'utf8'), id);
  await setNative(f, 'broken');
  await prepare(run, { kind: 'packaged', token: '{}', homeDir: f.native });
  assert.equal(await readFile(target, 'utf8'), id);
});

test('sealed private links and directories are left untouched', async t => {
  const f = await fixture(t);
  await writeFile(f.source, id);
  const { run, target } = await sealed(f, id);
  const outside = join(f.root, 'outside');
  await writeFile(outside, 'outside-id');
  await rm(target);
  await symlink(outside, target);
  await prepare(run, { kind: 'packaged', token: '{}', homeDir: f.native });
  assert.equal(await readlink(target), outside);
  assert.equal(await readFile(outside, 'utf8'), 'outside-id');
  await rm(target);
  await mkdir(target);
  await prepare(run, { kind: 'packaged', token: '{}', homeDir: f.native });
  assert.equal((await stat(target)).isDirectory(), true);
});

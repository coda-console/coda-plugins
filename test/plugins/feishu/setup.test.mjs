// The native feishu-cli's installation (plugins/feishu/lib/install.mjs): the release's archive of each platform with the
// SHA-256 of its checksums.txt, a download that does not match refused, one that does unpacked (with the real `tar`) and put in
// place, and one already there of the version kept. The download is the test's: no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHECKSUMS, VERSION, assetFor, binaryPath, install, sha256, verify } from '../../../plugins/feishu/lib/install.mjs';

async function root(t) {
  const dir = await mkdtemp(join(tmpdir(), 'coda-feishu-setup-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const answer = bytes => async () => new Response(bytes, { status: 200 });
const never = async () => { throw new Error('不该下载'); };

// A release archive as the real ones are: `<dir>/feishu-cli`, made with tar.
async function archive(dir, inner = 'feishu-cli_v1.44.0_test', body = '#!/bin/sh\necho fake\n') {
  const src = join(dir, 'src');
  await mkdir(join(src, inner), { recursive: true });
  await writeFile(join(src, inner, 'feishu-cli'), body);
  const file = join(dir, 'asset.tar.gz');
  assert.equal(spawnSync('tar', ['-czf', file, '-C', src, inner]).status, 0);
  const bytes = await readFile(file);
  return { bytes, asset: { name: 'asset.tar.gz', dir: inner, url: 'https://example.invalid/asset.tar.gz', sha256: sha256(bytes) } };
}

test('each platform has the release archive and the SHA-256 of its checksums.txt', () => {
  assert.equal(VERSION, 'v1.44.0');
  const release = 'https://github.com/riba2534/feishu-cli/releases/download/v1.44.0';
  const expected = {
    'darwin-arm64': ['darwin', 'arm64', 'fe857e614dffcb57a7feca01bd32b7be7bf52c9450eb91ea8babdcab952303df'],
    'darwin-amd64': ['darwin', 'x64', '28f8e88ded1ab5c91f7c8a4eea1346535115f4d956148e27f1c576a03cdc5920'],
    'linux-arm64': ['linux', 'arm64', 'c9a8a4255e5f4330007990dd55e9740e988d5e7625d87fdbf1607e47a4f543bc'],
    'linux-amd64': ['linux', 'x64', 'e01baf2579904782da68773a26d899d0d9e764bc47e92cffcd1015c23d398184'],
  };
  assert.deepEqual(Object.keys(CHECKSUMS).sort(), Object.keys(expected).sort());
  for (const [target, [platform, arch, sum]] of Object.entries(expected)) {
    const dir = `feishu-cli_v1.44.0_${target}`;
    assert.deepEqual(assetFor(platform, arch), { name: `${dir}.tar.gz`, dir, url: `${release}/${dir}.tar.gz`, sha256: sum });
  }
  assert.throws(() => assetFor('win32', 'x64'), /没有 win32-amd64 的版本/);
  assert.throws(() => assetFor('linux', 'ia32'), /没有 linux-ia32/);
});

test('a download that does not match its SHA-256 is refused and leaves nothing behind', async t => {
  const dir = await root(t), state = join(dir, 'state');
  const extracted = [];
  await assert.rejects(install({ stateDir: state, platform: 'darwin', arch: 'arm64', fetch: answer(Buffer.from('tampered')), extract: (...args) => extracted.push(args) }),
    /校验不符.*没有安装/);
  assert.deepEqual(extracted, [], 'nothing is unpacked');
  assert.equal(existsSync(binaryPath(state)), false);
  assert.deepEqual(readdirSync(state).filter(name => name !== 'bin'), [], 'the temporary directory is gone');
  assert.throws(() => verify(Buffer.from('x'), CHECKSUMS['linux-amd64']), /校验不符/);
  // A download that fails is said, with nothing installed either.
  await assert.rejects(install({ stateDir: state, platform: 'linux', arch: 'x64', fetch: async () => new Response('', { status: 404 }) }), /HTTP 404/);
  assert.deepEqual(readdirSync(state).filter(name => name !== 'bin'), []);
});

test('a matching archive is unpacked with tar and put in place executable with its version; installed again, it is kept', async t => {
  const dir = await root(t), state = join(dir, 'state'), { bytes, asset } = await archive(dir);
  const urls = [];
  const first = await install({ stateDir: state, asset, fetch: async url => { urls.push(url); return new Response(bytes); } });
  assert.deepEqual(first, { path: binaryPath(state), installed: true });
  assert.deepEqual(urls, [asset.url]);
  assert.equal(statSync(binaryPath(state)).mode & 0o777, 0o755);
  assert.equal(readFileSync(join(state, 'bin', 'feishu-cli.version'), 'utf8').trim(), 'v1.44.0');
  assert.equal(spawnSync(binaryPath(state)).stdout.toString().trim(), 'fake');
  assert.deepEqual(readdirSync(state), ['bin'], 'the temporary directory is gone');
  // Again: nothing is downloaded.
  assert.deepEqual(await install({ stateDir: state, asset, fetch: never }), { path: binaryPath(state), installed: false });
  // Another version's, or one whose binary went missing, is installed over.
  await writeFile(join(state, 'bin', 'feishu-cli.version'), 'v1.43.0\n');
  assert.equal((await install({ stateDir: state, asset, fetch: answer(bytes) })).installed, true);
  await rm(binaryPath(state));
  assert.equal((await install({ stateDir: state, asset, fetch: answer(bytes) })).installed, true);
  await chmod(binaryPath(state), 0o644);
  assert.equal((await install({ stateDir: state, asset, fetch: answer(bytes) })).installed, true, 'one that cannot run is installed over');
});

test('an archive without the binary where the release has it is refused', async t => {
  const dir = await root(t), state = join(dir, 'state'), { bytes, asset } = await archive(dir, 'other-dir');
  await assert.rejects(install({ stateDir: state, asset: { ...asset, dir: 'feishu-cli_v1.44.0_test' }, fetch: answer(bytes) }), /压缩包里没有/);
  assert.equal(existsSync(binaryPath(state)), false);
  assert.deepEqual(readdirSync(state), ['bin']);
});

// The host's Feishu logins (plugins/feishu/lib/store.mjs): private files named by the alias's hash, written whole.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { StoreError, deleteToken, listTokens, readToken, tokenFile, writeToken } from '../../../plugins/feishu/lib/store.mjs';

async function root(t) {
  const dir = await mkdtemp(join(tmpdir(), 'coda-feishu-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const login = alias => ({ alias, appId: 'cli_a', baseUrl: 'https://open.feishu.cn', accessToken: 'u-access', refreshToken: 'r-refresh',
  expiresAt: 1_000, refreshExpiresAt: 2_000, scope: 'offline_access', user: { openId: 'ou_1', unionId: null, userId: null, name: '张三', enName: null },
  updatedAt: 500, refreshFailure: null });
const mode = async path => (await stat(path)).mode & 0o777;

test('a login is written to a 0600 file in a 0700 directory and read back; none is null', async t => {
  const state = await root(t);
  assert.equal(readToken('work', state), null);
  writeToken(login('work'), state);
  assert.deepEqual(readToken('work', state), login('work'));
  assert.equal(await mode(join(state, 'tokens')), 0o700);
  assert.equal(await mode(tokenFile('work', state)), 0o600);
  // Rewritten whole, nothing left beside it.
  writeToken({ ...login('work'), accessToken: 'u-next' }, state);
  assert.equal(readToken('work', state).accessToken, 'u-next');
  assert.deepEqual(await readdir(join(state, 'tokens')), [`${tokenFile('work', state).split('/').at(-1)}`]);
});

test('every alias names a file of its hash right in the directory, apart from another of other case', async t => {
  const state = await root(t);
  for (const alias of ['../../escape', 'a/b', 'Work', 'work', '']) {
    const file = tokenFile(alias, state);
    assert.equal(dirname(file), join(state, 'tokens'));
    assert.match(file.split('/').at(-1), /^[a-f0-9]{64}\.json$/);
    writeToken(login(alias), state);
  }
  assert.notEqual(tokenFile('Work', state), tokenFile('work', state));
  assert.equal((await readdir(join(state, 'tokens'))).length, 5);
  assert.deepEqual(await readdir(state), ['tokens'], 'nothing written outside');
  assert.equal(readToken('Work', state).alias, 'Work');
});

test('a damaged file is an error, not a login that is not there', async t => {
  const state = await root(t);
  writeToken(login('work'), state);
  await writeFile(tokenFile('work', state), '{not json');
  assert.throws(() => readToken('work', state), error => error instanceof StoreError && /已损坏/.test(error.message));
  await writeFile(tokenFile('work', state), JSON.stringify({ alias: 'work' }));
  assert.throws(() => readToken('work', state), StoreError);
  // Another alias's login in its file is not this one's.
  await writeFile(tokenFile('work', state), JSON.stringify(login('other')));
  assert.throws(() => readToken('work', state), StoreError);
});

test('a login is deleted, and the logins kept are listed, a damaged one by its error', async t => {
  const state = await root(t);
  assert.deepEqual(listTokens(state), []);
  writeToken(login('a'), state); writeToken(login('b'), state);
  await writeFile(tokenFile('b', state), 'x');
  const listed = listTokens(state);
  assert.equal(listed.length, 2);
  assert.deepEqual(listed.find(each => each.file === tokenFile('a', state)).login, login('a'));
  assert.match(listed.find(each => each.file === tokenFile('b', state)).error, /已损坏/);
  assert.equal(deleteToken('a', state), true);
  assert.equal(deleteToken('a', state), false);
  assert.equal(readToken('a', state), null);
});

test('without a state directory nothing is read or written', () => {
  assert.throws(() => readToken('a', ''), /状态目录/);
  assert.throws(() => writeToken(login('a'), ''), /状态目录/);
});

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { lendAuth } from '../../../plugins/antigravity/agent/lend-auth.mjs';

const login = access_token => JSON.stringify({ auth_method: 'oauth', token: { access_token } });
const encode = text => Buffer.from(text).toString('base64');
const prefix = 'go-keyring-base64:';

test('Antigravity rejects an oversized security command before updating the keychain', async t => {
  const homeDir = await mkdtemp(join(tmpdir(), 'agy-size-'));
  t.after(() => rm(homeDir, { recursive: true, force: true }));
  let item = prefix + encode(login('old'));
  const keychain = { read: () => item, write: value => { item = value; } };
  const auth = lendAuth({ platform: 'darwin', homeDir, keychain });
  const { revision } = await auth.readCredential();
  const data = encode(login('a'.repeat(3000)));
  assert.ok(Buffer.byteLength(prefix + data) < 4096);
  const reply = await auth.commitCredential({ expectedRevision: revision, data });
  assert.equal(reply.result, 'rejected');
  assert.match(reply.reason, /4096 字节/);
  assert.equal(item, prefix + encode(login('old')));
});

test('Antigravity updates a go-keyring item through security -i in a temporary keychain',
  { skip: process.platform !== 'darwin' }, async t => {
    const homeDir = await realpath(await mkdtemp(join(tmpdir(), 'agy-keychain-')));
    const keychainPath = join(homeDir, 'test.keychain-db');
    const service = 'coda-test-' + randomUUID(), account = 'agy-test', password = randomUUID();
    const security = (args, input) => execFileSync('/usr/bin/security', args, { input, encoding: 'utf8' });
    security(['create-keychain', '-p', password, keychainPath]);
    t.after(async () => {
      security(['delete-keychain', keychainPath]);
      await rm(homeDir, { recursive: true, force: true });
      t.diagnostic('delete-keychain OK');
    });
    security(['unlock-keychain', '-p', password, keychainPath]);
    const read = () => security(['find-generic-password', '-s', service, '-a', account, '-w', keychainPath]).trimEnd();
    const initial = prefix + encode(login('before'));
    security(['-i'], `add-generic-password -U -s ${service} -a ${account} -w ${initial} ${keychainPath}\n`);
    assert.equal(read(), initial);
    t.diagnostic('create-keychain, unlock-keychain, security -i add-generic-password -U OK');
    const auth = lendAuth({ homeDir, keychainPath, service, account });
    const { data, revision } = await auth.readCredential();
    assert.equal(data, encode(login('before')));
    const next = encode(login('after'));
    const reply = await auth.commitCredential({ expectedRevision: revision, data: next });
    assert.equal(reply.result, 'committed');
    assert.equal(read(), prefix + next);
    assert.deepEqual(await auth.readCredential(), { data: next, revision: reply.revision });
    t.diagnostic('credential.commit committed, find-generic-password -w OK (wrapped token before → after)');

    security(['-i'], `add-generic-password -U -s ${service} -a ${account} -w '${login('plain')}' ${keychainPath}\n`);
    const plain = await auth.readCredential();
    const value = login(`a b'c"d\\e`);
    const saved = await auth.commitCredential({ expectedRevision: plain.revision, data: encode(value) });
    assert.equal(saved.result, 'committed');
    assert.equal(read(), value);
    t.diagnostic('plain JSON with spaces, quotes and backslash OK');
  });

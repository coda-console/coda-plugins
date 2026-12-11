// The keychain item the packaged runtime keeps this machine's Codex login in (plugins/codex/agent/keychain.mjs), read and written
// by Security.framework through osascript, in a keychain of the test's own: never one of the user's.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { keychainItem } from '../../../plugins/codex/agent/keychain.mjs';

test('a non-macOS host skips reading the macOS keychain', () => {
  assert.equal(keychainItem('Codex Auth', 'cli|coda-test', { platform: 'linux', keychain: '/nonexistent/test.keychain-db' }).read(), null);
});

test('a login of more than 6 KiB, of more than one line and not ASCII alone, is written to the keychain and read back byte for byte',
  { skip: process.platform !== 'darwin', timeout: 30_000 }, async t => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), 'coda-codex-keychain-')));
    const keychain = join(dir, 'test.keychain-db');
    t.after(async () => {
      try { execFileSync('/usr/bin/security', ['delete-keychain', keychain], { stdio: 'ignore' }); } catch {}
      await rm(dir, { recursive: true, force: true });
    });
    execFileSync('/usr/bin/security', ['create-keychain', '-p', 'coda-test', keychain]);
    execFileSync('/usr/bin/security', ['unlock-keychain', '-p', 'coda-test', keychain]);
    const item = keychainItem('Codex Auth', 'cli|coda-test', { keychain });
    assert.equal(item.read(), null);
    const login = { auth_mode: 'chatgpt', tokens: { access_token: 'a'.repeat(2000), refresh_token: 'refresh-token' }, padding: `${'é中'.repeat(500)}\n${'x'.repeat(3000)}` };
    for (const text of [JSON.stringify(login, null, 2), JSON.stringify({ ...login, last_refresh: new Date().toISOString() }, null, 2)]) {
      assert.ok(Buffer.byteLength(text) > 6 * 1024);
      item.write(text);
      assert.equal(item.read(), text);
    }
    // A keychain that is not there is said as it is, and nothing goes to the default ones.
    const missing = keychainItem('Codex Auth', 'cli|coda-test', { keychain: join(dir, 'missing.keychain-db') });
    assert.throws(() => missing.write('{}'), /^Error: 续期后的 Codex 登录没能写回钥匙串（状态码 -25294）$/);
    assert.throws(() => missing.read(), /^Error: 读不了钥匙串里的 Codex 登录（状态码 -25294）$/);
  });

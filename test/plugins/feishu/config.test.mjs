// The feishu plugin's settings (plugins/feishu/lib/config.mjs): sites, scopes, the App Secret from its file, record keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SCOPES, aliasOfKey, loadConfig, normalizeScopes, readSecret, recordKey, site } from '../../../plugins/feishu/lib/config.mjs';

async function root(t) {
  const dir = await mkdtemp(join(tmpdir(), 'coda-feishu-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Feishu and Lark map to their accounts origins, without a trailing slash; any other site is refused', () => {
  assert.deepEqual(site(undefined), { baseUrl: 'https://open.feishu.cn', accountsBaseUrl: 'https://accounts.feishu.cn' });
  assert.deepEqual(site('https://open.feishu.cn/'), { baseUrl: 'https://open.feishu.cn', accountsBaseUrl: 'https://accounts.feishu.cn' });
  assert.deepEqual(site('https://open.larksuite.com//'), { baseUrl: 'https://open.larksuite.com', accountsBaseUrl: 'https://accounts.larksuite.com' });
  for (const other of ['http://open.feishu.cn', 'https://evil.example.com', 'https://open.feishu.cn.evil.com'])
    assert.throws(() => site(other), /不支持的站点/);
});

const DEFAULT = DEFAULT_SCOPES.join(' ');
test('scopes are split by spaces or commas, each once, the default when none, the required ones always added', () => {
  assert.equal(normalizeScopes(''), DEFAULT);
  assert.equal(normalizeScopes(undefined), DEFAULT);
  assert.ok(DEFAULT_SCOPES.length > 2 && new Set(DEFAULT_SCOPES).size === DEFAULT_SCOPES.length);
  assert.deepEqual(DEFAULT_SCOPES.slice(0, 2), ['auth:user.id:read', 'offline_access']);
  assert.equal(normalizeScopes('auth:user.id:read'), 'auth:user.id:read offline_access', 'the least sign-in');
  assert.equal(normalizeScopes('docx:document im:message,docx:document ,  offline_access'), 'docx:document im:message offline_access auth:user.id:read');
});

test('a secret is its file trimmed; no file or an empty one is missing', async t => {
  const dir = await root(t);
  await writeFile(join(dir, 'secret'), '  s3cr3t\n');
  await writeFile(join(dir, 'empty'), ' \n');
  assert.equal(readSecret(join(dir, 'secret')), 's3cr3t');
  assert.equal(readSecret(join(dir, 'empty')), null);
  assert.equal(readSecret(join(dir, 'none')), null);
  assert.equal(readSecret(undefined), null);
});

test('the settings give the host switch, the default account and each account with its secret and what it lacks', async t => {
  const dir = await root(t);
  await writeFile(join(dir, 'work'), 'work-secret\n');
  const config = loadConfig({
    settings: { 'feishu.host': true, 'feishu.account': ' work ', 'feishu.accounts': {
      work: { appId: ' cli_work ', scopes: 'docx:document' },
      lark: { appId: 'cli_lark', baseUrl: 'https://open.larksuite.com', identity: 'bot', ownerEmail: ' me@example.com ' },
      bad: { appId: 'cli_bad', baseUrl: 'https://example.com', identity: 'other' },
    } },
    secrets: { 'feishu.accounts': { work: { appSecret: join(dir, 'work') }, bad: { appSecret: join(dir, 'work') } } },
  });
  assert.equal(config.isHost, true);
  assert.equal(config.defaultAccount, 'work');
  assert.deepEqual(config.accounts, [
    { alias: 'work', appId: 'cli_work', appSecret: 'work-secret', baseUrl: 'https://open.feishu.cn', accountsBaseUrl: 'https://accounts.feishu.cn',
      scopes: 'docx:document auth:user.id:read offline_access', identity: 'user', ownerEmail: '', problem: null },
    { alias: 'lark', appId: 'cli_lark', appSecret: null, baseUrl: 'https://open.larksuite.com', accountsBaseUrl: 'https://accounts.larksuite.com',
      scopes: DEFAULT, identity: 'bot', ownerEmail: 'me@example.com', problem: '缺少 App Secret，请在插件设置里补齐' },
    { alias: 'bad', appId: 'cli_bad', appSecret: 'work-secret', baseUrl: 'https://example.com', accountsBaseUrl: null,
      scopes: DEFAULT, identity: 'user', ownerEmail: '', problem: '不支持的站点 https://example.com：只能用 https://open.feishu.cn 或 https://open.larksuite.com' },
  ]);
  assert.deepEqual(loadConfig({ settings: {}, secrets: {} }), { isHost: false, defaultAccount: '', accounts: [] });
});

test('the settings Coda hands the process are read from its environment', async t => {
  const dir = await root(t);
  await writeFile(join(dir, 's'), 'x');
  const saved = { settings: process.env.CODA_PLUGIN_SETTINGS, secrets: process.env.CODA_PLUGIN_SECRETS };
  t.after(() => { for (const [name, value] of [['CODA_PLUGIN_SETTINGS', saved.settings], ['CODA_PLUGIN_SECRETS', saved.secrets]]) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  process.env.CODA_PLUGIN_SETTINGS = JSON.stringify({ 'feishu.host': true, 'feishu.accounts': { a: { appId: 'cli_a' } } });
  process.env.CODA_PLUGIN_SECRETS = JSON.stringify({ 'feishu.accounts': { a: { appSecret: join(dir, 's') } } });
  const { isHost, accounts: [account] } = loadConfig();
  assert.equal(isHost, true);
  assert.equal(account.appSecret, 'x');
  assert.equal(account.problem, null);
  delete process.env.CODA_PLUGIN_SECRETS;
  assert.equal(loadConfig().accounts[0].appSecret, null);
});

test('a record key is a valid resource type for any alias and finds the alias again', () => {
  const aliases = ['work', 'Work', '../../etc', '个人 账号', 'a/b', 'x'.repeat(300)];
  const keys = aliases.map(recordKey);
  assert.equal(new Set(keys).size, aliases.length);
  for (const [i, key] of keys.entries()) {
    assert.match(key, /^[a-z][a-z0-9-]{0,63}$/);
    assert.equal(recordKey(aliases[i]), key, 'stable');
    assert.equal(aliasOfKey(key, aliases), aliases[i]);
  }
  assert.equal(aliasOfKey(recordKey('gone'), aliases), null);
  assert.equal(aliasOfKey(undefined, aliases), null);
});

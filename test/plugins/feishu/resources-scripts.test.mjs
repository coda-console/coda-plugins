// The feishu plugin's `coda/resource@1` commands run as Coda runs them: the records (scripts/resources.mjs), the logout button
// (scripts/act.mjs) and the sign-in (scripts/sign-in.mjs) against a local server standing in for Feishu, with a `coda` of the
// test's taking the progress. Nothing they print carries a token or the App Secret.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { resourceRecords } from '../../helpers/resources.mjs';
import { fakeCoda, operation, pluginEnv } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { recordKey } from '../../../plugins/feishu/lib/config.mjs';
import { generation } from '../../../plugins/feishu/lib/oauth.mjs';
import { readToken, tokenFile, writeToken } from '../../../plugins/feishu/lib/store.mjs';

const SECRET = 'app-secret-value', SECRETS = [SECRET, 'u-access', 'r-refresh'];
const leaks = text => SECRETS.filter(secret => text.includes(secret));

async function root(t) {
  const dir = await mkdtemp(join(tmpdir(), 'coda-feishu-scripts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
// The plugin's environment with its state in `dir`, its settings, and the App Secret of each account in `secrets` in a file.
async function env(dir, settings, secrets = {}, extra = {}) {
  const paths = {};
  for (const [alias, text] of Object.entries(secrets)) {
    const file = join(dir, `secret-${recordKey(alias)}`);
    await writeFile(file, `${text}\n`, { mode: 0o600 });
    paths[alias] = { appSecret: file };
  }
  const base = pluginEnv('feishu', { CODA_PLUGIN_STATE: join(dir, 'state'), CODA_PLUGIN_SETTINGS: JSON.stringify(settings), ...extra });
  delete base.CODA_PLUGIN_SECRETS;
  return Object.keys(paths).length ? { ...base, CODA_PLUGIN_SECRETS: JSON.stringify({ 'feishu.accounts': paths }) } : base;
}
const records = environment => resourceRecords(pluginDir('feishu'), { env: environment });
const login = (alias, extra = {}) => ({ alias, appId: 'cli_a', baseUrl: 'https://open.feishu.cn', accessToken: 'u-access-x', refreshToken: 'r-refresh-x',
  expiresAt: Date.now() + 3600_000, refreshExpiresAt: Date.now() + 86_400_000, scope: 'offline_access',
  user: { openId: 'ou_1', unionId: null, userId: null, name: '张三', enName: null }, updatedAt: Date.now(), refreshFailure: null, ...extra });
const ACCOUNTS = { 'feishu.accounts': { work: { appId: 'cli_a' }, lark: { appId: 'cli_b', baseUrl: 'https://open.larksuite.com' }, half: { appId: 'cli_c' } } };

test('a machine that does not keep the logins has no records, even with accounts', async t => {
  const dir = await root(t);
  assert.deepEqual(await records(await env(dir, {})), []);
  assert.deepEqual(await records(await env(dir, ACCOUNTS, { work: SECRET })), []);
  assert.deepEqual(await records(await env(dir, { 'feishu.host': true })), []);
});

test('on the host each account is a type: lacking its secret, not signed in, signed in, and with its refresh_token dead', async t => {
  const dir = await root(t), state = join(dir, 'state');
  const environment = await env(dir, { 'feishu.host': true, ...ACCOUNTS, 'feishu.accounts': { ...ACCOUNTS['feishu.accounts'], dead: { appId: 'cli_d' } } },
    { work: SECRET, lark: SECRET, dead: SECRET });
  writeToken(login('work'), state);
  writeToken(login('dead', { appId: 'cli_d', refreshFailure: { code: 20064, message: 'revoked', at: 1, generation: generation('r-refresh-x') } }), state);
  const found = await records(environment);
  assert.deepEqual(found.map(each => [each.key, each.spec.type, each.spec.title]), ['work', 'lark', 'half', 'dead'].map(alias => [recordKey(alias), recordKey(alias), `飞书 · ${alias}`]));
  const [work, lark, half, dead] = found.map(each => each.spec);
  assert.equal(work.resources.length, 1);
  const [row] = work.resources;
  assert.equal(row.name, '张三');
  assert.equal(row.error, undefined);
  assert.deepEqual(row.values.map(value => [value.label, value.value]), [['站点', '飞书'], ['默认身份', '用户'], ['访问令牌', '有效'], ['续期', '自动续期']]);
  assert.deepEqual(row.buttons, [{ label: '退出登录', action: 'logout', args: { alias: 'work' }, confirm: '退出该飞书账号并清除本机刷新凭据？' }]);
  assert.deepEqual(work.signIn.installed, true);
  assert.deepEqual(lark.resources, []);
  assert.deepEqual({ installed: lark.signIn.installed, installable: lark.signIn.installable }, { installed: true, installable: false });
  assert.equal(half.signIn, undefined, 'no sign-in without the App Secret');
  assert.match(half.resources[0].error, /App Secret/);
  assert.match(dead.resources[0].error, /重新登录/);
  assert.equal(dead.resources[0].values.at(-1).value, '已失效');
  assert.ok(dead.signIn, 'signing in again is offered');
  assert.deepEqual(leaks(JSON.stringify(found)), []);
});

test('a login of another app or site than the settings now name needs signing in again, and can be logged out', async t => {
  const dir = await root(t), state = join(dir, 'state');
  const environment = await env(dir, { 'feishu.host': true, 'feishu.accounts': { app: { appId: 'cli_changed' }, site: { appId: 'cli_a' } } }, { app: SECRET, site: SECRET });
  writeToken(login('app'), state);
  writeToken(login('site', { baseUrl: 'https://open.larksuite.com' }), state);
  for (const [{ spec }, alias] of (await records(environment)).map((record, i) => [record, ['app', 'site'][i]])) {
    const [row] = spec.resources;
    assert.equal(row.error, '应用或站点已更换，请重新登录', alias);
    assert.deepEqual(row.values.slice(2), [{ label: '登录', value: '需重新登录' }], 'nothing said of the old tokens');
    assert.deepEqual(row.buttons.map(button => [button.action, button.args]), [['logout', { alias }]]);
    assert.ok(spec.signIn);
  }
});

test('a damaged login file is said in its account\'s own record, with sign-in and logout; the other accounts are as they are', async t => {
  const dir = await root(t), state = join(dir, 'state');
  const environment = await env(dir, { 'feishu.host': true, ...ACCOUNTS }, { work: SECRET, lark: SECRET });
  writeToken(login('work'), state);
  writeToken(login('lark', { appId: 'cli_b', baseUrl: 'https://open.larksuite.com' }), state);
  await writeFile(tokenFile('work', state), '{broken');
  const [work, lark] = (await records(environment)).map(each => each.spec);
  assert.deepEqual(work.resources, [{ name: 'work', values: [], error: '凭据文件损坏，请重新登录',
    buttons: [{ label: '退出登录', action: 'logout', args: { alias: 'work' }, confirm: '退出该飞书账号并清除本机刷新凭据？' }] }]);
  assert.equal(work.signIn.installed, true);
  assert.equal(lark.resources[0].name, '张三'); assert.equal(lark.resources[0].error, undefined);
  assert.deepEqual(lark.resources[0].values.map(value => value.value), ['Lark', '用户', '有效', '自动续期']);
  // Logging out clears the damaged file.
  const out = operation(t, 'feishu', 'scripts/act.mjs', { ...environment, CODA_RECORD_KEY: recordKey('work') }, { action: 'logout', args: { alias: 'work' } });
  assert.equal(await out.ended, 0, out.stderr);
  assert.deepEqual((await records(environment))[0].spec.resources, []);
});

test('a login file that is JSON but holds a time no Date can say or a name that is not text is damaged too, for its account only', async t => {
  for (const bad of [{ expiresAt: 1e20 }, { refreshExpiresAt: -1e20 }, { expiresAt: '2030' }, { user: { name: 5 } }, { user: 'x' }, { session: 7 }]) {
    const dir = await root(t), state = join(dir, 'state');
    const environment = await env(dir, { 'feishu.host': true, ...ACCOUNTS }, { work: SECRET, lark: SECRET });
    await mkdir(join(state, 'tokens'), { recursive: true });
    await writeFile(tokenFile('work', state), JSON.stringify(login('work', bad)));
    writeToken(login('lark', { appId: 'cli_b', baseUrl: 'https://open.larksuite.com' }), state);
    const [work, lark] = (await records(environment)).map(each => each.spec);
    const said = JSON.stringify(bad);
    assert.equal(work.resources[0].error, '凭据文件损坏，请重新登录', said);
    assert.deepEqual(work.resources[0].buttons.map(button => button.action), ['logout'], said);
    assert.equal(work.signIn.installed, true, said);
    assert.equal(lark.resources[0].error, undefined, said); assert.equal(lark.resources[0].values[2].value, '有效', said);
  }
});

test('an account that runs as its bot by default says so with no one signed in, and keeps a user\'s login, or a damaged one, in a row of its own', async t => {
  const dir = await root(t), state = join(dir, 'state');
  const bot = { appId: 'cli_a', identity: 'bot' };
  const environment = await env(dir, { 'feishu.host': true, 'feishu.accounts': { bare: { ...bot, ownerEmail: 'me@example.com' }, both: bot, broken: bot, half: bot } },
    { bare: SECRET, both: SECRET, broken: SECRET });
  writeToken(login('both'), state);
  writeToken(login('broken'), state);
  await writeFile(tokenFile('broken', state), '{broken');
  const [bare, both, broken, half] = (await records(environment)).map(each => each.spec);
  const values = row => row.values.map(value => [value.label, value.value]);
  assert.deepEqual(bare.resources.map(row => [row.name, values(row), row.buttons, row.error]),
    [['bare', [['站点', '飞书'], ['默认身份', '机器人'], ['文档所有者', 'me@example.com']], [], undefined]]);
  assert.match(bare.signIn.note, /不用登录就能用/, 'signing in is still there, for the user');
  assert.deepEqual(values(both.resources[0]), [['站点', '飞书'], ['默认身份', '机器人'], ['文档所有者', '未填写']]);
  assert.equal(both.resources[1].name, '张三');
  assert.deepEqual(values(both.resources[1]).slice(0, 3), [['站点', '飞书'], ['身份', '用户（临时切换时用）'], ['访问令牌', '有效']]);
  assert.deepEqual(both.resources[1].buttons.map(button => button.action), ['logout']);
  assert.equal(broken.resources[0].error, undefined); assert.equal(broken.resources[1].error, '凭据文件损坏，请重新登录');
  assert.match(half.resources[0].error, /App Secret/); assert.equal(half.resources.length, 1);
});

test('logout forgets the login of the record it is pressed on; an unknown action or another record fails', async t => {
  const dir = await root(t), state = join(dir, 'state');
  const environment = await env(dir, { 'feishu.host': true, ...ACCOUNTS }, { work: SECRET });
  writeToken(login('work'), state);
  const wrong = operation(t, 'feishu', 'scripts/act.mjs', { ...environment, CODA_RECORD_KEY: recordKey('lark') }, { action: 'logout', args: { alias: 'work' } });
  assert.equal(await wrong.ended, 1);
  assert.match(wrong.stderr, /不符/);
  assert.ok(readToken('work', state));
  const unknown = operation(t, 'feishu', 'scripts/act.mjs', { ...environment, CODA_RECORD_KEY: recordKey('work') }, { action: 'explode', args: {} });
  assert.equal(await unknown.ended, 1);
  assert.match(unknown.stderr, /不认识的动作：explode/);
  const out = operation(t, 'feishu', 'scripts/act.mjs', { ...environment, CODA_RECORD_KEY: recordKey('work') }, { action: 'logout', args: { alias: 'work' } });
  assert.equal(await out.ended, 0);
  assert.equal(out.stdout.trim(), '{}');
  assert.equal(readToken('work', state), null);
  assert.deepEqual((await records(environment))[0].spec.resources, []);
  assert.deepEqual(leaks(wrong.stderr + unknown.stderr + out.stdout + out.stderr), []);
});

// A Feishu of the test's: the device code, then `pending` polls before the token (forever when Infinity), and who signed in.
async function feishu(t, { pending = 1 } = {}) {
  const requests = [];
  let polls = 0;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      requests.push({ path: request.url, authorization: request.headers.authorization, form: Object.fromEntries(new URLSearchParams(body)) });
      const send = (status, value) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      if (request.url === '/accounts.feishu.cn/oauth/v1/device_authorization')
        return send(200, { device_code: 'dev-1', user_code: 'WXYZ-1234', verification_uri: 'https://accounts.feishu.cn/oauth/v1/device/verify',
          verification_uri_complete: 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=WXYZ-1234', expires_in: 240, interval: 0 });
      if (request.url === '/open.feishu.cn/open-apis/authen/v2/oauth/token')
        return ++polls <= pending ? send(400, { error: 'authorization_pending' })
          : send(200, { code: 0, access_token: 'u-access-signed', refresh_token: 'r-refresh-signed', expires_in: 7200, refresh_token_expires_in: 604800, scope: 'auth:user.id:read offline_access' });
      if (request.url === '/open.feishu.cn/open-apis/authen/v1/user_info')
        return send(200, { code: 0, data: { name: '李四', open_id: 'ou_2', union_id: 'on_2', user_id: 'u_2', en_name: 'Si Li' } });
      send(404, {});
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { origin: `http://127.0.0.1:${server.address().port}`, requests, polls: () => polls };
}
const redirected = origin => ({ FEISHU_TEST_ORIGIN: origin, NODE_OPTIONS: `--import=${JSON.stringify(new URL('./redirect-fetch.mjs', import.meta.url).href)}` });

test('signing in reports the link and code, waits for the authorization and keeps the login', async t => {
  const dir = await root(t), state = join(dir, 'state'), server = await feishu(t, { pending: 2 });
  const coda = await fakeCoda(dir, await env(dir, { 'feishu.host': true, ...ACCOUNTS }, { work: SECRET }, redirected(server.origin)));
  const signing = operation(t, 'feishu', 'scripts/sign-in.mjs', { ...coda.env, CODA_RECORD_KEY: recordKey('work') }, {});
  assert.equal(await signing.ended, 0, signing.stderr);
  assert.equal(signing.stdout.trim(), '{}');
  assert.deepEqual(await coda.calls(), [{ command: 'progress', input: { url: 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=WXYZ-1234', code: 'WXYZ-1234' } }]);
  assert.deepEqual(server.requests.map(each => each.path), ['/accounts.feishu.cn/oauth/v1/device_authorization',
    ...Array(3).fill('/open.feishu.cn/open-apis/authen/v2/oauth/token'), '/open.feishu.cn/open-apis/authen/v1/user_info']);
  assert.equal(server.requests[0].authorization, `Basic ${Buffer.from(`cli_a:${SECRET}`).toString('base64')}`);
  const kept = readToken('work', state);
  assert.equal(kept.accessToken, 'u-access-signed');
  assert.equal(kept.refreshToken, 'r-refresh-signed');
  assert.deepEqual(kept.user, { openId: 'ou_2', unionId: 'on_2', userId: 'u_2', name: '李四', enName: 'Si Li' });
  assert.equal((await stat(tokenFile('work', state))).mode & 0o777, 0o600);
  const [record] = await records(coda.env);
  assert.equal(record.spec.resources[0].name, '李四');
  assert.deepEqual(leaks(signing.stdout + signing.stderr + JSON.stringify(await coda.calls())), []);
});

test('signing in is ended by SIGTERM while it waits', async t => {
  const dir = await root(t), server = await feishu(t, { pending: Infinity });
  const coda = await fakeCoda(dir, await env(dir, { 'feishu.host': true, ...ACCOUNTS }, { work: SECRET }, redirected(server.origin)));
  const signing = operation(t, 'feishu', 'scripts/sign-in.mjs', { ...coda.env, CODA_RECORD_KEY: recordKey('work') }, {});
  for (let i = 0; server.polls() < 2; i++) { if (i > 1000) throw new Error('没有开始轮询'); await delay(10); }
  signing.stop('SIGTERM');
  assert.equal(await signing.ended, 1);
  assert.match(signing.stderr, /登录已取消/);
  assert.equal(readToken('work', join(dir, 'state')), null);
});

test('signing in is refused off the host, for an account not configured, or one without its App Secret', async t => {
  const dir = await root(t);
  for (const [settings, alias, said] of [[ACCOUNTS, 'work', /feishu\.host/], [{ 'feishu.host': true, ...ACCOUNTS }, 'gone', /没有这个飞书账号/],
    [{ 'feishu.host': true, ...ACCOUNTS }, 'half', /App Secret/]]) {
    const signing = operation(t, 'feishu', 'scripts/sign-in.mjs', { ...await env(dir, settings, { work: SECRET }), CODA_RECORD_KEY: recordKey(alias) }, {});
    assert.equal(await signing.ended, 1);
    assert.match(signing.stderr, said);
    assert.deepEqual(leaks(signing.stdout + signing.stderr), []);
  }
});

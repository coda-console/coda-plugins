// The Feishu logins hosted by one machine of a space, end to end: a host (`feishu.host` on) and a worker (off), both running the
// real plugin module (plugins/feishu/main.mjs, with its real 0600 Unix socket), joined as Coda joins them — the worker lists the
// host's `feishu/account@1` records and opens the stream `lease` on them — and the real `feishu-cli` wrapper (scripts/cli.mjs) as a
// subprocess in the worker, over a stand-in native CLI that writes down what it was given. Behind the host is a local HTTP server
// that answers as Feishu's token endpoint does, rotating the refresh_token with each renewal. The machines are the in-memory `coda`
// of test/helpers/mock-coda.mjs; nothing reaches the network, a real Feishu or a real feishu-cli.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createMockCoda } from '../../helpers/mock-coda.mjs';
import { manifest, pluginEnv } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { configOf } from '../../../plugins/feishu/lib/config.mjs';
import { deviceLogin } from '../../../plugins/feishu/lib/oauth.mjs';
import { accountRecords } from '../../../plugins/feishu/lib/records.mjs';
import { readToken, tokenFile, writeToken } from '../../../plugins/feishu/lib/store.mjs';
import { KIND } from '../../../plugins/feishu/lib/wire.mjs';

const protocols = manifest('feishu').contributes.protocols;
const MARKER = 'UPSTREAM-MARKER-injected-text';
const FEISHU = 'https://open.feishu.cn', LARK = 'https://open.larksuite.com';
const ACCOUNTS = { company: { appId: 'cli_company' }, personal: { appId: 'cli_personal', baseUrl: LARK } };
const SECRETS = { company: 'secret-company', personal: 'secret-personal' };
const SETTINGS = { 'feishu.host': true, 'feishu.accounts': ACCOUNTS };
// One module instance per machine: main.mjs keeps what runs in a variable of its own.
const mainUrl = pathToFileURL(join(pluginDir('feishu'), 'main.mjs')).href;

const login = (alias, extra = {}) => ({ alias, appId: ACCOUNTS[alias].appId, baseUrl: ACCOUNTS[alias].baseUrl ?? FEISHU, accessToken: `u-${alias}-0`, refreshToken: `r-${alias}-0`,
  expiresAt: Date.now() + 3600_000, refreshExpiresAt: null, scope: 'offline_access', user: { name: '张三' }, updatedAt: 0, refreshFailure: null, session: `s-${alias}`, ...extra });

// Feishu's endpoints, one app per account. The token endpoint (`calls`, the forms it got): a refresh_token is good once and a
// renewal gives the next (`r-<alias>-<n>`); anything else, or an app that is `revoked`, is 20073 with Feishu's own words (which
// must reach no one). The Device Flow: the first poll of a device code is pending, the next gives the first login of the app
// (`u-<alias>-0`, `r-<alias>-0`); `user_info` names the user of that token, `李四` (`paths`, what was asked, in order).
async function feishuServer(t, apps) {
  const calls = [], paths = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', chunk => chunks.push(chunk));
    request.on('end', async () => {
      const send = (status, body) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)); };
      const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString()));
      paths.push(request.url);
      if (request.url === '/oauth/v1/device_authorization') {
        const app = apps[form.client_id];
        if (!app || request.headers.authorization !== `Basic ${Buffer.from(`${form.client_id}:${SECRETS[app.alias]}`).toString('base64')}`) return send(400, { error: 'invalid_client' });
        return send(200, { device_code: `device-${app.alias}`, user_code: 'ABCD-1234', verification_uri_complete: 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=ABCD-1234', expires_in: 240, interval: 1 });
      }
      if (request.url === '/open-apis/authen/v1/user_info') {
        const app = Object.values(apps).find(each => request.headers.authorization === `Bearer u-${each.alias}-0`);
        return app ? send(200, { code: 0, data: { name: '李四', open_id: 'ou_lisi' } }) : send(401, { code: 99991663, msg: MARKER });
      }
      calls.push(form);
      const app = apps[form.client_id];
      await delay(app?.delay ?? 0);
      if (app && form.grant_type === 'urn:ietf:params:oauth:grant-type:device_code' && form.device_code === `device-${app.alias}` && form.client_secret === SECRETS[app.alias]) {
        if (!app.polled) { app.polled = true; return send(400, { error: 'authorization_pending' }); }
        return send(200, { code: 0, access_token: `u-${app.alias}-0`, refresh_token: `r-${app.alias}-0`, expires_in: 7200, refresh_token_expires_in: 604800 });
      }
      if (!app || app.revoked || form.grant_type !== 'refresh_token' || form.refresh_token !== `r-${app.alias}-${app.n}` || form.client_secret !== SECRETS[app.alias])
        return send(400, { code: 20073, error: 'invalid_grant', msg: MARKER, error_description: MARKER });
      app.n++;
      send(200, { code: 0, access_token: `u-${app.alias}-${app.n}`, refresh_token: `r-${app.alias}-${app.n}`, expires_in: 7200, refresh_token_expires_in: 604800 });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, paths };
}

const fakeCli = `#!/bin/sh
{ printf 'HOME=%s\\n' "$HOME"; printf 'PWD=%s\\n' "$(pwd)"
  for name in FEISHU_USER_ACCESS_TOKEN FEISHU_APP_ID FEISHU_APP_SECRET FEISHU_BASE_URL; do eval "printf '%s=%s\\n' $name \\"\\\${$name-unset}\\""; done
  for arg in "$@"; do printf 'ARG=%s\\n' "$arg"; done
  ls -A "$HOME" | sed 's/^/HOME_ENTRY=/'; } > "$FAKE_OUT"
`;

const files = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? files(join(dir, entry.name)) : entry.isFile() ? [join(dir, entry.name)] : []);

// The space: a host with these logins (by alias, default one fresh login for each account) and a worker with a fake feishu-cli.
async function space(t, { logins = { company: login('company'), personal: login('personal') }, apps = {}, hostSettings = SETTINGS } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'coda-feishu-e2e-')), hostState = join(root, 'host-state'), workerState = join(root, 'worker-state');
  mkdirSync(hostState, { recursive: true }); mkdirSync(join(workerState, 'bin'), { recursive: true });
  await writeFile(join(workerState, 'bin', 'feishu-cli'), fakeCli);
  await chmod(join(workerState, 'bin', 'feishu-cli'), 0o755);
  for (const each of Object.values(logins)) writeToken(each, hostState);
  const feishu = await feishuServer(t, Object.fromEntries(Object.keys(ACCOUNTS).map(alias =>
    [ACCOUNTS[alias].appId, { alias, n: 0, delay: 0, revoked: false, ...apps[alias] }])));
  const toMock = (url, init) => globalThis.fetch(url.replace(/^https:\/\/(open|accounts)\.(feishu\.cn|larksuite\.com)/, feishu.url), init);
  const hostMachine = createMockCoda({ plugin: { id: 'feishu', state: hostState, protocols }, settings: hostSettings });
  const workerMachine = createMockCoda({ plugin: { id: 'feishu', state: workerState, protocols }, settings: { 'feishu.host': false } });
  // What the space shows the worker: the host's records, as a record of another machine's, and the machines of `coda/machine@1`.
  const machines = [{ id: 'machine-host', owner: 'host-backend', spec: { name: 'host-a' }, status: { offline: false } }];
  const extra = [], opened = [];
  workerMachine.coda.list = async (kind, filter) => {
    if (kind === KIND) {
      const mine = await hostMachine.coda.list(KIND, { scope: 'local' });
      return structuredClone([...mine.map(entry => ({ ...entry, owner: 'host-backend', location: 'host-a', local: false })), ...extra]);
    }
    return kind === 'coda/machine@1' ? structuredClone(machines) : [];
  };
  workerMachine.coda.openStream = async (ref, name, { method, headers, body, signal } = {}) => {
    opened.push(JSON.parse(body).account);
    return hostMachine.stream({ kind: KIND, id: ref.id }, name, new Request('http://stream/', { method, headers, body, signal, duplex: 'half' }),
      { caller: { plugin: 'feishu', machine: 'worker-b' } });
  };
  const hostModule = await import(`${mainUrl}?host`), workerModule = await import(`${mainUrl}?worker`);
  await hostModule.activate(hostMachine.coda, { hub: { readSecrets: async () => SECRETS, fetch: toMock } });
  await workerModule.activate(workerMachine.coda);
  // The records command of the host (scripts/accounts.mjs) as Coda runs it: again after what changes a login.
  const publish = () => hostMachine.coda.replace(KIND, accountRecords(configOf(hostSettings, alias => SECRETS[alias] ?? null), hostState));
  await publish();
  t.after(async () => {
    await workerModule.deactivate(); await hostModule.deactivate();
    hostMachine.close(); workerMachine.close();
    await rm(root, { recursive: true, force: true });
  });

  // `feishu-cli` as a session of the worker runs it, in the directory `dir` of the account its Tag or directory settings say.
  const cli = (dir, argv, { account, env } = {}) => new Promise((resolve, reject) => {
    const cwd = join(root, 'dirs', dir), out = join(root, `${dir}.out`);
    mkdirSync(cwd, { recursive: true });
    const settings = account === undefined ? {} : { 'feishu.account': account };
    const child = spawn(process.execPath, [join(pluginDir('feishu'), 'scripts/cli.mjs'), ...argv], { cwd, stdio: ['ignore', 'pipe', 'pipe'],
      env: pluginEnv('feishu', { CODA_PLUGIN_STATE: workerState, CODA_PLUGIN_SETTINGS: JSON.stringify(settings), FAKE_OUT: out, ...env }) });
    const stdout = [], stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk)); child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', code => {
      const seen = existsSync(out) ? Object.groupBy(readFileSync(out, 'utf8').trim().split('\n').map(line => line.split(/=(.*)/s)), ([name]) => name) : null;
      rmSync(out, { force: true });
      resolve({ code, cwd, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString(),
        seen: seen && Object.fromEntries(Object.entries(seen).map(([name, list]) => [name, name === 'ARG' || name === 'HOME_ENTRY' ? list.map(([, value]) => value) : list[0][1]])) });
    });
  });
  const records = async () => Object.fromEntries((await workerMachine.coda.list(KIND)).filter(entry => !extra.includes(entry)).map(entry => [entry.spec.account, entry]));
  return { hostState, workerState, feishu, toMock, cli, publish, machines, extra, opened, records };
}
const leaks = text => ['secret-company', 'secret-personal', MARKER, ...['company', 'personal'].flatMap(alias => [0, 1, 2].flatMap(n => [`u-${alias}-${n}`, `r-${alias}-${n}`]))]
  .filter(secret => text.includes(secret));

test('two directories route to two accounts: each gets its own account\'s token and app in an empty HOME, with nothing of the refresh_token on the worker', async t => {
  const s = await space(t);
  const company = await s.cli('company-dir', ['doc', 'get', 'doc-1'], { account: 'company' }), personal = await s.cli('personal-dir', ['doc', 'get', 'doc-2'], { account: 'personal' });
  for (const ran of [company, personal]) assert.equal(ran.code, 0, ran.stderr);
  assert.deepEqual([company.seen.FEISHU_USER_ACCESS_TOKEN, company.seen.FEISHU_APP_ID, company.seen.FEISHU_APP_SECRET, company.seen.FEISHU_BASE_URL],
    ['u-company-0', 'cli_company', 'secret-company', FEISHU]);
  assert.deepEqual([personal.seen.FEISHU_USER_ACCESS_TOKEN, personal.seen.FEISHU_APP_ID, personal.seen.FEISHU_APP_SECRET, personal.seen.FEISHU_BASE_URL],
    ['u-personal-0', 'cli_personal', 'secret-personal', LARK]);
  assert.deepEqual(s.opened.sort(), ['company', 'personal'], 'each account was leased from the host over its stream');
  assert.equal(s.feishu.calls.length, 0, 'tokens with time left are not renewed');
  for (const ran of [company, personal]) {
    assert.ok(!ran.seen.HOME.startsWith(s.workerState), 'a HOME made for the run, not under the state'); assert.deepEqual(ran.seen.HOME_ENTRY, ['.feishu-cli'], 'an empty HOME holding only the empty config');
    assert.equal(realpathSync(ran.seen.PWD), realpathSync(ran.cwd), 'the directory is the caller\'s');
  }
  assert.deepEqual(company.seen.ARG, ['doc', 'get', 'doc-1']);
  // Nothing of any login is on the worker's disk: no tokens directory, and no file with a token, a refresh_token or a secret.
  assert.equal(existsSync(join(s.workerState, 'tokens')), false);
  for (const file of files(s.workerState)) assert.deepEqual(leaks(readFileSync(file, 'utf8')), [], file);
  assert.ok(existsSync(tokenFile('company', s.hostState)), 'the host keeps them');
});

test('a token near its end is renewed once on the host however many workers ask together, and the next refresh_token is written whole', async t => {
  const s = await space(t, { logins: { company: login('company', { expiresAt: Date.now() + 120_000 }), personal: login('personal') }, apps: { company: { delay: 500 } } });
  const runs = await Promise.all(Array.from({ length: 6 }, (_, i) => s.cli(`dir-${i}`, ['doc', 'get', `d${i}`], { account: 'company' })));
  for (const ran of runs) { assert.equal(ran.code, 0, ran.stderr); assert.equal(ran.seen.FEISHU_USER_ACCESS_TOKEN, 'u-company-1'); }
  assert.equal(s.feishu.calls.filter(call => call.grant_type === 'refresh_token' && call.client_id === 'cli_company').length, 1, 'one renewal for all');
  const kept = readToken('company', s.hostState);
  assert.deepEqual([kept.accessToken, kept.refreshToken, kept.refreshFailure], ['u-company-1', 'r-company-1', null]);
  assert.equal(statSync(tokenFile('company', s.hostState)).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(join(s.hostState, 'tokens')).filter(name => !/^[a-f0-9]{64}\.json$/.test(name)), [], 'no temporary file is left');
  assert.equal(existsSync(join(s.workerState, 'tokens')), false);
});

test('a refresh_token Feishu ends for good (20073) turns the account to needs_sign_in at once, says nothing of Feishu\'s words, and calls without an account go to the other one', async t => {
  const s = await space(t, { logins: { company: login('company', { expiresAt: Date.now() + 120_000 }), personal: login('personal') }, apps: { company: { revoked: true } } });
  const failed = await s.cli('company-dir', ['doc', 'get', 'x'], { account: 'company' });
  assert.equal(failed.code, 1); assert.equal(failed.seen, null, 'the native CLI did not run');
  assert.match(failed.stderr, /^feishu-cli：飞书账号「company」的登录已失效：请到托管机的「设置 › 环境 › 飞书」重新登录/);
  assert.deepEqual(leaks(failed.stdout + failed.stderr), []);
  assert.equal(s.feishu.calls.length, 1);
  assert.equal((await s.records()).company.spec.state, 'needs_sign_in', 'the record turns at once, without waiting for the records command');
  assert.equal((await s.records()).personal.spec.state, 'ready');
  // Asked for by name, it is refused from its record, not from Feishu again.
  const again = await s.cli('company-dir', ['doc', 'get', 'x'], { account: 'company' });
  assert.equal(again.code, 1); assert.match(again.stderr, /登录已失效/); assert.deepEqual(leaks(again.stderr), []);
  assert.equal(s.feishu.calls.length, 1);
  // With no account named, the only one still ready is used.
  const other = await s.cli('any-dir', ['doc', 'get', 'y']);
  assert.equal(other.code, 0, other.stderr);
  assert.deepEqual([other.seen.FEISHU_USER_ACCESS_TOKEN, other.seen.FEISHU_APP_ID], ['u-personal-0', 'cli_personal']);
});

test('signing out clears what the worker kept at once, a host that is away is said to be, and two hosts of an account are a conflict', async t => {
  const s = await space(t);
  const first = await s.cli('dir', ['doc', 'get', 'x'], { account: 'company' });
  assert.equal(first.code, 0, first.stderr);
  assert.equal((await s.cli('dir', ['doc', 'get', 'x'], { account: 'company' })).code, 0);
  assert.deepEqual(s.opened, ['company'], 'the second call used what the worker kept in memory');
  // 退出登录: the resource's action, then the records the host writes again.
  const act = spawn(process.execPath, [join(pluginDir('feishu'), 'scripts/act.mjs')], { stdio: ['pipe', 'ignore', 'pipe'],
    env: pluginEnv('feishu', { CODA_PLUGIN_STATE: s.hostState, CODA_PLUGIN_SETTINGS: JSON.stringify(SETTINGS) }) });
  act.stdin.end(JSON.stringify({ action: 'logout', args: { alias: 'company' } }));
  assert.equal(await new Promise(resolve => act.on('close', resolve)), 0);
  assert.equal(existsSync(tokenFile('company', s.hostState)), false);
  await s.publish();
  const out = await s.cli('dir', ['doc', 'get', 'x'], { account: 'company' });
  assert.equal(out.code, 1); assert.equal(out.seen, null); assert.match(out.stderr, /飞书账号「company」还没有登录或已退出/);
  assert.deepEqual(s.opened, ['company'], 'no lease is asked for, and none is reused');
  // Signed in again: another sign-in, another lease.
  writeToken(login('company', { accessToken: 'u-company-relogin', session: 's-again' }), s.hostState);
  await s.publish();
  const back = await s.cli('dir', ['doc', 'get', 'x'], { account: 'company' });
  assert.equal(back.code, 0, back.stderr); assert.equal(back.seen.FEISHU_USER_ACCESS_TOKEN, 'u-company-relogin');
  assert.deepEqual(s.opened, ['company', 'company']);
  // The host's machine is offline.
  s.machines[0].status.offline = true;
  const away = await s.cli('dir', ['doc', 'get', 'x'], { account: 'company' });
  assert.equal(away.code, 1); assert.match(away.stderr, /托管机（host-a）离线/);
  s.machines[0].status.offline = false;
  assert.equal((await s.cli('dir', ['doc', 'get', 'x'], { account: 'company' })).code, 0);
  // A second online host of the same account.
  const [record] = Object.values(await s.records());
  s.extra.push({ ...record, id: 'company-on-host-c', owner: 'host-c-backend', location: 'host-c', spec: { ...record.spec, account: 'company' } });
  s.machines.push({ id: 'machine-c', owner: 'host-c-backend', spec: { name: 'host-c' }, status: { offline: false } });
  const conflict = await s.cli('dir', ['doc', 'get', 'x'], { account: 'company' });
  assert.equal(conflict.code, 1); assert.equal(conflict.seen, null);
  assert.match(conflict.stderr, /有 2 台机器同时托管飞书账号「company」（host-a、host-c）/);
  assert.deepEqual(s.opened, ['company', 'company', 'company'], 'the lease kept was forgotten while the host was away; the conflict asked for none');
});

test('auth status says the account, host and user as text or JSON with no token or secret, and what keeps credentials of its own is refused', async t => {
  const s = await space(t);
  const status = await s.cli('dir', ['auth', 'status', '--json'], { account: 'company' });
  assert.equal(status.code, 0, status.stderr); assert.equal(status.seen, null);
  const value = JSON.parse(status.stdout), { id } = (await s.records()).company;
  assert.deepEqual({ ...value, expiresAt: typeof value.expiresAt }, { account: 'company', address: `coda://feishu-1account-21/${id}`, host: 'host-a', local: false, site: FEISHU, state: 'ready', identity: 'user', userName: '张三', online: true, expiresAt: 'number' });
  assert.deepEqual(leaks(status.stdout + status.stderr), []);
  const text = await s.cli('dir', ['auth', 'status'], { account: 'personal' });
  assert.equal(text.code, 0, text.stderr);
  for (const line of ['飞书账号：personal', '托管机：host-a', '身份：用户', '登录用户：张三', '站点：Lark', '状态：可用']) assert.ok(text.stdout.includes(line), line);
  assert.deepEqual(leaks(text.stdout), []);
  const before = s.opened.length;
  for (const argv of [['config', 'get', 'user_access_token'], ['config', 'get', 'app_secret'], ['auth', 'login'], ['auth', 'token'], ['auth', 'refresh'], ['auth', 'logout'],
    ['profile', 'list'], ['update'], ['doc', 'get', 'x', '--user-access-token', 't']]) {
    const ran = await s.cli('dir', argv, { account: 'company' });
    assert.equal(ran.code, 1, argv.join(' ')); assert.equal(ran.seen, null, `${argv.join(' ')}: the native CLI did not run`);
    assert.match(ran.stderr, /^feishu-cli：.*Coda/); assert.deepEqual(leaks(ran.stdout + ran.stderr), [], argv.join(' '));
  }
  assert.equal(s.opened.length, before, 'a refused command asks for no lease');
});

test('a login made on the host by the Device Flow keeps the user Feishu names, and the worker\'s auth status shows it', async t => {
  const s = await space(t, { logins: {} });
  const signedOut = await s.cli('dir', ['auth', 'status', '--json'], { account: 'company' });
  assert.equal(signedOut.code, 1); assert.equal(signedOut.stderr, '');
  assert.deepEqual([JSON.parse(signedOut.stdout).state, JSON.parse(signedOut.stdout).online, JSON.parse(signedOut.stdout).error.code], ['signed_out', false, 'not_ready']);
  // 登录 as scripts/sign-in.mjs does it, then the records command again.
  const [account] = configOf(SETTINGS, alias => SECRETS[alias]).accounts.filter(each => each.alias === 'company');
  const codes = [];
  const done = await deviceLogin(account, { stateDir: s.hostState, fetch: s.toMock, sleep: async () => {}, onCode: code => codes.push(code) });
  assert.deepEqual(codes, [{ url: 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=ABCD-1234', code: 'ABCD-1234' }]);
  assert.equal(done.refreshToken, true);
  assert.deepEqual(s.feishu.paths, ['/oauth/v1/device_authorization', '/open-apis/authen/v2/oauth/token', '/open-apis/authen/v2/oauth/token', '/open-apis/authen/v1/user_info']);
  assert.equal(readToken('company', s.hostState).user.name, '李四');
  await s.publish();
  assert.equal((await s.records()).company.spec.userName, '李四');
  const status = await s.cli('dir', ['auth', 'status', '--json'], { account: 'company' });
  assert.equal(status.code, 0, status.stderr);
  const value = JSON.parse(status.stdout);
  assert.deepEqual([value.account, value.userName, value.online, value.state], ['company', '李四', true, 'ready']);
  assert.deepEqual(leaks(status.stdout + status.stderr), []);
  const run = await s.cli('dir', ['doc', 'get', 'x'], { account: 'company' });
  assert.equal(run.code, 0, run.stderr); assert.equal(run.seen.FEISHU_USER_ACCESS_TOKEN, 'u-company-0');
});

const BOT_SETTINGS = { 'feishu.host': true, 'feishu.accounts': { company: { ...ACCOUNTS.company, identity: 'bot', ownerEmail: 'me@example.com' }, personal: ACCOUNTS.personal } };
const given = ran => ['FEISHU_USER_ACCESS_TOKEN', 'FEISHU_APP_ID', 'FEISHU_APP_SECRET', 'FEISHU_BASE_URL'].map(name => ran.seen?.[name]);
const COMPANY_BOT = ['unset', 'cli_company', 'secret-company', FEISHU], PERSONAL_BOT = ['unset', 'cli_personal', 'secret-personal', LARK];

test('an account that runs as its bot works on another machine with no one signed in: the app\'s credentials and no user\'s token', async t => {
  const s = await space(t, { logins: {}, hostSettings: BOT_SETTINGS });
  const ran = await s.cli('dir', ['doc', 'create', '--title', 'x'], { account: 'company' });
  assert.equal(ran.code, 0, ran.stderr);
  assert.deepEqual(given(ran), COMPANY_BOT);
  assert.deepEqual(given(await s.cli('dir', ['doc', 'get', 'x'])), COMPANY_BOT, 'none named: the only account that can be used');
  assert.equal(s.feishu.paths.length, 0, 'Feishu is asked for nothing');
  const status = await s.cli('dir', ['auth', 'status', '--json'], { account: 'company' });
  assert.equal(status.code, 0, status.stderr);
  const address = `coda://feishu-1account-21/${(await s.records()).company.id}`;
  assert.deepEqual(JSON.parse(status.stdout), { account: 'company', address, host: 'host-a', local: false, site: FEISHU, state: 'signed_out', identity: 'bot', userName: '', ownerEmail: 'me@example.com', online: true });
  const text = (await s.cli('dir', ['auth', 'status'], { account: 'company' })).stdout;
  assert.match(text, /^身份：机器人（应用身份）$/m); assert.match(text, /^文档所有者邮箱：me@example\.com$/m); assert.match(text, /^状态：可用$/m); assert.doesNotMatch(text, /登录用户/);
  assert.deepEqual(leaks(status.stdout + text), []);
  // The address keeps to that account in a directory of another: whom to give a document to and the giving are of one bot.
  const pinned = { account: 'personal', env: { CODA_FEISHU_ACCOUNT: address, CODA_FEISHU_IDENTITY: 'bot' } };
  assert.equal(JSON.parse((await s.cli('other-dir', ['auth', 'status', '--json'], pinned)).stdout).ownerEmail, 'me@example.com');
  assert.deepEqual(given(await s.cli('other-dir', ['perm', 'add', 'd'], pinned)), COMPANY_BOT);
  // The user asked for by name is never answered with the bot.
  for (const [argv, env] of [[['doc', 'get', 'x'], { CODA_FEISHU_IDENTITY: 'user' }], [['api', 'GET', '/x', '--as', 'user'], {}], [['api', 'GET', '/x', '--as=user'], { CODA_FEISHU_IDENTITY: 'bot' }]]) {
    const refused = await s.cli('dir', argv, { account: 'company', env });
    assert.equal(refused.code, 1, argv.join(' ')); assert.equal(refused.seen, null, 'the native CLI did not run'); assert.match(refused.stderr, /飞书账号「company」还没有登录/);
  }
  for (const file of files(s.workerState)) assert.deepEqual(leaks(readFileSync(file, 'utf8')), [], file);
});

test('one command runs as the other identity: --as before CODA_FEISHU_IDENTITY before the account\'s own, and the lease kept of the user is not the bot\'s', async t => {
  const s = await space(t, { logins: { personal: login('personal') } });
  const run = (account, argv, env) => s.cli('dir', argv, { account, env });
  // `company`, no one signed in, runs as its user: refused, unless the bot is asked for.
  const refused = await run('company', ['doc', 'get', 'x']);
  assert.equal(refused.code, 1); assert.equal(refused.seen, null); assert.match(refused.stderr, /还没有登录/);
  assert.deepEqual(given(await run('company', ['doc', 'create'], { CODA_FEISHU_IDENTITY: 'bot' })), COMPANY_BOT);
  for (const argv of [['api', 'GET', '/x', '--as', 'bot'], ['--as=bot', 'api', 'GET', '/x'], ['drive', 'import', '--dry-run', '--as', 'bot']]) {
    const ran = await run('company', argv);
    assert.deepEqual(given(ran), COMPANY_BOT, argv.join(' ')); assert.deepEqual(ran.seen.ARG, argv, 'the caller\'s arguments, as they are');
  }
  assert.equal((await run('company', ['api', 'GET', '/x', '--as', 'auto'])).code, 1, 'auto is the account\'s own identity');
  // `personal`, signed in: its user, the bot for one command, its user again.
  const user = ['u-personal-0', ...PERSONAL_BOT.slice(1)];
  assert.deepEqual(given(await run('personal', ['doc', 'get', 'x'])), user);
  assert.deepEqual(given(await run('personal', ['doc', 'create'], { CODA_FEISHU_IDENTITY: ' bot ' })), PERSONAL_BOT);
  assert.deepEqual(given(await run('personal', ['api', 'GET', '/x', '--as', 'bot'], { CODA_FEISHU_IDENTITY: 'user' })), PERSONAL_BOT);
  assert.deepEqual(given(await run('personal', ['doc', 'get', 'x'])), user);
  const wrong = await run('personal', ['doc', 'get', 'x'], { CODA_FEISHU_IDENTITY: 'app' });
  assert.equal(wrong.code, 1); assert.equal(wrong.seen, null); assert.match(wrong.stderr, /CODA_FEISHU_IDENTITY 只能写 user（用户）或 bot/);
  assert.equal((await run('personal', ['--help'], { CODA_FEISHU_IDENTITY: 'app' })).code, 0, 'what runs nothing of an account reads none of it');
});

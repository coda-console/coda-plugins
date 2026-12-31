// Leases of the Feishu logins across machines: the host's stream `lease` (lib/hub.mjs), who it answers and how, its renewals
// shared with this machine's own leases, the machines that route to it (lib/remote.mjs) and keep leases in memory, the records
// that say which machine hosts which account (scripts/accounts.mjs), and the App Secrets read by the script Coda runs
// (scripts/read-secrets.mjs). The machines are the in-memory `coda` of test/helpers/mock-coda.mjs, joined by `openStream`; Feishu
// is a fetch of the test's, time is the test's: no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMockCoda } from '../../helpers/mock-coda.mjs';
import { manifest, pluginEnv } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { configOf, recordKey } from '../../../plugins/feishu/lib/config.mjs';
import { accountRecord, accountRecords, resourceRecord } from '../../../plugins/feishu/lib/records.mjs';
import { generation } from '../../../plugins/feishu/lib/oauth.mjs';
import { FeishuHub, serveLease, spawnSecrets } from '../../../plugins/feishu/lib/hub.mjs';
import { FeishuRouter, REUSE_MS } from '../../../plugins/feishu/lib/remote.mjs';
import { readToken, tokenFile, writeToken } from '../../../plugins/feishu/lib/store.mjs';
import { KIND, MAX_BODY } from '../../../plugins/feishu/lib/wire.mjs';
import { FeishuRouter as LegacyRouter } from './legacy-0.2.1/remote.mjs';
import { resolveAccount } from '../../../plugins/feishu/lib/cli-runner.mjs';

const protocols = manifest('feishu').contributes.protocols;
const SECRET = 'app-secret-value', ACCESS = 'u-access-old', REFRESH = 'r-refresh-old', NEW_ACCESS = 'u-access-new', NEW_REFRESH = 'r-refresh-new';
const leaks = text => [SECRET, ACCESS, REFRESH, NEW_ACCESS, NEW_REFRESH].filter(secret => text.includes(secret));
const FEISHU = { plugin: 'feishu', machine: 'm-consumer' };
// What Feishu writes in a failure: never to be passed on.
const MARKER = 'UPSTREAM-MARKER-u-injected-token';
const TOKEN_URL = 'https://open.feishu.cn/open-apis/authen/v2/oauth/token';
const START = Date.parse('2030-01-01T00:00:00Z');
const HOST_SETTINGS = { 'feishu.host': true, 'feishu.accounts': { work: { appId: 'cli_a' }, half: { appId: 'cli_c' } } };

async function root(t) {
  const dir = await mkdtemp(join(tmpdir(), 'coda-feishu-hub-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const login = (alias, extra = {}) => ({ alias, appId: 'cli_a', baseUrl: 'https://open.feishu.cn', accessToken: ACCESS, refreshToken: REFRESH,
  expiresAt: START + 3600_000, refreshExpiresAt: null, scope: 'offline_access', user: { name: '张三' }, updatedAt: START, refreshFailure: null, session: `s-${alias}`, ...extra });
// Feishu's token endpoint: each renewal is counted and, until `release()`, held.
function feishu({ answer = { code: 0, access_token: NEW_ACCESS, refresh_token: NEW_REFRESH, expires_in: 7200 }, hold = false } = {}) {
  const calls = [];
  let release;
  const held = hold ? new Promise(resolve => { release = resolve; }) : null;
  const fetch = async (url, init) => {
    assert.equal(url, TOKEN_URL);
    calls.push(Object.fromEntries(new URLSearchParams(init.body)));
    await held;
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, calls, release: () => release?.() };
}

// A host: its hub over a state directory with these logins, its stream, and its records as scripts/accounts.mjs would give them
// (lib/records.mjs).
async function host(t, { settings = HOST_SETTINGS, logins = [login('work')], fetch = feishu().fetch, clock = { now: START }, secrets = { work: SECRET } } = {}) {
  const state = join(await root(t), 'state');
  for (const each of logins) writeToken(each, state);
  const mock = createMockCoda({ plugin: { id: 'feishu', state, protocols }, settings });
  const hub = new FeishuHub(mock.coda, { readSecrets: async () => secrets, fetch, now: () => clock.now });
  await hub.load(settings);
  const served = await serveLease(mock.coda, () => hub);
  t.after(() => { served.dispose(); mock.close(); });
  const records = await mock.coda.replace(KIND, accountRecords(configOf(settings, alias => secrets[alias] ?? null), state, clock.now));
  // The stream of the record of the account the body names (none there: a record the host does not hold), else of the first.
  const named = body => body && typeof body === 'object' ? body.account : undefined;
  const target = body => named(body) === undefined ? records[0] : records.find(entry => entry.spec.account === named(body)) ?? { id: 'no-such-record' };
  const post = (body, { caller = FEISHU, record = target(body) } = {}) => mock.stream({ kind: KIND, id: record.id }, 'lease',
    new Request('http://stream/', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), duplex: 'half' }), { caller });
  return { mock, hub, state, records, post, clock };
}
const json = async response => ({ status: response.status, cache: response.headers.get('cache-control'), text: await response.text() });

test('the host answers its stream only to the Feishu plugin of a machine, only while it hosts, with a lease that is never cached', async t => {
  const h = await host(t);
  for (const caller of [{ local: true }, { plugin: 'codex', machine: 'm' }, { ...FEISHU, friend: 'f' }, { ...FEISHU, role: 'client' }, { plugin: 'feishu' }]) {
    const answer = await json(await h.post({ account: 'work' }, { caller }));
    assert.equal(answer.status, 403); assert.equal(answer.cache, 'no-store'); assert.equal(JSON.parse(answer.text).error.code, 'forbidden');
  }
  const ok = await json(await h.post({ account: 'work' }));
  assert.equal(ok.status, 200); assert.equal(ok.cache, 'no-store');
  assert.deepEqual(JSON.parse(ok.text), { account: 'work', identity: 'user', accessToken: ACCESS, expiresAt: START + 3600_000, baseUrl: 'https://open.feishu.cn', appId: 'cli_a',
    appSecret: SECRET, userName: '张三', host: 'local' });
  // forceRefresh renews no token with more than five minutes left.
  assert.equal(JSON.parse((await json(await h.post({ account: 'work', forceRefresh: true }))).text).accessToken, ACCESS);
  // Not the host any more: the stream is still there and says so.
  await h.hub.load({ ...HOST_SETTINGS, 'feishu.host': false });
  const off = await json(await h.post({ account: 'work' }));
  assert.equal(off.status, 403); assert.equal(JSON.parse(off.text).error.code, 'not_host'); assert.deepEqual(leaks(off.text), []);
  assert.deepEqual(h.hub.secrets, {}, 'the secrets are dropped');
});

test('a body over the limit, not JSON or not a lease request is refused before anything is read of the logins', async t => {
  const h = await host(t);
  const big = await json(await h.post(JSON.stringify({ account: 'work', pad: 'x'.repeat(MAX_BODY) })));
  assert.equal(big.status, 413); assert.equal(JSON.parse(big.text).error.code, 'too_large'); assert.equal(big.cache, 'no-store');
  for (const body of ['not json', '"work"', '[]', { account: '' }, { account: 5 }, { account: 'x'.repeat(257) }, { account: 'work', forceRefresh: 'yes' }, { account: 'work', identity: 'app' }, { account: 'work', identity: null }]) {
    const answer = await json(await h.post(body));
    assert.equal(answer.status, 400, JSON.stringify(body)); assert.equal(JSON.parse(answer.text).error.code, 'invalid_input');
  }
});

test('an account not there, not configured, not signed in or whose renewal is refused for good is a 4xx that says nothing secret', async t => {
  const terminal = feishu({ answer: { code: 20064, msg: `revoked ${MARKER}`, error_description: MARKER } });
  const h = await host(t, { fetch: terminal.fetch, settings: { ...HOST_SETTINGS, 'feishu.accounts': { ...HOST_SETTINGS['feishu.accounts'], fresh: { appId: 'cli_f' }, old: { appId: 'cli_a' } } },
    secrets: { work: SECRET, fresh: SECRET, old: SECRET }, logins: [login('work'), login('old', { expiresAt: START + 60_000 })] });
  const cases = [['ghost', 404, 'no_account'], ['half', 409, 'not_configured'], ['fresh', 401, 'needs_sign_in'], ['old', 401, 'needs_sign_in']];
  for (const [account, status, code] of cases) {
    const answer = await json(await h.post({ account }));
    assert.equal(answer.status, status, account); assert.equal(answer.cache, 'no-store');
    const { error } = JSON.parse(answer.text);
    assert.equal(error.code, code, account); assert.match(error.message, /[一-鿿]/); assert.deepEqual(leaks(answer.text), [], account);
    assert.ok(!answer.text.includes(MARKER), 'nothing Feishu wrote is passed on');
  }
  assert.equal(JSON.parse((await json(await h.post({ account: 'old' }))).text).error.message, '飞书账号「old」的登录已失效：请到托管机的「设置 › 环境 › 飞书」重新登录');
  assert.equal(terminal.calls.length, 1);
  assert.equal(readToken('old', h.state).refreshFailure.generation, generation(REFRESH), 'the dead refresh_token is marked');
  // A renewal that failed for a while, or was refused, says so in fixed words too.
  for (const [answer, status] of [[{ error: 'server_error', error_description: MARKER }, 503], [{ code: 99991400, msg: MARKER }, 502]]) {
    const upstream = { fetch: async () => new Response(JSON.stringify(answer), { status: status === 503 ? 500 : 400 }) };
    const failing = await host(t, { fetch: upstream.fetch, logins: [login('work', { expiresAt: START + 60_000 })] });
    const said = await json(await failing.post({ account: 'work' }));
    assert.equal(said.status, status); assert.ok(!said.text.includes(MARKER)); assert.match(JSON.parse(said.text).error.message, /^飞书/);
  }
  // The secrets that could not be read are said so, not as a missing secret.
  const unread = await host(t);
  unread.hub.readSecrets = async () => { throw new Error(SECRET); };
  await unread.hub.load(HOST_SETTINGS);
  const answer = await json(await unread.post({ account: 'work' }));
  assert.equal(answer.status, 503); assert.equal(JSON.parse(answer.text).error.code, 'secrets_unreadable'); assert.deepEqual(leaks(answer.text), []);
});

test('a record\'s stream leases only its own account: another named in the body is refused, none named is the record\'s', async t => {
  const SIDE_SECRET = 'side-app-secret', SIDE_ACCESS = 'u-access-side';
  const h = await host(t, { settings: { 'feishu.host': true, 'feishu.accounts': { work: { appId: 'cli_a' }, side: { appId: 'cli_a' } } },
    secrets: { work: SECRET, side: SIDE_SECRET }, logins: [login('work'), login('side', { accessToken: SIDE_ACCESS })] });
  const [work, side] = ['work', 'side'].map(alias => h.records.find(entry => entry.spec.account === alias));
  const crossed = await json(await h.post({ account: 'side' }, { record: work }));
  assert.equal(crossed.status, 403); assert.equal(crossed.cache, 'no-store'); assert.equal(JSON.parse(crossed.text).error.code, 'account_mismatch');
  assert.ok(![SIDE_SECRET, SIDE_ACCESS, SECRET, ACCESS].some(secret => crossed.text.includes(secret)), 'neither account\'s credentials');
  const own = JSON.parse((await json(await h.post({}, { record: side }))).text);
  assert.deepEqual([own.account, own.accessToken, own.appSecret], ['side', SIDE_ACCESS, SIDE_SECRET]);
  assert.equal(JSON.parse((await json(await h.post({ account: 'work' }, { record: work }))).text).appSecret, SECRET);
  // A record the host does not hold, or of an account no longer in its settings: no lease.
  const stale = await json(await h.post({}, { record: { id: 'no-such-record' } }));
  assert.equal(stale.status, 404); assert.equal(JSON.parse(stale.text).error.code, 'no_account'); assert.deepEqual(leaks(stale.text), []);
  await h.hub.load({ 'feishu.host': true, 'feishu.accounts': { work: { appId: 'cli_a' } } });
  assert.equal((await json(await h.post({}, { record: side }))).status, 404);
});

test('the stream and this machine\'s own leases share one renewal per account', async t => {
  const upstream = feishu({ hold: true });
  const h = await host(t, { fetch: upstream.fetch, logins: [login('work', { expiresAt: START + 60_000 })] });
  const router = new FeishuRouter(h.mock.coda, { hub: h.hub, now: () => h.clock.now });
  const asked = [h.post({ account: 'work' }), router.lease('work'), h.post({ account: 'work' })];
  for (let i = 0; i < 50 && !upstream.calls.length; i++) await new Promise(resolve => setImmediate(resolve));
  upstream.release();
  const [first, local, third] = await Promise.all(asked);
  assert.equal(upstream.calls.length, 1, 'one renewal for all three');
  assert.equal(upstream.calls[0].refresh_token, REFRESH);
  for (const response of [first, third]) assert.equal((await response.json()).accessToken, NEW_ACCESS);
  assert.equal(local.accessToken, NEW_ACCESS);
  assert.equal(readToken('work', h.state).refreshToken, NEW_REFRESH);
});

// A machine of the space that sees these records, and these machines of `coda/machine@1` (`{ owner, offline }`); both arrays
// are returned and may be changed, as the space changes. `how[id]`: 'offline' makes the stream of that record unopenable.
function consumer(t, entries, { settings = {}, how = {}, clock = { now: START }, machines = [] } = {}) {
  const routes = new Map(), opened = [];
  const records = entries.map(({ host: h, alias = 'work', id = `${alias}-on-${h?.records[0].location ?? 'x'}`, location = 'mac-host', state = 'ready', owner = 'host-backend',
    session = `s-${alias}`, bot = false }) => {
    routes.set(id, h);
    return { kind: KIND, id, owner, location, ...(bot ? { labels: { identity: 'bot', user: state } } : {}), spec: { account: alias, appId: 'cli_a', site: 'https://open.feishu.cn', state, userName: '张三', sessionVersion: session } };
  });
  const machineRecords = machines.map(({ owner, offline }) => ({ id: `machine-${owner}`, owner, spec: { name: owner }, status: { offline } }));
  const mock = createMockCoda({ plugin: { id: 'feishu', state: null, protocols }, settings,
    openStream: async (ref, name, { method, headers, body, signal } = {}) => {
      opened.push([ref.id, name, JSON.parse(body)]);
      if (how[ref.id] === 'offline') throw Object.assign(new Error('machine offline'), { code: 'peer_offline' });
      const h = routes.get(ref.id);
      return h.mock.stream({ kind: KIND, id: h.records.find(r => r.spec.account === JSON.parse(body).account)?.id ?? h.records[0].id }, name,
        new Request('http://stream/', { method, headers, body, signal, duplex: 'half' }), { caller: FEISHU });
    } });
  mock.coda.list = async kind => structuredClone(kind === KIND ? records : kind === 'coda/machine@1' ? machineRecords : []);
  t.after(() => mock.close());
  const router = new FeishuRouter(mock.coda, { defaultAccount: () => settings['feishu.account'] ?? '', now: () => clock.now });
  return { mock, router, opened, clock, records, machines: machineRecords };
}

test('a machine routes to the one host of the account asked for, else of its own default, else of the only signed-in one', async t => {
  const h = await host(t, { settings: { ...HOST_SETTINGS, 'feishu.accounts': { work: { appId: 'cli_a' }, side: { appId: 'cli_a' } } }, secrets: { work: SECRET, side: SECRET },
    logins: [login('work'), login('side', { user: { name: '李四' } })] });
  // Only one signed in: it is taken.
  const one = consumer(t, [{ host: h, alias: 'work' }, { host: h, alias: 'side', state: 'signed_out', id: 'side-rec' }]);
  const lease = await one.router.lease();
  assert.equal(lease.account, 'work'); assert.equal(lease.appSecret, SECRET); assert.equal(lease.host, 'local');
  assert.deepEqual(one.opened.map(([, name, body]) => [name, body]), [['lease', { account: 'work', identity: 'default' }]]);
  // Two signed in and none named: said, with the aliases.
  const two = consumer(t, [{ host: h, alias: 'work' }, { host: h, alias: 'side', id: 'side-rec' }]);
  await assert.rejects(two.router.lease(), error => error.code === 'ambiguous_account' && /work/.test(error.message) && /side/.test(error.message) && /feishu\.account/.test(error.message));
  assert.equal((await two.router.lease('side')).userName, '李四');
  const byDefault = consumer(t, [{ host: h, alias: 'work' }, { host: h, alias: 'side', id: 'side-rec' }], { settings: { 'feishu.account': 'side' } });
  assert.equal((await byDefault.router.lease()).account, 'side');
  assert.equal((await byDefault.router.lease(' work ')).account, 'work', 'the account asked for comes before the default');
  // None at all, none signed in, or not the one asked for.
  await assert.rejects(consumer(t, []).router.lease(), error => error.code === 'no_account' && /托管飞书登录/.test(error.message));
  await assert.rejects(consumer(t, [{ host: h, state: 'signed_out' }]).router.lease(), error => error.code === 'no_account' && /都还不能用/.test(error.message));
  await assert.rejects(one.router.lease('ghost'), error => error.code === 'no_account' && /ghost/.test(error.message) && /work/.test(error.message));
});

test('a directory that resolves feishu.account to none takes the only ready account of the space, never its machine\'s default', async t => {
  const h = await host(t, { settings: { ...HOST_SETTINGS, 'feishu.accounts': { work: { appId: 'cli_a' }, personal: { appId: 'cli_a' } } },
    secrets: { work: SECRET, personal: SECRET }, logins: [login('work'), login('personal', { user: { name: '李四' } })] });
  const both = consumer(t, [{ host: h, alias: 'work' }, { host: h, alias: 'personal', id: 'personal-rec' }], { settings: { 'feishu.account': 'work' } });
  await assert.rejects(both.router.lease(''), error => error.code === 'ambiguous_account' && /personal/.test(error.message) && /work/.test(error.message));
  await assert.rejects(both.router.status(''), { code: 'ambiguous_account' });
  // Settings Coda resolved for the directory that name no account at all are the same.
  await assert.rejects(both.router.lease(resolveAccount({ CODA_PLUGIN_SETTINGS: '{}' })), { code: 'ambiguous_account' });
  assert.equal((await both.router.lease()).account, 'work', 'nothing asked for: the machine\'s default');
  const one = consumer(t, [{ host: h, alias: 'work', state: 'signed_out' }, { host: h, alias: 'personal', id: 'personal-rec' }], { settings: { 'feishu.account': 'work' } });
  assert.equal((await one.router.lease('')).account, 'personal');
  assert.equal((await one.router.status('')).account, 'personal');
});

test('two machines hosting one account is refused naming both, and a host that cannot be reached is said with no other login', async t => {
  const h = await host(t);
  const both = consumer(t, [{ host: h, location: 'mac-a', id: 'a' }, { host: h, location: 'mac-b', id: 'b', owner: 'other-backend' }]);
  await assert.rejects(both.router.lease('work'), error => error.code === 'conflict' && /mac-a/.test(error.message) && /mac-b/.test(error.message));
  await assert.rejects(both.router.status('work'), { code: 'conflict' });
  assert.deepEqual(both.opened, [], 'nothing is asked of either');
  const away = consumer(t, [{ host: h, location: 'mac-away', id: 'away' }], { how: { away: 'offline' } });
  await assert.rejects(away.router.lease(), error => error.code === 'unreachable' && /mac-away/.test(error.message) && /暂时连不上/.test(error.message));
  const status = await away.router.status();
  assert.deepEqual({ ...status, error: status.error.code }, { account: 'work', address: 'coda://feishu-1account-21/away', host: 'mac-away', local: false, site: 'https://open.feishu.cn', state: 'ready', identity: 'user', userName: '张三',
    online: false, error: 'unreachable' });
  // What the host refused comes back in its words, nothing secret in them.
  const refusing = consumer(t, [{ host: await host(t, { logins: [] }) }]);
  await assert.rejects(refusing.router.lease(), error => error.code === 'needs_sign_in' && !leaks(error.message).length);
});

test('a lease is kept in memory and used again while it has more than two minutes left, then renewed; a change forgets it', async t => {
  const h = await host(t, { logins: [login('work', { expiresAt: START + 10 * 60_000 })] });
  const c = consumer(t, [{ host: h }]);
  const first = await c.router.lease();
  assert.equal(first.expiresAt, START + 10 * 60_000);
  c.clock.now = START + 10 * 60_000 - REUSE_MS - 1;
  assert.equal(await c.router.lease(), first);
  assert.equal(c.opened.length, 1, 'used again, not asked for');
  const status = await c.router.status();
  assert.equal(status.online, true); assert.equal(status.expiresAt, first.expiresAt); assert.deepEqual(leaks(JSON.stringify(status)), []);
  assert.equal(c.opened.length, 1);
  c.clock.now = START + 10 * 60_000 - REUSE_MS;
  await c.router.lease();
  assert.equal(c.opened.length, 2, 'two minutes left: asked again');
  c.router.clear();
  await c.router.lease();
  assert.equal(c.opened.length, 3, 'forgotten on a change');
  // A lease asked for meanwhile is not kept past a change.
  const pending = c.router.lease('work');
  c.router.clear();
  await pending;
  assert.equal(c.router.cache.size, 0);
});

test('a lease kept is dropped as soon as the record says the account signed out, and not used for another sign-in of the same alias', async t => {
  const h = await host(t);
  const c = consumer(t, [{ host: h }]);
  assert.equal((await c.router.lease()).accessToken, ACCESS);
  c.records[0].spec.state = 'signed_out'; c.records[0].spec.sessionVersion = '';
  await assert.rejects(c.router.lease(), { code: 'no_account' });
  await assert.rejects(c.router.lease('work'), error => error.code === 'not_ready' && /还没有登录或已退出/.test(error.message) && /mac-host/.test(error.message));
  assert.equal(c.router.cache.size, 0, 'the lease kept is gone');
  const status = await c.router.status('work');
  assert.equal(status.online, false); assert.equal(status.error.code, 'not_ready'); assert.equal(status.expiresAt, undefined);
  assert.deepEqual(leaks(JSON.stringify(status)), []);
  assert.equal(c.opened.length, 1, 'the host was not asked again');
  // Signed in again under the same alias and app: a new sign-in, asked of the host again, never the old lease.
  writeToken(login('work', { accessToken: NEW_ACCESS, session: 's-again' }), h.state);
  c.records[0].spec.state = 'ready'; c.records[0].spec.sessionVersion = 's-again';
  assert.equal((await c.router.lease()).accessToken, NEW_ACCESS);
  assert.equal(c.opened.length, 2);
  const before = await c.router.lease();
  writeToken(login('work', { accessToken: 'u-access-third', session: 's-third' }), h.state);
  c.records[0].spec.sessionVersion = 's-third';
  const after = await c.router.lease();
  assert.notEqual(after, before); assert.equal(after.accessToken, 'u-access-third'); assert.equal(c.opened.length, 3);
});

test('a lease kept is not used once the host\'s record says the App Secret changed: the next one has the new secret', async t => {
  const ROTATED = 'app-secret-rotated';
  const h = await host(t);
  const c = consumer(t, [{ host: h }]);
  c.records[0].spec.secretVersion = h.records[0].spec.secretVersion;
  assert.equal((await c.router.lease()).appSecret, SECRET);
  // Rotated on the host, same alias, App ID and sign-in: its records say so (as scripts/accounts.mjs would write them).
  h.hub.readSecrets = async () => ({ work: ROTATED });
  await h.hub.load(HOST_SETTINGS);
  const rotated = accountRecord(configOf(HOST_SETTINGS, () => ROTATED).accounts[0], h.state, START).spec;
  assert.equal(rotated.sessionVersion, c.records[0].spec.sessionVersion);
  assert.notEqual(rotated.secretVersion, c.records[0].spec.secretVersion);
  assert.match(rotated.secretVersion, /^[0-9a-f]{12}$/);
  c.records[0].spec.secretVersion = rotated.secretVersion;
  const second = await c.router.lease();
  assert.equal(second.appSecret, ROTATED);
  assert.equal(c.opened.length, 2, 'asked of the host again');
});

test('the records of offline machines are left out: an old host away is no conflict, nor blocks the only online account', async t => {
  const fresh = await host(t);
  // The old host of `work` is offline; the new one is not: no conflict, and the new one is used.
  const moved = consumer(t, [{ host: fresh, location: 'mac-old', id: 'old', owner: 'old-backend' }, { host: fresh, location: 'mac-new', id: 'new', owner: 'new-backend' }],
    { machines: [{ owner: 'old-backend', offline: true }, { owner: 'new-backend', offline: false }] });
  assert.equal((await moved.router.lease('work')).account, 'work');
  assert.equal((await moved.router.lease()).account, 'work');
  assert.deepEqual([...new Set(moved.opened.map(([id]) => id))], ['new']);
  assert.equal((await moved.router.status('work')).host, 'mac-new');
  // A ready account only an offline machine hosts does not make the online one ambiguous.
  const other = consumer(t, [{ host: fresh, alias: 'side', location: 'mac-old', id: 'side', owner: 'old-backend' }, { host: fresh, location: 'mac-new', id: 'new', owner: 'new-backend' }],
    { machines: [{ owner: 'old-backend', offline: true }] });
  assert.equal((await other.router.lease()).account, 'work');
  // Asked for by name, it is said to be offline.
  await assert.rejects(other.router.lease('side'), error => error.code === 'host_offline' && /side/.test(error.message) && /mac-old/.test(error.message) && /离线/.test(error.message));
  assert.deepEqual([...new Set(other.opened.map(([id]) => id))], ['new']);
  // Back online, both count again.
  other.machines[0].status.offline = false;
  await assert.rejects(other.router.lease(), { code: 'ambiguous_account' });
});

test('a renewal refused for good rewrites the host\'s records at once, so that leases go to the account still signed in', async t => {
  const terminal = feishu({ answer: { code: 20073, msg: 'used' } });
  const h = await host(t, { fetch: terminal.fetch, settings: { 'feishu.host': true, 'feishu.accounts': { alpha: { appId: 'cli_a' }, beta: { appId: 'cli_a' } } },
    secrets: { alpha: SECRET, beta: SECRET }, logins: [login('alpha', { expiresAt: START + 60_000 }), login('beta', { user: { name: '李四' } })] });
  const states = async () => Object.fromEntries((await h.mock.coda.list(KIND, { scope: 'local' })).map(entry => [entry.spec.account, entry.spec.state]));
  assert.deepEqual(await states(), { alpha: 'ready', beta: 'ready' });
  const router = new FeishuRouter(h.mock.coda, { hub: h.hub, now: () => START });
  await assert.rejects(router.lease(), { code: 'ambiguous_account' });
  await assert.rejects(router.lease('alpha'), error => error.code === 'needs_sign_in' && /登录已失效/.test(error.message));
  assert.deepEqual(await states(), { alpha: 'needs_sign_in', beta: 'ready' }, 'no waiting for the records command');
  const lease = await router.lease();
  assert.equal(lease.account, 'beta'); assert.equal(lease.userName, '李四');
  assert.equal(terminal.calls.length, 1);
});

test('a lease kept is forgotten when no account is named too, as soon as the records say it signed out', async t => {
  const h = await host(t);
  const c = consumer(t, [{ host: h }]);
  assert.equal((await c.router.lease()).accessToken, ACCESS);
  assert.equal(c.router.cache.size, 1);
  c.records[0].spec.state = 'signed_out'; c.records[0].spec.sessionVersion = '';
  await assert.rejects(c.router.lease(), { code: 'no_account' });
  assert.equal(c.router.cache.size, 0, 'forgotten by the routing itself');
  await assert.rejects(c.router.status(), { code: 'no_account' });
  // Ready again with the same sign-in: asked of the host, not taken from memory.
  c.records[0].spec.state = 'ready'; c.records[0].spec.sessionVersion = 's-work';
  await c.router.lease();
  assert.equal(c.opened.length, 2);
  // Gone from the online records (its host went offline): forgotten too.
  c.machines.push({ id: 'machine-host-backend', owner: 'host-backend', spec: {}, status: { offline: true } });
  await assert.rejects(c.router.status(), { code: 'no_account' });
  assert.equal(c.router.cache.size, 0);
});

// The host's `coda/resource@1` record of an account, as its hub last wrote it.
const resourceOf = async (h, alias) => (await h.mock.coda.list('coda/resource@1', { scope: 'local' })).find(entry => entry.spec.type === recordKey(alias))?.spec;

test('a renewal rewrites the account\'s records at once: the resources page shows the new expiry, or that it needs signing in again', async t => {
  const h = await host(t, { logins: [login('work', { expiresAt: START + 60_000 })] });
  assert.equal(await resourceOf(h, 'work'), undefined);
  const lease = await h.hub.lease('work');
  assert.equal(lease.expiresAt, START + 7200_000);
  const renewed = await resourceOf(h, 'work');
  assert.deepEqual(renewed.resources[0].values[2], { label: '访问令牌', value: '有效', time: new Date(START + 7200_000).toISOString() });
  assert.equal(renewed.resources[0].error, undefined);
  assert.equal((await h.mock.coda.list(KIND, { scope: 'local' }))[0].spec.state, 'ready');
  assert.deepEqual(leaks(JSON.stringify(renewed)), []);
  // Refused for good (20073): both records say so before the lease fails.
  const dead = await host(t, { fetch: feishu({ answer: { code: 20073, msg: 'used' } }).fetch, logins: [login('work', { expiresAt: START + 60_000 })] });
  await assert.rejects(dead.hub.lease('work'), { code: 'needs_sign_in' });
  const [row] = (await resourceOf(dead, 'work')).resources;
  assert.equal(row.error, '登录已失效，请重新登录'); assert.equal(row.values.at(-1).value, '已失效');
  assert.equal((await dead.mock.coda.list(KIND, { scope: 'local' }))[0].spec.state, 'needs_sign_in');
});

test('an account with no refresh_token and five minutes or less left needs signing in everywhere, and the routing takes the other', async t => {
  const settings = { 'feishu.host': true, 'feishu.accounts': { alpha: { appId: 'cli_a' }, beta: { appId: 'cli_a' } } };
  const h = await host(t, { settings, secrets: { alpha: SECRET, beta: SECRET },
    logins: [login('alpha', { refreshToken: null, expiresAt: START + 4 * 60_000 }), login('beta', { user: { name: '李四' } })] });
  assert.deepEqual(h.records.map(entry => [entry.spec.account, entry.spec.state]), [['alpha', 'needs_sign_in'], ['beta', 'ready']]);
  const router = new FeishuRouter(h.mock.coda, { hub: h.hub, now: () => START });
  assert.equal((await router.lease()).account, 'beta');
  await assert.rejects(router.lease('alpha'), { code: 'not_ready' });
  await assert.rejects(h.hub.lease('alpha'), error => error.code === 'needs_sign_in' && /不能续期/.test(error.message));
  const [row] = resourceRecord(configOf(settings, () => SECRET).accounts[0], h.state, START).spec.resources;
  assert.equal(row.values[2].value, '已过期，需重新登录'); assert.match(row.error, /重新登录/);
});

test('an account with no refresh_token is left out of the routing and its lease kept is not used once its record\'s usableUntil passes', async t => {
  const settings = { 'feishu.host': true, 'feishu.accounts': { alpha: { appId: 'cli_a' }, beta: { appId: 'cli_a' } } };
  const h = await host(t, { settings, secrets: { alpha: SECRET, beta: SECRET },
    logins: [login('alpha', { refreshToken: null, expiresAt: START + 6 * 60_000 }), login('beta', { user: { name: '李四' } })] });
  const alpha = h.records.find(entry => entry.spec.account === 'alpha').spec;
  assert.deepEqual([alpha.state, alpha.usableUntil], ['ready', START + 60_000]);
  assert.equal(h.records.find(entry => entry.spec.account === 'beta').spec.usableUntil, undefined, 'renewable: no end said');
  const router = new FeishuRouter(h.mock.coda, { hub: h.hub, now: () => h.clock.now });
  assert.equal((await router.lease('alpha')).account, 'alpha');
  await assert.rejects(router.lease(), { code: 'ambiguous_account' });
  // Two minutes on, four left: the records, not yet written again, say ready; alpha is no longer taken nor its lease used.
  h.clock.now = START + 2 * 60_000;
  assert.equal((await router.lease()).account, 'beta');
  assert.equal(router.cache.has('alpha'), false);
  await assert.rejects(router.lease('alpha'), error => error.code === 'not_ready' && /重新登录/.test(error.message));
  assert.equal((await router.status('alpha')).state, 'needs_sign_in');
});

test('a records write after another is awaited is not made once the account is gone from the settings or this is no longer the host', async t => {
  for (const later of [{ ...HOST_SETTINGS, 'feishu.accounts': { half: { appId: 'cli_c' } } }, { ...HOST_SETTINGS, 'feishu.host': false }]) {
    const h = await host(t, { logins: [login('work', { expiresAt: START + 60_000 })] });
    const put = h.mock.coda.put, kinds = [];
    let release;
    const held = new Promise(resolve => { release = resolve; });
    h.mock.coda.put = async (ref, value) => { kinds.push(ref.kind); if (kinds.length === 1) await held; return put(ref, value); };
    const leasing = h.hub.lease('work');
    for (let i = 0; i < 50 && !kinds.length; i++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(kinds, [KIND]);
    h.hub.load(later);
    release();
    await leasing;
    assert.deepEqual(kinds, [KIND], 'no coda/resource@1 written');
    assert.equal(await resourceOf(h, 'work'), undefined);
  }
});

test('a renewal refused for good rewrites only that account\'s record, whatever another account\'s broken login file', async t => {
  const terminal = feishu({ answer: { code: 20064, msg: 'revoked' } });
  const settings = { 'feishu.host': true, 'feishu.accounts': { alpha: { appId: 'cli_a' }, beta: { appId: 'cli_a' }, gamma: { appId: 'cli_a' } } };
  const h = await host(t, { fetch: terminal.fetch, settings, secrets: { alpha: SECRET, beta: SECRET, gamma: SECRET },
    logins: [login('alpha', { expiresAt: START + 60_000 }), login('beta', { user: { name: '李四' } }), login('gamma')] });
  // gamma's login file breaks: the records, built again, say only gamma needs signing in.
  await writeFile(tokenFile('gamma', h.state), 'not json');
  await h.mock.coda.replace(KIND, accountRecords(configOf(settings, () => SECRET), h.state, START));
  const states = async () => Object.fromEntries((await h.mock.coda.list(KIND, { scope: 'local' })).map(entry => [entry.spec.account, entry.spec.state]));
  assert.deepEqual(await states(), { alpha: 'ready', beta: 'ready', gamma: 'needs_sign_in' });
  const router = new FeishuRouter(h.mock.coda, { hub: h.hub, now: () => START });
  await assert.rejects(router.lease('alpha'), { code: 'needs_sign_in' });
  assert.deepEqual(await states(), { alpha: 'needs_sign_in', beta: 'ready', gamma: 'needs_sign_in' });
  assert.equal((await router.lease()).account, 'beta');
  assert.equal(terminal.calls.length, 1);
});

test('a record of this machine is leased by its own hub, with no stream', async t => {
  const h = await host(t);
  const opened = [];
  h.mock.coda.openStream = async () => { opened.push(1); throw new Error('no'); };
  const router = new FeishuRouter(h.mock.coda, { hub: h.hub, now: () => START });
  assert.equal((await router.lease('work')).accessToken, ACCESS);
  assert.deepEqual(opened, []);
  await h.hub.load({ ...HOST_SETTINGS, 'feishu.host': false });
  router.clear();
  await assert.rejects(router.lease('work'), { code: 'not_host' });
});

test('the host\'s records say alias, App ID, site, state and user, and nothing secret; elsewhere there are none', async t => {
  const dir = await root(t), state = join(dir, 'state'), secretFile = join(dir, 'secret');
  await writeFile(secretFile, SECRET);
  const accounts = { work: { appId: 'cli_a' }, lark: { appId: 'cli_b', baseUrl: 'https://open.larksuite.com' }, half: { appId: 'cli_c' }, dead: { appId: 'cli_a' }, moved: { appId: 'cli_z' },
    broken: { appId: 'cli_a' } };
  const secrets = Object.fromEntries(['work', 'lark', 'dead', 'moved', 'broken'].map(alias => [alias, { appSecret: secretFile }]));
  writeToken(login('work'), state);
  // Its refresh_token marked dead as a renewal does it: with five minutes or less left of its token.
  writeToken(login('dead', { expiresAt: Date.now() + 60_000, refreshFailure: { code: 20064, message: 'x', at: 1, generation: generation(REFRESH) } }), state);
  writeToken(login('moved'), state);
  writeToken(login('broken'), state);
  await writeFile(tokenFile('broken', state), 'not json');
  const run = settings => spawnSync(process.execPath, [join(pluginDir('feishu'), 'scripts/accounts.mjs')], { encoding: 'utf8',
    env: pluginEnv('feishu', { CODA_PLUGIN_STATE: state, CODA_PLUGIN_SETTINGS: JSON.stringify(settings), CODA_PLUGIN_SECRETS: JSON.stringify({ 'feishu.accounts': secrets }) }) });
  const ran = run({ 'feishu.host': true, 'feishu.accounts': accounts });
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(leaks(ran.stdout), []);
  const records = JSON.parse(ran.stdout);
  // The App Secret's version: a short hash, the same for the same secret, '' with none; never the secret.
  const versions = Object.fromEntries(records.map(({ spec }) => [spec.account, spec.secretVersion]));
  assert.equal(versions.half, '');
  for (const alias of ['work', 'lark', 'dead', 'moved', 'broken']) assert.match(versions[alias], /^[0-9a-f]{12}$/, alias);
  assert.equal(new Set(Object.values(versions)).size, 6, 'apart by alias and app');
  assert.equal(versions.work, accountRecord(configOf({ 'feishu.accounts': { work: { appId: 'cli_a' } } }, () => SECRET).accounts[0], state).spec.secretVersion,
    'the hub (from its memory) and the command (from the secrets\' files) say the same');
  assert.deepEqual(records.map(({ key, spec }) => [key, spec.account, spec.appId, spec.site, spec.state, spec.userName, spec.sessionVersion]), [
    [recordKey('work'), 'work', 'cli_a', 'https://open.feishu.cn', 'ready', '张三', 's-work'],
    [recordKey('lark'), 'lark', 'cli_b', 'https://open.larksuite.com', 'signed_out', '', ''],
    [recordKey('half'), 'half', 'cli_c', 'https://open.feishu.cn', 'unconfigured', '', ''],
    [recordKey('dead'), 'dead', 'cli_a', 'https://open.feishu.cn', 'needs_sign_in', '张三', 's-dead'],
    [recordKey('moved'), 'moved', 'cli_z', 'https://open.feishu.cn', 'needs_sign_in', '张三', 's-moved'],
    [recordKey('broken'), 'broken', 'cli_a', 'https://open.feishu.cn', 'needs_sign_in', '', ''],
  ]);
  // Each is a record of the protocol as the manifest defines it.
  const mock = createMockCoda({ plugin: { id: 'feishu', protocols } });
  await mock.coda.replace(KIND, records);
  assert.deepEqual(JSON.parse(run({ 'feishu.accounts': accounts }).stdout), []);
});

test('the App Secrets are read by the script Coda runs with the plugin\'s secrets, and only they are printed', async t => {
  const dir = await root(t), file = join(dir, 'secret');
  await writeFile(file, `${SECRET}\n`);
  const env = pluginEnv('feishu', { CODA_PLUGIN_SETTINGS: JSON.stringify(HOST_SETTINGS), CODA_PLUGIN_SECRETS: JSON.stringify({ 'feishu.accounts': { work: { appSecret: file } } }) });
  // What `coda.spawn` gives: the plugin's processes' environment, the process's streams and how it ended.
  const spawned = [];
  const coda = { spawn: async (command, args) => {
    spawned.push([command, args]);
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    return { stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, exited: new Promise(resolve => child.on('close', code => resolve({ code, signal: null }))) };
  } };
  assert.deepEqual(await spawnSecrets(coda), { work: SECRET });
  assert.equal(spawned[0][0], process.execPath);
  assert.match(spawned[0][1][0], /scripts\/read-secrets\.mjs$/);
  // An unreadable one fails without saying it.
  const failing = { spawn: async () => ({ stdin: null, stdout: null, stderr: null, exited: Promise.resolve({ code: 1, signal: null }) }) };
  await assert.rejects(spawnSecrets(failing), error => !leaks(error.message).length);
});

const ID_A = '0a1b2c3d-1111-4222-8333-444455556666', ID_B = '9f8e7d6c-5555-4444-8333-222211110000';
const addressOf = id => `coda://feishu-1account-21/${id}`;

test('a record address routes to exactly that record (any case), whichever other machine hosts an account of the same alias', async t => {
  const h = await host(t);
  const c = consumer(t, [{ host: h, location: 'mac-a', id: ID_A, owner: 'a-backend' }, { host: h, location: 'mac-b', id: ID_B, owner: 'b-backend' }]);
  await assert.rejects(c.router.lease('work'), { code: 'conflict' });
  const lease = await c.router.lease(addressOf(ID_B.toUpperCase()));
  assert.equal(lease.account, 'work'); assert.equal(lease.appSecret, SECRET);
  assert.deepEqual(c.opened.map(([id]) => id), [ID_B]);
  // Each record has its own lease kept, and a record that goes away or changes drops only its own.
  await c.router.lease(addressOf(ID_A));
  assert.deepEqual([...c.router.cache.keys()].sort(), [ID_A, ID_B].sort());
  assert.equal(await c.router.lease(addressOf(ID_B)), lease);
  assert.equal(c.opened.length, 2, 'the second asked for again from the cache');
  c.records[0].spec.sessionVersion = 'signed-in-again';
  await c.router.lease(addressOf(ID_B));
  assert.deepEqual([...c.router.cache.keys()], [ID_B], 'the record signed in again is forgotten, the other kept');
  // Status by address is no conflict either, and says which host it is.
  const status = await c.router.status(addressOf(ID_A));
  assert.equal(status.online, true); assert.equal(status.host, 'mac-a'); assert.equal(status.account, 'work');
  assert.equal(c.opened.length, 3);
});

test('a record address of an offline host, of no record, or not a record address of this plugin is said clearly and never taken for an alias', async t => {
  const h = await host(t);
  const c = consumer(t, [{ host: h, alias: 'work', location: 'mac-old', id: ID_A, owner: 'old-backend' }, { host: h, location: 'mac-new', id: ID_B, owner: 'new-backend' }],
    { machines: [{ owner: 'old-backend', offline: true }] });
  await assert.rejects(c.router.lease(addressOf(ID_A)), error => error.code === 'host_offline' && /work/.test(error.message) && /mac-old/.test(error.message));
  await assert.rejects(c.router.status(addressOf(ID_A)), { code: 'host_offline' });
  await assert.rejects(c.router.lease(addressOf('11111111-2222-4333-8444-555555555555')),
    error => error.code === 'no_account' && /feishu\.account/.test(error.message) && /work/.test(error.message));
  for (const bad of [`${addressOf(ID_B)}?x=1`, `${addressOf(ID_B)}#f`, `${addressOf(ID_B)}/more`, `coda://other-1kind-1/${ID_B}`, 'coda://feishu-1account-21/work', 'coda://', 'CODA://OTHER-1KIND-1/work'])
    await assert.rejects(c.router.lease(bad), error => error.code === 'bad_account' && /feishu\.account/.test(error.message), bad);
  assert.deepEqual(c.opened, []);
  assert.equal((await c.router.lease(addressOf(ID_B))).account, 'work');
  assert.deepEqual(c.opened.map(([id]) => id), [ID_B]);
  assert.equal((await c.router.status(addressOf(ID_B).toUpperCase())).host, 'mac-new', 'the scheme and the kind in any case');
});

test('the account\'s object address routes to the listed record it names, exact and with no parameters, and what is written stays the older address', async t => {
  const h = await host(t), objectOf = id => `coda://coda-console.feishu/account/${id}`;
  const c = consumer(t, [{ host: h, location: 'mac-a', id: ID_A, owner: 'a-backend' }, { host: h, location: 'mac-b', id: ID_B, owner: 'b-backend' }]);
  assert.equal((await c.router.lease(objectOf(ID_B))).account, 'work');
  assert.deepEqual(c.opened.map(([id]) => id), [ID_B]);
  assert.equal((await c.router.status(objectOf(ID_A))).address, addressOf(ID_A));
  await assert.rejects(c.router.lease(objectOf('11111111-2222-4333-8444-555555555555')), { code: 'no_account' });
  for (const bad of [`${objectOf(ID_B)}?x=1`, `${objectOf(ID_B)}#f`, `${objectOf(ID_B)}/more`, objectOf(ID_B.toUpperCase()), objectOf('work'), `coda://coda-console.feishu/host/${ID_B}`, `coda://alice.feishu/account/${ID_B}`,
    `coda://coda.agent/instance/${ID_B}`])
    await assert.rejects(c.router.lease(bad), { code: 'bad_account' }, bad);
});

test('no account asked for with two ready records of one alias on two machines is ambiguous, and with one ready it is that record', async t => {
  const h = await host(t);
  const two = consumer(t, [{ host: h, location: 'mac-a', id: ID_A, owner: 'a-backend' }, { host: h, location: 'mac-b', id: ID_B, owner: 'b-backend' }]);
  await assert.rejects(two.router.lease(''), error => error.code === 'ambiguous_account' && /mac-a/.test(error.message) && /mac-b/.test(error.message) && /点选/.test(error.message));
  await assert.rejects(two.router.status(), { code: 'ambiguous_account' });
  const one = consumer(t, [{ host: h, location: 'mac-a', id: ID_A, owner: 'a-backend' }, { host: h, location: 'mac-b', id: ID_B, owner: 'b-backend', state: 'signed_out' }]);
  assert.equal((await one.router.lease('')).account, 'work');
  assert.deepEqual(one.opened.map(([id]) => id), [ID_A]);
  // An alias, as an old setting or CODA_FEISHU_ACCOUNT leaves it, still works as before, and the default setting may be an address.
  const alias = consumer(t, [{ host: h, location: 'mac-a', id: ID_A, owner: 'a-backend' }], { settings: { 'feishu.account': addressOf(ID_A) } });
  assert.equal((await alias.router.lease('work')).account, 'work');
  assert.equal((await alias.router.lease()).account, 'work');
  assert.equal(resolveAccount({ CODA_FEISHU_ACCOUNT: ` ${addressOf(ID_A)} ` }), addressOf(ID_A));
});

const BOT_HOST = { 'feishu.host': true, 'feishu.accounts': { work: { appId: 'cli_a', identity: 'bot', ownerEmail: 'me@example.com' } } };
const botAnswer = { account: 'work', identity: 'bot', baseUrl: 'https://open.feishu.cn', appId: 'cli_a', appSecret: SECRET, ownerEmail: 'me@example.com', userName: '', host: 'local' };

test('the host leases a bot whoever signed in, a user asked for only when one did, and tells an older plugin to update', async t => {
  const upstream = feishu(), h = await host(t, { settings: BOT_HOST, logins: [], fetch: upstream.fetch });
  for (const identity of ['default', 'bot']) assert.deepEqual(JSON.parse((await json(await h.post({ account: 'work', identity }))).text), botAnswer, identity);
  assert.equal(JSON.parse((await json(await h.post({ account: 'work', identity: 'user' }))).text).error.code, 'needs_sign_in');
  // An older version says no identity and takes only a user's lease: it shows the words of the refusal.
  const old = await json(await h.post({ account: 'work' }));
  assert.equal(old.status, 409); assert.match(JSON.parse(old.text).error.message, /「work」默认用机器人身份.*请更新这台机器的飞书插件/); assert.deepEqual(leaks(old.text), []);
  // Signed in too: the user when asked for, the bot otherwise; without its App Secret, neither.
  const both = await host(t, { settings: BOT_HOST });
  assert.equal(JSON.parse((await json(await both.post({ account: 'work', identity: 'user' }))).text).accessToken, ACCESS);
  assert.deepEqual(JSON.parse((await json(await both.post({ account: 'work', identity: 'default' }))).text), botAnswer);
  const half = await host(t, { settings: BOT_HOST, secrets: {}, logins: [] });
  assert.equal(JSON.parse((await json(await half.post({ account: 'work', identity: 'bot' }))).text).error.code, 'not_configured');
  // An account that runs as its user answers an older version as before.
  assert.equal(JSON.parse((await json(await (await host(t)).post({ account: 'work' }))).text).accessToken, ACCESS);
  assert.equal(upstream.calls.length, 0);
});

test('the record of an account that runs as its bot is never ready, says the bot and its user\'s state by labels and has no field an older plugin does not know, and changes version with the identity', async t => {
  const h = await host(t, { logins: [login('work', { refreshToken: null })] });
  const known = ['account', 'appId', 'secretVersion', 'sessionVersion', 'site', 'state', 'usableUntil', 'userName'];
  const [user] = configOf(HOST_SETTINGS, () => SECRET).accounts, [bot] = configOf(BOT_HOST, () => SECRET).accounts;
  const { spec: asUser, labels: none } = accountRecord(user, h.state, START), { spec: asBot, labels } = accountRecord(bot, h.state, START);
  assert.deepEqual([none, labels], [undefined, { identity: 'bot', user: 'ready' }]);
  assert.deepEqual(Object.keys(asUser).sort(), known);
  assert.deepEqual(Object.keys(asBot).filter(name => !known.includes(name)), []);
  assert.deepEqual([asBot.state, asBot.userName, asBot.sessionVersion, asBot.usableUntil], ['signed_out', '机器人（应用身份，需飞书插件 0.3.0 或更高）', 's-work', asUser.usableUntil]);
  assert.notEqual(asBot.secretVersion, asUser.secretVersion, 'a lease kept of the user is forgotten, by an older version too');
  assert.ok(!JSON.stringify(asBot).includes('me@example.com'), 'the owner\'s email is only in the lease');
  await writeFile(tokenFile('work', h.state), 'not json');
  assert.equal(accountRecord(bot, h.state, START).spec.state, 'signed_out');
  assert.deepEqual(accountRecord(bot, h.state, START).labels, { identity: 'bot', user: 'needs_sign_in' }, 'a damaged login is not the bot\'s');
  assert.equal(accountRecord(configOf(BOT_HOST).accounts[0], h.state, START).spec.state, 'unconfigured');
});

test('a bot\'s lease is never kept, and a user\'s one is used again only for who asked the same way', async t => {
  const h = await host(t, { settings: BOT_HOST });
  const c = consumer(t, [{ host: h, bot: true }]);
  assert.equal((await c.router.lease('work', 'user')).accessToken, ACCESS);
  assert.deepEqual(await c.router.lease('work'), botAnswer, 'the account\'s own identity, not the user\'s lease just kept');
  await h.hub.load({ ...BOT_HOST, 'feishu.accounts': { work: { appId: 'cli_a', identity: 'bot', ownerEmail: 'other@example.com' } } });
  assert.equal((await c.router.status('work')).ownerEmail, 'other@example.com');
  assert.equal((await c.router.lease('work', 'user')).accessToken, ACCESS);
  assert.deepEqual(c.opened.map(([, , body]) => body.identity), ['user', 'default', 'default']);
  // This machine's own account is leased by its hub the same.
  const router = new FeishuRouter(h.mock.coda, { hub: h.hub, now: () => START });
  assert.equal((await router.lease('work')).identity, 'bot'); assert.equal((await router.lease('work', 'user')).identity, 'user');
});

test('the bot is had of an account no one signed in to, not of one without its App Secret; with none named, a ready account comes first', async t => {
  const h = await host(t, { logins: [] });
  const c = consumer(t, [{ host: h, state: 'signed_out' }, { host: h, alias: 'half', id: 'half', state: 'unconfigured' }]);
  assert.equal((await c.router.lease('', 'bot')).appId, 'cli_a');
  await assert.rejects(c.router.lease(''), { code: 'no_account' });
  await assert.rejects(c.router.lease('half', 'bot'), error => error.code === 'not_ready' && /设置不完整/.test(error.message));
  const status = await c.router.status('work', 'bot');
  assert.deepEqual([status.online, status.identity], [true, 'bot']);
  const out = await c.router.status('work');
  assert.deepEqual([out.online, out.identity, out.error.code], [false, 'user', 'not_ready']);
  const signed = await host(t);
  const two = consumer(t, [{ host: signed }, { host: h, alias: 'side', id: 'side', state: 'signed_out' }]);
  assert.equal((await two.router.lease('', 'bot')).account, 'work');
});

test('a host with an older plugin gives its bot by its user\'s lease, with no token passed on, and says to update when no one signed in', async t => {
  // As version 0.2.1 answers: whatever the identity asked for, the user's lease with no `identity`, or that no one signed in.
  const older = answer => { const c = consumer(t, [{ host: { records: [{ id: 'x', location: 'x', spec: {} }] } }]);
    c.mock.coda.openStream = async () => answer; return c.router; };
  const lease = { account: 'work', accessToken: ACCESS, expiresAt: START + 3600_000, baseUrl: 'https://open.feishu.cn', appId: 'cli_a', appSecret: SECRET, userName: '张三', host: 'mac-host' };
  const reply = (status, body) => new Response(JSON.stringify(body), { status });
  const bot = await older(reply(200, lease)).lease('work', 'bot');
  assert.deepEqual([bot.identity, bot.appSecret, 'accessToken' in bot], ['bot', SECRET, false]);
  assert.equal((await older(reply(200, lease)).lease('work')).accessToken, ACCESS);
  const signedOut = () => reply(401, { error: { code: 'needs_sign_in', message: '还没有登录' } });
  await assert.rejects(older(signedOut()).lease('work', 'bot'), error => error.code === 'update_needed' && /版本较旧.*请更新那台机器/.test(error.message));
  await assert.rejects(older(signedOut()).lease('work', 'user'), { code: 'needs_sign_in' });
  // A bot is never taken for the user asked for.
  await assert.rejects(older(reply(200, botAnswer)).lease('work', 'user'), { code: 'bad_answer' });
});

// legacy-0.2.1/: remote.mjs and wire.mjs of the plugin's version 0.2.1, as they were: a machine not yet updated.
test('a machine still at 0.2.1 keeps taking the only signed-in user, whatever bots the host has and whoever signed in to them', async t => {
  const settings = { 'feishu.host': true, 'feishu.accounts': { work: { appId: 'cli_a' }, robot: { appId: 'cli_a', identity: 'bot' }, both: { appId: 'cli_a', identity: 'bot' } } };
  const secrets = { work: SECRET, robot: SECRET, both: SECRET };
  const h = await host(t, { settings, secrets, logins: [login('work'), login('both', { accessToken: NEW_ACCESS, user: { name: '李四' } })] });
  const records = h.records.map(record => ({ ...record, local: false, location: 'mac-host' }));
  const coda = { list: async kind => structuredClone(kind === KIND ? records : []), openStream: async (ref, name, { method, headers, body }) =>
    h.mock.stream({ kind: KIND, id: ref.id }, name, new Request('http://stream/', { method, headers, body }), { caller: FEISHU }) };
  const old = new LegacyRouter(coda, { now: () => START });
  assert.equal((await old.lease('')).accessToken, ACCESS); assert.equal((await old.status()).account, 'work');
  // A bot, its user signed in or not: refused, pointing to the host's resources page, which says to update this machine.
  for (const alias of ['robot', 'both']) await assert.rejects(old.lease(alias), error => error.code === 'not_ready' && /mac-host.*资源/.test(error.message), alias);
  assert.match((await old.status('robot')).userName, /需飞书插件 0\.3\.0/);
  const [, robot] = configOf(settings, () => SECRET).accounts;
  assert.match(resourceRecord(robot, h.state, START).spec.signIn.note, /别的机器提示「还没有登录」的，请更新那台机器的飞书插件/);
  // This version uses each as what it is, and knows whose user signed in.
  const router = new FeishuRouter(coda, { now: () => START });
  await assert.rejects(router.lease(''), { code: 'ambiguous_account' });
  for (const alias of ['robot', 'both']) assert.equal((await router.lease(alias)).identity, 'bot', alias);
  assert.equal((await router.lease('both', 'user')).accessToken, NEW_ACCESS); assert.equal((await router.status('both')).state, 'ready');
  await assert.rejects(router.lease('robot', 'user'), { code: 'not_ready' });
  // It has not read yet that the account now runs as its bot: the host answers, in its own words.
  const both = records.find(entry => entry.spec.account === 'both');
  both.spec.state = 'ready'; delete both.labels;
  await assert.rejects(old.lease('both'), error => error.code === 'update_needed' && /请更新这台机器的飞书插件/.test(error.message));
});

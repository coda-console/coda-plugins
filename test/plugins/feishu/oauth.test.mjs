// Feishu's Device Flow and the renewal of its user_access_token (plugins/feishu/lib/oauth.mjs), with a fetch, clock and sleep
// of the test's: no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FeishuAuthError, TokenRefresher, deviceLogin, fetchUserInfo, generation, pollDeviceToken, requestDeviceCode } from '../../../plugins/feishu/lib/oauth.mjs';
import { deleteToken, readToken, writeToken } from '../../../plugins/feishu/lib/store.mjs';
import { configOf } from '../../../plugins/feishu/lib/config.mjs';

const account = { alias: 'work', appId: 'cli_app', appSecret: 'app-secret', baseUrl: 'https://open.feishu.cn',
  accountsBaseUrl: 'https://accounts.feishu.cn', scopes: 'auth:user.id:read offline_access' };
const DEVICE = 'https://accounts.feishu.cn/oauth/v1/device_authorization', TOKEN = 'https://open.feishu.cn/open-apis/authen/v2/oauth/token',
  USER = 'https://open.feishu.cn/open-apis/authen/v1/user_info';

async function root(t) {
  const dir = await mkdtemp(join(tmpdir(), 'coda-feishu-oauth-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
// A fetch answering each URL from its list in turn (the last one again once the list is used up): `{ status, body }`, an
// Error thrown as a transport failure, or a function of the request. `calls` are the requests, their forms parsed.
function fakeFetch(routes) {
  const calls = [], seen = new Map();
  const fetch = async (url, init = {}) => {
    calls.push({ url, method: init.method ?? 'GET', headers: init.headers ?? {}, form: init.body ? Object.fromEntries(new URLSearchParams(init.body)) : null });
    const list = routes[url];
    if (!list) throw new Error(`没有 ${url}`);
    const i = seen.get(url) ?? 0; seen.set(url, i + 1);
    let answer = list[Math.min(i, list.length - 1)];
    if (typeof answer === 'function') answer = await answer(init);
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200, headers: { 'content-type': 'application/json' } });
  };
  return { fetch, calls, to: url => calls.filter(call => call.url === url) };
}
// A clock that a sleep moves on; the sleeps, in milliseconds.
function fakeTime(start = 1_000_000) {
  let now = start;
  const slept = [];
  return { now: () => now, slept, advance: ms => { now += ms; },
    sleep: async (ms, signal) => { if (signal?.aborted) throw signal.reason; slept.push(ms); now += ms; } };
}
const device = (extra = {}) => ({ status: 200, body: { device_code: 'dev-code', user_code: 'ABCD-EFGH', verification_uri: 'https://accounts.feishu.cn/oauth/v1/device/verify',
  verification_uri_complete: 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=ABCD-EFGH', expires_in: 240, interval: 5, ...extra } });
const pending = { status: 400, body: { error: 'authorization_pending' } };
const granted = (extra = {}) => ({ status: 200, body: { code: 0, access_token: 'u-access-1', refresh_token: 'r-refresh-1', expires_in: 7200,
  refresh_token_expires_in: 604800, scope: 'auth:user.id:read offline_access', token_type: 'Bearer', ...extra } });
const user = { status: 200, body: { code: 0, data: { name: '张三', en_name: 'San Zhang', open_id: 'ou_1', union_id: 'on_1', user_id: 'u_1' } } };

test('a device code is asked for with the app as Basic credentials and the scopes, defaults filled in', async () => {
  const net = fakeFetch({ [DEVICE]: [device({ expires_in: undefined, interval: undefined, verification_uri_complete: undefined })] });
  const found = await requestDeviceCode(account, { fetch: net.fetch });
  assert.deepEqual(found, { deviceCode: 'dev-code', userCode: 'ABCD-EFGH', verificationUri: 'https://accounts.feishu.cn/oauth/v1/device/verify', expiresIn: 240, interval: 5 });
  const [call] = net.calls;
  assert.equal(call.method, 'POST');
  assert.equal(call.headers.authorization, `Basic ${Buffer.from('cli_app:app-secret').toString('base64')}`);
  assert.equal(call.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.deepEqual(call.form, { client_id: 'cli_app', scope: 'auth:user.id:read offline_access' });
});

test('an account naming no scopes asks for the built-in business ones; one naming some asks for those and the required ones only', async () => {
  const settings = { 'feishu.accounts': { work: { appId: 'cli_app' }, mine: { appId: 'cli_app', scopes: 'docx:document:readonly' } } };
  const [plain, own] = configOf(settings, () => 'app-secret').accounts;
  const net = fakeFetch({ [DEVICE]: [device()] });
  await requestDeviceCode(plain, { fetch: net.fetch });
  await requestDeviceCode(own, { fetch: net.fetch });
  const [asked, named] = net.calls.map(call => call.form.scope.split(' '));
  for (const scope of ['auth:user.id:read', 'offline_access', 'docx:document', 'wiki:wiki', 'im:message', 'calendar:calendar', 'task:task'])
    assert.ok(asked.includes(scope), scope);
  assert.deepEqual(named, ['docx:document:readonly', 'auth:user.id:read', 'offline_access']);
});

test('a device code refused says to check the scopes and the app, without the secret', async () => {
  const net = fakeFetch({ [DEVICE]: [{ status: 400, body: { error: 'invalid_scope', error_description: 'scope docx:document is not enabled' } }] });
  await assert.rejects(requestDeviceCode(account, { fetch: net.fetch }), error => error instanceof FeishuAuthError && error.code === 'rejected'
    && /scope docx:document is not enabled/.test(error.message) && /scopes/.test(error.message) && !error.message.includes('app-secret'));
});

test('a whole sign-in: the code told, pending and slow_down waited out, the login kept with who signed in', async t => {
  const state = await root(t), time = fakeTime(), told = [];
  const net = fakeFetch({ [DEVICE]: [device()], [TOKEN]: [pending, { status: 400, body: { error: 'slow_down' } }, pending, granted()], [USER]: [user] });
  const result = await deviceLogin(account, { fetch: net.fetch, ...time, stateDir: state, onCode: found => { told.push({ found, polls: net.to(TOKEN).length }); } });
  assert.deepEqual(told, [{ found: { url: 'https://accounts.feishu.cn/oauth/v1/device/verify?user_code=ABCD-EFGH', code: 'ABCD-EFGH' }, polls: 0 }], 'told before the first poll');
  assert.deepEqual(time.slept, [5000, 5000, 10000, 10000], 'interval first, 5 more seconds after slow_down');
  assert.deepEqual(net.to(TOKEN)[0].form, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', device_code: 'dev-code', client_id: 'cli_app', client_secret: 'app-secret' });
  assert.equal(net.to(USER)[0].headers.authorization, 'Bearer u-access-1');
  const at = time.now(), user1 = { openId: 'ou_1', unionId: 'on_1', userId: 'u_1', name: '张三', enName: 'San Zhang' };
  assert.deepEqual(result, { user: user1, refreshToken: true });
  const { session, ...kept } = readToken('work', state);
  assert.deepEqual(kept, { alias: 'work', appId: 'cli_app', baseUrl: 'https://open.feishu.cn', accessToken: 'u-access-1', refreshToken: 'r-refresh-1',
    expiresAt: at + 7200_000, refreshExpiresAt: at + 604800_000, scope: 'auth:user.id:read offline_access', user: user1, updatedAt: at, refreshFailure: null });
  assert.match(session, /^[0-9a-f-]{36}$/, 'a name of this sign-in, no secret');
});

test('a sign-in without user_info or a refresh_token still succeeds, and says there is no refresh_token', async t => {
  const state = await root(t), time = fakeTime();
  const net = fakeFetch({ [DEVICE]: [device()], [TOKEN]: [granted({ refresh_token: undefined, refresh_token_expires_in: undefined })], [USER]: [{ status: 403, body: { code: 99991679, msg: 'no permission' } }] });
  assert.deepEqual(await deviceLogin(account, { fetch: net.fetch, ...time, stateDir: state, onCode() {} }), { user: null, refreshToken: false });
  const kept = readToken('work', state);
  assert.equal(kept.refreshToken, null);
  assert.equal(kept.refreshExpiresAt, null);
  assert.equal(kept.user, null);
  // A transport failure of user_info is no failure of the login either.
  assert.equal(await fetchUserInfo(account, 'u', { fetch: async () => { throw new TypeError('fetch failed'); } }), null);
});

test('polling: access_denied ends at once, expired_token and invalid_grant say the code expired', async () => {
  const found = { deviceCode: 'dev-code', userCode: 'X', verificationUri: 'https://x', expiresIn: 240, interval: 1 };
  for (const [error, code] of [['access_denied', 'denied'], ['expired_token', 'expired'], ['invalid_grant', 'expired']]) {
    const net = fakeFetch({ [TOKEN]: [pending, { status: 400, body: { error } }] }), time = fakeTime();
    await assert.rejects(pollDeviceToken(account, found, { fetch: net.fetch, ...time }), e => e.code === code && (code !== 'expired' || /过期/.test(e.message)));
    assert.equal(net.to(TOKEN).length, 2);
  }
});

test('polling: a transport failure or a server error waits a second more and goes on', async () => {
  const net = fakeFetch({ [TOKEN]: [new TypeError('fetch failed'), { status: 502, body: {} }, granted()] }), time = fakeTime();
  const body = await pollDeviceToken(account, { deviceCode: 'd', expiresIn: 240, interval: 5 }, { fetch: net.fetch, ...time });
  assert.equal(body.access_token, 'u-access-1');
  assert.deepEqual(time.slept, [5000, 6000, 7000]);
});

test('polling stops when the code expires, at 60 seconds between polls at most, and after 200 polls', async () => {
  const time = fakeTime(), net = fakeFetch({ [TOKEN]: [{ status: 400, body: { error: 'slow_down' } }] });
  await assert.rejects(pollDeviceToken(account, { deviceCode: 'd', expiresIn: 600, interval: 5 }, { fetch: net.fetch, ...time }), { code: 'expired' });
  assert.equal(Math.max(...time.slept), 60_000);
  const many = fakeFetch({ [TOKEN]: [pending] });
  await assert.rejects(pollDeviceToken(account, { deviceCode: 'd', expiresIn: 1e9, interval: 0 }, { fetch: many.fetch, ...fakeTime() }), { code: 'expired' });
  assert.equal(many.to(TOKEN).length, 200);
});

test('polling is cancelled by its signal, while waiting or while asking', async () => {
  const controller = new AbortController(), net = fakeFetch({ [TOKEN]: [pending] });
  let sleeps = 0;
  const sleep = async (ms, signal) => { if (++sleeps === 3) controller.abort(); if (signal.aborted) throw signal.reason; };
  await assert.rejects(pollDeviceToken(account, { deviceCode: 'd', expiresIn: 240, interval: 1 }, { fetch: net.fetch, sleep, signal: controller.signal }), { code: 'aborted', message: '登录已取消' });
  assert.equal(net.to(TOKEN).length, 2);
  // With Node's own sleep: cancelled in the middle of the wait.
  const later = new AbortController();
  setTimeout(() => later.abort(), 20);
  await assert.rejects(pollDeviceToken(account, { deviceCode: 'd', expiresIn: 240, interval: 30 }, { fetch: net.fetch, signal: later.signal }), { code: 'aborted' });
  // While the request is out.
  const asking = new AbortController();
  const hanging = fakeFetch({ [TOKEN]: [init => new Promise((_, fail) => { init.signal.addEventListener('abort', () => fail(init.signal.reason)); asking.abort(); })] });
  await assert.rejects(pollDeviceToken(account, { deviceCode: 'd', expiresIn: 240, interval: 0 }, { fetch: hanging.fetch, ...fakeTime(), signal: asking.signal }), { code: 'aborted' });
});

test('polling: a poll still out when the code expires is ended, as the code expired', async () => {
  const time = fakeTime(), started = Date.now();
  const hanging = fakeFetch({ [TOKEN]: [init => new Promise((_, fail) => init.signal.addEventListener('abort', () => fail(init.signal.reason)))] });
  // Asked 50 ms before the code expires, the poll gets no answer.
  await assert.rejects(pollDeviceToken(account, { deviceCode: 'd', expiresIn: 5.05, interval: 5 }, { fetch: hanging.fetch, ...time, signal: new AbortController().signal }),
    error => error.code === 'expired' && /过期/.test(error.message));
  assert.equal(hanging.to(TOKEN).length, 1);
  assert.ok(Date.now() - started < 5000);
});

test('polling at or past the expiry, however the clock moves between readings, says the code expired', async () => {
  // A clock that moves `step` ms each time it is read, besides the sleeps: what is left may cross zero between two readings.
  for (const step of [0, 1, 2, 3]) for (const extra of [0, 1, 2, 3, 4, 5]) {
    let at = 1_000_000;
    const now = () => { const value = at; at += step; return value; }, slept = [];
    const net = fakeFetch({ [TOKEN]: [pending] });
    const sleep = async ms => { slept.push(ms); at += ms; };
    await assert.rejects(pollDeviceToken(account, { deviceCode: 'd', expiresIn: (5000 + extra) / 1000, interval: 5 }, { fetch: net.fetch, now, sleep }),
      error => error instanceof FeishuAuthError && error.code === 'expired', `step ${step}, extra ${extra}`);
    assert.ok(slept.every(ms => Number.isInteger(ms) && ms > 0), 'a wait is never past the expiry');
  }
  // Already expired: no wait, no poll.
  const net = fakeFetch({ [TOKEN]: [pending] }), time = fakeTime();
  await assert.rejects(pollDeviceToken(account, { deviceCode: 'd', expiresIn: 0, interval: 5 }, { fetch: net.fetch, ...time }), { code: 'expired' });
  assert.deepEqual([time.slept, net.calls], [[], []]);
});

test('a sign-in cancelled while user_info is asked or read keeps nothing and says it was cancelled', async t => {
  for (const stage of ['request', 'body']) {
    const state = await root(t), controller = new AbortController();
    const net = fakeFetch({ [DEVICE]: [device()], [TOKEN]: [granted()] });
    const fetch = async (url, init) => {
      if (url !== USER) return net.fetch(url, init);
      controller.abort();
      if (stage === 'request') throw init.signal.reason;
      return { ok: true, status: 200, json: async () => { throw init.signal.reason; } };
    };
    await assert.rejects(deviceLogin(account, { fetch, ...fakeTime(), stateDir: state, signal: controller.signal, onCode() {} }), { code: 'aborted', message: '登录已取消' });
    assert.equal(readToken('work', state), null, stage);
  }
});

// ---- Renewal ----
const kept = (at, extra = {}) => ({ alias: 'work', appId: 'cli_app', baseUrl: 'https://open.feishu.cn', accessToken: 'u-old', refreshToken: 'r-old',
  expiresAt: at + 60_000, refreshExpiresAt: at + 86_400_000, scope: 'offline_access', user: { openId: 'ou_1', unionId: null, userId: null, name: '张三', enName: null },
  updatedAt: at - 1000, refreshFailure: null, ...extra });
const renewed = (extra = {}) => ({ status: 200, body: { code: 0, access_token: 'u-new', refresh_token: 'r-new', expires_in: 3600, refresh_token_expires_in: 7200, ...extra } });

test('a token with more than five minutes left is used as it is', async t => {
  const state = await root(t), time = fakeTime(), net = fakeFetch({});
  writeToken(kept(time.now(), { expiresAt: time.now() + 5 * 60_000 + 1 }), state);
  const refresher = new TokenRefresher({ stateDir: state, fetch: net.fetch, ...time });
  assert.equal((await refresher.ensureValidToken(account)).accessToken, 'u-old');
  assert.equal(net.calls.length, 0);
});

test('a token near its end is renewed, the refresh_token rotated and kept, or the old one kept when none comes', async t => {
  const state = await root(t), time = fakeTime(), at = time.now();
  writeToken(kept(at, { refreshFailure: { code: 20064, message: 'old', at: 1, generation: 'someother' } }), state);
  const net = fakeFetch({ [TOKEN]: [renewed(), renewed({ refresh_token: undefined, refresh_token_expires_in: undefined, expires_in: undefined, access_token: 'u-third' })] });
  const refresher = new TokenRefresher({ stateDir: state, fetch: net.fetch, ...time });
  const first = await refresher.ensureValidToken(account);
  assert.deepEqual(net.to(TOKEN)[0].form, { grant_type: 'refresh_token', refresh_token: 'r-old', client_id: 'cli_app', client_secret: 'app-secret' });
  assert.deepEqual(first, { ...kept(at), accessToken: 'u-new', refreshToken: 'r-new', expiresAt: at + 3600_000, refreshExpiresAt: at + 7200_000, updatedAt: at, refreshFailure: null });
  assert.deepEqual(readToken('work', state), first);
  time.advance(3600_000);
  const second = await refresher.ensureValidToken(account);
  assert.equal(net.to(TOKEN)[1].form.refresh_token, 'r-new');
  assert.equal(second.accessToken, 'u-third');
  assert.equal(second.refreshToken, 'r-new', 'kept when Feishu gives none');
  assert.equal(second.refreshExpiresAt, at + 7200_000, 'its expiry kept too');
  assert.equal(second.expiresAt, time.now() + 7200_000, 'two hours when Feishu does not say');
});

test('five renewals at once of one account send one request and share its result', async t => {
  const state = await root(t), time = fakeTime();
  writeToken(kept(time.now()), state);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const net = fakeFetch({ [TOKEN]: [async () => { await gate; return renewed(); }] });
  const refresher = new TokenRefresher({ stateDir: state, fetch: net.fetch, ...time });
  const all = Promise.all(Array.from({ length: 5 }, () => refresher.ensureValidToken(account)));
  await new Promise(resolve => setImmediate(resolve));
  release();
  const results = await all;
  assert.equal(net.to(TOKEN).length, 1);
  assert.deepEqual(new Set(results.map(each => each.accessToken)), new Set(['u-new']));
  // Afterwards a fresh token is read from disk, with no request.
  assert.equal((await refresher.ensureValidToken(account)).refreshToken, 'r-new');
  assert.equal(net.to(TOKEN).length, 1);
});

test('the login on disk is read again before renewing: a sign-in written meanwhile is used', async t => {
  const state = await root(t), time = fakeTime(), net = fakeFetch({});
  writeToken(kept(time.now()), state);
  const refresher = new TokenRefresher({ stateDir: state, fetch: net.fetch, ...time });
  writeToken(kept(time.now(), { accessToken: 'u-signed-in', expiresAt: time.now() + 7200_000 }), state);
  assert.equal((await refresher.ensureValidToken(account)).accessToken, 'u-signed-in');
  assert.equal(net.calls.length, 0);
});

for (const [name, answer, code] of [
  ['20064 (revoked)', { status: 400, body: { code: 20064, error: 'invalid_grant', error_description: 'refresh token revoked' } }, 20064],
  ['20073 (used)', { status: 400, body: { code: 20073, error: 'invalid_grant', error_description: 'refresh token used' } }, 20073],
  ['20026 (invalid)', { status: 400, body: { code: 20026, error: 'invalid_grant', error_description: 'refresh token invalid' } }, 20026],
  ['20037 (expired)', { status: 400, body: { code: 20037, error: 'invalid_grant', error_description: 'refresh token expired' } }, 20037],
  ['invalid_grant without a code', { status: 400, body: { error: 'invalid_grant', error_description: 'bad grant' } }, 'invalid_grant'],
]) test(`a refresh_token refused for good (${name}) is marked on disk and never asked with again`, async t => {
  const state = await root(t), time = fakeTime();
  writeToken(kept(time.now()), state);
  const net = fakeFetch({ [TOKEN]: [answer] });
  const refresher = new TokenRefresher({ stateDir: state, fetch: net.fetch, ...time });
  await assert.rejects(refresher.ensureValidToken(account), error => error.code === 'needs_sign_in' && /重新登录/.test(error.message) && !/r-old|app-secret/.test(error.message));
  const failure = readToken('work', state).refreshFailure;
  assert.equal(failure.code, code);
  assert.equal(failure.generation, generation('r-old'));
  assert.equal(failure.at, time.now());
  // Another process (another refresher) does not ask again either.
  await assert.rejects(new TokenRefresher({ stateDir: state, fetch: net.fetch, ...time }).ensureValidToken(account), { code: 'needs_sign_in' });
  assert.equal(net.to(TOKEN).length, 1);
  assert.equal(time.slept.length, 0, 'no retry');
});

for (const [name, first] of [['20050', { status: 200, body: { code: 20050, msg: 'internal error' } }], ['a 5xx', { status: 503, body: {} }], ['a transport failure', new TypeError('fetch failed')]])
  test(`a passing failure (${name}) is tried once more after 300 ms`, async t => {
    const state = await root(t), time = fakeTime();
    writeToken(kept(time.now()), state);
    const net = fakeFetch({ [TOKEN]: [first, renewed()] });
    const refresher = new TokenRefresher({ stateDir: state, fetch: net.fetch, ...time });
    assert.equal((await refresher.ensureValidToken(account)).accessToken, 'u-new');
    assert.equal(net.to(TOKEN).length, 2);
    assert.deepEqual(time.slept, [300]);
  });

test('a passing failure twice fails the renewal without marking the login', async t => {
  const state = await root(t), time = fakeTime();
  writeToken(kept(time.now()), state);
  const net = fakeFetch({ [TOKEN]: [{ status: 500, body: {} }] });
  await assert.rejects(new TokenRefresher({ stateDir: state, fetch: net.fetch, ...time }).ensureValidToken(account), { code: 'transient' });
  assert.equal(net.to(TOKEN).length, 2);
  assert.equal(readToken('work', state).refreshFailure, null);
});

test('no login, another app or site, or no refresh_token: sign in again, nothing asked', async t => {
  const state = await root(t), time = fakeTime(), net = fakeFetch({});
  const refresher = new TokenRefresher({ stateDir: state, fetch: net.fetch, ...time });
  await assert.rejects(refresher.ensureValidToken(account), { code: 'needs_sign_in' });
  writeToken(kept(time.now(), { expiresAt: time.now() + 7200_000 }), state);
  await assert.rejects(refresher.ensureValidToken({ ...account, appId: 'cli_other' }), { code: 'needs_sign_in' });
  await assert.rejects(refresher.ensureValidToken({ ...account, baseUrl: 'https://open.larksuite.com' }), { code: 'needs_sign_in' });
  writeToken(kept(time.now(), { refreshToken: null }), state);
  await assert.rejects(refresher.ensureValidToken(account), error => error.code === 'needs_sign_in' && /刷新 user_access_token/.test(error.message));
  assert.equal(net.calls.length, 0);
});

test('signed out while a renewal is out: nothing is kept, and the account is not signed in', async t => {
  for (const first of [renewed(), { status: 503, body: {} }]) {
    const state = await root(t), time = fakeTime();
    writeToken(kept(time.now()), state);
    const net = fakeFetch({ [TOKEN]: [() => { deleteToken('work', state); return first; }, renewed()] });
    await assert.rejects(new TokenRefresher({ stateDir: state, fetch: net.fetch, ...time }).ensureValidToken(account), error => error.code === 'needs_sign_in' && /还没有登录/.test(error.message));
    assert.equal(readToken('work', state), null);
    assert.equal(net.to(TOKEN).length, 1, 'no retry after signing out');
  }
});

test('signed in again while a renewal is out: the new login is kept and given, whatever the old renewal came to', async t => {
  const revoked = { status: 400, body: { code: 20064, error: 'invalid_grant', error_description: 'revoked' } };
  for (const answer of [renewed(), revoked, { status: 503, body: {} }]) {
    const state = await root(t), time = fakeTime();
    writeToken(kept(time.now()), state);
    const signedIn = kept(time.now(), { accessToken: 'u-signed-in', refreshToken: 'r-signed-in', expiresAt: time.now() + 7200_000 });
    const net = fakeFetch({ [TOKEN]: [() => { writeToken(signedIn, state); return answer; }] });
    assert.deepEqual(await new TokenRefresher({ stateDir: state, fetch: net.fetch, ...time }).ensureValidToken(account), signedIn);
    assert.deepEqual(readToken('work', state), signedIn);
    assert.equal(net.to(TOKEN).length, 1);
  }
});

// The foundation of hosted accounts: the mode settings, accounts that tell users of one workspace apart, renewals merged by the
// generation of the rejected token, the four kinds of failure, and the pool's quota cache, process slots and cooldowns. No
// Codex process, network or login: the app-server is a stand-in, time is the test's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountHost, hostingMode, isHostMode, isRemoteMode, multipleAccounts, usesAccountBridge, usesManagedStore } from '../../../plugins/codex/lib/config.mjs';
import { QuotaExhaustedError, RateLimitError, SignInAgain, TransientError, faultFromJSON, faultOf, needsSignIn } from '../../../plugins/codex/lib/errors.mjs';
import { AccountPool, MAX_RETRY_AFTER_MS } from '../../../plugins/codex/lib/pool.mjs';
import { identity, leaseTokens, list, readAuth, saveLogin, tokenGeneration, tokens, withManagedAccount } from '../../../plugins/codex/scripts/manager.mjs';
import { CodexHub } from '../../../plugins/codex/lib/hub.mjs';
import { managedResource, windows } from '../../../plugins/codex/scripts/quota.mjs';
import { summarizeQuota } from '../../../plugins/codex/lib/quota-summary.mjs';
import { resolveFrom } from '../plugin.mjs';

// The managed accounts take their locks with the plugin's own proper-lockfile: without it (plugins/codex not installed) this
// file fails here, saying how to install it, rather than as the cases that lock.
resolveFrom('codex', 'proper-lockfile');

const settings = value => ({ CODA_PLUGIN_SETTINGS: JSON.stringify(value) });
const jwt = value => `x.${Buffer.from(JSON.stringify(value)).toString('base64url')}.x`;
// A login of `user` in `workspace`; `version` makes a renewed one differ.
const login = (workspace, { user, email, version = '1', exp = Date.now() / 1000 + 3600 } = {}) => ({ auth_mode: 'chatgpt', tokens: {
  access_token: jwt({ exp, version, 'https://api.openai.com/auth': { chatgpt_account_id: workspace, chatgpt_plan_type: 'pro', ...(user ? { chatgpt_user_id: user } : {}) } }),
  id_token: jwt(email ? { email } : {}), refresh_token: `PRIVATE-REFRESH-${workspace}-${version}`, account_id: workspace } });
async function setup(t) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'coda-pool-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, 'state', 'accounts'), native = join(dir, 'native');
  await mkdir(state, { recursive: true }); await mkdir(native);
  const put = async (path, value) => { await mkdir(path, { recursive: true }); await writeFile(join(path, 'auth.json'), JSON.stringify(value)); return path; };
  return { dir, at: { state, native, env: {} }, put, home: id => join(state, 'accounts', id) };
}
// An app-server that says whom its login is (what `account/read` returns), and what `refresh` does when it is asked to renew.
const server = (read, refresh = async () => {}) => ({ makeServer: () => ({ initialize: async () => {}, close: async () => {},
  request: async (method, params) => { if (method === 'account/read' && params.refreshToken) await refresh(); return read(); } }) });
const reading = (workspace, email) => () => ({ account: { type: 'chatgpt', ...(email ? { email } : {}), planType: 'pro' }, workspaceRouting: { chatgptAccountId: workspace } });

test('the hosting mode, the host and the multiple accounts are read from the settings, falling back on the local defaults', () => {
  const none = {};
  assert.deepEqual([hostingMode(none), accountHost(none), multipleAccounts(none)], ['local', '', false]);
  assert.equal(hostingMode(settings({ 'codex.accountHosting': 'bogus' })), 'local');
  assert.equal(hostingMode({ CODA_PLUGIN_SETTINGS: '{broken' }), 'local');
  assert.equal(hostingMode({ CODA_PLUGIN_SETTINGS: 'null' }), 'local');
  assert.equal(accountHost(settings({ 'codex.accountHost': '  mac-studio ' })), 'mac-studio');
  assert.equal(accountHost(settings({ 'codex.accountHost': 7 })), '');
  assert.equal(multipleAccounts(settings({ 'codex.multipleAccounts': 'true' })), false);
  const row = (hosting, multiple) => { const env = settings({ 'codex.accountHosting': hosting, 'codex.multipleAccounts': multiple });
    return [hostingMode(env), isHostMode(env), isRemoteMode(env), usesManagedStore(env), usesAccountBridge(env)]; };
  assert.deepEqual(row('local', false), ['local', false, false, false, false]);
  assert.deepEqual(row('local', true), ['local', false, false, true, true]);
  assert.deepEqual(row('host', false), ['host', true, false, true, true]);
  assert.deepEqual(row('remote', true), ['remote', false, true, false, true]);
  assert.deepEqual(row(undefined, true), ['local', false, false, true, true]);
});

test('two users of one workspace keep their own accounts, the same user is updated in place, and an account from before is unchanged', async t => {
  const f = await setup(t), ws = 'workspace', base = identity(ws);
  const sign = async (user, email, version) => { const home = await f.put(join(f.dir, `login-${user}-${version}`), login(ws, { user, email, version }));
    return saveLogin(home, f.at, server(reading(ws, email))); };
  const alice = await sign('u-alice', 'Alice@Example.com'), bob = await sign('u-bob', 'bob@example.com');
  assert.equal(alice.identity, base); assert.deepEqual([alice.email, alice.userId, alice.chatgptAccountId], ['alice@example.com', 'u-alice', ws]);
  assert.match(bob.identity, /^[a-f0-9]{64}$/); assert.notEqual(bob.identity, base);
  assert.match(await readFile(join(f.home(base), 'auth.json'), 'utf8'), /PRIVATE-REFRESH-workspace-1/);
  // The same user again updates their own, not the other's.
  const again = await sign('u-bob', 'bob@example.com', '2');
  assert.equal(again.identity, bob.identity);
  assert.equal((await list(f.at)).length, 2);
  assert.match(await readFile(join(f.home(bob.identity), 'auth.json'), 'utf8'), /PRIVATE-REFRESH-workspace-2/);
  assert.match(await readFile(join(f.home(base), 'auth.json'), 'utf8'), /PRIVATE-REFRESH-workspace-1/, 'alice\'s login is not replaced');
  // Each one's tokens are theirs, and a login of the other under an account's home is refused.
  assert.equal((await tokens(bob.identity, f.at)).chatgptAccountId, ws);
  await f.put(f.home(bob.identity), login(ws, { user: 'u-alice', email: 'alice@example.com' }));
  await assert.rejects(tokens(bob.identity, f.at), /登录已失效/);
  // The workspace's second user is told apart by email when the token has no user ID.
  const carol = await sign(undefined, 'carol@example.com'), carolAgain = await sign(undefined, 'CAROL@example.com', '2');
  assert.equal(carolAgain.identity, carol.identity); assert.equal(carol.userId, undefined);
  // The sign-in of the Codex session of the second user is checked against the account Codex says it is.
  const other = await f.put(join(f.dir, 'mismatch'), login(ws, { user: 'u-dave', email: 'dave@example.com' }));
  await assert.rejects(saveLogin(other, f.at, server(reading(ws, 'someone-else@example.com'))), /账号与所选的不符/);
});

const sha = text => createHash('sha256').update(text).digest('hex');
test('a login that cannot be told from the workspace\'s other users never replaces them', async t => {
  const f = await setup(t), ws = 'workspace', a = identity(ws), b = sha(`u-b\n${ws}`);
  // A, from before (no user ID, an email), comes ahead of B (a user ID).
  await writeFile(join(f.at.state, 'accounts.json'), JSON.stringify({ version: 1, accounts: [
    { identity: a, alias: 'a@example.com', plan: 'pro' },
    { identity: b, alias: 'b@example.com', plan: 'pro', chatgptAccountId: ws, email: 'b@example.com', userId: 'u-b' }] }));
  await f.put(f.home(a), login(ws, { email: 'a@example.com' })); await f.put(f.home(b), login(ws, { user: 'u-b', email: 'b@example.com' }));
  const before = await readFile(join(f.home(a), 'auth.json'), 'utf8');
  const sign = async (name, jwt, serverEmail) => saveLogin(await f.put(join(f.dir, name), login(ws, jwt)), f.at, server(reading(ws, serverEmail)));
  // B again, its token without an email: B, by the user ID; A's login is as it was.
  const again = await sign('b-again', { user: 'u-b', version: '2' });
  assert.equal(again.identity, b); assert.equal(again.email, 'b@example.com');
  assert.match(await readFile(join(f.home(b), 'auth.json'), 'utf8'), /PRIVATE-REFRESH-workspace-2/);
  assert.equal(await readFile(join(f.home(a), 'auth.json'), 'utf8'), before);
  // Nor does Codex's email make it A's when the user ID is B's.
  assert.equal((await sign('b-email', { user: 'u-b', version: '3' }, 'b@example.com')).identity, b);
  // A token without an email, the email said by Codex: it is told by that, here a third user.
  const carol = await sign('carol', { user: 'u-c' }, 'Carol@Example.com');
  assert.deepEqual([carol.identity, carol.email, carol.alias], [sha(`u-c\n${ws}`), 'carol@example.com', 'Carol@Example.com']);
  const dave = await sign('dave', {}, 'dave@example.com'); assert.equal(dave.identity, sha(`dave@example.com\n${ws}`));
  assert.equal((await sign('dave-again', { version: '2' }, 'dave@example.com')).identity, dave.identity);
  // The same user as A, by the email Codex says (A's alias is its only record of it).
  assert.equal((await sign('a-again', { user: 'u-a' }, 'a@example.com')).identity, a);
  // Who it is cannot be told: refused, and nothing is written.
  const accounts = await readFile(join(f.at.state, 'accounts.json'), 'utf8');
  await assert.rejects(sign('nobody', {}), /无法与这次登录的用户区分/);
  assert.equal(await readFile(join(f.at.state, 'accounts.json'), 'utf8'), accounts);
  // Two entries of one email, of different user IDs: not a choice to make by order.
  const twins = [1, 2].map(n => ({ identity: sha(`twin-${n}`), alias: 'twin@example.com', plan: 'pro', chatgptAccountId: ws, email: 'twin@example.com', userId: `u-t${n}` }));
  await writeFile(join(f.at.state, 'accounts.json'), JSON.stringify({ version: 1, accounts: twins }));
  for (const [n, twin] of twins.entries()) await f.put(f.home(twin.identity), login(ws, { user: `u-t${n + 1}`, email: 'twin@example.com' }));
  const twinFiles = async () => Promise.all(twins.map(twin => readFile(join(f.home(twin.identity), 'auth.json'), 'utf8')));
  const twinBefore = await twinFiles();
  await assert.rejects(sign('twin', { version: '9' }, 'Twin@Example.com'), /多个账号使用同一个邮箱/);
  assert.deepEqual(await twinFiles(), twinBefore);
  assert.equal((await sign('twin-user', { user: 'u-t2', version: '9' }, 'twin@example.com')).identity, twins[1].identity, 'a user ID still tells');
  // An entry that says nothing of who it is cannot be told from a user either, but a login of the same is its own.
  await writeFile(join(f.at.state, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ identity: a, alias: '账号 12345678', plan: 'pro' }] }));
  await rm(join(f.home(a), 'auth.json'));
  await assert.rejects(sign('stranger', { user: 'u-x' }, 'x@example.com'), /无法与这次登录的用户区分/);
});

test('accounts.json from before (identity, alias, plan) is read, selected, renewed and completed on the next login', async t => {
  const f = await setup(t), ws = 'old', id = identity(ws);
  await writeFile(join(f.at.state, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ identity: id, alias: 'old@example.com', plan: 'pro' }] }));
  await f.put(f.home(id), login(ws, { email: 'old@example.com' }));
  assert.deepEqual(await list(f.at), [{ identity: id, alias: 'old@example.com', plan: 'pro' }]);
  assert.equal((await tokens(id, f.at)).chatgptAccountId, ws);
  // The same workspace and the same (or unknown) user: the old entry is kept and filled in.
  const home = await f.put(join(f.dir, 'again'), login(ws, { user: 'u-old', email: 'old@example.com', version: '2' }));
  const saved = await saveLogin(home, f.at, server(reading(ws, 'old@example.com')));
  const { instanceId, ...kept } = saved;
  assert.deepEqual(kept, { identity: id, alias: 'old@example.com', plan: 'pro', chatgptAccountId: ws, email: 'old@example.com', userId: 'u-old' });
  assert.match(instanceId, /^[0-9a-f-]{36}$/, 'an entry from before is given an instance on its next login');
  assert.deepEqual(await list(f.at), [saved]);
  assert.equal(readAuth(f.home(id), id).tokens.chatgptAccountId, ws, 'the identity alone still names the account');
});

test('one person in one workspace is the same resource identity on every machine, from an old entry or a new one', () => {
  const read = { rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300 } } };
  const old = managedResource({ alias: 'Me@Example.com', identity: identity('workspace'), plan: 'pro' }, false, { result: read });
  const fresh = managedResource({ alias: 'me@example.com', identity: identity('x'.repeat(8)), plan: 'pro', chatgptAccountId: 'workspace' }, false, { result: read });
  assert.equal(old.identity, fresh.identity);
  const named = managedResource({ alias: '我的 Codex', email: 'Me@Example.com', identity: identity('z'), plan: 'pro', chatgptAccountId: 'workspace' }, false, { result: read });
  assert.equal(named.identity, old.identity, 'the email the entry keeps, not the name shown');
  const colleague = managedResource({ alias: 'you@example.com', identity: identity('y'), plan: 'pro', chatgptAccountId: 'workspace' }, false, { result: read });
  assert.notEqual(colleague.identity, fresh.identity);
});

test('a renewal asked for on a rejected generation is made once, however many hold the old one', async t => {
  const f = await setup(t), ws = 'first', id = identity(ws);
  await writeFile(join(f.at.state, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ identity: id, alias: 'first@example.com', plan: 'pro' }] }));
  await f.put(f.home(id), login(ws, { email: 'first@example.com' }));
  let renewals = 0;
  const renewing = server(reading(ws, 'first@example.com'), async () => { renewals++; await f.put(f.home(id), login(ws, { email: 'first@example.com', version: `r${renewals}` })); });
  const first = await leaseTokens(id, f.at, renewing), old = first.generation;
  assert.equal(old, tokenGeneration(first.tokens.accessToken)); assert.match(old, /^[a-f0-9]{16}$/);
  assert.ok(!first.tokens.accessToken.includes(old), 'the generation is no part of the token');
  assert.equal(first.expiresAt > Date.now(), true); assert.equal(renewals, 0);
  assert.deepEqual(Object.keys(await tokens(id, f.at)).sort(), ['accessToken', 'chatgptAccountId', 'chatgptPlanType'], 'the plain tokens carry what Codex takes only');
  // Three sessions were rejected on the same token: one renewal, and all are given the new generation.
  const leases = await Promise.all([1, 2, 3].map(() => leaseTokens(id, f.at, { ...renewing, refresh: true, rejectedGeneration: old })));
  assert.equal(renewals, 1);
  assert.equal(new Set(leases.map(l => l.generation)).size, 1); assert.notEqual(leases[0].generation, old);
  // One that was rejected on the current one renews again; so does one that names none; one that asks for nothing does not.
  await leaseTokens(id, f.at, { ...renewing, refresh: true, rejectedGeneration: leases[0].generation }); assert.equal(renewals, 2);
  await leaseTokens(id, f.at, { ...renewing, refresh: true }); assert.equal(renewals, 3);
  await leaseTokens(id, f.at, { ...renewing, rejectedGeneration: 'stale' }); assert.equal(renewals, 3);
  // An expired one is renewed whatever was said.
  await f.put(f.home(id), login(ws, { email: 'first@example.com', exp: 0 }));
  await leaseTokens(id, f.at, { ...renewing, refresh: true, rejectedGeneration: 'something-else' }); assert.equal(renewals, 4);
});

test('tokens that need no renewal are leased while a slow quota reading of the same account holds its lock, at the manager and at the centre', async t => {
  const f = await setup(t), ws = 'slow', id = identity(ws), email = 'slow@example.com';
  await writeFile(join(f.at.state, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ identity: id, alias: email, plan: 'pro' }] }));
  await f.put(f.home(id), login(ws, { email }));
  const gate = Promise.withResolvers(), held = Promise.withResolvers();
  t.after(() => gate.resolve());
  // The centre's quota reading keeps the account's lock until the test lets it go.
  const slow = (account, work, at) => withManagedAccount(account, async codex => { held.resolve(); await gate.promise; return work(codex); }, at, server(reading(ws, email)));
  const hub = new CodexHub({}, { at: f.at, withManagedAccount: slow });
  const quota = hub.quota(id);
  await held.promise;
  const current = tokenGeneration(readAuth(f.home(id), id).tokens.accessToken);
  // Valid tokens, and a renewal asked for on a generation another has already replaced: neither waits for the lock.
  const leases = [await leaseTokens(id, f.at), await leaseTokens(id, f.at, { refresh: true, rejectedGeneration: 'replaced-generation' }),
    await hub.lease(id), await hub.lease(id, { refresh: true, rejectedGeneration: 'replaced-generation' })];
  assert.deepEqual(leases.map(lease => [lease.generation, lease.tokens.chatgptAccountId]), Array(4).fill([current, ws]));
  gate.resolve();
  await quota;
});

test('only a login that is no good is "sign in again": a limit, an exhausted quota, a timeout or a server error are not', async t => {
  const fault = text => faultOf(new Error(text));
  assert.deepEqual([fault('429 Too Many Requests').code, fault('unexpected status 429: try again in 1.5s').retryAfterMs], ['rate_limited', 1500]);
  assert.equal(fault('429: {"error":{"type":"insufficient_quota"}}').code, 'quota_exhausted');
  const exhausted = fault('You hit your usage limit. {"resets_at": 1893456000}');
  assert.deepEqual([exhausted.code, exhausted.resetAt], ['quota_exhausted', '2030-01-01T00:00:00.000Z']);
  for (const text of ['Codex 没有答复', 'Codex 提前退出了', '503 Service Unavailable', 'connect ECONNREFUSED 1.2.3.4:443', 'fetch failed'])
    assert.equal(fault(text).code, 'transient', text);
  for (const text of ['refresh_token_reused', '401 Unauthorized', 'Your token expired', 'not logged in']) assert.equal(fault(text).code, 'sign_in_again', text);
  assert.equal(fault('something odd'), null);
  // Said as its kind says it: what the service wrote is never kept, nor sent on.
  const sent = JSON.parse(JSON.stringify(new RateLimitError('429 token=SECRET-VALUE', { retryAfterMs: 5, resetAt: 'not a time' })));
  assert.deepEqual(sent, { code: 'rate_limited', message: RateLimitError.text, retryAfterMs: 5 });
  assert.ok(faultFromJSON(sent) instanceof RateLimitError); assert.equal(faultFromJSON({ code: 'bogus' }), null);
  assert.ok(!JSON.stringify(fault('429 Too Many Requests token=SECRET-VALUE Bearer SECRET-VALUE')).includes('SECRET-VALUE'));
  // What a reply of the app-server kept of a failure is read too, not only its short message.
  const rpc = Object.assign(new Error('Internal error'), { data: { message: 'You hit your usage limit. Try again at 2030-01-01T00:00:00Z' } });
  assert.deepEqual([faultOf(rpc).code, faultOf(rpc).resetAt], ['quota_exhausted', '2030-01-01T00:00:00.000Z']);
  assert.equal(faultOf(Object.assign(new Error('x'), { data: { codexErrorInfo: 'usageLimitExceeded' } })).code, 'quota_exhausted');
  assert.equal(faultOf(Object.assign(new Error('short'), { raw: `${'x'.repeat(300)} unexpected status code 502` })).code, 'transient');
  // A status given as such is read as such: not by what the details happen to mention.
  const withStatus = (status, text = 'failed') => Object.assign(new Error(text), { data: { codexErrorInfo: { httpConnectionFailed: { httpStatusCode: status } } } });
  assert.equal(faultOf(withStatus(429)).code, 'rate_limited');
  assert.equal(faultOf(Object.assign(new Error('x'), { data: { httpStatusCode: 429, message: 'insufficient_quota' } })).code, 'quota_exhausted');
  assert.equal(faultOf(Object.assign(new Error('x'), { status: 429 })).code, 'rate_limited');
  assert.equal(faultOf(withStatus(401)).code, 'sign_in_again');
  for (const status of [500, 503, 599]) {
    const error = withStatus(status, 'upstream failed: could not read auth.json, token expired');
    assert.ok(faultOf(error) instanceof TransientError && !needsSignIn(error), String(status));
  }
  for (const text of ['unexpected status code 502', 'HTTP 503', 'status 504: Gateway Timeout', 'upstream service unavailable', 'Bad Gateway']) assert.equal(fault(text).code, 'transient', text);
  // Through a renewal.
  const f = await setup(t), ws = 'first', id = identity(ws);
  await writeFile(join(f.at.state, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ identity: id, alias: 'first@example.com', plan: 'pro' }] }));
  await f.put(f.home(id), login(ws, { exp: 0 }));
  const failing = text => leaseTokens(id, f.at, server(reading(ws), async () => { throw new Error(text); }));
  await assert.rejects(failing('Codex 没有答复'), TransientError);
  await assert.rejects(failing('429 Too Many Requests'), RateLimitError);
  await assert.rejects(failing('exceeded your current quota'), QuotaExhaustedError);
  await assert.rejects(failing('Codex 提前退出了'), TransientError);
  await assert.rejects(failing('refresh_token_reused'), error => error instanceof SignInAgain && /登录已失效/.test(error.message));
  await assert.rejects(failing('401 Unauthorized'), SignInAgain);
  // Nothing else is the login: a server's error in any wording, or what is not recognized, is temporary.
  await assert.rejects(leaseTokens(id, f.at, server(reading(ws), async () => { throw Object.assign(new Error('failed'), { data: { httpStatusCode: 503, message: 'auth.json' } }); })), TransientError);
  for (const text of ['unexpected status code 502', 'HTTP 503', 'service unavailable', 'something odd'])
    await assert.rejects(failing(text), error => error instanceof TransientError && !(error instanceof SignInAgain), text);
});

// A promise whose end the test chooses.
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

test('the quota is kept for its time, read once for those asking at once, and read anew when invalidated', async () => {
  let clock = 0, reads = 0; const gates = [];
  const pool = new AccountPool({ now: () => clock, quotaTtlMs: 1000, readQuota: account => { reads++; const gate = deferred(); gates.push(gate); return gate.promise.then(() => ({ account, n: reads })); } });
  const both = Promise.all([pool.quota('a'), pool.quota('a')]);
  await settle(); assert.equal(reads, 1, 'two askers, one reading'); gates[0].resolve();
  assert.deepEqual(await both, [{ account: 'a', n: 1 }, { account: 'a', n: 1 }]);
  assert.deepEqual(await pool.quota('a'), { account: 'a', n: 1 }); assert.equal(reads, 1, 'kept');
  clock = 999; await pool.quota('a'); assert.equal(reads, 1);
  clock = 1000; const expired = pool.quota('a'); await settle(); gates[1].resolve(); assert.deepEqual(await expired, { account: 'a', n: 2 });
  pool.invalidateQuota('a'); const anew = pool.quota('a'); await settle(); assert.equal(reads, 3); gates[2].resolve(); await anew;
  // A reading under way when it is invalidated is not kept.
  const stale = pool.quota('b'); await settle(); pool.invalidateQuota('b'); gates[3].resolve(); await stale;
  const fresh = pool.quota('b'); await settle(); assert.equal(reads, 5); gates[4].resolve(); await fresh;
});

test('a failed reading leaves the login as it was found and says what kind of failure it was', async () => {
  let fail = null;
  const pool = new AccountPool({ readQuota: async () => { if (fail) throw new Error(fail); return {}; } });
  await pool.quota('a', { force: true });
  fail = 'Codex 没有答复';
  await assert.rejects(pool.quota('a', { force: true }), TransientError);
  assert.deepEqual(pool.statusSnapshot().accounts.map(a => [a.accountId, a.signedIn, a.fault]), [['a', true, 'transient']]);
  fail = 'refresh_token_reused';
  await assert.rejects(pool.quota('a', { force: true }), SignInAgain);
  assert.deepEqual(pool.statusSnapshot().accounts.map(a => [a.signedIn, a.fault]), [[false, 'sign_in_again']]);
});

test('with the processes taken, a token lease goes ahead of the quota readings waiting, and one slot stays for it', async () => {
  const started = [], gates = new Map();
  const hold = (kind, id) => { started.push(`${kind}:${id}`); const gate = deferred(); gates.set(`${kind}:${id}`, gate); return gate.promise.then(() => ({ id })); };
  const pool = new AccountPool({ maxConcurrency: 2, readQuota: id => hold('quota', id), leaseTokens: id => hold('lease', id) });
  const quotas = ['a', 'b', 'c'].map(id => pool.quota(id).catch(() => {}));
  await settle(); assert.deepEqual(started, ['quota:a'], 'readings leave a slot for tokens');
  const lease = pool.lease('z'); await settle();
  assert.deepEqual(started, ['quota:a', 'lease:z'], 'the lease is not stuck behind the slow reading');
  gates.get('lease:z').resolve(); assert.deepEqual(await lease, { id: 'z' });
  await settle(); assert.deepEqual(started, ['quota:a', 'lease:z'], 'a second reading waits for the first, not for the lease');
  // Full slots: a queued lease starts before the readings queued earlier.
  const second = pool.lease('y'); await settle(); assert.equal(started.at(-1), 'lease:y');
  const third = pool.lease('x'); await settle(); assert.deepEqual(started.slice(-1), ['lease:y'], 'both processes are taken');
  gates.get('quota:a').resolve(); await settle();
  assert.deepEqual(started.slice(-2), ['lease:y', 'lease:x']); assert.ok(!started.includes('quota:b'));
  gates.get('lease:y').resolve(); await settle(); assert.equal(started.at(-1), 'quota:b');
  for (const gate of gates.values()) gate.resolve();
  await Promise.all([second, third]); await settle(); assert.ok(started.includes('quota:c'));
  for (const gate of gates.values()) gate.resolve();
  await Promise.all(quotas);
  // Alone, the pool's one process also reads quota.
  const single = new AccountPool({ maxConcurrency: 1, readQuota: async () => ({ ok: true }) });
  assert.deepEqual(await single.quota('a'), { ok: true });
});

test('a cooldown is recorded without secrets, runs to its end and is then forgotten', async () => {
  let clock = 1_000_000;
  const pool = new AccountPool({ now: () => clock, rateLimitCooldownMs: 60_000, exhaustedCooldownMs: 600_000 });
  assert.equal(pool.getCooldown('a'), null);
  pool.reportFault({ accountId: 'a', kind: 'rate_limited', model: 'gpt-x', message: 'slow down Bearer SECRET-VALUE eyJhbGciOi.eyJzdWIiOiIx.c2ln' });
  const rate = pool.getCooldown('a');
  assert.deepEqual([rate.kind, rate.remainingMs, rate.model], ['rate_limited', 60_000, 'gpt-x']);
  assert.ok(!JSON.stringify(pool.statusSnapshot()).match(/SECRET-VALUE|eyJ|accessToken|refresh_token|id_token/));
  pool.reportFault({ accountId: 'b', kind: 'rate_limited', retryAfterMs: 1500 }); assert.equal(pool.getCooldown('b').remainingMs, 1500);
  pool.reportFault({ accountId: 'c', kind: 'quota_exhausted', resetAt: new Date(clock + 3_600_000).toISOString() });
  assert.equal(pool.getCooldown('c').remainingMs, 3_600_000);
  pool.reportFault({ accountId: 'd', kind: 'quota_exhausted' }); assert.equal(pool.getCooldown('d').remainingMs, 600_000);
  // A shorter one does not shorten a longer one.
  pool.reportFault({ accountId: 'c', kind: 'rate_limited' }); assert.equal(pool.getCooldown('c').kind, 'quota_exhausted');
  clock += 1500; assert.equal(pool.getCooldown('b'), null);
  clock += 60_000; assert.equal(pool.getCooldown('a'), null);
  assert.deepEqual(pool.statusSnapshot().accounts.map(a => a.accountId).sort(), ['c', 'd']);
  clock += 3_600_000; assert.deepEqual(pool.statusSnapshot(), { accounts: [] });
  assert.throws(() => pool.reportFault({ accountId: 'a', kind: 'bogus' }));
  // A wait out of range (more than 30 days, or past what a time can say) is refused whole: nothing is kept, and nothing after is harmed.
  const fresh = new AccountPool({ now: () => clock });
  for (const retryAfterMs of [Number.MAX_SAFE_INTEGER, MAX_RETRY_AFTER_MS + 1, 1e300]) assert.throws(() => fresh.reportFault({ accountId: 'x', kind: 'rate_limited', retryAfterMs }), /超出范围/);
  assert.throws(() => fresh.reportFault({ accountId: 'x', kind: 'quota_exhausted', retryAfterMs: Number.MAX_SAFE_INTEGER }), /超出范围/);
  assert.deepEqual(fresh.statusSnapshot(), { accounts: [] }); assert.equal(fresh.getCooldown('x'), null);
  assert.equal(fresh.reportFault({ accountId: 'x', kind: 'rate_limited', retryAfterMs: MAX_RETRY_AFTER_MS }).remainingMs, MAX_RETRY_AFTER_MS);
});

test('what the pool says of a failure is said by its kind, and no secret passes through it', async () => {
  const secret = 'token=SECRET-VALUE eyJhbGciOi.eyJzdWIiOiIx.c2ln Bearer SECRET-VALUE';
  let fail;
  const pool = new AccountPool({ readQuota: async () => { throw new Error(fail); }, leaseTokens: async () => { throw new Error(fail); } });
  for (const [text, kind] of [[`429 Too Many Requests ${secret}`, RateLimitError], [`weird failure ${secret}`, TransientError], [`401 Unauthorized ${secret}`, SignInAgain]]) {
    fail = text;
    for (const call of [() => pool.quota('a', { force: true }), () => pool.lease('a')]) {
      const error = await call().catch(error => error);
      assert.ok(error instanceof kind, text);
      assert.ok(!(error.message + JSON.stringify(error)).includes('SECRET-VALUE') && !JSON.stringify(error).includes('eyJ'), text);
    }
  }
  pool.reportFault({ accountId: 'a', kind: 'rate_limited', model: 'gpt-5.1', message: secret });
  pool.reportFault({ accountId: 'b', kind: 'quota_exhausted', model: secret, message: secret });
  const snapshot = pool.statusSnapshot();
  assert.ok(!JSON.stringify(snapshot).match(/SECRET-VALUE|eyJ|message/));
  assert.deepEqual(snapshot.accounts.map(a => [a.accountId, a.cooldown.model]), [['a', 'gpt-5.1'], ['b', undefined]]);
  assert.deepEqual(Object.keys(snapshot.accounts[0].cooldown).sort(), ['kind', 'model', 'remainingMs', 'until']);
});

test('what began before an account was forgotten or its quota invalidated does not write back its login state', async () => {
  const gates = [], pool = new AccountPool({ maxConcurrency: 8,
    readQuota: () => { const gate = deferred(); gates.push(gate); return gate.promise; }, leaseTokens: () => { const gate = deferred(); gates.push(gate); return gate.promise; } });
  const states = () => pool.statusSnapshot().accounts.map(a => [a.accountId, a.signedIn, a.fault, a.quotaAt]);
  const ends = [];
  const run = (call, how) => { const p = call().then(() => ends.push(how), () => ends.push(how)); return p; };
  // Succeeding and failing readings and leases, begun, then the account forgotten or invalidated, then they end.
  const all = [run(() => pool.quota('a'), 'quota ok'), run(() => pool.lease('a'), 'lease ok'), run(() => pool.quota('b'), 'quota fail'), run(() => pool.lease('b'), 'lease fail'),
    run(() => pool.quota('c'), 'quota ok'), run(() => pool.lease('c'), 'lease fail')];
  await settle(); assert.equal(gates.length, 6);
  pool.forget('a'); pool.invalidateQuota('b'); pool.invalidateQuota();
  gates[0].resolve({}); gates[1].resolve({ tokens: {} }); gates[2].reject(new Error('401 Unauthorized')); gates[3].reject(new Error('401 Unauthorized'));
  gates[4].resolve({}); gates[5].reject(new Error('401 Unauthorized'));
  await Promise.all(all);
  assert.deepEqual(states(), [], 'nothing written, for all of them');
  // A reading begun after is kept as usual.
  const after = pool.quota('a'); await settle(); gates[6].resolve({}); await after;
  assert.deepEqual(states().map(([id, signedIn]) => [id, signedIn]), [['a', true]]);
  // Invalidating an account that has nothing yet also ends what is under way for it.
  const late = pool.lease('d'); await settle(); pool.invalidateQuota('d'); gates[7].resolve({}); await late;
  assert.deepEqual(states().map(([id]) => id), ['a']);
});

test('the pool makes every failure anew, said by its kind, and keeps no model name shaped like a token', async () => {
  const given = new RateLimitError('429 token=SECRET-VALUE', { retryAfterMs: 1500, resetAt: '2030-01-01T00:00:00Z' });
  const pool = new AccountPool({ readQuota: async () => { throw given; }, leaseTokens: async () => { throw given; } });
  for (const call of [() => pool.quota('a', { force: true }), () => pool.lease('a')]) {
    const error = await call().catch(error => error);
    assert.ok(error instanceof RateLimitError && error !== given);
    assert.deepEqual([error.message, error.retryAfterMs, error.resetAt], [RateLimitError.text, 1500, '2030-01-01T00:00:00.000Z']);
    assert.ok(!(error.message + JSON.stringify(error)).includes('SECRET-VALUE'));
  }
  pool.reportFault({ accountId: 'a', kind: 'rate_limited', model: 'aaa.bbb.ccc' });
  pool.reportFault({ accountId: 'b', kind: 'rate_limited', model: 'gpt-5.1' });
  assert.deepEqual(pool.statusSnapshot().accounts.map(a => [a.accountId, a.cooldown.model]), [['a', undefined], ['b', 'gpt-5.1']]);
});

test('what an unrecognized failure is called is the same to the caller and in the status', async () => {
  const pool = new AccountPool({ readQuota: async () => { throw new Error('something odd'); }, leaseTokens: async () => { throw new TypeError('also odd'); } });
  for (const call of [() => pool.quota('a', { force: true }), () => pool.lease('b')]) {
    const error = await call().catch(error => error); assert.ok(error instanceof TransientError); assert.equal(error.code, 'transient');
  }
  assert.deepEqual(pool.statusSnapshot().accounts.map(a => [a.accountId, a.fault]), [['a', 'transient'], ['b', 'transient']]);
});

test('an HTTP status given as such decides the kind of a failure, and a 401 in the words counts only as a status', () => {
  const words = 'Rate limit reached. Requested 401 tokens.';
  for (const error of [Object.assign(new Error(words), { status: 429 }), { message: words, data: { httpStatusCode: 429 } }, new Error(words)]) {
    assert.equal(needsSignIn(error), false, JSON.stringify(error));
    assert.ok(faultOf(error) instanceof RateLimitError, JSON.stringify(error));
  }
  assert.ok(faultOf(Object.assign(new Error('You exceeded your current quota'), { status: 429 })) instanceof QuotaExhaustedError);
  const failing = Object.assign(new Error('upstream unauthorized'), { status: 503 });
  assert.equal(needsSignIn(failing), false); assert.ok(faultOf(failing) instanceof TransientError);
  assert.ok(faultOf(Object.assign(new Error('Rate limit reached'), { status: 401 })) instanceof SignInAgain);
  const forbidden = Object.assign(new Error('rate limit reached'), { status: 403 });
  assert.equal(faultOf(forbidden), null, 'any other status is none of the four, whatever its words');
  assert.ok(faultOf({ message: 'rate limit reached', data: { httpStatusCode: 403, codexErrorInfo: 'usageLimitExceeded' } }) instanceof QuotaExhaustedError);
  for (const text of ['HTTP 401 Unauthorized', 'unexpected status 401', 'status code: 401', 'refresh_token_reused']) {
    assert.equal(needsSignIn(new Error(text)), true, text);
    assert.ok(faultOf(new Error(text)) instanceof SignInAgain, text);
  }
});

test('the quota the status says of several limits names them by their place, never by what Codex called them', () => {
  const result = { rateLimitsByLimitId: {
    'owner@example.com': { limitId: 'owner@example.com', limitName: 'Team of owner@example.com', primary: { usedPercent: 40, windowDurationMins: 300 } },
    other: { limitId: 'other', primary: { usedPercent: 10, windowDurationMins: 10080 } } } };
  const summary = summarizeQuota(result);
  assert.deepEqual(summary.windows.map(w => [w.label, w.value]), [['额度 1 · 5 小时', '剩余 60%'], ['额度 2 · 7 天', '剩余 90%']]);
  assert.ok(!JSON.stringify(summary).includes('example.com'));
  assert.equal(windows(result)[0].label, 'Team of owner@example.com · 5 小时', 'the resources page still shows the name');
});

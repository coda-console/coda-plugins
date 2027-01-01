// Hosted accounts across machines: the centre and its record, the consumers that find it, tokens over the stream and nothing else,
// who may ask, a centre that cannot be reached, the private socket of each machine, and the module's change of mode. The machines
// are the in-memory `coda` of test/helpers/mock-coda.mjs, joined by `openStream`, `query` and `call`; the accounts are stand-ins
// (or the real manager over a temporary directory), time is the test's, nothing reaches Codex, the network or ~/.codex.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { pluginDir } from '../plugin.mjs';
import { activate, deactivate } from '../../../plugins/codex/main.mjs';
import { QuotaExhaustedError, RateLimitError, SignInAgain, TransientError } from '../../../plugins/codex/lib/errors.mjs';
import { CodexHub, serveAccountPool } from '../../../plugins/codex/lib/hub.mjs';
import { ADDRESS, AccountIpcServer, createIpcAccountSource, ipcRequest } from '../../../plugins/codex/lib/ipc.mjs';
import { CodexRemote } from '../../../plugins/codex/lib/remote.mjs';
import { KIND, MAX_BODY, MAX_LINE, NoAccount } from '../../../plugins/codex/lib/wire.mjs';
import { MAX_RETRY_AFTER_MS } from '../../../plugins/codex/lib/pool.mjs';
import { NoSelection, identity, leaseTokens, peekAccounts, selection } from '../../../plugins/codex/scripts/manager.mjs';

const protocols = JSON.parse(readFileSync(join(pluginDir('codex'), 'package.json'), 'utf8')).contributes.protocols;
const ACCOUNT = 'a'.repeat(64), OTHER = 'b'.repeat(64), SECRET = 'SECRET-ACCESS-TOKEN', EMAIL = 'me@example.com';
const CODEX = { plugin: 'codex', machine: 'm-consumer' };
const dirs = [];
const temp = prefix => { const dir = mkdtempSync(join(tmpdir(), prefix)); dirs.push(dir); return dir; };
test.after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
// Gives the event loop turns until `check` holds; no clock is waited on.
async function until(check, what = 'the condition') {
  for (let i = 0; i < 5000; i++) { if (await check()) return; await new Promise(resolve => setImmediate(resolve)); }
  throw new Error(`never: ${what}`);
}

// The accounts of a centre as the manager would give them; a lease says what it was asked and hands out a token with more in it than
// may leave (the hub must keep to what Codex takes).
function accounts({ selection = ACCOUNT, list = [{ identity: ACCOUNT, alias: EMAIL }], lease } = {}) {
  const state = { list, selection, leases: [], clock: Date.parse('2030-01-01T00:00:00Z') };
  const deps = {
    at: { state: temp('coda-hosting-'), env: {} }, now: () => state.clock,
    list: async () => state.list, peekAccounts: () => state.list, selection: () => state.selection,
    chosen: async () => {
      const found = state.list.find(a => a.identity === state.selection);
      if (!found) throw new NoSelection('请在「设置 › 环境 › Codex」添加或选择一个 Codex 账号');
      return { id: found.identity, name: found.alias };
    },
    leaseTokens: lease ?? (async (account, at, options) => {
      state.leases.push({ account, ...options });
      return { tokens: { accessToken: SECRET, chatgptAccountId: 'workspace', chatgptPlanType: 'pro', refreshToken: 'REFRESH-LEAK' }, generation: 'g1', expiresAt: state.clock + 3_600_000 };
    }),
    withManagedAccount: async (account, work) => work({ request: async () => ({ rateLimits: { primary: { usedPercent: 1 } } }) }),
  };
  return { state, deps };
}

// A running centre on its own machine.
async function centre(t, { deps = accounts().deps, id = 'centre' } = {}) {
  const mock = createMockCoda({ plugin: { id: 'codex', state: temp('coda-state-'), protocols } });
  const hub = new CodexHub(mock.coda, deps);
  await hub.start();
  const served = await serveAccountPool(mock.coda, () => hub);
  t.after(async () => { await hub.stop(); served.dispose(); mock.close(); });
  const [record] = await mock.coda.list(KIND, { scope: 'local' });
  const ref = { kind: KIND, id: record.id };
  const post = (body, { caller = CODEX } = {}) => mock.stream(ref, 'tokens',
    new Request('http://stream/', { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body), duplex: 'half' }), { caller });
  return { mock, hub, record, ref, post, id, deps };
}

// A machine of the space that sees these centres. `how[name]` makes one unreachable: 'offline' (the stream cannot be opened), '503',
// or 'hang' (no answer until given up on).
async function consumer(t, centres, { host = '', timeoutMs, how = {}, local = false } = {}) {
  const routes = new Map(centres.map(c => [`${c.id}-pool`, c]));
  const records = [...routes].map(([id, c]) => ({ kind: KIND, id, owner: c.id, location: `${c.id}-machine`, spec: {}, status: c.record.status }));
  if (local) records.push({ kind: KIND, id: 'own', owner: TEST_OWNER, location: 'here', spec: {}, status: {} });
  const calls = [];
  const mock = createMockCoda({ plugin: { id: 'codex', state: temp('coda-state-'), protocols }, records,
    openStream: async (ref, name, { method, headers, body, signal } = {}) => {
      const c = routes.get(ref.id), mode = how[c.id];
      calls.push(['openStream', name]);
      if (mode === 'offline') throw Object.assign(new Error('machine offline'), { code: 'unreachable' });
      if (mode === '503') return new Response('bad gateway', { status: 503 });
      if (mode === 'hang') await new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      return c.mock.stream({ kind: KIND, id: c.record.id }, name, new Request('http://stream/', { method, headers, body, signal, duplex: 'half' }), { caller: CODEX });
    } });
  for (const operation of ['query', 'call']) mock.coda[operation] = async (ref, name, input) => {
    calls.push([operation, name]);
    const c = routes.get(ref.id);
    if (how[c.id] === 'offline') throw Object.assign(new Error('machine offline'), { code: 'unreachable' });
    return c.mock.call({ kind: KIND, id: c.record.id }, name, input, { caller: CODEX });
  };
  const remote = new CodexRemote(mock.coda, { host, timeoutMs });
  await remote.start();
  t.after(() => { remote.stop(); mock.close(); });
  return { mock, remote, calls };
}

test('a centre publishes one record that says nothing of the accounts, and withdraws it, its stream and its handlers on stopping', async t => {
  const fake = accounts(), c = await centre(t, { deps: fake.deps });
  const [entry] = await c.mock.coda.list(KIND, { scope: 'local' });
  assert.deepEqual([entry.key, entry.spec, entry.status], ['pool', {}, { ready: true, accountCount: 1, hasSelection: true }]);
  for (const secret of [EMAIL, SECRET, ACCOUNT, 'REFRESH']) assert.ok(!JSON.stringify(entry).includes(secret));
  // The record follows the accounts when it is told (a sign-in, a removal, a switch).
  fake.state.list = [...fake.state.list, { identity: OTHER, alias: 'other@example.com' }]; fake.state.selection = null;
  await c.hub.syncStatus();
  assert.deepEqual((await c.mock.coda.list(KIND, { scope: 'local' }))[0].status, { ready: true, accountCount: 2, hasSelection: false });
  await c.hub.stop();
  assert.deepEqual(await c.mock.coda.list(KIND, { scope: 'local' }), []);
  await assert.rejects(c.post({ op: 'selected' }), { code: 'not_found' });
  await assert.rejects(c.mock.call(c.ref, 'status', {}, { caller: CODEX }), { code: 'not_found' });
  await assert.rejects(c.mock.call(c.ref, 'report-fault', { accountId: ACCOUNT, kind: 'rate_limited' }, { caller: CODEX }), { code: 'not_found' });
});

test('a consumer finds the only centre, says so when there is none or many, and takes the one named by machine ID or name', async t => {
  const a = await centre(t, { id: 'alpha', deps: accounts({ list: [{ identity: ACCOUNT, alias: 'alpha@example.com' }] }).deps });
  const b = await centre(t, { id: 'beta', deps: accounts({ list: [{ identity: OTHER, alias: 'beta@example.com' }], selection: OTHER }).deps });
  assert.deepEqual(await (await consumer(t, [a])).remote.selected(), { id: ACCOUNT, name: 'alpha@example.com' });
  await assert.rejects((await consumer(t, [])).remote.selected(), /没有在线的 Codex 托管机/);
  await assert.rejects((await consumer(t, [a, b])).remote.selected(), /多台 Codex 托管机.*指定托管机/);
  // The consumer's own record (a machine that is a centre too) is never the one used.
  await assert.rejects((await consumer(t, [], { local: true })).remote.selected(), /没有在线的 Codex 托管机/);
  assert.equal((await (await consumer(t, [a, b], { host: 'beta' })).remote.selected()).id, OTHER);
  assert.equal((await (await consumer(t, [a, b], { host: 'alpha-machine' })).remote.selected()).id, ACCOUNT);
  assert.equal((await (await consumer(t, [a, b], { host: 'beta-machine' })).remote.selected()).id, OTHER);
  await assert.rejects((await consumer(t, [a, b], { host: 'ghost' })).remote.selected(), /指定的托管机「ghost」不在线/);
});

test('the chosen account and a short-lived token come over the stream, which is answered once and never cached, and through no call', async t => {
  const fake = accounts(), c = await centre(t, { deps: fake.deps }), m = await consumer(t, [c]);
  assert.deepEqual(await m.remote.selected(), { id: ACCOUNT, name: EMAIL });
  const lease = await m.remote.lease(ACCOUNT, { refresh: true, rejectedGeneration: 'old' });
  assert.deepEqual(lease, { tokens: { accessToken: SECRET, chatgptAccountId: 'workspace', chatgptPlanType: 'pro' }, generation: 'g1', expiresAt: fake.state.clock + 3_600_000 });
  assert.deepEqual(fake.state.leases, [{ account: ACCOUNT, refresh: true, rejectedGeneration: 'old' }]);
  await m.remote.lease(ACCOUNT); assert.deepEqual(fake.state.leases[1], { account: ACCOUNT, refresh: false, rejectedGeneration: undefined });
  assert.deepEqual([...new Set(m.calls.map(([how]) => how))], ['openStream'], 'no token is asked for or given by a call or a query');
  const response = await c.post({ op: 'tokens', account: ACCOUNT });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.ok(!(await response.text()).includes('REFRESH-LEAK'));
  assert.equal((await c.post({ op: 'selected' })).headers.get('cache-control'), 'no-store');
});

test('two machines rejected on the same token renew it once at the centre, and both are given the new one', async t => {
  const dir = temp('coda-hosting-'), state = join(dir, 'state', 'accounts'), id = identity('first');
  await mkdir(join(state, 'accounts', id), { recursive: true });
  await writeFile(join(state, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ identity: id, alias: EMAIL, plan: 'pro' }] }));
  const jwt = value => `x.${Buffer.from(JSON.stringify(value)).toString('base64url')}.x`;
  const put = version => writeFile(join(state, 'accounts', id, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: {
    access_token: jwt({ exp: Date.now() / 1000 + 3600, version, 'https://api.openai.com/auth': { chatgpt_account_id: 'first', chatgpt_plan_type: 'pro' } }),
    id_token: jwt({ email: EMAIL }), refresh_token: `REFRESH-${version}`, account_id: 'first' } }));
  await put('1');
  let renewals = 0;
  const makeServer = () => ({ initialize: async () => {}, close: async () => {}, request: async (method, params) => {
    if (method === 'account/read' && params.refreshToken) { renewals++; await put(`r${renewals}`); }
    return { account: { type: 'chatgpt', email: EMAIL }, workspaceRouting: { chatgptAccountId: 'first' } };
  } });
  const at = { state, native: join(dir, 'native'), env: {} };
  const c = await centre(t, { deps: { ...accounts({ list: [{ identity: id, alias: EMAIL }], selection: id }).deps, at,
    leaseTokens: (account, here, options) => leaseTokens(account, here, { makeServer, ...options }) } });
  const [one, two] = [await consumer(t, [c]), await consumer(t, [c])];
  const old = (await one.remote.lease(id)).generation;
  const [x, y] = await Promise.all([one, two].map(m => m.remote.lease(id, { refresh: true, rejectedGeneration: old })));
  assert.equal(renewals, 1);
  assert.equal(x.generation, y.generation); assert.notEqual(x.generation, old);
  assert.equal(x.tokens.accessToken, y.tokens.accessToken);
});

test('only the Codex plugin is answered, whatever the stream or the call; a body too long or not a request is refused whole', async t => {
  const c = await centre(t);
  const strangers = [{ plugin: 'relay' }, { local: true }, { device: 'phone', role: 'client' }, { friend: { author: 'ed25519:x', channel: 'link:1', scope: 's' } }, null];
  for (const caller of strangers) {
    await assert.rejects(c.post({ op: 'selected' }, { caller }), { code: 'forbidden', effects: 'none' });
    // Coda names no caller of the safe `status` query: one with none is let through (below), only there.
    if (caller) await assert.rejects(c.mock.call(c.ref, 'status', {}, { caller }), { code: 'forbidden', effects: 'none' });
    await assert.rejects(c.mock.call(c.ref, 'report-fault', { accountId: ACCOUNT, kind: 'rate_limited' }, { caller }), { code: 'forbidden', effects: 'none' });
  }
  assert.equal((await c.hub.status()).pool.accounts.length, 0, 'nothing was reported');
  assert.equal((await c.mock.call(c.ref, 'status', {})).ready, true, 'the safe status query Coda names no caller of is answered');
  const refused = async (body, status, code) => {
    const response = await c.post(body);
    assert.equal(response.status, status);
    assert.equal((await response.json()).error.code, code);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  };
  await refused('x'.repeat(MAX_BODY + 1), 413, 'too_large');
  await refused(JSON.stringify({ op: 'tokens', account: ACCOUNT, pad: 'x'.repeat(MAX_BODY) }), 413, 'too_large');
  await refused('{not json', 400, 'invalid_input');
  await refused({ op: 'burn' }, 400, 'invalid_input');
  await refused({ op: 'tokens' }, 400, 'invalid_input');
  await refused({ op: 'tokens', account: ACCOUNT, rejectedGeneration: 7 }, 400, 'invalid_input');
  await refused('null', 400, 'invalid_input');
  assert.equal((await c.post({ op: 'selected' })).status, 200, 'a body of the limit is taken');
  assert.equal((await c.post(JSON.stringify({ op: 'selected', pad: ' '.repeat(MAX_BODY - 40) }))).status, 200);
});

test('a failure crosses to the consumer as its kind, with its times and its fixed words, and nothing the service wrote', async t => {
  const failing = new Error('unexpected status 401 Unauthorized: token SECRET-UPSTREAM-TEXT');
  let next = failing;
  const c = await centre(t, { deps: accounts({ lease: async () => { throw next; } }).deps }), m = await consumer(t, [c]);
  const text = async () => (await c.post({ op: 'tokens', account: ACCOUNT })).text();
  assert.equal((await c.post({ op: 'tokens', account: ACCOUNT })).status, 401);
  assert.ok(!(await text()).includes('SECRET-UPSTREAM-TEXT'));
  await assert.rejects(m.remote.lease(ACCOUNT), error => error instanceof SignInAgain && error.message === SignInAgain.text);
  next = new Error('429 Too Many Requests: try again in 2s');
  assert.equal((await c.post({ op: 'tokens', account: ACCOUNT })).status, 429);
  await assert.rejects(m.remote.lease(ACCOUNT), error => error instanceof RateLimitError && error.retryAfterMs === 2000);
  next = new Error('You hit your usage limit. try again at 2031-02-03T04:05:06Z');
  await assert.rejects(m.remote.lease(ACCOUNT), error => error instanceof QuotaExhaustedError && error.resetAt === '2031-02-03T04:05:06.000Z');
  next = new Error('something nobody knows');
  assert.equal((await c.post({ op: 'tokens', account: ACCOUNT })).status, 503);
  await assert.rejects(m.remote.lease(ACCOUNT), /Codex 暂时不可用/);
  // No account chosen: its own words, not the manager's.
  const none = await centre(t, { deps: accounts({ selection: null }).deps });
  assert.equal((await none.post({ op: 'selected' })).status, 404);
  await assert.rejects((await consumer(t, [none])).remote.selected(), error => error instanceof NoAccount);
});

test('a centre that cannot be reached is said to be, and the consumer takes no login of its own in its place', async t => {
  const c = await centre(t);
  const unreachable = /Codex 托管机「centre-machine」暂时连不上.*不会退回本机的 Codex 登录/;
  await assert.rejects((await consumer(t, [c], { how: { centre: 'offline' } })).remote.selected(), unreachable);
  await assert.rejects((await consumer(t, [c], { how: { centre: 'offline' } })).remote.lease(ACCOUNT), unreachable);
  await assert.rejects((await consumer(t, [c], { how: { centre: '503' } })).remote.lease(ACCOUNT), /HTTP 503.*不会退回本机/);
  await assert.rejects((await consumer(t, [c], { how: { centre: 'hang' }, timeoutMs: 0 })).remote.selected(), /超时.*不会退回本机/);
  const gone = await consumer(t, [c], { how: { centre: 'offline' } });
  await assert.rejects(gone.remote.status(), unreachable);
  await assert.rejects(gone.remote.reportFault({ accountId: ACCOUNT, kind: 'rate_limited' }), unreachable);
  // A centre that has stopped answers nothing (its stream is withdrawn), and says the same.
  const stopped = await consumer(t, [c]);
  await c.hub.stop();
  await assert.rejects(stopped.remote.selected(), unreachable);
});

test('the status is queried and a fault is reported end to end: the cooldown holds, and neither says more than the plugin keeps', async t => {
  const c = await centre(t), m = await consumer(t, [c]);
  const first = await m.remote.status();
  assert.deepEqual(first, { ready: true, accountCount: 1, hasSelection: true, selected: { id: ACCOUNT }, pool: { accounts: [] } });
  assert.ok(!JSON.stringify(first).includes(EMAIL), 'the chosen account is named by its ID alone');
  const cooling = await m.remote.reportFault({ accountId: ACCOUNT, kind: 'rate_limited', retryAfterMs: 5000, model: 'gpt-5', message: `Bearer ${SECRET}`, extra: 1 });
  assert.deepEqual(cooling, { kind: 'rate_limited', model: 'gpt-5', until: '2030-01-01T00:00:05.000Z', remainingMs: 5000 });
  const { pool } = await m.remote.status();
  assert.ok(!JSON.stringify(await m.remote.status()).includes(EMAIL));
  assert.deepEqual(pool.accounts.map(a => [a.accountId, a.cooldown?.kind]), [[ACCOUNT, 'rate_limited']]);
  assert.ok(!JSON.stringify(pool).includes(SECRET));
  const exhausted = await m.remote.reportFault({ accountId: ACCOUNT, kind: 'quota_exhausted', resetAt: '2030-01-01T01:00:00Z' });
  assert.equal(exhausted.kind, 'quota_exhausted'); assert.equal(exhausted.remainingMs, 3_600_000);
  // A report that says more than the protocol allows is refused at the centre, with nothing kept of it.
  await assert.rejects(c.mock.call(c.ref, 'report-fault', { accountId: ACCOUNT, kind: 'rate_limited', message: 'free text' }, { caller: CODEX }), { code: 'invalid_input' });
});

test('the private socket serves the centre and a consumer alike, keeps to its mode and path, and leaves nothing behind on stopping', async t => {
  const fake = accounts(), c = await centre(t, { deps: fake.deps }), state = temp('coda-socket-');
  const server = new AccountIpcServer(state, c.hub);
  await server.start();
  t.after(() => server.stop());
  const socket = readFileSync(join(state, ADDRESS), 'utf8');
  assert.equal(socket, server.socket);
  assert.equal(statSync(socket).mode & 0o777, 0o600); assert.equal(statSync(dirname(socket)).mode & 0o777, 0o700);
  assert.deepEqual(await ipcRequest(state, { op: 'selected' }), { id: ACCOUNT, name: EMAIL });
  const lease = await ipcRequest(state, { op: 'lease', account: ACCOUNT, refresh: true, rejectedGeneration: 'g0' });
  assert.deepEqual([lease.tokens.accessToken, lease.generation], [SECRET, 'g1']);
  assert.ok(!JSON.stringify(lease).includes('REFRESH-LEAK'));
  const source = createIpcAccountSource(state);
  assert.deepEqual(await source.selected(), { id: ACCOUNT, name: EMAIL });
  assert.deepEqual(await source.tokens(ACCOUNT, { refresh: true, rejectedGeneration: 'g1' }),
    { tokens: { accessToken: SECRET, chatgptAccountId: 'workspace', chatgptPlanType: 'pro' }, generation: 'g1', expiresAt: fake.state.clock + 3_600_000 });
  assert.deepEqual(fake.state.leases.map(({ refresh, rejectedGeneration }) => [refresh, rejectedGeneration]), [[true, 'g0'], [true, 'g1']]);
  assert.equal((await source.reportFault({ accountId: ACCOUNT, kind: 'quota_exhausted', message: SECRET })).kind, 'quota_exhausted');
  assert.deepEqual(await ipcRequest(state, { op: 'quota', account: ACCOUNT }), { rateLimits: { primary: { usedPercent: 1 } } });
  assert.equal((await ipcRequest(state, { op: 'status' })).pool.accounts.length, 1);
  fake.state.list = []; fake.state.selection = null;
  await ipcRequest(state, { op: 'invalidate', account: ACCOUNT }); await ipcRequest(state, { op: 'forget', account: ACCOUNT });
  assert.equal((await c.mock.coda.list(KIND, { scope: 'local' }))[0].status.accountCount, 0, 'the record follows a removal');
  assert.deepEqual((await ipcRequest(state, { op: 'status' })).pool.accounts, [], 'a forgotten account is no longer reported');
  await assert.rejects(ipcRequest(state, { op: 'selected' }), error => error instanceof NoAccount);
  await assert.rejects(ipcRequest(state, { op: 'burn' }), { code: 'invalid_input' });
  await assert.rejects(ipcRequest(state, { op: 'lease' }), { code: 'invalid_input' });
  // A line past the limit is answered and ends the connection, and the service goes on.
  const flood = connect(socket);
  flood.on('error', () => {}); flood.resume();
  await new Promise(resolve => { flood.once('close', resolve); flood.write('x'.repeat(MAX_LINE + 1)); });
  assert.deepEqual(await ipcRequest(state, { op: 'selected' }).catch(error => error.code), 'no_account');
  await server.stop();
  assert.equal(existsSync(dirname(socket)), false);
  assert.equal(readFileSync(join(state, ADDRESS), 'utf8'), socket, 'the address stays for the next generation to replace');
  await assert.rejects(ipcRequest(state, { op: 'selected' }), /账号服务没有运行/);
  await assert.rejects(ipcRequest(temp('coda-empty-'), { op: 'selected' }), /账号服务没有运行/);
  await server.stop();
});

test('a socket in front of a consumer carries a failure as it is said, and refuses what only a centre keeps', async t => {
  const c = await centre(t), m = await consumer(t, [c], { how: { centre: 'offline' } }), state = temp('coda-socket-');
  const server = new AccountIpcServer(state, m.remote);
  await server.start();
  t.after(() => server.stop());
  await assert.rejects(ipcRequest(state, { op: 'selected' }), /不会退回本机的 Codex 登录/);
  await assert.rejects(ipcRequest(state, { op: 'quota', account: ACCOUNT }), { code: 'unsupported' });
  await assert.rejects(ipcRequest(state, { op: 'forget', account: ACCOUNT }), { code: 'unsupported' });
  const ok = await consumer(t, [c]), liveState = temp('coda-socket-'), live = new AccountIpcServer(liveState, ok.remote);
  await live.start();
  t.after(() => live.stop());
  assert.deepEqual(await createIpcAccountSource(liveState).selected(), { id: ACCOUNT, name: EMAIL });
});

test('a consumer quota notification refreshes the host accounts after a switch', async t => {
  const fake = accounts({ list: [{ identity: ACCOUNT, alias: EMAIL }, { identity: OTHER, alias: 'other@example.com' }] });
  const percentages = new Map([[ACCOUNT, 10], [OTHER, 20]]);
  fake.deps.withManagedAccount = (account, work) => work({ request: async () => ({ rateLimits: { primary: { usedPercent: percentages.get(account) } } }) });
  const c = await centre(t, { deps: fake.deps });
  const consumerState = temp('coda-quota-');
  const { remote, calls } = await consumer(t, [c]);
  const consumerIpc = new AccountIpcServer(consumerState, remote);
  t.after(() => consumerIpc.stop());
  await consumerIpc.start();
  const used = async account => (await c.hub.quota(account)).rateLimits.primary.usedPercent;
  assert.deepEqual(await Promise.all([used(ACCOUNT), used(OTHER)]), [10, 20]);

  fake.state.selection = OTHER;
  percentages.set(ACCOUNT, 12);
  await ipcRequest(consumerState, { op: 'refresh-quota' });
  assert.deepEqual(calls, [['call', 'refresh-quota']]);
  assert.deepEqual(await Promise.all([used(ACCOUNT), used(OTHER)]), [12, 20]);
  await assert.rejects(c.mock.call(c.ref, 'refresh-quota', {}, { caller: { ...CODEX, plugin: 'other' } }), { code: 'forbidden' });
});

test('the module follows the mode setting: local only requests quota refresh, host serves, remote consumes, and a quick run of changes ends in the last', async t => {
  const fake = accounts(), state = temp('coda-state-');
  const mock = createMockCoda({ plugin: { id: 'codex', state, protocols }, settings: { 'codex.accountHosting': 'local' } });
  // Other test files may create account sockets concurrently in the system temp directory.
  const socketRoot = temp('codex-ipc-'), originalTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = socketRoot;
  t.after(async () => {
    try { await deactivate(); } finally {
      if (originalTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = originalTmpdir;
      mock.close();
    }
  });
  const kind = 'coda/resource@1';
  const [login] = await mock.coda.replace(kind, [{ key: 'login', spec: { type: 'login', title: 'Codex', resources: [] } }]);
  const refreshes = [];
  mock.coda.call = async (...args) => { refreshes.push(args); };
  await activate(mock.coda, { hub: fake.deps, remote: { timeoutMs: 0 } });
  const records = () => mock.coda.list(KIND, { scope: 'local' });
  // A change is done when the module has finished with it: the setting is heard and what it asked for is up or down.
  const change = async next => { await mock.setSettings(next); await mock.settled(); };
  const address = () => readFileSync(join(state, ADDRESS), 'utf8');
  const sockets = () => readdirSync(socketRoot).map(name => join(socketRoot, name));
  assert.deepEqual(await records(), []); assert.deepEqual(sockets(), [dirname(address())]);
  await ipcRequest(state, { op: 'refresh-quota' });
  assert.deepEqual(refreshes, [[{ kind, id: login.id }, 'act', { action: 'refresh-quota', args: {} }]]);
  await change({ 'codex.accountHosting': 'host' });
  assert.equal((await records()).length, 1); assert.equal(existsSync(join(state, ADDRESS)), true);
  const hosting = address();
  await ipcRequest(state, { op: 'refresh-quota' });
  assert.equal(refreshes.length, 2);
  assert.deepEqual(await ipcRequest(state, { op: 'selected' }), { id: ACCOUNT, name: EMAIL });
  await change({ 'codex.accountHosting': 'remote', 'codex.accountHost': 'ghost' });
  assert.equal((await records()).length, 0); assert.notEqual(address(), hosting);
  assert.equal(existsSync(dirname(hosting)), false, 'the centre\'s socket is gone');
  await assert.rejects(ipcRequest(state, { op: 'selected' }), /指定的托管机「ghost」不在线/);
  // Only the host named changes: the consumer is made anew, asking for the new one.
  const consuming = address();
  await change({ 'codex.accountHosting': 'remote', 'codex.accountHost': 'phantom' });
  assert.notEqual(address(), consuming);
  assert.equal(existsSync(dirname(consuming)), false);
  await assert.rejects(ipcRequest(state, { op: 'selected' }), /「phantom」/);
  // Nothing changes when nothing was asked for differently (the host named means nothing to a centre).
  const consuming2 = address();
  await change({ 'codex.accountHosting': 'host', 'codex.accountHost': 'one' });
  assert.equal((await records()).length, 1); assert.notEqual(address(), consuming2);
  const again = address();
  await mock.setSettings({ 'codex.accountHosting': 'host', 'codex.accountHost': 'two', 'codex.multipleAccounts': true });
  await change({ 'codex.accountHosting': 'host' });
  assert.equal(address(), again);
  // A run of changes: each is applied in order, the last stands (a consumer asking for `final`), and no socket directory of an earlier one is left.
  // All of them are queued before the module has done with the first; the wait is for the last.
  for (const hosting of ['remote', 'host', 'local', 'remote', 'host', 'local']) mock.setSettings({ 'codex.accountHosting': hosting });
  mock.setSettings({ 'codex.accountHosting': 'remote', 'codex.accountHost': 'final' });
  await mock.settled();
  await assert.rejects(ipcRequest(state, { op: 'selected' }), /「final」/);
  assert.deepEqual(await records(), []); assert.deepEqual(sockets(), [dirname(address())]);
  await change({ 'codex.accountHosting': 'host' });
  assert.deepEqual(await ipcRequest(state, { op: 'selected' }), { id: ACCOUNT, name: EMAIL });
  assert.equal((await records()).length, 1); assert.deepEqual(sockets(), [dirname(address())]);
  await change({ 'codex.accountHosting': 'local' });
  assert.deepEqual(await records(), []); assert.deepEqual(sockets(), [dirname(address())]);
  await assert.rejects(ipcRequest(state, { op: 'selected' }), { code: 'unsupported' });
  // Stopping withdraws what runs, and the settings are no longer heard.
  await change({ 'codex.accountHosting': 'host' });
  assert.equal((await records()).length, 1);
  const last = address();
  await deactivate();
  assert.deepEqual(await records(), []); assert.equal(existsSync(dirname(last)), false);
  await assert.rejects(mock.stream({ kind: KIND, id: 'x' }, 'tokens', new Request('http://stream/', { method: 'POST', body: '{}', duplex: 'half' }), { caller: CODEX }), { code: 'not_found' });
  await mock.setSettings({ 'codex.accountHosting': 'host' });
  await mock.settled();
  assert.deepEqual(await records(), []);
  await deactivate();
});

test('the operations and the stream the manifest declares are registered in every mode: refused as not hosted unless this machine is the centre', async t => {
  const fake = accounts(), reads = [], deps = { ...fake.deps };
  for (const name of ['chosen', 'list', 'peekAccounts', 'selection', 'leaseTokens']) deps[name] = (...args) => { reads.push(name); return fake.deps[name](...args); };
  const state = temp('coda-state-'), mock = createMockCoda({ plugin: { id: 'codex', state, protocols }, settings: { 'codex.accountHosting': 'local' } });
  const written = [], replace = mock.coda.replace;
  mock.coda.replace = (kind, items) => { written.push(...items); return replace(kind, items); };
  await activate(mock.coda, { hub: deps, remote: { timeoutMs: 0 } });
  t.after(async () => { await deactivate(); mock.close(); });
  const ref = { kind: KIND, id: 'x' };
  const fault = { accountId: ACCOUNT, kind: 'rate_limited' };
  const post = caller => mock.stream(ref, 'tokens', new Request('http://stream/', { method: 'POST', body: JSON.stringify({ op: 'selected' }), duplex: 'half' }), { caller });
  const notHosted = async () => {
    await assert.rejects(mock.call(ref, 'status', {}, { caller: CODEX }), { code: 'not_found', message: /未开启 Codex 空间集中托管/ });
    await assert.rejects(mock.call(ref, 'report-fault', fault, { caller: CODEX }), { code: 'not_found' });
    await assert.rejects(post(CODEX), { code: 'not_found' });
    for (const caller of [{ plugin: 'other', machine: 'm' }, { local: true }]) {
      await assert.rejects(mock.call(ref, 'status', {}, { caller }), { code: 'forbidden' });
      await assert.rejects(mock.call(ref, 'report-fault', fault, { caller }), { code: 'forbidden' });
      await assert.rejects(post(caller), { code: 'forbidden' });
    }
    assert.deepEqual([reads, written, await mock.coda.list(KIND, { scope: 'local' })], [[], [], []], 'no account was read, no record was written');
    assert.equal(existsSync(join(state, 'accounts')), false);
  };
  await notHosted();
  await mock.setSettings({ 'codex.accountHosting': 'remote', 'codex.accountHost': 'ghost' });
  await mock.settled();
  await assert.rejects(ipcRequest(state, { op: 'selected' }), /「ghost」/);
  await notHosted();
  await mock.setSettings({ 'codex.accountHosting': 'host' });
  await mock.settled();
  assert.equal((await mock.call(ref, 'status', {}, { caller: CODEX })).ready, true);
  assert.equal((await mock.call(ref, 'report-fault', fault, { caller: CODEX })).kind, 'rate_limited');
  assert.deepEqual(await (await post(CODEX)).json(), { selected: { id: ACCOUNT, name: EMAIL } });
  await assert.rejects(mock.call(ref, 'status', {}, { caller: { plugin: 'other', machine: 'm' } }), { code: 'forbidden' });
  await mock.setSettings({ 'codex.accountHosting': 'local' });
  await mock.settled();
  assert.deepEqual(await mock.coda.list(KIND, { scope: 'local' }), []);
  await assert.rejects(mock.call(ref, 'status', {}, { caller: CODEX }), { code: 'not_found' });
  await assert.rejects(post(CODEX), { code: 'not_found' });
  await deactivate();
  for (const call of [mock.call(ref, 'status', {}, { caller: CODEX }), mock.call(ref, 'report-fault', fault, { caller: CODEX }), post(CODEX)]) await assert.rejects(call, { code: 'not_found', message: /没有登记/ });
});

test('deactivating waits for the registrations to be withdrawn, and withdraws the rest when one fails', async t => {
  const start = async () => {
    const mock = createMockCoda({ plugin: { id: 'codex', state: temp('coda-state-'), protocols }, settings: { 'codex.accountHosting': 'local' } });
    const stream = mock.coda.stream, gate = { opened: Promise.withResolvers(), fail: false };
    mock.coda.stream = async (...args) => {
      const served = await stream(...args), dispose = served.dispose;
      served.dispose = async () => { await gate.opened.promise; if (gate.fail) throw new Error('cannot dispose'); return dispose.call(served); };
      return served;
    };
    await activate(mock.coda, { hub: accounts().deps });
    return { mock, gate };
  };
  const ref = { kind: KIND, id: 'x' };
  const slow = await start();
  t.after(async () => { slow.gate.opened.resolve(); await deactivate(); slow.mock.close(); });
  let returned = false;
  const deactivating = deactivate().then(() => { returned = true; });
  for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(returned, false, 'it has not returned while the stream is being withdrawn');
  slow.gate.opened.resolve();
  await deactivating;
  await assert.rejects(slow.mock.call(ref, 'status', {}, { caller: CODEX }), { message: /没有登记/ });
  const broken = await start();
  t.after(() => broken.mock.close());
  broken.gate.fail = true; broken.gate.opened.resolve();
  await assert.rejects(deactivate(), /cannot dispose/);
  await assert.rejects(broken.mock.call(ref, 'status', {}, { caller: CODEX }), { message: /没有登记/ }, 'the handlers were withdrawn all the same');
  broken.gate.fail = false;
  await deactivate();
  await assert.rejects(broken.mock.stream(ref, 'tokens', new Request('http://stream/', { method: 'POST', body: '{}', duplex: 'half' }), { caller: CODEX }), { message: /没有登记/ });
});

test('a request whose body arrives after this machine stopped being the centre is refused, and no account is read or leased', async t => {
  const fake = accounts(), reads = [], deps = { ...fake.deps };
  for (const name of ['chosen', 'list', 'peekAccounts', 'selection', 'leaseTokens']) deps[name] = (...args) => { reads.push(name); return fake.deps[name](...args); };
  const mock = createMockCoda({ plugin: { id: 'codex', state: temp('coda-state-'), protocols }, settings: { 'codex.accountHosting': 'host' } });
  await activate(mock.coda, { hub: deps });
  t.after(async () => { await deactivate(); mock.close(); });
  const ref = { kind: KIND, id: 'x' }, text = new TextEncoder();
  await mock.call(ref, 'status', {}, { caller: CODEX });
  reads.length = 0;
  let body;
  const pending = mock.stream(ref, 'tokens', new Request('http://stream/', { method: 'POST', duplex: 'half', body: new ReadableStream({ start(controller) { body = controller; } }) }), { caller: CODEX });
  const settled = assert.rejects(pending, { code: 'not_found', message: /未开启 Codex 空间集中托管/ });
  body.enqueue(text.encode('{"op":"sel'));
  for (let i = 0; i < 50; i++) await new Promise(resolve => setImmediate(resolve));
  await mock.setSettings({ 'codex.accountHosting': 'local' });
  await mock.settled();
  assert.deepEqual(await mock.coda.list(KIND, { scope: 'local' }), []);
  reads.length = 0;
  body.enqueue(text.encode('ected"}')); body.close();
  await settled;
  assert.deepEqual(reads, [], 'nothing was read or leased');
});

test('a status query only reads: it imports no login, writes no file and does not touch the record', async t => {
  const dir = temp('coda-hosting-'), native = join(dir, 'native'), state = join(dir, 'state', 'accounts');
  await mkdir(native, { recursive: true }); await mkdir(state, { recursive: true });
  await writeFile(join(native, 'auth.json'), JSON.stringify({ tokens: { access_token: 'x', refresh_token: 'y' } }));
  assert.deepEqual(peekAccounts({ state, native, env: {} }), []);
  await writeFile(join(state, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ identity: ACCOUNT, alias: EMAIL }] }));
  await writeFile(join(state, 'selection.json'), JSON.stringify({ account: ACCOUNT }));
  assert.deepEqual(peekAccounts({ state, native, env: {} }).map(a => a.identity), [ACCOUNT]);
  await rm(join(state, 'accounts.json'));
  let imports = 0;
  const { deps } = accounts(), list = async () => { imports++; return []; };
  const c = await centre(t, { deps: { ...deps, at: { state, native, env: {} }, list, peekAccounts, selection } });
  const baseline = imports;
  const replaced = [];
  const replace = c.mock.coda.replace;
  c.mock.coda.replace = (...args) => { replaced.push(args); return replace(...args); };
  const status = await (await consumer(t, [c])).remote.status();
  assert.deepEqual([status.ready, status.accountCount, status.hasSelection, status.selected], [true, 0, false, null]);
  assert.deepEqual([imports, replaced.length], [baseline, 0], 'neither the accounts were read through the importing path, nor was the record written');
  assert.equal(existsSync(join(state, 'accounts.json')), false, 'nothing was imported from the machine\'s own login');
});

test('a centre that could not withdraw its record answers nothing and finishes withdrawing on the next try', async t => {
  const c = await centre(t);
  const remove = c.mock.coda.delete;
  let failures = 1;
  c.mock.coda.delete = async (...args) => { if (failures-- > 0) throw new Error('backend busy'); return remove(...args); };
  await assert.rejects(c.hub.stop(), /backend busy/);
  assert.equal((await c.mock.coda.list(KIND, { scope: 'local' })).length, 1, 'the record is still there');
  await assert.rejects(c.post({ op: 'selected' }), { code: 'not_found' }, 'the stream and the handlers are withdrawn all the same');
  await c.hub.stop();
  assert.deepEqual(await c.mock.coda.list(KIND, { scope: 'local' }), []);
  await assert.rejects(c.mock.call(c.ref, 'status', {}, { caller: CODEX }), { code: 'not_found' });
});

test('a mode change whose socket will not stop still stops the centre, and the failed stop is tried again by the next change', async t => {
  const state = temp('coda-state-'), mock = createMockCoda({ plugin: { id: 'codex', state, protocols }, settings: { 'codex.accountHosting': 'host' } });
  await activate(mock.coda, { hub: accounts().deps });
  t.after(async () => { await deactivate(); mock.close(); });
  const records = () => mock.coda.list(KIND, { scope: 'local' });
  assert.equal((await records()).length, 1);
  const stop = AccountIpcServer.prototype.stop, errors = console.error, said = [];
  let failures = 1;
  AccountIpcServer.prototype.stop = async function () { await stop.call(this); if (failures-- > 0) throw new Error('socket stuck'); };
  console.error = (...args) => said.push(args.join(' '));
  t.after(() => { AccountIpcServer.prototype.stop = stop; console.error = errors; });
  await mock.setSettings({ 'codex.accountHosting': 'local' });
  await mock.settled();
  assert.equal(said.length, 1);
  assert.match(said[0], /socket stuck/);
  assert.deepEqual(await records(), [], 'the centre was stopped though the socket was not');
  // The same mode again: the old one was not stopped whole, so it is stopped first, and then the mode starts.
  await mock.setSettings({ 'codex.accountHosting': 'local' });
  await mock.setSettings({ 'codex.accountHosting': 'host' });
  await mock.settled();
  assert.equal((await records()).length, 1); assert.deepEqual(await ipcRequest(state, { op: 'selected' }), { id: ACCOUNT, name: EMAIL });
  // A record that cannot be deleted: kept, said, and withdrawn by the next change.
  const remove = mock.coda.delete;
  let refusals = 1;
  mock.coda.delete = async (...args) => { if (refusals-- > 0) throw new Error('backend busy'); return remove(...args); };
  said.length = 0;
  await mock.setSettings({ 'codex.accountHosting': 'local' });
  await mock.settled();
  assert.equal(said.length, 1);
  assert.match(said[0], /backend busy/); assert.equal((await records()).length, 1);
  await mock.setSettings({ 'codex.accountHosting': 'remote' });
  await mock.settled();
  assert.deepEqual(await records(), []);
});

test('a record left by a run that ended without stopping is withdrawn when the module starts as local or remote, and kept by a centre', async t => {
  const leftover = { spec: {}, status: { ready: true, accountCount: 0, hasSelection: false } };
  for (const mode of ['local', 'remote']) {
    const mock = createMockCoda({ plugin: { id: 'codex', state: temp('coda-state-'), protocols }, settings: { 'codex.accountHosting': mode } });
    await mock.coda.put({ kind: KIND, key: 'pool' }, leftover);
    assert.equal((await mock.coda.list(KIND, { scope: 'local' })).length, 1);
    await activate(mock.coda, { hub: accounts().deps });
    assert.deepEqual(await mock.coda.list(KIND, { scope: 'local' }), [], mode);
    await deactivate(); mock.close();
  }
  const mock = createMockCoda({ plugin: { id: 'codex', state: temp('coda-state-'), protocols }, settings: { 'codex.accountHosting': 'host' } });
  await mock.coda.put({ kind: KIND, key: 'pool' }, leftover);
  await activate(mock.coda, { hub: accounts().deps });
  assert.deepEqual((await mock.coda.list(KIND, { scope: 'local' })).map(e => e.status.accountCount), [1], 'a centre writes its own');
  await deactivate(); mock.close();
});

// A connection of our own making: the bytes come in the pieces the test gives, so that where a socket would cut them is not in question.
function wire(server) {
  const connection = Object.assign(new EventEmitter(), { writable: true, written: [], ended: false,
    setEncoding() {}, write(text) { this.written.push(JSON.parse(text)); }, end() { this.ended = true; }, destroy() { this.ended = true; } });
  server.serve(connection);
  return connection;
}
const kinds = connection => connection.written.map(answer => Object.keys(answer)[0]);

test('a request past the limit, whole or in pieces, is refused unread after what came before it is answered, and nothing in it is done', async t => {
  const c = await centre(t);
  let asked = 0;
  const selected = c.hub.selected.bind(c.hub);
  c.hub.selected = () => { asked++; return selected(); };
  const server = new AccountIpcServer(temp('coda-socket-'), c.hub), ask = `${JSON.stringify({ op: 'selected' })}\n`;
  const big = `${JSON.stringify({ op: 'selected', pad: 'x'.repeat(MAX_LINE) })}\n`;
  assert.ok(Buffer.byteLength(big) > MAX_LINE);
  const run = async (...pieces) => {
    const connection = wire(server);
    for (const piece of pieces) connection.emit('data', piece);
    await until(() => connection.ended, 'the connection ended');
    return connection;
  };
  // A whole line in one piece; in pieces that complete it; in pieces none of which has the newline yet; counted in bytes, not characters.
  for (const pieces of [[big], [big.slice(0, 10), big.slice(10)], [ask, big.slice(0, MAX_LINE + 1), big.slice(MAX_LINE + 1)], [`${JSON.stringify({ op: 'selected', pad: '账'.repeat(MAX_LINE / 3) })}\n`]]) {
    asked = 0;
    const connection = await run(...pieces);
    assert.equal(connection.written.at(-1).error.code, 'too_large');
    assert.equal(asked, pieces[0] === ask ? 1 : 0, 'only what came before was done');
    assert.deepEqual(kinds(connection), pieces[0] === ask ? ['result', 'error'] : ['error']);
  }
  // Too much without a newline, in pieces of any size: said once, and what comes after is let go.
  asked = 0;
  const flood = await run('x'.repeat(MAX_LINE / 2), 'x'.repeat(MAX_LINE / 2 + 1), ask);
  assert.deepEqual(kinds(flood), ['error']); assert.equal(asked, 0);
  // A request that fits is answered, in any pieces.
  const fits = wire(server);
  fits.emit('data', ask.slice(0, 5)); fits.emit('data', ask.slice(5));
  await until(() => fits.written.length === 1, 'the answer');
  assert.deepEqual([asked, fits.ended], [1, false]);
});

test('on a real socket a request past the limit is never done, whatever the pieces the system cuts it in', async t => {
  const c = await centre(t), state = temp('coda-socket-');
  let asked = 0;
  const selected = c.hub.selected.bind(c.hub);
  c.hub.selected = () => { asked++; return selected(); };
  const server = new AccountIpcServer(state, c.hub);
  await server.start();
  t.after(() => server.stop());
  const exchange = text => new Promise(resolve => {
    const connection = connect(server.socket);
    let got = '';
    connection.setEncoding('utf8');
    connection.on('connect', () => connection.write(text));
    connection.on('data', data => { got += data; });
    connection.on('error', () => {});
    connection.on('close', () => resolve(got));
  });
  const got = await exchange(`${JSON.stringify({ op: 'selected', pad: 'x'.repeat(MAX_LINE) })}\n`);
  assert.ok(got === '' || JSON.parse(got).error.code === 'too_large');
  assert.equal(asked, 0);
  assert.deepEqual(await ipcRequest(state, { op: 'selected' }), { id: ACCOUNT, name: EMAIL });
});

test('a cooldown out of range is refused whole, and the pool and the next report are not harmed', async t => {
  const c = await centre(t), state = temp('coda-socket-'), server = new AccountIpcServer(state, c.hub);
  await server.start();
  t.after(() => server.stop());
  for (const retryAfterMs of [Number.MAX_SAFE_INTEGER, MAX_RETRY_AFTER_MS + 1])
    await assert.rejects(ipcRequest(state, { op: 'reportFault', accountId: ACCOUNT, kind: 'rate_limited', retryAfterMs }), { code: 'invalid_input', message: /超出范围/ });
  // The schema of the protocol says the same at the edge of the space.
  await assert.rejects(c.mock.call(c.ref, 'report-fault', { accountId: ACCOUNT, kind: 'rate_limited', retryAfterMs: MAX_RETRY_AFTER_MS + 1 }, { caller: CODEX }), { code: 'invalid_input' });
  assert.deepEqual((await c.hub.status()).pool.accounts, []);
  const ok = await ipcRequest(state, { op: 'reportFault', accountId: ACCOUNT, kind: 'rate_limited', retryAfterMs: MAX_RETRY_AFTER_MS });
  assert.equal(ok.remainingMs, MAX_RETRY_AFTER_MS);
  assert.deepEqual((await ipcRequest(state, { op: 'status' })).pool.accounts.map(a => a.cooldown.kind), ['rate_limited']);
});

test('a centre whose first publication fails takes back the record an earlier run left, and no consumer sees it', async t => {
  const mock = createMockCoda({ plugin: { id: 'codex', state: temp('coda-state-'), protocols }, settings: { 'codex.accountHosting': 'host' } });
  t.after(async () => { await deactivate(); mock.close(); });
  await mock.coda.put({ kind: KIND, key: 'pool' }, { spec: {}, status: { ready: true, accountCount: 3, hasSelection: true } });
  mock.coda.replace = async () => { throw new Error('replace failed'); };
  await assert.rejects(activate(mock.coda, { hub: accounts().deps }), /replace failed/);
  assert.deepEqual(await mock.coda.list(KIND), [], 'the old record is gone from the space');
  await assert.rejects(mock.stream({ kind: KIND, id: 'x' }, 'tokens', new Request('http://stream/', { method: 'POST', body: '{}', duplex: 'half' }), { caller: CODEX }), { code: 'not_found' });
});

test('only the Codex plugin of a backend of the space is admitted; the safe status query is let through when Coda names no caller, and only it', async t => {
  const c = await centre(t), fault = { accountId: ACCOUNT, kind: 'rate_limited' };
  const backend = { plugin: 'codex', machine: 'peer-1', role: 'backend' };
  assert.deepEqual(await (await c.post({ op: 'selected' }, { caller: backend })).json(), { selected: { id: ACCOUNT, name: EMAIL } });
  assert.equal((await c.mock.call(c.ref, 'status', {}, { caller: backend })).ready, true);
  assert.equal((await c.mock.call(c.ref, 'report-fault', fault, { caller: backend })).kind, 'rate_limited');
  const refusedCallers = [{ plugin: 'codex' }, { plugin: 'codex', machine: '' }, { plugin: 'codex', machine: 'peer-1', role: 'client' },
    { plugin: 'codex', machine: 'peer-1', friend: { author: 'ed25519:x', channel: 'link:1', scope: 's' } }, { plugin: 'other', machine: 'peer-1', role: 'backend' }];
  for (const caller of refusedCallers) {
    await assert.rejects(c.post({ op: 'selected' }, { caller }), { code: 'forbidden', effects: 'none' }, JSON.stringify(caller));
    await assert.rejects(c.mock.call(c.ref, 'status', {}, { caller }), { code: 'forbidden', effects: 'none' }, JSON.stringify(caller));
    await assert.rejects(c.mock.call(c.ref, 'report-fault', fault, { caller }), { code: 'forbidden', effects: 'none' }, JSON.stringify(caller));
  }
  const status = await c.mock.call(c.ref, 'status', {});
  assert.deepEqual([status.ready, status.selected], [true, { id: ACCOUNT }]);
  await assert.rejects(c.mock.call(c.ref, 'report-fault', fault), { code: 'forbidden' }, 'a call Coda names no caller of is not let through');
});

test('the status says the last quota reading of an account as its windows and resets only, with nothing else Codex answered', async t => {
  const { deps } = accounts();
  const answer = { rateLimits: { primary: { usedPercent: 73, windowDurationMins: 300, resetsAt: 1893456000 } },
    rateLimitResetCredits: { availableCount: 2, credits: [{ id: 'credit-1', status: 'available', resetType: 'codexRateLimits', expiresAt: 1893459600 }] },
    email: EMAIL, accessToken: SECRET, raw: 'UPSTREAM-RAW' };
  const c = await centre(t, { deps: { ...deps, withManagedAccount: async (account, work) => work({ request: async () => answer }) } }), m = await consumer(t, [c]);
  await c.hub.quota(ACCOUNT);
  for (const status of [await m.remote.status(), await c.mock.call(c.ref, 'status', {})]) {
    const [account] = status.pool.accounts;
    assert.deepEqual(account.quota, { windows: [{ label: '5 小时', value: '剩余 27%', fraction: 0.27, time: '2030-01-01T00:00:00.000Z' }],
      resets: { count: 2, nextExpiresAt: '2030-01-01T01:00:00.000Z' } });
    assert.equal(account.quotaAt, '2030-01-01T00:00:00.000Z');
    for (const secret of [EMAIL, SECRET, 'UPSTREAM-RAW', 'credit-1', 'usedPercent']) assert.ok(!JSON.stringify(status).includes(secret), secret);
  }
  await c.hub.invalidateQuota(ACCOUNT);
  assert.deepEqual((await m.remote.status()).pool.accounts.map(a => a.quota), [null], 'none once the reading is let go');
});

test('a store that cannot be read is not "no account chosen": the centre is not ready, and neither its record nor its status says otherwise', async t => {
  const dir = temp('coda-hosting-'), state = join(dir, 'state', 'accounts'), native = join(dir, 'native');
  await mkdir(state, { recursive: true }); await mkdir(native);
  await writeFile(join(state, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ identity: ACCOUNT, alias: EMAIL }] }));
  await writeFile(join(state, 'selection.json'), JSON.stringify({ account: ACCOUNT }));
  const c = await centre(t, { deps: { at: { state, native, env: {} } } });
  assert.deepEqual(c.record.status, { ready: true, accountCount: 1, hasSelection: true });
  assert.deepEqual(await c.hub.selected(), { id: ACCOUNT, name: EMAIL });
  for (const broken of ['selection.json', 'accounts.json']) {
    const file = join(state, broken), good = readFileSync(file, 'utf8');
    await writeFile(file, '{broken');
    await assert.rejects(c.hub.selected(), error => error instanceof TransientError && !(error instanceof NoAccount), broken);
    assert.equal((await c.post({ op: 'selected' })).status, 503);
    const status = await c.mock.call(c.ref, 'status', {});
    assert.deepEqual([status.ready, status.accountCount, status.hasSelection, status.selected], [false, 0, false, null], broken);
    assert.deepEqual(await c.hub.syncStatus(), { ready: false, accountCount: 0, hasSelection: false }, broken);
    assert.deepEqual((await c.mock.coda.list(KIND, { scope: 'local' }))[0].status, { ready: false, accountCount: 0, hasSelection: false }, broken);
    await writeFile(file, good);
    assert.deepEqual(await c.hub.syncStatus(), { ready: true, accountCount: 1, hasSelection: true });
  }
  await writeFile(join(state, 'selection.json'), JSON.stringify({ account: null }));
  await assert.rejects(c.hub.selected(), error => error instanceof NoAccount, 'none chosen is still said as such');
});

test('a selection.json that is not an object of an account is a store that cannot be read, not "no account chosen"', async t => {
  const dir = temp('coda-hosting-'), state = join(dir, 'state', 'accounts'), native = join(dir, 'native');
  await mkdir(state, { recursive: true }); await mkdir(native);
  await writeFile(join(state, 'accounts.json'), JSON.stringify({ version: 1, accounts: [{ identity: ACCOUNT, alias: EMAIL }] }));
  await writeFile(join(state, 'selection.json'), JSON.stringify({ account: ACCOUNT }));
  const at = { state, native, env: {} }, c = await centre(t, { deps: { at } });
  for (const broken of [[], {}, { account: 123 }]) {
    await writeFile(join(state, 'selection.json'), JSON.stringify(broken));
    assert.throws(() => selection(at), { code: 'store_unreadable' }, JSON.stringify(broken));
    assert.equal(c.hub.status().ready, false, JSON.stringify(broken));
    assert.deepEqual(await c.hub.summary(), { ready: false, accountCount: 0, hasSelection: false }, JSON.stringify(broken));
    await assert.rejects(c.hub.selected(), error => error instanceof TransientError && error.code !== 'no_account', JSON.stringify(broken));
  }
  await rm(join(state, 'selection.json'));
  assert.equal(selection(at), null, 'no file is no selection');
});

// Hosted accounts end to end: how the agent's entry and bridge, the resources page and its actions take the three modes
// (`codex.accountHosting`: local, host, remote), and a whole chain over the machines of a space: a centre (lib/hub.mjs) and its
// private socket, two consumers (lib/remote.mjs) each with a socket of its own and a bridge over it (agent/accounts.mjs). The
// machines are the in-memory `coda` of test/helpers/mock-coda.mjs; Codex is a stand-in (a fake app-server, or the fixture CLI);
// nothing reaches the network or ~/.codex.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { AgentProcess, cleared, clientCapabilities } from '../../helpers/agent.mjs';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { resourceRecords } from '../../helpers/resources.mjs';
import { fakeCoda, manifest, operation, pluginEnv } from '../command.mjs';
import { pluginDir } from '../plugin.mjs';
import { substituted } from '../substitute.mjs';
import { startAccountBridge } from '../../../plugins/codex/agent/accounts.mjs';
import { remoteRefusal } from '../../../plugins/codex/lib/config.mjs';
import { SignInAgain } from '../../../plugins/codex/lib/errors.mjs';
import { CodexHub, serveAccountPool } from '../../../plugins/codex/lib/hub.mjs';
import { ADDRESS, AccountIpcServer, createIpcAccountSource, ipcRequest, isDown } from '../../../plugins/codex/lib/ipc.mjs';
import { CodexRemote } from '../../../plugins/codex/lib/remote.mjs';
import { KIND } from '../../../plugins/codex/lib/wire.mjs';
import { fileCredentials } from '../../../plugins/codex/scripts/codex.mjs';
import { memoryArgs } from '../../../plugins/codex/agent/memory.mjs';
import { identity, remove, saveLogin } from '../../../plugins/codex/scripts/manager.mjs';

const protocols = manifest('codex').contributes.protocols;
const fixture = fileURLToPath(new URL('./codex-fixture.mjs', import.meta.url));
const ACCOUNT = 'a'.repeat(64), OTHER = 'b'.repeat(64), EMAIL = 'me@example.com';
const CODEX = { plugin: 'codex', machine: 'm-consumer' };
const REMOTE = JSON.stringify({ 'codex.accountHosting': 'remote' }), HOST = JSON.stringify({ 'codex.accountHosting': 'host' });
const dirs = [];
const temp = prefix => { const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix))); dirs.push(dir); return dir; };
test.after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
async function until(check, what = 'the condition') {
  for (let i = 0; i < 2000; i++) { if (await check()) return; await delay(5); }
  throw new Error(`never: ${what}`);
}
const turns = () => new Promise(resolve => setImmediate(() => setImmediate(resolve)));
const jwt = value => `x.${Buffer.from(JSON.stringify(value)).toString('base64url')}.x`;
const accessToken = workspace => jwt({ exp: Date.now() / 1000 + 3600, 'https://api.openai.com/auth': { chatgpt_account_id: workspace, chatgpt_plan_type: 'pro' } });

// ---------------------------------------------------------------------------------------------------------------------------
// The entry: which settings put the account bridge between codex-acp and Codex.

test('the entry runs codex-acp through the account bridge when the accounts are hosted, with 「多账号」 off', async t => {
  for (const [settings, bridged] of [[{}, false], [{ 'codex.accountHosting': 'local', 'codex.multipleAccounts': false }, false], [{ 'codex.multipleAccounts': true }, true],
    [{ 'codex.accountHosting': 'host', 'codex.multipleAccounts': false }, true], [{ 'codex.accountHosting': 'remote', 'codex.multipleAccounts': false }, true]]) {
    const root = temp('coda-codex-entry-'), state = join(root, 'state');
    mkdirSync(state); mkdirSync(join(root, 'home'));
    const env = { ...cleared(process.env), CODA_PLUGIN_STATE: state, CODA_PLUGIN_SETTINGS: JSON.stringify(settings), CODEX_HOME: join(root, 'home') };
    delete env.CODEX_PATH;
    const proc = new AgentProcess({ command: `exec '${process.execPath}' '${join(pluginDir('codex'), 'agent/entry.mjs')}'`, cwd: root, env });
    t.after(async () => { await proc.terminate(1000); proc.kill(); });
    const reply = await proc.request('initialize', { protocolVersion: 1, clientCapabilities: clientCapabilities() }, { timeout: 10000 });
    assert.equal(reply.error, undefined);
    const shims = readdirSync(state).filter(name => name.startsWith('account-bridge-'));
    assert.equal(shims.length, bridged ? 1 : 0, JSON.stringify(settings));
    if (bridged) assert.match(readFileSync(join(state, shims[0]), 'utf8'), /agent\/accounts\.mjs/);
  }
});

// ---------------------------------------------------------------------------------------------------------------------------
// The bridge in front of a fake app-server (`send` is what codex-acp says).

// `launch` is what the bridge asked the app-server to be started with; `hooks` stand for the source and Codex; a source of
// `lease` replies is a centre's (tokens with their generation), of plain tokens one as before.
function bridgeFixture(t, { env, source: given, strict, state = temp('coda-bridge-') } = {}) {
  const input = new PassThrough(), outputs = [], sent = [], logins = [], faults = [], tokenCalls = [];
  let signedIn = null, incoming, closeServer, launch;
  const hooks = {
    selected: async () => ({ id: 'a', name: 'a' }),
    tokens: async id => ({ tokens: { accessToken: `SECRET-${id}`, chatgptAccountId: `${id}-account`, chatgptPlanType: 'pro', refreshToken: 'LEAK', email: 'LEAK' }, generation: 'g1', expiresAt: 1 }),
    fault: async () => {},
  };
  const source = given === 'env' ? undefined : given ?? { selected: () => hooks.selected(), tokens: (id, options) => { tokenCalls.push([id, options]); return hooks.tokens(id, options); },
    reportFault: info => { faults.push(info); return hooks.fault(info); }, close() {} };
  const fake = {
    send: value => sent.push(value),
    request: async (method, params) => {
      if (method === 'account/login/start') { logins.push(params); signedIn = params.chatgptAccountId; return {}; }
      if (method === 'account/read') return { account: { type: 'chatgpt' }, workspaceRouting: { chatgptAccountId: signedIn } };
      return {};
    },
    exited: new Promise(resolve => { closeServer = resolve; }), close: async () => closeServer() };
  const full = { CODA_PLUGIN_STATE: state, CODA_PLUGIN_SETTINGS: REMOTE, PATH: process.env.PATH, OPENAI_API_KEY: 'KEY', CODEX_API_KEY: 'KEY', CODEX_ACCESS_TOKEN: 'KEY', ...env };
  const bridge = startAccountBridge({ env: full, ...(source ? { source } : {}), ...(strict === undefined ? {} : { strict }), input, output: value => outputs.push(value),
    makeServer: options => { launch = options; incoming = options.onMessage; return fake; } });
  t.after(() => bridge.close());
  const send = async (method, params = {}, id = method) => { input.write(JSON.stringify({ id, method, params }) + '\n'); await bridge.settled(); };
  return { bridge, state, hooks, source, sent, outputs, logins, faults, tokenCalls, launch: () => launch, incoming: message => incoming(message), send,
    error: id => outputs.find(m => m.id === id)?.error,
    start: async () => { await send('initialize'); incoming({ id: 'initialize', result: {} }); await bridge.settled(); } };
}

test('a consumer\'s Codex starts in a private home of its own, with no login of this machine in reach', async t => {
  const state = temp('coda-bridge-'), home = join(state, 'remote-home');
  mkdirSync(home, { mode: 0o755 }); writeFileSync(join(home, 'auth.json'), '{"tokens":{}}');
  const f = bridgeFixture(t, { state });
  const { env, cwd, args } = f.launch();
  assert.equal(env.CODEX_HOME, home); assert.equal(cwd, home);
  assert.deepEqual(args, [...fileCredentials, ...memoryArgs]);
  for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']) assert.equal(env[key], undefined, key);
  assert.equal(statSync(home).mode & 0o777, 0o700);
  assert.equal(existsSync(join(home, 'auth.json')), false, 'what was left of a login is gone before Codex starts');
  // A local bridge applies the same memory policy without redirecting the account home.
  const local = bridgeFixture(t, { env: { CODA_PLUGIN_SETTINGS: '{}' } });
  assert.deepEqual(Object.keys(local.launch()), ['onMessage', 'args']);
  assert.deepEqual(local.launch().args, memoryArgs);
  // A path that is not a directory of its own is no place for it.
  const bad = temp('coda-bridge-'), elsewhere = temp('coda-elsewhere-');
  symlinkSync(elsewhere, join(bad, 'remote-home'));
  assert.throws(() => bridgeFixture(t, { state: bad }), /不可用/);
  assert.ok(lstatSync(join(bad, 'remote-home')).isSymbolicLink());
});

test('nothing goes to Codex before the centre\'s account is signed in, and ACP can neither sign in nor out, whatever the centre says', async t => {
  const f = bridgeFixture(t);
  f.hooks.selected = async () => { throw new Error('托管机「centre」暂时连不上'); };
  // ACP may ask for its own login even before the first reading has failed: it is refused regardless.
  await f.send('account/login/start', { type: 'chatgpt' }, 'login'); await f.send('account/logout', {}, 'logout');
  // Nor does anything go before Codex has said it is ready: the account is not even asked for.
  await f.send('initialize'); await f.send('account/read', {}, 'early');
  assert.ok(f.error('early')); assert.ok(!f.sent.some(m => m.id === 'early'));
  f.incoming({ id: 'initialize', result: {} }); await f.bridge.settled();
  for (const method of ['account/read', 'thread/start', 'thread/resume', 'thread/fork', 'turn/start']) {
    await f.send(method, { threadId: 't' }, method);
    assert.match(f.error(method).message, /^没能从托管机取得所选的 Codex 账号：托管机「centre」暂时连不上$/, method);
    assert.doesNotMatch(f.error(method).message, /资源/, 'no sending the user to a local login');
  }
  await f.send('account/login/start', { type: 'chatgpt' }, 'login2'); await f.send('account/logout', {}, 'logout2');
  for (const id of ['login', 'logout', 'login2', 'logout2']) assert.match(f.error(id).message, /空间集中托管.*托管机/, id);
  assert.deepEqual(f.sent.map(m => m.method).filter(Boolean), ['initialize', 'initialized'], 'only the handshake went on to Codex');
  assert.deepEqual(f.logins, []);
  // A centre that chose nothing is no answer either.
  f.hooks.selected = async () => null;
  await f.send('turn/start', { threadId: 't' }, 'none');
  assert.match(f.error('none').message, /托管机还没有选定可用的账号/);
  // Once it answers, Codex is signed in to its account and then everything goes on.
  f.hooks.selected = async () => ({ id: 'a', name: 'a' });
  await f.send('account/read', {}, 'read'); await f.send('turn/start', { threadId: 't' }, 'turn');
  assert.deepEqual(f.logins.map(l => l.chatgptAccountId), ['a-account']);
  assert.ok(f.sent.some(m => m.id === 'read') && f.sent.some(m => m.id === 'turn'));
  await f.send('account/login/start', { type: 'chatgpt' }, 'login3');
  assert.match(f.error('login3').message, /空间集中托管/);
  assert.ok(!f.sent.some(m => ['login', 'logout', 'login2', 'logout2', 'login3'].includes(m.id)));
});

test('a login that cannot be taken stays a failure of the turn: the account before is never gone on with', async t => {
  const f = bridgeFixture(t);
  await f.start();
  f.hooks.selected = async () => ({ id: 'b', name: 'b' });
  f.hooks.tokens = async () => { throw new SignInAgain(); };
  await f.send('turn/start', { threadId: 't' }, 'blocked');
  assert.match(f.error('blocked').message, /^没能从托管机取得所选的 Codex 账号 b：账号登录已失效/);
  assert.ok(!f.sent.some(m => m.id === 'blocked'));
});

test('what Codex is given is the three fields it takes, and a renewal names the generation that was rejected', async t => {
  const f = bridgeFixture(t);
  let generation = 1;
  f.hooks.tokens = async (id, options) => ({ tokens: { accessToken: `SECRET-${id}-${generation}`, chatgptAccountId: `${id}-account`, chatgptPlanType: 'pro', refreshToken: 'LEAK', email: 'LEAK' },
    generation: `g${generation}`, expiresAt: options?.refresh ? 2 : 1 });
  await f.start();
  assert.deepEqual(f.logins, [{ type: 'chatgptAuthTokens', accessToken: 'SECRET-a-1', chatgptAccountId: 'a-account', chatgptPlanType: 'pro' }]);
  generation = 2;
  f.incoming({ id: 'r1', method: 'account/chatgptAuthTokens/refresh', params: { previousAccountId: 'a-account' } });
  await until(() => f.sent.some(m => m.id === 'r1'));
  assert.deepEqual(f.sent.find(m => m.id === 'r1').result, { accessToken: 'SECRET-a-2', chatgptAccountId: 'a-account', chatgptPlanType: 'pro' });
  generation = 3;
  f.incoming({ id: 'r2', method: 'account/chatgptAuthTokens/refresh', params: { previousAccountId: 'a-account' } });
  await until(() => f.sent.some(m => m.id === 'r2'));
  assert.deepEqual(f.tokenCalls, [['a', undefined], ['a', { refresh: true, rejectedGeneration: 'g1' }], ['a', { refresh: true, rejectedGeneration: 'g2' }]],
    'the one just handed over is the one named, and after a renewal it is the new one');
  assert.equal(f.sent.find(m => m.id === 'r2').result.accessToken, 'SECRET-a-3');
  assert.ok(!JSON.stringify([f.sent, f.outputs]).includes('LEAK'));
  // Tokens alone (a source of before) have no generation to name, and still serve.
  const plain = bridgeFixture(t, { env: { CODA_PLUGIN_SETTINGS: '{}' } });
  plain.hooks.tokens = async id => ({ accessToken: `SECRET-${id}`, chatgptAccountId: `${id}-account`, refreshToken: 'LEAK' });
  await plain.start();
  assert.deepEqual(plain.logins, [{ type: 'chatgptAuthTokens', accessToken: 'SECRET-a', chatgptAccountId: 'a-account' }]);
  plain.incoming({ id: 'r', method: 'account/chatgptAuthTokens/refresh', params: { previousAccountId: 'a-account' } });
  await until(() => plain.sent.some(m => m.id === 'r'));
  assert.deepEqual(plain.tokenCalls[1], ['a', { refresh: true }]);
  assert.deepEqual(plain.sent.find(m => m.id === 'r').result, { accessToken: 'SECRET-a', chatgptAccountId: 'a-account' });
});

test('a rate limit or an exhausted quota Codex says of the account in use is told to the source, with nothing of what was said', async t => {
  const f = bridgeFixture(t);
  // Before an account is in use there is none to tell of.
  f.incoming({ id: 'early', error: { code: -32000, message: 'unexpected status 429 Too Many Requests' } });
  assert.deepEqual(f.faults, []);
  await f.start();
  f.incoming({ id: 'turn', error: { code: -32000, message: 'unexpected status 429 Too Many Requests: {"error":{"message":"SECRET-BODY try again in 1.5s"}}' } });
  f.incoming({ method: 'error', params: { error: { message: "You've hit your usage limit. Try again at 2030-01-01T00:00:00Z", codexErrorInfo: 'usageLimitExceeded' }, willRetry: false } });
  f.incoming({ method: 'turn/completed', params: { threadId: 't', turn: { id: 'x', error: { message: 'exceeded your current quota SECRET-BODY', codexErrorInfo: null } } } });
  // What is not the account's (a timeout, a login gone, anything unrecognized) is not told.
  f.incoming({ id: 'other', error: { code: -32000, message: 'request timed out' } });
  f.incoming({ id: 'login', error: { code: -32000, message: '401 Unauthorized' } });
  f.incoming({ id: 'odd', error: { code: -32000, message: 'something else broke' } });
  await turns(); await f.bridge.settled();
  assert.deepEqual(f.faults.map(each => JSON.parse(JSON.stringify(each))), [
    { accountId: 'a', kind: 'rate_limited', retryAfterMs: 1500 },
    { accountId: 'a', kind: 'quota_exhausted', resetAt: '2030-01-01T00:00:00.000Z' },
    { accountId: 'a', kind: 'quota_exhausted' },
  ]);
  assert.ok(!JSON.stringify(f.faults).includes('SECRET'));
  // Codex still hears of its own errors, and a source that cannot be told, or that fails to be, changes nothing.
  assert.equal(f.outputs.filter(m => m.error).length, 5);
  f.hooks.fault = async () => { throw new Error('centre offline'); };
  f.incoming({ id: 'again', error: { code: -32000, message: '429 rate limit' } });
  await turns();
  assert.equal(f.faults.length, 4);
  const mute = bridgeFixture(t, { source: { selected: async () => ({ id: 'a', name: 'a' }), tokens: async () => ({ tokens: { accessToken: 'S', chatgptAccountId: 'a-account' }, generation: 'g' }), close() {} } });
  await mute.start();
  mute.incoming({ id: 'x', error: { code: -32000, message: '429 rate limit' } });
  await turns();
  assert.equal(mute.outputs.filter(m => m.error).length, 1);
});

// ---------------------------------------------------------------------------------------------------------------------------
// A space: a centre, and consumers that find it.

// The accounts of a centre; `lease` stands for the manager's: it renews under a lock, and not again for a rejection of a generation
// that is already behind.
function renewing() {
  const state = { generation: 1, renewed: 0, calls: [], list: [{ identity: ACCOUNT, alias: EMAIL }, { identity: OTHER, alias: 'other@example.com' }], selection: ACCOUNT };
  let lock = Promise.resolve();
  const deps = {
    at: { state: temp('coda-hosting-'), env: {} },
    list: async () => state.list, peekAccounts: () => state.list, selection: () => state.selection,
    chosen: async () => { const found = state.list.find(a => a.identity === state.selection); return { id: found.identity, name: found.alias }; },
    leaseTokens: (account, at, options) => {
      const run = lock.then(async () => {
        state.calls.push({ account, refresh: options.refresh, rejectedGeneration: options.rejectedGeneration });
        await delay(5);
        if (options.refresh && (!options.rejectedGeneration || options.rejectedGeneration === `g${state.generation}`)) { state.generation++; state.renewed++; }
        const prefix = account === ACCOUNT ? 'a' : 'b';
        return { tokens: { accessToken: `SECRET-${prefix}-g${state.generation}`, chatgptAccountId: `ws-${prefix}`, refreshToken: 'LEAK' }, generation: `g${state.generation}`, expiresAt: Date.now() + 3_600_000 };
      });
      lock = run.catch(() => {});
      return run;
    },
    withManagedAccount: async (account, work) => work({ request: async () => ({ rateLimits: { primary: { usedPercent: 1 } } }) }),
  };
  return { state, deps };
}

async function centre(t, deps) {
  const mock = createMockCoda({ plugin: { id: 'codex', state: temp('coda-state-'), protocols } });
  const hub = new CodexHub(mock.coda, deps);
  await hub.start();
  const served = await serveAccountPool(mock.coda, () => hub);
  const socket = temp('coda-centre-'), ipc = new AccountIpcServer(socket, hub);
  await ipc.start();
  t.after(async () => { await ipc.stop(); await hub.stop(); served.dispose(); mock.close(); });
  const [record] = await mock.coda.list(KIND, { scope: 'local' });
  return { mock, hub, record, socket, id: 'centre' };
}

// A consumer machine: it finds the centre, has the socket of its own, and the source and the bridge of its sessions over it.
async function consumer(t, c, { host = '' } = {}) {
  const mock = createMockCoda({ plugin: { id: 'codex', state: temp('coda-state-'), protocols },
    records: [{ kind: KIND, id: 'centre-pool', owner: 'centre', location: 'centre-machine', spec: {}, status: c.record.status }],
    openStream: async (ref, name, { method, headers, body, signal } = {}) =>
      c.mock.stream({ kind: KIND, id: c.record.id }, name, new Request('http://stream/', { method, headers, body, signal, duplex: 'half' }), { caller: CODEX }) });
  mock.coda.call = async (ref, name, input) => c.mock.call({ kind: KIND, id: c.record.id }, name, input, { caller: CODEX });
  mock.coda.query = mock.coda.call;
  const remote = new CodexRemote(mock.coda, { host });
  await remote.start();
  const state = mock.coda.plugin.state, ipc = new AccountIpcServer(state, remote);
  await ipc.start();
  t.after(async () => { await ipc.stop(); remote.stop(); mock.close(); });
  return { mock, remote, state, source: createIpcAccountSource(state) };
}

test('the centre\'s choice reaches every consumer at its next turn, and two consumers rejected on the same generation make the centre renew once', async t => {
  const fake = renewing(), c = await centre(t, fake.deps);
  const machines = [];
  for (const name of ['one', 'two']) {
    const m = await consumer(t, c), f = bridgeFixture(t, { env: { CODA_PLUGIN_STATE: m.state }, source: m.source });
    await f.start();
    machines.push({ ...f, name });
  }
  const [one, two] = machines;
  for (const m of machines) assert.deepEqual(m.logins, [{ type: 'chatgptAuthTokens', accessToken: 'SECRET-a-g1', chatgptAccountId: 'ws-a' }], 'signed in to the centre\'s account, through its socket and the stream');
  // The centre switches: a session that is not in a turn is signed in to the other account at its next one; the record follows.
  fake.state.selection = OTHER; await c.hub.syncStatus();
  const turn = async (f, id, threadId) => {
    await f.send('turn/start', { threadId }, id);
    f.incoming({ id, result: { turn: { id: `${id}-turn` } } }); f.incoming({ method: 'turn/completed', params: { threadId, turn: { id: `${id}-turn` } } });
    await f.bridge.settled();
  };
  await turn(one, 'one-turn', 'thread-1');
  assert.deepEqual(one.logins.map(l => l.chatgptAccountId), ['ws-a', 'ws-b']);
  assert.deepEqual(two.logins.map(l => l.chatgptAccountId), ['ws-a'], 'the other machine waits for a boundary of its own');
  await turn(two, 'two-turn', 'thread-2');
  assert.deepEqual(two.logins.map(l => l.chatgptAccountId), ['ws-a', 'ws-b']);
  fake.state.selection = ACCOUNT;
  for (const m of machines) await m.send('account/read');
  for (const m of machines) assert.equal(m.logins.at(-1).accessToken, 'SECRET-a-g1');
  // Both are rejected on the generation they hold: one renewal, and both are given its result.
  fake.state.calls.length = 0;
  for (const m of machines) m.incoming({ id: `renew-${m.name}`, method: 'account/chatgptAuthTokens/refresh', params: { previousAccountId: 'ws-a' } });
  await until(() => machines.every(m => m.sent.some(x => x.id === `renew-${m.name}`)));
  assert.equal(fake.state.renewed, 1);
  assert.deepEqual(fake.state.calls.map(call => call.rejectedGeneration), ['g1', 'g1']);
  for (const m of machines) assert.deepEqual(m.sent.find(x => x.id === `renew-${m.name}`).result, { accessToken: 'SECRET-a-g2', chatgptAccountId: 'ws-a' });
  // A renewal asked for again is on the generation just given.
  one.incoming({ id: 'renew-again', method: 'account/chatgptAuthTokens/refresh', params: { previousAccountId: 'ws-a' } });
  await until(() => one.sent.some(x => x.id === 'renew-again'));
  assert.equal(fake.state.calls.at(-1).rejectedGeneration, 'g2'); assert.equal(fake.state.renewed, 2);
  assert.ok(!JSON.stringify(machines.map(m => [m.sent, m.outputs])).includes('LEAK'));
});

test('a limit Codex reports on a consumer reaches the centre, and a centre that is gone is an error at the consumer, never a login of its own', async t => {
  const fake = renewing(), c = await centre(t, fake.deps), m = await consumer(t, c);
  const f = bridgeFixture(t, { env: { CODA_PLUGIN_STATE: m.state }, source: m.source });
  await f.start();
  f.incoming({ id: 'turn', error: { code: -32000, message: '429 Too Many Requests, try again in 2s SECRET-TEXT' } });
  await until(async () => (await c.hub.status()).pool.accounts.some(a => a.cooldown?.kind === 'rate_limited'));
  assert.ok(!JSON.stringify(await c.hub.status()).includes('SECRET-TEXT'));
  // The centre's machine goes away: what is asked for is told so, and nothing goes to Codex.
  await c.mock.coda.delete({ kind: KIND, key: 'pool' });
  m.remote.entries.clear();
  fake.state.selection = OTHER;
  await f.send('turn/start', { threadId: 't' }, 'offline');
  assert.match(f.error('offline').message, /^没能从托管机取得所选的 Codex 账号：空间里没有在线的 Codex 托管机/);
  assert.ok(!f.sent.some(x => x.id === 'offline'));
  assert.deepEqual(f.logins.map(l => l.chatgptAccountId), ['ws-a']);
});

test('a review, a compaction and a goal at a consumer take the centre\'s account first, and are refused while the centre is gone', async t => {
  const fake = renewing(), c = await centre(t, fake.deps), m = await consumer(t, c);
  const f = bridgeFixture(t, { env: { CODA_PLUGIN_STATE: m.state }, source: m.source });
  await f.start();
  const native = [['review/start', { threadId: 'idle', target: { type: 'uncommittedChanges' } }], ['thread/compact/start', { threadId: 'idle' }],
    ['thread/goal/set', { threadId: 'idle', objective: 'ship it' }]];
  // The centre switches while the thread is idle: the first of them signs in to the new account before it is sent.
  fake.state.selection = OTHER;
  for (const [method, params] of native) {
    await f.send(method, params, `${method}-switched`);
    assert.deepEqual(f.logins.map(l => l.chatgptAccountId), ['ws-a', 'ws-b'], method);
    assert.ok(f.sent.some(x => x.id === `${method}-switched`), method);
  }
  await c.mock.coda.delete({ kind: KIND, key: 'pool' });
  m.remote.entries.clear();
  for (const [method, params] of native) {
    await f.send(method, params, `${method}-offline`);
    assert.match(f.error(`${method}-offline`).message, /^没能从托管机取得所选的 Codex 账号：空间里没有在线的 Codex 托管机/, method);
    assert.ok(!f.sent.some(x => x.id === `${method}-offline`), `${method} is not sent on the account before`);
  }
  assert.deepEqual(f.logins.map(l => l.chatgptAccountId), ['ws-a', 'ws-b']);
});

// An account removed at the centre and another user of the same workspace signed in after it have the same identity; the
// instance tells them apart, so a consumer that had the first never goes on with its tokens.
test('a consumer signs in again when the centre\'s account is removed and another user of its workspace signed in with the same identity', async t => {
  const dir = temp('coda-centre-store-'), at = { state: join(dir, 'accounts'), native: join(dir, 'native'), env: {} };
  mkdirSync(at.native, { recursive: true });
  const workspace = 'shared-workspace';
  const signIn = async (user, email) => {
    const home = join(dir, `login-${user}`); mkdirSync(home);
    writeFileSync(join(home, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: {
      access_token: jwt({ exp: Date.now() / 1000 + 3600, user, 'https://api.openai.com/auth': { chatgpt_account_id: workspace, chatgpt_user_id: user, chatgpt_plan_type: 'pro' } }),
      id_token: jwt({ email }), refresh_token: `REFRESH-${user}`, account_id: workspace } }));
    const codex = { initialize: async () => {}, close: async () => {}, request: async () => ({ account: { type: 'chatgpt', email, planType: 'pro' }, workspaceRouting: { chatgptAccountId: workspace } }) };
    return saveLogin(home, at, { makeServer: () => codex });
  };
  const first = await signIn('u-first', 'first@example.com');
  const c = await centre(t, { at }), m = await consumer(t, c);
  const f = bridgeFixture(t, { env: { CODA_PLUGIN_STATE: m.state }, source: m.source });
  await f.start();
  assert.equal(f.logins.length, 1);
  const user = login => JSON.parse(Buffer.from(login.accessToken.split('.')[1], 'base64url').toString('utf8')).user;
  assert.equal(user(f.logins[0]), 'u-first');
  await remove(first.identity, at);
  const second = await signIn('u-second', 'second@example.com');
  assert.equal(second.identity, first.identity, 'the same identity: the workspace\'s first user again');
  assert.notEqual(second.instanceId, first.instanceId);
  await f.send('turn/start', { threadId: 'thread' }, 'next');
  assert.deepEqual(f.logins.map(user), ['u-first', 'u-second'], 'the second user\'s tokens were taken and signed in before the turn');
  assert.ok(f.sent.some(x => x.id === 'next'));
});

test('the centre\'s own sessions take their tokens from the same pool, as the other machines do', async t => {
  const fake = renewing(), c = await centre(t, fake.deps);
  const f = bridgeFixture(t, { env: { CODA_PLUGIN_STATE: c.socket, CODA_PLUGIN_SETTINGS: HOST }, source: 'env' });
  assert.equal(f.launch().env, undefined, 'a centre\'s Codex keeps its own environment');
  await f.start();
  assert.deepEqual(f.logins.map(l => l.accessToken), ['SECRET-a-g1']);
  assert.equal(fake.state.calls.length, 1, 'the lease went through the pool');
  f.incoming({ id: 'r', method: 'account/chatgptAuthTokens/refresh', params: { previousAccountId: 'ws-a' } });
  await until(() => f.sent.some(x => x.id === 'r'));
  assert.deepEqual(fake.state.calls.at(-1), { account: ACCOUNT, refresh: true, rejectedGeneration: 'g1' });
  f.incoming({ id: 'turn', error: { code: -32000, message: '429 rate limit' } });
  await until(async () => (await c.hub.status()).pool.accounts.some(a => a.cooldown?.kind === 'rate_limited'));
});

// ---------------------------------------------------------------------------------------------------------------------------
// The bridge as a process over the fixture Codex.

async function processFixture(t, settings, { native = true } = {}) {
  const dir = temp('coda-central-'), state = join(dir, 'state'), nativeHome = join(dir, 'native'), log = join(dir, 'events.jsonl');
  mkdirSync(state); mkdirSync(nativeHome);
  const env = extra => pluginEnv('codex', { ...substituted({ '@openai/codex/bin/codex.js': fixture }), CODA_PLUGIN_STATE: state, CODA_PLUGIN_SETTINGS: settings,
    CODEX_HOME: nativeHome, FAKE_LOG: log, ...extra });
  const events = async () => existsSync(log) ? (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const run = (extra, input = {}) => {
    const bridge = spawn(process.execPath, [join(pluginDir('codex'), 'agent/accounts.mjs'), 'app-server'], { env: env(extra), stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => bridge.kill());
    let buffer = ''; const answers = [];
    bridge.stdout.on('data', chunk => { buffer += chunk; for (let end; (end = buffer.indexOf('\n')) >= 0;) { answers.push(JSON.parse(buffer.slice(0, end))); buffer = buffer.slice(end + 1); } });
    const ask = async m => { bridge.stdin.write(JSON.stringify(m) + '\n'); await until(() => answers.some(a => a.id === m.id)); return answers.find(a => a.id === m.id); };
    return { ask, answers, bridge };
  };
  return { dir, state, nativeHome, log, env, events, run };
}
const initialize = ask => ask({ id: 'init', method: 'initialize', params: { clientInfo: { name: 'test', version: '1' } } });

test('a consumer\'s bridge process signs Codex in to the centre\'s account in a home of its own, and a centre that does not answer leaves Codex shut', async t => {
  const f = await processFixture(t, REMOTE);
  // This machine has a login of its own: it is neither read nor used.
  const own = jwt({ exp: Date.now() / 1000 + 3600, 'https://api.openai.com/auth': { chatgpt_account_id: 'own-workspace' } });
  writeFileSync(join(f.nativeHome, 'auth.json'), JSON.stringify({ tokens: { access_token: own, refresh_token: 'OWN-REFRESH', account_id: 'own-workspace' } }));
  mkdirSync(join(f.state, 'remote-home')); writeFileSync(join(f.state, 'remote-home', 'auth.json'), '{}');
  const asked = [];
  const ipc = new AccountIpcServer(f.state, { selected: async () => ({ id: ACCOUNT, name: EMAIL }),
    lease: async account => { asked.push(account); return { tokens: { accessToken: accessToken('ws-centre'), chatgptAccountId: 'ws-centre', chatgptPlanType: 'pro' }, generation: 'g1', expiresAt: Date.now() + 3_600_000 }; } });
  await ipc.start(); t.after(() => ipc.stop());
  const bridge = f.run({ OPENAI_API_KEY: 'UNRELATED-KEY', CODEX_ACCESS_TOKEN: 'UNRELATED-TOKEN' });
  await initialize(bridge.ask);
  assert.deepEqual((await bridge.ask({ id: 'turn', method: 'turn/start', params: { threadId: 'thread' } })).result, { turn: { id: 't1' } });
  const events = await f.events(), started = events.find(e => e.mode === 'app-server');
  assert.deepEqual([started.home, started.cwd, started.inheritedCredentials], [join(f.state, 'remote-home'), join(f.state, 'remote-home'), false]);
  assert.ok(started.args.includes('cli_auth_credentials_store="file"'));
  assert.deepEqual(events.filter(e => e.method).slice(0, 4).map(e => e.method), ['initialize', 'initialized', 'account/login/start', 'account/read']);
  assert.equal(events.find(e => e.method === 'account/login/start').account, 'ws-centre');
  assert.ok(events.every(e => e.home !== f.nativeHome), 'the login of this machine is never in reach');
  assert.equal(existsSync(join(f.state, 'remote-home', 'auth.json')), false);
  assert.deepEqual(asked, [ACCOUNT]);
  assert.ok(!JSON.stringify(bridge.answers).includes(accessToken('ws-centre')), 'the token never comes back out of the bridge');
  // ACP's own login is refused, with nothing sent to Codex.
  const before = (await f.events()).length;
  assert.match((await bridge.ask({ id: 'login', method: 'account/login/start', params: { type: 'chatgpt' } })).error.message, /空间集中托管/);
  assert.equal((await f.events()).length, before);
  // No service of this machine, or no account chosen: an error that says why, and Codex is asked nothing.
  const offline = await processFixture(t, REMOTE), shut = offline.run();
  await initialize(shut.ask);
  const down = await shut.ask({ id: 'read', method: 'account/read', params: {} });
  assert.match(down.error.message, /^没能从托管机取得所选的 Codex 账号：这台机器的 Codex 账号服务没有运行/);
  assert.deepEqual((await offline.events()).filter(e => e.method).map(e => e.method), ['initialize', 'initialized']);
});

test('a centre\'s bridge process takes the account through the service of its machine, and the managed accounts of its own when none runs', async t => {
  const served = await processFixture(t, HOST);
  const ipc = new AccountIpcServer(served.state, { selected: async () => ({ id: ACCOUNT, name: EMAIL }),
    lease: async () => ({ tokens: { accessToken: accessToken('ws-pool'), chatgptAccountId: 'ws-pool' }, generation: 'g1', expiresAt: Date.now() + 3_600_000 }) });
  await ipc.start(); t.after(() => ipc.stop());
  const first = served.run();
  await initialize(first.ask);
  assert.ok(!(await first.ask({ id: 'read', method: 'account/read', params: {} })).error);
  const login = (await served.events()).find(e => e.method === 'account/login/start');
  assert.equal(login.account, 'ws-pool');
  assert.equal((await served.events()).find(e => e.mode === 'app-server').home, served.nativeHome, 'a centre\'s Codex keeps the environment it has');
  // Without the service (the module is not running), the accounts are the machine\'s own, imported as with 「多账号」.
  const alone = await processFixture(t, HOST);
  writeFileSync(join(alone.nativeHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: accessToken('existing'), id_token: jwt({ email: 'existing@example.com' }),
    refresh_token: 'PRIVATE-REFRESH-existing', account_id: 'existing' } }));
  const second = alone.run();
  await initialize(second.ask);
  assert.ok(!(await second.ask({ id: 'read', method: 'account/read', params: {} })).error);
  assert.equal((await alone.events()).find(e => e.method === 'account/login/start').account, 'existing');
});

// ---------------------------------------------------------------------------------------------------------------------------
// The resources page and its commands.

const signInCommand = manifest('codex').contributes.protocolImplementations.find(one => one.kind === 'coda/resource@1').commands['sign-in'];

async function scripts(t, settings) {
  const f = await processFixture(t, settings);
  const act = (action, args, extra) => operation(t, 'codex', 'scripts/act.mjs', f.env(extra), { action, args });
  // The sign-in as Coda runs it, with a `coda` that notes what it reports.
  const login = async account => {
    const coda = await fakeCoda(f.dir, f.env({ FAKE_ACCOUNT: account })), run = operation(t, 'codex', signInCommand, coda.env);
    return { code: await run.ended, stdout: run.stdout, stderr: run.stderr, reported: await coda.calls() };
  };
  const records = extra => resourceRecords(pluginDir('codex'), { env: f.env(extra) });
  // The service of this machine in a centre's place: what it was told, and what it answers to a reading of quota.
  const told = [];
  const serve = async (answer = async () => ({ rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300 } } })) => {
    const ipc = new AccountIpcServer(f.state, { quota: async account => { told.push(['quota', account]); return answer(account); },
      invalidateQuota: async account => { told.push(['invalidate', account]); }, forget: async account => { told.push(['forget', account]); } });
    await ipc.start(); t.after(() => ipc.stop());
    return ipc;
  };
  return { ...f, act, login, records, told, serve };
}

test('as a consumer, the resources page starts no Codex and offers no account, and a login or an action of this machine is refused', async t => {
  const f = await scripts(t, REMOTE);
  const records = await f.records();
  assert.deepEqual(records, [{ key: 'login', spec: { type: 'login', title: 'Codex', resources: [],
    signIn: { installed: true, installable: false, note: '当前机器已启用 Codex 空间集中托管，请在托管机管理或切换账号。' } } }]);
  for (const [action, args] of [['reset', { creditId: 'c' }], ['select', { account: ACCOUNT }], ['remove', { account: ACCOUNT }]]) {
    const run = f.act(action, args);
    assert.deepEqual([await run.ended, run.stderr.trim()], [1, remoteRefusal], action);
  }
  const coda = await fakeCoda(f.dir, f.env()), signIn = operation(t, 'codex', signInCommand, coda.env);
  assert.deepEqual([await signIn.ended, signIn.stderr.trim(), await coda.calls()], [1, remoteRefusal, []]);
  const cli = spawn(process.execPath, [join(pluginDir('codex'), 'scripts/cli.mjs'), 'login', '--device-auth'], { env: f.env(), stdio: ['ignore', 'pipe', 'pipe'] });
  let said = ''; cli.stderr.on('data', chunk => { said += chunk; });
  assert.equal(await new Promise(resolve => cli.on('close', resolve)), 1);
  assert.equal(said.trim(), remoteRefusal);
  assert.equal((await f.events()).length, 0, 'no Codex of this machine was started');
  assert.equal(readdirSync(f.state).some(name => name.startsWith('login-') || name === 'accounts'), false);
});

test('as a centre, the resources page reads quota through the service of its machine and tells it of what changes, with 「多账号」 off', async t => {
  const f = await scripts(t, HOST);
  // No service yet: the commands go on by themselves (the module may not be running), and the first account is added.
  const first = await f.login('first');
  assert.equal(first.code, 0, first.stderr);
  assert.equal((await f.login('second')).code, 0);
  const alone = (await f.records()).find(one => one.key === 'accounts');
  assert.deepEqual(alone.spec.resources.map(r => r.name), ['first@example.com', 'second@example.com']);
  assert.ok(alone.spec.resources.every(r => r.values.some(v => v.value === '剩余 50%')), 'read by Codex itself');
  assert.match(alone.spec.signIn.note, /本机托管的账号已向空间共享/);
  assert.deepEqual((await f.records()).map(r => r.key), ['login', 'accounts']);
  const ids = [identity('first'), identity('second')];
  // With the service, its cache answers, and Codex is not asked.
  await f.serve();
  const before = (await f.events()).filter(e => e.method === 'account/rateLimits/read').length;
  const served = (await f.records()).find(one => one.key === 'accounts');
  assert.ok(served.spec.resources.every(r => r.values.some(v => v.value === '剩余 75%')));
  assert.deepEqual(f.told.filter(([op]) => op === 'quota').map(([, account]) => account).sort(), [...ids].sort());
  assert.equal((await f.events()).filter(e => e.method === 'account/rateLimits/read').length, before);
  const refresh = f.act('refresh-quota', {});
  assert.equal(await refresh.ended, 0, refresh.stderr);
  // What changes is told, so that what the service kept (and the record of the centre) follows.
  const select = f.act('select', { account: ids[1] });
  assert.equal(await select.ended, 0, select.stderr);
  const reset = f.act('reset', { account: ids[0], creditId: 'c1' });
  assert.equal(await reset.ended, 0, reset.stderr);
  const removed = f.act('remove', { account: ids[1] });
  assert.equal(await removed.ended, 0, removed.stderr);
  assert.equal((await f.login('third')).code, 0);
  assert.deepEqual(f.told.filter(([op]) => op !== 'quota'), [['invalidate', undefined], ['invalidate', ids[1]], ['invalidate', ids[0]], ['forget', ids[1]], ['invalidate', identity('third')]]);
  // A failure of a reading is the row's, as when read here.
  const failing = await scripts(t, HOST);
  assert.equal((await failing.login('only')).code, 0);
  await failing.serve(async () => { throw new SignInAgain(); });
  const [row] = (await failing.records()).find(one => one.key === 'accounts').spec.resources;
  assert.equal(row.error, '账号登录已失效，请在「设置 › 环境 › Codex」重新登录该账号');
});

test('as a centre whose service is not running, a change is made all the same', async t => {
  const f = await scripts(t, HOST);
  assert.equal((await f.login('first')).code, 0); assert.equal((await f.login('second')).code, 0);
  const select = f.act('select', { account: identity('second') });
  assert.equal(await select.ended, 0, select.stderr);
  const removed = f.act('remove', { account: identity('first') });
  assert.equal(await removed.ended, 0, removed.stderr);
  const left = (await f.records()).find(one => one.key === 'accounts');
  assert.deepEqual(left.spec.resources.map(r => r.name), ['second@example.com']);
});

test('locally the service of this machine is not asked: the managed accounts are read and changed as before', async t => {
  const f = await scripts(t, JSON.stringify({ 'codex.multipleAccounts': true }));
  assert.equal((await f.login('first')).code, 0);
  await f.serve();
  const accounts = (await f.records()).find(one => one.key === 'accounts');
  assert.ok(accounts.spec.resources.every(r => r.values.some(v => v.value === '剩余 50%')));
  assert.doesNotMatch(accounts.spec.signIn.note, /空间共享/);
  const reset = f.act('reset', { account: identity('first'), creditId: 'c1' });
  assert.equal(await reset.ended, 0, reset.stderr);
  assert.equal((await f.login('second')).code, 0);
  assert.deepEqual(f.told, []);
  // With 「多账号」 off a managed account's action is not this machine's.
  const off = await scripts(t, '{}');
  const stale = off.act('select', { account: ACCOUNT });
  assert.deepEqual([await stale.ended, stale.stderr.trim()], [1, '不认识的动作：select']);
});

// ---------------------------------------------------------------------------------------------------------------------------
// What counts as a service that is not there, and the centre's record kept in order.

// A service of this machine that takes a request and then cuts the connection (or says something that is no answer).
async function cuttingService(t, reply) {
  const state = temp('coda-cut-'), socket = join(state, 's.sock'), seen = [];
  const server = createServer(connection => { connection.on('error', () => {}); connection.once('data', data => { seen.push(JSON.parse(data.toString())); if (reply) connection.write(reply); connection.end(); }); });
  await new Promise(resolve => server.listen(socket, resolve));
  writeFileSync(join(state, ADDRESS), socket);
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { state, seen };
}

test('only a service that was never reached is down: one that was asked and then cut off or garbled is an error, and nothing is done again elsewhere', async t => {
  // Never reached: no address, or an address nobody listens at.
  const none = temp('coda-none-'), stale = temp('coda-stale-');
  writeFileSync(join(stale, ADDRESS), join(stale, 'gone.sock'));
  for (const state of [none, stale]) await assert.rejects(ipcRequest(state, { op: 'selected' }), error => isDown(error));
  for (const reply of [undefined, 'not json\n']) {
    const cut = await cuttingService(t, reply);
    await assert.rejects(ipcRequest(cut.state, { op: 'lease', account: ACCOUNT }), error => !isDown(error) && /中途断开/.test(error.message));
    assert.deepEqual(cut.seen, [{ op: 'lease', account: ACCOUNT }]);
  }
  // A centre's bridge takes that for what it is: the turn fails, and the managed accounts of this machine are not asked in its place.
  const cut = await cuttingService(t);
  const f = bridgeFixture(t, { env: { CODA_PLUGIN_STATE: cut.state, CODA_PLUGIN_SETTINGS: HOST }, source: 'env' });
  await f.send('initialize'); f.incoming({ id: 'initialize', result: {} }); await f.bridge.settled();
  await f.send('turn/start', { threadId: 't' }, 'turn');
  assert.match(f.error('turn').message, /中途断开/);
  assert.doesNotMatch(f.error('turn').message, /添加或选择/, 'not the answer of the managed accounts');
  assert.deepEqual(f.logins, []);
  assert.equal(readdirSync(cut.state).includes('accounts'), false, 'the managed accounts were not even opened');
  // So does the resources page: the quota is not read here in its place.
  const page = await scripts(t, HOST);
  assert.equal((await page.login('first')).code, 0);
  const cutting = await cuttingService(t);
  writeFileSync(join(page.state, ADDRESS), readFileSync(join(cutting.state, ADDRESS)));
  const before = (await page.events()).filter(e => e.method === 'account/rateLimits/read').length;
  await assert.rejects(page.records(), /中途断开/);
  assert.equal(cutting.seen[0].op, 'quota');
  assert.equal((await page.events()).filter(e => e.method === 'account/rateLimits/read').length, before);
});

test('the centre\'s record always ends as the latest state says, whatever order its writes finish in, and a stopped centre publishes nothing', async t => {
  const fake = renewing(), c = await centre(t, fake.deps);
  const replace = c.mock.coda.replace, pending = [];
  c.mock.coda.replace = async (kind, items) => { await new Promise(resolve => pending.push(resolve)); return replace(kind, items); };
  const record = async () => (await c.mock.coda.list(KIND, { scope: 'local' }))[0]?.status;
  // Releases what waits, the newest first, until nothing more comes.
  const release = async () => { for (let i = 0; i < 20; i++) { while (pending.length) pending.pop()(); await delay(5); } };
  fake.state.list = [...fake.state.list, { identity: 'c'.repeat(64), alias: 'third@example.com' }];
  const signedIn = c.hub.syncStatus();
  await until(() => pending.length === 1, 'the first write under way');
  fake.state.list = []; fake.state.selection = null;
  const removed = c.hub.syncStatus();
  await delay(20);
  await release();
  assert.deepEqual(await Promise.all([signedIn, removed]), [{ ready: true, accountCount: 3, hasSelection: true }, { ready: true, accountCount: 0, hasSelection: false }]);
  assert.deepEqual(await record(), { ready: true, accountCount: 0, hasSelection: false });
  // One that is under way when the centre stops finishes first, and one that comes after it writes nothing.
  fake.state.list = [{ identity: ACCOUNT, alias: EMAIL }]; fake.state.selection = ACCOUNT;
  const slow = c.hub.syncStatus();
  await until(() => pending.length === 1, 'a write under way');
  const stopping = c.hub.stop();
  const late = c.hub.syncStatus();
  await delay(20);
  await release();
  await Promise.all([slow, stopping, late]);
  assert.deepEqual(await c.mock.coda.list(KIND, { scope: 'local' }), []);
  assert.equal(pending.length, 0);
});

import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readFrames } from '@coda-console/protocol/frames';
import { activate, deactivate, OUTDATED, readLogin, signIn } from '../../../plugins/antigravity/friend-runtime.mjs';
import { createMockCoda } from '../../helpers/mock-coda.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/antigravity/package.json', import.meta.url)));
const kind = 'antigravity/friend-runtime@1';
const fixtureToken = JSON.stringify({ token: { refresh_token: 'fixture-only' }, auth_method: 'oauth-personal' });
const settings = { 'antigravity.layerPath': '/test/manifest.json', 'antigravity.layerSha256': 'a'.repeat(64) };
const runtime = 'coda/agent-runtime@1';

test('Claude and Antigravity leave runtime streams to Core and resolve grants with the authenticated subject', async () => {
  for (const id of ['claude', 'antigravity']) {
    const path = new URL(`../../../plugins/${id}/`, import.meta.url);
    const { contributes } = JSON.parse(await readFile(new URL('package.json', path)));
    assert.deepEqual(contributes.friendStreams.find(one => one.kind === runtime)?.streams, ['runtime-out', 'runtime-in', 'runtime-result']);
    const { registerRuntime } = await import(new URL('isolated-runtime.mjs', path));
    const agent = id === 'claude' ? 'claude-sdk' : id;
    // Antigravity marks the directory of a session opened by the direct route under its state.
    const state = await mkdtemp(join(tmpdir(), 'agy-grant-state-'));
    const host = createMockCoda({ plugin: { id, state } });
    const streams = [];
    const target = randomUUID(), native = randomUUID(), participant = randomUUID(), bridge = randomUUID();
    const bridgeKind = 'friends/agent-bridge@1';
    const rootAuthor = 'certified-root', machine = 'entry-machine', grant = { id: randomUUID(), from: 1, to: 10, limit: 3, totalLimit: 7 };
    const coda = { ...host.coda,
      list: async kind => kind === 'coda/agent@1'
        ? [{ local: true, id: native, plugin: 'coda', spec: { plugin: id, agent } }] : [{ local: true, id: bridge, plugin: 'friends' }],
      put: async (record, { spec }) => {
        assert.equal(record.kind, runtime);
        assert.equal(spec.nativeAgent, native);
        return { id: target, owner: 'owner' };
      },
      stream: async (kind, name, handler) => { streams.push(name); return host.coda.stream(kind, name, handler); },
      query: async (ref, name, input) => {
        assert.deepEqual(ref, { kind: bridgeKind, id: bridge });
        assert.equal(name, 'execution-grant');
        assert.equal(input.target, target);
        assert.equal(input.participant, participant);
        assert.ok(input.authorizationId === null || input.authorizationId === grant.id);
        return { subject: { kind: 'rootAuthor', key: rootAuthor }, ...grant };
      },
    };
    const dispose = await registerRuntime(coda, { agent, title: id });
    try {
      assert.deepEqual(streams, []);
      const admit = input => host.contribute(runtime, 'execution-grant', input);
      const input = { record: { kind: runtime, id: target }, principal: ['friend', rootAuthor, 'project-machine'], participant, authorizationId: null };
      const scoped = { ...grant, scope: JSON.stringify(['friend', rootAuthor, machine, target]) };
      assert.deepEqual(await admit({ ...input, caller: { friend: { rootAuthor, machine } } }), scoped);
      assert.deepEqual(await admit({ ...input, authorizationId: grant.id, caller: { delegatedFriend: { rootAuthor, machine } } }), scoped);
      assert.equal(await admit({ ...input, caller: { friend: { machine, author: rootAuthor } } }), null);
      assert.equal(await admit({ ...input, caller: { machine, rootAuthor, plugin: 'friends' } }), null);
      assert.equal(await admit({ ...input, caller: { friend: { rootAuthor: 'other', machine } } }), null);
    } finally {
      dispose();
      await host.close();
      await rm(state, { recursive: true, force: true });
    }
  }
});

test('only the Antigravity credential envelope is accepted', () => {
  assert.equal(signIn(fixtureToken), fixtureToken);
  assert.equal(signIn('go-keyring-base64:' + Buffer.from(fixtureToken).toString('base64')), fixtureToken);
  assert.equal(signIn('{"token":{"access_token":"x"}}'), null);
  assert.equal(signIn('{"auth_method":"x","token":"x"}'), null);
});

test('the friend catalog reuses models across login changes but rejects a tampered Layer', async t => {
  t.mock.property(process, 'platform', 'darwin');
  const dir = await mkdtemp(join(tmpdir(), 'agy-friend-catalog-'));
  const hash = data => createHash('sha256').update(data).digest('hex');
  const artifacts = [];
  for (const name of ['layer', 'layer-lend']) {
    await writeFile(join(dir, name), name);
    artifacts.push({ name, path: name, size: name.length, sha256: hash(name) });
  }
  const path = join(dir, 'manifest.json');
  const release = JSON.stringify({ schema: 'layer-release@1', artifacts });
  await writeFile(path, release);
  const layer = { 'antigravity.layerPath': path, 'antigravity.layerSha256': hash(release) };
  const host = createMockCoda({ settings: layer, plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols } });
  t.after(async () => { await deactivate(); await host.close(); await rm(dir, { recursive: true, force: true }); });
  const state = Promise.withResolvers();
  let login = null, latest;
  const coda = { ...host.coda, async put(ref, body) {
    const result = await host.coda.put(ref, body);
    if (ref.kind !== runtime || !body.spec.models.length) return result;
    latest = body.spec;
    state.resolve(latest);
    return result;
  } };
  const probeDirs = [];
  bind(coda);
  await activate(coda, { recheckLogin: async () => login, probeLaunch: async ({ descriptor }, { directory, input, output, signal, onReadiness }) => {
    assert.deepEqual(descriptor.requires, ['credentials', 'credential-writeback']);
    probeDirs.push(directory);
    onReadiness({ installed: true, credentials: { state: 'ready' } });
    const child = spawn(process.execPath, [FIXTURE, 'acp'], { env: { HOME: directory } });
    input.pipe(child.stdin);
    child.stdout.pipe(output);
    signal.addEventListener('abort', () => child.stdin.end());
    await once(child, 'close');
  } });
  const deadline = new AbortController();
  const catalog = await Promise.race([state.promise,
    delay(3000, undefined, { signal: deadline.signal }).then(() => { throw new Error('Antigravity 未发布模型目录'); }),
  ]).finally(() => deadline.abort());
  assert.deepEqual(catalog.readiness, { installed: true, published: true, credentials: { state: 'ready' }, catalog: { state: 'ready' } });
  assert.equal(catalog.defaultModel, 'm');
  assert.deepEqual(catalog.models.map(({ id, efforts }) => [id, efforts.map(effort => effort.id)]), [
    ['m', ['low', 'medium', 'high']], ['xh', ['low', 'medium', 'high', 'xhigh']], ['none', []],
  ]);
  await new Promise(resolve => setImmediate(resolve));
  // A resource change after logout is only a hint. The read-only login check decides.
  await coda.put({ kind: 'coda/resource@1', key: 'account' }, { spec: { type: 'account', resources: [] } });
  await t.waitFor(() => assert.equal(latest.readiness.credentials.state, 'missing'));
  login = fixtureToken;
  await coda.put({ kind: 'coda/resource@1', key: 'account' }, { spec: { type: 'account', resources: [{}] } });
  await t.waitFor(() => assert.equal(latest.readiness.credentials.state, 'ready'));
  assert.deepEqual(latest.models, catalog.models);
  await writeFile(join(dir, 'layer'), 'LAYER');
  await coda.put({ kind: 'coda/resource@1', key: 'account' }, { spec: { type: 'account', resources: [] } });
  await t.waitFor(() => assert.equal(latest.readiness.installed, false));
  assert.equal(latest.readiness.catalog.state, 'error');
  assert.match(latest.readiness.catalog.reason, /Layer制品摘要不符/);
  assert.equal(probeDirs.length, 1);
  assert.equal(existsSync(probeDirs[0]), false);
});

const FIXTURE = fileURLToPath(new URL('fixture.mjs', import.meta.url));

function bind(coda) {
  coda.spawn = (command, args) => {
    const child = spawn(command, args, { env: { CODA_TOOLS: JSON.stringify({ agy: process.execPath }) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.exited = once(child, 'close').then(([code, signal]) => ({ code, signal }));
    return child;
  };
}

test('catalog publishes the runner refusal without local details', async t => {
  t.mock.property(process, 'platform', 'darwin');
  const state = await mkdtemp(join(tmpdir(), 'agy-friend-binding-'));
  const host = createMockCoda({ settings, plugin: { id: 'antigravity', state, protocols: manifest.contributes.protocols } });
  t.after(async () => { await deactivate(); await host.close(); await rm(state, { recursive: true, force: true }); });
  const published = Promise.withResolvers();
  const coda = { ...host.coda, put: async (ref, body) => {
    if (ref.kind === runtime && body.spec.readiness.catalog.state === 'error') published.resolve(body.spec.readiness);
    return host.coda.put(ref, body);
  } };
  bind(coda);
  const reason = 'Layer 的 HVF 不可用';
  await activate(coda, { probeLaunch: async ({ descriptor }, { onReadiness }) => {
    assert.equal(descriptor.harness.source, process.execPath);
    onReadiness({ installed: false, credentials: { state: 'error' }, catalog: { state: 'error', reason } });
  } });
  assert.deepEqual(await published.promise, { installed: false, published: true, credentials: { state: 'error' }, catalog: { state: 'error', reason } });
});

// A borrower whose Coda predates the Layer lending still opens the friend stream (acp-out/acp-in, session-v2): nothing is started
// for it at the lender, no agy, no Layer, no process of any kind, and nothing is kept; its first request is answered that the
// borrower is to update, and the stream ends.
test('the friend stream of older borrowers starts nothing: its first request is answered that the borrower must update, and the stream ends', async t => {
  t.mock.property(process, 'platform', 'darwin');
  const dir = await mkdtemp(join(tmpdir(), 'agy-friend-outdated-'));
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols } });
  t.after(async () => { await deactivate(); await host.close(); await rm(dir, { recursive: true, force: true }); });
  const spawned = [], probed = [];
  host.coda.spawn = (...args) => { spawned.push(args); throw new Error('出借端不该启动任何进程'); };
  const children = () => promisify(execFile)('pgrep', ['-P', String(process.pid)]).then(({ stdout }) => stdout.trim().split('\n'), () => []);
  const id = await activate(host.coda, { probeLaunch: run => probed.push(run) });
  // Activation can resolve agy for catalog discovery independently of the legacy stream.
  await t.waitFor(async () => assert.equal((await host.coda.list(runtime))[0].spec.readiness.catalog.state, 'error'));
  spawned.length = 0;
  const before = await children();
  const ref = { kind, id }, caller = { caller: { plugin: 'friends' } };
  const url = 'http://stream/?' + new URLSearchParams({ connection: randomUUID(), grant: randomUUID(), participant: randomUUID(), bridge: randomUUID() });
  const write = message => host.stream(ref, 'session', new Request(url, { method: 'POST', body: JSON.stringify(message) + '\n' }), caller);
  const frames = readFrames((await host.stream(ref, 'session', new Request(url), caller)).body);
  t.after(() => frames.return().catch(() => {}));
  assert.deepEqual((await frames.next()).value, { ready: true });
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, _meta: { coda: { friendMcpNames: ['workspace', 'coda'] } } } };
  assert.equal((await write(initialize)).status, 204);
  assert.deepEqual((await frames.next()).value, { jsonrpc: '2.0', id: 1, error: { code: -32603, message: OUTDATED } });
  assert.equal((await frames.next()).done, true);
  // The link went with its stream.
  await assert.rejects(write({ ...initialize, id: 2 }), { code: 'not_found' });
  assert.deepEqual([spawned, probed], [[], []]);
  assert.deepEqual(await children(), before);
  assert.equal(existsSync(join(dir, 'friend-sessions')), false);
});

async function loginHome(t, token) {
  const home = await mkdtemp(join(tmpdir(), 'agy-login-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  if (token !== undefined) {
    await mkdir(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
    await writeFile(join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), token);
  }
  return home;
}
const keychainToken = JSON.stringify({ token: { refresh_token: 'keychain-only' }, auth_method: 'oauth-personal' });
const answer = (calls, stdout) => async (command, args) => {
  calls.push([command, ...args]);
  if (stdout === undefined) throw Object.assign(new Error('not found'), { code: command === '/usr/bin/security' ? 44 : 1 });
  return { stdout };
};

test('on Linux the login is the token file first, then the Secret Service', async t => {
  const calls = [];
  const signal = new AbortController().signal;
  assert.equal(await readLogin(signal, { platform: 'linux', homeDir: await loginHome(t, fixtureToken), run: answer(calls, keychainToken) }), fixtureToken);
  assert.deepEqual(calls, []);
  // A missing or invalid file falls back to `secret-tool`.
  for (const token of [undefined, '{"token":"x"}']) {
    calls.length = 0;
    assert.equal(await readLogin(signal, { platform: 'linux', homeDir: await loginHome(t, token), run: answer(calls, keychainToken) }), keychainToken);
    assert.deepEqual(calls, [['secret-tool', 'lookup', 'service', 'gemini', 'username', 'antigravity']]);
  }
  assert.equal(await readLogin(signal, { platform: 'linux', homeDir: await loginHome(t), run: answer([], undefined) }), null);
});

test('on macOS the login is the keychain first, then the token file', async t => {
  const calls = [];
  const signal = new AbortController().signal;
  assert.equal(await readLogin(signal, { platform: 'darwin', homeDir: await loginHome(t, fixtureToken), run: answer(calls, keychainToken) }), keychainToken);
  assert.deepEqual(calls, [['/usr/bin/security', 'find-generic-password', '-s', 'gemini', '-a', 'antigravity', '-w']]);
  assert.equal(await readLogin(signal, { platform: 'darwin', homeDir: await loginHome(t, fixtureToken), run: answer([], undefined) }), fixtureToken);
  assert.equal(await readLogin(signal, { platform: 'darwin', homeDir: await loginHome(t, fixtureToken), run: answer([], 'not a login') }), fixtureToken);
  assert.equal(await readLogin(signal, { platform: 'darwin', homeDir: await loginHome(t), run: answer([], undefined) }), null);
  assert.equal(await readLogin(signal, { platform: 'win32', homeDir: await loginHome(t, fixtureToken), run: answer([], keychainToken) }), null);
});

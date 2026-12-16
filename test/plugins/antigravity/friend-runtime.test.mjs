import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readFrames } from '@coda-console/protocol/frames';
import { fileDigest, startLayer } from '../../../plugins/antigravity/agent/layer.mjs';
import { activate, deactivate, openRun, OUTDATED, readLogin, signIn } from '../../../plugins/antigravity/friend-runtime.mjs';
import { createMockCoda } from '../../helpers/mock-coda.mjs';
import { FILES_SERVER, fakeProject, forwardTo } from './fake-project-files.mjs';
import { standIn } from './stand-in-launch.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/antigravity/package.json', import.meta.url)));
const kind = 'antigravity/friend-runtime@1';
const fixtureToken = JSON.stringify({ token: { refresh_token: 'fixture-only' }, auth_method: 'oauth-personal' });
const runtime = 'coda/agent-runtime@1';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const jpeg = '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A7iiiiv8AQA+XP//Z';

test('Claude and Antigravity leave runtime streams to Core and resolve grants with the authenticated subject', async () => {
  for (const id of ['claude', 'antigravity']) {
    const path = new URL(`../../../plugins/${id}/`, import.meta.url);
    const { contributes } = JSON.parse(await readFile(new URL('package.json', path)));
    assert.deepEqual(contributes.friendStreams.find(one => one.kind === runtime)?.streams, ['runtime-out', 'runtime-in', 'runtime-result']);
    const { registerRuntime } = await import(new URL('isolated-runtime.mjs', path));
    const agent = id === 'claude' ? 'claude-sdk' : id;
    // Antigravity marks the directory of a session opened by the direct route under its state (agent/snapshot.mjs UNBOUND).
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

test('the friend catalog keeps the CLI default and distinct levels across login changes without reopening agy', async t => {
  t.mock.property(process, 'platform', 'darwin');
  const dir = await mkdtemp(join(tmpdir(), 'agy-friend-catalog-'));
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols } });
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
  await activate(coda, { layerReady: async () => ({ ok: true }), recheckLogin: async () => login, probeLaunch: (run, options) => {
    probeDirs.push(run.directory);
    return standIn(FIXTURE, { args: ['acp'] })(run, options);
  } });
  const deadline = new AbortController();
  const catalog = await Promise.race([state.promise,
    delay(3000, undefined, { signal: deadline.signal }).then(() => { throw new Error('Antigravity 未发布模型目录'); }),
  ]).finally(() => deadline.abort());
  assert.equal(catalog.defaultModel, 'm');
  assert.deepEqual(catalog.models.map(({ id, efforts }) => [id, efforts.map(effort => effort.id)]), [
    ['m', ['low', 'medium', 'high']], ['xh', ['low', 'medium', 'high', 'xhigh']], ['none', []],
  ]);
  await new Promise(resolve => setImmediate(resolve));
  // A resource change after logout is only a hint. The read-only login check decides.
  await coda.put({ kind: 'coda/resource@1', key: 'account' }, { spec: { type: 'account', resources: [] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(latest.readiness.credentials.state, 'missing');
  login = fixtureToken;
  await coda.put({ kind: 'coda/resource@1', key: 'account' }, { spec: { type: 'account', resources: [{}] } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(latest.readiness.credentials.state, 'ready');
  assert.deepEqual(latest.models, catalog.models);
  assert.equal(probeDirs.length, 1);
  assert.equal(existsSync(probeDirs[0]), false);
});

const FIXTURE = fileURLToPath(new URL('fixture.mjs', import.meta.url));
const TURNS = fileURLToPath(new URL('friend-turn-agent.mjs', import.meta.url));

test('the catalog probe reads the CLI binding from the plugin process, each time it asks', async t => {
  t.mock.property(process, 'platform', 'darwin');
  const dir = await mkdtemp(join(tmpdir(), 'agy-friend-binding-'));
  const previous = process.env.CODA_TOOLS;
  delete process.env.CODA_TOOLS;
  t.after(async () => {
    if (previous !== undefined) process.env.CODA_TOOLS = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols } });
  let bindings = { agy: process.execPath };
  host.coda.spawn = (command, args) => {
    const child = spawn(command, args, { env: { CODA_TOOLS: JSON.stringify(bindings) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.exited = once(child, 'close').then(([code, signal]) => ({ code, signal }));
    return child;
  };
  t.after(async () => { await deactivate(); await host.close(); });
  const read = Promise.withResolvers();
  await activate(host.coda, { layerReady: async () => ({ ok: true }), probeLaunch: async (run, { executable }) => {
    const bound = await executable(run.signal);
    bindings = {};
    read.resolve([bound, await executable(run.signal)]);
    throw new Error('探测到此为止');
  } });
  assert.deepEqual(await read.promise, [process.execPath, null]);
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
  const before = await children();
  const id = await activate(host.coda, { layerReady: async () => ({ ok: false, reason: '本用例不探测目录' }), probeLaunch: run => probed.push(run) });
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

// A run as the Core isolated entry opens it, on the stand-in agy of friend-turn-agent.mjs (it answers a prompt with what it was
// given), its project machine a fake one: `call` sends a request and returns its answer.
async function standInRun(t) {
  t.mock.property(process, 'platform', 'darwin');
  const dir = await mkdtemp(join(tmpdir(), 'agy-core-run-'));
  const project = await fakeProject(t);
  const stop = new AbortController();
  const native = await openRun({ directory: dir, stop, signal: stop.signal, executable: () => process.execPath, launch: standIn(TURNS),
    forward: forwardTo(project.url) });
  t.after(async () => { stop.abort(); await native.done; await native.output.return(); await rm(dir, { recursive: true, force: true }); });
  return async (id, method, params) => {
    await native.send({ jsonrpc: '2.0', id, method, params });
    for (;;) {
      const { value, done } = await native.output.next();
      assert.equal(done, false);
      if (value.id === id) return value;
    }
  };
}
const opened = { protocolVersion: 1, _meta: { coda: { friendMcpNames: [], providerMcpNames: [FILES_SERVER] } } };

test('the Core isolated entry hands the text and image blocks of a prompt to agy and drops other blocks; agy is given no MCP', async t => {
  const call = await standInRun(t);
  const { result: { agentCapabilities } } = await call(1, 'initialize', opened);
  assert.equal(agentCapabilities.loadSession, true);
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  assert.deepEqual(session.result._meta.coda.friendMcpNames, []);
  const blocks = [{ type: 'text', text: 'look' }, { type: 'image', mimeType: 'image/png', data: png },
    { type: 'audio', mimeType: 'audio/wav', data: 'AAAA' }, { type: 'image', mimeType: 'image/jpeg', data: jpeg }];
  const prompt = await call(3, 'session/prompt', { sessionId: session.result.sessionId, prompt: blocks });
  assert.equal(prompt.error, undefined);
  assert.deepEqual(prompt.result.received.prompt, [blocks[0], blocks[1], blocks[3]]);
});

test('the Core isolated entry splits the slash words of a prompt, so that agy reads none as a command', async t => {
  const call = await standInRun(t);
  await call(1, 'initialize', opened);
  const { result: { sessionId } } = await call(2, 'session/new', { cwd: '/project', mcpServers: [] });
  const text = text => ({ type: 'text', text });
  const image = { type: 'image', mimeType: 'image/png', data: png };
  const blocks = [text('上下文\n请看 /plan 和 /Users/foo'), image, text('/learn\t/grill-me a/b / '),
    text('//plan'), text('a //plan /x')];
  const { result } = await call(3, 'session/prompt', { sessionId, prompt: blocks });
  assert.deepEqual(result.received.prompt, [
    text('上下文\n请看 /'), text('plan 和 /'), text('Users/foo'), image, text('/'), text('learn\t/'), text('grill-me a/b / '),
    text('//'), text('plan'), text('a //'), text('plan /'), text('x'),
  ]);
});

// A run as the Core isolated entry opens it, through the Layer launch itself (startLayer) up to the Layer's start: in its place the
// stand-in agy runs, in the run's private home. With the project machine's provider, the workspace is mounted. `instructions`: the
// session's systemPrompt, given what initialize answered.
async function layerRun(t, { catalog = false, offered = !catalog, instructions = async () => undefined } = {}) {
  t.mock.property(process, 'platform', 'darwin');
  const dir = await mkdtemp(join(tmpdir(), 'agy-layer-run-'));
  const project = await fakeProject(t);
  const stop = new AbortController();
  const layer = { path: TURNS, sha256: await fileDigest(TURNS) };
  const launch = (run, started) => startLayer(run, { ...started, layer, login: async () => 'fake-local-only',
    spawnLayer: (file, args, options) => spawn(process.execPath, [TURNS], { ...options, env: { HOME: run.home } }) });
  const native = await openRun({ directory: dir, stop, signal: stop.signal, catalog, executable: () => TURNS, launch, forward: forwardTo(project.url) });
  t.after(async () => { stop.abort(); await native.done; await native.output.return(); await rm(dir, { recursive: true, force: true }); });
  const call = async (id, method, params) => {
    await native.send({ jsonrpc: '2.0', id, method, params });
    for (;;) {
      const { value, done } = await native.output.next();
      assert.equal(done, false);
      if (value.id === id) return value;
    }
  };
  const { result: { agentCapabilities } } = await call(1, 'initialize', { protocolVersion: 1, _meta: { coda: { friendMcpNames: [],
    ...offered ? { providerMcpNames: [FILES_SERVER] } : {} } } });
  const systemPrompt = await instructions(agentCapabilities);
  const { result: { received } } = await call(2, 'session/new', { cwd: '/project', mcpServers: [], ...systemPrompt ? { systemPrompt } : {},
    ...catalog ? { _meta: { coda: { probe: true } } } : {} });
  return { agentCapabilities, cwd: received.cwd, received };
}

test('a lent session with the project machine\'s workspace mounted declares it at initialize: agy\'s working directory, the mount', async t => {
  const { agentCapabilities, cwd } = await layerRun(t);
  assert.deepEqual(agentCapabilities._meta?.coda?.workspaceAccess, { mode: 'provider-mount', root: '/workspace/view/ws' });
  assert.equal(cwd, agentCapabilities._meta.coda.workspaceAccess.root);
});

test('a run with no provider, so no mount (the catalog probe), declares no workspace access', async t => {
  const { agentCapabilities, cwd } = await layerRun(t, { catalog: true });
  assert.equal(agentCapabilities._meta?.coda?.workspaceAccess, undefined);
  assert.notEqual(cwd, '/workspace/view/ws');
});

// The project machine as it is (CODA_TEST_CODA_BACKEND: a coda checkout's `backend` at 3cb4599 or later, its packages installed) takes
// the declaration with its own check, as adapters/acp.mjs does, and words the borrowed session's instructions with its own builder
// for that access (service.mjs `borrowedWorkspaceContext(cwd, { mount: access.root })`): what agy is given is the mounted version.
const BACKEND = process.env.CODA_TEST_CODA_BACKEND;
test('against the backend\'s own handling of the declaration: agy is told to work in the mount, not through a workspace MCP', {
  skip: !BACKEND && 'CODA_TEST_CODA_BACKEND 未设置（coda 仓 3cb4599 起的 backend 目录，已装依赖）' }, async t => {
  const { workspaceAccessProblem } = await import(join(BACKEND, 'src/domain/agent-protocol.mjs'));
  const { borrowedWorkspaceContext } = await import(join(BACKEND, 'src/components/session-config/borrowed-workspace-context.mjs'));
  const checkout = await realpath(await mkdtemp(join(tmpdir(), 'agy-backend-checkout-')));
  t.after(() => rm(checkout, { recursive: true, force: true }));
  await promisify(execFile)('git', ['init', '-q', '-b', 'main', checkout]);
  const { cwd, received } = await layerRun(t, { instructions: async ({ _meta }) => {
    const declared = _meta?.coda?.workspaceAccess;
    assert.equal(workspaceAccessProblem(declared, true), null);
    const text = await borrowedWorkspaceContext(checkout, { skills: [], skillsDirs: [], mount: declared.root });
    return { mode: 'append', content: [{ type: 'text', text }] };
  } });
  const told = received._meta.antigravity.systemPrompt.append;
  assert.ok(told.includes(`你的工作目录是 ${JSON.stringify(cwd)}，它挂载了项目机上的工作副本 ${JSON.stringify(checkout)}`), told);
  assert.ok(told.includes(`例如写到 ${JSON.stringify(cwd + '/tmp/sketch.html')} 的草图，引用 ${JSON.stringify(join(checkout, 'tmp/sketch.html'))}`), told);
  assert.doesNotMatch(told, /通过 workspace MCP/);
});

// A home with the CLI's token file as the lender's own (never the friend session's private home).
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

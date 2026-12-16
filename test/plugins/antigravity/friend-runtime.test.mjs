import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readFrames } from '@coda-console/protocol/frames';
import { activate, deactivate, openRun, readLogin, signIn, start } from '../../../plugins/antigravity/friend-runtime.mjs';
import { createMockCoda } from '../../helpers/mock-coda.mjs';

const manifest = JSON.parse(await readFile(new URL('../../../plugins/antigravity/package.json', import.meta.url)));
const kind = 'antigravity/friend-runtime@1';
const fixtureToken = JSON.stringify({ token: { refresh_token: 'fixture-only' }, auth_method: 'oauth-personal' });
const toolNames = ['workspace__read_file', 'workspace__write_file', 'workspace__bash'];
const agy = process.env.CODA_TEST_AGY;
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
    const host = createMockCoda({ plugin: { id } });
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
  await activate(coda, { recheckLogin: async () => login, launch: (run, options) => start(run, {
    ...options, executable: () => process.execPath, login: async () => fixtureToken,
    spawnAgent(_command, _args, options) {
      probeDirs.push(run.directory);
      return spawn(process.execPath, [fileURLToPath(new URL('fixture.mjs', import.meta.url)), 'acp'], options);
    },
  }) });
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

test('with the clean room experiment on, the readiness says so of an agy the release gate did not verify, and logs it', async t => {
  t.mock.property(process, 'platform', 'darwin');
  const dir = await mkdtemp(join(tmpdir(), 'agy-unverified-'));
  const agy = join(dir, 'agy');
  await writeFile(agy, 'an agy the gate never saw');
  const layer = join(dir, 'layer');
  await writeFile(layer, 'a layer');
  const settings = { 'antigravity.cleanroom': true, 'antigravity.cleanroomLayer': layer,
    'antigravity.cleanroomLayerSha256': createHash('sha256').update('a layer').digest('hex') };
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols },
    settings });
  host.coda.spawn = (command, args) => {
    const child = spawn(command, args, { env: { CODA_TOOLS: JSON.stringify({ agy }) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.exited = once(child, 'close').then(([code, signal]) => ({ code, signal }));
    return child;
  };
  const warned = t.mock.method(console, 'warn', () => {});
  t.after(async () => { await deactivate(); await host.close(); await rm(dir, { recursive: true, force: true }); });
  let latest;
  const published = [];
  const coda = { ...host.coda, async put(ref, body) {
    const result = await host.coda.put(ref, body);
    if (ref.kind === runtime && body.spec.readiness) published.push(latest = body.spec.readiness);
    return result;
  } };
  await activate(coda, { recheckLogin: async () => fixtureToken, launch: (run, options) => start(run, {
    ...options, executable: () => process.execPath, login: async () => fixtureToken,
    spawnAgent: (_command, _args, options) => spawn(process.execPath, [fileURLToPath(new URL('fixture.mjs', import.meta.url)), 'acp'], options),
  }) });
  const until = async check => { for (let n = 0; n < 300 && !check(); n++) await delay(10); assert.ok(check(), JSON.stringify(latest)); };
  // Started as usual: the catalog is ready, the reason beside it says the agy was not verified.
  await until(() => latest?.catalog.state === 'ready');
  assert.deepEqual(latest.catalog, { state: 'ready', reason: 'agy 版本未经门禁验证' });
  assert.equal(latest.credentials.state, 'ready');
  const sha256 = createHash('sha256').update('an agy the gate never saw').digest('hex');
  const said = `净室实验：agy 版本未经门禁验证（${await realpath(agy)}，SHA-256 ${sha256}）`;
  assert.ok(warned.mock.calls.some(call => call.arguments[0] === said));
  // Off, nothing is said; on again, it is said again.
  await host.setSettings({ ...settings, 'antigravity.cleanroom': false });
  await until(() => latest.catalog.reason === undefined);
  assert.deepEqual(latest.catalog, { state: 'ready' });
  await host.setSettings(settings);
  await until(() => latest.catalog.reason !== undefined);
  assert.deepEqual(latest.catalog, { state: 'ready', reason: 'agy 版本未经门禁验证' });
});

test('with the clean room experiment on, a layer with no digest set, or one that is not its own, makes the catalog unavailable with the reason, and logs it', async t => {
  t.mock.property(process, 'platform', 'darwin');
  const dir = await mkdtemp(join(tmpdir(), 'agy-layer-digest-'));
  const agy = join(dir, 'agy'), layer = join(dir, 'layer');
  await writeFile(agy, 'an agy the gate never saw');
  await writeFile(layer, 'a layer');
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols },
    settings: { 'antigravity.cleanroom': true, 'antigravity.cleanroomLayer': layer } });
  host.coda.spawn = (command, args) => {
    const child = spawn(command, args, { env: { CODA_TOOLS: JSON.stringify({ agy }) }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.exited = once(child, 'close').then(([code, signal]) => ({ code, signal }));
    return child;
  };
  const warned = t.mock.method(console, 'warn', () => {});
  t.after(async () => { await deactivate(); await host.close(); await rm(dir, { recursive: true, force: true }); });
  let latest;
  const coda = { ...host.coda, async put(ref, body) {
    const result = await host.coda.put(ref, body);
    if (ref.kind === runtime && body.spec.readiness) latest = body.spec.readiness;
    return result;
  } };
  await activate(coda, { recheckLogin: async () => fixtureToken, launch: (run, options) => start(run, {
    ...options, executable: () => process.execPath, login: async () => fixtureToken,
    spawnAgent: (_command, _args, options) => spawn(process.execPath, [fileURLToPath(new URL('fixture.mjs', import.meta.url)), 'acp'], options),
  }) });
  const until = async check => { for (let n = 0; n < 300 && !check(); n++) await delay(10); assert.ok(check(), JSON.stringify(latest)); };
  const set = (sha256, on = true, path = layer) => host.setSettings({ 'antigravity.cleanroom': on, 'antigravity.cleanroomLayer': path, 'antigravity.cleanroomLayerSha256': sha256 });
  const said = (reason, sha256) => warned.mock.calls.some(call => call.arguments[0] === `净室实验：${reason}（${layer}，SHA-256 ${sha256}）`);
  const actual = createHash('sha256').update('a layer').digest('hex');
  // Nothing but the switch on: unavailable as the launch refuses it.
  await set(undefined, true, '');
  await until(() => latest?.catalog.reason === '未设置 Layer 路径');
  assert.deepEqual(latest.catalog, { state: 'error', reason: '未设置 Layer 路径' });
  // No digest set: unavailable, with the actual digest and the path logged.
  await set(undefined);
  await until(() => latest.catalog.reason === '未设置 Layer 摘要');
  assert.deepEqual(latest.catalog, { state: 'error', reason: '未设置 Layer 摘要' });
  assert.ok(said('未设置 Layer 摘要', actual));
  // A digest that is not the layer's.
  await set('0'.repeat(64));
  await until(() => latest.catalog.reason === 'Layer 摘要不符');
  assert.deepEqual(latest.catalog, { state: 'error', reason: 'Layer 摘要不符' });
  assert.ok(said('Layer 摘要不符', actual));
  // The layer's own: the catalog is ready (the agy being one the gate did not verify is said beside it, as before).
  await set(actual);
  await until(() => latest.catalog.state === 'ready');
  assert.deepEqual(latest.catalog, { state: 'ready', reason: 'agy 版本未经门禁验证' });
  // A layer that cannot be read, or whose path is not absolute, is unavailable as well, each with its reason: with no digest set, that one.
  const gone = join(dir, 'gone');
  await set(actual, true, gone);
  await until(() => latest.catalog.reason === 'Layer 读取失败：ENOENT');
  assert.deepEqual(latest.catalog, { state: 'error', reason: 'Layer 读取失败：ENOENT' });
  await set('', true, gone);
  await until(() => latest.catalog.reason === '未设置 Layer 摘要');
  assert.deepEqual(latest.catalog, { state: 'error', reason: '未设置 Layer 摘要' });
  assert.ok(warned.mock.calls.some(call => call.arguments[0] === `净室实验：未设置 Layer 摘要（${gone}，读取失败：ENOENT）`));
  await set(actual, true, 'layer');
  await until(() => latest.catalog.reason === 'Layer 路径不是绝对路径');
  assert.deepEqual(latest.catalog, { state: 'error', reason: 'Layer 路径不是绝对路径' });
  // Off, the layer is not looked at.
  await set('', false);
  await until(() => latest.catalog.reason === undefined);
  assert.deepEqual(latest.catalog, { state: 'ready' });
});

test('the friend runtime reads the CLI binding from the plugin process', async t => {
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
  let loginReads = 0;
  const probeStarted = Promise.withResolvers();
  const id = await activate(host.coda, { launch: (run, options) => start(run, {
    ...options, login: async () => {
      if (run.directory.includes('catalog-probe-')) probeStarted.resolve();
      else loginReads++;
      return null;
    },
  }) });
  const connect = async () => {
    const query = new URLSearchParams({ connection: randomUUID(), grant: randomUUID(), participant: randomUUID(), bridge: randomUUID() });
    const url = 'http://stream/?' + query, ref = { kind, id }, caller = { caller: { plugin: 'friends' } };
    const out = await host.stream(ref, 'session', new Request(url), caller);
    const frames = readFrames(out.body);
    try {
      assert.deepEqual((await frames.next()).value, { ready: true });
      return await host.stream(ref, 'session', new Request(url, { method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n' }), caller);
    } finally { await frames.return().catch(() => {}); }
  };
  await assert.rejects(connect(), { code: 'service_unavailable', message: '出借机的 Antigravity 登录不可用，请在出借机检查登录' });
  await probeStarted.promise;
  assert.equal(loginReads, 1);
  bindings = {};
  await assert.rejects(connect(), { code: 'service_unavailable', message: '出借机没有可用的 Antigravity CLI' });
  assert.equal(loginReads, 1);
});

async function workspaceBackend(t, backend, { mcp, readyMs } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-friend-workspace-'));
  t.mock.property(process, 'platform', 'darwin');
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols },
    openStream: async (_ref, _name, { body, signal }) => {
      const envelope = JSON.parse(body), message = JSON.parse(envelope.body);
      const own = await mcp?.(envelope.server, message, signal);
      if (own) return Response.json(own);
      const result = message.method === 'initialize' ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} } }
        : message.method === 'tools/list' ? { tools: backend.map(name => ({ name, inputSchema: { type: 'object' } })) } : {};
      return Response.json({ status: message.id === undefined ? 202 : 200, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) });
    } });
  t.after(async () => { await deactivate(); await host.close(); await rm(dir, { recursive: true, force: true }); });
  const id = await activate(host.coda, { launch: run => start(run, {
    executable: () => process.execPath, login: async () => fixtureToken,
    spawnAgent: (_command, _args, options) => spawn(process.execPath, [fileURLToPath(new URL('shim-agent.mjs', import.meta.url))], options),
  }), readyMs });
  const identity = { caller: { plugin: 'friends' } };
  const url = 'http://stream/?' + new URLSearchParams({ grant: randomUUID(), participant: randomUUID(), connection: randomUUID(), bridge: randomUUID() });
  const out = await host.stream({ kind, id }, 'session', new Request(url), identity);
  const read = readFrames(out.body);
  t.after(() => read.return().catch(() => {}));
  assert.deepEqual((await read.next()).value, { ready: true });
  return async (rpcId, method, params) => {
    await host.stream({ kind, id }, 'session', new Request(url, { method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method, params }) + '\n' }), identity);
    for (;;) {
      const { value, done } = await read.next();
      assert.equal(done, false);
      if (value.id === rpcId) return value;
    }
  };
}

test('the friend workspace tools are the `workspace__` ones the project machine lists, any new one included, and the old three make it ready', async t => {
  const call = await workspaceBackend(t, [...toolNames, 'remote_exec', 'workspace__other']);
  const { result: { agentCapabilities } } = await call(1, 'initialize', { protocolVersion: 1 });
  assert.equal(agentCapabilities.loadSession, true);
  assert.deepEqual(agentCapabilities.sessionCapabilities.systemPrompt, {});
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  const prompt = await call(3, 'session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
  assert.equal(prompt.error, undefined);
  assert.deepEqual(prompt.result._meta.tools, [...toolNames, 'workspace__other']);
  assert.deepEqual(prompt.result._meta.eager, [...toolNames, 'workspace__other']);
});

test('a project machine that also lists the background command tools has them exposed', async t => {
  const names = [...toolNames, 'workspace__bash_output', 'workspace__bash_stop'];
  const call = await workspaceBackend(t, [...names, 'remote_exec']);
  await call(1, 'initialize', { protocolVersion: 1 });
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  const prompt = await call(3, 'session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
  assert.equal(prompt.error, undefined);
  assert.deepEqual(prompt.result._meta.tools, names);
  assert.deepEqual(prompt.result._meta.eager, names);
});

test('non-workspace root tools are not registered', async t => {
  const call = await workspaceBackend(t, ['remote_exec', 'other__read_file']);
  await call(1, 'initialize', { protocolVersion: 1 });
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  assert.deepEqual((await prompted(call, session)).result._meta.tools, []);
});

test('an opening on the v1 link holds its place while its tools are being listed: a second opening then is refused, and the first goes on', async t => {
  const listing = Promise.withResolvers(), held = Promise.withResolvers();
  t.after(() => held.resolve());
  // The second list is the one agy asks as the session opens: it waits until the test lets it go.
  const coda = source('coda', ['workflow_task'], async (method, count) => {
    if (method === 'tools/list' && count === 2) { listing.resolve(); await held.promise; }
  });
  const call = await workspaceBackend(t, toolNames, { readyMs: 5000,
    mcp: async (server, message, signal) => {
      const answer = await coda(server, message, signal);
      return answer && { status: answer.status, headers: answer.headers, body: answer.body };
    } });
  await call(1, 'initialize', codaOffered);
  const first = call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  // agy has answered the opening (it does at once) and asked for the list that is held.
  await listing.promise;
  await delay(300);
  await assert.rejects(call(4, 'session/new', { cwd: '/no-project', mcpServers: [] }), { code: 'invalid_input', message: 'Antigravity 会话不匹配' });
  held.resolve();
  const session = await first;
  assert.equal(session.error, undefined);
  assert.deepEqual(session.result._meta.coda.friendMcpNames, ['coda']);
  const prompt = await prompted(call, session);
  assert.equal(prompt.error, undefined);
  assert.equal(prompt.result._meta.early.coda, true);
});

// A backend of name arrays is paged: each array is one `tools/list` page and `nextCursor` is the next page's index.
function page(backend, cursor) {
  const pages = Array.isArray(backend[0]) ? backend : [backend], index = Number(cursor ?? 0);
  const result = { tools: pages[index].map(name => ({ name, inputSchema: { type: 'object' } })) };
  return index + 1 < pages.length ? { ...result, nextCursor: String(index + 1) } : result;
}

// The Core isolated entry (agent/isolated-entry.mjs) opens its run with `core: true` and forwards to Core's callback.
// `mcp(server, message, signal)` may answer a callback itself; what it leaves (undefined) is answered as the workspace's.
async function coreBackend(t, backend, { platform = 'darwin', spawnAgent, mcp, readyMs, remember, core = true, agent = 'shim-agent.mjs', agentEnv } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-core-workspace-'));
  t.mock.property(process, 'platform', platform);
  const stop = new AbortController();
  const native = await openRun({ directory: dir, stop, signal: stop.signal, core, readyMs, remember,
    executable: () => process.execPath,
    launch: run => start(run, { executable: () => process.execPath, login: async () => fixtureToken,
      spawnAgent: (command, args, options) => {
        spawnAgent?.(command, args, options);
        return spawn(process.execPath, [fileURLToPath(new URL(agent, import.meta.url))], { ...options, env: { ...options.env, ...agentEnv } });
      } }),
    forward: async (payload, signal) => {
      const envelope = JSON.parse(payload), message = JSON.parse(envelope.body);
      const own = await mcp?.(envelope.server, message, signal, envelope.headers);
      if (own) return own;
      const result = message.method === 'initialize' ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} } }
        : message.method === 'tools/list' ? page(backend, message.params?.cursor) : {};
      return { status: message.id === undefined ? 202 : 200, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) };
    } });
  t.after(async () => { stop.abort(); await native.done; await native.output.return(); await rm(dir, { recursive: true, force: true }); });
  const call = async (id, method, params) => {
    await native.send({ jsonrpc: '2.0', id, method, params });
    for (;;) {
      const { value, done } = await native.output.next();
      assert.equal(done, false);
      if (value.id === id) return value;
    }
  };
  call.dir = dir;
  call.stop = stop;
  call.end = async () => { stop.abort(); await native.done; };
  // What the link gives out for `ms` from now on.
  call.silence = async ms => {
    const frames = [];
    void (async () => { for (;;) { const { value, done } = await native.output.next(); if (done) return; frames.push(value); } })().catch(() => {});
    await delay(ms);
    return frames;
  };
  // The ACP methods the stand-in agy was sent.
  call.methods = async () => (await readFile(join(dir, 'home', 'acp.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).method);
  call.shim = async () => {
    const file = join(dir, 'home', 'shim.json');
    for (let n = 0; n < 100 && !existsSync(file); n++) await delay(20);
    return JSON.parse(await readFile(file, 'utf8'));
  };
  return call;
}

for (const [title, backend, exposed] of [
  ['an old three-tool project machine', [...toolNames, 'remote_exec'], toolNames],
  ['a five-tool project machine', [...toolNames, 'workspace__bash_output', 'workspace__bash_stop', 'remote_exec'],
    [...toolNames, 'workspace__bash_output', 'workspace__bash_stop']],
  ['a project machine with a new workspace tool', [...toolNames, 'remote_exec', 'workspace__other'], [...toolNames, 'workspace__other']],
]) test(`the Core isolated entry exposes the \`workspace__\` tools ${title} lists and is ready`, async t => {
  const call = await coreBackend(t, backend);
  await call(1, 'initialize', { protocolVersion: 1 });
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  const prompt = await call(3, 'session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
  assert.equal(prompt.error, undefined);
  assert.deepEqual(prompt.result._meta.tools, exposed);
  assert.deepEqual(prompt.result._meta.eager, exposed);
});

test('the Core isolated entry hands the text and image blocks of a prompt to agy unchanged and drops other blocks', async t => {
  const call = await coreBackend(t, toolNames);
  const { result: { agentCapabilities } } = await call(1, 'initialize', { protocolVersion: 1 });
  assert.equal(agentCapabilities.loadSession, true);
  assert.deepEqual(agentCapabilities.sessionCapabilities.systemPrompt, {});
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  const blocks = [{ type: 'text', text: 'look' }, { type: 'image', mimeType: 'image/png', data: png },
    { type: 'audio', mimeType: 'audio/wav', data: 'AAAA' }, { type: 'image', mimeType: 'image/jpeg', data: jpeg }];
  const prompt = await call(3, 'session/prompt', { sessionId: session.result.sessionId, prompt: blocks });
  assert.equal(prompt.error, undefined);
  assert.deepEqual(prompt.result._meta.prompt, [blocks[0], blocks[1], blocks[3]]);
});

test('the Core isolated entry is ready once the `workspace__` tools of every page have been delivered', async t => {
  const call = await coreBackend(t, [[...toolNames, 'remote_exec'], ['workspace__bash_output', 'workspace__bash_stop']]);
  await call(1, 'initialize', { protocolVersion: 1 });
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  const prompt = await call(3, 'session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
  assert.equal(prompt.error, undefined);
  assert.deepEqual(prompt.result._meta.tools, [...toolNames, 'workspace__bash_output', 'workspace__bash_stop']);
  assert.deepEqual(prompt.result._meta.eager, [...toolNames, 'workspace__bash_output', 'workspace__bash_stop']);
});

test('an explicitly required workspace with an empty root tool list refuses initialization before any turn', async t => {
  const call = await coreBackend(t, []);
  await assert.rejects(call(1, 'initialize', { protocolVersion: 1, _meta: { coda: { friendMcpNames: ['workspace'] } } }),
    { rpcCode: -32603, failure: { code: 'service_unavailable', effects: 'none' } });
  await assert.rejects(call(2, 'session/prompt', { prompt: [{ type: 'text', text: 'hi' }] }), /尚未初始化/);
});

test('a failed workspace discovery refuses initialization before any turn', async t => {
  const before = process.env.CODA_MCP_RETRY_BUDGET_MS;
  process.env.CODA_MCP_RETRY_BUDGET_MS = '200';
  t.after(() => { if (before === undefined) delete process.env.CODA_MCP_RETRY_BUDGET_MS; else process.env.CODA_MCP_RETRY_BUDGET_MS = before; });
  const call = await coreBackend(t, [], { mcp: () => unavailable(503) });
  await assert.rejects(call(1, 'initialize', { protocolVersion: 1 }), error => error.failure?.code === 'service_unavailable');
});

const mcpAnswer = (message, result) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) });
const codaOffered = { protocolVersion: 1, _meta: { coda: { friendMcpNames: ['workspace', 'coda'] } } };
const codaTools = { tools: [{ name: 'workflow_task', inputSchema: { type: 'object' } }] };

for (const workspace of [false, true]) test(`agy splits slash words only without workspace (workspace=${workspace})`, async t => {
  const call = await coreBackend(t, toolNames, { mcp: (server, message) => {
    if (server === 'coda' && message.method === 'tools/list') return mcpAnswer(message, codaTools);
  } });
  const friendMcpNames = workspace ? ['workspace', 'coda'] : ['coda'];
  await call(1, 'initialize', { protocolVersion: 1, _meta: { coda: { friendMcpNames } } });
  const { result: { sessionId } } = await call(2, 'session/new', { cwd: '/project', mcpServers: [] });
  const text = text => ({ type: 'text', text });
  const image = { type: 'image', mimeType: 'image/png', data: png };
  const blocks = [text('上下文\n请看 /plan 和 /Users/foo'), image, text('/learn\t/grill-me a/b / '),
    text('//plan'), text('a //plan /x')];
  const { result } = await call(3, 'session/prompt', { sessionId, prompt: blocks });
  assert.deepEqual(result._meta.prompt, workspace ? blocks : [
    text('上下文\n请看 /'), text('plan 和 /'), text('Users/foo'), image, text('/'), text('learn\t/'), text('grill-me a/b / '),
    text('//'), text('plan'), text('a //'), text('plan /'), text('x'),
  ]);
});

test('a `coda` tool list that fails once is asked again, and the first turn calls `coda`', async t => {
  let lists = 0;
  const call = await coreBackend(t, toolNames, { mcp: (server, message) => {
    if (server !== 'coda') return;
    if (message.method === 'tools/list') return ++lists === 1 ? { status: 502, headers: {}, body: '' } : mcpAnswer(message, codaTools);
    if (message.method === 'tools/call') return mcpAnswer(message, { content: [{ type: 'text', text: 'CODA_' + message.params.name }] });
  } });
  assert.equal((await call(1, 'initialize', codaOffered)).error, undefined);
  assert.equal(lists, 2);
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  assert.deepEqual(session.result._meta.coda.friendMcpNames, ['coda']);
  const prompt = await call(3, 'session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
  assert.equal(prompt.error, undefined);
  assert.deepEqual(prompt.result._meta.coda.result.content, [{ type: 'text', text: 'CODA_workflow_task' }]);
});

test('a workspace tool list that fails once as the run starts is asked again, and the session has the workspace tools', async t => {
  let lists = 0;
  const call = await coreBackend(t, toolNames, { mcp: (server, message) => {
    if (server === undefined && message.method === 'tools/list' && ++lists === 1) return { status: 503, headers: {}, body: '' };
  } });
  assert.equal((await call(1, 'initialize', { protocolVersion: 1 })).error, undefined);
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  const prompt = await prompted(call, session);
  assert.equal(prompt.error, undefined);
  assert.deepEqual(prompt.result._meta.tools, toolNames);
});

test('a `coda` tool list that keeps failing is a passing unavailability, with no agy started', { timeout: 20000 }, async t => {
  let lists = 0;
  const launched = [];
  const call = await coreBackend(t, toolNames, { spawnAgent: () => launched.push(true), mcp: (server, message) => {
    if (server === 'coda' && message.method === 'tools/list') { lists++; return { status: 502, headers: {}, body: '' }; }
  } });
  await assert.rejects(call(1, 'initialize', codaOffered),
    error => error.rpcCode === -32603 && error.failure.code === 'service_unavailable' && error.failure.effects === 'none');
  assert.ok(lists > 1);
  assert.deepEqual(launched, []);
  await assert.rejects(call(2, 'session/new', { cwd: '/no-project', mcpServers: [] }), { message: 'Antigravity 尚未初始化' });
});

for (const [title, answer] of [
  ['an empty `coda` tool list leaves the source out', message => message.method === 'tools/list' ? mcpAnswer(message, { tools: [] }) : undefined],
  ['a `coda` source the project machine refuses is left out', message => message.id === undefined ? undefined
    : { status: 200, headers: {}, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: '工具没有授权' } }) }],
]) test(title + ', asked once, and the session goes on without it', async t => {
  let asked = 0;
  const call = await coreBackend(t, toolNames, { mcp: (server, message) => {
    if (server !== 'coda') return;
    if (message.id !== undefined) asked++;
    return answer(message);
  } });
  assert.equal((await call(1, 'initialize', codaOffered)).error, undefined);
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  assert.deepEqual(session.result._meta.coda.friendMcpNames, []);
  const config = JSON.parse(await readFile(join(call.dir, 'home', '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  assert.deepEqual(Object.keys(config.mcpServers), ['workspace']);
  const before = asked;
  await delay(400);
  assert.equal(asked, before);
});

test('a stop while `coda` is asked again ends the asking', async t => {
  let lists = 0;
  const failed = Promise.withResolvers();
  const call = await coreBackend(t, toolNames, { mcp: (server, message) => {
    if (server !== 'coda' || message.method !== 'tools/list') return;
    lists++;
    failed.resolve();
    return { status: 502, headers: {}, body: '' };
  } });
  const initialized = call(1, 'initialize', codaOffered);
  await failed.promise;
  call.stop.abort();
  await assert.rejects(initialized, { name: 'AbortError' });
  const after = lists;
  await delay(1200);
  assert.equal(lists, after);
});

// A named source of the project machine: it lists `tools` and answers each call with `<NAME>_<tool>`. `fault(method, count)` is asked first on
// each request to it (`count`: how many times that method has been asked of it, discovery included, and the message); what it returns is the answer.
function source(name, tools, fault = () => {}) {
  const asked = {};
  const handler = async (server, message, signal) => {
    if (server !== name) return;
    const count = asked[message.method] = (asked[message.method] ?? 0) + 1;
    const faulty = await fault(message.method, count, signal, message);
    if (faulty) return faulty;
    if (message.method === 'tools/list') return mcpAnswer(message, { tools: tools.map(tool => ({ name: tool, inputSchema: { type: 'object' } })) });
    if (message.method === 'tools/call') return mcpAnswer(message, { content: [{ type: 'text', text: `${name.toUpperCase()}_${message.params.name}` }] });
  };
  return Object.assign(handler, { asked });
}
const sources = (...handlers) => async (...args) => { for (const handler of handlers) { const answer = await handler(...args); if (answer) return answer; } };
const unavailable = status => ({ status, headers: {}, body: '' });
const hang = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
const prompted = (call, session) => call(3, 'session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] });
const offered = ['coda', 'docs'];
const named = { protocolVersion: 1, _meta: { coda: { friendMcpNames: ['workspace', ...offered] } } };

test('business-only initialize and the first tool call never contact the workspace root', async t => {
  const coda = source('coda', ['workflow_task']);
  let roots = 0;
  const call = await coreBackend(t, toolNames, { mcp: (...args) => {
    if (args[0] === 'coda') return coda(...args);
    roots++;
    return unavailable(404);
  } });
  await call(1, 'initialize', { protocolVersion: 1, _meta: { coda: { friendMcpNames: ['coda'] } } });
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  const prompt = await prompted(call, session);
  assert.deepEqual(prompt.result._meta.coda.result.content, [{ type: 'text', text: 'CODA_workflow_task' }]);
  assert.equal(roots, 0);
});

for (const slow of offered) test(`the first turn waits for the \`${slow}\` tool list agy asks later than the others, and never overtakes it`, async t => {
  const faults = (name, tools) => source(name, tools, async (method, count) => {
    // The first list is the lender's discovery, the second is the one agy asks for as the session opens.
    if (name === slow && method === 'tools/list' && count === 2) await delay(300);
  });
  const call = await coreBackend(t, toolNames, { mcp: sources(faults('coda', ['workflow_task']), faults('docs', ['search_docs'])) });
  assert.equal((await call(1, 'initialize', named)).error, undefined);
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  assert.deepEqual(session.result._meta.coda.friendMcpNames, offered);
  const prompt = await prompted(call, session);
  assert.equal(prompt.error, undefined);
  // What agy had listed by the time the prompt reached it: all of the services, not just the workspace's and the quick ones.
  assert.deepEqual(prompt.result._meta.early, { workspace: true, coda: true, docs: true });
  assert.deepEqual(prompt.result._meta.coda.result.content, [{ type: 'text', text: 'CODA_workflow_task' }]);
});

for (const [title, method, answer] of [
  ['its start answered 503', 'initialize', unavailable(503)],
  ['its start answered 502', 'initialize', unavailable(502)],
  ['its `initialized` notice answered 504', 'notifications/initialized', unavailable(504)],
  ['its tool list answered 502', 'tools/list', unavailable(502)],
  ['its tool list answered 503', 'tools/list', unavailable(503)],
]) test(`a \`coda\` source whose first start by agy fails — ${title} — is started again by the shim, and the session has its tools`, async t => {
  // The second request of a method is agy's own (the first is the lender's discovery).
  const coda = source('coda', ['workflow_task'], (asked, count) => asked === method && count === 2 ? answer : undefined);
  const call = await coreBackend(t, toolNames, { mcp: coda });
  assert.equal((await call(1, 'initialize', codaOffered)).error, undefined);
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  assert.equal(session.error, undefined);
  const prompt = await prompted(call, session);
  assert.equal(prompt.error, undefined);
  assert.equal(prompt.result._meta.early.coda, true);
  assert.deepEqual(prompt.result._meta.coda.result.content, [{ type: 'text', text: 'CODA_workflow_task' }]);
  assert.equal(coda.asked[method], 3);
});

test('a resumed session waits for every service to be listed to agy before it is answered', async t => {
  const coda = source('coda', ['workflow_task'], async (method, count) => { if (method === 'tools/list' && count === 2) await delay(300); });
  const call = await coreBackend(t, toolNames, { mcp: coda });
  await call(1, 'initialize', codaOffered);
  const before = Date.now();
  const resumed = await call(2, 'session/resume', { sessionId: '22222222-2222-4222-8222-222222222222', cwd: '/no-project', mcpServers: [] });
  assert.equal(resumed.error, undefined);
  assert.ok(Date.now() - before >= 250);
  assert.deepEqual(resumed.result._meta.coda.friendMcpNames, ['coda']);
  const prompt = await prompted(call, { result: { sessionId: '22222222-2222-4222-8222-222222222222' } });
  assert.deepEqual(prompt.result._meta.early, { workspace: true, coda: true });
});

for (const [title, fault] of [
  ['keeps answering 503', () => unavailable(503)],
  ['is never answered', (_method, _count, signal) => hang(signal)],
]) test(`a named source whose tool list agy asks ${title} within the budget: the session is refused as a passing unavailability and no prompt reaches agy`, async t => {
  const coda = source('coda', ['workflow_task'], (method, count, signal) => method === 'tools/list' && count > 1 ? fault(method, count, signal) : undefined);
  const call = await coreBackend(t, toolNames, { readyMs: 700, mcp: coda });
  await call(1, 'initialize', codaOffered);
  await assert.rejects(call(2, 'session/new', { cwd: '/no-project', mcpServers: [] }),
    error => error.rpcCode === -32603 && error.failure.code === 'service_unavailable' && error.failure.effects === 'none' && /未就绪/.test(error.message));
  // No answer of the opening came out, and the link takes no more: agy was never given a prompt.
  await assert.rejects(prompted(call, { result: { sessionId: '11111111-1111-4111-8111-111111111111' } }), { message: 'Antigravity 会话不匹配' });
  assert.deepEqual(await call.methods(), ['initialize', 'session/new']);
});

const json = { 'content-type': 'application/json' };
const stream = (id, body) => ({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n\n` });

test('a tool list agy is given as event-stream data, answering its request, is listed', async t => {
  const coda = source('coda', ['workflow_task'], (method, count, _signal, message) => method === 'tools/list' && count > 1 ? stream(message.id, { result: codaTools }) : undefined);
  const call = await coreBackend(t, toolNames, { readyMs: 700, mcp: coda });
  await call(1, 'initialize', codaOffered);
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  assert.equal(session.error, undefined);
  assert.equal((await prompted(call, session)).result._meta.early.coda, true);
});

for (const [title, wrong] of [
  ['an answer to another request', message => ({ status: 200, headers: json, body: JSON.stringify({ jsonrpc: '2.0', id: message.id + 100, result: codaTools }) })],
  ['event-stream events that answer other requests', message => stream(message.id + 100, { result: codaTools })],
  ['an error answer', message => ({ status: 200, headers: json, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: 'no' }, result: codaTools }) })],
]) test(`${title} to the tool list agy asks is not a list it was given: the session is refused and no prompt reaches agy`, async t => {
  const coda = source('coda', ['workflow_task'], (method, count, _signal, message) => method === 'tools/list' && count > 1 ? wrong(message) : undefined);
  const call = await coreBackend(t, toolNames, { readyMs: 700, mcp: coda });
  await call(1, 'initialize', codaOffered);
  await assert.rejects(call(2, 'session/new', { cwd: '/no-project', mcpServers: [] }),
    error => error.rpcCode === -32603 && error.failure.code === 'service_unavailable' && error.failure.effects === 'none');
  assert.deepEqual(await call.methods(), ['initialize', 'session/new']);
});

for (const [title, late] of [
  ['an error', { delay: 900, error: { code: -32000, message: 'late' } }],
  ['a result', { delay: 900 }],
]) test(`an opening that failed for its tools is answered once: agy answering it later with ${title} is not passed on`, async t => {
  const coda = source('coda', ['workflow_task'], (method, count) => method === 'tools/list' && count > 1 ? unavailable(503) : undefined);
  const call = await coreBackend(t, toolNames, { readyMs: 400, mcp: coda, agentEnv: { SHIM_OPEN_LATE: JSON.stringify(late) } });
  await call(1, 'initialize', codaOffered);
  await assert.rejects(call(2, 'session/new', { cwd: '/no-project', mcpServers: [] }), error => error.failure.code === 'service_unavailable');
  assert.deepEqual((await call.silence(1500)).filter(frame => frame.id === 2), []);
});

test('what the controller answers the shim is not what is listed to agy: only the tool names the shim says it wrote to agy count', async t => {
  let run;
  // The stand-in of the terminal error tests starts no MCP shim: the loopback is spoken to by hand.
  const call = await coreBackend(t, toolNames, { agent: 'friend-turn-agent.mjs', readyMs: 5000, remember: value => { run = value; } });
  await call(1, 'initialize', { protocolVersion: 1 });
  let answered = false;
  const opening = call(2, 'session/new', { cwd: '/no-project', mcpServers: [] }).then(value => { answered = true; return value; });
  const send = (method, body) => fetch(run.router.url, { method, headers: json, body: JSON.stringify(body) });
  const listed = await send('POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal((await listed.json()).result.tools.length, toolNames.length);
  await delay(400);
  assert.equal(answered, false, 'the controller answered a list, but the shim has written none');
  assert.equal((await send('PUT', { delivered: toolNames.slice(0, 2), done: false })).status, 204);
  await delay(400);
  assert.equal(answered, false, 'not all the tools');
  await send('PUT', { delivered: toolNames.slice(2), done: false });
  await delay(400);
  assert.equal(answered, false, 'all the tools, but the list has a page still to come');
  await send('PUT', { delivered: [], done: true });
  assert.equal((await opening).error, undefined);
});

// A `coda` list whose first page has all its tools and a next cursor, and whose last page, empty, agy asks for and waits on: the opening
// waits for that page to be written to agy, and fails as a passing unavailability if it never is within the budget.
function tailed(held) {
  return source('coda', ['workflow_task'], async (method, count, signal, message) => {
    if (method !== 'tools/list') return;
    if (message.params?.cursor !== 'tail') return mcpAnswer(message, { ...codaTools, nextCursor: 'tail' });
    // The lender's discovery asks the two pages first; agy's last page is the second time the tail is asked.
    if (count > 2) await Promise.race([held.promise, hang(signal)]);
    return mcpAnswer(message, { tools: [] });
  });
}

test('an opening is not answered while the last page of a named source, with no tool of its own, is still to be written to agy', async t => {
  const held = Promise.withResolvers();
  t.after(() => held.resolve());
  const coda = tailed(held);
  const call = await coreBackend(t, toolNames, { readyMs: 5000, mcp: coda });
  assert.equal((await call(1, 'initialize', codaOffered)).error, undefined);
  let answered = false;
  const opening = call(2, 'session/new', { cwd: '/no-project', mcpServers: [] }).then(value => { answered = true; return value; });
  for (let n = 0; n < 100 && coda.asked['tools/list'] < 4; n++) await delay(20);
  assert.equal(coda.asked['tools/list'], 4, 'agy asked for the last page');
  await delay(500);
  assert.equal(answered, false, 'the first page had every tool, but the list was not over');
  held.resolve();
  const session = await opening;
  assert.equal(session.error, undefined);
  assert.deepEqual(session.result._meta.coda.friendMcpNames, ['coda']);
  const prompt = await prompted(call, session);
  assert.equal(prompt.error, undefined);
  assert.equal(prompt.result._meta.early.coda, true);
});

test('an opening whose named source never has its last page written to agy is refused as a passing unavailability', async t => {
  const held = Promise.withResolvers();
  t.after(() => held.resolve());
  const call = await coreBackend(t, toolNames, { readyMs: 700, mcp: tailed(held) });
  await call(1, 'initialize', codaOffered);
  await assert.rejects(call(2, 'session/new', { cwd: '/no-project', mcpServers: [] }),
    error => error.rpcCode === -32603 && error.failure.code === 'service_unavailable' && error.failure.effects === 'none' && /未就绪/.test(error.message));
  assert.deepEqual(await call.methods(), ['initialize', 'session/new']);
});

test('an opening that failed for its tools is let go: the next opening of the link is not held off by it, and what agy says of the first is dropped', async t => {
  const coda = source('coda', ['workflow_task'], (method, count) => method === 'tools/list' && count > 1 ? unavailable(503) : undefined);
  const call = await coreBackend(t, toolNames, { readyMs: 300, mcp: coda, agentEnv: { SHIM_OPEN_LATE: JSON.stringify({ delay: 1200, error: { code: -32000, message: 'late' } }) } });
  await call(1, 'initialize', codaOffered);
  const unready = error => error.rpcCode === -32603 && error.failure?.code === 'service_unavailable';
  await assert.rejects(call(2, 'session/new', { cwd: '/no-project', mcpServers: [] }), unready);
  // The first has no answer of agy yet, but it is no longer open: this is refused for its tools too, not as a second opening at once.
  await assert.rejects(call(3, 'session/new', { cwd: '/no-project', mcpServers: [] }), unready);
  assert.deepEqual((await call.silence(1800)).filter(frame => frame.id === 2 || frame.id === 3), []);
});

test('a client that uses the request id of a failed opening again has it answered: agy is asked under an id of its own', { timeout: 15000 }, async t => {
  // The first list agy asks of `coda` stalls and fails after the opening has given up; the shim asks again and it comes through.
  // The stall is held by a latch the test releases once the opening has given up, so no wall clock decides the order.
  const stalled = Promise.withResolvers();
  t.after(() => stalled.resolve());
  const coda = source('coda', ['workflow_task'], async (method, count) => {
    if (method === 'tools/list' && count === 2) { await stalled.promise; return unavailable(503); }
  });
  const call = await coreBackend(t, toolNames, { readyMs: 1000, mcp: coda });
  await call(1, 'initialize', codaOffered);
  await assert.rejects(call(2, 'session/new', { cwd: '/no-project', mcpServers: [] }), error => error.failure?.code === 'service_unavailable');
  stalled.resolve();
  // The same id 2 again: it is answered once, and it is the answer of this opening, not of the one given up.
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  assert.equal(session.error, undefined);
  assert.equal(session.id, 2);
  assert.deepEqual(session.result._meta.coda.friendMcpNames, ['coda']);
  assert.equal((await prompted(call, session)).error, undefined);
});

for (const core of [true, false]) test(`an explicitly empty tool set permits a turn (core=${core})`, async t => {
  const call = await coreBackend(t, [], { core, agent: 'friend-turn-agent.mjs', readyMs: 300 });
  await call(1, 'initialize', { protocolVersion: 1 });
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  assert.equal((await prompted(call, session)).result.stopReason, 'end_turn');
});

test('a named source whose tool list agy never gets leaves the v1 friend session refused with a service_unavailable error', async t => {
  const coda = source('coda', ['workflow_task'], (method, count) => method === 'tools/list' && count > 1 ? unavailable(503) : undefined);
  const call = await workspaceBackend(t, toolNames, { readyMs: 700,
    mcp: async (server, message, signal) => {
      const answer = await coda(server, message, signal);
      return answer && { status: answer.status, headers: answer.headers, body: answer.body };
    } });
  await call(1, 'initialize', codaOffered);
  await assert.rejects(call(2, 'session/new', { cwd: '/no-project', mcpServers: [] }), { code: 'service_unavailable' });
});

// The budget the controller's tools are asked and waited for within (CODA_MCP_RETRY_BUDGET_MS), for this test.
const budget = (t, ms) => {
  process.env.CODA_MCP_RETRY_BUDGET_MS = String(ms);
  t.after(() => { delete process.env.CODA_MCP_RETRY_BUDGET_MS; });
};
const tool = name => ({ name, inputSchema: { type: 'object' } });

for (const [title, list] of [
  ['answers its list with no `tools`', message => mcpAnswer(message, {})],
  ['lists more than 512 tools', message => mcpAnswer(message, { tools: Array.from({ length: 513 }, (_, n) => tool('tool_' + n)) })],
  ['still has a next page after the eighth', message => {
    const page = Number(message.params?.cursor ?? 0);
    return mcpAnswer(message, { tools: [tool('tool_' + page)], nextCursor: String(page + 1) });
  }],
  ['ends its list with a cursor of 0', message => mcpAnswer(message, { tools: [tool('tool_0')], nextCursor: 0 })],
  ['ends its list with a cursor of false', message => mcpAnswer(message, { tools: [tool('tool_0')], nextCursor: false })],
  ['lists an entry with no name', message => mcpAnswer(message, { tools: [{}] })],
  ['lists a null entry', message => mcpAnswer(message, { tools: [null] })],
  ['lists an entry with no name among its tools', message => mcpAnswer(message, { tools: [tool('ok'), {}] })],
]) test(`a named source that ${title} is not taken as listed, nor cut short: initialize is refused as a passing unavailability`, async t => {
  budget(t, 1000);
  const launched = [];
  const call = await coreBackend(t, toolNames, { spawnAgent: () => launched.push(true),
    mcp: (server, message) => server === 'coda' && message.method === 'tools/list' ? list(message) : undefined });
  await assert.rejects(call(1, 'initialize', codaOffered),
    error => error.rpcCode === -32603 && error.failure.code === 'service_unavailable' && error.failure.effects === 'none');
  assert.deepEqual(launched, []);
});

test('a named source that starts a session of its own and answers as events is discovered, listed to agy and called in its sessions', async t => {
  budget(t, 3000);
  const live = new Set(), ready = new Set(), asked = {};
  const strict = (server, message, _signal, headers) => {
    if (server !== 'coda') return;
    // The lender's discovery is asked first: its answers name their headers as some servers do, not in lower case.
    const first = (asked[message.method] = (asked[message.method] ?? 0) + 1) === 1 && message.method !== 'tools/call';
    if (message.method === 'initialize') {
      const session = 'coda-' + (live.size + 1);
      live.add(session);
      return { status: 200, headers: { [first ? 'Content-Type' : 'content-type']: 'application/json', [first ? 'Mcp-Session-Id' : 'mcp-session-id']: session },
        body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) };
    }
    const session = headers?.['mcp-session-id'];
    if (!live.has(session)) return unavailable(400);
    if (message.method === 'notifications/initialized') { ready.add(session); return { status: 202, headers: {}, body: '' }; }
    if (!ready.has(session)) return unavailable(400);
    const result = message.method === 'tools/list' ? codaTools : { content: [{ type: 'text', text: 'CODA_' + message.params.name }] };
    return { status: 200, headers: { [first ? 'Content-Type' : 'content-type']: 'text/event-stream' },
      body: `event: message\ndata:${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n\n` };
  };
  const call = await coreBackend(t, toolNames, { mcp: strict });
  assert.equal((await call(1, 'initialize', codaOffered)).error, undefined);
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  assert.equal(session.error, undefined);
  assert.deepEqual(session.result._meta.coda.friendMcpNames, ['coda']);
  const prompt = await prompted(call, session);
  assert.equal(prompt.error, undefined);
  assert.equal(prompt.result._meta.early.coda, true);
  assert.deepEqual(prompt.result._meta.coda.result.content, [{ type: 'text', text: 'CODA_workflow_task' }]);
  assert.deepEqual([...live], ['coda-1', 'coda-2']);
});

test('a budget set in CODA_MCP_RETRY_BUDGET_MS is passed to agy and, in its MCP configuration, to every shim it starts', async t => {
  budget(t, 3000);
  const launched = [];
  const call = await coreBackend(t, toolNames, { mcp: source('coda', ['workflow_task']), spawnAgent: (_command, _args, options) => launched.push(options.env) });
  assert.equal((await call(1, 'initialize', codaOffered)).error, undefined);
  const config = JSON.parse(await readFile(join(call.dir, 'home', '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  assert.deepEqual(Object.keys(config.mcpServers), ['workspace', 'coda']);
  for (const server of Object.values(config.mcpServers)) assert.deepEqual(server.env, { CODA_MCP_RETRY_BUDGET_MS: '3000' });
  assert.equal(launched[0].CODA_MCP_RETRY_BUDGET_MS, '3000');
});

// The guard before the first prompt, for a session whose tools are not (any more) known to be listed: `run` is reset to that state.
for (const core of [true, false]) test(`a prompt on a session not known to have its tools listed is not passed to agy: ${core ? 'a not_accepted unavailability in the Core entry' : 'a service_unavailable error on the v1 link'}`, async t => {
  let run;
  const call = await coreBackend(t, toolNames, { core, readyMs: 300, remember: value => { run = value; } });
  await call(1, 'initialize', { protocolVersion: 1 });
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  assert.equal(run.toolsReady, true);
  run.toolsReady = false;
  run.toolListSent = Promise.withResolvers();
  await assert.rejects(prompted(call, session), core
    ? error => error.rpcCode === -32603 && error.message === '出借端 Antigravity 的主控 MCP 工具未就绪'
      && JSON.stringify(error.failure) === JSON.stringify({ _meta: { coda: { failure: { kind: 'service_unavailable', input: 'not_accepted' } } } })
    : error => error.failure.code === 'service_unavailable' && error.failure.effects === 'none');
  assert.deepEqual(await call.methods(), ['initialize', 'session/new']);
  // Once the lists have come, the same prompt goes through.
  run.toolListSent.resolve();
  assert.equal((await prompted(call, session)).error, undefined);
});

for (const platform of ['darwin', 'linux']) test(`on ${platform} agy is started directly, without an OS sandbox, in a private home, and its token is cleaned up`, async t => {
  const launched = [];
  const call = await coreBackend(t, toolNames, { platform, spawnAgent: (command, args, options) => launched.push({ command, args, options }) });
  await call(1, 'initialize', { protocolVersion: 1 });
  assert.equal(launched.length, 1);
  const [{ command, args, options }] = launched;
  const directory = await realpath(call.dir);
  assert.equal(command, await realpath(process.execPath));
  assert.deepEqual(args, ['acp', '--agent', 'coda-friend', '--disable-telemetry', '--dangerously-skip-permissions']);
  assert.equal(options.cwd, join(directory, 'workspace'));
  assert.equal(options.detached, true);
  assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
  assert.match(options.env.TMPDIR, new RegExp(`^${directory}/process-`));
  const network = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'];
  assert.deepEqual({ ...options.env, TMPDIR: undefined }, { HOME: join(directory, 'home'), TMPDIR: undefined, PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    ...Object.fromEntries(network.filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])) });
  assert.deepEqual(await readdir(options.cwd), []);
  const config = join(options.env.HOME, '.gemini', 'config');
  const preset = await readFile(join(config, 'agents', 'coda-friend', 'agent.md'), 'utf8');
  assert.match(preset, /^tools: \[\]$/m);
  assert.match(preset, /^inheritCustomizations: false$/m);
  assert.deepEqual(Object.keys(JSON.parse(await readFile(join(config, 'mcp_config.json'), 'utf8')).mcpServers), ['workspace']);
  const data = join(options.env.HOME, '.gemini', 'antigravity-cli');
  const token = join(data, 'antigravity-oauth-token');
  assert.equal(await readFile(token, 'utf8'), fixtureToken);
  assert.equal((await stat(token)).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await readFile(join(data, 'settings.json'), 'utf8')), { disableTelemetry: true });
  await call.end();
  assert.equal(existsSync(token), false);
  assert.equal(existsSync(options.env.TMPDIR), false);
});

test('start only lends on macOS or Linux', async () => {
  const run = { signal: new AbortController().signal };
  await assert.rejects(start(run, { platform: 'win32', executable: () => process.execPath, login: async () => fixtureToken }),
    { message: 'Antigravity 只能在 macOS 或 Linux 的出借端借出' });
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

test('the actual restricted agy discovers controller tools, rejects built-ins, and resumes', {
  skip: !['darwin', 'linux'].includes(process.platform) || !agy,
  timeout: 20000,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agy-friend-runtime-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seen = [], tools = [], inlined = [];
  let phase, requested = false;
  const mock = createServer(async (req, res) => {
    const input = await new Response(req).json();
    const names = input.tools?.flatMap(group => group.functionDeclarations?.map(tool => tool.name) ?? []) ?? [];
    let part = { text: 'fixture response' };
    if (JSON.stringify(input.contents).includes(phase)) inlined.push(...input.contents.flatMap(content => content.parts ?? []).filter(item => item.inlineData));
    if (names.length && JSON.stringify(input.contents).includes(phase)) {
      seen.push({ names, content: input.contents.at(-1) });
      if (requested === false) {
        requested = true;
        part = { functionCall: { name: 'run_command', args: { CommandLine: 'printf inert', toolSummary: 'Reject native tool' } } };
      } else if (requested === true) {
        requested = null;
        part = { functionCall: { name: 'mcp_workspace_workspace__read_file', args: { path: 'fixture.txt', toolSummary: 'Read fixture' } } };
      } else if (requested === null) {
        requested = 'coda';
        part = { functionCall: { name: 'mcp_coda_workflow_run', args: { toolSummary: 'Run fixture workflow' } } };
      }
    }
    const body = JSON.stringify({ candidates: [{ content: { role: 'model', parts: [part] }, finishReason: 'STOP', index: 0 }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: ' + body + '\n\n');
  });
  mock.listen(0, '127.0.0.1');
  await once(mock, 'listening');
  t.after(() => { mock.closeAllConnections(); mock.close(); });

  let listed, services;
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols },
    openStream: async (_ref, _name, { body }) => {
      const envelope = JSON.parse(body), message = JSON.parse(envelope.body);
      let result = {};
      if (message.method === 'initialize') result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: envelope.server ?? 'workspace', version: '1' } };
      if (message.method === 'tools/list') {
        services.add(envelope.server ?? 'workspace');
        result = { tools: (envelope.server === 'coda' ? ['workflow_run'] : toolNames).map(name => ({ name, description: 'Controller tool',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } } } })) };
        listed.resolve();
      }
      if (message.method === 'tools/call') {
        tools.push(message.params.name);
        result = { content: [{ type: 'text', text: 'CONTROLLER_FIXTURE_RESULT' }] };
      }
      return Response.json({ status: message.id === undefined ? 202 : 200, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) });
    } });
  t.after(async () => { await deactivate(); await host.close(); });
  const id = await activate(host.coda, { launch: run => start(run, {
    executable: () => agy, login: async () => fixtureToken,
    spawnAgent: (command, args, options) => {
      writeFileSync(join(options.env.HOME, '.gemini', 'antigravity-cli', 'settings.json'), '{"modelProvider":"gemini"}');
      return spawn(command, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'], env: {
        ...options.env, GEMINI_API_KEY: 'fake-local-only', GOOGLE_GEMINI_BASE_URL: `http://127.0.0.1:${mock.address().port}`,
      } });
    },
  }) });
  const probeDeadline = AbortSignal.timeout(5000);
  let catalog;
  while (!catalog?.models.length) {
    const [entry] = await host.coda.list(runtime, { scope: 'local' });
    catalog = entry?.spec;
    if (!catalog?.models.length) await delay(20, undefined, { signal: probeDeadline });
  }
  assert.ok(catalog.models.some(model => model.id === catalog.defaultModel));
  assert.ok(catalog.models.every(model => Array.isArray(model.efforts)));
  const grant = randomUUID(), participant = randomUUID(), bridge = randomUUID();
  // The signal of a request follows the one it was made with only while it is alive: the link's requests are kept to the end of the test.
  const requests = [];
  async function connect(resume) {
    listed = Promise.withResolvers();
    services = new Set();
    const stop = new AbortController(), connection = randomUUID();
    t.after(() => stop.abort());
    const identity = { caller: { plugin: 'friends' } };
    const ref = { kind, id };
    const url = 'http://stream/?' + new URLSearchParams({ grant, participant, connection, bridge });
    requests.push(new Request(url, { signal: stop.signal }));
    const out = await host.stream(ref, 'session', requests.at(-1), identity);
    const read = readFrames(out.body);
    assert.deepEqual((await read.next()).value, { ready: true });
    async function call(id, method, params) {
      const reply = await host.stream(ref, 'session', new Request(url, { method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n',
      }), identity);
      assert.equal(reply.status, 204);
      for await (const update of { [Symbol.asyncIterator]: () => ({ next: () => read.next() }) }) {
        if (update.id === id) {
          assert.equal(update.error, undefined, JSON.stringify(update.error));
          return update.result;
        }
      }
      assert.fail(`agy closed during ${method}`);
    }
    await call(1, 'initialize', codaOffered);
    const config = await call(2, resume ? 'session/resume' : 'session/new', { sessionId: resume, cwd: '/no-project', mcpServers: [] });
    const sessionId = resume ?? config.sessionId;
    assert.ok(sessionId);
    assert.deepEqual(config._meta.coda.friendMcpNames, ['coda']);
    // The real agy lists every configured service as it opens (or resumes) the session, and the answer came only once it had.
    assert.deepEqual([...services].sort(), ['coda', 'workspace']);
    await Promise.race([listed.promise, delay(5000, null, { ref: false }).then(() => { throw new Error('MCP discovery timed out'); })]);
    phase = resume ? 'fixture-reopen' : 'fixture-first';
    requested = false;
    await call(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: phase }, ...resume ? [] : [{ type: 'image', mimeType: 'image/png', data: png }]] });
    stop.abort();
    await read.return().catch(() => {});
    const tokenPath = join(dir, 'friend-sessions', grant, participant, 'home', '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
    for (let n = 0; n < 100 && existsSync(tokenPath); n++) await delay(10);
    assert.equal(existsSync(tokenPath), false);
    return sessionId;
  }
  const session = await connect(null);
  await connect(session);
  assert.equal(seen.some(({ names }) => names.includes('run_command') || names.includes('read_file') || names.includes('write_file')), false);
  assert.deepEqual(tools, ['workspace__read_file', 'workflow_run', 'workspace__read_file', 'workflow_run']);
  assert.match(JSON.stringify(seen), /unknown tool.*run_command/);
  assert.match(JSON.stringify(seen), /CONTROLLER_FIXTURE_RESULT/);
  assert.ok(inlined.length);
  assert.deepEqual(inlined.filter(({ inlineData }) => inlineData.mimeType !== 'image/png' || inlineData.data !== png), []);
});

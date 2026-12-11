import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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

test('the friend catalog keeps the CLI default and distinct levels, including an empty list', async t => {
  t.mock.property(process, 'platform', 'darwin');
  const dir = await mkdtemp(join(tmpdir(), 'agy-friend-catalog-'));
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols } });
  t.after(async () => { await deactivate(); await host.close(); await rm(dir, { recursive: true, force: true }); });
  const state = Promise.withResolvers();
  const coda = { ...host.coda, async put(ref, body) {
    const result = await host.coda.put(ref, body);
    if (ref.kind === runtime && body.spec.models.length) state.resolve(body.spec);
    return result;
  } };
  const probeDirs = [];
  await activate(coda, { launch: (run, options) => start(run, {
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
  assert.equal(probeDirs.length, 1);
  assert.equal(existsSync(probeDirs[0]), false);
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

async function workspaceBackend(t, backend) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-friend-workspace-'));
  t.mock.property(process, 'platform', 'darwin');
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols },
    openStream: async (_ref, _name, { body }) => {
      const message = JSON.parse(JSON.parse(body).body);
      const result = message.method === 'initialize' ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} } }
        : message.method === 'tools/list' ? { tools: backend.map(name => ({ name, inputSchema: { type: 'object' } })) } : {};
      return Response.json({ status: message.id === undefined ? 202 : 200, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) });
    } });
  t.after(async () => { await deactivate(); await host.close(); await rm(dir, { recursive: true, force: true }); });
  const id = await activate(host.coda, { launch: run => start(run, {
    executable: () => process.execPath, login: async () => fixtureToken,
    spawnAgent: (_command, _args, options) => spawn(process.execPath, [fileURLToPath(new URL('shim-agent.mjs', import.meta.url))], options),
  }) });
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

test('a project machine that lists no `workspace__` tool is never ready', async t => {
  const call = await workspaceBackend(t, ['remote_exec', 'other__read_file']);
  await call(1, 'initialize', { protocolVersion: 1 });
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  await assert.rejects(call(3, 'session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] }),
    { message: '出借端 Antigravity 的主控 MCP 工具未就绪' });
});

// A backend of name arrays is paged: each array is one `tools/list` page and `nextCursor` is the next page's index.
function page(backend, cursor) {
  const pages = Array.isArray(backend[0]) ? backend : [backend], index = Number(cursor ?? 0);
  const result = { tools: pages[index].map(name => ({ name, inputSchema: { type: 'object' } })) };
  return index + 1 < pages.length ? { ...result, nextCursor: String(index + 1) } : result;
}

// The Core isolated entry (agent/isolated-entry.mjs) opens its run with `core: true` and forwards to Core's callback.
// `mcp(server, message, signal)` may answer a callback itself; what it leaves (undefined) is answered as the workspace's.
async function coreBackend(t, backend, { platform = 'darwin', spawnAgent, mcp } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agy-core-workspace-'));
  t.mock.property(process, 'platform', platform);
  const stop = new AbortController();
  const native = await openRun({ directory: dir, stop, signal: stop.signal, core: true,
    executable: () => process.execPath,
    launch: run => start(run, { executable: () => process.execPath, login: async () => fixtureToken,
      spawnAgent: (command, args, options) => {
        spawnAgent?.(command, args, options);
        return spawn(process.execPath, [fileURLToPath(new URL('shim-agent.mjs', import.meta.url))], options);
      } }),
    forward: async (payload, signal) => {
      const envelope = JSON.parse(payload), message = JSON.parse(envelope.body);
      const own = await mcp?.(envelope.server, message, signal);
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

test('the Core isolated entry is never ready when the project machine lists no `workspace__` tool', async t => {
  const call = await coreBackend(t, ['remote_exec', 'other__read_file']);
  await call(1, 'initialize', { protocolVersion: 1 });
  const session = await call(2, 'session/new', { cwd: '/no-project', mcpServers: [] });
  await assert.rejects(call(3, 'session/prompt', { sessionId: session.result.sessionId, prompt: [{ type: 'text', text: 'hi' }] }),
    { message: '出借端 Antigravity 的主控 MCP 工具未就绪' });
  const { tools, call: refused } = await call.shim();
  assert.deepEqual(tools, []);
  assert.equal(refused.error.code, -32602);
});

const mcpAnswer = (message, result) => ({ status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: message.id, result }) });
const codaOffered = { protocolVersion: 1, _meta: { coda: { friendMcpNames: ['coda'] } } };
const codaTools = { tools: [{ name: 'workflow_task', inputSchema: { type: 'object' } }] };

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

test('a `coda` tool list that keeps failing is a passing unavailability, with no agy started', { timeout: 20000 }, async t => {
  let lists = 0;
  const launched = [];
  const call = await coreBackend(t, toolNames, { spawnAgent: () => launched.push(true), mcp: (server, message) => {
    if (server === 'coda' && message.method === 'tools/list') { lists++; return { status: 502, headers: {}, body: '' }; }
  } });
  await assert.rejects(call(1, 'initialize', codaOffered),
    error => error.rpcCode === -32602 && error.failure.code === 'service_unavailable' && error.failure.effects === 'none');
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

  let listed;
  const host = createMockCoda({ plugin: { id: 'antigravity', state: dir, protocols: manifest.contributes.protocols },
    openStream: async (_ref, _name, { body }) => {
      const envelope = JSON.parse(body), message = JSON.parse(envelope.body);
      let result = {};
      if (message.method === 'initialize') result = { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: envelope.server ?? 'workspace', version: '1' } };
      if (message.method === 'tools/list') {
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
  async function connect(resume) {
    listed = Promise.withResolvers();
    const stop = new AbortController(), connection = randomUUID();
    t.after(() => stop.abort());
    const identity = { caller: { plugin: 'friends' } };
    const ref = { kind, id };
    const url = 'http://stream/?' + new URLSearchParams({ grant, participant, connection, bridge });
    const out = await host.stream(ref, 'session', new Request(url, { signal: stop.signal }), identity);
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
    await call(1, 'initialize', { protocolVersion: 1, _meta: { coda: { friendMcpNames: ['coda'] } } });
    const config = await call(2, resume ? 'session/resume' : 'session/new', { sessionId: resume, cwd: '/no-project', mcpServers: [] });
    const sessionId = resume ?? config.sessionId;
    assert.ok(sessionId);
    assert.deepEqual(config._meta.coda.friendMcpNames, ['coda']);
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

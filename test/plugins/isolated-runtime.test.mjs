import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readFrames } from '@coda-console/protocol/frames';
import { createMockCoda, TEST_OWNER } from '../helpers/mock-coda.mjs';
import { queries } from './claude/fixture-sdk.mjs';

const kind = 'coda/agent-runtime@1';
const uuid = { type: 'string', pattern: '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const protocol = {
  name: kind,
  streams: {
    'runtime-out': { shape: 'read', input: object({ participant: uuid, connection: uuid }) },
    'runtime-in': { shape: 'write', input: object({ connection: uuid }) },
  },
  operations: { forget: { input: object({ participant: uuid }), result: object({}) } },
};
const peer = { machine: randomUUID(), role: 'backend' };
peer.device = 'backend:' + peer.machine;
const friends = { machine: TEST_OWNER, plugin: 'friends' };
const frame = value => JSON.stringify(value) + '\n';
const mcp = (method, id, params = {}) => ({ jsonrpc: '2.0', method, id, params });

for (const plugin of ['claude', 'antigravity']) {
  test(`${plugin} serves isolated Core connections and retains the Friends entry`, { timeout: 10000 }, async t => {
    if (plugin === 'antigravity') t.mock.property(process, 'platform', 'darwin');
    else {
      const sdk = new URL('./claude/fixture-sdk.mjs', import.meta.url).href;
      const hooks = registerHooks({ resolve(specifier, context, next) {
        if (specifier === '@anthropic-ai/claude-agent-sdk' && context.parentURL?.endsWith('/claude/friend-runtime.mjs'))
          return { url: sdk, shortCircuit: true };
        return next(specifier, context);
      } });
      t.after(() => hooks.deregister());
    }
    const { activate, deactivate } = await import(`../../plugins/${plugin}/friend-runtime.mjs`);
    const manifest = JSON.parse(await readFile(new URL(`../../plugins/${plugin}/package.json`, import.meta.url)));
    const state = await mkdtemp(join(tmpdir(), plugin + '-runtime-'));
    const host = createMockCoda({ plugin: { id: plugin, state, protocols: [protocol, ...manifest.contributes.protocols] } });
    let nativeSession = randomUUID();
    const launches = [];
    function launch(directory, url) {
      const closed = Promise.withResolvers();
      const stdout = new PassThrough(), stderr = new PassThrough();
      const child = { stdout, stderr, exited: closed.promise, kill() { stdout.end(); closed.resolve(); } };
      child.stdin = { async write(line, callback) {
        const { method, id, params } = JSON.parse(line);
        if (method === 'session/new' || method === 'session/load' || method === 'session/resume') {
          if (method !== 'session/new') assert.equal(params.sessionId, nativeSession);
          assert.equal(params.cwd, plugin === 'claude' ? '/project' : directory);
        }
        if (id !== undefined) stdout.write(frame({ jsonrpc: '2.0', id, result: { sessionId: nativeSession } }));
        callback?.();
      } };
      launches.push({ directory, url, child });
      return child;
    }
    host.coda.spawn = (_command, args, { cwd, env }) => {
      if (args[1] === '--forget-isolated') {
        return { stdout: new PassThrough(), stderr: new PassThrough(), exited: Promise.resolve({ code: 0 }) };
      }
      return launch(cwd, env.CODA_CLAUDE_FRIEND_MCP);
    };
    const old = await activate(host.coda, { launch: async run => {
      await mkdir(run.directory, { recursive: true });
      run.cwd = run.directory;
      run.child = launch(run.directory, run.router.url);
      run.closed = run.child.exited;
      run.signal.addEventListener('abort', () => run.child.kill(), { once: true });
    } });
    t.after(async () => {
      deactivate();
      await host.close();
      await Promise.all(launches.map(({ child }) => child.exited));
      await rm(state, { recursive: true, force: true });
    });
    const participant = randomUUID(), connection = randomUUID();
    const [entry] = await host.coda.list(kind);
    assert.equal(entry.spec.isolated, true);
    const ref = { kind, id: entry.id };
    const out = (caller, conn = connection, extra = {}) => host.stream(ref, 'runtime-out',
      new Request('http://runtime/?' + new URLSearchParams({ participant, connection: conn, ...extra })), { caller });
    const post = (body, conn = connection, caller = peer) => host.stream(ref, 'runtime-in',
      new Request('http://runtime/?connection=' + conn, { method: 'POST', body }), { caller });
    const forget = caller => host.call(ref, 'forget', { participant }, { caller });
    const send = async (method, id, params, conn = connection) =>
      assert.equal((await post(frame({ acp: mcp(method, id, params) }), conn)).status, 204);
    const next = async reader => {
      const step = await reader.next();
      assert.equal(step.done, false);
      return step.value;
    };
    const legacy = await host.stream({ kind: plugin + '/friend-runtime@1', id: old }, 'session',
      new Request('http://runtime/?' + new URLSearchParams({ participant, connection, grant: randomUUID(), bridge: randomUUID() })), { caller: friends });
    const legacyRead = readFrames(legacy.body);
    assert.deepEqual(await next(legacyRead), { ready: true });
    await legacyRead.return();

    for (const caller of [{ friend: {} }, { ...peer, plugin: 'friends' }, { ...peer, role: 'client' }, { machine: TEST_OWNER, plugin: 'other' }]) {
      await assert.rejects(out(caller), { code: 'forbidden' });
      await assert.rejects(forget(caller), { code: 'forbidden' });
    }
    await assert.rejects(out(peer, connection, { grant: randomUUID() }), { code: 'invalid_input' });
    let reader = readFrames((await out(peer)).body, { maxBytes: 2 * 1024 * 1024 });
    assert.deepEqual(await next(reader), { ready: true });
    await assert.rejects(out(peer, randomUUID()), { code: 'conflict' });
    await assert.rejects(post('\n', connection, { machine: randomUUID() }), { code: 'not_found' });
    await assert.rejects(post('\n', connection, friends), { code: 'not_found' });
    assert.deepEqual(await forget(friends), {});
    assert.equal((await post('\n')).status, 204);
    await assert.rejects(post('{}\n{}\n'), { code: 'invalid_input' });

    await send('initialize', 1, { protocolVersion: 1, _meta: { coda: { friendMcpNames: ['coda', '../unsafe'] } } });
    if (plugin === 'antigravity') {
      // Discovery must finish while the initialize POST has already returned.
      for (const method of ['initialize', 'notifications/initialized', 'tools/list']) {
        const callback = await next(reader);
        assert.equal(callback.request.server, 'coda');
        const message = JSON.parse(callback.request.body);
        assert.equal(message.method, method);
        const result = method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: [{ name: 'fixture' }] };
        assert.equal((await post(frame({ mcpResult: callback.mcp, result: {
          status: message.id === undefined ? 202 : 200, headers: {}, body: JSON.stringify({ ...message, result }),
        } }))).status, 204);
      }
    }
    const initialized = (await next(reader)).acp;
    assert.equal(initialized.id, 1);
    if (plugin === 'antigravity') assert.equal(initialized.result.agentCapabilities.loadSession, true);
    await send('session/load', 'invalid-load', { sessionId: 'invalid', cwd: '/project' });
    const rejected = (await next(reader)).acp;
    assert.equal(rejected.jsonrpc, '2.0');
    assert.equal(rejected.id, 'invalid-load');
    assert.equal(rejected.error.code, -32602);
    const names = { coda: { friendMcpNames: ['coda', '../unsafe'] } };
    await send('session/new', 2, { cwd: '/project', _meta: names });
    const opened = (await next(reader)).acp;
    assert.equal(opened.id, 2);
    if (plugin === 'claude') {
      nativeSession = opened.result.sessionId;
      const [runtime] = await host.coda.list(kind);
      const efforts = model => runtime.spec.models.find(({ id }) => id === model).efforts.map(({ id }) => id);
      assert.equal(runtime.spec.defaultModel, 'fixture-model-v1');
      assert.deepEqual(efforts('fixture-model-v1'), ['low', 'high']);
      assert.deepEqual(efforts('other-model'), ['high']);
      assert.deepEqual(efforts('claude-custom-1'), []);
    }
    assert.equal(opened.result.sessionId, nativeSession);
    async function current() {
      if (plugin === 'antigravity') return launches.at(-1);
      const query = queries.get(nativeSession);
      const config = JSON.parse(await readFile(query.options.extraArgs['mcp-config']));
      return { directory: query.options.cwd, url: config.mcpServers.controller.url, child: { exited: Promise.resolve() } };
    }
    const first = await current();
    if (plugin === 'claude') {
      await send('session/new', 'second-open', { cwd: '/project', _meta: { coda: { friendMcpNames: ['unapproved'] } } });
      assert.equal((await next(reader)).acp.error.code, -32600);
      assert.equal((await fetch(first.url + '/unapproved', { method: 'POST', body: '{}' })).status, 404);
    }
    const named = first.url + '/coda';
    const http = (url, body, signal) => fetch(url, { method: 'POST', body, signal });
    assert.equal((await http(first.url + '/../unsafe', '{}')).status, 404);
    assert.equal((await http(first.url, ' '.repeat(1024 * 1024 + 1))).status, 413);
    const request = frame(mcp('tools/list', 10));
    const exact = request + ' '.repeat(1024 * 1024 - Buffer.byteLength(request));
    const response = http(named, exact);
    const call = await next(reader);
    assert.equal(call.request.body.length, 1024 * 1024);
    assert.equal(call.request.server, 'coda');
    const answer = { mcpResult: call.mcp, result: { status: 200, headers: {}, body: '{}' } };
    const base = frame(answer);
    const padded = base.trimEnd() + ' '.repeat(2 * 1024 * 1024 - Buffer.byteLength(base) + 1);
    await assert.rejects(post(padded + ' \n'), { code: 'invalid_input' });
    assert.equal((await post(padded + '\n')).status, 204);
    assert.equal((await response).status, 200);
    const cancelRequest = http(named, frame(mcp('tools/call', 11)));
    const pending = await next(reader);
    await send('session/cancel', undefined, { sessionId: nativeSession });
    assert.deepEqual(await next(reader), { mcpCancel: pending.mcp });
    assert.equal((await cancelRequest).status, 502);
    assert.equal((await post(frame({ ...answer, mcpResult: pending.mcp }))).status, 204);

    const abort = new AbortController();
    const disconnected = assert.rejects(http(named, frame(mcp('tools/call', 12)), abort.signal), { name: 'AbortError' });
    const interrupted = await next(reader);
    abort.abort();
    await disconnected;
    assert.deepEqual(await next(reader), { mcpCancel: interrupted.mcp });

    await reader.return();
    await first.child.exited;
    await assert.rejects(post('\n'), { code: 'not_found' });
    const resumed = randomUUID();
    reader = readFrames((await out(peer, resumed)).body);
    assert.deepEqual(await next(reader), { ready: true });
    await send('initialize', 3, { protocolVersion: 1 }, resumed);
    assert.equal((await next(reader)).acp.id, 3);
    await send('session/load', 4, { sessionId: nativeSession, cwd: '/project' }, resumed);
    assert.equal((await next(reader)).acp.id, 4);
    const second = await current();
    assert.equal(second.directory, first.directory);
    const core = { machine: peer.machine, plugin: 'coda' };
    assert.deepEqual(await forget(core), {});
    assert.deepEqual(await forget(core), {});
    await second.child.exited;
    await assert.rejects(stat(first.directory), { code: 'ENOENT' });
    assert.equal((await reader.next()).done, true);
  });
}

test('Claude forget removes the SDK transcript for the isolated directory only', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-isolated-transcript-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, 'config');
  const entry = fileURLToPath(new URL('../../plugins/claude/agent/entry.mjs', import.meta.url));
  async function fixture(name) {
    const cwd = join(root, name), sessionId = randomUUID();
    const project = join(config, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
    await mkdir(cwd);
    await mkdir(project, { recursive: true });
    const transcript = join(project, sessionId + '.jsonl');
    await writeFile(transcript, frame({ type: 'user', uuid: randomUUID(), sessionId, cwd,
      timestamp: new Date().toISOString(), message: { role: 'user', content: 'fixture' } }));
    return { cwd, transcript };
  }
  const own = await fixture('own'), other = await fixture('other');
  for (let replay = 0; replay < 2; replay++) {
    await promisify(execFile)(process.execPath, [entry, '--forget-isolated'], {
      cwd: own.cwd, env: { ...process.env, CLAUDE_CONFIG_DIR: config },
    });
    await assert.rejects(stat(own.transcript), { code: 'ENOENT' });
    assert.ok((await stat(other.transcript)).isFile());
  }
});

import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFrames, writeFrames } from '@coda-console/protocol/frames';
import { assertModelTools, captureEvidence, fakeResponses } from '../../helpers/codex-responses.mjs';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { registerIsolated, KIND } from '../../../plugins/codex/lib/isolated-runtime.mjs';
import { FRAME_BYTES, openIsolated } from '../../../plugins/codex/lib/isolated-session.mjs';
import { reverseTools } from '../../../plugins/codex/agent/isolated-tools.mjs';
import { isolatedCommand, isolatedConfig, nativeCodex } from '../../../plugins/codex/agent/isolated-config.mjs';

const nativeId = randomUUID(), bridgeId = randomUUID();
const native = { kind: 'coda/agent@1', id: nativeId, owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'codex', agent: 'codex' } };
const bridge = { kind: 'friends/agent-bridge@1', id: bridgeId, owner: TEST_OWNER, plugin: 'friends', spec: {} };
const backend = { machine: TEST_OWNER };
const peer = { rootAuthor: 'ed25519:' + 'a'.repeat(64), machine: 'ed25519:' + 'b'.repeat(64) };
const friend = { plugin: 'friends', machine: 'gateway', role: 'backend', delegatedFriend: peer };
const principal = ['friend', peer.rootAuthor, peer.machine];
const revocation = 'codex/friend-runtime@1';
const runtime = { name: KIND, streams: { 'runtime-out': { shape: 'read' }, 'runtime-in': { shape: 'write' } } };
const rpc = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });
const grant = { id: randomUUID(), from: 0, to: 100, limit: 1 };

async function fixture(t, { records = [native, bridge], ...options } = {}) {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'coda-isolated-codex-')));
  const mock = createMockCoda({ plugin: { id: 'codex', state }, records, protocols: [runtime] });
  const { coda } = mock;
  coda.query = async (record, operation, input) => {
    assert.deepEqual(record, { kind: bridge.kind, id: bridge.id });
    assert.equal(operation, 'execution-grant');
    assert.ok(input.authorizationId === null || input.authorizationId === grant.id);
    assert.equal(input.target, (await coda.list(KIND))[0].id);
    return { ...grant, subject: { kind: 'rootAuthor', key: peer.rootAuthor }, isolation: peer };
  };
  const stop = await registerIsolated(coda, { platform: 'darwin', ...options });
  t.after(async () => {
    await stop?.();
    mock.close();
    await rm(state, { recursive: true, force: true });
  });
  const [record] = await coda.list(KIND);
  const ref = record && { kind: KIND, id: record.id };
  const participant = randomUUID(), connection = randomUUID();
  const admit = (caller, principal, authorizationId = null, participantId = participant) =>
    mock.contribute(KIND, 'execution-grant', { record: ref, caller, principal, authorizationId, participant: participantId });
  const revoke = async (caller, identity = peer) => mock.call({ kind: revocation, id: (await coda.list(revocation))[0].id },
    'forget-isolated', { runtime: ref.id, participant, peer: identity }, { caller });
  return { coda, mock, ref, record, participant, connection, admit, revoke };
}

test('Darwin and Linux publish the native runtime and revocation record', async t => {
  for (const platform of ['darwin', 'linux']) {
    const f = await fixture(t, { platform });
    assert.equal(f.record.spec.isolated, true);
    assert.equal(f.record.spec.nativeAgent, nativeId);
    assert.equal(f.record.spec.platform, platform);
    assert.equal((await f.coda.list(revocation)).length, 1);
  }
  assert.equal((await fixture(t, { records: [{ ...native, owner: 'another-machine' }] })).ref, undefined);
});

test('execution grants bind authenticated Core identities, Friends subjects and the existing directory scope', async t => {
  const f = await fixture(t);
  for (const caller of [
    { machine: TEST_OWNER, local: true }, { machine: TEST_OWNER, role: 'client' },
    { machine: 'other' }, { machine: 'other', role: 'backend', plugin: 'friends' },
    { machine: 'other', role: 'backend', plugin: 'codex' }, { friend: peer },
    { ...friend, friend: peer }, { ...friend, plugin: 'foreign' },
  ]) assert.equal(await f.admit(caller, principal), null);
  assert.equal(await f.admit(friend, ['friend', 'fake', peer.machine]), null);
  assert.equal(await f.admit({ ...friend, delegatedFriend: { ...peer, rootAuthor: 'fake' } }, ['friend', 'fake', peer.machine]), null);
  assert.deepEqual(await f.admit(friend, principal), { ...grant, scope: JSON.stringify(principal) });
  const local = await f.admit(backend, ['backend', TEST_OWNER]);
  assert.equal(local.id, f.ref.id);
  assert.equal(local.scope, JSON.stringify(['core', TEST_OWNER]));
  assert.equal(await f.admit(backend, ['backend', 'other']), null);
  assert.equal(await f.admit(backend, ['backend', TEST_OWNER], grant.id), null);
  const stopped = [];
  f.coda.isolated = { async stop(input) { stopped.push(input); } };
  await assert.rejects(f.revoke({ ...backend, plugin: 'foreign' }), { code: 'forbidden' });
  assert.deepEqual(await f.revoke({ ...backend, plugin: 'friends' }), {});
  assert.deepEqual(stopped, [{ runtime: f.ref.id, scope: JSON.stringify(principal), participant: f.participant }]);
  assert.equal(await f.admit(friend, principal), null);
});

test('the Core adapter rejects ACP frames larger than the runtime limit',
  { timeout: 5000 }, async t => {
    const directory = await mkdtemp(join(tmpdir(), 'coda-codex-isolated-frame-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const entry = new URL('../../../plugins/codex/agent/core-isolated-entry.mjs', import.meta.url);
    const child = spawn(process.execPath, [fileURLToPath(entry)], {
      signal: t.signal, env: { ...process.env, CODA_ISOLATED_DIR: directory, CODA_ISOLATED_MCP: 'http://127.0.0.1:1/mcp' },
    });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', part => { stderr += part; });
    child.stdout.resume();
    const closed = once(child, 'close');
    child.stdin.end(JSON.stringify(rpc(1, 'initialize', { protocolVersion: 1, padding: 'x'.repeat(FRAME_BYTES) })) + '\n');
    assert.equal((await closed)[0], 1);
    assert.match(stderr, /too_large/);
  });

test('the native CLI launches directly with private directories and only the network settings from the host', () => {
  const network = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy',
    'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'].map(name => [name, 'host-' + name]));
  const host = { ...network, HOME: '/host', CODEX_HOME: '/host/.codex', TMPDIR: '/host/tmp', PATH: '/host/bin',
    OPENAI_API_KEY: 'host-key', CODEX_CONFIG: 'host-config', CODEX_REFRESH_TOKEN_URL_OVERRIDE: 'host-url', CODA_TOKEN: 'host-token' };
  const plan = isolatedCommand({ executable: '/native/codex', root: '/private-session',
    config: isolatedConfig('/private-session/catalog.json'), host });
  assert.equal(plan.command, '/native/codex');
  assert.equal(plan.cwd, '/private-session/workspace');
  assert.equal(plan.args[0], 'app-server');
  for (const value of ['include_permissions_instructions=false', 'project_doc_max_bytes=0',
    'approval_policy="never"', 'sandbox_mode="read-only"']) assert.ok(plan.args.includes(value), value);
  assert.deepEqual(plan.env, { ...network, HOME: '/private-session/home', CODEX_HOME: '/private-session/home',
    TMPDIR: '/private-session/tmp', PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' });
});

test('nativeCodex resolves the locked macOS and Linux packages to their native executables', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'coda-native-codex-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [platform, arch, target] of [
    ['darwin', 'arm64', 'aarch64-apple-darwin'], ['darwin', 'x64', 'x86_64-apple-darwin'],
    ['linux', 'arm64', 'aarch64-unknown-linux-musl'], ['linux', 'x64', 'x86_64-unknown-linux-musl'],
  ]) {
    const dir = join(root, platform + '-' + arch);
    await mkdir(join(dir, 'vendor', target, 'bin'), { recursive: true });
    const bin = join(dir, 'vendor', target, 'bin', 'codex');
    await writeFile(bin, '');
    assert.equal(nativeCodex(platform, arch, name => {
      assert.equal(name, `@openai/codex-${platform}-${arch}/package.json`);
      return join(dir, 'package.json');
    }), bin);
  }
  assert.throws(() => nativeCodex('linux', 'ia32'), /不支持此平台：linux-ia32/);
});

async function nativeSession(t, catalogOverride) {
  const first = await fakeResponses(t, ['test-first', 'test-other']);
  const second = await fakeResponses(t, ['test-second']);
  const providers = Object.fromEntries(Object.entries({ first, second }).map(([name, { url }]) =>
    [name, { api: 'openai-responses', url }]));
  const serviceState = await mkdtemp(join(tmpdir(), 'coda-isolated-codex-services-'));
  t.after(() => rm(serviceState, { recursive: true, force: true }));
  for (const [name, provider] of Object.entries(providers)) {
    provider.keyFile = join(serviceState, name);
    await writeFile(provider.keyFile, 'key-' + name);
  }
  const loader = join(serviceState, 'catalog-override.mjs');
  if (catalogOverride) await writeFile(loader, `
    import { registerHooks } from 'node:module';
    registerHooks({ load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (!url.endsWith('/isolated-config.mjs')) return loaded;
      const source = loaded.source.toString();
      if (!source.includes('apply_patch_tool_type: null')) throw new Error('missing catalog anchor');
      return { ...loaded, source: source.replace('apply_patch_tool_type: null', ${JSON.stringify(catalogOverride)}) };
    } });
  `);
  const children = [];
  const f = await fixture(t);
  const grantScope = (await f.admit(backend, ['backend', TEST_OWNER])).scope;
  const hash = createHash('sha256').update(grantScope).digest('hex');
  const directory = join(f.coda.plugin.state, 'isolated-sessions', hash, f.participant);
  const stop = new AbortController();
  const callbacks = [], pending = new Map();
  const nativeRuntime = await openIsolated({
    frames: { read: readFrames },
    async spawn(command, args, options) {
      const child = spawn(command, catalogOverride ? ['--import', pathToFileURL(loader).href, ...args] : args,
        { ...options, detached: true, env: {
          PATH: process.env.PATH,
          CODEX_CONFIG: JSON.stringify({ features: { shell_tool: true }, web_search: 'live' }),
          CODA_PLUGIN_SETTINGS: JSON.stringify({ 'codex.modelProviders': ['first', 'second'] }),
          CODA_MODEL_PROVIDERS: JSON.stringify(providers),
        } });
      child.exited = new Promise(resolve => child.once('close', resolve));
      children.push(child);
      return child;
    },
  }, { directory, stop, signal: stop.signal,
    async forward({ server, body }) {
      const { id, method } = JSON.parse(body);
      callbacks.push([server, method]);
      const result = method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1' } }
        : { tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object' } }] };
      return id === undefined ? { status: 202, body: '' }
        : { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, result }) };
    },
  });
  f.coda.isolated = { async stop(input) {
    assert.deepEqual(input, { runtime: f.ref.id, scope: grantScope, participant: f.participant });
    stop.abort();
    await nativeRuntime.done;
  } };
  t.after(() => f.coda.isolated.stop({ runtime: f.ref.id, scope: grantScope, participant: f.participant }));
  const reading = (async () => {
    for await (const message of nativeRuntime.output) pending.get(message.id)?.resolve(message);
  })().catch(error => {
    if (stop.signal.aborted) return;
    for (const waiter of pending.values()) waiter.reject(error);
  });
  let next = 0;
  const send = async (method, params) => {
    const id = ++next, waiter = Promise.withResolvers();
    pending.set(id, waiter);
    try {
      await nativeRuntime.send(rpc(id, method, params));
      const answer = await waiter.promise;
      assert.ok(answer.result, JSON.stringify(answer));
      return answer.result;
    } finally { pending.delete(id); }
  };
  const session = { cwd: '/project', mcpServers: [{ name: 'injected', type: 'http', url: providers.second.url, headers: [] }],
    _meta: { coda: { friendMcpNames: ['notes', 'controller'] } } };
  await send('initialize', { protocolVersion: 1 });
  const { sessionId } = await send('session/new', session);
  return { f, children, callbacks, reading, session, sessionId, send, first, second };
}

test('native CLI keeps reverse MCP only through new, mode, model, provider restart, resume and load, then forget leaves no process group',
  { timeout: 15_000 }, async t => {
    const version = spawnSync(nativeCodex(), ['--version'], { encoding: 'utf8' });
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout.trim(), 'codex-cli 0.172.0');
    t.diagnostic(version.stdout.trim());
    const { f, children, callbacks, reading, session, sessionId, send, first, second } = await nativeSession(t);
    const prompt = async (phase, kind = 'first', model = 'gpt-6.2-sol') => {
      const starts = { first: first.requests.length, second: second.requests.length };
      const result = await send('session/prompt', { sessionId, prompt: [{ type: 'text', text: phase }] });
      assert.equal(result.stopReason, 'end_turn');
      for (const [name, capture] of Object.entries({ first, second })) {
        const requests = capture.requests.slice(starts[name]);
        assert.equal(requests.length, name === kind ? 1 : 0, phase + ' on ' + name);
        if (name !== kind) continue;
        captureEvidence(t, phase, requests);
        assertModelTools(requests, ['namespace:coda_notes', 'coda_notes.echo']);
        assert.equal(requests[0].body.model, model);
        assert.ok(!JSON.stringify(requests[0].body).includes('<permissions instructions>'), phase);
        assert.equal(requests[0].authorization, 'Bearer key-' + kind);
      }
    };
    await prompt('session/new');
    await send('session/set_mode', { sessionId, modeId: 'agent-full-access' });
    await prompt('session/set_mode');
    await send('session/set_config_option', { sessionId, configId: 'collaboration_mode', value: 'plan' });
    await prompt('collaboration_mode: plan');
    await send('session/set_config_option', { sessionId, configId: 'collaboration_mode', value: 'default' });
    await send('session/set_config_option', { sessionId, configId: 'model', value: 'first/test-first' });
    await prompt('providers.mjs: select first', 'first', 'test-first');
    await send('session/set_config_option', { sessionId, configId: 'model', value: 'first/test-other' });
    await prompt('model: change on same provider', 'first', 'test-other');
    await send('session/set_config_option', { sessionId, configId: 'model', value: 'second/test-second' });
    await prompt('providers.mjs: switch to second', 'second', 'test-second');
    await send('session/set_config_option', { sessionId, configId: 'model', value: 'gpt-6.2-sol' });
    await prompt('providers.mjs: switch back');
    for (const method of ['session/resume', 'session/load']) {
      await send('session/close', { sessionId });
      await send(method, { ...session, sessionId });
      await prompt(method);
    }
    assert.ok(callbacks.some(([server, method]) => server === 'notes' && method === 'tools/list'));
    assert.ok(callbacks.every(([server]) => server === 'notes'));
    assert.equal(children.length, 1);
    const [{ pid, spawnargs }] = children;
    const root = spawnargs.at(-2);
    assert.ok(JSON.parse(await readFile(join(root, 'model-catalog.json'))).models.every(m => m.shell_type === 'disabled' && m.apply_patch_tool_type === null));
    const processes = spawnSync('/bin/ps', ['-axo', 'pgid=,command='], { encoding: 'utf8' });
    assert.equal(processes.status, 0);
    assert.ok(processes.stdout.split('\n').some(line => line.trim().startsWith(pid + ' ') && line.includes('/bin/codex app-server')));
    for (let call = 0; call < 2; call++)
      assert.deepEqual(await f.mock.call(f.ref, 'forget', { participant: f.participant }, { caller: { ...backend, plugin: 'coda' } }), {});
    await reading;
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    await assert.rejects(readFile(join(root, 'model-catalog.json')), { code: 'ENOENT' });
  });

test('native CLI hands ACP image blocks to the model as ordered input_image data URLs',
  { timeout: 15_000 }, async t => {
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const jpeg = '/9j/4AAQSkZJRgABAQAASABIAAD/4QBMRXhpZgAATU0AKgAAAAgAAYdpAAQAAAABAAAAGgAAAAAAA6ABAAMAAAABAAEAAKACAAQAAAABAAAAAaADAAQAAAABAAAAAQAAAAD/7QA4UGhvdG9zaG9wIDMuMAA4QklNBAQAAAAAAAA4QklNBCUAAAAAABDUHYzZjwCyBOmACZjs+EJ+/8AAEQgAAQABAwEiAAIRAQMRAf/EAB8AAAEFAQEBAQEBAAAAAAAAAAABAgMEBQYHCAkKC//EALUQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+v/EAB8BAAMBAQEBAQEBAQEAAAAAAAABAgMEBQYHCAkKC//EALURAAIBAgQEAwQHBQQEAAECdwABAgMRBAUhMQYSQVEHYXETIjKBCBRCkaGxwQkjM1LwFWJy0QoWJDThJfEXGBkaJicoKSo1Njc4OTpDREVGR0hJSlNUVVZXWFlaY2RlZmdoaWpzdHV2d3h5eoKDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uLj5OXm5+jp6vLz9PX29/j5+v/bAEMAAgICAgICAwICAwUDAwMFBgUFBQUGCAYGBgYGCAoICAgICAgKCgoKCgoKCgwMDAwMDA4ODg4ODw8PDw8PDw8PD//bAEMBAgICBAQEBwQEBxALCQsQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEP/dAAQAAf/aAAwDAQACEQMRAD8A7iiiiv8AQA+XP//Z';
    const { sessionId, send, first } = await nativeSession(t);
    const result = await send('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Describe the images' },
      { type: 'image', mimeType: 'image/png', data: png }, { type: 'image', mimeType: 'image/jpeg', data: jpeg }] });
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(first.requests.length, 1);
    captureEvidence(t, 'image prompt', first.requests);
    assertModelTools(first.requests, ['namespace:coda_notes', 'coda_notes.echo']);
    const user = first.requests[0].body.input.filter(item => item.role === 'user' && item.content.some(part => part.text === 'Describe the images'));
    assert.equal(user.length, 1);
    assert.deepEqual(user[0].content.filter(part => part.type === 'input_image').map(part => part.image_url),
      ['data:image/png;base64,' + png, 'data:image/jpeg;base64,' + jpeg]);
  });

for (const [layout, override, leakage] of [
  ['top-level', "apply_patch_tool_type: 'freeform'", /unexpected custom:apply_patch at tools\[\d+\]/],
  ['nested', "apply_patch_tool_type: 'freeform', use_responses_lite: true", /unexpected custom:apply_patch at input\[\d+\]\.tools\[/],
]) {
  test(`native CLI leakage control catches apply_patch in ${layout} declarations`,
    { timeout: 15_000 }, async t => {
      const { sessionId, send, first } = await nativeSession(t, override);
      const result = await send('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Leakage control' }] });
      assert.equal(result.stopReason, 'end_turn');
      assert.equal(first.requests.length, 1);
      captureEvidence(t, 'apply_patch enabled: ' + layout, first.requests);
      const expected = ['namespace:coda_notes', 'coda_notes.echo'];
      assert.throws(() => assertModelTools(first.requests, expected), { name: 'AssertionError', message: leakage });
      if (layout === 'nested') {
        // A nonempty top-level list must not mask either nested declaration field.
        const [{ path, body }] = first.requests;
        const { tools } = body.input.find(item => item.type === 'additional_tools');
        const notes = tools.find(tool => tool.name === 'coda_notes');
        const functions = tools.find(tool => tool.name === 'functions');
        for (const key of ['tools', 'additional_tools']) {
          const mixed = { ...body, tools: [notes], input: [{ type: 'additional_tools', [key]: [functions] }] };
          assert.throws(() => assertModelTools([{ path, body: mixed }], expected),
            new RegExp('unexpected custom:apply_patch at input\\[0\\]\\.' + key + '\\['));
        }
      }
    });
}

const coreSource = process.env.CODA_CORE_57_SRC;
test('Core 57 signs quota denials and lookups, deduplicates by provider and execution, and only sends accepted prompts',
  { skip: !coreSource && 'set CODA_CORE_57_SRC to the pinned Core source directory' }, async t => {
    const load = file => import(pathToFileURL(join(coreSource, file)).href);
    const { RuntimeExecutions, executionHash, readExecutionFrame } = await load('components/session-config/runtime-executions.mjs');
    const { generateIdentity } = await load('domain/accord.mjs');
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    db.exec(`CREATE TABLE runtime_executions (
        provider_id TEXT, execution_id TEXT, authorization_id TEXT, target_id TEXT, caller TEXT,
        participant_id TEXT, turn_id TEXT, prompt_hash TEXT, started_at INTEGER, ended_at INTEGER, state TEXT,
        usage_json TEXT, route_json TEXT, PRIMARY KEY (provider_id, execution_id)
      )`);
    const store = {
      run: (sql, ...args) => db.prepare(sql).run(...args),
      one(sql, ...args) {
        const row = db.prepare(sql).get(...args);
        return row && Object.fromEntries(Object.entries(row).map(([key, value]) => [
          key.replace(/_json$/, '').replace(/_([a-z])/g, (_, next) => next.toUpperCase()),
          key.endsWith('_json') ? JSON.parse(value) : value,
        ]));
      },
      tx(work) {
        db.exec('BEGIN');
        try { const result = work(); db.exec('COMMIT'); return result; }
        catch (error) { db.exec('ROLLBACK'); throw error; }
      },
    };
    const received = [];
    const f = await fixture(t);
    let outputFrames;
    const adapter = new ReadableStream({ start(output) {
      outputFrames = output;
      output.enqueue({ ready: true });
    } });
    const controller = new AbortController(), { signal } = controller;
    t.after(() => controller.abort());
    const identity = generateIdentity();
    const core = new RuntimeExecutions({ store, identity: () => identity, now: () => 50,
      grant: (held, caller, serialized, participant, authorizationId) => f.admit(caller, JSON.parse(serialized), authorizationId, participant) });
    const stream = (name, input, frame, caller = friend) => core.stream(f.ref, name, {
      input, caller, signal, ...(frame && { body: writeFrames([frame]) }),
    }, async ({ body }) => {
      if (name === 'runtime-out') return new Response(writeFrames(adapter));
      for await (const { acp } of readFrames(body)) {
        received.push(acp.id);
        outputFrames.enqueue({ acp: { jsonrpc: '2.0', id: acp.id, result: { stopReason: 'end_turn' } } });
      }
      return new Response(null, { status: 204 });
    });
    const output = await stream('runtime-out', { participant: f.participant, connection: f.connection });
    const frames = readFrames(output.body);
    assert.deepEqual((await frames.next()).value, { ready: true });
    const turn = () => ({
      acp: rpc(randomUUID(), 'session/prompt', { sessionId: randomUUID(), prompt: [] }), execution: { turnId: randomUUID() },
    });
    const send = frame => stream('runtime-in', { connection: f.connection }, frame);
    const first = turn(), second = turn();
    assert.equal((await send(first)).status, 204);
    const accepted = (await frames.next()).value;
    assert.equal(accepted.execution.fact.state, 'completed');
    assert.equal(accepted.acp.id, first.acp.id);
    const retry = await send(first);
    assert.equal(retry.status, 200);
    assert.equal((await readExecutionFrame(retry.body)).fact.state, 'completed');
    const denied = await send(second);
    assert.equal(denied.status, 200);
    const receipt = await readExecutionFrame(denied.body);
    const binding = { executionId: second.acp.id, participantId: f.participant, turnId: second.execution.turnId, promptHash: executionHash(second.acp) };
    const route = { providerId: f.ref.id, providerAuthor: identity.author, principal: JSON.stringify(principal) };
    assert.equal(core.accept(route, binding, receipt).state, 'not_started');
    assert.deepEqual(received, [first.acp.id]);
    const { participantId: participant, executionId, turnId, promptHash } = binding;
    const lookup = await stream('runtime-result', { participant, executionId }, { turnId, promptHash });
    assert.equal(core.accept(route, binding, await readExecutionFrame(lookup.body)).state, 'not_started');
    await assert.rejects(stream('runtime-result', { participant, executionId }, { turnId, promptHash }, backend), { code: 'not_found' });
    assert.equal((await core.query(f.ref.id, executionId)).state, 'not_started');
    const otherId = randomUUID();
    assert.equal(core.reserve(otherId, binding, JSON.stringify(principal), grant).opened, true);
    assert.equal((await core.query(otherId, executionId)).state, 'running');
    await frames.return();
  });

test('dynamic tool dispatch only forwards negotiated calls and rejects stale resumed schemas', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coda-isolated-tool-manifest-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let advertised = 'echo';
  const invoked = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') return res.end('["notes"]');
    assert.equal(req.url, '/notes');
    const { id, method, params } = JSON.parse(await new Response(req).text());
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    const result = method === 'initialize' ? { protocolVersion: '2025-03-26' } : method === 'tools/list'
      ? { tools: [{ name: advertised, inputSchema: { type: 'object' } }] }
      : { content: [{ type: 'text', text: params.arguments.text }] };
    if (method === 'tools/call') invoked.push(params.name);
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const tools = reverseTools(root, 'http://127.0.0.1:' + server.address().port + '/'), threadId = randomUUID();
  const request = async params => {
    assert.deepEqual(params.dynamicTools[0].tools.map(({ name }) => name), ['echo']);
    return { thread: { id: threadId } };
  };
  await tools.thread({}, false, request);
  const token = { onCancellationRequested: () => ({ dispose() {} }) };
  const call = { threadId, namespace: 'coda_notes', tool: 'echo', arguments: { text: 'hello' } };
  assert.deepEqual(await tools.call(call, token), { success: true, contentItems: [{ type: 'inputText', text: 'hello' }] });
  assert.equal((await tools.call({ ...call, tool: 'shell' }, token)).success, false);
  assert.deepEqual(invoked, ['echo']);
  advertised = 'new-tool';
  await assert.rejects(tools.thread({ threadId }, true, () => assert.fail('stale transcript reopened')), /工具列表已变更/);
});

test('a resumed isolated session accepts new workspace tools and optional parameters but nothing revoked or narrowed', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coda-isolated-tool-growth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
  const old = [
    { name: 'workspace__read_file', description: 'Read', inputSchema: schema({ path: { type: 'string' } }, ['path']) },
    { name: 'workspace__bash', description: 'Run', inputSchema: schema({ command: { type: 'string' } }, ['command']) },
    { name: 'echo', description: 'Echo', inputSchema: schema({ text: { type: 'string' } }, ['text']) },
  ];
  let listed = old;
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') return res.end('["workspace"]');
    const { id, method } = JSON.parse(await new Response(req).text());
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: listed } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const tools = reverseTools(root, 'http://127.0.0.1:' + server.address().port + '/'), threadId = randomUUID();
  await tools.thread({}, false, async () => ({ thread: { id: threadId } }));
  const resume = () => tools.thread({ threadId }, true, async () => ({ thread: { id: threadId } }));
  const edit = (name, change) => old.map(tool => tool.name === name ? change(tool) : tool);
  const withSchema = (name, change) => edit(name, tool => ({ ...tool, inputSchema: change(tool.inputSchema) }));

  listed = old;
  await resume();
  listed = [...old, { name: 'workspace__bash_output', description: 'Output', inputSchema: schema({ id: { type: 'string' } }, ['id']) },
    { name: 'workspace__bash_stop', description: 'Stop', inputSchema: schema({ id: { type: 'string' } }, ['id']) }];
  await resume();
  listed = withSchema('workspace__bash', input => ({ ...input, properties: { ...input.properties,
    description: { type: 'string' }, timeout: { type: 'number' }, run_in_background: { type: 'boolean' } } }));
  await resume();
  listed = edit('workspace__bash', tool => ({ ...tool, description: 'Run, or in the background' }));
  await resume();

  const refused = async tools => { listed = tools; await assert.rejects(resume(), /工具列表已变更/); };
  await refused(old.filter(tool => tool.name !== 'workspace__bash'));
  await refused(withSchema('workspace__bash', input => ({ ...input, properties: { ...input.properties, timeout: { type: 'number' } }, required: ['command', 'timeout'] })));
  await refused(withSchema('workspace__bash', input => ({ ...input, properties: { command: { type: 'number' } } })));
  await refused(withSchema('workspace__bash', input => ({ ...input, required: [] })));
  await refused(withSchema('workspace__bash', input => ({ ...input, properties: {} })));
  await refused(withSchema('workspace__bash', input => ({ ...input, additionalProperties: true })));
  await refused(edit('echo', tool => ({ ...tool, description: 'Echo, reworded' })));
  await refused(withSchema('echo', input => ({ ...input, properties: { ...input.properties, loud: { type: 'boolean' } } })));
  await refused([...old, { name: 'other_tool', description: 'New', inputSchema: schema({}) }]);
  await refused(old.map(tool => tool.name === 'echo' ? { ...tool, name: 'workspace__echo' } : tool));
});

test('a resumed isolated session holds a named MCP service to what was saved, even for tools named like the workspace ones', async t => {
  const root = await mkdtemp(join(tmpdir(), 'coda-isolated-named-growth-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
  const report = { name: 'workspace__report', description: 'Report', inputSchema: schema({ id: { type: 'string' } }, ['id']) };
  const read = { name: 'workspace__read_file', description: 'Read', inputSchema: schema({ path: { type: 'string' } }, ['path']) };
  let services = { workspace: [read], reports: [report] };
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify(Object.keys(services)));
    const { id, method } = JSON.parse(await new Response(req).text());
    if (method === 'notifications/initialized') return res.writeHead(202).end();
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'initialize' ? { protocolVersion: '2025-03-26' } : { tools: services[req.url.slice(1)] } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const tools = reverseTools(root, 'http://127.0.0.1:' + server.address().port + '/'), threadId = randomUUID();
  await tools.thread({}, false, async () => ({ thread: { id: threadId } }));
  const resume = () => tools.thread({ threadId }, true, async () => ({ thread: { id: threadId } }));
  const refused = async next => { services = next; await assert.rejects(resume(), /工具列表已变更/); };

  await resume();
  services = { workspace: [read, { ...report, name: 'workspace__bash' }], reports: [report] };
  await resume();
  await refused({ workspace: [read], reports: [{ ...report, inputSchema: schema({ id: { type: 'string' }, note: { type: 'string' } }, ['id']) }] });
  await refused({ workspace: [read], reports: [report, { ...report, name: 'workspace__other' }] });
  await refused({ workspace: [read], reports: [report], audit: [{ ...report, name: 'workspace__audit' }] });
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { readFrames, writeFrames } from '@coda-console/protocol/frames';
import { assertModelTools, captureEvidence, fakeResponses } from '../../helpers/codex-responses.mjs';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { registerIsolated, KIND } from '../../../plugins/codex/lib/isolated-runtime.mjs';
import { FRAME_BYTES, MCP_BYTES, openIsolated } from '../../../plugins/codex/lib/isolated-session.mjs';
import { reverseTools } from '../../../plugins/codex/agent/isolated-tools.mjs';
import { isolatedCatalog, isolatedConfig, nativeCodex, requireDarwin, sandboxCommand } from '../../../plugins/codex/agent/isolated-config.mjs';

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

async function fixture(t, { records = [native, bridge], spawnChild, ...options } = {}) {
  const state = await realpath(await mkdtemp(join(tmpdir(), 'coda-isolated-codex-')));
  const mock = createMockCoda({ plugin: { id: 'codex', state }, records, protocols: [runtime] });
  const { coda } = mock;
  if (spawnChild) coda.spawn = spawnChild;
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
  const stream = (name, body, caller = backend, signal, identifiers = {}) => {
    const input = { connection, ...(name === 'runtime-out' ? { participant } : {}), ...identifiers };
    return mock.stream(ref, name, new Request('http://runtime/?' + new URLSearchParams(input), {
      signal, ...(body === undefined ? {} : { method: 'POST', body, duplex: 'half' }),
    }), { caller });
  };
  const send = (frame, caller) => stream('runtime-in', writeFrames([frame]), caller);
  const admit = (caller, principal, authorizationId = null, participantId = participant) =>
    mock.contribute(KIND, 'execution-grant', { record: ref, caller, principal, authorizationId, participant: participantId });
  const revoke = async (caller, identity = peer) => mock.call({ kind: revocation, id: (await coda.list(revocation))[0].id },
    'forget-isolated', { runtime: ref.id, participant, peer: identity }, { caller });
  return { coda, mock, ref, record, participant, connection, stream, send, admit, revoke };
}

test('Darwin publication binds the native record; Linux withdraws it and the launch guard forbids other OSes', async t => {
  const f = await fixture(t);
  assert.equal(f.record.spec.isolated, true);
  assert.equal(f.record.spec.nativeAgent, nativeId);
  assert.equal(f.record.spec.platform, 'darwin');
  const linux = await fixture(t, { platform: 'linux' });
  await linux.coda.put({ kind: KIND, key: 'local' }, { spec: f.record.spec });
  await registerIsolated(linux.coda, { platform: 'linux' });
  assert.deepEqual(await linux.coda.list(KIND), []);
  assert.deepEqual(await linux.coda.list(revocation), []);
  assert.throws(() => requireDarwin('linux'), { code: 'forbidden' });
  assert.equal((await fixture(t, { records: [{ ...native, owner: 'another-machine' }] })).ref, undefined);
});

test('only authenticated Core and Friends enter; execution grants bind caller and Friends subject', async t => {
  const f = await fixture(t, { open: async (_coda, { signal }) => {
    const done = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { done, output: (async function* () { await done; })() };
  } });
  for (const caller of [
    { machine: TEST_OWNER, local: true }, { machine: TEST_OWNER, role: 'client' },
    { machine: 'other' }, { machine: 'other', role: 'backend', plugin: 'friends' },
    { machine: 'other', role: 'backend', plugin: 'codex' }, { friend: peer },
    { ...friend, friend: peer }, { ...friend, plugin: 'foreign' },
  ]) {
    await assert.rejects(f.stream('runtime-out', undefined, caller, undefined, { rootAuthor: peer.rootAuthor }), { code: 'forbidden' });
    assert.equal(await f.admit(caller, principal), null);
  }
  assert.equal(await f.admit(friend, ['friend', 'fake', peer.machine]), null);
  assert.equal(await f.admit({ ...friend, delegatedFriend: { ...peer, rootAuthor: 'fake' } }, ['friend', 'fake', peer.machine]), null);
  assert.deepEqual(await f.admit(friend, principal), grant);
  assert.equal((await f.admit(backend, ['backend', TEST_OWNER])).id, f.ref.id);
  assert.equal(await f.admit(backend, ['backend', 'other']), null);
  assert.equal(await f.admit(backend, ['backend', TEST_OWNER], grant.id), null);
  for (const caller of [backend, { machine: 'other', role: 'backend', device: 'backend-token' }, friend, { ...backend, plugin: 'friends' }]) {
    const response = await f.stream('runtime-out', undefined, caller);
    const reader = readFrames(response.body);
    assert.deepEqual((await reader.next()).value, { ready: true });
    await reader.return();
    // Give the aborted run time to leave the active map before reopening with a different caller.
    await new Promise(resolve => setImmediate(resolve));
  }
});

test('Core stream frames, reverse MCP response and cancellation, and Friends revocation', async t => {
  const started = Promise.withResolvers();
  const f = await fixture(t, { async open(_coda, { directory, forward, signal }) {
    const output = new TransformStream(), writer = output.writable.getWriter();
    const done = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
      .then(() => writer.close());
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'transcript'), 'private');
    started.resolve({ directory, forward });
    return { done, output: output.readable, send: message => writer.write(message) };
  } });
  const response = await f.stream('runtime-out', undefined, friend);
  const frames = readFrames(response.body);
  assert.deepEqual((await frames.next()).value, { ready: true });
  const { directory, forward } = await started.promise;
  assert.equal((await f.stream('runtime-in', '\n', friend)).status, 204);
  await assert.rejects(f.stream('runtime-in', writeFrames([{ acp: rpc(1, 'initialize') }, { acp: rpc(2, 'initialize') }]), friend), { code: 'invalid_input' });
  await assert.rejects(f.send({ acp: rpc(1, 'initialize', { large: 'x'.repeat(FRAME_BYTES) }) }, friend), { code: 'invalid_input' });
  await assert.rejects(f.send({ acp: rpc(1, 'initialize') }, backend), { code: 'not_found' });
  const acp = rpc(1, 'initialize');
  assert.equal((await f.send({ acp }, friend)).status, 204);
  assert.deepEqual((await frames.next()).value, { acp });

  const request = { method: 'POST', server: 'notes', body: JSON.stringify(rpc(8, 'tools/list')), headers: {} };
  assert.equal((await forward({ ...request, body: 'x'.repeat(MCP_BYTES + 1) }, new AbortController().signal)).status, 413);
  const call = forward(request, new AbortController().signal);
  assert.deepEqual((await frames.next()).value, { mcp: 1, request });
  const result = { status: 200, headers: {}, body: '{}' };
  await assert.rejects(f.send({ mcpResult: 1, result: { ...result, body: 'x'.repeat(MCP_BYTES + 1) } }, friend), { code: 'invalid_input' });
  assert.equal((await f.send({ mcpResult: 1, result }, friend)).status, 204);
  assert.deepEqual(await call, result);

  const abort = new AbortController();
  const cancelled = assert.rejects(forward(request, abort.signal), { name: 'AbortError' });
  assert.equal((await frames.next()).value.mcp, 2);
  abort.abort();
  assert.deepEqual((await frames.next()).value, { mcpCancel: 2 });
  await cancelled;

  const disconnected = assert.rejects(forward(request, new AbortController().signal), { name: 'AbortError' });
  assert.equal((await frames.next()).value.mcp, 3);
  await assert.rejects(f.revoke({ plugin: 'friends', machine: 'other', role: 'backend' }), { code: 'forbidden' });
  assert.deepEqual(await f.revoke({ ...backend, plugin: 'friends' }), {});
  await disconnected;
  assert.deepEqual(await f.revoke({ ...backend, plugin: 'friends' }), {});
  await assert.rejects(readFile(join(directory, 'transcript')), { code: 'ENOENT' });
  await assert.rejects(f.stream('runtime-out', undefined, friend), { code: 'forbidden' });
  assert.equal(await f.admit(friend, principal), null);
  assert.equal((await frames.next()).done, true);
});

test('Seatbelt denies host HOME, .ssh, Coda state and project reads and writes including the APFS Data alias', { skip: process.platform !== 'darwin' }, async t => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'coda-host-files-')));
  t.after(() => rm(outside, { recursive: true, force: true }));
  const root = join(outside, 'state', 'sessions', 'participant');
  const catalog = join(root, 'model-catalog.json');
  for (const name of ['home', 'tmp', 'workspace']) await mkdir(join(root, name), { recursive: true });
  for (const name of ['home/.ssh', 'project', 'state/other']) await mkdir(join(outside, name), { recursive: true });
  await writeFile(catalog, JSON.stringify(isolatedCatalog([])));
  const paths = ['home/private', 'home/.ssh/private', 'project/private', 'state/other/private'].map(p => join(outside, p));
  for (const file of paths) await writeFile(file, 'host secret');
  const link = join(root, 'home', 'host-link');
  await symlink(paths[0], link);
  const plan = sandboxCommand({ executable: '/bin/bash', root, config: isolatedConfig(catalog), endpoints: [] });
  const opts = plan.args.slice(0, plan.args.indexOf('app-server'));
  const script = [
    'printf %s isolated > "$HOME/allowed" || exit 1',
    'printf %s isolated > "$TMPDIR/allowed" || exit 2',
    'IFS= read -r -d "" contents < "$1" || test -n "$contents" || exit 3',
    'if printf %s corrupt > "$1"; then exit 4; fi',
    'shift',
    'for file in "$@"; do',
    '  if { : < "$file"; } || { : > "$file"; }; then exit 5; fi',
    'done',
  ].join('\n');
  const result = spawnSync(plan.command, [...opts, '-c', script, 'probe', catalog, ...paths,
    ...paths.map(path => '/System/Volumes/Data' + path), link], { cwd: plan.cwd, env: plan.env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  for (const file of paths) assert.equal(await readFile(file, 'utf8'), 'host secret');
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
  const f = await fixture(t, { open: openIsolated, async spawnChild(command, args, options) {
    const child = spawn(command, catalogOverride ? ['--import', pathToFileURL(loader).href, ...args] : args, { ...options, detached: true, env: {
      PATH: process.env.PATH,
      CODEX_CONFIG: JSON.stringify({ features: { shell_tool: true }, web_search: 'live' }),
      CODA_PLUGIN_SETTINGS: JSON.stringify({ 'codex.modelProviders': ['first', 'second'] }),
      CODA_MODEL_PROVIDERS: JSON.stringify(providers),
    } });
    child.exited = new Promise(resolve => child.once('close', resolve));
    children.push(child);
    return child;
  } });
  const response = await f.stream('runtime-out');
  const pending = new Map(), callbacks = [];
  const reading = (async () => {
    for await (const frame of readFrames(response.body)) {
      if (frame.error) throw Error(frame.error.message);
      if (frame.acp && pending.has(frame.acp.id)) pending.get(frame.acp.id).resolve(frame.acp);
      if (frame.mcp) {
        const { id, method } = JSON.parse(frame.request.body);
        callbacks.push([frame.request.server, method]);
        const result = method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'notes', version: '1' } }
          : { tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object' } }] };
        await f.send({ mcpResult: frame.mcp, result: id === undefined ? { status: 202, body: '' }
          : { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, result }) } });
      }
    }
    for (const waiter of pending.values()) waiter.reject(Error('runtime closed'));
  })();
  reading.catch(error => { for (const waiter of pending.values()) waiter.reject(error); });
  let next = 0;
  const send = async (method, params) => {
    const id = ++next, waiter = Promise.withResolvers();
    pending.set(id, waiter);
    try {
      assert.equal((await f.send({ acp: rpc(id, method, params) })).status, 204);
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
  { skip: process.platform !== 'darwin', timeout: 15_000 }, async t => {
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

for (const [layout, override, leakage] of [
  ['top-level', "apply_patch_tool_type: 'freeform'", /unexpected custom:apply_patch at tools\[\d+\]/],
  ['nested', "apply_patch_tool_type: 'freeform', use_responses_lite: true", /unexpected custom:apply_patch at input\[\d+\]\.tools\[/],
]) {
  test(`native CLI leakage control catches apply_patch in ${layout} declarations`,
    { skip: process.platform !== 'darwin', timeout: 15_000 }, async t => {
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

test('heartbeat is an empty line after ready, and startup failures terminate with an error frame', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const starting = Promise.withResolvers();
  const f = await fixture(t, { open: async () => starting.promise });
  const out = await f.stream('runtime-out');
  const reader = out.body.getReader(), decoder = new TextDecoder();
  assert.equal(decoder.decode((await reader.read()).value), '{"ready":true}\n');
  t.mock.timers.tick(14_999);
  const pulse = reader.read();
  t.mock.timers.tick(1);
  assert.equal(decoder.decode((await pulse).value), '\n');
  starting.reject(new Error('cannot start sandbox'));
  assert.equal(JSON.parse(decoder.decode((await reader.read()).value)).error.code, 'service_unavailable');
  assert.equal((await reader.read()).done, true);
});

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
    const f = await fixture(t, { open: async (_coda, { signal }) => {
      const output = new TransformStream(), writer = output.writable.getWriter();
      const done = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })).then(() => writer.close());
      return { done, output: output.readable, send(message) {
        received.push(message.id);
        return writer.write({ jsonrpc: '2.0', id: message.id, result: { stopReason: 'end_turn' } });
      } };
    } });
    const controller = new AbortController(), { signal } = controller;
    t.after(() => controller.abort());
    const identity = generateIdentity();
    const core = new RuntimeExecutions({ store, identity: () => identity, now: () => 50,
      grant: (held, caller, serialized, participant, authorizationId) => f.admit(caller, JSON.parse(serialized), authorizationId, participant) });
    const stream = (name, input, frame, caller = friend) => core.stream(f.ref, name, {
      input, caller, signal, ...(frame && { body: writeFrames([frame]) }),
    }, exchange => f.stream(name, exchange.body, exchange.caller, exchange.signal));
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

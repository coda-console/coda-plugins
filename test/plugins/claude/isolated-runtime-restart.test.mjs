import { mcp, probe } from '../../helpers/nocturne-fixture.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { activate, deactivate } from '../../../plugins/claude/friend-runtime.mjs';
import { test } from 'node:test';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { registerRuntime } from '../../../plugins/claude/isolated-runtime.mjs';

const KIND = 'coda/agent-runtime@1', BRIDGE = 'friends/agent-bridge@1';
const agent = 'claude-sdk', rootAuthor = 'certified-root', machine = 'entry-machine';
const native = { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'claude', agent } };
const bridge = { kind: BRIDGE, id: randomUUID(), owner: TEST_OWNER, plugin: 'friends', spec: {} };
const grant = { id: randomUUID(), from: 1, to: 10, limit: 3 };
const settle = () => new Promise(resolve => setImmediate(resolve));

for (const [title, env] of [
  ['a Messages service alone cannot make borrowed Claude credentials ready', {}],
  ['a cloud login is the built-in MCP\'s to use, whatever Nocturne takes', { CLAUDE_CODE_USE_BEDROCK: '1' }],
]) test(title, async t => {
  const state = await mkdtemp(join(tmpdir(), 'claude-credentials-'));
  const host = createMockCoda({ plugin: { id: 'claude', state }, records: [native] });
  const sdk = new URL('./fixture-sdk.mjs', import.meta.url).href;
  const hooks = registerHooks({ resolve(id, context, next) {
    return id === '@anthropic-ai/claude-agent-sdk' ? { shortCircuit: true, url: sdk } : next(id, context);
  } });
  t.after(async () => {
    await deactivate();
    hooks.deregister();
    await host.close();
    await rm(state, { recursive: true, force: true });
  });
  t.mock.property(process, 'env', { HOME: state, CLAUDE_CODE_MODEL_CATALOG: 'off', ...env,
    CODA_PLUGIN_SETTINGS: JSON.stringify({ 'claude.modelProviders': ['messages'] }),
    CODA_MODEL_PROVIDERS: JSON.stringify({ messages: { api: 'anthropic-messages', url: 'https://messages.invalid' } }),
  });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ data: [{ id: 'served-only' }] }));
  const published = Promise.withResolvers();
  await activate({ ...host.coda, async put(ref, body) {
    const result = await host.coda.put(ref, body);
    if (ref.kind === KIND && body.spec.readiness.catalog.state !== 'probing') published.resolve(body.spec);
    return result;
  } });
  await published.promise;
  const { readiness } = await probe(host, [mcp]);
  assert.equal(readiness.credentials.state, 'missing');
  assert.equal(readiness.catalog.state, 'ready');
  assert.equal(readiness.catalog.reason, undefined);
  assert.equal(fetch.mock.callCount(), 0);
});

test('restarting keeps the published catalog until discovery refreshes it', async t => {
  const host = createMockCoda({ plugin: { id: 'claude' }, records: [native] });
  t.after(() => host.close());
  const old = { id: 'old-model', efforts: [{ id: 'high' }] }, fresh = { id: 'fresh-model', efforts: [{ id: 'low' }] };
  await host.coda.put({ kind: KIND, key: 'local' }, { spec: { agent, title: 'Old', platform: 'linux', isolated: true,
    models: [old], defaultModel: old.id, efforts: ['high'] } });
  const puts = [];
  const coda = { ...host.coda, put: (ref, body) => { puts.push(structuredClone(body.spec)); return host.coda.put(ref, body); } };
  const dispose = await registerRuntime(coda, { agent, title: 'Claude', discoverCatalog: async () => ({ models: [fresh], defaultModel: fresh.id }) });
  t.after(dispose);
  assert.deepEqual(puts[0].models, [old]);
  assert.equal(puts[0].defaultModel, old.id);
  assert.deepEqual(puts[0].efforts, ['high']);
  assert.equal(puts[0].title, 'Claude');
  assert.equal(puts[0].platform, process.platform);
  assert.equal(puts[0].nativeAgent, native.id);
  await settle();
  const [published] = await host.coda.list(KIND);
  assert.deepEqual(published.spec.models, [fresh]);
  assert.equal(published.spec.defaultModel, fresh.id);
});

async function admission(t, { bridges, query }) {
  const host = createMockCoda({ plugin: { id: 'claude' }, records: [native, ...bridges] });
  const coda = { ...host.coda, query };
  const dispose = await registerRuntime(coda, { agent, title: 'Claude' });
  t.after(async () => { dispose(); await host.close(); });
  const [record] = await host.coda.list(KIND, { scope: 'local' });
  return { host, coda, record, admit: () => host.contribute(KIND, 'execution-grant', {
    record: { kind: KIND, id: record.id }, caller: { friend: { rootAuthor, machine } }, principal: ['friend', rootAuthor, machine],
    participant: randomUUID(), authorizationId: null,
  }) };
}

test('a missing Friends bridge is temporary, not a revoked grant', async t => {
  const none = await admission(t, { bridges: [], query: async () => assert.fail('no bridge to ask') });
  await assert.rejects(none.admit(), { code: 'service_unavailable' });
  const gone = await admission(t, { bridges: [], query: async () => assert.fail('no bridge to ask') });
  gone.coda.list = async kind => { if (kind === BRIDGE) throw gone.host.coda.error('not_found', '没有好友桥'); return gone.host.coda.list(kind); };
  await assert.rejects(gone.admit(), { code: 'service_unavailable' });
});

test('a bridge record without its execution-grant handler yet is temporary, not a revoked grant', async t => {
  const f = await admission(t, { bridges: [bridge], query: async () => { throw f.host.coda.error('not_found', '处理器尚未登记'); } });
  await assert.rejects(f.admit(), { code: 'service_unavailable' });
});

test('temporary bridge errors propagate; only an explicit null or another subject revokes', async t => {
  let answer;
  const f = await admission(t, { bridges: [bridge], query: async () => { if (answer instanceof Error) throw answer; return answer; } });
  answer = f.host.coda.error('timeout', '好友桥超时');
  await assert.rejects(f.admit(), { code: 'timeout' });
  answer = f.host.coda.error('service_unavailable', '好友桥不可用');
  await assert.rejects(f.admit(), { code: 'service_unavailable' });
  answer = null;
  assert.equal(await f.admit(), null);
  answer = { ...grant, subject: { kind: 'rootAuthor', key: 'other' } };
  assert.equal(await f.admit(), null);
  answer = { ...grant, subject: { kind: 'rootAuthor', key: rootAuthor } };
  assert.ok(await f.admit());
});

const NOCTURNE = { 'claude.lendIsolation': 'nocturne' };
// The runtime of a lender set as `settings`, whose sandbox probes wait for the test: `probes`, each its answer's resolvers.
async function lending(t, settings, wrap = coda => coda) {
  const host = createMockCoda({ plugin: { id: 'claude' }, records: [native], settings });
  const puts = [], probes = [], offers = [], snapshots = [];
  const { register } = host.coda.protocols;
  let handler;
  const coda = wrap({ ...host.coda,
    async put(ref, body) {
      const { capabilities, readiness } = body.spec;
      puts.push([capabilities.isolation, readiness.installed, readiness.catalog.state]);
      return host.coda.put(ref, body);
    },
    protocols: { register(kind, name, fn) {
      if (name === 'sandbox-catalog') { offers.push(puts.length); handler = fn; }
      return register(kind, name, fn);
    } } });
  const dispose = await registerRuntime(coda, { agent, title: 'Claude', discoverCatalog: async () => ({ models: [{ id: 'm', efforts: [] }], defaultModel: 'm', credentials: 'ready' }), offered: candidates => snapshots.push(candidates),
    probeLayer(candidates, signal) { const answer = Promise.withResolvers(); probes.push({ ...answer, signal }); return answer.promise; } });
  t.after(async () => { for (const { resolve } of probes) resolve({ supported: true }); await dispose(); await host.close(); });
  await settle();
  const now = async () => { const { capabilities, readiness } = (await host.coda.list(KIND))[0].spec; return [capabilities.isolation, readiness.installed, readiness.catalog.state]; };
  const set = async next => { await host.setSettings(next); await host.settled(); };
  return { host, puts, probes, offers, snapshots, handler: () => handler, now, set };
}
const SEALED = ['app-sealed', true, 'ready'], PROBING = ['os-sandbox', true, 'probing'], READY = ['os-sandbox', true, 'ready'], REFUSED = ['os-sandbox', false, 'error'];

test('the catalog follows the lending setting, and a probe of an earlier one is dropped', async t => {
  const f = await lending(t, {});
  const candidates = [mcp];
  // Nocturne is not asked for the built-in MCP.
  await probe(f.host, candidates);
  assert.equal(f.probes.length, 0);
  assert.deepEqual(await f.now(), SEALED);

  f.puts.length = 0;
  await f.set(NOCTURNE);
  assert.deepEqual(f.puts, [PROBING]);
  // Core is asked for its candidates only once the old result is withdrawn.
  assert.deepEqual(f.offers, [f.offers[0], 1]);
  const refused = probe(f.host, candidates);
  await settle();
  f.probes[0].resolve({ supported: false, message: '本机唯一的会话名额已被占用' });
  assert.equal((await refused).readiness.catalog.reason, '本机唯一的会话名额已被占用');
  assert.deepEqual(await f.now(), REFUSED);

  // Switched away while a probe goes, and back: neither its answer nor its order counts.
  const stale = probe(f.host, candidates);
  await settle();
  await f.set({});
  assert.equal(f.probes[1].signal.aborted, true);
  assert.deepEqual(await f.now(), SEALED);
  await f.set(NOCTURNE);
  assert.deepEqual(await f.now(), PROBING);
  const fresh = probe(f.host, candidates);
  await settle();
  f.probes[2].resolve({ supported: true });
  await fresh;
  f.probes[1].resolve({ supported: false, message: 'stale' });
  await stale;
  assert.deepEqual(await f.now(), READY);
  // The same setting told again asks nothing.
  const offers = f.offers.length;
  await f.set({ ...NOCTURNE, 'claude.idleCompaction': true });
  assert.equal(f.offers.length, offers);
  await f.set({});
  assert.deepEqual(await f.now(), SEALED);
});

test('a snapshot still queued with an earlier handler never replaces the later one, which the built-in MCP is told too', async t => {
  const f = await lending(t, NOCTURNE), [{ id }] = await f.host.coda.list(KIND);
  const record = { kind: KIND, id }, [first, queued, sealed, last] = ['first', 'queued', 'sealed', 'last'].map(provider => [{ provider }]);
  const old = f.handler();
  const pending = [old({ record, candidates: first }), old({ record, candidates: queued })];
  await settle();
  await f.set({});
  // For the sessions of the sandbox's that are forgotten meanwhile.
  await probe(f.host, sealed);
  assert.deepEqual(f.snapshots, [first, sealed]);
  assert.deepEqual(await f.now(), SEALED);
  f.probes[0].resolve({ supported: true });
  await Promise.all(pending);
  assert.deepEqual(f.snapshots, [first, sealed]);
  assert.equal(f.probes.length, 1);
  await probe(f.host, last);
  assert.deepEqual(f.snapshots, [first, sealed, last]);
  assert.deepEqual(await f.now(), SEALED);
});

test('a lender that starts on Nocturne is probing until Core offers its sandboxes, its models found or not', async t => {
  const f = await lending(t, NOCTURNE);
  assert.deepEqual(await f.now(), PROBING);
  assert.ok(f.puts.every(([isolation]) => isolation === 'os-sandbox'));
});

test('a setting changed while the first is read stands over it', async t => {
  let told;
  const f = await lending(t, {}, coda => ({ ...coda, settings: {
    get: async () => { await told(NOCTURNE); return {}; },
    onChange(listener) { told = listener; return { dispose() {} }; },
  } }));
  assert.deepEqual(await f.now(), PROBING);
});

test('the old Friends stream, which has no sandbox, is refused while the machine lends through Nocturne', async t => {
  const state = await mkdtemp(join(tmpdir(), 'claude-legacy-'));
  const sdk = new URL('./fixture-sdk.mjs', import.meta.url).href;
  const hooks = registerHooks({ resolve(id, context, next) {
    return id === '@anthropic-ai/claude-agent-sdk' ? { shortCircuit: true, url: sdk } : next(id, context);
  } });
  const manifest = JSON.parse(await readFile(new URL('../../../plugins/claude/package.json', import.meta.url)));
  const host = createMockCoda({ plugin: { id: 'claude', state, protocols: manifest.contributes.protocols }, settings: NOCTURNE });
  t.after(async () => { await deactivate(); hooks.deregister(); await host.close(); await rm(state, { recursive: true, force: true }); });
  const written = [], stdout = new PassThrough();
  let spawned = 0;
  host.coda.spawn = () => { spawned++; return { stdin: { async write(line) { written.push(JSON.parse(line).method); } },
    stdout, stderr: new PassThrough(), exited: new Promise(() => {}), kill() { stdout.end(); } }; };
  const id = await activate(host.coda), connection = randomUUID();
  const request = init => host.stream({ kind: 'claude/friend-runtime@1', id }, 'session',
    new Request('http://runtime/?' + new URLSearchParams({ participant: randomUUID(), connection, grant: randomUUID(), bridge: randomUUID() }), init),
    { caller: { machine: TEST_OWNER, plugin: 'friends' } });
  const send = method => request({ method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }) + '\n' });
  const refused = { code: 'conflict', message: /Nocturne 系统沙箱.*不经过沙箱/ };
  await assert.rejects(request(), refused);
  assert.equal(spawned, 0);

  // A stream opened before the change: what it has open goes on, nothing is opened on it.
  await host.setSettings({});
  const { body } = await request();
  t.after(() => body.cancel());
  await send('session/new');
  await host.setSettings(NOCTURNE);
  for (const method of ['session/new', 'session/load']) await assert.rejects(send(method), refused);
  await send('session/prompt');
  assert.deepEqual(written, ['session/new', 'session/prompt']);
});

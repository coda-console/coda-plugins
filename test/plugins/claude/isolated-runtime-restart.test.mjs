import { mcp, probe } from '../../helpers/nocturne-fixture.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  ['the catalog reports why a cloud login runs app-sealed', { CLAUDE_CODE_USE_BEDROCK: '1' }],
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
  t.mock.property(process, 'env', { HOME: state, ...env,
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
  if (env.CLAUDE_CODE_USE_BEDROCK) assert.match(readiness.catalog.reason, /Bedrock.*凭据文件.*app-sealed/);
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

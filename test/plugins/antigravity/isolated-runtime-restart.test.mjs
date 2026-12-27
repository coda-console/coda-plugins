import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMockCoda, TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { registerRuntime } from '../../../plugins/antigravity/isolated-runtime.mjs';

const KIND = 'coda/agent-runtime@1', BRIDGE = 'friends/agent-bridge@1';
const agent = 'antigravity', rootAuthor = 'certified-root', machine = 'entry-machine';
const native = { kind: 'coda/agent@1', id: randomUUID(), owner: TEST_OWNER, plugin: 'coda', spec: { plugin: 'antigravity', agent } };
const bridge = { kind: BRIDGE, id: randomUUID(), owner: TEST_OWNER, plugin: 'friends', spec: {} };
const grant = { id: randomUUID(), from: 1, to: 10, limit: 3 };

test('restarting keeps the published catalog until discovery refreshes it', async t => {
  const host = createMockCoda({ plugin: { id: 'antigravity' }, records: [native] });
  t.after(() => host.close());
  const old = { id: 'old-model', efforts: [{ id: 'high' }] }, fresh = { id: 'fresh-model', efforts: [{ id: 'low' }] };
  await host.coda.put({ kind: KIND, key: 'local' }, { spec: { agent, title: 'Old', platform: 'linux', isolated: true,
    models: [old], defaultModel: old.id, efforts: ['high'] } });
  const puts = [];
  const coda = { ...host.coda, put: (ref, body) => { puts.push(structuredClone(body.spec)); return host.coda.put(ref, body); } };
  const dispose = await registerRuntime(coda, { agent, title: 'Antigravity', discoverCatalog: async () => ({ models: [fresh], defaultModel: fresh.id }) });
  t.after(dispose);
  assert.deepEqual(puts[0].models, [old]);
  assert.equal(puts[0].defaultModel, old.id);
  assert.deepEqual(puts[0].efforts, ['high']);
  assert.equal(puts[0].title, 'Antigravity');
  assert.equal(puts[0].platform, process.platform);
  assert.equal(puts[0].nativeAgent, native.id);
  await host.contribute(KIND, 'sandbox-catalog', { record: { kind: KIND, id: (await host.coda.list(KIND))[0].id }, candidates: [] });
  const [published] = await host.coda.list(KIND);
  assert.deepEqual(published.spec.models, [fresh]);
  assert.equal(published.spec.defaultModel, fresh.id);
});

async function admission(t, { bridges, query }) {
  // A session the direct route opens is marked under the state.
  const state = await mkdtemp(join(tmpdir(), 'agy-admission-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const host = createMockCoda({ plugin: { id: 'antigravity', state }, records: [native, ...bridges] });
  const coda = { ...host.coda, query };
  const dispose = await registerRuntime(coda, { agent, title: 'Antigravity' });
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

test('sandbox contributions wait for their own probe and removal blocks grants', async t => {
  const host = createMockCoda({ plugin: { id: 'antigravity' }, records: [native] });
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const order = [];
  const dispose = await registerRuntime(host.coda, { agent, title: 'Antigravity',
    async discoverCatalog(signal, previous, candidates) {
      order.push(candidates.length);
      if (candidates.length) {
        started.resolve();
        await finish.promise;
        return { models: [{ id: 'm' }], defaultModel: 'm', installed: true };
      }
      return { models: [], failed: true, installed: false };
    },
  });
  t.after(async () => { await dispose(); await host.close(); });
  const record = { kind: KIND, id: (await host.coda.list(KIND))[0].id };
  const probe = candidates => host.contribute(KIND, 'sandbox-catalog', { record, candidates });
  const first = probe([{}]).then(() => order.push('first'));
  await started.promise;
  const next = probe([]).then(() => order.push('next'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, [1]);
  finish.resolve();
  await Promise.all([first, next]);
  assert.deepEqual(order, [1, 'first', 0, 'next']);
  assert.throws(() => host.contribute(KIND, 'execution-grant', { record, caller: { machine }, principal: ['backend', machine] }),
    { code: 'service_unavailable' });
});

test('a sandbox contribution asks Core to retry only when its own discovery does and it was not cancelled', async t => {
  const host = createMockCoda({ plugin: { id: 'antigravity' }, records: [native] });
  t.after(() => host.close());
  const transient = { models: [], failed: true, installed: false, credentials: 'ready', retry: true };
  const ready = { models: [{ id: 'm' }], defaultModel: 'm', installed: true, credentials: 'ready' };
  let held;
  const dispose = await registerRuntime(host.coda, { agent, title: 'Antigravity',
    async discoverCatalog(signal, previous, [result]) {
      await held;
      if (result instanceof Error) throw result;
      return result;
    },
  });
  const record = { kind: KIND, id: (await host.coda.list(KIND))[0].id };
  const probe = result => host.contribute(KIND, 'sandbox-catalog', { record, candidates: [result] });
  assert.deepEqual(await probe(transient), { retry: true });
  const [published] = await host.coda.list(KIND);
  assert.equal(published.spec.readiness.installed, false);
  assert.equal(published.spec.readiness.credentials.state, 'ready');
  assert.equal(published.spec.readiness.catalog.state, 'error');
  assert.equal(await probe({ ...transient, retry: undefined }), undefined);
  assert.equal(await probe(new Error('unexpected')), undefined);
  assert.equal(await probe(ready), undefined);
  // Queued contributions each get their own answer.
  assert.deepEqual(await Promise.all([probe(transient), probe(ready), probe(transient)]), [{ retry: true }, undefined, { retry: true }]);
  const finish = Promise.withResolvers();
  held = finish.promise;
  const cancelled = probe(transient);
  await new Promise(resolve => setImmediate(resolve));
  const closed = dispose();
  finish.resolve();
  assert.equal(await cancelled, undefined);
  await closed;
});

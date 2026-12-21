import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createMockCoda, TEST_OWNER } from '../helpers/mock-coda.mjs';
import { probe } from '../helpers/nocturne-fixture.mjs';
import { registerIsolated, KIND } from '../../plugins/codex/lib/isolated-runtime.mjs';
import { registerRuntime as claude } from '../../plugins/claude/isolated-runtime.mjs';
import { registerRuntime as agy } from '../../plugins/antigravity/isolated-runtime.mjs';
import { runtimeMetadata } from '../../plugins/friends/lib/runtime-metadata.mjs';

// Discovery is stubbed here. Only Core's contribution can start an Antigravity catalog probe.
const candidates = [{ provider: 'nocturne', spec: { implementation: 'nocturne', interface: 'lend@1' } }];

function successfulCatalog(readCredentials) {
  return {
    discoverCatalog: async () => ({ installed: true, credentials: readCredentials(), models: [{ id: 'model' }], defaultModel: 'model' }),
    recheckLogin: async () => readCredentials() === 'ready',
  };
}

for (const [plugin, agent, register, residualMetaTools] of [
  ['codex', 'codex', registerIsolated, ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']],
  ['claude', 'claude-sdk', claude, []],
  ['antigravity', 'antigravity', agy, ['list_resources', 'manage_task', 'read_resource']],
]) {
  const sandboxed = plugin === 'antigravity';
  const native = { kind: 'coda/agent@1', id: crypto.randomUUID(), plugin: 'coda', owner: TEST_OWNER, spec: { agent, plugin } };
  test(`${plugin} rechecks credentials after a successful catalog without republishing unchanged state`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const host = createMockCoda({ plugin: { id: plugin }, records: [native] });
    let credentials = 'missing', probes = 0;
    const states = [];
    const stop = await register({ ...host.coda, async put(ref, body) {
      if (ref.kind === KIND) states.push(body.spec.readiness.credentials.state);
      return host.coda.put(ref, body);
    } }, { agent, title: plugin, ...successfulCatalog(() => { probes++; return credentials; }) });
    t.after(async () => { await stop(); await host.close(); });
    if (sandboxed) await probe(host, candidates);
    const tick = async ms => { t.mock.timers.tick(ms); await setImmediate(); };
    await tick(0);
    assert.deepEqual(states, ['error', 'missing']);
    await tick(30_000);
    assert.equal(probes, 2);
    assert.deepEqual(states, ['error', 'missing']);
    credentials = 'ready';
    await tick(59_999);
    assert.equal(probes, 2);
    await tick(1);
    assert.deepEqual(states, ['error', 'missing', 'ready']);
    await tick(5 * 30_000);
    assert.equal(probes, 3);
  });

  test(`${plugin} backs off to ten minutes, responds to signals and resets on readiness changes`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const host = createMockCoda({ plugin: { id: plugin }, records: [native] });
    let credentials = 'missing', failed = true, probes = 0;
    const catalog = sandboxed ? successfulCatalog(() => {
      probes++;
      if (credentials === 'error') throw new Error('login failed');
      return credentials;
    }) : { discoverCatalog: async () => {
      probes++;
      return { credentials, failed, models: [] };
    } };
    const stop = await register(host.coda, { agent, title: plugin, ...catalog });
    t.after(async () => { await stop(); await host.close(); });
    if (sandboxed) await probe(host, candidates);
    const tick = async ms => { t.mock.timers.tick(ms); await setImmediate(); };
    async function expectDelay(seconds) {
      const before = probes;
      await tick(seconds * 1000 - 1);
      assert.equal(probes, before, `probe before ${seconds}s`);
      await tick(1);
      assert.equal(probes, before + 1, `no probe at ${seconds}s`);
    }
    await setImmediate();
    assert.equal(probes, 1);
    for (const seconds of [30, 60, 120, 240, 480, 600, 600]) await expectDelay(seconds);

    // A signal interrupts the long wait even when the next result is identical.
    await tick(10_000);
    const before = probes;
    if (plugin === 'claude') {
      const [{ id }] = await host.coda.list(KIND);
      await host.contribute(KIND, 'execution-grant', { record: { kind: KIND, id },
        caller: { machine: 'peer' }, principal: ['backend', 'peer'], authorizationId: null });
    } else {
      const key = plugin === 'codex' ? 'login' : 'account';
      await host.coda.put({ kind: 'coda/resource@1', key }, { spec: { type: key, resources: [] } });
    }
    await setImmediate();
    assert.equal(probes, before + 1);
    if (sandboxed) {
      // A resource hint rechecks only login. Unchanged credentials keep the current backoff.
      credentials = 'error';
      await expectDelay(600);
      await expectDelay(30);
      return;
    }
    await expectDelay(30);
    credentials = 'error';
    await expectDelay(60);
    await expectDelay(30);
    failed = false; // Catalog changes from error to empty.
    await expectDelay(60);
    await expectDelay(30);
  });

  test(sandboxed ? 'antigravity waits for Core to retry failed and empty catalogs'
    : `${plugin} stops polling only when both the catalog and credentials are ready`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const host = createMockCoda({ plugin: { id: plugin }, records: [native] });
    let probes = 0;
    const stop = await register(host.coda, { agent, title: plugin, discoverCatalog: async () => {
      probes++;
      return { installed: probes !== 1, credentials: 'ready', failed: probes === 1, models: probes === 2 ? [] : [{ id: 'model' }], defaultModel: 'model' };
    } });
    t.after(async () => { await stop(); await host.close(); });
    for (const state of ['error', 'empty', 'ready']) {
      await setImmediate();
      if (sandboxed) await probe(host, candidates);
      const [{ spec }] = await host.coda.list(KIND);
      assert.equal(spec.readiness.catalog.state, state);
      t.mock.timers.tick(30_000);
    }
    await setImmediate();
    assert.equal(probes, 3);
  });

  if (plugin !== 'claude') test(`${plugin} restarts polling after a resource change reveals logout and stops again on login`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const host = createMockCoda({ plugin: { id: plugin }, records: [native] });
    let credentials = 'ready', probes = 0;
    const stop = await register(host.coda, { agent, title: plugin, ...successfulCatalog(() => { probes++; return credentials; }) });
    t.after(async () => { await stop(); await host.close(); });
    if (sandboxed) await probe(host, candidates);
    const check = async (count, state) => {
      await setImmediate();
      assert.equal(probes, count);
      const [{ spec }] = await host.coda.list(KIND);
      assert.equal(spec.readiness.credentials.state, state);
    };
    await check(1, 'ready');
    credentials = 'missing';
    const key = plugin === 'codex' ? 'login' : 'account';
    await host.coda.put({ kind: 'coda/resource@1', key }, { spec: { type: key, resources: [] } });
    await check(2, 'missing');
    credentials = 'ready';
    t.mock.timers.tick(30_000);
    await check(3, 'ready');
    t.mock.timers.tick(5 * 30_000);
    await check(3, 'ready');
  });

  test(`${plugin} reports independent credentials and catalog, including an empty refresh`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const host = createMockCoda({ plugin: { id: plugin }, records: [native] });
    t.after(() => host.close());
    const discoverCatalog = t.mock.fn(async () => ({
      installed: true, models: [], credentials: 'ready', agentCapabilities: { sessionCapabilities: { systemPrompt: {} }, promptCapabilities: { image: true } },
    }));
    const stop = await register(host.coda, { agent, title: plugin, discoverCatalog });
    if (sandboxed) {
      assert.equal(discoverCatalog.mock.callCount(), 0);
      await probe(host, candidates);
      assert.deepEqual(discoverCatalog.mock.calls[0].arguments[2], candidates);
    }
    await setImmediate();
    const [{ spec }] = await host.coda.list(KIND);
    await stop();
    t.mock.timers.tick(30_000);
    await setImmediate();
    assert.equal(discoverCatalog.mock.callCount(), 1);
    assert.deepEqual(runtimeMetadata(spec), {
      capabilities: { isolation: sandboxed ? 'os-sandbox' : 'app-sealed', mcpReload: 'cold-reload', systemPrompt: true,
        modalities: { imageInput: true, imageToolResult: true }, residualMetaTools },
      readiness: { installed: true, published: true, credentials: { state: 'ready' }, catalog: { state: 'empty' } },
    });
  });

  test(`${plugin} drops optional metadata before settlementOwner and propagates other failures`, async t => {
    for (const level of [61, 69, 70, null]) {
      const host = createMockCoda({ plugin: { id: plugin }, records: [native] });
      t.after(() => host.close());
      const calls = [];
      const opening = register({ ...host.coda, async put(ref, body) {
        if (ref.kind === KIND) {
          const { capabilities, readiness, settlementOwner } = body.spec;
          assert.equal(!!capabilities, !!readiness);
          calls.push(capabilities ? 70 : settlementOwner ? 69 : 61);
          if (!level) throw host.coda.error('forbidden', 'denied');
          if (calls.at(-1) > level) throw host.coda.error('invalid_input', 'old schema');
        }
        return host.coda.put(ref, body);
      } }, { agent, title: plugin });
      if (!level) await assert.rejects(opening, { code: 'forbidden' });
      else await (await opening)();
      assert.deepEqual(calls, [70, 69, 61].filter(entry => entry >= (level ?? 70)));
    }
  });
}

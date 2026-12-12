import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createMockCoda, TEST_OWNER } from '../helpers/mock-coda.mjs';
import { registerIsolated, KIND } from '../../plugins/codex/lib/isolated-runtime.mjs';
import { registerRuntime as claude } from '../../plugins/claude/isolated-runtime.mjs';
import { registerRuntime as agy } from '../../plugins/antigravity/isolated-runtime.mjs';
import { runtimeMetadata } from '../../plugins/friends/lib/runtime-metadata.mjs';

for (const [plugin, agent, register, residualMetaTools] of [
  ['codex', 'codex', registerIsolated, ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource']],
  ['claude', 'claude-sdk', claude, []],
  ['antigravity', 'antigravity', agy, ['list_resources', 'manage_task', 'read_resource']],
]) {
  const native = { kind: 'coda/agent@1', id: crypto.randomUUID(), plugin: 'coda', owner: TEST_OWNER, spec: { agent, plugin } };
  test(`${plugin} rechecks credentials after a successful catalog without republishing unchanged state`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
    const host = createMockCoda({ plugin: { id: plugin }, records: [native] });
    let credentials = 'missing', probes = 0;
    const states = [];
    const stop = await register({ ...host.coda, async put(ref, body) {
      if (ref.kind === KIND) states.push(body.spec.readiness.credentials.state);
      return host.coda.put(ref, body);
    } }, { agent, title: plugin, discoverCatalog: async () => {
      probes++;
      return { credentials, models: [{ id: 'model' }], defaultModel: 'model' };
    } });
    t.after(async () => { await stop(); await host.close(); });
    const tick = async ms => { t.mock.timers.tick(ms); await setImmediate(); };
    await tick(0);
    assert.deepEqual(states, ['error', 'missing']);
    credentials = 'ready';
    await tick(29_999);
    assert.equal(probes, 1);
    await tick(1);
    assert.equal(states.at(-1), 'ready');
    await tick(30_000);
    assert.equal(probes, 3);
    assert.deepEqual(states, ['error', 'missing', 'ready']);
    credentials = 'missing';
    await tick(30_000);
    assert.equal(states.at(-1), 'missing');
    await stop();
    await tick(30_000);
    assert.equal(probes, 4);
  });

  test(`${plugin} reports independent credentials and catalog, including an empty refresh`, async t => {
    const host = createMockCoda({ plugin: { id: plugin }, records: [native] });
    t.after(() => host.close());
    const stop = await register(host.coda, { agent, title: plugin, discoverCatalog: async () => ({
      models: [], credentials: 'ready', agentCapabilities: { sessionCapabilities: { systemPrompt: {} }, promptCapabilities: { image: true } },
    }) });
    await setImmediate();
    const [{ spec }] = await host.coda.list(KIND);
    await stop();
    assert.deepEqual(runtimeMetadata(spec), {
      capabilities: { isolation: 'app-sealed', mcpReload: 'cold-reload', systemPrompt: true,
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

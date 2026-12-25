// 观测存储的视图登记：宿主打开带 main 的插件视图时，只认模块经 coda.views.register 登记的处理者，
// 没登记就以 view_failed 拒绝。用内存宿主激活 metrics，清单声明的每个视图都要登记过、停下后都要撤掉。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { load } from '../helpers/lifecycle.mjs';
import { createMockCoda } from '../helpers/mock-coda.mjs';
import * as main from '../../plugins/metrics/main.mjs';

const MANIFEST = JSON.parse(readFileSync(new URL('../../plugins/metrics/package.json', import.meta.url), 'utf8'));
const DECLARED = MANIFEST.contributes.views.map(view => view.id);

function fakeHost(t) {
  const dir = mkdtempSync(join(tmpdir(), 'metrics-views-'));
  const host = createMockCoda({ plugin: { id: 'metrics', state: dir, protocols: MANIFEST.contributes.protocols } });
  const registrations = [];
  host.coda.views.register = (id, provider) => {
    const entry = { id, provider, disposed: 0 };
    registrations.push(entry);
    return { dispose() { entry.disposed++; } };
  };
  t.after(() => { host.close(); rmSync(dir, { recursive: true, force: true }); });
  return { coda: host.coda, registrations };
}

test('every view declared in the manifest is registered once on activate and released on stop', async t => {
  const { coda, registrations } = fakeHost(t);
  const plugin = await load(main, coda);
  t.after(() => plugin.stop());
  assert.deepEqual(registrations.map(entry => entry.id), DECLARED);
  for (const { id, provider, disposed } of registrations) {
    assert.doesNotThrow(() => provider.open(), id);
    assert.equal(disposed, 0, id);
  }
  await plugin.stop();
  for (const { id, disposed } of registrations) assert.equal(disposed, 1, id);
});

test('views are registered before the first await, and released when activation fails', async t => {
  const { coda, registrations } = fakeHost(t);
  let registeredAtFirstAwait;
  coda.settings.get = async () => {
    registeredAtFirstAwait = registrations.map(entry => entry.id);
    throw new Error('读设置失败');
  };
  await assert.rejects(load(main, coda), /读设置失败/);
  assert.deepEqual(registeredAtFirstAwait, DECLARED);
  for (const { id, disposed } of registrations) assert.equal(disposed, 1, id);
});

// observe 的视图登记：宿主打开带 main 的插件视图时，只认模块经 coda.views.register 登记的处理者，
// 没登记就以 view_failed 拒绝。用假的 coda 激活 observe（引擎走假 spawn），清单声明的每个视图都要登记过、停用后都要释放。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { activate, deactivate } from '../../../plugins/observe/main.mjs';
import { fakeSpawn, stateDir } from './fakes.mjs';

const MANIFEST = JSON.parse(readFileSync(new URL('../../../plugins/observe/package.json', import.meta.url), 'utf8'));
const DECLARED = MANIFEST.contributes.views.map(view => view.id);

function fakeCoda(t, { failPut = false } = {}) {
  const registered = new Map(), calls = [];
  const coda = {
    plugin: { state: stateDir(t) }, spawn: fakeSpawn().spawn,
    settings: { get: async () => ({}), onChange: () => ({ dispose() {} }) },
    handle: () => ({ dispose() {} }),
    delete: async () => {},
    put: async () => { if (failPut) throw new Error('put 失败'); return { owner: 'machine-a', id: 'r1' }; },
    error: (code, message, extra) => Object.assign(new Error(message), { code, ...extra }),
    views: {
      register(id, provider) {
        calls.push(id);
        const entry = { provider, disposed: 0 };
        registered.set(id, entry);
        return { dispose() { entry.disposed++; } };
      },
    },
  };
  return { coda, registered, calls };
}

test('the manifest declares the page and side views, and every declared view id is registered on activate and released on deactivate', async t => {
  assert.deepEqual(DECLARED, ['page', 'side']);
  const { coda, registered, calls } = fakeCoda(t);
  t.after(() => deactivate());
  await activate(coda);
  assert.deepEqual([...registered.keys()].sort(), [...DECLARED].sort());
  assert.deepEqual(calls, DECLARED); // 每个视图只登记一次
  for (const [id, entry] of registered) {
    // 页面只走 window.coda 授权桥（list、query），处理者不下发 message 或 collection：open 在，且不抛。
    assert.equal(typeof entry.provider.open, 'function', id);
    assert.doesNotThrow(() => entry.provider.open(), id);
    assert.equal(entry.disposed, 0, id);
  }
  await deactivate();
  for (const [id, entry] of registered) assert.equal(entry.disposed, 1, `${id} 停用后要释放`);
  await deactivate(); // 重复停用不重复释放
  for (const [id, entry] of registered) assert.equal(entry.disposed, 1, id);
});

test('activating again releases the earlier registrations and registers each view once more', async t => {
  const { coda, registered, calls } = fakeCoda(t);
  t.after(() => deactivate());
  await activate(coda);
  const first = new Map(registered);
  const firstEntries = DECLARED.map(id => first.get(id));
  await activate(coda);
  assert.deepEqual(calls, [...DECLARED, ...DECLARED]);
  for (const entry of firstEntries) assert.equal(entry.disposed, 1);
  for (const id of DECLARED) assert.equal(registered.get(id).disposed, 0, id);
});

test('when start fails, the view registrations made so far are released and the error is thrown', async t => {
  const { coda, registered } = fakeCoda(t, { failPut: true });
  t.after(() => deactivate());
  await assert.rejects(activate(coda), /put 失败/);
  assert.deepEqual([...registered.keys()].sort(), [...DECLARED].sort());
  for (const [id, entry] of registered) assert.equal(entry.disposed, 1, id);
});

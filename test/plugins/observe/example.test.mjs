// 示例生产方 examples/observe-producer：清单合规、不在 plugins/ 里（不会被发布）、目录能被 observe 的收件接受，
// 模块能激活、手动打点，observe 不在时不报错。辅助库副本与正本逐字一致由 scripts/check-plugins.mjs 的 COPIES 检查（test/check-plugins.test.mjs 核对登记）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { definitionProblem, ownedProtocolsProblem } from '@coda-console/protocol/protocol';
import { manifestProblem } from '@coda-console/protocol/validate';
import { parseCatalog } from '../../../plugins/observe/lib/inbox.mjs';
import { activate, CATALOG, deactivate } from '../../../examples/observe-producer/main.mjs';

const DIR = new URL('../../../examples/observe-producer/', import.meta.url);
const MANIFEST = JSON.parse(readFileSync(new URL('package.json', DIR), 'utf8'));

test('the example manifest is valid, declares the optional submit permission, and lives outside plugins/ so it is never published', () => {
  assert.equal(manifestProblem(MANIFEST, DIR.pathname), null);
  assert.equal(ownedProtocolsProblem(MANIFEST), null);
  const [demo] = MANIFEST.contributes.protocols;
  assert.equal(definitionProblem(demo, { namespace: MANIFEST.id, where: demo.name }), null);
  assert.deepEqual(MANIFEST.optionalUses, { 'observe/inbox@1': ['submit'] });
  assert.equal(MANIFEST.uses, undefined);
  assert.ok(!DIR.pathname.includes('/plugins/'));
  assert.ok(existsSync(new URL('README.md', DIR)));
  assert.ok(existsSync(new URL('lib/observe-producer.mjs', DIR)) && existsSync(new URL('lib/observe-catalog.mjs', DIR)));
});

test('the example catalog is accepted by observe: a counter with a label, a histogram and a gauge', () => {
  const parsed = parseCatalog(CATALOG);
  assert.deepEqual(parsed.metrics.map(m => [m.name, m.type]), [['example_queue_depth', 'gauge'], ['example_request_seconds', 'histogram'], ['example_requests_total', 'counter']]);
  assert.deepEqual(parsed.byName.get('example_requests_total').labels, { route: ['list', 'other', 'read'] });
});

test('the example activates without observe, its hit operation maps a route outside the enum to other, and it stops cleanly', async () => {
  const handlers = new Map(), records = [], lists = [];
  const coda = {
    handle: (kind, operation, fn) => { handlers.set(`${kind} ${operation}`, fn); return { dispose: () => handlers.delete(`${kind} ${operation}`) }; },
    put: async (ref, value) => { records.push([ref, value]); return { owner: 'machine-a', id: 'r1' }; },
    list: async (kind, filter) => { lists.push([kind, filter]); return []; },
    call: async () => { throw new Error('observe 不在，不该调用'); },
  };
  await activate(coda);
  assert.deepEqual(records, [[{ kind: 'observe-producer-example/demo@1', key: 'local' }, { spec: {} }]]);
  const hit = handlers.get('observe-producer-example/demo@1 hit');
  assert.deepEqual(hit({ route: 'list', count: 3 }), { route: 'list', count: 3 });
  assert.deepEqual(hit({ route: 'delete' }), { route: 'other', count: 1 });
  // 句柄表不能被原型链上的名字命中。
  for (const route of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) assert.deepEqual(hit({ route }), { route: 'other', count: 1 }, route);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(lists, [['observe/inbox@1', { scope: 'local' }]]);
  deactivate();
  assert.equal(handlers.size, 0);
});

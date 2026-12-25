// 观测存储页在上一版页面库（没有 Askable、useSought）上照常可用。test/fixtures/view-library-before-ask/ 是那一版的原样副本。
// 单独一个文件：那一版连同它的 React 要换掉整个进程里的页面库。
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { openView } from '../helpers/view-page.mjs';

const library = new URL('../fixtures/view-library-before-ask/', import.meta.url);
registerHooks({
  resolve(specifier, context, next) {
    const file = /^coda-view:\/\/lib\/v1\/(view|react|react-jsx-runtime)\.js$/.exec(specifier)?.[1];
    return file ? { url: new URL(`${file}.js`, library).href, shortCircuit: true } : next(specifier, context);
  },
});

const source = { sourceId: 's-a', sourceName: 'Mac mini', objectId: 'coda://machines/00000000-0000-4000-8000-000000000001', seriesCount: 2,
  rawPoints: 1, m1Buckets: 0, m15Buckets: 0, estimatedBytes: 1, earliestAt: 0, latestAt: 1, lastWriteAt: 1, lastError: null };
const tier = { retentionMs: 3_600_000, earliestAt: null, latestAt: null };
const storage = {
  path: '/metrics.sqlite', dbBytes: 1, walBytes: 0, shmBytes: 0, totalBytes: 1, reclaimableBytes: 0, usedBytes: 1,
  retention: { rawRetentionHours: 2, m1RetentionHours: 48, m15RetentionDays: 30 }, windows: { raw: tier, m1: tier, m15: tier },
  budget: { maxBytes: 100, maxSeries: 5, seriesCount: 2, overBudget: false, lastError: null }, sources: [source],
};
const one = name => ({ seriesId: `s-a/${name}`, name, unit: '%', kind: 'gauge', resolutions: ['raw'], earliestAt: 0, latestAt: 1 });
const coda = {
  machine: { id: 'm-1', name: 'Studio' },
  args: { source: 's-a', series: 's-a/乙' },
  context: { composer: true, opening: 1 },
  list: async () => [{ kind: 'metrics/series@1', id: 'local', spec: { machineName: 'Studio' } }],
  query: async (_, operation, input) => (operation === 'storage' ? storage
    : input.cursor ? { series: [one('乙')], nextCursor: null } : { series: [one('甲')], nextCursor: 'c1' }),
  on: () => {},
};

test('没有 Askable 与 useSought 的页面库：页面照常，目录手动展开和翻页，没有「问 Agent」也不点回', async t => {
  const page = await openView(t, 'plugins/metrics/view/index.js', coda);
  const old = await import(new URL('view.js', library));
  assert.deepEqual([old.Askable, old.useSought], [undefined, undefined]);
  assert.match(page.text(), /历史存于 Studio.*Mac mini/);
  assert.doesNotMatch(page.text(), /甲|请更新|没找到/, 'the catalogue stays closed');
  await page.click('序列目录');
  await page.click('加载更多');
  assert.match(page.text(), /甲.*乙/);
  assert.equal(page.all('button').filter(node => node.getAttribute('aria-label')?.startsWith('问 Agent')).length, 0);
  await page.click('序列目录');
  assert.doesNotMatch(page.text(), /甲/);
});

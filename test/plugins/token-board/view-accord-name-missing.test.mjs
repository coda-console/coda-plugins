// 旧版客户端没有 coda-view://lib/v1/accord-name.js（404）：页面照常启动，榜单与趋势图浮层显示原来的纯文字，没有未捕获的异常。
// 单独一个文件：页面的适配模块在进程里只加载一次，加载结果会带到同一进程的别的用例。
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { identityTitles } from '@coda-console/protocol/accord';
import { deferred, flush, openPage } from '../view-dom.mjs';
import { DAY, NOW, X, bucket, mirrorToday, stateOf, usageOf } from './boards.mjs';

globalThis.codaViewMissing = ['coda-view://lib/v1/accord-name.js'];
process.env.TZ = 'UTC';
const key28 = tail => `ed25519:24005142202c7fffffffffffffffffffffffffffffffffffffffffff${tail}`;
const GOLD = key28('00000ae8'), SILVER = key28('0000023a');
const NAMES = identityTitles([GOLD, SILVER]);

test('without accord-name.js the page still starts and shows board rows and the trend tip as plain text, with no uncaught error', async t => {
  const uncaught = [];
  const record = error => uncaught.push(error);
  process.on('uncaughtException', record);
  process.on('unhandledRejection', record);
  t.after(() => { process.off('uncaughtException', record); process.off('unhandledRejection', record); });
  mock.timers.enable({ apis: ['Date'], now: NOW });
  t.after(() => mock.timers.reset());
  const first = deferred();
  const log = {};
  const coda = { machine: X, machines: [X], getState: () => ({}), on() {}, header: async () => {}, open: async () => {}, watch: (kind, fn) => { log.feed = fn; return first.promise; } };
  const page = await openPage(t, 'plugins/token-board/view/app.mjs', coda);
  const entries = [stateOf(X, { author: GOLD, friends: [SILVER] }), ...usageOf(X, { author: GOLD, sourceId: 'x', buckets: [bucket(DAY + 1000, 1000)] }), mirrorToday(X, SILVER, 's', [bucket(DAY + 2000, 50)])];
  for (const entry of entries) log.feed({ type: 'ADDED', id: entry.id, entry });
  first.resolve({ dispose() {} });
  await flush();
  const rows = page.all(n => n.attrs?.class?.startsWith('row'));
  assert.deepEqual(rows.map(row => page.all(n => n.attrs?.class === 'truncate', row)[0].textContent), [NAMES.get(GOLD), NAMES.get(SILVER)]);
  assert.equal(rows[0].attrs.class, 'row me');
  assert.equal(page.all(n => n.attrs?.class === 'tag')[0].textContent, '我');
  page.all(n => n.tag === 'svg')[0].fire('pointerdown', { clientX: 5000 });
  assert.deepEqual(page.all(n => n.attrs?.class === 'tip-row').map(row => row.children[1].textContent), ['我', NAMES.get(SILVER)]);
  assert.deepEqual(page.all(n => n.attrs['data-accord-style'] !== undefined), [], 'nothing is styled');
  assert.deepEqual(uncaught, []);
});

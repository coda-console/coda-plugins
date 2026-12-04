// 标准库 coda-view://lib/v1/accord-name.js 晚于第一屏到：页面先画纯文字，加载完成后已渲染的榜单行与趋势图浮层升级成带样式的节点。
// 单独一个文件：页面的适配模块在进程里只加载一次，必须是本进程里第一个打开页面的用例，才看得到「先渲染、后加载」。
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { identityTitles } from '@coda-console/protocol/accord';
import { flush, openPage } from '../view-dom.mjs';
import { DAY, NOW, X, bucket, mirrorToday, stateOf, usageOf } from './boards.mjs';

process.env.TZ = 'UTC';
const key28 = tail => `ed25519:24005142202c7fffffffffffffffffffffffffffffffffffffffffff${tail}`;
const GOLD = key28('00000ae8'), SILVER = key28('0000023a');
const NAMES = identityTitles([GOLD, SILVER]);
const styled = (page, node) => page.all(n => n.attrs['data-accord-style'] !== undefined, node).map(n => [n.textContent, n.attrs['data-accord-style']]);

test('the board and the trend tip are drawn as plain text first, then upgraded in place once accord-name.js has loaded', async t => {
  mock.timers.enable({ apis: ['Date'], now: NOW });
  t.after(() => mock.timers.reset());
  const entries = [stateOf(X, { author: GOLD, friends: [SILVER] }), ...usageOf(X, { author: GOLD, sourceId: 'x', buckets: [bucket(DAY + 1000, 1000)] }), mirrorToday(X, SILVER, 's', [bucket(DAY + 2000, 50)])];
  const styledCounts = [];   // 每次整页重画之后，页面上带样式的昵称个数
  const count = (node, found = 0) => (node.attrs['data-accord-style'] !== undefined ? 1 : 0) + node.children.reduce((sum, child) => sum + (typeof child === 'string' ? 0 : count(child)), found);
  const coda = {
    machine: X, machines: [X], getState: () => ({}), on() {}, header: async () => {}, open: async () => {},
    // 记录一条条同步给完，watch 马上完成：第一屏在标准库的文件加载完成之前就画出来。
    watch: (kind, fn) => {
      const root = document.getElementById('root'), replace = root.replaceChildren.bind(root);
      root.replaceChildren = (...nodes) => { replace(...nodes); styledCounts.push(count(root)); };
      for (const entry of entries) fn({ type: 'ADDED', id: entry.id, entry });
      return Promise.resolve({ dispose() {} });
    },
  };
  const page = await openPage(t, 'plugins/token-board/view/app.mjs', coda);
  await flush();
  assert.deepEqual(styledCounts, [0, 2], 'drawn once as plain text, then redrawn with styles when the library arrives');
  const rows = page.all(n => n.attrs?.class?.startsWith('row'));
  assert.deepEqual(rows.map(row => styled(page, row)), [[[NAMES.get(GOLD), 'gold']], [[NAMES.get(SILVER), 'silver']]]);
  page.all(n => n.tag === 'svg')[0].fire('pointerdown', { clientX: 5000 });
  assert.deepEqual(page.all(n => n.attrs?.class === 'tip-row').map(row => styled(page, row)), [[], [[NAMES.get(SILVER), 'silver']]]);
});

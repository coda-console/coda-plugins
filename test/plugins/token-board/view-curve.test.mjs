// 曲线画到此刻：累计曲线从 0 起、终点落在数据最后更新的时刻、终点的数就是榜上的总数；时间窗里没有恒空的桶。
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { flush, openPage } from './dom.mjs';
import { A, B, DAY, X, bucket, mirrorToday, stateOf, usageOf } from './boards.mjs';

process.env.TZ = 'UTC';
const MINUTE = 60_000, HOUR = 60 * MINUTE;
const LEFT = 40, WIDTH = 360 - 40 - 14;   // 图区在 viewBox 里的左边界与宽度
// 每 10 分钟都有用量，一直用到 now。
const steady = now => Array.from({ length: 60 * 6 }, (_, i) => bucket(Math.floor(now / (10 * MINUTE)) * 10 * MINUTE - i * 10 * MINUTE, 100));
const stamped = (entries, at) => entries.map(entry => ({ ...entry, version: String(at) }));

async function open(t, now, entries) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now });
  t.after(() => mock.timers.reset());
  let first;
  const coda = { machine: X, machines: [X], getState: () => ({}), on() {}, scroll() {}, header: async () => {}, open: async () => {},
    watch: (kind, fn) => { for (const entry of entries) fn({ type: 'ADDED', id: entry.id, entry }); return new Promise(resolve => { first = resolve; }); } };
  const page = await openPage(t, 'plugins/token-board/view/app.mjs', coda);
  first({ dispose() {} });
  await flush();
  return page;
}
const pick = (page, label) => { page.all(n => n.attrs['aria-haspopup'] === 'dialog')[0].click(); page.button(label).click(); };
// 每条线末端圆点在横轴上的位置（0～1）。
const ends = page => page.all(n => n.attrs?.class === 'line').map(line => (Number(page.all(n => n.tag === 'circle', line)[0].attrs.cx) - LEFT) / WIDTH);
const tipAt = (page, fraction) => { page.all(n => n.tag === 'svg')[0].fire('pointerdown', { clientX: LEFT + fraction * WIDTH }); return page.all(n => n.attrs?.class?.startsWith('tip'))[0].textContent; };
const close = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.002, `${actual} 应当是 ${expected}`);

test('近 6 小时、近 24 小时：一直在用的人，最后一个半小时不是空的', async t => {
  const now = DAY + 9 * HOUR + 17 * MINUTE;
  const page = await open(t, now, [stateOf(X, { author: A }), ...stamped(usageOf(X, { author: A, sourceId: 'x', buckets: steady(now), now }), now)]);
  for (const label of ['近 6 小时', '近 24 小时']) {
    pick(page, label);
    page.button('新增').click();
    const bars = page.all(n => n.tag === 'rect');
    assert.ok(Number(bars.at(-1).attrs.height) > 0, `${label}：最后一根柱子的高度是 ${bars.at(-1).attrs.height}`);
    page.button('累计').click();
  }
});

test('今天：曲线终点落在此刻，不落在半小时桶的起点', async t => {
  const now = DAY + 9 * HOUR + 36 * MINUTE;
  const page = await open(t, now, [stateOf(X, { author: A }), ...stamped(usageOf(X, { author: A, sourceId: 'x', buckets: steady(now), now }), now)]);
  close(ends(page)[0], 9.6 / 24);
});

test('好友的数据停在 20 分钟前，TA 的线就停在那里，本人的线画到此刻', async t => {
  const now = DAY + 9 * HOUR + 36 * MINUTE, before = now - 20 * MINUTE;
  const page = await open(t, now, [stateOf(X, { author: A, friends: [B] }),
    ...stamped(usageOf(X, { author: A, sourceId: 'x', buckets: steady(now), now }), now), mirrorToday(X, B, 'b', steady(before), before, before)]);
  const [friend, me] = ends(page);   // 「我」画在最上层，排最后
  close(me, 9.6 / 24);
  close(friend, (9 + 16 / 60) / 24);
});

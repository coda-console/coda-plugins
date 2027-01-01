// 页面的实时：只在看得见、时间段又包含此刻时开着这台模块的流；收到的来源换进目录里同一条记录，总数、几个在跑与曲线的终点随之变；断了、没有这条流都不报错。
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { FakeNode, deferred, flush, openPage } from './dom.mjs';
import { A, B, C, DAY, NOW, X, Y, bucket, mirrorToday, pricesOf, stateOf, usageOf } from './boards.mjs';
import { buildTodayBody } from '../../../plugins/token-board/lib/usage.mjs';
import { curvePoints, queryCube } from '../../../plugins/token-board/lib/cube.mjs';
import { applyFrame, frameOf } from '../../../plugins/token-board/lib/live-source.mjs';
import { summarize, withLive } from '../../../plugins/token-board/lib/merge.mjs';

process.env.TZ = 'UTC';
const KIND = 'token-board/usage@1', SLOT = 1_800_000;
const source = (sourceId, author, buckets, running = {}, { own = author === A, now = NOW } = {}) => ({ type: 'source', own, author, sourceId, body: buildTodayBody(buckets, { now }), running });
const mac = [bucket(DAY + 1000, 1000)], rig = [bucket(DAY + 2000, 300)], phone = [bucket(DAY + 3000, 50)];
const entries = () => [stateOf(X, { author: A, friends: [B, C] }), stateOf(Y, { author: A, friends: [B, C] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: mac }), ...usageOf(Y, { author: A, sourceId: 'y', buckets: rig }),
  mirrorToday(X, B, 'phone', phone, NOW - 7 * 60_000), pricesOf(X, { opus: [1000, 1000, 1000, 1000] })];

let flashes = 0;
FakeNode.prototype.animate = () => { flashes++; };

async function open(t, list = entries()) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: NOW });
  t.after(() => mock.timers.reset());
  const first = deferred();
  let tell;
  const coda = { machine: X, machines: [X, Y], getState: () => undefined, on() {}, scroll() {}, toolbar: async () => {}, header: async () => {}, watch(kind, fn) { tell = fn; return first.promise; } };
  const page = await openPage(t, 'plugins/token-board/view/app.mjs', coda);
  const feed = list => { for (const entry of list) tell({ type: 'ADDED', id: entry.id, entry }); };
  feed(list);
  first.resolve({ dispose() {} });
  await flush();
  const settle = async () => { for (let i = 0; i < 5; i++) await flush(); };
  return { page, feed, settle, state: list[0], rows: () => page.all(n => /^row( |$)/.test(n.attrs?.class ?? '')).map(n => n.textContent),
    pick(label) { page.all(n => n.attrs['aria-haspopup'] === 'dialog')[0].click(); page.button(label).click(); } };
}
const has = (row, ...parts) => { for (const part of parts) assert.ok(row.includes(part), `「${row}」里没有「${part}」`); };

test('接上以后：自己各台加起来写几个在跑，没在跑的写没在跑，没有实时的好友仍写多久前更新；之后只来变了的槽，总数跟着加', async t => {
  const { page, rows, settle, state } = await open(t);
  assert.deepEqual(page.streams.map(one => one.url), [`coda-view://record/${KIND}/${encodeURIComponent(state.id)}/streams/live?scope=all`]);
  has(rows()[1], '7 分钟前更新');
  const before = source('x', A, mac, { opus: 2 }), after = source('x', A, [...mac, bucket(NOW - 1000, 40)], { opus: 2 });
  page.streams[0].send(before, source('y', A, rig, { opus: 1 }));
  await settle();
  has(rows()[0], '1,300', '3 个在跑', '≈ $1.30', '2 回合');
  has(rows()[1], '50', '7 分钟前更新');
  const flashed = flashes;
  page.streams[0].send(null, frameOf(before, after), source('phone', B, phone));
  await settle();
  has(rows()[0], '1,340', '3 个在跑');
  has(rows()[1], '50', '没在跑');
  assert.equal(flashes, flashed + 1, '只有总数涨了的那一栏亮一个点');
  assert.equal(page.streams.length, 1);
});

test('切到昨天、页面看不见就关掉流，也不写几个在跑；回来再开', async t => {
  const { page, rows, settle, pick } = await open(t);
  const open_ = () => page.streams.filter(one => !one.signal.aborted).length;
  page.streams[0].send(source('x', A, mac, { opus: 2 }));
  await settle();
  pick('昨天');
  await settle();
  assert.equal(open_(), 0);
  assert.ok(!rows().join().includes('在跑'));
  pick('近 24 小时');
  await settle();
  assert.deepEqual([page.streams.length, open_()], [2, 1]);
  page.see(false);
  assert.equal(open_(), 0);
  page.see(true);
  await settle();
  assert.deepEqual([page.streams.length, open_()], [3, 1]);
});

test('断了：最后收到的总数还在，不再写几个在跑；目录里那条比它新了才换掉。好友那头断了也一样', async t => {
  const { page, rows, settle, feed } = await open(t);
  page.streams[0].send(source('x', A, [...mac, bucket(NOW - 1000, 40)], { opus: 2 }), source('phone', B, [...phone, bucket(NOW - 1000, 5)], { opus: 1 }));
  await settle();
  has(rows()[1], '55', '1 个在跑');
  mock.timers.setTime(NOW + 10_000);
  page.streams[0].send({ type: 'gone', author: B, sourceId: 'phone' });
  await settle();
  has(rows()[1], '55', '刚刚更新');
  page.streams[0].end();
  await settle();
  has(rows()[0], '1,340', '刚刚更新');
  feed([mirrorToday(X, B, 'phone', [...phone, bucket(NOW - 1000, 9)], NOW + 20_000)]);
  await settle();
  has(rows()[1], '59');
  has(rows()[0], '1,340');
});

test('这台还没升级、没有这条流：照目录里的画，不报错', async t => {
  const { page, rows, settle } = await open(t);
  const before = rows();
  page.streams[0].fail(404);
  await settle();
  assert.deepEqual(rows(), before);
  assert.equal(page.streams.length, 1, '慢慢重试，不连着问');
});

test('点开一个人：各型号写各自几个在跑；在跑、还没有用量的型号也列一栏，数字是 0，没有下一层', async t => {
  const { page, rows, settle } = await open(t);
  page.streams[0].send(source('x', A, mac, { opus: 2, 'gpt-5': 1 }), source('y', A, rig, {}));
  await settle();
  page.button('我的模型 ›').click();
  await settle();
  has(rows()[0], 'opus', '1,300', '2 个在跑');
  has(rows()[1], 'gpt-5', '01 个在跑≈ $0 · 0 回合');
  assert.equal(rows().length, 2);
});

// ——— 换进记录之后的合并 ———

const boardAt = (list, live, now, from = now - 24 * 3_600_000) => summarize(withLive(list, live, now), { from, to: now + 1, now, prices: {}, range: '24h' });
const totalsOf = ({ cube }) => Object.fromEntries(queryCube(cube, {}).rows.map(row => [row.author, row.totalTokens]));
const held = (frame, at = null) => [JSON.stringify([frame.author, frame.sourceId]), { source: applyFrame(undefined, frame), at }];

test('钟过了半点，新窗口的那一份还没到：总数不掉；曲线画到此刻，终点等于总数', () => {
  const rows = [...mac, bucket(NOW - 60_000, 40)], live = new Map([held(source('x', A, rows, { opus: 1 }, { now: NOW - 1 }))]);
  for (const now of [NOW - 1, NOW, NOW + 30_000, NOW + SLOT + 1000]) {
    const made = boardAt(entries(), live, now), q = queryCube(made.cube, {}), me = q.series.find(row => row.author === A);
    assert.equal(totalsOf(made)[A], 1340);
    const last = curvePoints(q, me).at(-1);
    assert.deepEqual(last, [now, 1340]);
  }
});

test('离线的好友只画到最后更新，接着实时的画到此刻', () => {
  const live = new Map([held(source('x', A, mac, {})), held(source('phone', B, phone, {}), NOW - 3 * 3_600_000)]);
  const list = entries().filter(({ spec }) => spec.author !== B), q = queryCube(boardAt(list, live, NOW).cube, {});
  const until = Object.fromEntries(q.series.map(row => [row.author, row.until]));
  assert.ok(until[A] >= NOW - 1 && until[B] <= NOW - 3 * 3_600_000 + SLOT, JSON.stringify(until));
});

test('自己别的机器还没有用量记录：先不算它的实时，免得同一份用量换来源时算两遍', () => {
  const live = new Map([held(source('new', A, mac, { opus: 1 }))]);
  assert.equal(totalsOf(boardAt(entries(), live, NOW))[A], 1300);
});

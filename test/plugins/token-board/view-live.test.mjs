// 页面的实时：只在看得见、时间段又包含此刻时开着这台模块的流；收到的来源换进目录里同一条记录，总数、几个在跑与曲线的终点随之变；断了、没有这条流都不报错。
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { FakeNode, deferred, flush, openPage } from './dom.mjs';
import { A, B, C, DAY, NOW, X, Y, bucket, mirrorToday, pricesOf, stateOf, usageOf } from './boards.mjs';
import { buildTodayBody, withdrawnBody } from '../../../plugins/token-board/lib/usage.mjs';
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

test('断了：最后收到的总数还在，不再写几个在跑；目录里那条追上了才换掉。好友那头断了也一样', async t => {
  const { page, rows, settle, feed } = await open(t);
  mock.timers.setTime(NOW + 5_000);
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

test('10:12 最后来过数据、10:28 断开：本机和好友都写从 10:12 起多久；断开满 10 分钟目录还没更新，也退回目录里的', async t => {
  const list = entries().map(entry => (entry.spec.record === 'usage' ? { ...entry, version: NOW - 30 * 60_000 } : entry)), { page, rows, settle, feed } = await open(t, list);
  const at = async minutes => { mock.timers.setTime(NOW + minutes * 60_000); feed([list.at(-1)]); await settle(); };
  await at(12);
  page.streams[0].send(source('x', A, [...mac, bucket(NOW + 11 * 60_000, 40)], { opus: 1 }), source('y', A, rig, {}), source('phone', B, [...phone, bucket(NOW + 11 * 60_000, 5)], { opus: 1 }));
  await settle();
  has(rows()[1], '55', '1 个在跑');
  await at(28);
  page.streams[0].send({ type: 'gone', author: B, sourceId: 'phone' });
  page.streams[0].end();
  await settle();
  has(rows()[0], '1,340', '16 分钟前更新');
  has(rows()[1], '55', '16 分钟前更新');
  await at(38);
  has(rows()[0], '1,340', '26 分钟前更新');
  has(rows()[1], '55', '26 分钟前更新');
  await at(39);
  has(rows()[0], '1,300', '1 小时前更新');
  has(rows()[1], '50', '46 分钟前更新');
});

test('目录里只有已入账的用量，写得再晚、总数更少也不换：先写后断、切走页面再回来、插件重启时先断后写，总数都不先掉再涨', async t => {
  const { page, rows, settle, feed } = await open(t), mine = version => entries().filter(({ spec }) => spec.record === 'usage' && spec.sourceId === 'x').map(entry => ({ ...entry, version }));
  const frame = source('x', A, [...mac, bucket(NOW - 1000, 40)], { opus: 1 });
  const step = async (seconds, act) => { mock.timers.setTime(NOW + seconds * 1000); act(); await settle(); has(rows()[0], '1,340'); };
  await step(5, () => page.streams[0].send(frame));
  await step(10, () => feed(mine(NOW + 10_000)));
  await step(20, () => page.streams[0].end());
  await step(25, () => page.see(false));
  await step(30, () => { feed(mine(NOW + 30_000)); page.see(true); });
  await step(35, () => page.streams[1].send(frame));
  await step(40, () => page.streams[1].end());
  await step(41, () => feed(mine(NOW + 41_000)));
  await step(45, () => { page.see(false); page.see(true); });
  await step(46, () => page.streams[2].send(frame));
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
const held = (frame, at = null, seen = at) => [JSON.stringify([frame.author, frame.sourceId]), { source: applyFrame(undefined, frame), at, seen }];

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
  const live = new Map([held(source('x', A, mac, {})), held(source('phone', B, phone, {}), NOW - 5 * 60_000, NOW - 3 * 3_600_000)]);
  const list = entries().filter(({ spec }) => spec.author !== B), q = queryCube(boardAt(list, live, NOW).cube, {});
  const until = Object.fromEntries(q.series.map(row => [row.author, row.until]));
  assert.ok(until[A] >= NOW - 1 && until[B] === NOW - 3 * 3_600_000, JSON.stringify(until));
});

// 10:12 最后一帧、10:28 断开；目录里的那条写得更早，或写得更晚但还没追上。
test('断开以后曲线终点、更新时刻取最后收到数据与目录写下时刻中较晚的；目录没追上也只留 10 分钟，超过就用目录里的', () => {
  const at = minutes => NOW + minutes * 60_000;
  for (const [who, sourceId, author, rows, listed] of [['本机', 'x', A, mac, 1300], ['好友', 'phone', B, phone, 50]]) {
    const live = written => new Map([held(source(sourceId, author, [...rows, bucket(at(11), 40)], { opus: 1 }, { now: at(12) }), at(28), at(12))]);
    const read = (now, version) => {
      const list = entries().map(entry => (entry.spec.record === 'usage' || entry.spec.record === 'mirror' ? { ...entry, version, spec: entry.spec.record === 'mirror' ? { ...entry.spec, version } : entry.spec } : entry));
      const { cube } = boardAt(list, live(), now), q = queryCube(cube, {}), row = q.series.find(one => one.author === author);
      return [row.totalTokens, row.updatedAt, curvePoints(q, row).at(-1)];
    };
    for (const now of [at(28), at(31), at(38)]) assert.deepEqual(read(now, at(5)), [listed + 40, at(12), [at(12), listed + 40]], `${who} ${new Date(now).toISOString()}`);
    for (const now of [at(38) + 1, at(95)]) assert.deepEqual(read(now, at(5)), [listed, at(5), [at(5), listed]], `${who} ${new Date(now).toISOString()}`);
    assert.deepEqual(read(at(38), at(20)), [listed + 40, at(20), [at(20), listed + 40]], `${who}：10:20 写的还没追上`);
    assert.deepEqual(read(at(38) + 1, at(20)), [listed, at(20), [at(20), listed]], `${who}：10:20 写的还没追上，也到点了`);
  }
});

test('断开以后目录里的追上了就换：写得不早于最后收到数据、总数不更少，窗口滑掉的那格不算；好友撤回立刻算数', () => {
  const at = minutes => NOW + minutes * 60_000, curve = (buckets, now = at(12)) => buildTodayBody(buckets, { now });
  for (const [who, sourceId, author, rows, listed] of [['本机', 'x', A, mac, 1300], ['好友', 'phone', B, phone, 50]]) {
    // 手里的那份最老的一格正卡在它的窗口起点上，目录过半小时再写就没有这一格了。
    const got = [...rows, bucket(NOW + SLOT - 48 * 3_600_000, 500), bucket(at(11), 40)];
    const read = (written, body, now = at(29)) => {
      const live = new Map([held(source(sourceId, author, got, {}, { now: at(12) }), at(28), at(12))]);
      const list = entries().map(entry => (entry.spec.kind === 'coda/token-today' && (entry.spec.sourceId ?? entry.spec.id) === sourceId
        ? { ...entry, version: written, spec: { ...entry.spec, version: written, body } } : entry));
      return [totalsOf(boardAt(list, live, now))[author] ?? 0, live.size ? '留着' : '换了'];
    };
    assert.deepEqual(read(at(12), curve(got)), [listed + 40, '换了'], `${who}：一样多`);
    assert.deepEqual(read(at(13), curve([...got, bucket(at(12), 1)])), [listed + 41, '换了'], `${who}：更多`);
    assert.deepEqual(read(at(12) - 1, curve(got)), [listed + 40, '留着'], `${who}：一样多但写得早`);
    assert.deepEqual(read(at(31), curve(got, at(31)), at(31)), [listed + 40, '换了'], `${who}：窗口滑过一格`);
    if (author === B) assert.deepEqual(read(at(13), withdrawnBody('coda/token-today')), [0, '换了'], '撤回');
  }
});

test('刚跨过半小时、这一格还没有用量：有会话在跑的末段从再前一个边界直接连到此刻，没有在跑的照旧平着', () => {
  const now = NOW + 20_000, rows = [...mac, bucket(NOW - 2 * SLOT, 30), bucket(NOW - 60_000, 40)], windows = { '6h': now - 6 * 3_600_000, '24h': now - 24 * 3_600_000, today: DAY };
  const list = [...entries().filter(({ spec }) => spec.author !== B), mirrorToday(X, B, 'phone', phone, NOW - 7 * 60_000)];
  for (const [range, start] of Object.entries(windows)) for (const topN of [0, 6]) {
    const from = Math.ceil(start / SLOT) * SLOT, tail = (running, more = []) => {
      const live = new Map([held(source('x', A, [...rows, ...more], running, { now })), held(source('y', A, rig, {}, { now }))]);
      const q = queryCube(summarize(withLive(list, live, now), { from, to: now + 1, now, prices: {}, range }).cube, { topN });
      const line = q.series.find(row => (topN ? row.author === A : row.otherCount));
      return curvePoints(q, line).slice(-3).map(([at, v]) => [at, v - line.val]);
    };
    assert.deepEqual(tail({ opus: 1 }), [[NOW - 2 * SLOT, -70], [NOW - SLOT, -40], [now, 0]], `${range} ${topN}：在跑`);
    assert.deepEqual(tail({}), [[NOW - SLOT, -40], [NOW, 0], [now, 0]], `${range} ${topN}：没在跑`);
    assert.deepEqual(tail({ opus: 1 }, [bucket(NOW + 1000, 5)]), [[NOW - SLOT, -45], [NOW, -5], [now, 0]], `${range} ${topN}：这一格有用量了`);
  }
});

test('在跑、但前一格也没有用量：只管最后这一格，更早的空格照实画平', () => {
  const now = NOW + 20_000, live = new Map([held(source('x', A, [...mac, bucket(NOW - SLOT - 60_000, 40)], { opus: 1 }, { now }))]);
  const q = queryCube(boardAt(entries(), live, now, NOW - 24 * 3_600_000).cube, {}), points = curvePoints(q, q.series.find(row => row.author === A));
  assert.deepEqual(points.slice(-3), [[NOW - 2 * SLOT, 1300], [NOW - SLOT, 1340], [now, 1340]]);
});

test('自己别的机器还没有用量记录：先不算它的实时，免得同一份用量换来源时算两遍', () => {
  const live = new Map([held(source('new', A, mac, { opus: 1 }))]);
  assert.equal(totalsOf(boardAt(entries(), live, NOW))[A], 1300);
});

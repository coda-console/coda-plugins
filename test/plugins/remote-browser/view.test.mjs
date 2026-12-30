// 视图的纯逻辑：消息解码、输入合并、坐标换算、键盘、连接的状态，和构建产物是不是最新。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { event, frame, heartbeat } from '../../../plugins/remote-browser/lib/wire.mjs';
import { AHEAD, Batches } from '../../../plugins/remote-browser/lib/batches.mjs';
import { acked } from '../../../plugins/remote-browser/lib/events.mjs';
import { build } from '../../../plugins/remote-browser/view/build.mjs';
import { Keyboard, pieces, shortcut } from '../../../plugins/remote-browser/view/src/keys.mjs';
import { ANSWER_WITHIN, ASK_EVERY, delayOf, Link, SILENCE } from '../../../plugins/remote-browser/view/src/link.mjs';
import { Lately, Meter } from '../../../plugins/remote-browser/view/src/meter.mjs';
import { AHEAD as WINDOW, Outbox, PACE, RETRY } from '../../../plugins/remote-browser/view/src/outbox.mjs';
import { dialogOf, pickable, speedOf } from '../../../plugins/remote-browser/view/src/panels.mjs';
import { Latest, scaleOf, toPage } from '../../../plugins/remote-browser/view/src/picture.mjs';
import { Mouse, Touch } from '../../../plugins/remote-browser/view/src/pointer.mjs';
import { Receipts } from '../../../plugins/remote-browser/view/src/receipts.mjs';
import { lineOf, SETTLED, Teller } from '../../../plugins/remote-browser/view/src/tell.mjs';
import { modeOf, Typing } from '../../../plugins/remote-browser/view/src/typing.mjs';
import { decoder } from '../../../plugins/remote-browser/view/src/wire.mjs';

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };
const timers = (t, ...more) => t.mock.timers.enable({ apis: ['setTimeout', 'Date', ...more], now: 1_000_000 });
const failure = (code, more) => Object.assign(new Error(code), { code, ...more });

test('browser.html 是源码拼出来的那一份', async () => {
  assert.equal(readFileSync(new URL('../../../plugins/remote-browser/view/browser.html', import.meta.url), 'utf8'), await build(), '跑 node plugins/remote-browser/view/build.mjs');
});

test('解码：怎么切都一样', async () => {
  const jpeg = Buffer.from(Array.from({ length: 3000 }, (_, i) => i % 256)), bytes = Buffer.concat([heartbeat(), event({ type: 'taken', by: '我的 iPhone' }), frame({ number: 70_000, still: true, first: 0, input: 0, browser: 0, quality: 85, scale: 'full', jpeg }), frame({ number: 70_001, still: false, first: 298, input: 300, browser: 700, quality: 45, scale: 0.75, jpeg: Buffer.from('x') })]);
  for (const size of [1, 3, 7, 1024, bytes.length]) {
    const take = decoder(), read = [];
    for (let at = 0; at < bytes.length; at += size) read.push(...take(new Uint8Array(bytes.subarray(at, at + size))));
    assert.deepEqual(read.map(each => each.type), [0, 1, 2, 2]);
    assert.equal(read[1].event.by, '我的 iPhone');
    assert.deepEqual([read[2].number, read[2].still, Buffer.compare(Buffer.from(await read[2].jpeg.arrayBuffer()), jpeg)], [70_000, true, 0]);
    const { type, jpeg: small, ...rest } = read[3];
    assert.deepEqual([small.size, rest], [1, { number: 70_001, still: false, first: 298, input: 300, browser: 700, quality: 45, scale: 0.75, size: 1 }]);
  }
});

test('分几段来的画面：收齐才给；没收齐就来了别的，前面几段不要，也不混进后来的', async () => {
  const take = decoder();
  const come = async (number, text, rest, more) => { const [{ jpeg, size }] = take(new Uint8Array(frame({ number, still: true, rest, more, first: 0, input: 0, browser: 0, quality: 85, scale: 'full', jpeg: Buffer.from(text) }))); return [size, jpeg && await jpeg.text()]; };
  assert.deepEqual([await come(1, '甲', false, true), await come(2, '乙', true, true), await come(3, '丙丁', true, false)], [[3, null], [3, null], [6, '甲乙丙丁']]);
  assert.deepEqual([await come(4, '旧', false, true), await come(5, '新', false, false)], [[3, null], [3, '新']]);
  assert.deepEqual([await come(6, '旧', false, true), await come(7, '又', false, true), await come(8, '一张', true, false)], [[3, null], [3, null], [6, '又一张']]);
});

// —— 输入与回执 ——
function box({ gone = () => {} } = {}) {
  const sent = [], waiting = [], trips = [], times = [];
  const outbox = new Outbox({ send: batch => { sent.push(structuredClone(batch)); return new Promise((resolve, reject) => waiting.push({ resolve, reject })); }, gone, sent: (seq, given) => times.push([seq, given]), trip: ms => trips.push(ms), clock: () => Date.now() });
  outbox.start();
  return { outbox, sent, trips, times, answer: async (problem, at = 0) => { const [next] = waiting.splice(at, 1); if (problem) next.reject(problem); else next.resolve(); await settle(); } };
}
const move = x => ({ type: 'mouse', phase: 'move', x, y: 0 }), press = (phase, x = 0) => ({ type: 'mouse', phase, x, y: 0 }), text = value => ({ type: 'text', text: value });
const wheel = dy => ({ type: 'wheel', x: 1, y: 1, dx: 0, dy });

test('输入：按键、点按、起落马上发，不等前面的；移动与滚轮在有在途的时候合并着发', async t => {
  timers(t);
  const { outbox, sent, answer } = box();
  outbox.push(move(1));
  outbox.push(move(2), move(3));
  outbox.push(move(4));
  assert.equal(sent.length, 1);
  // 前面还没答，按下照样马上发，攒着的移动排在它前面。
  outbox.push(press('down', 4));
  outbox.push(text('a'));
  assert.deepEqual(sent.map(each => [each.seq, each.events]), [[1, [move(1)]], [2, [move(4), press('down', 4)]], [3, [text('a')]]]);
  outbox.push(wheel(5));
  outbox.push(wheel(6));
  assert.equal(sent.length, 3);
  t.mock.timers.tick(PACE);
  assert.deepEqual(sent[3], { seq: 4, events: [wheel(11)] });
  // 在途的够多了，滚轮再等；答了一批就接着发。
  outbox.push(wheel(1));
  t.mock.timers.tick(PACE);
  outbox.push(wheel(2));
  assert.equal(sent.length, 4);
  await answer();
  assert.deepEqual(sent[4], { seq: 5, events: [wheel(3)] });
});

test('输入：一起来的合并成一批，按下、抬起与字不丢不乱；不同修饰键的移动不合并，手指同理', async t => {
  timers(t);
  const { outbox, sent } = box(), touch = (phase, x) => ({ type: 'touch', phase, points: [{ id: 1, x, y: 0 }] });
  outbox.push(move(2), move(3), press('down', 3), move(4), move(5), press('up', 5), text('a'), text('b'), wheel(5), { ...wheel(6), dx: 1 });
  assert.deepEqual(sent[0].events, [move(3), press('down', 3), move(5), press('up', 5), text('a'), text('b'), { ...wheel(11), dx: 1 }]);
  outbox.push(touch('start', 1), touch('move', 2), touch('move', 3), touch('end', 3), { ...move(1), modifiers: 2 }, move(2));
  assert.deepEqual(sent[1].events, [touch('start', 1), touch('move', 3), touch('end', 3), { ...move(1), modifiers: 2 }, move(2)]);
});

test('输入没送到、离前面的太远没收：同一批照原号重发，后面的不等它；别的没做成就断开重连，不当作送到了', async t => {
  timers(t);
  let gone = 0;
  const { outbox, sent, trips, times, answer } = box({ gone: () => gone++ });
  outbox.push(text('a'));
  outbox.push(text('b'));
  await answer(new TypeError('Failed to fetch'));
  t.mock.timers.tick(20);
  await answer();
  assert.equal(sent.length, 2);
  t.mock.timers.tick(RETRY);
  await settle();
  assert.deepEqual(sent[2], sent[0]);
  t.mock.timers.tick(7);
  await answer();
  assert.deepEqual([trips, times.map(([seq]) => seq)], [[20, 7], [1, 2]]);
  outbox.push(text('c'));
  await answer(failure('seq_ahead'));
  t.mock.timers.tick(RETRY);
  await settle();
  assert.deepEqual([sent[4], gone], [sent[3], 0]);
  await answer();
  t.mock.method(console, 'error', () => {});
  for (const code of ['invalid_input', 'too_large', 'browser_error', 'session_gone']) {
    const { length } = sent, was = gone;
    outbox.push(text('d'));
    await answer(failure(code));
    assert.deepEqual([sent.length, gone], [length + 1, was + 1], code);
    outbox.start();
    outbox.push(text('e'));
    assert.deepEqual([sent.at(-1).seq, sent.at(-1).events], [1, [text('e')]]);
    await answer();
  }
});

test('输入：每个操作从做的那一刻算起，合并着等的也是；光挪鼠标的不算', async t => {
  timers(t);
  const { outbox, times } = box();
  outbox.push(wheel(1));
  t.mock.timers.tick(5);
  outbox.push(wheel(2));
  t.mock.timers.tick(5);
  outbox.push(wheel(3));
  t.mock.timers.tick(PACE);
  outbox.push(move(1));
  t.mock.timers.tick(PACE);
  outbox.push({ ...move(2), buttons: 1 });
  t.mock.timers.tick(PACE);
  assert.deepEqual(times.map(([seq, given]) => [seq, given.map(at => at - 1_000_000)]), [[1, [0]], [2, [5, 10]], [3, []], [4, [10 + 2 * PACE]]]);
});

test('头一批迟迟没到、后面的一直在打：不发到受控端不肯收的地方去，字一个不少、顺序不变', async t => {
  timers(t);
  assert.equal(WINDOW, AHEAD);
  let done = '', refused = 0, late = true, most = 0;
  const batches = new Batches({ run: (seq, events) => { done += events.map(each => each.text).join(''); }, lost: () => assert.fail('不该缺') });
  const outbox = new Outbox({ gone: () => assert.fail('不该断'), clock: () => Date.now(), async send({ seq, events }) {
    if (late) most = Math.max(most, seq);
    if (seq === 1) await new Promise(resolve => setTimeout(resolve, 2500));
    if (seq === 1) late = false;
    if (!batches.take(seq, structuredClone(events))) { refused++; throw failure('seq_ahead'); }
  } });
  outbox.start();
  // 一个字按 20 毫秒打，头一批到之前打了一百多个。
  const words = Array.from({ length: 150 }, (_, i) => String.fromCharCode(0x4e00 + i));
  for (const word of words) { outbox.push(text(word)); t.mock.timers.tick(20); await settle(); }
  for (let i = 0; i < 50; i++) { t.mock.timers.tick(20); await settle(); }
  assert.deepEqual([done, refused, most], [words.join(''), 0, AHEAD]);
});

test('很长的一批分开发，在途的不超过八批', async t => {
  timers(t);
  const { outbox, sent, answer } = box();
  outbox.push(...Array.from({ length: 4600 }, (_, i) => text(String(i))));
  assert.deepEqual(sent.map(each => each.events.length), Array(8).fill(500));
  await answer(null, 3); await answer();
  assert.deepEqual(sent.map(each => each.events.length), [...Array(9).fill(500), 100]);
  assert.deepEqual(sent.flatMap(each => each.events).map(each => Number(each.text)), Array.from({ length: 4600 }, (_, i) => i));
});

test('打一长串字与拖动交错，路上乱序、丢失、重复：做出来的一样不差', async t => {
  timers(t);
  const done = [], batches = new Batches({ run: (seq, events) => done.push(...events), lost: () => assert.fail('不该缺') });
  let chance = 7;
  const random = () => (chance = chance * 48271 % 2147483647) / 2147483647;
  const outbox = new Outbox({ gone() {}, clock: () => Date.now(), async send({ seq, events }) {
    const after = ms => new Promise(resolve => setTimeout(resolve, ms));
    await after(1 + random() * 80);
    if (random() < 0.1) throw new TypeError('去的路上丢了');
    batches.take(seq, structuredClone(events));
    await after(random() * 40);
    if (random() < 0.1) throw new TypeError('回来的路上丢了');
  } });
  outbox.start();
  const words = Array.from({ length: 300 }, (_, i) => String.fromCharCode(0x4e00 + i));
  for (const [i, word] of words.entries()) {
    if (i % 50 === 10) outbox.push(press('down', i));
    outbox.push(text(word), move(i));
    if (i % 50 === 40) outbox.push(press('up', i));
    t.mock.timers.tick(20);
    await settle();
  }
  for (let i = 0; i < 300; i++) { t.mock.timers.tick(20); await settle(); }
  assert.equal(done.filter(each => each.type === 'text').map(each => each.text).join(''), words.join(''));
  assert.deepEqual(done.filter(each => ['down', 'up'].includes(each.phase)).map(each => [each.phase, each.x]), [0, 1, 2, 3, 4, 5].flatMap(i => [['down', i * 50 + 10], ['up', i * 50 + 40]]));
  assert.equal(done.findLast(each => each.phase === 'move').x, 299);
  // 按着的时候，移动没有跑到按下前面或抬起后面去。
  assert.ok(done.every((each, i) => each.phase !== 'move' || !i || done.slice(0, i).findLast(was => was.phase === 'move')?.x === undefined || done.slice(0, i).findLast(was => was.phase === 'move').x <= each.x));
});

test('回执：画出一帧就说，同时一个在途，期间的合成最新的；带上收到以后过了多久', async t => {
  timers(t);
  const sent = [], waiting = [];
  let gone = 0;
  const receipts = new Receipts({ send: receipt => { sent.push(receipt); return new Promise((resolve, reject) => waiting.push({ resolve, reject })); }, gone: () => gone++, clock: () => Date.now() });
  const see = (number, local, ...operations) => { receipts.got(number, Date.now()); t.mock.timers.tick(local); receipts.shown(number, { local, operations }); };
  receipts.start();
  see(1, 5);
  assert.deepEqual(sent, [{ frame: 1, got: [[1, 5]], trip: undefined, operations: [], local: [5] }]);
  see(2, 6, 40, 45);
  receipts.got(3, Date.now());
  see(4, 7);
  assert.equal(sent.length, 1);
  waiting.shift().resolve();
  await settle();
  assert.deepEqual(sent[1], { frame: 4, got: [[2, 13], [3, 7], [4, 7]], trip: 13, operations: [40, 45], local: [6, 7] });
  // 没送到：和后来的一起再说。
  waiting.shift().reject(new TypeError('Failed to fetch'));
  await settle();
  see(5, 1);
  t.mock.timers.tick(RETRY);
  await settle();
  assert.deepEqual([sent[2].frame, sent[2].got.map(([number]) => number), sent[2].operations, sent[2].local], [5, [2, 3, 4, 5], [40, 45], [6, 7, 1]]);
  waiting.shift().resolve();
  await settle();
  assert.equal(sent.length, 3);
  see(6, 1);
  waiting.shift().reject(failure('session_gone'));
  await settle();
  assert.equal(gone, 1);
});

test('回执：头一次有了回答，马上带着量到的往返再说一次，之后不多说', async t => {
  timers(t);
  const sent = [], receipts = new Receipts({ async send(receipt) { sent.push(receipt); await new Promise(resolve => setTimeout(resolve, 30)); }, gone() {}, clock: () => Date.now() });
  receipts.start();
  receipts.got(1, Date.now());
  receipts.done(1);
  for (let i = 0; i < 5; i++) { t.mock.timers.tick(30); await settle(); }
  assert.deepEqual(sent.map(({ frame, got, trip }) => [frame, got, trip]), [[1, [[1, 0]], undefined], [1, [], 30]]);
});

test('回执：带着往返的没送到，或宿主说机器离线，都再说到送到为止；期间量到更新的就用新的', async t => {
  timers(t);
  const sent = [], fails = [null, new TypeError('Failed to fetch'), failure('offline')];
  const receipts = new Receipts({ async send(receipt) { sent.push(receipt); await new Promise(resolve => setTimeout(resolve, 30)); const problem = fails.shift(); if (problem) throw problem; }, gone() {}, clock: () => Date.now() });
  receipts.start();
  receipts.got(1, Date.now());
  receipts.done(1);
  for (let i = 0; i < 100; i++) { if (sent.length === 3) receipts.measured(20); t.mock.timers.tick(10); await settle(); }
  assert.deepEqual(sent.map(({ trip }) => trip), [undefined, 30, 30, 20]);
});

test('实时数字：操作到画面用页面自己的时钟，按画面带回的输入序号对上；弹窗等人答的不算', () => {
  let now = 1000;
  const meter = new Meter(() => now), at = ms => { now = ms; };
  meter.sent(1, [1000]);
  meter.sent(2, []);
  meter.sent(3, [1010, 1020]);
  meter.sent(4, [1030]);
  meter.got(200_000);
  at(1060);
  assert.deepEqual(meter.drew({ at: 1052, first: 2, input: 3, browser: 20, quality: 60, scale: 1 }), { local: 8, operations: [50, 40] });
  assert.deepEqual(meter.drew({ at: 1059, first: 1, input: 1, browser: 20, quality: 60, scale: 1 }), { local: 1, operations: [] });
  assert.deepEqual(meter.drew({ at: 1060, first: 0, input: 0, browser: 0, quality: 45, scale: 0.5 }).operations, []);
  meter.add('trip', 4);
  assert.deepEqual(meter.numbers, { operation: 50, trip: 4, browser: 20, local: 1, fps: 3, bytes: 200_000, quality: 45, scale: 0.5 });
  meter.sent(5, [1100]);
  meter.forget();
  at(9000);
  assert.deepEqual(meter.drew({ at: 9000, first: 4, input: 5, browser: 20, quality: 45, scale: 0.5 }).operations, []);
  assert.deepEqual([meter.numbers.fps, meter.numbers.bytes], [1, 0]);
  assert.deepEqual(speedOf(meter.numbers), [['操作到画面', '50 毫秒'], ['网络往返', '4 毫秒'], ['浏览器出图', '20 毫秒'], ['本机显示', '1 毫秒'], ['画面', '每秒 1 帧，0 KB'], ['当前画质', '45，0.5 倍']]);
  meter.reset();
  assert.deepEqual(speedOf(meter.numbers).map(([, value]) => value), ['—', '—', '—', '—', '每秒 0 帧，0 KB', '—']);
});

test('一秒内的样本：一添新的就扔掉过了的，不等人来看', () => {
  const lately = new Lately();
  for (let at = 0; at <= 60_000; at += 10) { lately.add(at, at); assert.ok(lately.kept <= 100, `${at} 毫秒时攒了 ${lately.kept} 个`); }
  assert.deepEqual([lately.at(60_500).length, lately.at(61_000).length], [50, 0]);
});

test('501 次滚轮合成一批：回执带最近的 200 个，受控端照收', () => {
  let now = 0;
  const told = [], sent = [], meter = new Meter(() => now);
  const outbox = new Outbox({ send: batch => { sent.push(batch); return new Promise(() => {}); }, gone() {}, sent: (seq, times) => meter.sent(seq, times), clock: () => now });
  const receipts = new Receipts({ send: async receipt => { told.push(receipt); }, gone() {}, clock: () => now });
  outbox.start();
  receipts.start();
  outbox.push(text('先'));
  for (let i = 0; i < 501; i++) outbox.push(wheel(1));
  now = 1000;
  outbox.push(wheel(0));
  assert.deepEqual([sent.length, sent[1].events.length, sent[1].events[0].dy], [2, 1, 501]);
  receipts.got(1, now);
  receipts.shown(1, meter.drew({ at: now, first: 2, input: 2, browser: 5, quality: 60, scale: 1 }));
  const { got, operations } = acked(JSON.parse(JSON.stringify(told[0])), 1);
  assert.deepEqual([got, operations.length, operations.at(-1)], [[[1, 0]], 200, 0]);
});

test('501 次输入拆成两批：各带各的时刻，分别结算出 500 与 1', async t => {
  timers(t);
  const meter = new Meter(() => Date.now()), sent = [];
  const outbox = new Outbox({ send: batch => { sent.push(batch); return new Promise(() => {}); }, gone() {}, sent: (seq, times) => meter.sent(seq, times), clock: () => Date.now() });
  outbox.start();
  outbox.push(...Array.from({ length: 501 }, () => text('字')));
  assert.deepEqual(sent.map(each => each.events.length), [500, 1]);
  const settled = seq => meter.drew({ at: Date.now(), first: seq, input: seq, browser: 1, quality: 60, scale: 1 }).operations;
  t.mock.timers.tick(40);
  assert.deepEqual(settled(1), Array(500).fill(40));
  t.mock.timers.tick(10);
  assert.deepEqual(settled(2), [50]);
});

// —— 画面与坐标 ——
test('解码不堆积：正在解时只留最新一张，坏的跳过', async () => {
  const waiting = [], drawn = [], image = { close() {} };
  const latest = new Latest({ decode: frame => new Promise((resolve, reject) => waiting.push({ frame, resolve: () => resolve(image), reject })), draw: (_, frame) => drawn.push(frame), skip() {} });
  for (const frame of [1, 2, 3, 4]) latest.push(frame);
  waiting.shift().resolve();
  await settle();
  assert.deepEqual([drawn, waiting.map(each => each.frame)], [[1], [4]]);
  latest.push(5);
  waiting.shift().reject(new Error('坏图'));
  await settle();
  latest.reset();
  waiting.shift().resolve();
  await settle();
  assert.deepEqual(drawn, [1]);
});

test('解码时被顶掉的、解不开的那几张带着的操作，由画出来的那张交代，按画出来的时刻算；解不开的也说处理过了，不带样本', async () => {
  let now = 0;
  const meter = new Meter(() => now), waiting = [], told = [], sent = [];
  const receipts = new Receipts({ send: async ({ frame, operations, local }) => { sent.push([frame, operations, local]); }, gone() {}, clock: () => now });
  const latest = new Latest({ decode: () => new Promise((resolve, reject) => waiting.push(good => good === false ? reject(new Error('坏图')) : resolve({ close() {} }))),
    draw: (_, frame) => told.push([frame.number, meter.drew(frame)]), skip: ({ number }) => receipts.done(number) });
  const come = (number, first, input, browser) => latest.push({ number, first, input, browser, at: now, quality: 60, scale: 1 });
  for (const seq of [1, 2, 3]) meter.sent(seq, [seq * 10]);
  now = 100;
  come(1, 0, 0, 0);
  come(2, 1, 2, 30);
  come(3, 3, 3, 40);
  come(4, 0, 0, 0);
  now = 130;
  waiting.shift()();
  await settle();
  now = 150;
  waiting.shift()();
  await settle();
  assert.deepEqual(told, [[1, { local: 30, operations: [] }], [4, { local: 50, operations: [140, 130, 120] }]]);
  assert.equal(meter.middle('browser'), 40);
  // 连着两张解不开，头一张解的时候后一张已经在等，后一张解完了才来下一张。
  receipts.start();
  for (const seq of [4, 5, 6]) meter.sent(seq, [now]);
  come(5, 4, 4, 50);
  come(6, 5, 5, 60);
  waiting.shift()(false);
  await settle();
  waiting.shift()(false);
  await settle();
  now = 170;
  come(7, 6, 6, 70);
  now = 180;
  waiting.shift()();
  await settle();
  assert.deepEqual(told.slice(2), [[7, { local: 10, operations: [30, 30, 30] }]]);
  // 头一次有了回答，多说的那一次只为带上往返。
  assert.deepEqual(sent, [[5, [], []], [5, [], []], [6, [], []]]);
});

test('坐标：一比一；电脑版缩到屏幕宽；出了画面按在边上', () => {
  const view = { width: 400, height: 600, desktop: false }, box = { left: 10, top: 50 };
  assert.equal(scaleOf(view, { width: 402, mobile: true }), 1);
  assert.deepEqual(toPage(view, 1, box, 110, 80), { x: 100, y: 30 });
  assert.deepEqual(toPage(view, 1, box, -50, 9000), { x: 0, y: 599 });
  const desktop = { width: 1280, height: 1920, desktop: true }, scale = scaleOf(desktop, { width: 400, mobile: true });
  assert.equal(scale, 0.3125);
  assert.deepEqual(toPage(desktop, scale, box, 210, 50), { x: 640, y: 0 });
  assert.equal(scaleOf(desktop, { width: 900, mobile: false }), 1);
});

test('手指：点按、滑动、双指；左边缘起手的点按、竖滑照发，横滑才让给返回', () => {
  const sent = [], touch = new Touch(event => sent.push(event), (x, y) => ({ x, y })), finger = (pointerId, clientX, clientY, timeStamp = 0) => ({ pointerId, clientX, clientY, timeStamp });
  touch.down(finger(1, 5, 100));
  touch.move(finger(1, 80, 100));
  assert.equal(touch.up(finger(1, 80, 100)), false);
  assert.deepEqual(sent.splice(0).map(each => each.phase), ['start', 'cancel']);
  touch.down(finger(1, 5, 100));
  assert.equal(touch.up(finger(1, 5, 100, 90)), true);
  touch.down(finger(1, 5, 100));
  touch.move(finger(1, 8, 130));
  touch.move(finger(1, 60, 140));
  touch.up(finger(1, 60, 140));
  touch.down(finger(1, 5, 100));
  touch.cancel();
  assert.equal(touch.up(finger(1, 5, 100, 90)), false);
  assert.deepEqual(sent.splice(0).map(each => each.phase), ['start', 'end', 'start', 'move', 'move', 'end', 'start', 'cancel']);
  touch.down(finger(2, 100, 100));
  assert.equal(touch.up(finger(2, 100, 100, 90)), true);
  touch.down(finger(3, 100, 100));
  touch.move(finger(3, 100, 150));
  touch.down(finger(4, 200, 100));
  assert.equal(touch.up(finger(4, 200, 100, 50)), false);
  assert.equal(touch.up(finger(3, 100, 150, 60)), false);
  assert.deepEqual(sent.map(each => [each.phase, each.points.length]), [['start', 1], ['end', 0], ['start', 1], ['move', 1], ['start', 2], ['end', 1], ['end', 0]]);
  assert.notEqual(sent[4].points[0].id, sent[4].points[1].id);
});

test('手指：画面有一截被键盘盖住时，竖着滑先移画面，网页那边这一下作废；移到头了再滑才归网页', () => {
  let left = 30;
  const sent = [], pan = dy => { const was = left; left = Math.min(30, Math.max(0, left + dy)); return left !== was; };
  const touch = new Touch(event => sent.push(event.phase), (x, y) => ({ x, y }), pan), finger = (clientY, clientX = 100) => ({ pointerId: 1, clientX, clientY, timeStamp: 0 });
  const slide = (...ys) => { touch.down(finger(300)); for (const y of ys) touch.move(finger(y)); assert.equal(touch.up(finger(ys.at(-1))), false); return sent.splice(0); };
  assert.deepEqual(slide(285, 275, 200), ['start', 'cancel']);
  assert.equal(left, 0);
  assert.deepEqual(slide(285, 275), ['start', 'move', 'move', 'end']);
  touch.down(finger(300));
  touch.move(finger(302, 130));
  assert.deepEqual([left, sent], [0, ['start', 'move']]);
});

test('鼠标：拖动带着按住的键，断开时放开', () => {
  const sent = [], mouse = new Mouse(event => sent.push(event), (x, y) => ({ x, y })), event = (clientX, more) => ({ clientX, clientY: 0, button: 0, detail: 2, ...more });
  mouse.down(event(1));
  mouse.move(event(2));
  mouse.release();
  mouse.up(event(3));
  mouse.wheel({ clientX: 0, clientY: 0, deltaX: 0, deltaY: 3, deltaMode: 1 }, 600);
  assert.deepEqual(sent.map(({ phase, button, buttons, clicks }) => [phase, button, buttons, clicks]).slice(0, 3), [['down', 'left', 1, 2], ['move', 'left', 1, 0], ['up', 'left', 0, 1]]);
  assert.deepEqual([sent.length, sent[3].dy], [4, 48]);
});

// —— 键盘 ——
test('Mac 的键：照发；⌘ 与 ⌥ 的编辑组合换成 Linux 的；别的 ⌘ 组合留给客户端', () => {
  const sent = [], keyboard = new Keyboard(event => sent.push(event));
  const key = (key, code, more) => ({ key, code, keyCode: 65, ...more });
  const said = () => sent.splice(0).map(({ type, phase, key, text, modifiers }) => type === 'text' ? text : `${phase} ${key} ${modifiers}`);
  assert.equal(keyboard.down(key('a', 'KeyA')), true);
  assert.equal(keyboard.up(key('a', 'KeyA')), true);
  assert.deepEqual(said(), ['down a 0', 'up a 0']);
  assert.equal(keyboard.down(key('a', 'KeyA', { metaKey: true })), true);
  assert.deepEqual(said(), ['down a 2', 'up a 2']);
  keyboard.down(key('ArrowLeft', 'ArrowLeft', { metaKey: true, shiftKey: true }));
  keyboard.down(key('ArrowRight', 'ArrowRight', { altKey: true }));
  assert.deepEqual(said(), ['down Home 8', 'up Home 8', 'down ArrowRight 2', 'up ArrowRight 2']);
  keyboard.down(key('å', 'KeyA', { altKey: true }));
  assert.deepEqual(said(), ['å']);
  assert.equal(keyboard.down(key('q', 'KeyQ', { metaKey: true })), false);
  assert.equal(keyboard.down(key('Shift', 'ShiftLeft', { shiftKey: true })), false);
  keyboard.down(key('b', 'KeyB'));
  keyboard.release();
  assert.deepEqual(said(), ['down b 0', 'up b 0']);
  assert.equal(shortcut({ key: 'L', metaKey: true }), 'address');
  assert.equal(shortcut({ key: 'v', metaKey: true }), null);
  assert.equal(shortcut({ key: 'r', metaKey: true, shiftKey: true }), null);
});

test('屏幕键盘：修饰键管到下一个键；长文字切开，不切断一个字', () => {
  const sent = [], keyboard = new Keyboard(event => sent.push(event));
  keyboard.latch('ctrl');
  keyboard.type('ab');
  assert.deepEqual(sent.map(each => each.text ?? `${each.phase} ${each.key} ${each.modifiers}`), ['down a 2', 'up a 2', 'b']);
  assert.equal(keyboard.latched.size, 0);
  // 粘贴的字不当按键：锁着修饰键也原样送去。
  for (const name of ['ctrl', 'alt', 'shift']) {
    keyboard.latch(name);
    keyboard.paste('abc');
    assert.deepEqual([sent.splice(3), keyboard.latched.size], [[{ type: 'text', text: 'abc' }], 0]);
  }
  keyboard.latch('shift');
  keyboard.latch('shift');
  keyboard.tap('Tab');
  assert.equal(sent.at(-1).modifiers, 0);
  assert.deepEqual(pieces('甲\r\n乙\u0007\t'), ['甲\n乙\t']);
  const parts = pieces(`x${'😀'.repeat(30_000)}`);
  assert.equal(parts.length, 2);
  assert.ok(parts.every(part => part.isWellFormed()));
});

test('键盘自己弹、自己收：只认点到输入框；开着时换输入框不闪，焦点离开才收；没有输入框时手动开的不自动收', t => {
  timers(t);
  const shown = [], typing = new Typing({ show: on => shown.push(on) }), wait = ms => { t.mock.timers.tick(ms); return shown.splice(0); };
  typing.focus(true);
  assert.deepEqual(wait(5000), []);
  typing.tapped();
  typing.tapped();
  assert.deepEqual(wait(0), [true]);
  typing.focus(false);
  typing.focus(true);
  assert.deepEqual(wait(1000), []);
  typing.focus(false);
  assert.deepEqual(wait(1000), [false]);
  typing.tapped();
  assert.deepEqual(wait(1000), []);
  typing.ask();
  typing.focus(false);
  assert.deepEqual(wait(1000), [true]);
  typing.close();
  typing.close();
  assert.deepEqual(wait(0), [false]);
  typing.focus(true);
  typing.ask();
  typing.focus(false);
  assert.deepEqual(wait(1000), [true, false]);
  assert.deepEqual([{ input: 'email', mode: null }, { input: 'text', mode: 'numeric' }, { input: 'text', mode: 'none' }].map(modeOf), ['email', 'numeric', 'text']);
});

test('弹窗的字；下拉框没有能选的', () => {
  assert.deepEqual(dialogOf({ kind: 'alert', message: '好了', default: '', url: 'https://a.example/x' }), { title: 'a.example', message: '好了', yes: '好', no: null });
  assert.deepEqual([dialogOf({ kind: 'prompt', message: '', default: '甲', url: '' }).input, dialogOf({ kind: 'beforeunload', message: '', default: '', url: '' }).no], ['甲', '留下']);
  assert.deepEqual([pickable({ options: [] }), pickable({ options: [{ disabled: true }] }), pickable({ options: [{ disabled: false }] })], [false, false, true]);
});

// —— 连接 ——
// 假的受控端：`connect` 是 /connect 的回答（函数），`stream` 是此刻的画面流。
function wire(t, connect = () => ({ session: 's' })) {
  timers(t);
  const states = [], events = [], server = { connect, stream: null, asked: [], act: signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))) };
  const fetch = async (url, { method, signal, body } = {}) => {
    const route = url.split('/').at(-1).split('?')[0];
    server.asked.push(route === 'connect' ? JSON.parse(body) : route);
    signal?.throwIfAborted();
    if (route === 'connect') { const answer = server.connect(); return answer.error ? Response.json(answer, { status: answer.status }) : Response.json(answer); }
    if (route === 'act') return server.act(signal);
    if (route === 'install') return Response.json(server.install(method));
    return new Response(new ReadableStream({ start(controller) { server.stream = controller; controller.enqueue(new Uint8Array(heartbeat())); } }));
  };
  const link = new Link({ fetch, base: 'x:', hello: () => ({ quality: 'auto' }), on: { state: state => states.push(state), event: each => events.push(each), frame() {}, open: () => events.push('open') } });
  const wait = async ms => { t.mock.timers.tick(ms); await settle(); };
  return { link, server, states, events, wait, names: () => states.map(state => state.name), say: async value => { server.stream.enqueue(new Uint8Array(event(value))); await settle(); } };
}

test('连接：断了自己退避重连，太久没有任何字节也算断', async t => {
  const { link, server, events, names, wait } = wire(t);
  link.start();
  await settle();
  assert.deepEqual([names(), events], [['opening', 'live'], ['open']]);
  server.stream.close();
  await settle();
  assert.equal(link.state.name, 'reconnecting');
  await wait(delayOf(0));
  assert.equal(link.state.name, 'live');
  await wait(SILENCE - 1000);
  server.stream.enqueue(new Uint8Array(heartbeat()));
  await settle();
  await wait(SILENCE - 1000);
  assert.equal(link.state.name, 'live');
  await wait(1000);
  assert.equal(link.state.name, 'reconnecting');
  assert.deepEqual([0, 1, 2, 9].map(delayOf), [500, 1000, 2000, 15_000]);
});

test('连接：一直连不上时说出来，还接着试；网回来马上连', async t => {
  let up = false;
  const { link, names, wait } = wire(t, () => { if (!up) throw new TypeError('Failed to fetch'); return { session: 's' }; });
  link.start();
  await settle();
  assert.deepEqual([link.state], [{ name: 'failed', reason: null }]);
  for (let i = 0; i < 6; i++) await wait(delayOf(i));
  up = true;
  link.hurry();
  await settle();
  assert.equal(names().at(-1), 'live');
});

test('连接：被接管、浏览器没了、没有浏览器、不给用，都停下不重试', async t => {
  const { link, server, states, wait, say } = wire(t), stopped = async state => { const asked = server.asked.length; await wait(60_000); assert.deepEqual([states.at(-1), server.asked.length], [state, asked]); };
  for (const [event, state] of [[{ type: 'taken', by: 'Mac' }, { name: 'taken', by: 'Mac' }], [{ type: 'exit', reason: 'crashed', message: '退了' }, { name: 'closed', crashed: true, reason: '退了' }]]) {
    link.start();
    await settle();
    await say(event);
    await stopped(state);
  }
  server.connect = () => ({ status: 503, error: { code: 'browser_unavailable', message: '原因' } });
  link.start();
  await settle();
  await stopped({ name: 'unavailable', reason: '原因' });
});

// 一个浏览器都没有的机器：`install` 是受控端说的安装状态。
const bare = install => ({ status: 503, error: { code: 'browser_unavailable', message: '没有装' }, install });

test('装浏览器：点了才装，显示真实进度，装好自动连上，不抢别人正在用的', async t => {
  const ready = { state: 'ready', name: 'Google Chrome', size: 1000 }, { link, server, wait } = wire(t, () => bare(ready)), asked = [];
  link.start();
  await settle();
  assert.deepEqual(link.state, { name: 'unavailable', reason: '没有装', install: ready });
  let now = { state: 'running', step: 'check' };
  server.install = method => { asked.push(method); return now; };
  await wait(60_000);
  assert.deepEqual(asked, []);
  link.install();
  await settle();
  assert.deepEqual([link.state, asked], [{ name: 'installing', step: 'check', percent: undefined }, ['POST']]);
  now = { state: 'running', step: 'download', percent: 42 };
  await wait(ASK_EVERY);
  assert.deepEqual([link.state, asked], [{ name: 'installing', step: 'download', percent: 42 }, ['POST', 'GET']]);
  now = { state: 'done' };
  server.connect = () => ({ session: 's' });
  await wait(ASK_EVERY);
  assert.equal(link.live, true);
  assert.equal(server.asked.filter(each => each.quality).at(-1).auto, true);
});

test('装浏览器：离开再回来、断线恢复，都接着显示进度；没装成就停下说原因', async t => {
  const running = { state: 'running', step: 'install' }, failed = { state: 'failed', reason: '断了', command: 'sudo x' };
  const { link, server, wait } = wire(t, () => bare(running)), installing = { name: 'installing', step: 'install', percent: undefined };
  let now = () => running;
  server.install = () => now();
  link.start();
  await settle();
  assert.deepEqual(link.state, installing);
  link.stop();
  link.resume();
  await settle();
  assert.deepEqual(link.state, installing);
  now = () => { throw new TypeError('Failed to fetch'); };
  await wait(ASK_EVERY);
  assert.deepEqual(link.state, installing, '断一下，进度还在');
  now = () => failed;
  await wait(delayOf(0));
  await wait(ASK_EVERY);
  assert.deepEqual(link.state, { name: 'unavailable', reason: '断了', install: failed });
  const { length } = server.asked;
  await wait(60_000);
  assert.equal(server.asked.length, length);
});

test('连接：别人在用、对方停止了分享，都停下不重试；一开始就不给用的说原因', async t => {
  const { link, server, states, wait, say } = wire(t, () => ({ status: 403, error: { code: 'forbidden', message: '原因' } }));
  const stopped = async state => { const asked = server.asked.length; await wait(60_000); assert.deepEqual([states.at(-1), server.asked.length], [state, asked]); };
  const connect = async answer => { server.connect = () => answer; link.start(); await settle(); };
  link.start();
  await settle();
  await stopped({ name: 'refused', reason: '原因' });
  await connect({ status: 409, error: { code: 'busy', message: '有人' }, by: null, owner: false });
  await stopped({ name: 'busy', by: null, owner: false });
  await connect({ session: 's' });
  await say({ type: 'busy', by: null, owner: true });
  await stopped({ name: 'busy', by: null, owner: true });
  await connect({ session: 's' });
  await say({ type: 'exit', reason: 'stopped', message: '对方已停止分享' });
  await stopped({ name: 'ended' });
  // 宿主先断了流，没来得及说：重连一次就知道了。
  await connect({ session: 's' });
  server.connect = () => ({ status: 403, error: { code: 'forbidden', message: '原因' } });
  server.stream.close();
  await settle();
  await wait(delayOf(0));
  await stopped({ name: 'ended' });
});

test('连接：那台机器离线、插件停用，马上说原因，接着重试，好了自己连上', async t => {
  // 标题画在 main.mjs 里，这里没有页面，对着拼出来的那一份看。
  assert.ok((await build()).includes('offline: `${machine} 离线`'));
  const { link, server, wait } = wire(t);
  link.start();
  await settle();
  for (const code of ['offline', 'service_unavailable']) {
    server.connect = () => ({ status: 503, error: { code, message: '原因' } });
    server.stream.close();
    await settle();
    assert.equal(link.state.name, 'reconnecting');
    await wait(delayOf(0));
    assert.deepEqual(link.state, { name: 'failed', code, reason: '原因' });
    server.connect = () => ({ session: 's' });
    await wait(delayOf(1));
    assert.equal(link.live, true);
  }
});

test('连接：只有用户要的那一次接管，自己重连的都带标记；别人在用就停下说是谁', async t => {
  const { link, server, wait } = wire(t), autos = () => server.asked.filter(each => each.quality).map(each => each.auto);
  link.start();
  await settle();
  server.stream.close();
  await settle();
  await wait(delayOf(0));
  link.stop();
  link.resume();
  await settle();
  assert.deepEqual(autos(), [false, true, true]);
  server.connect = () => ({ status: 409, error: { code: 'taken', message: '在用' }, by: 'Mac' });
  server.stream.close();
  await settle();
  await wait(delayOf(0));
  assert.deepEqual(link.state, { name: 'taken', by: 'Mac' });
  await wait(60_000);
  assert.equal(autos().length, 4);
  server.connect = () => ({ session: 's' });
  link.start();
  await settle();
  assert.deepEqual([link.live, autos().at(-1)], [true, false]);
});

test('连接：做一件事迟迟没有应答，到时算没送到；连接断了马上算', async t => {
  const { link, server, wait } = wire(t);
  link.start();
  await settle();
  let lost = 0;
  link.act({ action: 'dialog' }).catch(() => lost++);
  await wait(ANSWER_WITHIN - 1);
  assert.equal(lost, 0);
  await wait(1);
  assert.deepEqual([lost, link.live], [1, true]);
  link.act({ action: 'dialog' }).catch(() => lost++);
  server.stream.close();
  await settle();
  assert.equal(lost, 2);
});

test('连接：已回 200 但正文没读完整，算没做成', async t => {
  const { link, server, wait } = wire(t), body = more => new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('{"tab":')); more(controller); } }));
  link.start();
  await settle();
  let ended = null;
  const ask = () => { ended = null; link.act({ action: 'new-tab' }).then(() => { ended = 'done'; }, () => { ended = 'lost'; }); };
  server.act = signal => body(controller => signal.addEventListener('abort', () => controller.error(signal.reason)));
  ask();
  await settle();
  await wait(ANSWER_WITHIN - 1);
  assert.equal(ended, null);
  await wait(1);
  assert.deepEqual([ended, link.live], ['lost', true]);
  server.act = () => body(controller => controller.close());
  ask();
  await settle();
  assert.equal(ended, 'lost');
  server.act = () => new Response('不是 JSON', { status: 502 });
  await assert.rejects(link.act({ action: 'new-tab' }), { message: '连接中断' });
});

test('连接：被接管时，还没答完的马上算没做成', async t => {
  const { link, say } = wire(t);
  link.start();
  await settle();
  let ended = null;
  link.act({ action: 'selection' }).then(() => { ended = 'done'; }, () => { ended = 'lost'; });
  await say({ type: 'taken', by: 'Mac' });
  assert.deepEqual([ended, link.state.name], ['lost', 'taken']);
});

test('连接：浏览器关了，没答完的还等得到原因；重新打开以后，旧的应答不算数', async t => {
  const { link, server, say } = wire(t), waiting = [];
  server.act = () => new Promise(resolve => waiting.push(resolve));
  link.start();
  await settle();
  const ended = [], ask = () => link.act({ action: 'clear' }).then(() => ended.push('done'), error => ended.push(error.code === 'browser_error' ? error.message : 'lost'));
  ask();
  ask();
  await say({ type: 'exit', reason: 'closed', message: '浏览器已关闭' });
  assert.deepEqual(ended, []);
  waiting[0](Response.json({ error: { code: 'browser_error', message: '没有清干净' } }, { status: 502 }));
  await settle();
  assert.deepEqual(ended, ['没有清干净']);
  link.start();
  waiting[1](Response.json({}));
  await settle();
  assert.deepEqual([ended, link.live], [['没有清干净', 'lost'], true]);
});

test('连接：离开就断，回来再连；输入那边说连接没了、流里又没有交代，就重连', async t => {
  const { link, server, wait } = wire(t);
  link.start();
  await settle();
  link.stop();
  await settle();
  assert.equal(link.state.name, 'stopped');
  assert.throws(() => server.stream.enqueue(new Uint8Array(1)));
  link.resume();
  assert.equal(link.state.name, 'reconnecting');
  await settle();
  assert.equal(link.live, true);
  link.gone();
  await wait(1500);
  assert.equal(link.state.name, 'reconnecting');
  await wait(500);
  assert.equal(link.live, true);
});

// —— 告诉旁边会话的 Agent ——
const open = (title, url, loading = false) => ({ url, title, loading });
const line = (title, url) => lineOf(open(title, url));

test('说的那一句：地址只留协议、主机和路径，标题压成一行、至多 80 字', () => {
  assert.equal(line('订单', 'https://me:secret@shop.example:8443/orders/7?token=abc#step=2'), '用户在远程浏览器里打开着「订单」：https://shop.example:8443/orders/7');
  assert.equal(line('', 'http://127.0.0.1:8080/?q=1'), '用户在远程浏览器里打开着：http://127.0.0.1:8080/');
  assert.equal(line(' 第一行\n\t第二行\u0000 ', 'http://a.example/'), '用户在远程浏览器里打开着「第一行 第二行」：http://a.example/');
  assert.equal(line('长'.repeat(80), 'http://a.example/'), `用户在远程浏览器里打开着「${'长'.repeat(80)}」：http://a.example/`);
  assert.equal(line('😀'.repeat(81), 'http://a.example/'), `用户在远程浏览器里打开着「${'😀'.repeat(79)}…」：http://a.example/`);
  for (const url of ['', 'about:blank', 'chrome-error://chromewebdata/', 'data:text/html,x', 'file:///etc/passwd']) assert.equal(line('页', url), null, url);
});

test('网页没写标题时 Chrome 拿网址当标题：带着查询串，当作没有标题', () => {
  // 前三条是真 Chrome 给过的样子：http 的省掉协议，查询串解了码（里面可以有空格）。
  for (const [title, url] of [
    ['127.0.0.1:52231/no?token=SECRET&q=a b中#frag=SECRET2', 'http://127.0.0.1:52231/no?token=SECRET&q=a%20b%E4%B8%AD#frag=SECRET2'],
    ['127.0.0.1:52231/plain.txt?sig=SECRET', 'http://127.0.0.1:52231/plain.txt?sig=SECRET'],
    ['127.0.0.1:52231/no/path', 'http://127.0.0.1:52231/no/path'],
    ['https://a.example/cb?code=SECRET', 'https://a.example/cb?code=SECRET'],
    ['例子.测试/登录?code=SECRET', 'http://xn--fsqu00a.xn--0zwm56d/%E7%99%BB%E5%BD%95?code=SECRET'],
    // 地址已经换掉（网页自己抹掉了令牌），标题还是原来那条网址。
    ['old.example/cb?code=SECRET', 'http://new.example/'],
  ]) {
    const said = line(title, url);
    assert.doesNotMatch(said, /SECRET|「|\?|#/, title);
    assert.match(said, /^用户在远程浏览器里打开着：http/);
  }
  // 平常的标题里有斜杠、问号照样留着。
  assert.equal(line('TCP/IP 是什么？C# 呢?', 'http://a.example/'), '用户在远程浏览器里打开着「TCP/IP 是什么？C# 呢?」：http://a.example/');
});

function teller(t, context = { session: 's-1' }) {
  timers(t);
  const calls = [], coda = { context, call: async (record, operation, input) => { calls.push({ record, operation, input }); } };
  return { calls, coda, teller: new Teller(coda), texts: () => calls.map(each => each.input.text), wait: ms => t.mock.timers.tick(ms ?? SETTLED) };
}
const A = open('甲', 'http://a.example/'), B = open('乙', 'http://b.example/');
const SAID_A = '用户在远程浏览器里打开着「甲」：http://a.example/', SAID_B = '用户在远程浏览器里打开着「乙」：http://b.example/';

test('用户动手之前不说：页面刚打开、恢复上次的标签页都不算', t => {
  const { calls, teller: tell, wait } = teller(t);
  tell.see(A);
  wait(60_000);
  assert.deepEqual(calls, []);
  // 动了手，现在这一页停够了就说。
  tell.act();
  wait(SETTLED - 1);
  assert.deepEqual(calls, []);
  wait(1);
  assert.deepEqual(calls, [{ record: { kind: 'coda/thread@1', id: 's-1' }, operation: 'tell', input: { text: SAID_A, key: 'page' } }]);
});

test('两个很长的地址截断后说法一样，仍是两页：各说一次', t => {
  const { teller: tell, texts, wait } = teller(t);
  const long = middle => open('详情', `https://a.example/${'p'.repeat(250)}${middle}${'q'.repeat(250)}`);
  tell.see(long('1')); tell.act(); wait();
  assert.equal(texts().length, 1);
  tell.see(long('2')); wait();
  assert.equal(texts().length, 2);
  assert.equal(texts()[0], texts()[1]);
  // 很长的主机名只有中间不同，也是两页。
  const host = middle => open('详情', `https://${'h'.repeat(250)}${middle}${'h'.repeat(50)}.example/${'q'.repeat(100)}`);
  tell.see(host('1')); wait();
  tell.see(host('2')); wait();
  assert.equal(texts().length, 4);
  assert.equal(texts()[2], texts()[3]);
  tell.see(long('2')); wait();
  // 同一页只换了查询串，不重说。
  tell.see({ ...long('2'), url: `${long('2').url}?n=2` }); wait();
  assert.equal(texts().length, 5);
});

test('停稳了才说：一直在换、还在加载的不说；和上次说的一样不说', t => {
  const { teller: tell, texts, wait } = teller(t);
  tell.act();
  tell.see(A);
  wait(SETTLED - 1);
  tell.see(B);
  wait(SETTLED - 1);
  tell.see({ ...B, loading: true });
  wait(60_000);
  assert.deepEqual(texts(), []);
  tell.see(B);
  // 接着点按不往后推。
  wait(SETTLED - 1);
  tell.act();
  wait(1);
  assert.deepEqual(texts(), [SAID_B]);
  // 只有查询串和锚点变了，地址还是那个；换走又换回来也一样。
  tell.see({ ...B, url: 'http://b.example/?page=2#x' });
  wait();
  tell.see(A);
  tell.see(B);
  wait();
  assert.deepEqual(texts(), [SAID_B]);
  // 空白页不说，也不把上一页补说出来。
  tell.see(A);
  wait(SETTLED - 1);
  tell.see(open('', ''));
  wait(60_000);
  assert.deepEqual(texts(), [SAID_B]);
  tell.see(A);
  wait();
  assert.deepEqual(texts(), [SAID_B, SAID_A]);
});

test('连接没了：等着说的不说了，重新连上要再动手', t => {
  const { teller: tell, texts, wait } = teller(t);
  tell.act();
  tell.see(A);
  tell.quit();
  wait(60_000);
  tell.see(B);
  wait(60_000);
  assert.deepEqual(texts(), []);
  tell.act();
  wait();
  assert.deepEqual(texts(), [SAID_B]);
});

test('换到另一个会话旁边不补说，在那边动手了才说', t => {
  const { calls, coda, teller: tell, wait } = teller(t);
  tell.act();
  tell.see(A);
  wait();
  // 等着说的时候换了会话：原来那一句两边都不说。
  tell.see(B);
  coda.context = { session: 's-2' };
  wait(60_000);
  tell.see(A);
  wait(60_000);
  assert.equal(calls.length, 1);
  tell.act();
  wait();
  assert.deepEqual(calls.map(each => [each.record.id, each.input.text]), [['s-1', SAID_A], ['s-2', SAID_A]]);
});

test('旁边没有会话（单独窗口、整页、好友打开的）不说；旧版 App 没有 context 也一样', t => {
  for (const context of [{ session: null }, { session: null, friend: true }, undefined]) {
    const { calls, teller: tell, wait } = teller(t, context ?? null);
    tell.see(A);
    tell.act();
    wait(60_000);
    assert.deepEqual(calls, []);
    t.mock.timers.reset();
  }
});

test('说不成就算了：旧版 Coda 没有这个操作，页面照常', async t => {
  timers(t);
  let asked = 0;
  const tell = new Teller({ context: { session: 's-1' }, call: () => { asked++; return Promise.reject(Object.assign(new Error('没有这个操作'), { code: 'not_found' })); } });
  tell.act();
  tell.see(A);
  t.mock.timers.tick(SETTLED);
  await settle();
  assert.equal(asked, 1);
});

test('被拒的那一页不算说过：再打开照说，不自动重试；还没答时回到上一页照样说', async t => {
  timers(t);
  const asked = [], replies = [];
  const tell = new Teller({ context: { session: 's-1' }, call: (record, operation, input) => {
    asked.push(input.text);
    const reply = Promise.withResolvers();
    replies.push(reply);
    return reply.promise;
  } });
  const stay = async page => { tell.see(page); t.mock.timers.tick(SETTLED); await settle(); };
  tell.act();
  await stay(A);
  await stay(B);
  // B 还没答：回到 A 要再说一次。
  await stay(A);
  assert.deepEqual(asked, [SAID_A, SAID_B, SAID_A]);
  // 迟到的拒绝不影响后来说过的那一页，同一页的上一次也一样。
  replies[2].resolve({ told: true });
  replies[1].reject(new Error('超时'));
  replies[0].reject(new Error('超时'));
  await settle();
  tell.see(B); tell.see(A); t.mock.timers.tick(SETTLED); await settle();
  assert.equal(asked.length, 3);
  // B 被拒：停在原页不重试，离开再回来照说。
  await stay(B);
  replies[3].reject(new Error('超时'));
  await settle();
  t.mock.timers.tick(60_000);
  assert.equal(asked.length, 4);
  tell.see(open('', ''));
  tell.see(B); t.mock.timers.tick(SETTLED); await settle();
  assert.deepEqual(asked.slice(3), [SAID_B, SAID_B]);
});

test('标题里回显了地址上去掉的参数：整个不用标题，只说地址', () => {
  const bare = path => `用户在远程浏览器里打开着：https://a.example${path}`;
  const url = 'https://a.example/reflect?code=CANON_FAKE_CODE#CANON_FAKE_FRAGMENT';
  assert.equal(line('继续登录：/reflect?code=CANON_FAKE_CODE#CANON_FAKE_FRAGMENT', url), bare('/reflect'));
  assert.equal(line('只带了查询串 code=CANON_FAKE_CODE', url), bare('/reflect'));
  assert.equal(line('只带了片段 CANON_FAKE_FRAGMENT', url), bare('/reflect'));
  // 解码后的整段：百分号编码与表单里的加号。
  assert.equal(line('跳转到 next=/账单', 'https://a.example/go?next=%2F%E8%B4%A6%E5%8D%95'), bare('/go'));
  assert.equal(line('结果 name=Zhang San', 'https://a.example/r?name=Zhang+San'), bare('/r'));
  assert.equal(line('小节 第 2 步', 'https://a.example/d#%E7%AC%AC%202%20%E6%AD%A5'), bare('/d'));
  // 单个像令牌的参数值：查询串里的、片段里的，原样的和解码后的。
  assert.equal(line('验证码 a1b2c3d4e5f6g7h8 已发送', 'https://a.example/v?lang=zh&token=a1b2c3d4e5f6g7h8'), bare('/v'));
  assert.equal(line('登录 syntheticAlphabetOnlySecretValue', 'https://a.example/echo?code=syntheticAlphabetOnlySecretValue'), bare('/echo'));
  assert.equal(line('登录 synthetic秘密Key123456789', 'https://a.example/mixed?code=synthetic%E7%A7%98%E5%AF%86Key123456789'), bare('/mixed'));
  const ticket = `%FF${[...'ABCDEFGHIJKLMNOP'].map(c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).join('')}`;
  assert.equal(line('\uFFFDABCDEFGHIJKLMNOP', `https://a.example/t?ticket=${ticket}`), bare('/t'));
  assert.equal(line('密钥 k9 Qm2/Zr7pLx4Tn8w==', 'https://a.example/k?key=k9+Qm2/Zr7pLx4Tn8w=='), bare('/k'));
  // 跳转网址里嵌着的，和只露出一截的。
  assert.equal(line('跳转 abcdefghijklmnopqrst', 'https://a.example/go?next=https%3A%2F%2Fb.example%2Fx%3Ftoken%3Dabcdefghijklmnopqrst'), bare('/go'));
  assert.equal(line('授权码 4Ab9XkQ2mN7pLs8T…', 'https://a.example/cb?code=4Ab9XkQ2mN7pLs8TvW3yZ6'), bare('/cb'));
  // 16 个字以上、没有空格的中文搜索词也算：宁可少说。
  assert.equal(line('如何在苹果电脑上安装最新的开发工具包 - 搜索', 'https://a.example/search?q=如何在苹果电脑上安装最新的开发工具包'), bare('/search'));
  assert.equal(line('欢迎 eyJhbGciOi.J9x8y7z6', 'https://a.example/cb#access_token=eyJhbGciOi.J9x8y7z6&state=1'), bare('/cb'));
  assert.equal(line('密钥 k9+Qm2/Zr7pLx4Tn8w==', 'https://a.example/k?key=k9%2BQm2%2FZr7pLx4Tn8w%3D%3D'), bare('/k'));
  assert.equal(line('密钥 k9%2BQm2%2FZr7pLx4Tn8w', 'https://a.example/k?a=1&key=k9%2BQm2%2FZr7pLx4Tn8w'), bare('/k'));
});

test('正常的标题照常保留：搜索词，带空白或短于 16 个字的参数值出现在标题里不算', () => {
  const kept = (title, url, address) => assert.equal(line(title, url), `用户在远程浏览器里打开着「${title}」：${address}`);
  kept('天气 - 搜索', 'https://s.example/search?q=%E5%A4%A9%E6%B0%94&form=QBLH', 'https://s.example/search');
  kept('how to bake sourdough in 2026 - Search', 'https://s.example/search?q=how+to+bake+sourdough+in+2026&hl=en', 'https://s.example/search');
  kept('如何在苹果电脑上安装开发工具包 - 搜索', 'https://s.example/search?q=如何在苹果电脑上安装开发工具包', 'https://s.example/search');
  kept('localization - 百科', 'https://w.example/s?term=localization&n=2', 'https://w.example/s');
  kept('订单 20261230', 'https://shop.example/o?id=20261230&from=list#detail', 'https://shop.example/o');
  kept('坏的编码也不出错', 'https://a.example/x?q=%E4%zz#%', 'https://a.example/x');
  // 很短的片段到处都有。
  kept('第 1 章 - 手册', 'https://d.example/book#1', 'https://d.example/book');
  kept('组/仓 · 控制台', 'https://c.example/app/#/', 'https://c.example/app/');
});

test('很长的地址截到 300 字，整句说得出去；不超过的不截', () => {
  const long = line('页', `https://a.example/${'p'.repeat(5000)}?q=1`);
  const address = `https://a.example/${'p'.repeat(5000)}`;
  assert.equal(long, `用户在远程浏览器里打开着「页」：${address.slice(0, 199)}…${address.slice(-100)}`);
  // 末尾留着：同一处的两个长地址看得出不同。
  assert.match(line('页', `https://a.example/${'p'.repeat(330)}/b`), /p\/b$/);
  assert.ok(line('长'.repeat(500), `https://a.example/${'中'.repeat(2000)}`).length <= 4000);
  const exact = `https://a.example/${'p'.repeat(300 - 'https://a.example/'.length)}`;
  assert.equal(line('页', exact), `用户在远程浏览器里打开着「页」：${exact}`);
  assert.equal(line('页', 'https://a.example/docs/guide/intro'), '用户在远程浏览器里打开着「页」：https://a.example/docs/guide/intro');
});

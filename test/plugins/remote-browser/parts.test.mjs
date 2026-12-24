import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { address, allowed } from '../../../plugins/remote-browser/lib/address.mjs';
import { resourceRecordsProblem } from '@coda-console/protocol/validate';
import { keyEvent } from '../../../plugins/remote-browser/lib/keys.mjs';
import { isSnap, Launcher, memoryLimit, prepare, windowed } from '../../../plugins/remote-browser/lib/launch.mjs';
import { KEY, resourceSpec } from '../../../plugins/remote-browser/lib/resource.mjs';
import { Pace } from '../../../plugins/remote-browser/lib/pace.mjs';
import { LEVELS, Screen } from '../../../plugins/remote-browser/lib/screen.mjs';
import { decoder, event, frame, heartbeat } from '../../../plugins/remote-browser/lib/wire.mjs';
import { Receipts } from '../../../plugins/remote-browser/view/src/receipts.mjs';
import { tick } from './fake.mjs';

test('消息编解码：任意切开都读得回来', () => {
  const bytes = Buffer.concat([heartbeat(), event({ type: 'page', title: '标题' }), frame({ number: 70_000, still: true, first: 70_000, input: 70_001, browser: 99_999, quality: 85, scale: 'full', jpeg: Buffer.from([255, 216, 0]) })]);
  assert.deepEqual([...bytes.subarray(0, 6)], [0, 0, 0, 0, 0, 1]);
  for (const step of [1, 3, bytes.length]) {
    const take = decoder(), read = [];
    for (let at = 0; at < bytes.length; at += step) read.push(...take(bytes.subarray(at, at + step)));
    assert.deepEqual(read, [{ type: 0 }, { type: 1, event: { type: 'page', title: '标题' } }, { type: 2, number: 70_000, still: true, rest: false, more: false, first: 70_000, input: 70_001, jpeg: Buffer.from([255, 216, 0]) }]);
  }
});

test('地址栏：补 https、搜索、拒绝别的协议', () => {
  for (const [typed, url] of [['example.com', 'https://example.com/'], [' http://a.b/c?d=1 ', 'http://a.b/c?d=1'], ['localhost:3000/x', 'https://localhost:3000/x'], ['127.0.0.1:80', 'https://127.0.0.1:80/'],
    ['中文.网址', 'https://xn--fiq228c.xn--ses554g/'], ['天气 上海', 'https://www.google.com/search?q=%E5%A4%A9%E6%B0%94%20%E4%B8%8A%E6%B5%B7'], ['node', 'https://www.google.com/search?q=node'],
    ['3.14', 'https://www.google.com/search?q=3.14'], ['error: not found', 'https://www.google.com/search?q=error%3A%20not%20found']]) assert.equal(address(typed), url);
  for (const typed of ['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)', 'JavaScript: alert(1)', 'view-source:https://a.b', 'data:text/html,x', 'about:blank', 'ftp://a.b', 'app://x'])
    assert.throws(() => address(typed), { code: 'blocked_scheme' }, typed);
  for (const typed of ['', '  ', undefined, 'http://']) assert.throws(() => address(typed), { code: 'invalid_input' });
  for (const url of ['https://a.b/', 'about:blank', 'chrome-error://chromewebdata/']) assert.equal(allowed(url), true);
  for (const url of ['file:///x', 'chrome://version/', 'devtools://x', 'view-source:https://a.b/']) assert.equal(allowed(url), false);
});

test('按键：只给键名也够；带 Ctrl 的不出文字', () => {
  assert.deepEqual(keyEvent({ phase: 'down', key: 'Enter', modifiers: 0 }), { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 0, text: '\r' });
  assert.deepEqual(keyEvent({ phase: 'down', key: 'a', code: 'KeyA', modifiers: 2 }), { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 2 });
  assert.equal(keyEvent({ phase: 'up', key: 'Backspace', modifiers: 0 }).type, 'keyUp');
});

test('资源行', () => {
  const at = (status, problem = null) => { const [row] = resourceSpec(status, problem, 600_000).resources; return [row.values.map(({ label, value }) => [label, value]), row.error]; };
  assert.deepEqual(at({ state: 'free' }), [[], undefined]);
  assert.deepEqual(at({ state: 'used', name: '我的 iPhone', since: 0 }), [[['正在使用', '我的 iPhone'], ['已连接', '10 分钟']], undefined]);
  assert.deepEqual(at({ state: 'detached', closesAt: 1_080_000 }), [[['状态', '已断开'], ['自动关闭', '8 分钟后']], undefined]);
  assert.deepEqual(at({ state: 'free' }, '这台机器没有装 Chrome 或 Chromium'), [[], '这台机器没有装 Chrome 或 Chromium']);
});

test('资源行合协议；读数不能恰好一个', () => {
  for (const status of [{ state: 'free' }, { state: 'used', name: '我的 iPhone', since: 0 }, { state: 'detached', closesAt: 1_080_000 }])
    for (const problem of [null, '启动不了']) {
      const spec = resourceSpec(status, problem, 600_000);
      assert.equal(resourceRecordsProblem([{ key: KEY, spec }]), null);
      assert.notEqual(spec.resources[0].values.length, 1, `${status.state} ${problem}`);
    }
});

// —— 画面的节奏 ——
function screen(t, mode = 'auto', { full = 6 } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  // `page`：清晰图截到的样子，没写就每次都不一样。
  const got = { sent: [], casts: [], stops: 0, shots: 0, done: 0, page: null };
  const made = new Screen({ start: options => got.casts.push(options), stop: () => { got.stops++; }, shot: async () => { got.shots++; return Buffer.from((got.page ?? `still${got.shots}`).padEnd(full, '.')); } }, image => got.sent.push(image));
  made.mode = mode;
  let serial = 0;
  const come = (data = `f${++serial}`, size = 1000, taken = Date.now()) => made.frame(Buffer.from(data.padEnd(size, '.')).toString('base64'), () => { got.done++; }, taken);
  const ack = (frame = made.sent, age = 0) => made.ack({ frame, trip: 0, got: got.sent.filter(each => each.number <= frame).map(each => [each.number, age]) });
  const seen = () => got.sent.map(each => each.jpeg.toString().replace(/\.+$/, ''));
  const wait = async ms => { t.mock.timers.tick(ms); await tick(3); };
  // 开始看，到清晰图收到为止：发过「现成的」与头一张清晰图。
  const start = async () => { made.show(); come('现成的', 10_000); ack(); await wait(0); ack(); };
  return { made, got, come, ack, seen, wait, start };
}

test('线路送不动就不再发，只留最新一张；收到了发的是最新的', async t => {
  const { made, got, come, ack, seen, wait } = screen(t);
  made.show();
  come('现成的');
  // 还不知道线路快慢：一张没到，不发下一张。
  made.input(1)();
  for (let i = 0; i < 20; i++) { come(); await wait(16); }
  assert.deepEqual([got.sent[0].number, got.sent[0].still, seen()], [1, true, ['现成的']]);
  assert.equal(got.done, 20, '压着没发的那一帧还没向 Chrome 确认');
  ack();
  assert.equal(seen().at(-1), 'f20');
  assert.equal(got.done, 21);
});

test('大帧等着时来了小帧：只发小的，旧的那张不再发；操作标记与给 Chrome 的确认一起移交', async t => {
  const { made, got, come, ack, seen, start, wait } = screen(t);
  await start();
  // 送 100 KB 用 100 毫秒：每毫秒 1 KB。
  made.input(1)();
  come('量', 100_000);
  const { number } = got.sent.at(-1);
  await wait(100);
  made.ack({ frame: number, got: [[number, 0]], trip: 0 });
  come('在途', 30_000);
  made.input(2)();
  come('大', 45_000);
  assert.equal(seen().at(-1), '在途');
  const done = got.done;
  await wait(12);
  come('小', 5000);
  assert.deepEqual([seen().at(-1), got.sent.at(-1).first, got.sent.at(-1).input, got.done - done], ['小', 2, 2, 2]);
  ack();
  await wait(100);
  assert.equal(seen().includes('大'), false);
  assert.deepEqual(seen().slice(-2), ['在途', '小']);
});

test('刚开始看的那张清晰图：截的时候又给过更新的帧，就不拿它盖回去，停下来再补', async t => {
  const { made, got, come, ack, seen, wait } = screen(t);
  made.show();
  come('现成的');
  ack();
  t.mock.timers.tick(5);
  // 头一下当作单独的变化，接着换到运动的画质。
  for (const name of ['网页自己动', '还在动', '更新的']) come(name);
  await tick(3);
  assert.deepEqual(seen(), ['现成的', '更新的']);
  ack();
  await wait(300);
  assert.deepEqual([got.sent.at(-1).still, got.sent.at(-1).scale], [true, 'full']);
});

test('还没单独量到往返：不拿一帧的耗时算线路快慢，一次只放一份；量到了才放满管道', () => {
  // 来回 100 毫秒、10 Mb/s；头一张 500 KB 送 400 毫秒。
  const pace = new Pace(), rate = 1250;
  pace.sent(1, 500_000, 0);
  pace.got([[1, 0]], 500);
  assert.deepEqual([pace.rate, pace.wait(200_000, 500)], [null, 0], '路上没有东西总能发');
  pace.sent(2, 30_000, 500);
  assert.equal(pace.wait(1, 500), Infinity);
  pace.trips(100, 624);
  assert.equal(pace.rate, rate, '先前那张这时才算');
  pace.got([[2, 0]], 624);
  for (let i = 0; i < 30; i++) { pace.sent(3 + i, 30_000, 700 + i * 24); pace.got([[3 + i, 0]], 700 + i * 24 + 124); }
  pace.sent(99, 30_000, 2000);
  assert.equal(pace.wait(rate * 130 - 30_000, 2000), 4, '前面那张 24 毫秒送完，剩 20 毫秒时接上');
  assert.equal(pace.wait(rate * 160 - 30_000, 2000), Infinity, '超出在途上限，要等回执');
});

test('页面久久不确认：不再确认 Chrome 的帧，回来时一起补上', async t => {
  const { made, got, come, ack, seen, wait } = screen(t);
  made.show();
  come();
  for (let i = 0; i < 80; i++) { made.input(i + 1)(); come(); await wait(16); }
  const before = got.done;
  come(); come();
  assert.equal(got.done, before);
  ack();
  assert.equal(got.done, 83);
  assert.equal(seen().at(-1), 'f83');
});

test('停下来 300 毫秒补一张清晰图；光标那样单独的变化只给清晰图，至多一秒一张', async t => {
  const { made, got, come, ack, start, wait } = screen(t);
  await start();
  await wait(2000);
  made.input(1)();
  come();
  assert.equal(got.sent.at(-1).still, false);
  ack();
  const { shots } = got;
  await wait(299);
  assert.equal(got.shots, shots);
  await wait(1);
  assert.deepEqual([got.sent.at(-1).still, got.sent.at(-1).scale], [true, 'full']);
  ack();
  come('f1');
  await wait(1000);
  assert.equal(got.shots, shots + 1, '同一幅画面不算变化');
  const count = got.sent.length;
  for (let i = 0; i < 8; i++) { come(); await wait(500); ack(); }
  assert.ok(got.sent.slice(count).every(each => each.still));
  assert.ok(got.shots - shots - 1 <= 5, `4 秒里 ${got.shots - shots - 1} 张`);
  made.hide();
  come();
  await wait(1000);
  assert.equal(got.stops, 1);
});

test('正截着清晰图时又有操作：那张作废，停下来再补', async t => {
  const { made, got, come, ack, start, wait } = screen(t);
  await start();
  await wait(2000);
  made.input(1)();
  come();
  ack();
  const { shots } = got;
  t.mock.timers.tick(300);
  made.input(2)();
  await tick(3);
  assert.deepEqual([got.shots, got.sent.at(-1).still], [shots + 1, false]);
  await wait(300);
  assert.equal(got.sent.at(-1).still, true);
});

test('清晰图给过以后又有操作：画面没变就不再传一遍；变了而 Chrome 没出新帧，照样补上', async t => {
  const { made, got, ack, start, wait } = screen(t);
  got.page = '原来的';
  await start();
  await wait(2000);
  const count = got.sent.length;
  for (let i = 1; i < 60; i++) { made.input(i)(); await wait(16); }
  await wait(1000);
  assert.equal(got.sent.length, count);
  made.input(60)();
  got.page = '点开了';
  await wait(300);
  assert.deepEqual([got.sent.length, got.sent.at(-1).jpeg.toString().slice(0, 3), got.sent.at(-1).still], [count + 1, '点开了', true]);
});

test('操作见效的第一帧带上它的序号与出图用时；做完很久才来的、清晰图不带；被顶掉的由顶替的交代', async t => {
  const { made, got, come, ack, start, wait } = screen(t);
  await start();
  await wait(2000);
  const from = got.sent.length, done = made.input(1);
  await wait(30);
  done();
  await wait(10);
  // 做完以后才到，却是做完以前拍的：还不是它的画面。
  come('旧的', 0, Date.now() - 11);
  come(); come(); ack();
  assert.deepEqual(got.sent.slice(from).map(each => [each.first, each.input, each.browser]), [[0, 0, 0], [1, 1, 40], [0, 0, 0]]);
  made.input(2)();
  await wait(500);
  come();
  await wait(20);
  come(); ack();
  assert.ok(got.sent.slice(from + 3).every(each => !each.input));
  // 线路堵着：带序号的那帧没发就被顶掉。
  come('大', 6000);
  made.input(3)();
  await wait(5);
  come();
  made.input(4)();
  await wait(5);
  come();
  ack();
  assert.deepEqual([got.sent.at(-1).first, got.sent.at(-1).input, got.sent.at(-1).browser], [3, 4, 5]);
  // 点出弹窗，人过了一会儿才答：不量。
  const answered = made.input(5);
  await wait(9000);
  made.show();
  answered();
  come(); come();
  await wait(0);
  ack();
  assert.notEqual(got.sent.at(-1).input, 5);
});

// 一条线路：每毫秒过 `rate` 字节、来回 `trip`；页面 `draw` 毫秒画一帧，同时一个回执在途。Chrome 每 16 毫秒一帧，1 倍 q60 时 `page` 字节。
// `shared`：回执和画面挤在同一条管道里，前面排着多少它也等多少。
async function line(t, { trip, rate, draw = 5, shared = false, mode, settle = 400, full = 730_000, page = 175_000 }) {
  const env = screen(t, mode, { full }), { made, got, come, wait } = env, self = { ...env, rate, trip, page, lags: [], flying: [] };
  let clock = 0, wire = 0, taken = 0, casts = 0, serial = 0, telling = null, told = 0, drawn = 0, measured;
  const road = [], report = [];
  // Chrome 按现在的画质给一张；`look` 是网页现在的样子，没写就每次都不一样。
  self.give = name => { const { cost } = LEVELS.find(each => each.quality === got.casts.at(-1).quality && each.scale === got.casts.at(-1).scale) ?? { cost: 1.3 }; come(name, Math.round(self.page * cost)); };
  self.step = async (moving = true) => {
    clock++;
    // 重开画面流，Chrome 马上给一张现在的。
    const opened = got.casts.length !== casts;
    casts = got.casts.length;
    if (moving && clock % 16 === 0) made.input(++serial)();
    if (opened || (moving && clock % 16 === 0)) self.give(self.look ?? `m${clock}|`);
    for (; taken < got.sent.length; taken++) {
      const image = got.sent[taken];
      wire = Math.max(wire, clock) + image.jpeg.length / self.rate;
      road.push({ image, came: wire + self.trip / 2 });
      self.flying.push(wire - clock);
    }
    while (road.length && road[0].came <= clock) { const { image, came } = road.shift(); report.push([image.number, came]); drawn = image.number; self.lags.push([clock, clock + draw - Number(image.jpeg.toString('latin1', 1, 12).split('|')[0]), image.still]); }
    // 往返由上一个回执量出来，所以头一个不带。
    if (telling && telling.at <= clock) { made.ack(telling.body); told = telling.body.frame; telling = null; measured = trip + (shared ? Math.max(0, wire - clock) : 0); }
    if (!telling && drawn > told) telling = { at: clock + self.trip / 2, body: { frame: drawn, trip: measured, got: report.splice(0).map(([number, came]) => [number, clock - came]) } };
    await wait(1);
  };
  self.run = async (ms, moving) => { for (let i = 0; i < ms; i++) await self.step(moving); };
  // 最近 `ms` 毫秒每秒几帧，与中间那帧从出来到画出多久。
  self.lately = ms => { const lags = self.lags.filter(([at, , still]) => at > clock - ms && !still).map(each => each[1]).sort((a, b) => a - b); return { fps: lags.length / ms * 1000, lag: lags[lags.length >> 1] }; };
  made.show();
  await self.run(settle, false);
  return self;
}

test('快的线路不卡在几帧：往返 1 与 100 毫秒都给满', async t => {
  for (const trip of [2, 100]) await t.test(`${trip} 毫秒`, async t => {
    const road = await line(t, { trip, rate: 50_000 });
    await road.run(1500);
    const { fps, lag } = road.lately(1000);
    assert.ok(fps > 55 && lag < trip / 2 + 20, `${fps} 帧，${lag} 毫秒`);
  });
});

test('慢的线路不越积越多：先降清晰度，保持约 30 帧，多排的不超过约 50 毫秒', async t => {
  for (const [trip, megabits, shared] of [[2, 25], [100, 10], [20, 10, true]]) await t.test(`${trip} 毫秒、${megabits} Mb/s${shared ? '，回执也在里面排队' : ''}`, async t => {
    const road = await line(t, { trip, rate: megabits * 125, shared });
    await road.run(shared ? 12_000 : 2000);
    road.flying.length = 0;
    await road.run(3000);
    const { fps, lag } = road.lately(3000), queued = road.flying.sort((a, b) => a - b)[Math.floor(road.flying.length * 0.95)];
    assert.ok(fps >= 28, `${fps} 帧`);
    // 自己送完也算在里面，所以比 50 多一点。
    assert.ok(queued <= 70 && lag <= trip / 2 + 100, `排了 ${queued} 毫秒，到画面 ${lag} 毫秒`);
    assert.ok(road.got.casts.at(-1).scale < 1);
  });
});

test('刚连上的几秒：头一个回执不带往返，也不突然放出去一堆', async t => {
  const road = await line(t, { trip: 100, rate: 10 * 125 });
  // 等第一张（全尺寸的）送完，从那以后每一帧排多久。
  while (!road.lags.length) await road.step(false);
  road.flying.length = 0;
  await road.run(3000);
  assert.ok(road.flying.length > 30 && Math.max(...road.flying) <= 200, `${road.flying.length} 帧，最多排了 ${Math.max(...road.flying)} 毫秒`);
});

test('线路变慢、变快，几秒内跟上', async t => {
  const road = await line(t, { trip: 20, rate: 50_000 });
  await road.run(1500);
  assert.equal(road.got.casts.at(-1).scale, 1);
  road.rate = 25 * 125;
  await road.run(2500);
  road.flying.length = 0;
  await road.run(1000);
  assert.ok(Math.max(...road.flying) <= 90 && road.lately(1000).fps >= 28, `${Math.max(...road.flying)} ${road.lately(1000).fps}`);
  assert.ok(road.got.casts.at(-1).scale < 1);
  road.rate = 50_000;
  await road.run(5000);
  assert.equal(road.got.casts.at(-1).scale, 1);
  assert.ok(road.lately(1000).fps > 55);
});

test('线路慢时停下来：先给一张小的，接着给全尺寸的；又动起来用回运动的画质', async t => {
  const road = await line(t, { trip: 20, rate: 10 * 125 }), { got } = road;
  await road.run(2000);
  const from = got.sent.length;
  await road.run(1500, false);
  assert.deepEqual(got.sent.slice(from).filter(each => each.still && !each.more).map(each => each.scale), [1, 'full']);
  await road.run(100);
  assert.ok(!got.sent.at(-1).still && got.sent.at(-1).scale < 1);
});

test('动着的画面：一帧自己就占线太久的，换更省的一档；中等的线路不到最糊的那档', async t => {
  // 175 KB 的网页：最省的旧档 35 KB，每秒 300 KB 的线路上要 117 毫秒，每秒 100 KB 的要 350 毫秒。
  for (const [rate, scale] of [[300, 0.5], [100, 0.25]]) await t.test(`每秒 ${rate} KB`, async t => {
    const road = await line(t, { trip: 200, rate });
    await road.run(2000);
    const from = road.got.sent.length;
    await road.run(3000);
    const { length, 0: { jpeg } } = road.got.sent.slice(from);
    assert.deepEqual([...new Set(road.got.sent.slice(from).map(each => each.scale))], [scale]);
    assert.ok(length > 10 && jpeg.length / rate <= 120, `${length} 帧，一帧占 ${jpeg.length / rate} 毫秒`);
  });
});

test('停着时点开了大画面：超出占线预算的那一帧不发，马上换省的', async t => {
  const road = await line(t, { trip: 200, rate: 300 });
  await road.run(2000);
  await road.run(5000, false);
  const from = road.got.sent.length;
  road.page = 300_000;
  await road.run(200);
  const takes = road.got.sent.slice(from).map(each => each.jpeg.length / 300);
  assert.ok(takes.length && Math.max(...takes) <= 130, `${takes.length} 帧，一帧最多占 ${Math.max(...takes)} 毫秒`);
});

test('动着的画面发了就发完：再慢也一帧一帧整张到，不半途丢', async t => {
  const road = await line(t, { trip: 500, rate: 20 }), from = road.got.sent.length;
  await road.run(8000);
  const moving = road.got.sent.slice(from).filter(each => !each.still);
  assert.ok(moving.length >= 5 && moving.every(each => !each.rest && !each.more && each.jpeg.length >= 10_000), `${moving.length} 帧`);
});

test('清晰图一段段发：每段占线不超过预算，路上不多排，合起来是完整的一张；手动选的画质也一样', async t => {
  for (const mode of ['auto', 'smooth', 'sharp']) await t.test(mode, async t => {
    const road = await line(t, { trip: 300, rate: 100, mode, full: 200_000 }), { sent } = road.got;
    await road.run(500);
    const from = sent.length, clear = () => sent.findIndex((each, i) => i >= from && each.still && !each.more && each.scale === 'full');
    while (clear() < 0) { if (!sent.at(-1).rest) road.flying.length = 0; await road.step(false); }
    const last = clear(), whole = sent.slice(sent.findLastIndex((each, i) => i <= last && !each.rest), last + 1);
    assert.ok(whole.length > 10 && whole.every(each => each.still && each.jpeg.length / 100 <= 100), `${whole.length} 段，最长 ${Math.max(...whole.map(each => each.jpeg.length)) / 100} 毫秒`);
    assert.ok(road.flying.length && Math.max(...road.flying) <= 150, `排了 ${Math.max(...road.flying)} 毫秒`);
    const image = Buffer.concat(whole.map(each => each.jpeg));
    assert.deepEqual([image.length, image.subarray(0, 5).toString()], [200_000, 'still']);
  });
});

test('清晰图发到一半来了操作：剩下的不发，操作的画面先到；停下来从头给新的', async t => {
  const road = await line(t, { trip: 300, rate: 100 }), { got, made } = road;
  await road.run(1000);
  while (!(got.sent.at(-1).scale === 'full' && got.sent.at(-1).rest)) await road.step(false);
  const at = got.sent.length;
  made.input(9000)();
  // 够再发两段的时间。
  await road.run(120, false);
  assert.equal(got.sent.length, at);
  road.come('点开了', 5000);
  await road.run(100, false);
  assert.deepEqual([got.sent[at].input, got.sent[at].still], [9000, false]);
  while (got.sent.at(-1).scale !== 'full') await road.step(false);
  assert.equal(got.sent.at(-1).rest, false);
});

test('清晰图发到一半只是挪了鼠标、画面没变：停下来接着发剩下的', async t => {
  const road = await line(t, { trip: 300, rate: 100 }), { got, made } = road;
  got.page = '没变的';
  await road.run(1000);
  while (!(got.sent.at(-1).scale === 'full' && got.sent.at(-1).rest)) await road.step(false);
  const at = got.sent.length;
  made.input(9000)();
  while (got.sent.length === at) await road.step(false);
  assert.deepEqual([got.sent[at].rest, got.sent[at].scale], [true, 'full']);
});

test('停下来补的图发到一半换了网页：旧的不再发，只来一张静止的新画面也补到全尺寸', async t => {
  for (const scale of [1, 'full']) await t.test(`${scale}`, async t => {
    const road = await line(t, { trip: 300, rate: 100 }), { got, made } = road;
    got.page = '旧网页';
    await road.run(1000);
    while (!(got.sent.at(-1).scale === scale && got.sent.at(-1).more)) await road.step(false);
    const at = got.sent.length;
    made.turn();
    got.page = '新网页';
    // 新网页过一会儿才画出来，这中间也不发旧的。
    await road.run(200, false);
    assert.equal(got.sent.length, at);
    road.come('新来的一帧', 5000);
    await road.run(12_000, false);
    const after = got.sent.slice(at);
    assert.equal(after[0].rest, false);
    assert.ok(after.every(each => !each.jpeg.toString().startsWith('旧网页')));
    assert.deepEqual(after.filter(each => each.still && !each.more).map(each => each.scale), [1, 'full'], '先给一张小的');
    assert.ok(after.findLast(each => !each.rest).jpeg.toString().startsWith('新网页'));
  });
});

test('1 倍图发到一半来了操作，画面变了一下就不再有新帧：旧的不再发，新画面补到全尺寸', async t => {
  const road = await line(t, { trip: 300, rate: 100 }), { got, made } = road;
  got.page = '原来的';
  await road.run(1000);
  while (!(got.sent.at(-1).scale === 1 && got.sent.at(-1).more)) await road.step(false);
  const at = got.sent.length;
  made.input(9000)();
  got.page = '点开了';
  road.come('点开了', 5000);
  // 换回运动的画质时，Chrome 没有再给一张。
  made.frame = (_data, done) => done();
  await road.run(100, false);
  delete made.frame;
  road.look = '点开了';
  await road.run(12_000, false);
  const after = got.sent.slice(at);
  assert.equal(after[0].rest, false);
  assert.deepEqual([after.at(-1).scale, after.at(-1).more], ['full', false]);
  assert.ok(after.findLast(each => !each.rest).jpeg.toString().startsWith('点开了'));
});

test('刚点过，画面就算变回清晰图之前的样子，也先给这一帧、带上操作序号；清晰图剩下的不再发', async t => {
  const road = await line(t, { trip: 300, rate: 100 }), { got, made } = road;
  await road.run(1000);
  road.look = '甲';
  got.page = '乙';
  while (!(got.sent.at(-1).scale === 'full' && got.sent.at(-1).more)) await road.step(false);
  road.give('丙');
  await road.run(100, false);
  const at = got.sent.length;
  made.input(9000)();
  got.page = '甲';
  road.give('甲');
  await road.run(12_000, false);
  const after = got.sent.slice(at);
  assert.deepEqual([after[0].input, after[0].still, after[0].rest, after[0].jpeg.toString().slice(0, 1)], [9000, false, false, '甲']);
  assert.deepEqual([after.at(-1).scale, after.at(-1).more], ['full', false]);
  assert.ok(after.filter(each => !each.rest).every(each => each.jpeg.toString().startsWith('甲')));
});

test('清晰图发到一半网页自己变了一下：剩下的不发，给新的', async t => {
  const road = await line(t, { trip: 300, rate: 100 }), { got } = road;
  got.page = '原来的';
  await road.run(1000);
  while (!(got.sent.at(-1).scale === 'full' && got.sent.at(-1).rest)) await road.step(false);
  const at = got.sent.length;
  got.page = '变了的';
  road.come('变了一下', 5000);
  await road.run(12_000, false);
  const after = got.sent.slice(at);
  assert.equal(after[0].rest, false);
  assert.deepEqual([after.at(-1).scale, after.at(-1).more], ['full', false]);
  assert.ok(after.findLast(each => !each.rest).jpeg.toString().startsWith('变了的'));
});

test('光标一直在闪、清晰图要发好几秒：变回原样时接着发，照样发得完，之后不再变糊', async t => {
  const road = await line(t, { trip: 300, rate: 100 }), { got } = road, show = look => { got.page = road.look = look; };
  await road.run(1000);
  show('有光标');
  while (!(got.sent.at(-1).scale === 'full')) await road.step(false);
  const at = got.sent.length;
  for (let i = 0; i < 40; i++) { await road.run(500, false); show(i % 2 ? '有光标' : '没光标'); road.give(road.look); }
  const clear = got.sent.findIndex((each, i) => i >= at && each.scale === 'full' && !each.more);
  assert.ok(clear > 0 && got.sent.slice(clear).every(each => each.scale === 'full'));
});

test('专为带上往返的那次回执没送到：重试时还带着，静止的网页照样补到全尺寸', async t => {
  const { made, got, come, wait } = screen(t), told = [];
  let taken = 0;
  const receipts = new Receipts({ gone() {}, clock: () => Date.now(), async send(receipt) {
    told.push(receipt.trip);
    await new Promise(resolve => setTimeout(resolve, 30));
    if (told.length === 2) throw new TypeError('Failed to fetch');
    made.ack(receipt);
  } });
  receipts.start();
  made.show();
  come('现成的', 10_000);
  for (let i = 0; i < 100; i++) { for (; taken < got.sent.length; taken++) { receipts.got(got.sent[taken].number, Date.now()); receipts.done(got.sent[taken].number); } await wait(10); }
  assert.deepEqual(told.slice(0, 3), [undefined, 30, 30]);
  assert.deepEqual([got.sent.at(-1).scale, got.sent.at(-1).more], ['full', false]);
});

test('极慢的线路：停下来不再操作，最后给到全尺寸', async t => {
  const road = await line(t, { trip: 600, rate: 5, page: 40_000, full: 60_000 });
  await road.run(2000);
  await road.run(30_000, false);
  assert.deepEqual([road.got.sent.at(-1).scale, road.got.sent.at(-1).more], ['full', false]);
});

test('刚连上：从小的开始，知道线路快慢后一步到合适的档', async t => {
  for (const [name, options, level] of [['快', { trip: 2, rate: 50_000 }, LEVELS[1]], ['慢', { trip: 200, rate: 300 }, LEVELS[5]]]) await t.test(name, async t => {
    const road = await line(t, { ...options, settle: 0 }), { got } = road;
    await road.run(1500);
    assert.ok(got.sent[0].jpeg.length <= 20_000, `头一张 ${got.sent[0].jpeg.length} 字节`);
    const used = got.sent.filter(each => !each.still).map(each => LEVELS.findIndex(({ quality, scale }) => quality === each.quality && scale === each.scale));
    assert.deepEqual([...new Set(used)], [6, LEVELS.indexOf(level)], '头几张省的，接着就是它');
  });
});

test('固定画质不跟着线路变', async t => {
  const road = await line(t, { trip: 2, rate: 10 * 125 });
  road.made.quality('sharp');
  const { length } = road.got.casts;
  await road.run(1500);
  assert.equal(road.got.casts.length, length);
  assert.equal(road.got.casts.at(-1).scale, 'full');
});

// —— 选哪个浏览器 ——
// 名字里带 lingering 的留下一个辅助进程，等测试写了 `log.go`（或目录删了）才退。
const FAKE = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.RB_LOG, process.argv.slice(1).join(' ') + '\\n');
if (process.argv[1].includes('nosandbox')) { console.error('FATAL: No usable sandbox!'); process.exit(1); }
const { Socket } = await import('node:net');
if (process.argv[1].includes('lingering')) (await import('node:child_process')).spawn('sh', ['-c', 'while [ -e "$RB_LOG" ] && [ ! -e "$RB_LOG.go" ]; do sleep 0.02; done'], { stdio: 'ignore' }).unref();
const out = new Socket({ fd: 4 });
let rest = '';
new Socket({ fd: 3 }).setEncoding('utf8').on('data', chunk => {
  rest += chunk;
  for (let end; (end = rest.indexOf('\\0')) !== -1; rest = rest.slice(end + 1)) {
    const { id, method } = JSON.parse(rest.slice(0, end));
    out.write(JSON.stringify({ id, result: { product: 'Fake/1', zone: process.env.TZ } }) + '\\0', () => { if (method === 'Browser.close') process.exit(0); });
  }
}).on('end', () => process.exit(0));
`;
function launching(t, names, settings = { path: '', memory: 0 }, systemd = null) {
  const dir = mkdtempSync(join(tmpdir(), 'remote-browser-test-')), log = join(dir, 'log'), state = join(dir, 'state');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(state);
  writeFileSync(log, '');
  const children = [], files = names.map(name => { const file = join(dir, `${name}.mjs`); writeFileSync(file, FAKE); chmodSync(file, 0o755); return file; });
  const coda = { plugin: { state }, async spawn(command, args, { env }) {
    if (command === 'systemctl' || (command === 'systemd-run' && !systemd)) throw new Error(`没有 ${command}`);
    if (command === 'systemd-run') {
      const end = args.indexOf('--') + 1;
      systemd.asked.push(args.slice(0, end).join(' '));
      [command, ...args] = systemd.works ? args.slice(end) : ['false'];
    }
    const child = spawn(command, args, { env: { ...process.env, ...env, RB_LOG: log }, stdio: 'pipe', detached: true });
    children.push(child);
    return { pid: child.pid, stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: signal => child.kill(signal), exited: new Promise(resolve => child.once('close', code => resolve({ code }))) };
  } };
  return { dir, log, state, files, children, launcher: new Launcher(coda, () => settings, { candidates: files, home: dir }), runs: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) };
}

test('候选里挑带沙箱真能启动的，结果按路径与改动时间记住', async t => {
  const { launcher, files, runs, state } = launching(t, ['nosandbox', 'good', 'other']);
  await launcher.check();
  assert.equal(runs().length, 2);
  await launcher.check();
  assert.equal(runs().length, 2, '记住了，不再试');
  utimesSync(files[1], 1, 1);
  await launcher.check();
  assert.equal(runs().length, 3, '换了文件才重试');
  const chrome = await launcher.open({ scale: 2 });
  await chrome.close();
  assert.equal(runs().length, 4);
  const args = runs().at(-1);
  assert.ok(args.startsWith(files[1]) && args.includes(`--user-data-dir=${join(state, 'profile')} `) && args.includes('--force-device-scale-factor=2'));
  assert.ok(runs().every(each => !each.includes('--no-sandbox')));
  assert.equal(statSync(join(state, 'profile')).mode & 0o777, 0o700);
  launcher.wipe('');
  assert.throws(() => statSync(join(state, 'profile')));
});

test('资料目录按人分：机主沿用原来的，好友各一份；清除只删这个人的，snap 版的也算', async t => {
  const { dir, state, launcher, runs } = launching(t, ['good']), profile = person => join(state, person ? `profile-${person}` : 'profile');
  const snap = person => join(dir, 'snap/chromium/common', person ? `coda-remote-browser-${person}` : 'coda-remote-browser');
  for (const person of ['', 'aa', 'bb']) {
    await (await launcher.open({ person, scale: 1 })).close();
    assert.ok(runs().at(-1).includes(`--user-data-dir=${profile(person)} `));
    assert.equal(statSync(profile(person)).mode & 0o777, 0o700);
    mkdirSync(snap(person), { recursive: true });
  }
  const left = () => [profile, snap].flatMap(where => ['', 'aa', 'bb'].filter(person => existsSync(where(person))));
  launcher.wipe('aa');
  assert.deepEqual(left(), ['', 'bb', '', 'bb']);
  launcher.wipe('');
  assert.deepEqual(left(), ['bb', 'bb']);
});

// 主进程退了、受控端也知道了。
const quit = async (chrome, child) => {
  const closed = once(child, 'close');
  await chrome.cdp.send('Browser.close');
  await closed;
  await tick();
};

test('同一时间只有一个浏览器：等前一个退出才开，它留下的辅助进程也算', async t => {
  // 时钟停着，等多久都不会去结束辅助进程。
  t.mock.timers.enable({ apis: ['Date'] });
  const { launcher, log, children } = launching(t, ['lingering']), first = await launcher.open({ scale: 1 }), second = launcher.open({ scale: 1 });
  await quit(first, children[0]);
  assert.equal(process.kill(-children[0].pid, 0), true, '主进程退了，辅助进程还在');
  assert.equal(children.length, 1);
  writeFileSync(`${log}.go`, '');
  await first.close();
  assert.throws(() => process.kill(-children[0].pid, 0), { code: 'ESRCH' });
  await (await second).close();
  assert.equal(children.length, 2);
});

test('进程组杀不掉、或看不了还在不在：不算退出，之后不再开', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const problem = { status: 503, message: '浏览器没有关干净，需要重启插件' };
  for (const probe of [() => true, () => { throw Object.assign(new Error('不让看'), { code: 'EPERM' }); }]) {
    const { launcher, children } = launching(t, ['good']), chrome = await launcher.open({ scale: 1 }), signals = [];
    const kill = t.mock.method(process, 'kill', (pid, signal) => { assert.equal(pid, -children[0].pid); signals.push(signal); return probe(); });
    const waiting = assert.rejects(launcher.open({ scale: 1 }), problem), exited = assert.rejects(chrome.exited, problem);
    await quit(chrome, children[0]);
    assert.ok(!signals.includes('SIGKILL'));
    for (let i = 0; i < 2; i++) { t.mock.timers.tick(5000); await sleep(100); }
    await Promise.all([waiting, exited, assert.rejects(chrome.close(), problem)]);
    assert.ok(signals.includes('SIGKILL'));
    await assert.rejects(launcher.open({ scale: 1 }), problem);
    await assert.rejects(launcher.check(), problem);
    assert.equal(children.length, 1);
    kill.mock.restore();
  }
});

test('自检时没关干净：马上说出来，不看后面记着能用的', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { launcher, files, runs } = launching(t, ['nosandbox', 'good']);
  await launcher.check();
  utimesSync(files[0], 1, 1);
  const kill = t.mock.method(process, 'kill', () => true), refused = assert.rejects(launcher.check(), { status: 503, message: '浏览器没有关干净，需要重启插件' });
  while (!kill.mock.callCount()) await sleep(5);
  for (let i = 0; i < 2; i++) { t.mock.timers.tick(5000); await sleep(100); }
  await refused;
  kill.mock.restore();
  assert.equal(runs().length, 3);
});

test('时区经 TZ 传入，没给就不设；关掉原生提示时，资料目录里别的设置留着', async t => {
  const { launcher, state } = launching(t, ['good']), file = join(state, 'profile/Default/Preferences'), was = process.env.TZ;
  delete process.env.TZ;
  t.after(() => { if (was !== undefined) process.env.TZ = was; });
  mkdirSync(join(state, 'profile/Default'), { recursive: true });
  writeFileSync(file, JSON.stringify({ translate: { recents: ['zh'] }, session: { restore: 1 }, printing: { enabled: true } }));
  for (const zone of ['Asia/Shanghai', undefined]) {
    const chrome = await launcher.open({ scale: 1, zone });
    assert.equal((await chrome.cdp.send('Browser.getVersion')).zone, zone);
    await chrome.close();
  }
  const kept = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([kept.translate, kept.session, kept.printing, kept.credentials_enable_service], [{ recents: ['zh'], enabled: false }, { restore: 1 }, { enabled: false }, false]);
});

test('有显卡的渲染节点才加 WebGL 的参数；只有虚拟显示设备、没有 /dev/dri 的不加', t => {
  const { dir } = launching(t, []), dri = join(dir, 'dri'), gpu = () => windowed(1, dri).filter(arg => /gl|vulkan/i.test(arg));
  assert.deepEqual(gpu(), []);
  mkdirSync(dri);
  writeFileSync(join(dri, 'card0'), '');
  assert.deepEqual(gpu(), []);
  assert.ok(windowed(1, dri).includes('--ozone-platform=headless'));
  writeFileSync(join(dri, 'renderD128'), '');
  assert.deepEqual(gpu(), ['--use-gl=angle', '--use-angle=vulkan', '--enable-features=Vulkan', '--disable-vulkan-surface']);
});

test('限内存：用真要用的命令探一次，成功才套，不成功直接启动并写明', async t => {
  const log = t.mock.method(console, 'error', () => {}), scope = '--user --scope --quiet --collect -p MemoryMax=700M --';
  for (const [works, asked, said] of [[true, [scope, scope], /MemoryMax=700M/], [false, [scope], /没有内存上限/]]) {
    const systemd = { works, asked: [] }, { launcher, runs } = launching(t, ['good'], { path: '', memory: 700 }, systemd);
    await (await launcher.open({ scale: 1 })).close();
    assert.deepEqual([systemd.asked, runs().length], [asked, 1]);
    assert.match(log.mock.calls.at(-1).arguments[0], said);
  }
});

test('都不行时说清原因：没装、沙箱不可用、设置里填的不在；连接时失败过的再试', async t => {
  const { launcher, runs } = launching(t, ['nosandbox']);
  await assert.rejects(launcher.check(), { code: 'browser_unavailable', message: /沙箱不可用/ });
  await assert.rejects(launcher.open({ scale: 1 }), { code: 'browser_unavailable', message: /沙箱不可用/ });
  assert.equal(runs().length, 2);
  await assert.rejects(launching(t, []).launcher.check(), /没有装 Chrome/);
  await assert.rejects(launching(t, ['good'], { path: '/nowhere/chrome', memory: 0 }).launcher.open({ scale: 1 }), /不存在：\/nowhere\/chrome/);
});

test('内存上限、snap 版、异常退出留下的锁', t => {
  const GB = 1024 ** 3;
  assert.deepEqual([memoryLimit(0, GB), memoryLimit(0, 4 * GB), memoryLimit(0, 64 * GB), memoryLimit(300, GB), memoryLimit(9000, GB)], [600, 1843, 4096, 600, 9000]);
  const { dir } = launching(t, []), profile = join(dir, 'profile');
  writeFileSync(join(dir, 'snap'), 'x'.repeat(20_000));
  symlinkSync(join(dir, 'snap'), join(dir, 'chromium'));
  writeFileSync(join(dir, 'chromium-browser'), '#!/bin/sh\nexec /snap/bin/chromium "$@"\n');
  writeFileSync(join(dir, 'google-chrome'), '#!/bin/bash\nexec "$HERE/chrome" "$@"\n');
  assert.deepEqual(['chromium', 'chromium-browser', 'google-chrome'].map(name => isSnap(join(dir, name))), [true, true, false]);
  mkdirSync(profile);
  for (const owner of [`${hostname()}-999999`, 'old-host-1']) {
    symlinkSync(owner, join(profile, 'SingletonLock'));
    prepare(profile);
    assert.throws(() => readFileSync(join(profile, 'SingletonLock')), { code: 'ENOENT' });
    symlinkSync(owner, join(profile, 'SingletonLock'));
    rmSync(join(profile, 'SingletonLock'));
  }
});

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
import { tick } from './fake.mjs';

test('消息编解码：任意切开都读得回来', () => {
  const bytes = Buffer.concat([heartbeat(), event({ type: 'page', title: '标题' }), frame({ number: 70_000, still: true, first: 70_000, input: 70_001, browser: 99_999, quality: 85, scale: 'full', jpeg: Buffer.from([255, 216, 0]) })]);
  assert.deepEqual([...bytes.subarray(0, 6)], [0, 0, 0, 0, 0, 1]);
  for (const step of [1, 3, bytes.length]) {
    const take = decoder(), read = [];
    for (let at = 0; at < bytes.length; at += step) read.push(...take(bytes.subarray(at, at + step)));
    assert.deepEqual(read, [{ type: 0 }, { type: 1, event: { type: 'page', title: '标题' } }, { type: 2, number: 70_000, still: true, first: 70_000, input: 70_001, jpeg: Buffer.from([255, 216, 0]) }]);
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
  const got = { sent: [], casts: [], stops: 0, shots: 0, done: 0 };
  const made = new Screen({ start: options => got.casts.push(options), stop: () => { got.stops++; }, shot: async () => { got.shots++; return Buffer.from(`still${got.shots}`.padEnd(full, '.')); } }, image => got.sent.push(image));
  made.mode = mode;
  let serial = 0;
  const come = (data = `f${++serial}`, size = 0, taken = Date.now()) => made.frame(Buffer.from(data.padEnd(size, '.')).toString('base64'), () => { got.done++; }, taken);
  const ack = (frame = made.sent, age = 0) => made.ack({ frame, got: got.sent.filter(each => each.number <= frame).map(each => [each.number, age]) });
  const seen = () => got.sent.map(each => each.jpeg.toString().replace(/\.+$/, ''));
  return { made, got, come, ack, seen, wait: async ms => { t.mock.timers.tick(ms); await tick(3); } };
}

test('线路送不动就不再发，只留最新一张；收到了发的是最新的', async t => {
  const { made, got, come, ack, seen, wait } = screen(t);
  made.show();
  await wait(0);
  assert.deepEqual([got.sent[0].number, got.sent[0].still, seen()], [1, true, ['still1']]);
  // 还不知道线路快慢：一张没到，不发下一张。
  made.input(1)();
  for (let i = 0; i < 20; i++) { come(); await wait(16); }
  assert.deepEqual(seen(), ['still1']);
  assert.equal(got.done, 19, '压着没发的那一帧还没向 Chrome 确认');
  ack();
  assert.equal(seen().at(-1), 'f20');
  assert.equal(got.done, 20);
});

test('大帧等着时来了小帧：只发小的，旧的那张不再发；操作标记与给 Chrome 的确认一起移交', async t => {
  const { made, got, come, ack, seen, wait } = screen(t);
  made.show();
  await wait(0);
  ack();
  // 送 100 KB 用 100 毫秒：每毫秒 1 KB，除往返外至多排 50 KB。
  made.input(1)();
  come('量', 100_000);
  await wait(100);
  made.ack({ frame: 2, got: [[2, 0]], trip: 0 });
  come('在途', 25_000);
  made.input(2)();
  come('大', 45_000);
  assert.equal(seen().at(-1), '在途');
  const done = got.done;
  come('小', 5000);
  assert.deepEqual([seen().at(-1), got.sent.at(-1).first, got.sent.at(-1).input, got.done - done], ['小', 2, 2, 2]);
  ack();
  await wait(100);
  assert.equal(seen().includes('大'), false);
  assert.deepEqual(seen().slice(-2), ['在途', '小']);
});

test('刚开始看的那张清晰图：截的时候又给过更新的帧，就不拿它盖回去，停下来再补', async t => {
  const { made, got, come, seen, wait } = screen(t);
  made.show();
  come('现成的');
  made.ack({ frame: 1, got: [[1, 0]], trip: 0 });
  t.mock.timers.tick(5);
  come('网页自己动');
  come('更新的');
  await tick(3);
  assert.deepEqual(seen(), ['现成的', '更新的']);
  made.ack({ frame: 2, got: [[2, 0]] });
  await wait(300);
  assert.deepEqual([got.sent.at(-1).still, got.sent.at(-1).scale], [true, 'full']);
});

test('还没单独量到往返：不拿一帧的耗时当往返，在途的只放一点；量到了才放满管道', () => {
  // 来回 100 毫秒、10 Mb/s；头一张 500 KB 送 400 毫秒。
  const pace = new Pace(), rate = 1250;
  pace.sent(1, 500_000, 0);
  pace.got(1, 0, 500);
  assert.equal(pace.room(200_000), true, '路上没有东西总能发');
  pace.sent(2, 30_000, 500);
  assert.equal(pace.room(rate * 50 - 30_000 + 1), false);
  pace.got(2, 0, 624);
  pace.trips(100, 624);
  for (let i = 0; i < 30; i++) { pace.sent(3 + i, 30_000, 700 + i * 24); pace.got(3 + i, 0, 700 + i * 24 + 124); }
  pace.sent(99, 30_000, 2000);
  assert.equal(pace.room(rate * 130 - 30_000), true);
  assert.equal(pace.room(rate * 160 - 30_000), false);
});

test('页面久久不确认：不再确认 Chrome 的帧，回来时一起补上', async t => {
  const { made, got, come, ack, seen, wait } = screen(t);
  made.show();
  await wait(0);
  for (let i = 0; i < 80; i++) { made.input(i + 1)(); come(); await wait(16); }
  const before = got.done;
  come(); come();
  assert.equal(got.done, before);
  ack();
  assert.equal(got.done, 82);
  assert.equal(seen().at(-1), 'f82');
});

test('停下来 300 毫秒补一张清晰图；光标那样单独的变化只给清晰图，至多一秒一张', async t => {
  const { made, got, come, ack, wait } = screen(t);
  made.show();
  await wait(0);
  ack();
  await wait(2000);
  made.input(1)();
  come();
  assert.equal(got.sent.at(-1).still, false);
  ack();
  await wait(299);
  assert.equal(got.shots, 1);
  await wait(1);
  assert.deepEqual([got.sent.at(-1).number, got.sent.at(-1).still, got.sent.at(-1).scale], [3, true, 'full']);
  ack();
  come('f1');
  await wait(1000);
  assert.equal(got.shots, 2, '同一幅画面不算变化');
  const count = got.sent.length;
  for (let i = 0; i < 8; i++) { come(); await wait(500); ack(); }
  assert.ok(got.sent.slice(count).every(each => each.still));
  assert.ok(got.shots - 2 <= 5, `4 秒里 ${got.shots - 2} 张`);
  made.hide();
  come();
  await wait(1000);
  assert.equal(got.stops, 1);
});

test('还没发的清晰图：有新操作就作废，停下来再补；只挪鼠标、画面没变的，清晰的还在', async t => {
  const { made, got, come, ack, wait } = screen(t);
  made.show();
  await wait(0);
  ack();
  made.input(1)();
  come();
  ack();
  // 正截着的时候又有操作。
  t.mock.timers.tick(300);
  made.input(2)();
  await tick(3);
  assert.deepEqual([got.shots, got.sent.at(-1).still], [2, false]);
  await wait(300);
  assert.equal(got.sent.at(-1).still, true);
  ack();
  const count = got.sent.length;
  for (let i = 3; i < 60; i++) { made.input(i)(); await wait(16); }
  await wait(1000);
  assert.equal(got.sent.length, count);
});

test('操作见效的第一帧带上它的序号与出图用时；做完很久才来的、清晰图不带；被顶掉的由顶替的交代', async t => {
  const { made, got, come, ack, wait } = screen(t);
  made.show();
  await wait(0);
  ack();
  const done = made.input(1);
  await wait(30);
  done();
  await wait(10);
  // 做完以后才到，却是做完以前拍的：还不是它的画面。
  come('旧的', 0, Date.now() - 11);
  come(); come(); ack();
  assert.deepEqual(got.sent.slice(1).map(each => [each.first, each.input, each.browser]), [[0, 0, 0], [1, 1, 40], [0, 0, 0]]);
  made.input(2)();
  await wait(500);
  come();
  await wait(20);
  come(); ack();
  assert.ok(got.sent.slice(4).every(each => !each.input));
  // 线路堵着：带序号的那帧没发就被顶掉。
  come('大', 5_000_000);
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

// 一条线路：每毫秒过 `rate` 字节、来回 `trip`；页面 `draw` 毫秒画一帧，同时一个回执在途。Chrome 每 16 毫秒一帧，1 倍 q60 时 175 KB。
// `shared`：回执和画面挤在同一条管道里，前面排着多少它也等多少。
async function line(t, { trip, rate, draw = 5, shared = false }) {
  const env = screen(t, 'auto', { full: 730_000 }), { made, got, come, wait } = env, self = { ...env, rate, trip, lags: [], flying: [] };
  let clock = 0, wire = 0, taken = 0, serial = 0, telling = null, told = 0, drawn = 0, measured;
  const road = [], report = [];
  self.step = async (moving = true) => {
    clock++;
    if (moving && clock % 16 === 0) { made.input(++serial)(); const { cost } = LEVELS.find(each => each.quality === got.casts.at(-1).quality && each.scale === got.casts.at(-1).scale) ?? { cost: 1.3 }; come(`m${clock}|`, Math.round(175_000 * cost)); }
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
  await self.run(400, false);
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

test('线路慢时停下来：先要一张小的，停稳了才给全尺寸的；又动起来换回运动的画质', async t => {
  const road = await line(t, { trip: 20, rate: 10 * 125 }), { got } = road;
  await road.run(2000);
  const shots = got.shots, moving = got.casts.at(-1);
  await road.run(400, false);
  assert.deepEqual([got.casts.at(-1).quality, got.casts.at(-1).scale, got.shots], [75, 1, shots]);
  road.come('小的', 200_000);
  assert.deepEqual([got.sent.at(-1).still, got.sent.at(-1).scale], [true, 1]);
  await road.run(1000, false);
  assert.deepEqual([got.shots, got.sent.at(-1).scale], [shots + 1, 'full']);
  await road.run(1000, false);
  road.made.input(9999)();
  road.come('又动了');
  assert.deepEqual(got.casts.at(-1), moving);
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

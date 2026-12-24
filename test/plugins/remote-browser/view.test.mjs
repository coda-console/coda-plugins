// 视图的纯逻辑：消息解码、输入合并、坐标换算、键盘、连接的状态，和构建产物是不是最新。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { event, frame, heartbeat } from '../../../plugins/remote-browser/lib/wire.mjs';
import { build } from '../../../plugins/remote-browser/view/build.mjs';
import { Keyboard, pieces, shortcut } from '../../../plugins/remote-browser/view/src/keys.mjs';
import { ANSWER_WITHIN, delayOf, Link, SILENCE } from '../../../plugins/remote-browser/view/src/link.mjs';
import { ACK_EVERY, Outbox, RETRY } from '../../../plugins/remote-browser/view/src/outbox.mjs';
import { dialogOf, pickable } from '../../../plugins/remote-browser/view/src/panels.mjs';
import { Latest, scaleOf, toPage } from '../../../plugins/remote-browser/view/src/picture.mjs';
import { Mouse, Touch } from '../../../plugins/remote-browser/view/src/pointer.mjs';
import { modeOf, Typing } from '../../../plugins/remote-browser/view/src/typing.mjs';
import { decoder } from '../../../plugins/remote-browser/view/src/wire.mjs';

const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)); };
const timers = (t, ...more) => t.mock.timers.enable({ apis: ['setTimeout', 'Date', ...more], now: 1_000_000 });
const failure = (code, more) => Object.assign(new Error(code), { code, ...more });

test('browser.html 是源码拼出来的那一份', async () => {
  assert.equal(readFileSync(new URL('../../../plugins/remote-browser/view/browser.html', import.meta.url), 'utf8'), await build(), '跑 node plugins/remote-browser/view/build.mjs');
});

test('解码：怎么切都一样', () => {
  const jpeg = Buffer.from(Array.from({ length: 3000 }, (_, i) => i % 256)), bytes = Buffer.concat([heartbeat(), event({ type: 'taken', by: '我的 iPhone' }), frame(70_000, true, jpeg), frame(70_001, false, Buffer.from('x'))]);
  for (const size of [1, 3, 7, 1024, bytes.length]) {
    const take = decoder(), read = [];
    for (let at = 0; at < bytes.length; at += size) read.push(...take(new Uint8Array(bytes.subarray(at, at + size))));
    assert.deepEqual(read.map(each => each.type), [0, 1, 2, 2]);
    assert.equal(read[1].event.by, '我的 iPhone');
    assert.deepEqual([read[2].number, read[2].still, Buffer.compare(Buffer.from(read[2].jpeg), jpeg)], [70_000, true, 0]);
    assert.deepEqual([read[3].number, read[3].still, read[3].jpeg.length], [70_001, false, 1]);
  }
});

// —— 输入合并 ——
function box({ gone = () => {} } = {}) {
  const sent = [], waiting = [];
  const outbox = new Outbox({ send: batch => { sent.push(structuredClone(batch)); return new Promise((resolve, reject) => waiting.push({ resolve, reject })); }, gone, clock: () => Date.now() });
  outbox.start();
  return { outbox, sent, answer: async problem => { const next = waiting.shift(); if (problem) next.reject(problem); else next.resolve(); await settle(); } };
}
const move = x => ({ type: 'mouse', phase: 'move', x, y: 0 }), press = (phase, x = 0) => ({ type: 'mouse', phase, x, y: 0 }), text = value => ({ type: 'text', text: value });

test('输入：同时一批在途；移动只留最后一个，滚轮相加，按下、抬起与字不丢不乱', async t => {
  timers(t);
  const { outbox, sent, answer } = box();
  outbox.push(move(1));
  outbox.push(move(2), move(3), press('down', 3), move(4), move(5), press('up', 5), text('a'), text('b'), { type: 'wheel', x: 1, y: 1, dx: 0, dy: 5 }, { type: 'wheel', x: 2, y: 2, dx: 1, dy: 6 });
  assert.equal(sent.length, 1);
  await answer();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map(each => each.seq), [1, 2]);
  assert.deepEqual(sent[1].events, [move(3), press('down', 3), move(5), press('up', 5), text('a'), text('b'), { type: 'wheel', x: 2, y: 2, dx: 1, dy: 11 }]);
  await answer();
  assert.equal(sent.length, 2);
});

test('输入：按着不同修饰键的移动不合并，手指同理', async t => {
  timers(t);
  const { outbox, sent, answer } = box(), touch = (phase, x) => ({ type: 'touch', phase, points: [{ id: 1, x, y: 0 }] });
  outbox.push(text('先'));
  outbox.push(touch('start', 1), touch('move', 2), touch('move', 3), touch('end', 3), { ...move(1), modifiers: 2 }, move(2));
  await answer();
  assert.deepEqual(sent[1].events, [touch('start', 1), touch('move', 3), touch('end', 3), { ...move(1), modifiers: 2 }, move(2)]);
});

test('确认：跟着输入走，空闲时单独发、不密于每秒约 10 次', async t => {
  timers(t);
  const { outbox, sent, answer } = box();
  outbox.shown(1);
  await answer();
  for (let number = 2; number <= 6; number++) outbox.shown(number);
  assert.equal(sent.length, 1);
  t.mock.timers.tick(ACK_EVERY);
  assert.deepEqual(sent[1], { seq: 2, ack: 6, events: [] });
  await answer();
  outbox.shown(7);
  outbox.push(text('a'));
  assert.deepEqual(sent[2], { seq: 3, ack: 7, events: [text('a')] });
});

test('输入没送到：同一批重发；序号对不上按受控端说的来；连接没了就停', async t => {
  timers(t);
  let gone = 0;
  const { outbox, sent, answer } = box({ gone: () => gone++ });
  outbox.push(text('a'));
  await answer(new TypeError('Failed to fetch'));
  outbox.push(text('b'));
  t.mock.timers.tick(RETRY);
  await settle();
  assert.deepEqual(sent[1], sent[0]);
  await answer(failure('seq_stale', { expected: 2 }));
  assert.deepEqual([sent[2].seq, sent[2].events], [2, [text('b')]]);
  await answer(failure('seq_gap', { expected: 9 }));
  assert.deepEqual([sent[3].seq, sent[3].events], [9, [text('b')]]);
  t.mock.method(console, 'error', () => {});
  await answer(failure('invalid_input'));
  outbox.push(text('c'));
  assert.deepEqual([sent[4].seq, sent[4].events], [9, [text('c')]]);
  await answer(failure('session_gone'));
  assert.equal(gone, 1);
  outbox.push(text('d'));
  assert.equal(sent.length, 5);
  outbox.start();
  outbox.push(text('e'));
  assert.deepEqual([sent[5].seq, sent[5].events], [1, [text('e')]]);
});

test('很长的一批分开发', async t => {
  timers(t);
  const { outbox, sent, answer } = box();
  outbox.push(...Array.from({ length: 1200 }, (_, i) => text(String(i))));
  await answer(); await answer(); await answer();
  assert.deepEqual(sent.map(each => each.events.length), [500, 500, 200]);
});

// —— 画面与坐标 ——
test('解码不堆积：正在解时只留最新一张，坏的跳过', async () => {
  const waiting = [], drawn = [], image = { close() {} };
  const latest = new Latest({ decode: frame => new Promise((resolve, reject) => waiting.push({ frame, resolve: () => resolve(image), reject })), draw: (_, frame) => drawn.push(frame) });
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
  const fetch = async (url, { signal, body } = {}) => {
    const route = url.split('/').at(-1).split('?')[0];
    server.asked.push(route === 'connect' ? JSON.parse(body) : route);
    signal?.throwIfAborted();
    if (route === 'connect') { const answer = server.connect(); return answer.error ? Response.json(answer, { status: answer.status }) : Response.json(answer); }
    if (route === 'act') return server.act(signal);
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

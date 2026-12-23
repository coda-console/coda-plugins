// 空间管家浮窗页面（plugins/space-butler/view/butler.js）里「准备管家目录」的提议交互：在内存里的假宿主上启动页面，
// Coda 给页面的两个模块（gestures、bridge）换成只记录的替身；轻点、长按、拖动直接调页面交出的手势，Esc 走输入框与页面两条按键路径。
// 只看提议的在途锁、各种结果与迟到的回复：rAF 只记下，要画时由测试一帧帧手动推进（place 照单放好并让视口跟上），不真等、不轮询；也不真的发提议（postMessage 只记下来）。
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

const STAND_INS = new Map([
  ['coda-view://lib/v1/gestures.js', 'export function listenGestures(handlers) { globalThis.butlerHost.gestures.push(handlers); }'],
  ['coda-view://lib/v1/bridge.js', 'export class Bridge { constructor() { this.handlers = {}; globalThis.butlerHost.bridge = this; } on(type, fn) { this.handlers[type] = fn; } send(message) { globalThis.butlerHost.sent.push(message); } post(message) { globalThis.butlerHost.sent.push(message); } }'],
]);
registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = STAND_INS.get(specifier);
    return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true } : nextResolve(specifier, context);
  },
});

const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
// 够 butler.js 与 list.js 用的元素：outerHTML 只为页面比对列表内容有没有变。
const element = tag => ({
  tag, hidden: false, disabled: false, value: '', className: '', textContent: '', style: {}, attrs: {}, dataset: {}, listeners: {}, children: [],
  offsetHeight: 40, scrollHeight: 30, classList: { toggle() {} },
  get outerHTML() { return JSON.stringify([this.tag, this.className, this.textContent, this.disabled, this.dataset, this.children.map(c => c.outerHTML)]); },
  getAttribute(key) { return this.attrs[key] ?? null; }, setAttribute(key, value) { this.attrs[key] = String(value); },
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
  append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; },
  focus() {}, setSelectionRange() {},
});
const SCREEN = [{ main: true, frame: { x: 0, y: 0, width: 1440, height: 900 }, visible: { x: 0, y: 25, width: 1440, height: 805 } }];
let loaded = 0;

async function page(t, platform = 'macos') {
  const elements = new Map(), doc = { listeners: {} };
  const log = { gestures: [], sent: [], bridge: null, posted: [], opened: [], frames: [], layouts: [] };
  const opens = [];
  const deferOpen = () => { const call = Promise.withResolvers(); opens.push(call.promise); return call; };
  const coda = {
    platform, screens: async () => SCREEN, on() {}, close() {}, layout: async layout => { log.layouts.push(layout); },
    place: async rect => { if ('width' in rect) Object.assign(globalThis, { innerWidth: rect.width, innerHeight: rect.height }); return { ...rect }; },   // 宿主照单放好，视口随之跟上
    open: async target => { log.opened.push(target); return opens.shift() ?? null; }, postMessage: async message => { log.posted.push(message); return true; },
  };
  const globals = {
    butlerHost: log, window: { coda }, innerWidth: 400, innerHeight: 400, addEventListener() {},
    document: { hidden: false, visibilityState: 'visible', getElementById: id => elements.get(id) ?? elements.set(id, element('div')).get(id), createElement: tag => element(tag),
      addEventListener: (type, fn) => { (doc.listeners[type] ??= []).push(fn); } },
    Image: class { decode() { return new Promise(() => {}); } removeAttribute() {} set src(value) { this.path = value; } },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: fn => log.frames.push(fn),
  };
  const saved = Object.fromEntries(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, globals);
  t.after(() => { for (const [key, d] of Object.entries(saved)) if (d) Object.defineProperty(globalThis, key, d); else delete globalThis[key]; });
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  await import(`../../../plugins/space-butler/view/butler.js?boot=${++loaded}`);
  await flush();
  const $ = id => globals.document.getElementById(id);
  const hands = () => log.gestures[0];
  const shown = () => ($('panel').hidden ? null : $('list').children.map(node => (node.tag === 'button' ? `[${node.textContent}${node.disabled ? '·禁用' : ''}]` : node.textContent)));
  const click = label => { const button = $('list').children.find(node => node.tag === 'button' && node.textContent === label); assert.ok(button, `no ${label}`); $('list').listeners.click[0]({ target: { closest: () => button } }); };
  const escape = () => {                                                       // 两条按键路径：输入框自己的 keydown 与页面的 keydown
    $('text').listeners.keydown[0]({ key: 'Escape', preventDefault() {} });
    for (const fn of doc.listeners.keydown) fn({ key: 'Escape' });
  };
  let located = null;
  const world = (project, extra = {}) => { located = project; log.bridge.handlers.state({ project, pendingCount: 0, threads: [], ...extra }); };
  // 轻点；页面请模块重新定位时（带 request 的 refresh），模块回一份状态，`fresh` 是这时查到的定位，不给就是没变。
  const tap = (fresh = located) => {
    const before = log.sent.length;
    hands().tap();
    const request = log.sent.slice(before).find(message => message.request)?.request;
    if (request) world(fresh, { request });
    return request;
  };
  const prepares = () => log.posted.filter(m => m.type === 'prepareProject');
  const reply = (message, request = prepares().at(-1).request) => log.bridge.handlers.prepared({ type: 'prepared', request, ...message });   // main.mjs 回显这一轮的 request
  const frames = async n => { for (let i = 0; i < n && log.frames.length; i++) { log.frames.shift()(); await flush(); } };   // 至多推进 n 帧，帧循环睡着就停
  return { log, $, hands, tap, shown, click, escape, world, reply, prepares, deferOpen, frames, tick: ms => t.mock.timers.tick(ms) };
}

const READY = { status: 'ready', id: 'old' };
// iPhone 上角色起始是探头的，第一下只弹出来站好。
async function standing(t, platform) {
  const p = await page(t, platform);
  if (platform === 'ios') p.hands().tap();
  return p;
}
for (const platform of ['macos', 'ios']) {
  test(`轻点先重新定位再开（${platform}）：回话前什么都不开，目录资格已变就不开旧目录`, async t => {
    const p = await standing(t, platform);
    p.world(READY);
    p.hands().tap();
    const { request } = p.log.sent.at(-1);
    assert.ok(request, '轻点请模块重新定位');
    assert.deepEqual([p.log.opened, p.shown()], [[], null]);
    p.world({ status: 'missing' }, { request });
    assert.deepEqual([p.log.opened, p.shown()], [[], ['[准备管家目录]']]);
  });

  test(`查不到目录时说原因、可重试（${platform}）：重试查到了就照常打开`, async t => {
    const p = await standing(t, platform);
    p.world(READY);
    p.tap({ status: 'unknown', message: '忙' });
    assert.deepEqual([p.log.opened, p.shown()], [[], ['查不到目录里生效的插件：忙', '[重试]']]);
    p.click('重试');
    p.world({ status: 'ready', id: 'new' }, { request: p.log.sent.findLast(message => message.request).request });
    if (platform === 'ios') assert.deepEqual(p.log.opened, [{ draft: { project: 'new' } }]);
    else assert.deepEqual([p.$('panel').hidden, p.$('text').hidden], [false, false]);
  });
}

test('输入框开着时资格变了：换到对应的面板，打的字留着', async t => {
  const p = await page(t);
  p.world(READY);
  p.tap();
  p.$('text').value = '帮我看看';
  p.world({ status: 'ambiguous', candidates: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }] });
  assert.deepEqual([p.$('text').hidden, p.shown()], [true, ['[]', '[]']]);
  p.world({ status: 'ready', id: 'a' });
  p.tap();
  assert.deepEqual([p.$('text').hidden, p.$('text').value], [false, '帮我看看']);
});

// 打开准备面板并点「准备管家目录」：在途。
async function inFlight(t) {
  const p = await page(t);
  assert.equal(p.log.gestures.length, 1, 'the hands are listened to');
  p.world({ status: 'missing' });
  p.tap();
  assert.deepEqual(p.shown(), ['[准备管家目录]']);
  assert.deepEqual(p.log.sent.at(-1), { type: 'refresh' }, '展开面板时让模块重查目录里生效的插件');
  p.click('准备管家目录');
  await flush();
  assert.deepEqual(p.prepares(), [{ type: 'prepareProject', request: 1 }]);
  assert.deepEqual(p.shown(), ['[正在准备…·禁用]']);
  return p;
}

test('在途锁：Esc 的两条按键路径、轻点、长按换菜单、拖动与重复点击都丢不掉这次准备，也不重复发', async t => {
  const p = await inFlight(t);
  p.escape();
  p.tap();
  p.hands().long();
  p.hands().two();
  p.hands().drag.start({ x: 300, y: 300, screenX: 300, screenY: 300 });
  p.hands().drag.end({ x: 300, y: 300, screenX: 300, screenY: 300 });
  p.click('正在准备…');
  await flush();
  assert.deepEqual(p.shown(), ['[正在准备…·禁用]'], 'still the same in-flight panel');
  assert.equal(p.prepares().length, 1, 'sent once');
  p.reply({ ok: true, status: 'pending', actionId: 'a1' });
  await flush();
  assert.deepEqual(p.shown(), ['已排进控制面待签：要你本人签署后才会创建管家目录。', '[去控制面签署]'], 'a proposal is not an approval');
  assert.deepEqual(p.log.opened, [{ plugin: 'control', view: 'page' }]);
  p.escape();
  assert.equal(p.shown(), null, 'unlocked: Esc closes again');
});

// 结果不明的面板：点之前就要读得到重试可能新提一条待签、以及要本人签署才建目录；读不到待签不能说成没有待签。
const UNKNOWN = text => `结果不明（${text}）：可能已经排进控制面待签，请先去控制面核对。「核对并重试准备」会先查待签：有可复用的就沿用那一条；`
  + '读不到待签就不提议；目录仍缺且没有可复用的，会向控制面提交一条新的待签提议。只有你本人在控制面签署后才会创建管家目录。';
const tellsTheRetry = note => {
  assert.match(note, /请先去控制面核对/);
  assert.match(note, /会先查待签：有可复用的就沿用那一条/);
  assert.match(note, /目录仍缺且没有可复用的，会向控制面提交一条新的待签提议/);
  assert.match(note, /只有你本人在控制面签署后才会创建管家目录/);
  assert.doesNotMatch(note, /没有待签/, 'a failed read is not an empty queue');
};

test('超时是结果不明：点之前写明会新提的条件与本人签署，核对在前、重试在后；单点核对只开控制面，不发 prepareProject', async t => {
  const p = await inFlight(t);
  p.tick(20000);
  assert.deepEqual(p.shown(), [UNKNOWN('等了很久没有回音'), '[去控制面核对]', '[核对并重试准备]']);
  tellsTheRetry(p.shown()[0]);
  const call = p.deferOpen();
  p.click('去控制面核对');
  await flush();
  assert.deepEqual(p.shown(), [UNKNOWN('等了很久没有回音'), '[去控制面核对·禁用]', '[核对并重试准备·禁用]']);
  call.resolve(null);
  await flush();
  assert.deepEqual(p.log.opened, [{ plugin: 'control', view: 'page' }]);
  assert.equal(p.prepares().length, 1, 'checking the control page proposes nothing');
  assert.equal(p.shown(), null, 'unlocked: the check closes the panel');
});

const controlCalls = (p, count) => {
  assert.deepEqual(p.log.opened, Array(count).fill({ plugin: 'control', view: 'page' }));
  assert.deepEqual(p.log.posted, [{ type: 'prepareProject', request: 1 }]);
};

for (const [status, note, action, again] of [
  ['unknown', UNKNOWN('等了很久没有回音'), '去控制面核对', '核对并重试准备'],
  ['pending', '已排进控制面待签：要你本人签署后才会创建管家目录。', '去控制面签署'],
  ['reused', '控制面里已有一条待签的提议，签署后才会创建管家目录；它若已被拒，可以重新发起。', '去控制面签署', '重新发起'],
]) {
  const buttons = [action, again].filter(Boolean);
  const ready = buttons.map(label => `[${label}]`);
  const waiting = buttons.map(label => `[${label}·禁用]`);
  for (const automatic of status === 'unknown' ? [false] : [false, true]) {
    test(`${status}：${automatic ? '自动' : '手动'}打开控制面失败保留原说明，只重试打开，收到 null 才关闭`, async t => {
      const p = await inFlight(t);
      const auto = status !== 'unknown' && p.deferOpen();
      if (status === 'unknown') p.tick(20000);
      else p.reply({ ok: true, status, actionId: 'a1', canForce: status === 'reused' });
      const count = auto && !automatic ? 2 : 1;
      if (auto && !automatic) {
        assert.deepEqual(p.shown(), [note, ...waiting]);
        controlCalls(p, 1);
        auto.resolve(null);
        await flush();
      }
      const failed = automatic ? auto : p.deferOpen();
      if (!automatic) {
        assert.deepEqual(p.shown(), [note, ...ready]);
        controlCalls(p, count - 1);
        p.click(action);
      }
      await flush();
      assert.deepEqual(p.shown(), [note, ...waiting]);
      p.click(action);
      if (again) p.click(again);
      controlCalls(p, count);
      failed.reject(new Error('控制面连接不可用'));
      await flush();
      assert.deepEqual(p.shown(), [note, '打开控制面失败：控制面连接不可用', ...ready]);
      controlCalls(p, count);
      const retry = p.deferOpen();
      p.click(action);
      assert.deepEqual(p.shown(), [note, ...waiting]);
      controlCalls(p, count + 1);
      retry.resolve(null);
      await flush();
      assert.equal(p.shown(), null);
      controlCalls(p, count + 1);
    });
  }
}

for (const late of ['成功', '失败']) {
  test(`手动核对时 Esc 退出并重开，迟到的${late}不碰新面板`, async t => {
    const p = await inFlight(t);
    p.tick(20000);
    const call = p.deferOpen();
    p.click('去控制面核对');
    assert.ok(p.shown());
    p.escape();
    assert.equal(p.shown(), null);
    p.tap();
    if (late === '成功') call.resolve(null);
    else call.reject(new Error('旧错误'));
    await flush();
    assert.deepEqual(p.shown(), ['[准备管家目录]']);
    controlCalls(p, 1);
  });
}

test('复用后自动打开控制面期间切到菜单，迟到的失败不改变菜单', async t => {
  const p = await inFlight(t);
  const call = p.deferOpen();
  p.reply({ ok: true, status: 'reused', actionId: 'a1', canForce: true });
  p.hands().long();
  const menu = p.shown();
  assert.ok(p.$('list').children.some(node => node.dataset.act === 'settings'));
  call.reject(new Error('旧错误'));
  await flush();
  assert.deepEqual(p.shown(), menu);
  controlCalls(p, 1);
});

test('超时是结果不明：核对并重试准备不带 force、只发一次；迟到的回复不再算数；明确拒绝后可以重试', async t => {
  const p = await inFlight(t);
  p.tick(20000);
  assert.deepEqual(p.shown(), [UNKNOWN('等了很久没有回音'), '[去控制面核对]', '[核对并重试准备]']);
  p.reply({ ok: true, status: 'pending', actionId: 'late' });
  assert.equal(p.log.opened.length, 0, 'the late reply is dropped');
  assert.match(p.shown()[0], /^结果不明/);
  p.click('核对并重试准备');
  await flush();
  assert.deepEqual(p.prepares(), [{ type: 'prepareProject', request: 1 }, { type: 'prepareProject', request: 2 }], 'the safe re-entry: once, no force');
  assert.deepEqual(p.shown(), ['[正在准备…·禁用]']);
  p.click('正在准备…');
  await flush();
  assert.equal(p.prepares().length, 2, 'in flight: not sent again');
  p.reply({ ok: false, status: 'rejected', error: { code: 'forbidden', message: '没有权限' } });
  assert.deepEqual(p.shown(), ['控制面拒绝了：没有权限。可以重试。', '[准备管家目录]']);
  p.click('准备管家目录');
  await flush();
  assert.equal(p.prepares().length, 3, 'a refusal can be retried');
  p.reply({ ok: false, status: 'unknown', error: { code: 'unknown', message: '控制面没有给出明确的结果，请到控制面页确认' } });
  assert.deepEqual(p.shown(), [UNKNOWN('控制面没有给出明确的结果，请到控制面页确认'), '[去控制面核对]', '[核对并重试准备]']);
  tellsTheRetry(p.shown()[0]);
  p.click('去控制面核对');
  await flush();
  assert.deepEqual(p.log.opened, [{ plugin: 'control', view: 'page' }]);
  assert.equal(p.prepares().length, 3, 'checking proposes nothing');
});

for (const route of ['普通重开', '超时后安全重试', '超时核对后重开']) {
  test(`仅记住旧编号（${route}）：先手动核对，只有重新发起才带 force`, async t => {
    const p = await inFlight(t);
    if (route === '普通重开') {
      p.reply({ ok: true, status: 'pending', actionId: 'a1' });
      await flush();
      p.escape();
    } else {
      p.tick(20000);
      if (route === '超时核对后重开') {
        p.click('去控制面核对');
        await flush();
      }
    }
    if (route === '超时后安全重试') p.click('核对并重试准备');
    else { p.tap(); p.click('准备管家目录'); }
    await flush();
    assert.deepEqual(p.prepares(), [{ type: 'prepareProject', request: 1 }, { type: 'prepareProject', request: 2 }]);
    const opens = p.log.opened.length;
    const remembered = { ok: true, status: 'unconfirmed', actionId: 'a1', canForce: true };
    p.reply(remembered);
    await flush();
    const panel = ['上次提议的状态尚未确认，请先去控制面核对。若已被拒，可以重新发起。', '[去控制面核对]', '[重新发起]'];
    assert.deepEqual(p.shown(), panel);
    assert.equal(p.log.opened.length, opens);
    p.click('去控制面核对');
    p.click('去控制面核对');
    await flush();
    assert.equal(p.log.opened.length, opens + 1);
    assert.equal(p.prepares().length, 2);
    assert.equal(p.shown(), null);

    p.tap();
    p.click('准备管家目录');
    await flush();
    assert.deepEqual(p.prepares().at(-1), { type: 'prepareProject', request: 3 });
    p.reply(remembered);
    await flush();
    assert.deepEqual(p.shown(), panel);
    assert.equal(p.log.opened.length, opens + 1);
    p.click('重新发起');
    await flush();
    assert.deepEqual(p.prepares().at(-1), { type: 'prepareProject', request: 4, force: true });
  });
}

test('复用已有的提议：去控制面签并留「重新发起」（带 force）；目录出现就解锁收起，之后的超时与迟到回复不碰重开的面板', async t => {
  const p = await inFlight(t);
  p.reply({ ok: true, status: 'reused', actionId: 'a1', canForce: true });
  await flush();
  assert.deepEqual(p.shown(), ['控制面里已有一条待签的提议，签署后才会创建管家目录；它若已被拒，可以重新发起。', '[去控制面签署]', '[重新发起]']);
  p.click('重新发起');
  await flush();
  assert.deepEqual(p.prepares().at(-1), { type: 'prepareProject', request: 2, force: true });
  p.world({ status: 'ready', id: 'p1' });
  assert.equal(p.shown(), null, 'the directory is there: unlocked and closed');
  p.reply({ ok: true, status: 'pending', actionId: 'a2' });
  assert.equal(p.log.opened.length, 1, 'only the reused one opened the control page');
  p.world({ status: 'missing' });
  p.tap();
  p.tick(20000);
  assert.deepEqual(p.shown(), ['[准备管家目录]'], 'a fresh panel is not touched by the old wait');
});

test('每轮只认回显自己 request 的回复：超时后核对并重试准备，上一轮迟到的回复结束不了这一轮；目录就绪就结束等待，之后的计时与回复都不算', async t => {
  const p = await inFlight(t);
  p.tick(20000);
  p.click('核对并重试准备');
  await flush();
  assert.equal(p.prepares().at(-1).request, 2);
  p.reply({ ok: true, status: 'pending', actionId: 'old' }, 1);
  assert.deepEqual(p.shown(), ['[正在准备…·禁用]'], 'round 1 answered late: round 2 still waits');
  assert.equal(p.log.opened.length, 0);
  p.reply({ ok: false, status: 'rejected', error: { code: 'forbidden', message: '没有权限' } });
  assert.deepEqual(p.shown(), ['控制面拒绝了：没有权限。可以重试。', '[准备管家目录]'], 'the reply of round 2 is the one');
  p.click('准备管家目录');
  await flush();
  p.world({ status: 'ready', id: 'p1' });
  assert.equal(p.shown(), null);
  p.world({ status: 'missing' });
  p.tap();
  p.tick(20000);
  p.reply({ ok: true, status: 'pending', actionId: 'late' }, 3);
  assert.deepEqual(p.shown(), ['[准备管家目录]'], 'the wait ended when the directory showed up');
  assert.equal(p.log.opened.length, 0);
});

// 拖到最左边再松手：平时会贴边探头（之后轻点是探出来，不开面板）；在途时不贴边（之后轻点照常关掉面板）。
const at = (x, y) => ({ x, y, screenX: x, screenY: y });
const toEdge = async (hands, end = {}) => { hands.drag.move(at(-3000, 300)); hands.drag.end({ ...at(-3000, 300), ...end }); await flush(); };   // 松手经窗口队列异步收尾

test('在途时拖到屏幕边缘不贴边藏起面板：提交前按下、提交后松手或取消的拖动都一样；结案后拖动照常贴边', async t => {
  const p = await page(t);
  p.world({ status: 'missing' });
  p.tap();
  p.hands().drag.start(at(300, 300));                                       // 提交之前就按下了
  p.tap();
  p.click('准备管家目录');
  await flush();
  await toEdge(p.hands());                                                   // 提交之后才松手
  assert.deepEqual(p.shown(), ['[正在准备…·禁用]']);
  p.reply({ ok: false, status: 'rejected', error: { code: 'forbidden', message: '没有权限' } });
  p.tap();
  assert.equal(p.shown(), null, 'not tucked: the tap closes the panel');
  p.tap();
  p.click('准备管家目录');
  await flush();
  p.hands().drag.start(at(300, 300));
  await toEdge(p.hands(), { cancelled: true });                              // 拖动被取消
  p.reply({ ok: false, status: 'rejected', error: { code: 'forbidden', message: '没有权限' } });
  p.tap();
  assert.equal(p.shown(), null, 'a cancelled drag does not tuck either');
  p.hands().drag.start(at(300, 300));                                        // 结案之后
  await toEdge(p.hands());
  p.tap();
  assert.equal(p.shown(), null, 'tucked as usual: the tap brings her out instead of opening the panel');
  p.tap();
  assert.deepEqual(p.shown(), ['[准备管家目录]']);
});

// 画出来的样子：头顶那块没藏（visibility 不是 hidden），最近一次交给宿主的命中区域里有它。
const drawn = p => !p.$('panel').hidden && p.$('panel').style.visibility !== 'hidden';
const panelHit = p => p.log.layouts.at(-1)?.surfaces.find(s => s.id === 'panel');

for (const [path, end] of [['松手', {}], ['取消', { cancelled: true }]]) {
  test(`提交之前按下、在途时拖到屏幕边缘${path}：一帧帧画下去、窗口几何跟上之后，准备面板仍画着且有命中区域`, async t => {
    const p = await page(t);
    p.world({ status: 'missing' });
    p.tap();
    await p.frames(60);
    assert.ok(drawn(p) && panelHit(p), 'the prepare panel is drawn and can be hit');
    p.hands().drag.start(at(300, 300));                                     // 提交之前就按下
    await p.frames(5);
    p.tap();
    p.click('准备管家目录');
    await flush();
    p.hands().drag.move(at(-3000, 300));
    await p.frames(5);
    p.hands().drag.end({ ...at(-3000, 300), ...end });                       // 在途时松手或取消
    await p.frames(120);
    assert.deepEqual(p.shown(), ['[正在准备…·禁用]']);
    assert.ok(drawn(p), 'the panel is not hidden behind a tuck');
    const hit = panelHit(p);
    assert.ok(hit && hit.width > 0 && hit.height > 0, 'and it can still be hit');
  });
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as main from '../../../plugins/remote-browser/main.mjs';
import { load } from '../../helpers/lifecycle.mjs';
import { Remote, admitted } from '../../../plugins/remote-browser/lib/remote.mjs';
import { client, FakeChrome, LOCAL, PHONE, tick, VIEWPORT } from './fake.mjs';

// 只有定时器是假的；CDP 的一来一回照常走。
function setup(t, { idle = 10, answers, saved = {}, save } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const chromes = [], kept = { pages: saved, wiped: 0 };
  const remote = new Remote({
    launcher: { async open({ scale, zone }) { const chrome = new FakeChrome(answers); Object.assign(chrome, { scale, zone }); chromes.push(chrome); return chrome; }, wipe() { kept.wiped++; } },
    pages: { load: () => kept.pages, save: save ?? (pages => { kept.pages = pages; }) },
    idleMinutes: () => idle,
  });
  return { remote, chromes, kept };
}
const opened = async (t, options) => {
  const env = setup(t, options), page = client(env.remote);
  await page.connect();
  await page.view();
  return { ...env, page, chrome: env.chromes[0] };
};

test('只收机主与同空间的客户端', async t => {
  const owner = { subject: 'ed25519:a', owner: true }, guest = { subject: 'ed25519:b', owner: false, grant: 'g', project: 'p' };
  for (const caller of [LOCAL, PHONE, { ...LOCAL, principal: owner }, { ...PHONE, principal: owner }]) assert.equal(admitted(caller), true);
  const refused = [{ ...PHONE, principal: guest }, { ...LOCAL, principal: guest }, { friend: { author: 'ed25519:c' } }, { ...LOCAL, delegatedFriend: {} },
    { device: 'backend:x', role: 'backend' }, { plugin: 'other' }, {}];
  for (const caller of refused) assert.equal(admitted(caller), false);
  const { remote, chromes } = setup(t);
  for (const caller of refused) for (const path of ['/connect', '/input?session=x', '/act?session=x']) {
    const { status, body } = await client(remote, caller).ask(path, { viewport: VIEWPORT });
    assert.deepEqual([status, body.error.code], [403, 'forbidden']);
  }
  assert.equal(chromes.length, 0);
});

test('连上：回答会话与标签页，画面流先给现状与一张清晰图', async t => {
  const { page, chrome } = await opened(t);
  assert.match(page.session, /^[\w-]{32}$/);
  assert.equal(chrome.scale, 2);
  assert.deepEqual(page.events('viewport')[0], { type: 'viewport', width: 390, height: 844, dpr: 2, mobile: true, desktop: false });
  assert.deepEqual(page.events('tabs')[0], { type: 'tabs', tabs: [{ id: 't1', url: '', title: '', loading: false }], active: 't1' });
  assert.equal(page.frames()[0].still, true);
  assert.equal((await page.view()).body.error.code, 'view_open');
});

test('时区：打开浏览器时用这台设备的；没带或不认识的用机器自己的；开着时不为它重开', async t => {
  const { remote, chromes } = setup(t);
  for (const [given, used] of [['Asia/Shanghai', 'Asia/Shanghai'], ['asia/tokyo', 'Asia/Tokyo'], [undefined, undefined], ['Asia/Nowhere', undefined], ['+08:00', undefined], ['../etc/passwd', undefined], [8, undefined]]) {
    const page = client(remote);
    assert.equal((await page.connect(VIEWPORT, { zone: given })).status, 200);
    assert.equal(chromes.at(-1).zone, used);
    const { length } = chromes;
    await page.connect(VIEWPORT, { zone: 'Europe/Paris' });
    assert.equal(chromes.length, length);
    await page.act({ action: 'close' });
  }
});

test('新连接接管旧的：旧的收到是谁，流结束，会话作废', async t => {
  const { remote, page, chromes } = await opened(t), phone = client(remote, PHONE);
  await phone.connect();
  await phone.view();
  await tick();
  assert.deepEqual(page.events('taken'), [{ type: 'taken', by: '我的 iPhone' }]);
  assert.equal(page.ended, true);
  assert.deepEqual([(await page.input([])).status, (await page.input([])).body.error.code], [410, 'session_gone']);
  assert.equal(chromes.length, 1);
  assert.equal(remote.status.name, '我的 iPhone');
  assert.equal((await phone.ask(`/act?session=${phone.session}`, { action: 'reload' }, { as: LOCAL })).status, 403);
  const again = client(remote);
  await again.connect();
  await tick();
  assert.deepEqual(phone.events('taken'), [{ type: 'taken', by: '本机' }]);
});

test('自动重连：别人在用时不接管，对方不受影响；没人在用、占着的是自己上一次的，照常连上', async t => {
  const { remote, page } = await opened(t), again = (caller, id) => client(remote, caller).ask('/connect', { viewport: VIEWPORT, auto: true, page: id });
  page.leave();
  await tick();
  assert.equal((await again(PHONE, 'a')).status, 200);
  assert.equal((await again(PHONE, 'a')).status, 200);
  const other = client(remote, LOCAL);
  assert.equal((await other.connect()).status, 200);
  await other.view();
  for (const [caller, id] of [[PHONE, 'a'], [LOCAL, 'b'], [LOCAL, undefined]]) {
    const { status, body } = await again(caller, id);
    assert.deepEqual([status, body.error.code, body.by], [409, 'taken', '本机']);
  }
  assert.deepEqual([other.events('taken'), other.ended, (await other.input([])).status], [[], false, 204]);
});

test('新标签页：接上了才回答编号，网址指定开在那里，原来那页不动', async t => {
  let attach;
  const { page, chrome } = await opened(t, { answers: { 'Target.attachToTarget': ({ targetId }) => targetId === 't2' ? null : { sessionId: `s-${targetId}` } } });
  const made = page.act({ action: 'new-tab' }).then(answer => attach = answer);
  await tick();
  assert.equal(attach, undefined);
  assert.equal((await page.act({ action: 'goto', tab: 't2', url: 'b.example' })).body.error.code, 'page_opening');
  chrome.reply('Target.attachToTarget', { sessionId: 's-t2' });
  assert.deepEqual((await made).body, { tab: 't2' });
  await page.act({ action: 'switch-tab', tab: 't1' });
  await page.act({ action: 'goto', tab: 't2', url: 'b.example' });
  assert.deepEqual(chrome.of('Page.navigate').map(each => each.session), ['s-t2']);
  assert.equal((await page.act({ action: 'goto', tab: 't9', url: 'b.example' })).body.error.code, 'tab_gone');
});

test('改视口：改一次说一次；旧视口的帧不给', async t => {
  const { page, chrome } = await opened(t), told = page.events('viewport').length, view = { ...VIEWPORT, height: 500 };
  for (let i = 0; i < 2; i++) await page.act({ action: 'viewport', viewport: view });
  await tick();
  assert.equal(page.events('viewport').length, told + 2);
  await page.input([{ type: 'text', text: 'a' }], page.frames().at(-1).number);
  chrome.frame('旧', 's-t1', VIEWPORT);
  chrome.frame('新');
  await tick();
  const jpegs = page.frames().map(each => Buffer.from(each.jpeg).toString());
  assert.deepEqual([jpegs.includes('旧'), jpegs.includes('新')], [false, true]);
  assert.equal(chrome.of('Page.screencastFrameAck').length, 2);
});

test('断开后计时：回来还在原处，到点正常关闭，再连重新打开各标签页', async t => {
  const { remote, page, chromes, chrome, kept } = await opened(t);
  await page.act({ action: 'goto', url: 'a.example' });
  await page.act({ action: 'new-tab', url: 'https://b.example/' });
  await tick();
  page.leave();
  assert.equal(remote.status.state, 'detached');
  await tick();
  assert.equal(page.ended, true);
  t.mock.timers.tick(9 * 60_000);
  const back = client(remote);
  await back.connect();
  await back.view();
  assert.equal(chromes.length, 1);
  t.mock.timers.tick(20 * 60_000);
  assert.equal(chrome.closed, 0);
  back.leave();
  assert.ok(chrome.of('Page.stopScreencast').length);
  t.mock.timers.tick(10 * 60_000);
  await tick();
  assert.equal(chrome.closed, 1);
  assert.equal(chrome.of('Browser.close').length, 1);
  assert.deepEqual(kept.pages, { urls: ['https://a.example/', 'https://b.example/'], active: 1 });
  assert.equal(remote.status.state, 'free');
  const later = client(remote);
  const { body } = await later.connect();
  assert.equal(chromes.length, 2);
  assert.equal(chromes[1].of('Page.navigate')[0].params.url, 'https://a.example/');
  assert.deepEqual(chromes[1].of('Target.createTarget').map(each => each.params), [{ url: 'https://b.example/', background: true }]);
  assert.equal(body.active, 't2');
});

test('重开时停在后面的标签页：它接上了才算连上，马上能打开网页', async t => {
  const { remote, chromes } = setup(t, { saved: { urls: ['https://a.example/', 'https://b.example/'], active: 1 }, answers: { 'Target.attachToTarget': ({ targetId }) => targetId === 't2' ? null : { sessionId: `s-${targetId}` } } });
  const page = client(remote), connecting = page.connect(), connected = t.mock.fn();
  connecting.then(connected);
  await tick();
  assert.equal(connected.mock.callCount(), 0);
  chromes[0].reply('Target.attachToTarget', { sessionId: 's-t2' });
  await connecting;
  assert.equal((await page.act({ action: 'goto', url: 'https://c.example/' })).status, 200);
  assert.deepEqual(chromes[0].of('Page.navigate').map(each => [each.session, each.params.url]), [['s-t1', 'https://a.example/'], ['s-t2', 'https://c.example/']]);
});

test('重开时停在后面的标签页，还没接上就关了：照常连上，停在能用的那一页', async t => {
  const { remote, chromes } = setup(t, { saved: { urls: ['https://a.example/', 'https://b.example/'], active: 1 }, answers: { 'Target.attachToTarget': ({ targetId }) => targetId === 't2' ? null : { sessionId: `s-${targetId}` } } });
  const page = client(remote), connecting = page.connect();
  await tick();
  chromes[0].emit('Target.targetDestroyed', { targetId: 't2' });
  chromes[0].reply('Target.attachToTarget', undefined, { message: 'No target with given id found' });
  const { status, body } = await connecting;
  assert.deepEqual([status, body.active, body.tabs?.map(tab => tab.id)], [200, 't1', ['t1']]);
  assert.equal((await page.act({ action: 'goto', url: 'https://c.example/' })).status, 200);
  assert.deepEqual(chromes[0].of('Page.navigate').at(-1), { method: 'Page.navigate', params: { url: 'https://c.example/' }, session: 's-t1' });
});

test('0 分钟：断开就关；连上却没来读画面的也算断开', async t => {
  const { remote, chromes } = setup(t, { idle: 0 }), page = client(remote);
  await page.connect();
  t.mock.timers.tick(14_000);
  assert.equal(remote.status.state, 'used');
  t.mock.timers.tick(1_000);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(chromes[0].closed, 1);
});

test('浏览器自己退出：告诉页面，不自动重启，再连重新打开', async t => {
  const { remote, page, chromes, chrome } = await opened(t);
  await page.act({ action: 'goto', url: 'a.example' });
  await tick();
  chrome.exit();
  await tick();
  assert.equal(page.events('exit')[0].reason, 'crashed');
  assert.equal(page.ended, true);
  assert.equal(chromes.length, 1);
  assert.match(remote.problem, /意外退出/);
  await client(remote).connect();
  assert.equal(chromes[1].of('Page.navigate')[0].params.url, 'https://a.example/');
  assert.equal(remote.problem, null);
});

test('标签页记不下来：显式关闭、闲置到点、崩溃都照常做完，还能重连', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const { remote, chromes } = setup(t, { save() { throw new Error('磁盘满了'); } });
  const ways = [page => page.act({ action: 'close' }), page => { page.leave(); t.mock.timers.tick(10 * 60_000); }, (_page, chrome) => chrome.exit()];
  for (const [index, way] of ways.entries()) {
    const page = client(remote);
    assert.equal((await page.connect()).status, 200);
    await page.view();
    assert.equal(chromes.length, index + 1);
    await way(page, chromes[index]);
    await tick();
    assert.deepEqual([page.ended, remote.status.state, log.mock.callCount()], [true, 'free', index + 1]);
    assert.match(log.mock.calls[index].arguments[0], /磁盘满了/);
  }
  assert.deepEqual(chromes.map(chrome => chrome.closed), [1, 1, 0]);
  assert.equal((await client(remote).connect()).status, 200);
});

test('关闭与清除数据', async t => {
  const { remote, page, chrome, kept } = await opened(t);
  await page.act({ action: 'goto', url: 'a.example' });
  await tick();
  assert.equal((await page.act({ action: 'clear' })).status, 200);
  assert.equal(page.events('exit')[0].reason, 'closed');
  assert.deepEqual([chrome.closed, kept.wiped, kept.pages], [1, 1, { urls: [], active: 0 }]);
  assert.equal(remote.status.state, 'free');
});

test('seq 须一批接一批；不对的整批不做', async t => {
  const { page, chrome } = await opened(t);
  const events = [{ type: 'text', text: '你' }], send = body => page.ask(`/input?session=${page.session}`, body);
  assert.equal((await send({ seq: 1, events })).status, 204);
  assert.deepEqual((await send({ seq: 1, events })).body, { error: { code: 'seq_stale', message: '这一批已经收过了' }, expected: 2 });
  const gap = await send({ seq: 3, events });
  assert.deepEqual([gap.status, gap.body.error.code, gap.body.expected], [409, 'seq_gap', 2]);
  assert.equal((await send({ seq: 2, events: [...events, { type: 'teleport' }] })).body.error.code, 'unknown_event');
  assert.equal((await send({ seq: 2, events: [...events, { type: 'mouse', phase: 'down', x: 'a', y: 1 }] })).body.error.code, 'invalid_input');
  assert.equal((await send({ seq: 2, ack: 999, events })).body.error.code, 'invalid_input');
  await tick();
  assert.equal(chrome.of('Input.insertText').length, 1);
  assert.equal((await send({ seq: 2, events })).status, 204);
  const large = await send({ seq: 3, events: [{ type: 'text', text: 'x'.repeat(600 * 1024) }] });
  assert.deepEqual([large.status, large.body.error.code], [413, 'too_large']);
  assert.equal((await page.act({ action: 'dance' })).body.error.code, 'unknown_action');
  assert.equal((await page.ask('/nowhere', {})).status, 404);
});

test('触摸：还有手指在屏幕上时，抬起一根写成移动', async t => {
  const { page, chrome } = await opened(t), a = { id: 1, x: 1, y: 2 }, b = { id: 2, x: 3, y: 4 };
  await page.input([{ type: 'touch', phase: 'start', points: [a] }, { type: 'touch', phase: 'start', points: [a, b] }, { type: 'touch', phase: 'end', points: [b] }, { type: 'touch', phase: 'end', points: [] }]);
  await tick();
  assert.deepEqual(chrome.of('Input.dispatchTouchEvent').map(({ params }) => [params.type, params.touchPoints.length]), [['touchStart', 1], ['touchStart', 2], ['touchMove', 1], ['touchEnd', 0]]);
});

test('弹窗：点出弹窗的那一下没有应答，弹窗照样到页面，答完才接着', async t => {
  const { page, chrome } = await opened(t, { answers: { 'Input.dispatchMouseEvent': null } });
  assert.equal((await page.input([{ type: 'mouse', phase: 'down', x: 1, y: 1, button: 'left' }])).status, 204);
  chrome.emit('Page.javascriptDialogOpening', { type: 'prompt', message: '名字？', defaultPrompt: '甲', url: 'https://a.example/' }, 's-t1');
  await tick();
  assert.deepEqual(page.events('dialog').at(-1).dialog, { kind: 'prompt', message: '名字？', default: '甲', url: 'https://a.example/' });
  assert.equal((await page.act({ action: 'dialog', accept: true, text: '乙' })).status, 200);
  assert.deepEqual(chrome.of('Page.handleJavaScriptDialog')[0].params, { accept: true, promptText: '乙' });
  chrome.emit('Page.javascriptDialogClosed', {}, 's-t1');
  await tick();
  assert.equal(page.events('dialog').at(-1).dialog, null);
  assert.equal((await page.act({ action: 'dialog', accept: true })).body.error.code, 'dialog_gone');
});

test('下拉框：位置换到屏幕上，选完交回那个框架；跨域 iframe 里的也行', async t => {
  const { page, chrome } = await opened(t);
  chrome.emit('Target.attachedToTarget', { sessionId: 'frame', targetInfo: { type: 'iframe', targetId: 'f' } }, 's-t1');
  await tick();
  assert.equal(chrome.asked.find(each => each.method === 'Runtime.addBinding' && each.session === 'frame').params.executionContextName, 'coda-remote-browser');
  await page.input([{ type: 'touch', phase: 'start', points: [{ id: 0, x: 200, y: 300 }] }, { type: 'touch', phase: 'end', points: [] }]);
  const options = [{ index: 0, label: '甲', group: '组', disabled: false, selected: true }];
  chrome.emit('Runtime.bindingCalled', { name: 'codaRemoteBrowserTell', executionContextId: 5,
    payload: JSON.stringify({ kind: 'select', serial: 3, multiple: false, options, rect: [10, 20, 30, 40], at: [15, 25] }) }, 'frame');
  await tick();
  const { select } = page.events('select').at(-1);
  assert.deepEqual(select, { id: '1', multiple: false, options, rect: { x: 190, y: 290, width: 60, height: 80 } });
  assert.equal((await page.act({ action: 'select', id: '9', indexes: [0] })).body.error.code, 'select_gone');
  assert.equal((await page.act({ action: 'select', id: '1', indexes: [0] })).status, 200);
  const [picked] = chrome.of('Runtime.evaluate').filter(each => each.params.expression.startsWith('codaPick'));
  assert.deepEqual([picked.session, picked.params.contextId, picked.params.expression], ['frame', 5, 'codaPick(3, [0])']);
  assert.equal(page.events('select').at(-1).select, null);
});

test('焦点、文件选择、下载、网页跳到不许去的地方', async t => {
  const { page, chrome } = await opened(t);
  const tell = (value, context = 1) => chrome.emit('Runtime.bindingCalled', { name: 'codaRemoteBrowserTell', executionContextId: context, payload: JSON.stringify(value) }, 's-t1');
  tell({ kind: 'focus', editable: true, input: 'email', mode: null }, 1);
  await tick();
  tell({ kind: 'focus', editable: false, input: null, mode: null }, 2);
  await tick();
  assert.deepEqual(page.events('focus').at(-1), { type: 'focus', editable: true, input: 'email', mode: null });
  chrome.emit('Page.fileChooserOpened', { mode: 'selectSingle' }, 's-t1');
  chrome.emit('Browser.downloadWillBegin', { url: 'https://a.example/x.zip', suggestedFilename: 'x.zip' });
  chrome.emit('Page.frameNavigated', { frame: { id: 't1', url: 'file:///etc/passwd' } }, 's-t1');
  await tick();
  assert.equal(page.events('file').length, 1);
  assert.equal(page.events('download')[0].name, 'x.zip');
  assert.equal(page.events('error')[0].code, 'blocked_scheme');
  assert.equal(chrome.of('Page.navigate').at(-1).params.url, 'about:blank');
  assert.equal(chrome.of('Browser.setDownloadBehavior')[0].params.behavior, 'deny');
});

test('网页开的窗口直接切过去，关了回到原来那页；最后一页关了开一张空白的', async t => {
  const { page, chrome } = await opened(t);
  chrome.page('https://popup.example/');
  await tick();
  assert.equal(page.events('tabs').at(-1).active, 't2');
  assert.equal(chrome.of('Page.startScreencast').at(-1).session, 's-t2');
  await page.act({ action: 'close-tab', tab: 't2' });
  await tick();
  assert.equal(page.events('tabs').at(-1).active, 't1');
  await page.act({ action: 'close-tab', tab: 't1' });
  await tick();
  assert.deepEqual(page.events('tabs').at(-1), { type: 'tabs', tabs: [{ id: 't3', url: '', title: '', loading: false }], active: 't3' });
  assert.equal((await page.act({ action: 'switch-tab', tab: 't1' })).body.error.code, 'tab_gone');
});

test('电脑版：排版换成 1280 宽，坐标随之', async t => {
  const { page, chrome } = await opened(t);
  await page.act({ action: 'desktop', on: true });
  await tick();
  assert.deepEqual(page.events('viewport').at(-1), { type: 'viewport', width: 1280, height: 2770, dpr: 2, mobile: false, desktop: true });
  assert.deepEqual(chrome.of('Emulation.setDeviceMetricsOverride').at(-1).params, { width: 1280, height: 2770, deviceScaleFactor: 2, mobile: false, screenWidth: 1920, screenHeight: 2770 });
});

test('不是 Linux 的机器：不写资源行，页面得到原因', async () => {
  let handler;
  await main.activate({ views: { register() {} }, serve: async (_id, given) => { handler = given; }, put() { assert.fail('不该写资源行'); } }, { platform: 'darwin' });
  const answer = await handler();
  assert.deepEqual([answer.status, (await answer.json()).error.code], [503, 'unsupported']);
});

test('服务没登记成：定时器不留下；再激活照常，停下后也都停了', async t => {
  const state = mkdtempSync(join(tmpdir(), 'remote-browser-state-')), timers = new Set();
  t.after(() => rmSync(state, { recursive: true, force: true }));
  t.mock.method(globalThis, 'setInterval', () => { const timer = {}; timers.add(timer); return timer; });
  t.mock.method(globalThis, 'clearInterval', timer => timers.delete(timer));
  let refused = false;
  const coda = {
    views: { register() {} }, plugin: { state }, settings: { get: async () => ({}), onChange: () => ({ dispose() {} }) }, put: async () => {},
    serve: async () => { if (!refused) { refused = true; throw new Error('宿主没有收'); } },
  };
  // 没有候选浏览器：启动时的检查不开任何进程。
  const options = { platform: 'linux', candidates: [] };
  await assert.rejects(load(main, coda, options), /宿主没有收/);
  assert.equal(timers.size, 0);
  const plugin = await load(main, coda, options);
  assert.equal(timers.size, 1);
  await plugin.stop();
  assert.equal(timers.size, 0);
});

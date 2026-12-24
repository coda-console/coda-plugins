import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { definitionProblem, ownedProtocolsProblem } from '@coda-console/protocol/protocol';
import { newAjv } from '@coda-console/protocol/validate';
import { activate, deactivate } from '../../../plugins/remote-browser/main.mjs';
import { Stuck } from '../../../plugins/remote-browser/lib/failure.mjs';
import { admitted, friend, owner, Remote } from '../../../plugins/remote-browser/lib/remote.mjs';
import { author, client, FakeChrome, friendOf, LOCAL, PHONE, tick, VIEWPORT } from './fake.mjs';

// 只有定时器是假的；CDP 的一来一回照常走。`kept.pages`、`kept.wiped` 按人记，机主是空串；`hold` 是真的时，启动停在半路等 `kept.go()`。
// `kept.most`：同时开着的浏览器最多有几个。
const OWNER = '';
function setup(t, { idle = 10, answers, saved = {}, save, hold = false } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const chromes = [], kept = { pages: { [OWNER]: saved }, wiped: [], live: 0, most: 0 };
  const remote = new Remote({
    launcher: {
      async open({ person, scale, zone }) {
        const chrome = new FakeChrome(answers);
        Object.assign(chrome, { person, scale, zone });
        chromes.push(chrome);
        kept.most = Math.max(kept.most, ++kept.live);
        chrome.exited.then(() => { kept.live--; });
        if (hold) await new Promise(resolve => { kept.go = resolve; });
        return chrome;
      },
      wipe(person) { kept.wiped.push(person); },
    },
    pages: { load: person => kept.pages[person] ?? {}, save: save ?? ((person, pages) => { kept.pages[person] = pages; }) },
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
  assert.deepEqual(kept.pages, { [OWNER]: { urls: ['https://a.example/', 'https://b.example/'], active: 1 } });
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
  assert.deepEqual([chrome.closed, kept.wiped, kept.pages], [1, [OWNER], { [OWNER]: { urls: [], active: 0 } }]);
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
  await activate({ views: { register() {} }, serve: async (_id, given) => { handler = given; }, put() { assert.fail('不该写资源行'); } }, { platform: 'darwin' });
  const answer = await handler();
  assert.deepEqual([answer.status, (await answer.json()).error.code], [503, 'unsupported']);
});

// —— 给好友用 ——
const MINUTE = 60_000, A = friendOf('a'), B = friendOf('b');
// 连上并开始看；`auto` 是自动重连。
const joined = async (remote, caller, options) => {
  const page = client(remote, caller), answer = await page.connect(VIEWPORT, options);
  if (answer.status === 200) await page.view();
  return Object.assign(page, { answer: [answer.status, answer.body.error?.code] });
};
const BUSY = [409, 'busy'], OK = [200, undefined];

test('好友入口只认宿主核过的好友：直接来的、同空间另一台转来的都要认；机主、插件、后端、访客都不给', async t => {
  const { remote, chromes } = setup(t);
  assert.equal(friend(A).id, friend(friendOf('a', { via: 'space-machine' })).id);
  assert.notEqual(friend(A).id, friend(B).id);
  const guest = { subject: author('b'), owner: false, grant: 'g', project: 'p' };
  const refused = [LOCAL, PHONE, { ...PHONE, principal: guest }, { device: 'backend:x', role: 'backend' }, { machine: 'm' }, { machine: 'm', plugin: 'other' }, {}, undefined,
    { friend: true }, { friend: { ...A.friend, rootAuthor: undefined } }, { friend: { ...A.friend, rootAuthor: 'ed25519:x' } }, { ...friendOf('a', { via: 'm' }), plugin: 'other' }];
  for (const caller of refused) for (const path of ['/connect', '/input?session=x', '/act?session=x']) {
    const { status, body } = await client(remote, caller, { from: friend }).ask(path, { viewport: VIEWPORT }, { as: caller });
    assert.deepEqual([status, body.error.code], [403, 'forbidden'], JSON.stringify(caller));
  }
  for (const caller of [A, friendOf('a', { via: 'm' })]) assert.equal((await client(remote, caller, { from: owner }).ask('/connect', { viewport: VIEWPORT })).status, 403, '好友身份走机主的入口');
  assert.equal(chromes.length, 0);
});

test('插件入口：机主走服务，好友走流；写一条自己的记录，合协议；停止分享交给受控端', async t => {
  const state = mkdtempSync(join(tmpdir(), 'remote-browser-main-')), manifest = JSON.parse(readFileSync(new URL('../../../plugins/remote-browser/package.json', import.meta.url), 'utf8'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  t.after(deactivate);
  t.mock.method(console, 'error', () => {});
  const put = [], entries = {};
  await activate({ views: { register() {} }, plugin: { state }, settings: { get: async () => ({}), onChange: () => ({ dispose() {} }) }, put: async (record, value) => { put.push([record, value]); },
    serve: async (id, handler) => { entries.serve = [id, handler]; }, stream: async (...given) => { entries.stream = given; } }, { platform: 'linux', candidates: [], home: state });
  const [definition] = manifest.contributes.protocols, [kind, name, incoming, { ended }] = entries.stream;
  assert.deepEqual([ownedProtocolsProblem(manifest), definitionProblem(definition)], [null, null]);
  assert.deepEqual([kind, name, entries.serve[0]], [definition.name, 'page', 'page']);
  const { streams, give } = definition.friendCapabilities.use;
  assert.ok(streams.includes(entries.serve[0]) && manifest.contributes.views.some(view => view.id === give.open.view) && manifest.contributes.protocolImplementations.includes(kind));
  const own = put.filter(([record]) => record.kind === kind);
  assert.deepEqual(own, [[{ kind, key: 'local' }, { spec: { name: '远程浏览器' } }]]);
  assert.equal(newAjv().validate(definition.spec, own[0][1].spec), true);
  assert.ok(put.some(([record]) => record.kind === 'coda/resource@1'));
  const ask = async (handler, caller) => (await handler(new Request('http://x/connect', { method: 'POST', body: JSON.stringify({ viewport: VIEWPORT }) }), { caller })).status;
  // 没有装浏览器：过得了身份这一关的是 503。
  assert.deepEqual([await ask(entries.serve[1], LOCAL), await ask(entries.serve[1], A), await ask(incoming, A), await ask(incoming, LOCAL)], [503, 403, 503, 403]);
  assert.equal(await ended({ rootAuthor: author('a'), record: { kind, id: 'x' } }), undefined);
});

test('按人分：各用各的资料与标签页；换人先完全退出上一个，同时只有一个；资源行说是哪位好友', async t => {
  const { remote, chromes, kept } = setup(t), page = await joined(remote, A);
  await page.act({ action: 'goto', url: 'a.example' });
  await tick();
  assert.match(remote.status.name, /^好友 .+/);
  assert.deepEqual((await joined(remote, LOCAL)).answer, OK);
  await tick();
  assert.deepEqual([page.events('busy'), page.ended], [[{ type: 'busy', by: null, owner: true }], true]);
  assert.deepEqual([chromes.map(chrome => chrome.person), chromes[0].closed, kept.most], [[friend(A).id, OWNER], 1, 1]);
  assert.deepEqual(chromes[1].of('Page.navigate'), []);
  assert.deepEqual(kept.pages[friend(A).id].urls, ['https://a.example/']);
  assert.equal(remote.status.name, '本机');
});

test('好友不挤人：机主或别的好友在用、刚断线都要等，不说是谁；机主随时能接', async t => {
  const { remote, chromes } = setup(t), first = await joined(remote, LOCAL);
  for (const auto of [false, true]) {
    const { status, body } = await client(remote, A).ask('/connect', { viewport: VIEWPORT, auto });
    assert.deepEqual([status, body], [409, { error: { code: 'busy', message: '有人正在用，空出来以后再连接' }, by: null, owner: false }]);
  }
  assert.deepEqual([first.ended, (await first.input([])).status], [false, 204]);
  first.leave();
  t.mock.timers.tick(MINUTE - 1);
  assert.deepEqual((await joined(remote, A)).answer, BUSY);
  t.mock.timers.tick(1);
  const page = await joined(remote, A);
  assert.deepEqual([page.answer, chromes.length, chromes[0].closed], [OK, 2, 1]);
  assert.deepEqual((await joined(remote, B)).answer, BUSY);
  assert.equal(page.ended, false);
  // 机主自动重连不抢，自己点的才接。
  const auto = await client(remote, PHONE).ask('/connect', { viewport: VIEWPORT, auto: true });
  assert.deepEqual([auto.status, auto.body.error.code, auto.body.by], [409, 'busy', remote.status.name]);
  assert.deepEqual((await joined(remote, PHONE)).answer, OK);
  await tick();
  assert.equal(page.events('busy')[0].owner, true);
});

test('连着但 10 分钟没有操作算空出来：确认画面与页面自己问的不算操作；自动重连不断开正连着的人', async t => {
  const { remote } = setup(t), first = await joined(remote, A);
  t.mock.timers.tick(9 * MINUTE);
  await first.input([{ type: 'text', text: 'a' }]);
  t.mock.timers.tick(9 * MINUTE);
  await first.act({ action: 'reload' });
  t.mock.timers.tick(9 * MINUTE);
  await first.input([], 1);
  await first.act({ action: 'reveal' });
  assert.deepEqual((await joined(remote, B)).answer, BUSY);
  t.mock.timers.tick(MINUTE);
  assert.deepEqual((await joined(remote, B, { auto: true })).answer, BUSY);
  assert.equal(first.ended, false);
  assert.deepEqual((await joined(remote, B)).answer, OK);
  await tick();
  assert.deepEqual([first.events('busy'), first.ended], [[{ type: 'busy', by: null, owner: false }], true]);
});

test('同一位好友换设备能接过来，还是那个浏览器；别的设备拿不到这次连接', async t => {
  const { remote, chromes } = setup(t), first = await joined(remote, A), second = await joined(remote, friendOf('a', { machine: '2', via: 'm' }));
  await tick();
  assert.deepEqual([second.answer, first.events('taken'), first.ended, chromes.length], [OK, [{ type: 'taken', by: '你的另一台设备' }], true, 1]);
  assert.equal((await client(remote, A).ask(`/act?session=${second.session}`, { action: 'reload' })).status, 403);
  assert.equal((await client(remote, LOCAL).ask(`/act?session=${second.session}`, { action: 'reload' })).status, 403);
  assert.deepEqual((await joined(remote, A, { auto: true })).answer, [409, 'taken']);
});

test('断开就关的设置下，断线的人仍留 1 分钟；自己关掉浏览器的马上让出来', async t => {
  const { remote, chromes } = setup(t, { idle: 0 }), first = await joined(remote, LOCAL);
  first.leave();
  t.mock.timers.tick(1);
  await tick();
  assert.equal(chromes[0].closed, 1);
  assert.deepEqual((await joined(remote, A)).answer, BUSY);
  await (await joined(remote, LOCAL)).act({ action: 'close' });
  assert.deepEqual((await joined(remote, A)).answer, OK);
});

test('清除数据只清自己那份', async t => {
  const { remote, kept } = setup(t, { saved: { urls: ['https://mine.example/'], active: 0 } });
  await (await joined(remote, A)).act({ action: 'clear' });
  assert.deepEqual([kept.wiped, kept.pages], [[friend(A).id], { [OWNER]: { urls: ['https://mine.example/'], active: 0 }, [friend(A).id]: { urls: [], active: 0 } }]);
});

test('停止分享：连着的收到说明，浏览器退出了才算完；断线留着的也关；资料不删，之后能再连', async t => {
  const { remote, chromes, kept } = setup(t), page = await joined(remote, A);
  await page.act({ action: 'goto', url: 'a.example' });
  await tick();
  await remote.ended({ rootAuthor: author('b') });
  assert.equal(page.ended, false, '不是这个人在用');
  await remote.ended({ rootAuthor: author('a') });
  assert.deepEqual([chromes[0].closed, kept.live, remote.status.state], [1, 0, 'free']);
  await tick();
  assert.deepEqual([page.events('exit'), page.ended], [[{ type: 'exit', reason: 'stopped', message: '对方已停止分享' }], true]);
  const again = await joined(remote, A);
  assert.deepEqual([again.answer, chromes[1].of('Page.navigate')[0].params.url, kept.wiped], [OK, 'https://a.example/', []]);
  again.leave();
  await tick();
  assert.equal(remote.status.state, 'detached');
  await remote.ended({ rootAuthor: author('a') });
  assert.deepEqual([chromes[1].closed, kept.live, remote.status.state], [1, 0, 'free']);
  assert.deepEqual((await joined(remote, B)).answer, OK, '位置让出来了');
});

test('停止分享：启动到一半的，启动完不交出去、直接关', async t => {
  const { remote, chromes, kept } = setup(t, { hold: true }), page = client(remote, A), connecting = page.connect(), ended = t.mock.fn();
  await tick();
  const ending = remote.ended({ rootAuthor: author('a') }).then(ended);
  await tick();
  assert.equal(ended.mock.callCount(), 0);
  kept.go();
  await ending;
  assert.deepEqual([chromes[0].closed, kept.live], [1, 0]);
  const { status, body } = await connecting;
  assert.deepEqual([status, body.error], [403, { code: 'forbidden', message: '对方已停止分享' }]);
  const again = client(remote, A).connect();
  await tick();
  kept.go();
  assert.equal((await again).status, 200);
});

test('停止分享：刚被机主接过去、还没退干净的，也等它退完；正等着的不再开', async t => {
  const { remote, chromes, kept } = setup(t), page = await joined(remote, A);
  let exit;
  chromes[0].close = async graceful => { graceful().catch(() => {}); await new Promise(resolve => { exit = resolve; }); chromes[0].exit(); };
  const mine = client(remote, LOCAL).connect(), ended = t.mock.fn();
  await tick();
  assert.equal(page.ended, true);
  const ending = remote.ended({ rootAuthor: author('a') }).then(ended);
  await tick();
  assert.deepEqual([ended.mock.callCount(), chromes.length], [0, 1]);
  exit();
  await ending;
  assert.deepEqual([(await mine).status, chromes.length, kept.most], [200, 2, 1]);
});

test('还在启动时被机主接过去：好友那边说是机主，启动完就关，接着开机主的', async t => {
  const { remote, chromes, kept } = setup(t, { hold: true }), waiting = client(remote, A).connect();
  await tick();
  const mine = client(remote, LOCAL).connect();
  await tick();
  kept.go();
  assert.deepEqual((await waiting).body, { error: { code: 'busy', message: '机主正在使用' }, by: null, owner: true });
  await tick();
  kept.go();
  assert.equal((await mine).status, 200);
  assert.deepEqual([chromes.map(chrome => chrome.person), kept.most], [[friend(A).id, OWNER], 1]);
});

test('宿主已经断开的请求不能再占上位置', async t => {
  const { remote, chromes } = setup(t), page = client(remote, A);
  page.leave();
  assert.equal((await page.connect()).status, 410);
  assert.deepEqual([chromes.length, (await joined(remote, B)).answer], [0, OK]);
});

test('没关干净：停止分享失败，占位不放，谁连都是 503，资源行说同样的话；自己退出的也一样', async t => {
  const message = '浏览器没有关干净，需要重启插件';
  const ways = [
    async ({ remote }) => { await assert.rejects(remote.ended({ rootAuthor: author('a') }), { message }); },
    async ({ remote, chromes }) => { chromes[0].fail(); await tick(); await assert.rejects(remote.ended({ rootAuthor: author('a') }), { message }); },
    async ({ remote }) => { assert.equal((await client(remote, LOCAL).connect()).status, 503); await assert.rejects(remote.ended({ rootAuthor: author('a') }), { message }); },
  ];
  for (const way of ways) {
    const chromes = [], launcher = { stuck: null, async open() {
      const chrome = new FakeChrome();
      chrome.exited = new Promise((_, reject) => { chrome.fail = () => { chrome.cdp.close(); reject(launcher.stuck = new Stuck()); }; });
      chrome.close = async () => { chrome.fail(); await chrome.exited; };
      chromes.push(chrome);
      return chrome;
    } }, remote = new Remote({ pages: { load: () => ({}), save() {} }, idleMinutes: () => 10, launcher });
    const page = await joined(remote, A);
    await way({ remote, chromes });
    await tick();
    assert.equal(page.ended, true);
    // 一起来的也不互相占位。
    for (const { status, body } of await Promise.all([LOCAL, PHONE, A, B].map(caller => client(remote, caller).connect())))
      assert.deepEqual([status, body.error], [503, { code: 'browser_unavailable', message }]);
    assert.deepEqual([remote.status.state, remote.problem, chromes.length], ['free', message, 1]);
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { definitionProblem, ownedProtocolsProblem } from '@coda-console/protocol/protocol';
import { newAjv } from '@coda-console/protocol/validate';
import * as main from '../../../plugins/remote-browser/main.mjs';
import { load } from '../../helpers/lifecycle.mjs';
import { Stuck } from '../../../plugins/remote-browser/lib/failure.mjs';
import { Installer } from '../../../plugins/remote-browser/lib/install.mjs';
import { readStatus, writeStatus } from '../../../plugins/remote-browser/lib/install-job.mjs';
import { admitted, friend, owner, Remote } from '../../../plugins/remote-browser/lib/remote.mjs';
import { Link } from '../../../plugins/remote-browser/view/src/link.mjs';
import { Outbox } from '../../../plugins/remote-browser/view/src/outbox.mjs';
import { Latest } from '../../../plugins/remote-browser/view/src/picture.mjs';
import { Receipts } from '../../../plugins/remote-browser/view/src/receipts.mjs';
import { author, client, FakeChrome, friendOf, LOCAL, PHONE, tick, VIEWPORT } from './fake.mjs';

// 只有定时器是假的；CDP 的一来一回照常走。`kept.pages`、`kept.wiped` 按人记，机主是空串；`hold` 是真的时，启动停在半路等 `kept.go()`。
// `kept.most`：同时开着的浏览器最多有几个。
const OWNER = '', A = friendOf('a'), B = friendOf('b');
const manifest = JSON.parse(readFileSync(new URL('../../../plugins/remote-browser/package.json', import.meta.url), 'utf8'));
function setup(t, { idle = 10, answers, saved = {}, save, hold = false, installer } = {}) {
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
    installer,
    pages: { load: person => kept.pages[person] ?? {}, save: save ?? ((person, pages) => { kept.pages[person] = pages; }) },
    idleMinutes: () => idle,
  });
  return { remote, chromes, kept };
}
const opened = async (t, options) => {
  const env = setup(t, options), page = client(env.remote, options?.as);
  await page.connect();
  await page.view();
  // 开画面流，Chrome 马上给一张；`blank`：不给。
  if (!options?.blank) env.chromes[0].frame('开始'.padEnd(5000, '.'));
  await tick();
  return { ...env, page, chrome: env.chromes[0] };
};
// 页面收到了发过的：线路很快，清晰图也给了，画质换到动着时用的。
const settled = async (t, page) => {
  await page.ack(page.frames().at(-1).number, { trip: 0 });
  t.mock.timers.tick(1);
  await tick();
  await page.ack(page.frames().at(-1).number, { trip: 0 });
  await tick();
};

test('只收机主与同空间的客户端', async t => {
  const owner = { subject: 'ed25519:a', owner: true }, guest = { subject: 'ed25519:b', owner: false, grant: 'g', project: 'p' };
  for (const caller of [LOCAL, PHONE, { ...LOCAL, principal: owner }, { ...PHONE, principal: owner }]) assert.equal(admitted(caller), true);
  const refused = [{ ...PHONE, principal: guest }, { ...LOCAL, principal: guest }, { friend: { author: 'ed25519:c' } }, { ...LOCAL, delegatedFriend: {} },
    { device: 'backend:x', role: 'backend' }, { plugin: 'other' }, {}];
  for (const caller of refused) assert.equal(admitted(caller), false);
  const { remote, chromes } = setup(t);
  for (const caller of refused) for (const path of ['/connect', '/input?session=x', '/ack?session=x', '/act?session=x']) {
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

test('一张大图分几段送来：收齐才算一帧', async t => {
  const image = Buffer.from(Array.from({ length: 50_000 }, (_, i) => i % 251));
  const { page } = await opened(t, { blank: true, answers: { 'Page.captureScreenshot': { data: image.toString('base64') } } });
  t.mock.timers.tick(300);
  await tick();
  // 还不知道线路快慢：一次一段，确认了上一段才发下一段。
  for (const number of [1, 2]) {
    assert.deepEqual(page.frames().map(each => each.jpeg.length), []);
    await page.ack(number);
    await tick();
  }
  assert.deepEqual(page.frames().map(each => [each.number, Buffer.compare(each.jpeg, image)]), [[3, 0]]);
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
  await page.ack(page.frames().at(-1).number);
  await page.input([{ type: 'text', text: 'a' }]);
  chrome.frame('旧', 's-t1', VIEWPORT);
  chrome.frame('新');
  await tick();
  const jpegs = page.frames().map(each => Buffer.from(each.jpeg).toString());
  assert.deepEqual([jpegs.includes('旧'), jpegs.includes('新')], [false, true]);
  assert.equal(chrome.of('Page.screencastFrameAck').length, 3);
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
  const problems = [];
  t.mock.method(console, 'error', line => { if (!line.startsWith('{')) problems.push(line); });
  const { remote, chromes } = setup(t, { save() { throw new Error('磁盘满了'); } });
  const ways = [page => page.act({ action: 'close' }), page => { page.leave(); t.mock.timers.tick(10 * 60_000); }, (_page, chrome) => chrome.exit()];
  for (const [index, way] of ways.entries()) {
    const page = client(remote);
    assert.equal((await page.connect()).status, 200);
    await page.view();
    assert.equal(chromes.length, index + 1);
    await way(page, chromes[index]);
    await tick();
    assert.deepEqual([page.ended, remote.status.state, problems.length], [true, 'free', index + 1]);
    assert.match(problems[index], /磁盘满了/);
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

const written = chrome => chrome.of('Input.insertText').map(each => each.params.text).join('');
const say = (page, seq, ...words) => page.ask(`/input?session=${page.session}`, { seq, events: words.map(text => ({ type: 'text', text })) });

test('输入乱序到、重复到：按 seq 一批接一批地做，每批只做一次；在途时别的事不等它', async t => {
  for (const [name, as] of [['机主', LOCAL], ['好友', A]]) await t.test(name, async t => {
    const { page, chrome } = await opened(t, { as });
    assert.equal((await say(page, 3, '丙')).status, 204);
    assert.equal((await say(page, 2, '乙', '二')).status, 204);
    assert.equal((await say(page, 3, '丙')).status, 204);
    await tick();
    assert.equal(written(chrome), '');
    assert.equal((await say(page, 1, '甲')).status, 204);
    assert.equal((await say(page, 1, '甲')).status, 204);
    assert.equal((await say(page, 4, '丁')).status, 204);
    await tick();
    assert.equal(written(chrome), '甲乙二丙丁');
    t.mock.timers.tick(5000);
    await tick();
    assert.equal(page.ended, false, '补齐了就不再等');
  });
});

test('输入中间缺一批：短暂等它，等不到就结束这次连接，后面的不做', async t => {
  const { remote, page, chrome } = await opened(t);
  await say(page, 1, '甲');
  await say(page, 3, '丙');
  t.mock.timers.tick(2500);
  await tick();
  assert.equal(page.ended, false);
  await say(page, 4, '丁');
  t.mock.timers.tick(500);
  await tick();
  assert.equal(page.ended, true);
  assert.equal(written(chrome), '甲');
  assert.equal(remote.status.state, 'detached');
  assert.equal((await say(page, 2, '乙')).body.error.code, 'session_gone');
});

test('离前面太远的不收，也说清没收；前面的到了，再发来就照做', async t => {
  const { page, chrome } = await opened(t);
  for (let seq = 2; seq <= 64; seq++) assert.equal((await say(page, seq, '字')).status, 204);
  const far = await say(page, 65, '末');
  assert.deepEqual([far.status, far.body.error.code], [409, 'seq_ahead']);
  await say(page, 1, '头');
  assert.equal((await say(page, 65, '末')).status, 204);
  await tick();
  assert.equal(written(chrome), `头${'字'.repeat(63)}末`);
});

test('画面带上的操作：拍的时候已经做完的才算；滚轮应答以后，网页还要再过一会儿才画上', async t => {
  const { page, chrome } = await opened(t), marks = () => page.frames().at(-1);
  await settled(t, page);
  const come = async (name, taken) => { chrome.frame(name, undefined, undefined, taken); await tick(); await page.ack(marks().number); };
  await page.input([{ type: 'text', text: '甲' }]);
  await tick();
  await come('早', Date.now() - 1);
  assert.deepEqual([marks().first, marks().input], [0, 0]);
  await come('到', Date.now());
  assert.deepEqual([marks().first, marks().input], [1, 1]);
  await page.input([{ type: 'wheel', x: 1, y: 1, dx: 0, dy: 9 }]);
  await tick();
  await come('滚轮早', Date.now() + 11);
  assert.deepEqual([marks().first, marks().input], [0, 0]);
  await come('滚轮到', Date.now() + 12);
  assert.deepEqual([marks().first, marks().input], [2, 2]);
});

test('不对的那批整批不做，后面的也不跳过去做；回执只认发出过的帧', async t => {
  const { page, chrome } = await opened(t), send = (seq, ...events) => page.ask(`/input?session=${page.session}`, { seq, events: [{ type: 'text', text: '错' }, ...events] });
  await say(page, 1, '对');
  assert.equal((await send(2, { type: 'teleport' })).body.error.code, 'unknown_event');
  assert.equal((await send(2, { type: 'mouse', phase: 'down', x: 'a', y: 1 })).body.error.code, 'invalid_input');
  for (const seq of [0, 1.5, 'x']) assert.equal((await send(seq)).body.error.code, 'invalid_input');
  await say(page, 3, '后面的');
  await tick();
  assert.equal(written(chrome), '对');
  assert.equal((await page.ack(1, { trip: 5, operations: [30], local: [3] })).status, 204);
  for (const more of [{ frame: 999 }, { got: [[1]] }, { got: 1 }, { trip: -1 }]) assert.equal((await page.ack(1, more)).body.error.code, 'invalid_input');
  const large = await send(4, { type: 'text', text: 'x'.repeat(600 * 1024) });
  assert.deepEqual([large.status, large.body.error.code], [413, 'too_large']);
  assert.equal((await page.act({ action: 'dance' })).body.error.code, 'unknown_action');
  assert.equal((await page.ask('/nowhere', {})).status, 404);
});

test('回执里的样本超限或不对：只丢样本，帧到了照样算数', async t => {
  const { page, chrome } = await opened(t), lines = [];
  t.mock.method(console, 'error', line => lines.push(line));
  await settled(t, page);
  for (const [i, more] of [{ operations: Array(501).fill(9) }, { operations: [9, 'x'] }, { operations: 9, local: undefined }, { operations: [7], local: [-1] }].entries()) {
    await page.input([{ type: 'text', text: '字' }]);
    await tick();
    // 一帧大到路上只放得下它：下一帧发得出来，就是这次回执收下了。
    chrome.frame(`${i}`.repeat(100_000));
    await tick();
    const { number } = page.frames().at(-1);
    chrome.frame(`${i}后`.repeat(25_000));
    await tick();
    assert.equal(page.frames().at(-1).number, number);
    t.mock.timers.tick(40);
    assert.equal((await page.ack(number, more)).status, 204);
    await tick();
    assert.equal(page.frames().at(-1).number, number + 1);
    t.mock.timers.tick(40);
    await page.ack(number + 1);
  }
  page.leave();
  await tick();
  const { operation, local } = JSON.parse(lines.find(line => line.startsWith('{')));
  assert.deepEqual([operation, local], [{ p50: 7, p95: 7 }, { p50: null, p95: null }]);
});

test('连接结束在日志写一行数字：字段齐全，没有网址、标题、文字与设备名，也看不出好友是谁', async t => {
  for (const [name, caller] of [['机主', PHONE], ['好友', A]]) await t.test(name, async t => {
    const { remote, chromes } = setup(t), lines = [];
    t.mock.method(console, 'error', line => lines.push(line));
    const page = client(remote, caller);
    await page.connect({ width: 1600, height: 1000, dpr: 2, mobile: false });
    await page.view();
    const [chrome] = chromes;
    chrome.frame('开始'.padEnd(5000, '.'));
    await tick();
    await page.ack(1, { trip: 12 });
    t.mock.timers.tick(1);
    await tick();
    await page.act({ action: 'goto', url: 'https://secret.example/path' });
    chrome.emit('Page.frameStartedLoading', { frameId: 't1' }, 's-t1');
    await tick();
    t.mock.timers.tick(800);
    chrome.emit('Page.frameStoppedLoading', { frameId: 't1' }, 's-t1');
    await tick();
    for (let i = 0; i < 4; i++) {
      await page.input([{ type: 'text', text: '私密的字' }]);
      await tick();
      t.mock.timers.tick(20);
      chrome.frame(`帧${i}`);
      await tick();
      t.mock.timers.tick(20);
      await page.ack(page.frames().at(-1).number, { trip: 10 + i, operations: [40 + i], local: [6] });
    }
    t.mock.timers.tick(2000);
    await tick();
    page.leave();
    await tick();
    const told = lines.filter(line => line.startsWith('{'));
    assert.equal(told.length, 1);
    assert.doesNotMatch(told[0], /\n|https?:|secret|example|私密|iPhone|d-1|好友|friend|link:|(.)\1{7}/);
    const { sent, bytes, seconds, ...rest } = JSON.parse(told[0]);
    for (const each of [friend(A).id, friend(A).title]) assert.ok(!told[0].includes(each));
    assert.ok(sent >= 5 && bytes > 0 && seconds === 3, told[0]);
    assert.deepEqual(rest, { event: 'remote-browser.session', end: 'left', width: 1600, height: 1000, dpr: 2, device: 'mac', quality: 'auto',
      operation: { p50: 41, p95: 43 }, trip: { p50: 12, p95: 13 }, browser: { p50: 20, p95: 20 }, local: { p50: 6, p95: 6 }, gap: { p50: 40, p95: 40 },
      fps: 25, dropped: 0, levels: rest.levels, stall: rest.stall, load: 800 });
    assert.deepEqual(Object.keys(rest.levels).sort(), ['30@0.5', '60@1', '85@full']);
  });
});

test('被接管、浏览器退出、关闭、插件停下、停止分享、断开到点：日志各写一行怎么结束的，浏览器关一次，定时器都清掉', async t => {
  const { remote, chromes } = setup(t), lines = [], ends = () => lines.filter(line => line.startsWith('{')).map(line => JSON.parse(line).end);
  t.mock.method(console, 'error', line => lines.push(line));
  // 还没到点、也没清掉的定时器。
  const pending = new Set();
  for (const name of ['setTimeout', 'setInterval']) {
    const set = globalThis[name];
    t.mock.method(globalThis, name, (run, ms) => { const timer = set(() => { if (name === 'setTimeout') pending.delete(timer); run(); }, ms); pending.add(timer); return timer; });
  }
  for (const name of ['clearTimeout', 'clearInterval']) {
    const clear = globalThis[name];
    t.mock.method(globalThis, name, timer => { pending.delete(timer); clear(timer); });
  }
  // 插件停下走的是 `remote.close()`，停止分享走 `remote.ended()`，两个一起来也只收一次；那时心跳、补清晰图、缺着的那批输入都正在等。
  const ended = () => remote.ended({ rootAuthor: author('a') }), closing = (...ways) => async page => {
    await say(page, 2, '乙');
    chromes.at(-1).frame('动');
    await tick();
    assert.equal(pending.size, 3);
    await Promise.all(ways.map(way => way()));
    assert.deepEqual([pending.size, chromes.at(-1).closed, page.ended], [0, 1, true]);
  };
  const stop = () => remote.close(), away = async page => {
    page.leave();
    assert.equal(pending.size, 1);
    t.mock.timers.tick(10 * 60_000);
    await tick();
    assert.deepEqual([pending.size, chromes.at(-1).closed], [0, 1]);
  };
  for (const [caller, end] of [[LOCAL, () => {}], [LOCAL, () => chromes[0].exit()], [LOCAL, page => page.act({ action: 'close' })], [LOCAL, closing(stop)],
    [A, closing(ended)], [A, closing(ended, stop)], [A, closing(stop, ended)], [A, away], [A, () => {}], [LOCAL, away]]) {
    const page = client(remote, caller);
    await page.connect();
    await page.view();
    await end(page);
    await tick();
  }
  assert.deepEqual(ends(), ['taken', 'crashed', 'closed', 'closed', 'stopped', 'stopped', 'closed', 'left', 'busy', 'left']);
});

test('触摸：还有手指在屏幕上时，抬起一根写成移动', async t => {
  const { page, chrome } = await opened(t), a = { id: 1, x: 1, y: 2 }, b = { id: 2, x: 3, y: 4 };
  await page.input([{ type: 'touch', phase: 'start', points: [a] }, { type: 'touch', phase: 'start', points: [a, b] }, { type: 'touch', phase: 'end', points: [b] }, { type: 'touch', phase: 'end', points: [] }]);
  await tick();
  assert.deepEqual(chrome.of('Input.dispatchTouchEvent').map(({ params }) => [params.type, params.touchPoints.length]), [['touchStart', 1], ['touchStart', 2], ['touchMove', 1], ['touchEnd', 0]]);
});

test('双指：每一步、逐根抬起都等做完再问缩放，紧跟着的点按按最新的缩放换算；剩一根时的移动一步不少', async t => {
  let scale = 1;
  const { page, chrome } = await opened(t, { blank: true, answers: { 'Input.dispatchTouchEvent': ({ type }) => type === 'touchStart' ? {} : null, 'Page.getLayoutMetrics': () => ({ cssVisualViewport: { scale } }) } });
  const touch = (phase, ...xs) => ({ type: 'touch', phase, points: xs.map((x, id) => ({ id, x, y: 300 })) });
  const sent = () => chrome.of('Input.dispatchTouchEvent').map(({ params }) => [params.type, ...params.touchPoints.map(point => point.x)]);
  // Chrome 这一步做完，网页的缩放变了。
  const done = async now => { scale = now; chrome.reply('Input.dispatchTouchEvent', {}); await tick(); };
  await page.input([touch('start', 100, 200), touch('move', 80, 220), touch('move', 70, 230), touch('move', 60, 240), touch('end', 60), touch('move', 70), touch('move', 80), touch('end'), touch('start', 200)]);
  await tick();
  assert.deepEqual(sent(), [['touchStart', 100, 200], ['touchMove', 80, 220]]);
  await done(2);
  assert.deepEqual(sent().slice(2), [['touchMove', 30, 120]]);
  await done(2.5);
  assert.deepEqual(sent().slice(3), [['touchMove', 24]]);
  await done(4);
  assert.deepEqual(sent().slice(4), [['touchMove', 17.5], ['touchMove', 20], ['touchEnd']]);
  await done(5);
  assert.deepEqual(sent().slice(7), [['touchStart', 40]]);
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

test('绑定生效：只在那一处已有的隔离环境里各补跑一次；跨域 iframe 的也管，没了的不出错', async t => {
  const { chrome } = await opened(t), ran = () => chrome.of('Runtime.evaluate').map(({ params, session }) => `${session} ${params.contextId}`);
  const context = (id, session, name = 'coda-remote-browser') => chrome.emit('Runtime.executionContextCreated', { context: { id, name } }, session);
  const frame = async sessionId => { chrome.emit('Target.attachedToTarget', { sessionId, targetInfo: { type: 'iframe', targetId: sessionId } }, 's-t1'); await tick(); };
  assert.deepEqual(ran(), [], '先后正常时不多问');
  chrome.answers['Runtime.addBinding'] = null;
  await frame('frame');
  context(1, 's-t1');
  for (const id of [1, 2, 3]) context(id, 'frame');
  context(4, 'frame', '');
  chrome.emit('Runtime.executionContextDestroyed', { executionContextId: 2 }, 'frame');
  await tick();
  chrome.answers['Runtime.evaluate'] = null;
  chrome.reply('Runtime.addBinding', {});
  await tick();
  assert.deepEqual(ran(), ['frame 1', 'frame 3']);
  chrome.reply('Runtime.evaluate', undefined, { message: 'Cannot find context with specified id' });
  await frame('gone');
  context(5, 'gone');
  chrome.emit('Target.detachedFromTarget', { sessionId: 'gone' }, 's-t1');
  await tick();
  assert.deepEqual(ran(), ['frame 1', 'frame 3']);
});

test('上次没装成的记录：连上了就不再算数；正有人在开时来问安装，等它的结论，没有记录就马上答', async t => {
  const said = [], installer = { running: false, failure: null, opened() { said.push('opened'); }, start: async () => ({ state: 'done' }) };
  const { remote, kept } = setup(t, { hold: true, installer });
  const page = client(remote), other = client(remote, PHONE);
  const connecting = page.connect();
  await tick();
  const ask = () => other.ask('/install', {}).then(({ body }) => said.push(body.state));
  ask();
  await tick();
  assert.deepEqual(said.splice(0), ['done'], '没有记录：不等');
  installer.failure = { state: 'failed', reason: '断了' };
  const asked = ask();
  await tick();
  assert.deepEqual(said, []);
  kept.go();
  assert.equal((await connecting).status, 200);
  await asked;
  assert.deepEqual(said, ['opened', 'done']);
});

test('上次没装成的记录删不掉：照样算能打开、连得上，关闭时浏览器正常退出', { skip: process.getuid() === 0 && 'root 不受目录权限限制' }, async t => {
  const state = mkdtempSync(join(tmpdir(), 'remote-browser-record-')), dir = join(state, 'install');
  t.after(() => { chmodSync(dir, 0o700); rmSync(state, { recursive: true, force: true }); });
  const { mock } = t.mock.method(console, 'error', () => {}), failures = () => mock.calls.filter(call => call.arguments[0].includes('安装记录没有删掉')).length;
  const record = given => { mkdirSync(dir, { recursive: true }); chmodSync(dir, 0o700); writeStatus(dir, given); chmodSync(dir, 0o500); };
  const installer = new Installer({ plugin: { state } }, { problem: () => null, check: async () => {}, alive: () => false });
  record({ state: 'running', step: 'try' });
  const { remote, chromes, kept } = setup(t, { installer });
  installer.watch();
  await tick();
  assert.equal(failures(), 1, '装完试开的那次');
  record({ state: 'failed', reason: '断了' });
  assert.deepEqual(await installer.state(), { state: 'done' });
  const page = client(remote);
  assert.equal((await page.connect()).status, 200);
  assert.deepEqual([failures(), readStatus(dir).state], [3, 'failed']);
  await page.act({ action: 'close' });
  assert.deepEqual([chromes.length, chromes[0].closed, kept.live], [1, 1, 0]);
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
  assert.deepEqual(page.events('focus').at(-1), { type: 'focus', editable: true, input: 'email', mode: null, at: 1 });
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

test('网页复制了：字给复制那一刻正在看的设备，读到一半换了设备就不给；不肯定写了的，与上次不同才给', async t => {
  let clip = '甲', hold = false;
  const answers = { 'Runtime.evaluate': ({ expression }) => expression.includes('text => (') ? hold ? null : { result: { value: clip } } : { result: { value: true } } };
  const { remote, page, chrome } = await opened(t, { answers, as: PHONE });
  const told = who => who.events('copied').map(({ text }) => text);
  const copied = async (sure, wait = 30) => {
    chrome.emit('Runtime.bindingCalled', { name: 'codaRemoteBrowserTell', executionContextId: 1, payload: JSON.stringify({ kind: 'copied', sure }) }, 's-t1');
    await tick();
    t.mock.timers.tick(wait);
    // 读一次要与 Chrome 来回好几趟。
    await tick(100);
  };
  await copied(true);
  await copied(true);
  assert.deepEqual(told(page), ['甲', '甲']);
  await copied(false);
  assert.deepEqual(told(page), ['甲', '甲'], '取消了的复制，剪贴板里还是旧的');
  clip = '乙';
  await copied(false);
  assert.deepEqual(told(page), ['甲', '甲', '乙']);
  // 复制完马上弹窗，没说剪贴板变了：弹窗没了自己看，变了才给。
  const dialog = async () => {
    chrome.emit('Page.javascriptDialogOpening', { type: 'alert', message: '已复制', url: 'https://a.example/' }, 's-t1');
    chrome.emit('Page.javascriptDialogClosed', {}, 's-t1');
    await tick();
    t.mock.timers.tick(30);
    await tick(100);
  };
  await dialog();
  assert.equal(told(page).length, 3);
  clip = '弹窗前';
  await dialog();
  assert.deepEqual(told(page).slice(3), ['弹窗前']);
  // 正在读；还没开始读。
  const next = async () => { const other = client(remote, LOCAL); await other.connect(); await other.view(); return other; };
  hold = true;
  await copied(true);
  const second = await next();
  chrome.reply('Runtime.evaluate', { result: { value: '丙' } });
  await tick(100);
  hold = false;
  assert.deepEqual([told(page).length, told(second)], [4, []]);
  clip = '丁';
  await copied(true, 10);
  const third = client(remote, PHONE);
  await third.connect();
  await third.view();
  t.mock.timers.tick(30);
  await tick(100);
  assert.deepEqual([told(second), told(third)], [[], []]);
  await copied(true);
  assert.deepEqual(told(third), ['丁']);
  // 上一台复制完弹的窗，由接管的这台关掉：不给它。
  clip = '戊';
  chrome.emit('Page.javascriptDialogOpening', { type: 'alert', message: '已复制', url: 'https://a.example/' }, 's-t1');
  await tick();
  const fourth = await next();
  chrome.emit('Page.javascriptDialogClosed', {}, 's-t1');
  await tick();
  t.mock.timers.tick(30);
  await tick(100);
  assert.deepEqual([told(third), told(fourth)], [['丁'], []]);
});

test('粘贴带着焦点的编号：还在那一处才插，挪到同样的另一个输入框就不插，说一声', async t => {
  const { page, chrome } = await opened(t), inserted = () => chrome.of('Input.insertText').map(each => each.params.text);
  const focus = async editable => {
    chrome.emit('Runtime.bindingCalled', { name: 'codaRemoteBrowserTell', executionContextId: 1, payload: JSON.stringify({ kind: 'focus', editable, input: editable ? 'text' : null, mode: null }) }, 's-t1');
    await tick();
    return page.events('focus').at(-1).at;
  };
  const nowhere = page.events('focus').at(-1).at, first = await focus(true);
  await page.input([{ type: 'text', text: '甲', at: first }]);
  const second = await focus(true);
  assert.notEqual(second, first);
  await page.input([{ type: 'text', text: '乙', at: first }]);
  await tick();
  assert.equal(page.events('error').at(-1).code, 'focus_moved');
  await page.input([{ type: 'text', text: '丙', at: second }, { type: 'text', text: '丁' }]);
  assert.equal(await focus(false), null);
  await page.input([{ type: 'text', text: '戊', at: second }, { type: 'text', text: '己', at: nowhere }]);
  assert.deepEqual(inserted(), ['甲', '丙', '丁', '己']);
  assert.equal((await page.ask('/input?session=' + page.session, { seq: ++page.seq, events: [{ type: 'text', text: '庚', at: 'x' }] })).status, 400);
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

// 开始传画面先不应答，由用例决定拒绝还是答应；清晰图也不应答，页面收到的只能是画面流的。
async function refusing(t) {
  const env = await opened(t, { answers: { 'Page.startScreencast': null, 'Page.captureScreenshot': null }, blank: true });
  const casts = () => env.chrome.of('Page.startScreencast').map(each => `${each.session} ${each.params.quality}`);
  const answer = async refused => { env.chrome.reply('Page.startScreencast', refused ? undefined : {}, refused ? { message: 'Not attached to an active page' } : undefined); await tick(); };
  const pass = async ms => { t.mock.timers.tick(ms); await tick(); };
  const happen = async (method, params) => { env.chrome.emit(method, params, 's-t1'); await tick(); };
  return { ...env, casts, pass, happen, refuse: () => answer(true), accept: () => answer(false), stalled: () => env.page.events('stalled').map(each => each.reason) };
}
const navigated = ['Page.frameNavigated', { frame: { id: 't1', url: 'https://a.example/' } }], stopped = ['Page.frameStoppedLoading', { frameId: 't1' }];

test('画面流被拒：网页换好了马上再试，没有事件隔一会儿补试，开成了画面照给', async t => {
  const { chrome, page, casts, pass, happen, refuse, accept, stalled } = await refusing(t);
  assert.equal(casts().length, 1);
  await refuse();
  await pass(200);
  assert.equal(casts().length, 2);
  await refuse();
  await happen(...navigated);
  assert.equal(casts().length, 3);
  // 事件比拒绝先到：应答前不重复发，一拒绝就再试。
  await happen(...stopped);
  assert.equal(casts().length, 3);
  await refuse();
  assert.equal(casts().length, 4);
  await accept();
  await happen(...stopped);
  await pass(10_000);
  assert.equal(casts().length, 4);
  chrome.frame('new');
  await tick();
  assert.equal(page.frames().at(-1).jpeg.toString(), 'new');
  assert.deepEqual(stalled(), []);
});

test('画面流还在再试时换档位、切标签页、断开：被取代的那次不再开', async t => {
  await t.test('换档位', async t => {
    const { page, casts, pass, refuse } = await refusing(t);
    await refuse();
    await page.act({ action: 'quality', mode: 'sharp' });
    await pass(1000);
    assert.deepEqual(casts(), ['s-t1 30', 's-t1 80']);
    await refuse();
    await pass(200);
    assert.deepEqual(casts(), ['s-t1 30', 's-t1 80', 's-t1 80']);
  });
  await t.test('切标签页', async t => {
    const { page, casts, pass, happen, refuse } = await refusing(t);
    await refuse();
    await page.act({ action: 'new-tab' });
    await tick();
    await happen(...navigated);
    await pass(1000);
    assert.deepEqual(casts(), ['s-t1 30', 's-t2 30']);
  });
  for (const [when, rejected] of [['等着补试', true], ['还在等应答', false]]) await t.test(`断开（${when}）`, async t => {
    const { page, casts, pass, happen, refuse } = await refusing(t);
    if (rejected) await refuse();
    page.leave();
    await tick();
    if (!rejected) await refuse();
    await happen(...navigated);
    await pass(1000);
    assert.equal(casts().length, 1);
  });
});

test('画面流约 5 秒都开不了：说一次原因，不再定时重试；网页再换或重新连接开成了就恢复', async t => {
  const { remote, page, casts, pass, happen, refuse, accept, stalled } = await refusing(t);
  for (let at = 0; at < 25; at++) { await refuse(); await pass(200); }
  assert.deepEqual(stalled(), []);
  await refuse();
  assert.equal(stalled().length, 1);
  assert.match(stalled()[0], /Not attached to an active page/);
  const { length } = casts();
  await pass(10_000);
  assert.equal(casts().length, length);
  await happen(...navigated);
  await accept();
  assert.deepEqual(stalled().slice(1), [null]);
  const again = client(remote);
  await again.connect();
  await again.view();
  await accept();
  assert.deepEqual(again.events('stalled'), []);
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

// —— 给好友用 ——
const MINUTE = 60_000;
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
  for (const caller of refused) for (const path of ['/connect', '/input?session=x', '/ack?session=x', '/act?session=x']) {
    const { status, body } = await client(remote, caller, { from: friend }).ask(path, { viewport: VIEWPORT }, { as: caller });
    assert.deepEqual([status, body.error.code], [403, 'forbidden'], JSON.stringify(caller));
  }
  for (const caller of [A, friendOf('a', { via: 'm' })]) assert.equal((await client(remote, caller, { from: owner }).ask('/connect', { viewport: VIEWPORT })).status, 403, '好友身份走机主的入口');
  assert.equal(chromes.length, 0);
});

test('插件入口：机主走服务，好友走流；写一条自己的记录，合协议；停止分享交给受控端', async t => {
  const state = mkdtempSync(join(tmpdir(), 'remote-browser-main-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  t.mock.method(console, 'error', () => {});
  const put = [], entries = {};
  const plugin = await load(main, { views: { register() {} }, plugin: { state }, settings: { get: async () => ({}), onChange: () => ({ dispose() {} }) }, put: async (record, value) => { put.push([record, value]); },
    serve: async (id, handler) => { entries.serve = [id, handler]; }, stream: async (...given) => { entries.stream = given; } }, { platform: 'linux', candidates: [], home: state });
  t.after(() => plugin.stop());
  const [definition] = manifest.contributes.protocols, [kind, name, incoming, { ended }] = entries.stream;
  assert.deepEqual([ownedProtocolsProblem(manifest), definitionProblem(definition)], [null, null]);
  assert.deepEqual([kind, name, entries.serve[0]], [definition.name, 'page', 'page']);
  const { streams, audiences: { friend: { give } } } = definition.capabilities.use;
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

test('界面在好友那边：每个请求都走声明给好友的那条流；线路慢时与机主一样先变糊再少帧，画面一直往前，哪一张解不开都一样', async t => {
  const { streams } = manifest.contributes.protocols[0].capabilities.use;
  const html = readFileSync(new URL('../../../plugins/remote-browser/view/browser.html', import.meta.url), 'utf8'), bases = html.match(/coda-view:[^'"`]+/g);
  assert.equal(bases.length, 1);
  // `bad`：第几帧解不开。
  const run = async (caller, from, bad) => {
    const { remote, chromes } = setup(t), routes = new Set(), shown = [], broken = [], gone = () => link.gone(), clock = () => Date.now();
    let wire = 0;
    const fetch = async (address, { method = 'GET', body, signal } = {}) => {
      const [, stream, path] = address.match(/^coda-view:\/\/service\/([^/]+)(\/.*)$/);
      const answer = await remote.handle(new Request(`http://service${path}`, { method, body }), { caller, signal }, from);
      routes.add(`${stream} ${method} ${path.split('?')[0]} ${answer.status}`);
      return answer;
    };
    const receipts = new Receipts({ send: receipt => link.ack(receipt), gone, clock }), outbox = new Outbox({ send: batch => link.input(batch), gone, trip: ms => receipts.measured(ms), clock });
    const latest = new Latest({
      async decode({ number, jpeg }) { if (number === bad) { broken.push(number); throw new Error('坏图'); } return { text: await jpeg.text(), close() {} }; },
      draw({ text }, { number }) { shown.push(text.replace(/\.+$/, '')); receipts.shown(number, { local: 1, operations: [] }); },
      skip: ({ number }) => receipts.done(number),
    });
    const link = new Link({ fetch, base: bases[0], hello: () => ({ viewport: VIEWPORT }), on: { state() {}, event() {}, open() { receipts.start(); outbox.start(); latest.reset(); },
      // 线路每毫秒过 500 字节：一张 200 KB 的要 400 毫秒，路上只放得下它。
      frame(frame) { wire = Math.max(wire, clock()) + frame.size / 500; setTimeout(() => { receipts.got(frame.number, clock()); if (frame.jpeg) latest.push(frame); else receipts.done(frame.number); }, wire - clock()); } } });
    link.start();
    await tick(60);
    t.mock.timers.tick(1);
    await tick();
    await link.act({ action: 'reload' });
    const [chrome] = chromes;
    for (let i = 0; i < 100; i++) {
      outbox.push({ type: 'text', text: '字' });
      chrome.frame(`第${i}帧`.padEnd(200_000, '.'));
      await tick();
      t.mock.timers.tick(40);
      await tick();
    }
    t.mock.timers.tick(400);
    await tick();
    assert.equal(written(chrome), '字'.repeat(100));
    link.stop();
    t.mock.timers.reset();
    return { routes: [...routes].sort(), shown, broken, casts: chrome.of('Page.startScreencast').map(each => each.params.quality) };
  };
  const theirs = await run(A, friend), mine = await run(LOCAL, owner);
  assert.deepEqual(theirs, mine);
  const [stream] = streams;
  assert.deepEqual(theirs.routes, [`${stream} GET /view 200`, `${stream} POST /ack 204`, `${stream} POST /act 200`, `${stream} POST /connect 200`, `${stream} POST /input 204`]);
  // 首帧解不开；慢线路上，路上只放得下一张时中间那张解不开。
  for (const [name, { shown, broken, casts }, bad] of [['都解得开', theirs, []], ['首帧解不开', await run(A, friend, 1), [1]], ['中间一帧解不开', await run(A, friend, 6), [6]]]) await t.test(name, () => {
    const numbers = shown.filter(each => each.startsWith('第')).map(each => parseInt(each.slice(1)));
    assert.deepEqual(broken, bad);
    assert.ok(numbers.length > 5 && numbers.length < 30, `画了 ${numbers.length} 帧：${numbers}`);
    assert.ok(numbers.every((each, i) => !i || each > numbers[i - 1]) && numbers.at(-1) >= 80, `${numbers}`);
    assert.deepEqual([casts[0], casts.at(-1)], [30, 25]);
  });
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
  assert.deepEqual((await joined(remote, B)).answer, BUSY);
  await first.act({ action: 'reload' });
  t.mock.timers.tick(9 * MINUTE);
  await first.input([]);
  await first.ack(1);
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

test('服务没登记成：定时器不留下；再激活照常，停下后也都停了', async t => {
  const state = mkdtempSync(join(tmpdir(), 'remote-browser-state-')), timers = new Set();
  t.after(() => rmSync(state, { recursive: true, force: true }));
  t.mock.method(globalThis, 'setInterval', () => { const timer = {}; timers.add(timer); return timer; });
  t.mock.method(globalThis, 'clearInterval', timer => timers.delete(timer));
  let refused = false;
  const coda = {
    views: { register() {} }, plugin: { state }, settings: { get: async () => ({}), onChange: () => ({ dispose() {} }) }, put: async () => {},
    stream: async () => {},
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

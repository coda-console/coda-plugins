import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identiconPattern, identityTitles } from '@coda-console/protocol/accord';
import { XS_A, XS_B, titleOf as identityTitle } from '../../helpers/accord-keys.mjs';
import { encodeInvite, parseInvite } from '../../../plugins/friends/lib/friends.mjs';
import { KIND_SESSION_READ_NOTICE, createSessionRead } from '../../../plugins/friends/lib/session-read.mjs';
import qrcode from '../../../plugins/friends/view/vendor/qrcode.mjs';
import { deferred, flush, openPage } from '../view-dom.mjs';

const A = { id: 'a', name: 'A' }, B = { id: 'b', name: 'B' }, C = { id: 'c', name: 'C' };
const AUTHOR = `ed25519:${'ab'.repeat(32)}`, ME2 = `ed25519:${'ef'.repeat(32)}`;
const FRIEND = `ed25519:${'12'.repeat(32)}`, OTHER = `ed25519:${'34'.repeat(32)}`, THIRD = `ed25519:${'56'.repeat(32)}`;
const SVG_NS = 'http://www.w3.org/2000/svg';
// 页面读的是目录里的 friends/machine@1：条目的 owner 是写它的那台机器。夹具里带 `unreachable` 的机器是没有这条记录的（没装插件、旧版）。
const entry = { type: 'MODIFIED', entry: { owner: 'a', spec: { author: AUTHOR }, status: { friends: [] } } };
const accord = (status, owner = 'a') => ({ type: 'MODIFIED', entry: { owner, spec: { author: AUTHOR }, status: { friends: [], ...status } } });

// 严格多机的 window.coda：写操作与给模块的消息不指明 machine 就直接拒绝；记下每次发往哪台。读只有一个不带 machine 的目录 watch（friends/machine@1）与一次 coda/machine@1 的 list（谁离线）；
// 页面不查询 Accord 记录；给模块的消息只有「共享」一节的。
// 「共享」一节读写持有方的消息默认都答空；`share` 按消息类型换成自己的答复（返回值就是 value，抛错是明确的拒绝，永不返回是没有回应）。
const SHARE = { 'grants.list': () => ({ grants: [], idempotentRequests: true }), 'proxies.list': () => [], 'ledger.list': () => [], 'grants.targets': () => [], 'agents.list': () => ({ grants: [] }), 'agents.targets': () => [],
  'borrowed.list': () => ({ targets: [] }), 'sessions.list': () => ({ granted: [], received: [] }), 'models.targets': () => [], 'models.received': () => ({ services: [], truncated: false }),
  'sessions.announce': msg => ({ grantId: msg.grantId, state: 'announced' }), 'sessions.unannounce': msg => ({ grantId: msg.grantId, state: 'absent' }) };
// 跨机会话授权的正本：各台的 coda/resource-grant@1（记录 ID 是那台的机器 ID）。页面按记录寻址，写要带调用 id（就是 requestId）；
// `grants(target, op, input)` 换成自己的答复，默认 list 答空、lookup-request 查无；按授权号的 get 从那台的 list 里找，找不到就给那台调用最近答出的那一份。
// `directory` 是空间目录里各种会话记录的条目（按种类）。`modelIds(target, input)` 答 model-router/policy@1 的 models（列服务的型号名），默认答不了。
const RG = 'coda/resource-grant@1';
function strictCoda(page, { silent, sendFail, watch, call, machines = [A], records = machines.filter(m => !m.unreachable).map(m => m.id), offline = [], share = {}, openView, inviteFriend, copy, paste, scanCode, args, friendNodes, removeFriendNode,
  grants = (target, op) => (op === 'list' ? { grants: [] } : { status: 'not-found' }), directory = {}, modelIds = () => { throw Object.assign(new Error('没有这个叶子'), { code: 'not_found' }); } } = {}) {
  const log = { opens: [], sent: [], calls: [], watches: [], lists: [], ownLists: [], copied: [], queries: [], toolbars: [], states: [], invites: [], nodes: [], handlers: [], scans: 0 }, answered = [];
  const got = async (target, { grantId }) => (await grants(target, 'list', {}))?.grants?.find(one => one.grantId === grantId)
    ?? answered.findLast(([id, one]) => id === target.id && one?.grantId === grantId)?.[1];
  const coda = {
    machine: A, machines, args, getState: () => ({}), setState(state) { log.states.push(state); }, on(type, fn) { log.handlers.push([type, fn]); },
    copy: async text => { if (copy) await copy(text); log.copied.push(text); },
    ...(friendNodes ? { friendNodes: async options => { log.nodes.push(['friendNodes', options]); return friendNodes(options); } } : {}),
    ...(removeFriendNode ? { removeFriendNode: async options => { log.nodes.push(['removeFriendNode', options]); return removeFriendNode(options); } } : {}),
    ...(openView ? { open: async (target, options) => { log.opens.push([target, options]); return openView(target, options); } } : {}),
    ...(paste ? { paste: async () => paste() } : {}),
    ...(scanCode ? { scanCode: async () => { log.scans++; return scanCode(); } } : {}),
    ...(inviteFriend ? { inviteFriend: async options => { log.invites.push(options); return inviteFriend(options); } } : {}),
    toolbar: async items => { log.toolbars.push(items); }, header: async () => {},
    async postMessage(msg, options) {
      if (!options?.machine) throw new Error('这一页有几台机器，postMessage 须指明 machine');
      if (sendFail?.(msg)) throw new Error('桥不可用');
      log.sent.push({ msg, machine: options.machine });
      const answer = { ...SHARE, ...share }[msg.type];
      if (answer && options.machine !== silent) setImmediate(async () => {
        let reply;
        try { reply = { ok: true, value: await answer(msg, options.machine) }; } catch (e) { reply = { ok: false, error: e.message, effects: e.effects, code: e.code, routed: e.routed }; }
        page.reply({ type: 'reply', rid: msg.rid, ...reply }, { id: options.machine });
      });
    },
    watch(kind, cb, selector, options) {
      if (options?.machine) throw new Error('目录聚合视图的 watch 不带 machine');
      log.watches.push({ kind, cb });
      // 目录给出的现有记录先逐条交完（ADDED），watch 才返回；`records` 是有记录的机器。
      for (const owner of records) cb({ type: 'ADDED', entry: { owner, spec: { author: AUTHOR }, status: { friends: [] } } });
      return watch ? watch(kind, log) : Promise.resolve({ dispose() {} });
    },
    async list(kind, filter, options) {
      log.lists.push(kind);
      if (options?.machine) log.ownLists.push([kind, options.machine]);
      if (kind === 'coda/machine@1') return [...offline.map(id => ({ id, status: { offline: true } })), ...directory[kind] ?? []];
      // 只取一次：有的测试用一次性的 getter 按顺序给目录。
      const value = directory[kind];
      if (value instanceof Error) throw value;
      return options?.machine ? (await value ?? []).filter(entry => entry.owner?.toLowerCase() === options.machine.toLowerCase()) : value ?? [];
    },
    async query(target, op, params) {
      log.queries.push({ target, op, params });
      if (target.kind === 'model-router/policy@1') return modelIds(target, params);
      return target.kind !== RG ? { records: [] } : op === 'get' ? got(target, params) : grants(target, op, params);
    },
    async call(target, op, input, options) {
      if (target.kind === RG) {
        if (!options?.id) throw new Error('机主经页面写资源授权须给调用 id：它是这次写的 requestId');
        log.calls.push({ op, input, machine: target.id, id: options.id });
        const reply = await grants(target, op, input, options);
        answered.push([target.id, reply]);
        return reply;
      }
      if (!options?.machine) throw new Error('这一页有几台机器，call 须指明 machine');
      log.calls.push({ op, input, machine: options.machine });
      return call ? call(input, options) : {};
    },
  };
  return { coda, log };
}
// 页面要在 coda 之前建好 reply，所以先占位再接上。
async function open(t, options) {
  const holder = {};
  const { coda, log } = strictCoda({ reply: (...args) => holder.page.reply(...args) }, options);
  holder.page = await openPage(t, 'plugins/friends/view/app.mjs', coda);
  await flush();
  return { page: holder.page, log };
}

// 假 DOM 里 class 属性与 className 分开存：h() 写的是属性，页面后来改的是 className。
const cls = n => n.className || n.attrs.class || '';
const scrims = page => page.all(n => cls(n) === 'scrim'); // 好友详情、添加好友、授予选择框
const buttonIn = (page, node, label) => page.all(n => n.tag === 'button' && n.textContent === label, node)[0];
const tiles = page => page.all(n => n.tag === 'button' && cls(n).startsWith('f-tile'));
const heroes = page => page.all(n => n.tag === 'section' && cls(n).startsWith('hero'));
// 几台电脑时每台一节（class machine），标题是电脑名；全空间的好友列表另成一节「好友」。
const machineSections = page => page.all(n => n.tag === 'section' && cls(n) === 'machine');
const sectionTitles = page => machineSections(page).map(section => page.all(n => n.tag === 'h2' && cls(n) === 'sec', section)[0].children[0]);
const addButtons = page => page.all(n => n.tag === 'button' && n.textContent === '添加好友');
const callsOf = (log, op) => log.calls.filter(c => c.op === op).map(c => [c.input, c.machine]);
const feed = (log, machine, status, author = AUTHOR) => log.watches[0].cb({ type: 'MODIFIED', entry: { owner: machine, spec: { author }, status: { friends: [], ...status } } });
const identiconCells = (page, node) => page.all(n => n.tag === 'rect', page.all(n => n.tag === 'svg', node)[0]).length;

test('the hero shows the key-derived nickname, the identicon and the key code, with no card editing, and the status strip shows the counts and certificate', async t => {
  const { page, log } = await open(t);
  assert.ok(heroes(page)[0].textContent.includes(identityTitle(AUTHOR)) && !page.text().includes('读取中…'), 'the directory gives everything at once: no reading placeholder');
  const friends = [{ node: 'n1', author: FRIEND, bound: true }, { node: 'n2', author: OTHER }, { node: 'n3', author: THIRD, conflict: true }];
  log.watches[0].cb(accord({ certificate: { active: true, until: Date.UTC(2030, 0, 2, 3, 4) }, friends }));
  await flush();
  const [hero] = heroes(page);
  for (const part of [identityTitle(AUTHOR), '我的身份', 'ed25519:abababab', '1 位已互认', '1 冲突', '1 待互认', '可发布', '证书有效至']) assert.ok(hero.textContent.includes(part), part);
  assert.match(identityTitle(AUTHOR), / #\d{4}$/);
  const icon = page.all(n => n.tag === 'svg', hero)[0];
  assert.equal(icon.namespaceURI, SVG_NS);
  assert.equal(identiconCells(page, hero), identiconPattern(AUTHOR).flat().filter(Boolean).length);
  assert.equal(cls(page.all(n => cls(n).startsWith('av '), hero)[0]), 'av lg k-identicon');
  for (const gone of ['编辑名片', '更换头像', '还没有名片']) assert.ok(!page.text().includes(gone), gone);
  assert.deepEqual(page.all(n => n.tag === 'input' && ['file', 'text'].includes(n.attrs.type) && !n.attrs.placeholder), []);
  buttonIn(page, hero, 'ed25519:abababab… · 复制').fire('click');
  await flush();
  assert.deepEqual(log.copied, [AUTHOR]);
  assert.ok(heroes(page)[0].textContent.includes('公钥已复制'));

  log.watches[0].cb(accord({ certificate: { active: false } }));
  await flush();
  for (const part of ['需要证书', '代签证书', '0 位已互认', '还没有好友']) assert.ok(heroes(page)[0].textContent.includes(part), part);
  log.watches[0].cb({ type: 'MODIFIED', entry: { owner: 'a', spec: { author: null }, status: { certificate: null, friends: [] } } });
  await flush();
  const text = heroes(page)[0].textContent;
  assert.ok(text.includes('未建身份') && text.includes('设置 › 身份') && text.includes('还没有 Accord 身份'));
  assert.ok(!text.includes('ed25519:') && !text.includes('还没有名片'));
});

test('the page reads only the local Accord entry: it asks for no profile or card records, sends no module messages until a friend detail opens, and has no refresh toolbar', async t => {
  const { page, log } = await open(t);
  log.watches[0].cb(accord({ friends: [{ node: 'n1', author: FRIEND, bound: true }] }));
  await flush();
  assert.deepEqual(log.queries.map(q => [q.target, q.op, q.params.state]), [[{ kind: RG, id: 'a' }, 'list', 'active']], 'only the live session grants held here, read once');
  assert.deepEqual(log.sent, []);
  assert.deepEqual(log.toolbars, []);
  assert.equal(tiles(page).length, 1);
});

test('a friend is titled by the nickname of their key and gets its identicon, built as SVG nodes; a pending friend without a key shows the node name and a first-character mark', async t => {
  const { page, log } = await open(t);
  log.watches[0].cb(accord({ friends: [{ node: 'n1', author: FRIEND, bound: true }, { node: 'qing-mac', bound: false, updatedAt: 1 }] }));
  await flush();
  const [pending, bound] = tiles(page);
  assert.ok(bound.textContent.includes(identityTitle(FRIEND)) && bound.textContent.includes('@12121212') && bound.textContent.includes('已互认'));
  const icon = page.all(n => n.tag === 'svg', bound)[0];
  assert.equal(icon.namespaceURI, SVG_NS);
  const cells = page.all(n => n.tag === 'rect', icon);
  assert.equal(cells.length, identiconPattern(FRIEND).flat().filter(Boolean).length);
  assert.ok(cells.every(cell => cell.namespaceURI === SVG_NS));
  assert.deepEqual(page.all(n => n.tag === 'img', bound), []);
  assert.ok(pending.textContent.includes('qing-mac') && pending.textContent.includes('密钥未互认') && pending.textContent.includes('待互认'));
  assert.equal(page.all(n => cls(n) === 'av sm k-monogram', pending)[0].textContent, 'Q');
  assert.deepEqual(page.all(n => n.tag === 'img'), []);
});

test('the friend detail shows the derived nickname, identicon, full key and status, re-handshakes, and removes only after a second confirmation; it has no note field', async t => {
  const { page, log } = await open(t);
  log.watches[0].cb(accord({ friends: [{ node: 'n1', author: FRIEND, bound: true, peerNode: 'qing-mac' }] }));
  await flush();
  tiles(page)[0].fire('click');
  const detail = scrims(page)[0];
  assert.equal(detail.hidden, false);
  for (const part of [identityTitle(FRIEND), FRIEND, 'qing-mac', '已互认']) assert.ok(detail.textContent.includes(part), part);
  assert.equal(identiconCells(page, detail), identiconPattern(FRIEND).flat().filter(Boolean).length);
  for (const gone of ['本机备注', '保存', '清空', '原名']) assert.ok(!detail.textContent.includes(gone), gone);
  assert.deepEqual(page.all(n => n.tag === 'input', detail), []);
  buttonIn(page, detail, '复制公钥').fire('click');
  await flush();
  assert.deepEqual(log.copied, [FRIEND]);

  buttonIn(page, detail, '重新互认').fire('click');
  await flush();
  assert.deepEqual(log.calls.map(c => [c.op, c.input, c.machine]), [['handshake', { node: 'n1', peerNode: 'qing-mac' }, 'a']]);
  assert.ok(detail.textContent.includes('互认完成'));

  buttonIn(page, detail, '移除好友…').fire('click');
  assert.ok(!log.calls.some(c => c.op === 'remove'), 'one click does not remove');
  buttonIn(page, detail, '取消').fire('click');
  assert.ok(!detail.textContent.includes('确定吗'));
  buttonIn(page, detail, '移除好友…').fire('click');
  buttonIn(page, detail, '移除好友').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'remove').map(c => [c.input.node, c.machine]), [['n1', 'a']]);
  assert.equal(detail.hidden, true);
});

const MACHINE_1 = `ed25519:${'77'.repeat(32)}`, MACHINE_2 = `ed25519:${'88'.repeat(32)}`;
const channelsIn = (page, detail) => page.all(n => n.tag === 'li' && cls(n).includes('conn'), detail);

test('channels of one author are one tile with the connection count; counts, hero strip and section count are per friend; a lone channel keeps the old subtitle', async t => {
  const { page, log } = await open(t);
  log.watches[0].cb(accord({ friends: [
    { node: 'link:1', author: FRIEND, bound: true, peerNode: 'p', updatedAt: 1 }, { node: 'node:p', author: FRIEND, bound: true, peerNode: 'p', updatedAt: 2 },
    { node: 'n3', author: OTHER, bound: true }, { node: 'q1', bound: false }, { node: 'q2', bound: false }] }));
  await flush();
  assert.equal(tiles(page).length, 4, 'two keyless pending channels stay apart and do not join the keyed friends');
  const merged = tiles(page).find(tile => tile.textContent.includes(identityTitle(FRIEND)));
  assert.ok(merged.textContent.includes('@12121212 · 2 条连接') && !merged.textContent.includes('待互认）'));
  assert.ok(merged.attrs['aria-label'].includes('2 条连接'));
  const lone = tiles(page).find(tile => tile.textContent.includes(identityTitle(OTHER)));
  assert.ok(lone.textContent.includes('@34343434') && !lone.textContent.includes('条连接'));
  assert.ok(!lone.attrs['aria-label'].includes('条连接'));
  assert.equal(tiles(page).filter(tile => tile.textContent.includes('密钥未互认')).length, 2);
  assert.ok(heroes(page)[0].textContent.includes('2 位已互认') && heroes(page)[0].textContent.includes('2 待互认'));
  assert.equal(page.all(n => n.tag === 'span' && cls(n) === 'count' && n.textContent === '4').length, 1);
});

test('merged status: bound with a pending channel stays bound and says how many wait, and still allows granting; a conflict is not hidden; all pending stays pending', async t => {
  const { page, log } = await open(t);
  log.watches[0].cb(accord({ friends: [
    { node: 'a1', author: FRIEND, bound: true, updatedAt: 3 }, { node: 'a2', author: FRIEND, bound: false, updatedAt: 4 },
    { node: 'b1', author: OTHER, bound: true, updatedAt: 1 }, { node: 'b2', author: OTHER, bound: true, conflict: true, updatedAt: 2 },
    { node: 'c1', author: THIRD, bound: false }, { node: 'c2', author: THIRD, bound: false }] }));
  await flush();
  const [conflict, pending, bound] = tiles(page);
  assert.ok(conflict.textContent.includes('密钥冲突') && conflict.textContent.includes('2 条连接'));
  assert.ok(pending.textContent.includes('待互认') && pending.textContent.includes('@56565656 · 2 条连接') && !pending.textContent.includes('（'));
  assert.ok(bound.textContent.includes('已互认') && bound.textContent.includes('@12121212 · 2 条连接（1 待互认）'));
  assert.ok(heroes(page)[0].textContent.includes('1 位已互认') && heroes(page)[0].textContent.includes('1 冲突') && heroes(page)[0].textContent.includes('1 待互认'));
  bound.fire('click');
  await flush();
  const detail = scrims(page)[0];
  assert.equal(buttonIn(page, detail, '授予…').attrs.disabled === undefined, true, 'a bound channel is enough to grant');
  assert.deepEqual(channelsIn(page, detail).map(li => li.textContent.includes('待互认')), [false, true], 'the bound channel first, then the pending one');
  conflict.fire('click');
  assert.ok(scrims(page)[0].textContent.includes('密钥与之前互认的不一致'));
});

test('a multi-connection detail shares the key and lists each connection with what tells them apart, and hides the single-connection actions', async t => {
  const { page, log } = await open(t);
  log.watches[0].cb(accord({ friends: [
    { node: 'link:a', author: FRIEND, bound: true, peerNode: 'pm', scope: 's1', machine: MACHINE_1, updatedAt: 2 },
    { node: 'node:pm', author: FRIEND, bound: true, peerNode: 'pm', scope: 's2', machine: MACHINE_2, updatedAt: 1 }] }));
  await flush();
  tiles(page)[0].fire('click');
  const detail = scrims(page)[0];
  assert.ok(detail.textContent.includes(FRIEND));
  assert.equal(page.all(n => n.tag === 'button' && n.textContent === '复制公钥', detail).length, 1);
  for (const gone of ['移除好友…', '节点']) assert.ok(!detail.textContent.includes(gone), gone);
  const rows = channelsIn(page, detail);
  assert.equal(rows.length, 2);
  assert.ok(rows[0].textContent.startsWith('pm') && rows[0].textContent.includes('link:a') && rows[0].textContent.includes('机器 @77777777') && rows[0].textContent.includes('s1'));
  assert.ok(rows[1].textContent.includes('node:pm') && rows[1].textContent.includes('机器 @88888888') && rows[1].textContent.includes('s2'));
  assert.ok(rows.every(li => li.textContent.includes('已互认')));
  assert.ok(page.all(n => n.tag === 'span' && cls(n) === 'count' && n.textContent === '2', detail).length >= 1);
  buttonIn(page, detail, '复制公钥').fire('click');
  await flush();
  assert.ok(detail.textContent.includes('公钥已复制'));
});

test('connections that differ in nothing but the channel key show no machine or scope', async t => {
  const { page, log } = await open(t);
  log.watches[0].cb(accord({ friends: [{ node: 'link:a', author: FRIEND, bound: true, peerNode: 'pm', scope: 's', updatedAt: 2 }, { node: 'link:b', author: FRIEND, bound: true, peerNode: 'pn', scope: 's', machine: MACHINE_1 }] }));
  await flush();
  tiles(page)[0].fire('click');
  const text = scrims(page)[0].textContent;
  assert.ok(text.includes('link:a') && text.includes('link:b') && !text.includes('机器 @') && !text.includes('· s'));
});

test('on a multi-connection detail each connection re-handshakes and removes on its own; removing one keeps the dialog on the rest, removing the last closes it', async t => {
  const { page, log } = await open(t);
  const both = [{ node: 'link:a', author: FRIEND, bound: true, peerNode: 'pm', updatedAt: 2 }, { node: 'node:pm', author: FRIEND, bound: false, conflict: false, peerNode: 'pm', updatedAt: 1 }];
  log.watches[0].cb(accord({ friends: both }));
  await flush();
  tiles(page)[0].fire('click');
  const detail = scrims(page)[0];
  // 已互认的排在待互认之前：[link:a, node:pm]
  buttonIn(page, channelsIn(page, detail)[1], '重新互认').fire('click');
  await flush();
  assert.deepEqual(log.calls.map(c => [c.op, c.input]), [['handshake', { node: 'node:pm', peerNode: 'pm' }]]);
  assert.ok(channelsIn(page, detail)[1].textContent.includes('互认完成') && !channelsIn(page, detail)[0].textContent.includes('互认完成'));

  buttonIn(page, channelsIn(page, detail)[0], '移除…').fire('click');
  assert.ok(channelsIn(page, detail)[0].textContent.includes('移除这条连接后不再经它同步，确定吗？'));
  assert.ok(!channelsIn(page, detail)[1].textContent.includes('确定吗'));
  buttonIn(page, detail, '取消').fire('click');
  assert.ok(!detail.textContent.includes('确定吗'));
  buttonIn(page, channelsIn(page, detail)[0], '移除…').fire('click');
  buttonIn(page, detail, '移除这条连接').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'remove').map(c => c.input), [{ node: 'link:a' }]);
  assert.equal(detail.hidden, false, 'a connection is left, so the dialog stays');
  // 推送还没到：被移除的连接还在表里，保持不可操作；另一条不受影响。
  const [removed, rest] = channelsIn(page, detail);
  assert.equal(removed.textContent.includes('link:a'), true);
  for (const label of ['重新互认', '移除…']) {
    assert.notEqual(buttonIn(page, removed, label).attrs.disabled, undefined, `${label} stays disabled on the removed connection`);
    assert.equal(buttonIn(page, rest, label).attrs.disabled, undefined, `${label} stays usable on the other connection`);
  }
  assert.ok(removed.textContent.includes('正在移除…'));
  log.watches[0].cb(accord({ friends: [both[1]] }));
  await flush();
  assert.equal(detail.hidden, false);
  assert.ok(detail.textContent.includes(identityTitle(FRIEND)) && channelsIn(page, detail).length === 0, 'one connection left is shown as a single connection again');
  buttonIn(page, detail, '移除好友…').fire('click');
  buttonIn(page, detail, '移除好友').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'remove').map(c => c.input), [{ node: 'link:a' }, { node: 'node:pm' }]);
  assert.equal(detail.hidden, true);
});

test('the open detail follows its friend by key; a keyless pending channel that gets its key mid-way keeps the dialog and reads its shares', async t => {
  const { page, log } = await open(t);
  log.watches[0].cb(accord({ friends: [{ node: 'q1', bound: false }] }));
  await flush();
  tiles(page)[0].fire('click');
  const detail = scrims(page)[0];
  assert.ok(detail.textContent.includes('密钥未互认'));
  log.watches[0].cb(accord({ friends: [{ node: 'q1', author: FRIEND, bound: true }, { node: 'q2', author: FRIEND, bound: true }] }));
  await flush();
  assert.equal(detail.hidden, false);
  assert.ok(detail.textContent.includes(FRIEND) && channelsIn(page, detail).length === 2);
  assert.ok(log.sent.some(c => c.msg.type === 'proxies.list'), 'the shares of the key are read');
  log.watches[0].cb(accord({ friends: [] }));
  await flush();
  assert.equal(detail.hidden, true);
});

// 添加好友弹层的「接受邀请」页：一个输入框、「粘贴」「扫码」，识别后只显示邀请人与剩余时间。邀请带一次性口令 bindingToken，口令不进任何输入框。
const TOKEN_TEXT = 'bt-once-7f3a91c2d0e8';
const HOUR = 3_600_000;
const inviteJson = (extra = {}) => JSON.stringify({ control: 'https://control.example', authKey: 'tskey-secret', bindingToken: TOKEN_TEXT, peerNode: 'node-5d2a8f', ...extra });
const inviteCode = (extra = {}) => encodeInvite({ control: 'https://control.example', authKey: 'tskey-secret', bindingToken: TOKEN_TEXT, peerNode: 'node-5d2a8f', author: FRIEND, expires: Date.now() + 5 * HOUR - 60_000, ...extra });
const acceptForm = (page, scrim) => ({
  paste: page.all(n => n.tag === 'textarea', scrim)[0],
  pasteButton: buttonIn(page, scrim, '粘贴'),
  scanButton: buttonIn(page, scrim, '扫码'),
  submit: buttonIn(page, page.all(n => cls(n) === 'dlg-foot', scrim)[0], '接受邀请'),
  again: page.all(n => n.tag === 'button' && cls(n) === 'link', scrim)[0],
  card: page.all(n => cls(n) === 'found', scrim)[0],
  inputs: page.all(n => n.tag === 'input', scrim),
});
const pasteInvite = (form, text) => { form.paste.value = text; form.paste.fire('input'); };
// 后端的替身：照 main 上的规则，bindingToken 缺 peerNode 时拒。
const backend = (accept = () => ({ node: 'n9' })) => input => {
  if (input.control === undefined) return {};
  if (input.bindingToken && !input.peerNode) throw Object.assign(new Error('invalid_input'), { effects: 'none' });
  return accept(input);
};
const everywhere = (page, log, form) => [page.text(), form.paste.value, ...form.inputs.map(n => n.value), JSON.stringify(log.states), JSON.stringify(log.sent), JSON.stringify(log.copied)].join('\n');
const SECRETS = [TOKEN_TEXT, 'tskey-secret', 'https://control.example'];
const hasNoSecret = (page, log, form) => SECRETS.every(secret => !everywhere(page, log, form).includes(secret));
const openAccept = async (t, options) => {
  const { page, log } = await open(t, { call: backend(), ...options });
  page.button('添加好友').fire('click');
  const invite = scrims(page)[1];
  buttonIn(page, invite, '接受邀请').fire('click');
  return { page, log, invite, form: acceptForm(page, invite) };
};

test('a conflicting friend is flagged in the detail, and a failed handshake says why', async t => {
  const { page, log } = await open(t, { call: () => { throw new Error('对方不在线'); } });
  log.watches[0].cb(accord({ friends: [{ node: 'n1', author: FRIEND, bound: true, conflict: true }] }));
  await flush();
  tiles(page)[0].fire('click');
  const detail = scrims(page)[0];
  assert.ok(detail.textContent.includes('密钥与之前互认的不一致'));
  buttonIn(page, detail, '重新互认').fire('click');
  await flush();
  assert.ok(detail.textContent.includes('互认失败：对方不在线'));
});

test('a pasted code shows who invites and how long is left, with none of the fields; accepting clears the credentials, then accepts, handshakes and says they are friends', async t => {
  const gate = deferred();
  const { page, log, invite, form } = await openAccept(t, { call: input => (input.control ? gate.promise : {}) });
  assert.equal(form.paste.attrs.placeholder, '粘贴对方发来的邀请码');
  assert.equal(form.card.hidden, true);
  pasteInvite(form, inviteCode());
  assert.equal(form.card.hidden, false);
  assert.ok(form.card.textContent.includes(identityTitle(FRIEND)) && form.card.textContent.includes('邀请你成为好友 · 还有 5 小时过期'));
  assert.equal(identiconCells(page, form.card), identiconPattern(FRIEND).flat().filter(Boolean).length, 'the inviter has the identicon of the key');
  assert.deepEqual(form.inputs, [], 'no field to check');
  for (const gone of ['control', 'authKey', 'linkId', 'peerNode', 'scope']) assert.ok(!invite.textContent.includes(gone), gone);
  assert.ok(hasNoSecret(page, log, { ...form, paste: { value: '' } }), 'the card shows no credential');
  assert.deepEqual(log.calls, [], 'recognizing sends nothing');
  form.submit.fire('click');
  assert.equal(form.paste.value, '', 'the input is empty before anything is awaited');
  assert.ok(hasNoSecret(page, log, form));
  assert.ok(invite.textContent.includes('正在接受邀请'));
  gate.resolve({ node: 'n9' });
  await flush();
  assert.deepEqual(log.calls.map(c => c.op), ['accept', 'handshake']);
  const [accept, handshake] = log.calls;
  assert.deepEqual([accept.input.control, accept.input.authKey, accept.input.bindingToken, accept.input.peerNode, accept.input.scope],
    ['https://control.example', 'tskey-secret', TOKEN_TEXT, 'node-5d2a8f', 'coda-tailnet/https://control.example']);
  assert.ok(!('inviter' in accept.input) && !('expires' in accept.input), 'what only the page shows is not handed to accept');
  assert.deepEqual(handshake.input, { node: 'n9', peerNode: 'node-5d2a8f' }, 'the handshake does not carry the token');
  assert.ok(form.card.textContent.includes('已成为好友') && form.card.textContent.includes(identityTitle(FRIEND)));
  assert.ok(hasNoSecret(page, log, form));
  form.submit.fire('click');
  await flush();
  assert.equal(log.calls.filter(c => c.op === 'accept').length, 1, 'a second click has no credential to hand out');
  page.dispatch('keydown', { key: 'Escape' });
  assert.equal(invite.hidden, true);
  page.button('添加好友').fire('click');
  invite.fire('click');
  assert.equal(invite.hidden, true, 'a click on the backdrop closes it');
});

test('an old JSON invite is still recognized and accepted: no inviter, so the card says 对方, and no expiry is claimed', async t => {
  const { page, log, form } = await openAccept(t);
  pasteInvite(form, inviteJson({ scope: 'coda-tailnet/https://control.example', hostname: 'h1', peerPort: 8443 }));
  assert.ok(form.card.textContent.includes('对方') && form.card.textContent.includes('邀请你成为好友') && !form.card.textContent.includes('过期'));
  assert.equal(page.all(n => cls(n) === 'av lg k-monogram', form.card)[0].textContent, '对');
  form.submit.fire('click');
  await flush();
  const accept = log.calls.find(c => c.op === 'accept');
  assert.deepEqual([accept.input.bindingToken, accept.input.peerNode, accept.input.control, accept.input.authKey, accept.input.hostname, accept.input.peerPort],
    [TOKEN_TEXT, 'node-5d2a8f', 'https://control.example', 'tskey-secret', 'h1', 8443]);
  assert.ok(form.card.textContent.includes('已成为好友'));
  assert.ok(hasNoSecret(page, log, form));
});

test('the remaining time is in hours, or minutes in the last hour; a code whose inviter is not a key shows 对方', async t => {
  const { form } = await openAccept(t);
  pasteInvite(form, inviteCode({ expires: Date.now() + 23 * HOUR + 1000 }));
  assert.ok(form.card.textContent.includes('还有 24 小时过期'));
  pasteInvite(form, inviteCode({ expires: Date.now() + 20 * 60_000 }));
  assert.ok(form.card.textContent.includes('还有 20 分钟过期'));
  pasteInvite(form, inviteCode({ author: 'not-a-key' }));
  assert.ok(form.card.textContent.includes('对方'));
});

test('an expired code says so and sends nothing; one that runs out before the click is refused the same way', async t => {
  const { page, log, invite, form } = await openAccept(t);
  pasteInvite(form, inviteCode({ expires: Date.now() - 1000 }));
  assert.ok(invite.textContent.includes('这个邀请码已经过期，请对方重新生成'));
  assert.equal(form.card.hidden, true);
  form.submit.fire('click');
  await flush();
  assert.deepEqual(log.calls, []);
  const now = Date.now, soon = now() + 2000;
  t.after(() => { Date.now = now; });
  pasteInvite(form, inviteCode({ expires: soon }));
  assert.equal(form.card.hidden, false);
  Date.now = () => soon + 1;
  form.submit.fire('click');
  await flush();
  assert.deepEqual(log.calls, []);
  assert.ok(invite.textContent.includes('这个邀请码已经过期，请对方重新生成'));
  assert.equal(form.paste.value, '');
  assert.ok(hasNoSecret(page, log, form));
});

test('a code that expires at 0 counts as expired: nothing is sent', async t => {
  const { page, log, invite, form } = await openAccept(t);
  pasteInvite(form, inviteCode({ expires: 0 }));
  assert.ok(invite.textContent.includes('这个邀请码已经过期，请对方重新生成'));
  assert.equal(form.card.hidden, true);
  form.submit.fire('click');
  await flush();
  assert.deepEqual(log.calls, []);
  assert.ok(hasNoSecret(page, log, { ...form, paste: { value: '' } }));
});

test('the card follows the identity the handshake really made: the same one is 已成为好友, a different one is named as such, and a handshake that gives none keeps the coded inviter', async t => {
  const same = await openAccept(t, { call: input => (input.control ? { node: 'n9' } : { author: FRIEND }) });
  pasteInvite(same.form, inviteCode());
  same.form.submit.fire('click');
  await flush();
  assert.ok(same.form.card.textContent.includes('已成为好友') && same.form.card.textContent.includes(identityTitle(FRIEND)));

  const other = await openAccept(t, { call: input => (input.control ? { node: 'n9' } : { author: OTHER }) });
  pasteInvite(other.form, inviteCode());
  assert.ok(other.form.card.textContent.includes(identityTitle(FRIEND)), 'before the handshake the coded inviter is shown as is');
  other.form.submit.fire('click');
  await flush();
  const text = other.form.card.textContent;
  assert.ok(text.includes(`互认出的身份是 ${identityTitle(OTHER)}，和邀请码里写的 ${identityTitle(FRIEND)} 不一样`));
  assert.ok(!text.includes('已成为好友'));
  assert.equal(identiconCells(other.page, other.form.card), identiconPattern(OTHER).flat().filter(Boolean).length, 'shown as the real identity');

  const none = await openAccept(t);
  pasteInvite(none.form, inviteCode());
  none.form.submit.fire('click');
  await flush();
  assert.ok(none.form.card.textContent.includes('已成为好友') && none.form.card.textContent.includes(identityTitle(FRIEND)));
});

test('while accepting, the input, paste, scan and accept are all disabled and a paste or scan answer that arrives meanwhile is dropped', async t => {
  const gate = deferred(), clip = deferred();
  const { page, log, form } = await openAccept(t, { call: input => (input.control ? gate.promise : {}), paste: () => clip.promise, scanCode: () => inviteCode({ author: OTHER }) });
  const controls = () => [form.paste, form.pasteButton, form.scanButton, form.submit].map(n => n.disabled);
  pasteInvite(form, inviteCode());
  assert.deepEqual(controls(), [false, false, false, false]);
  form.submit.fire('click');
  await flush();
  assert.deepEqual(controls(), [true, true, true, true]);
  form.pasteButton.fire('click');
  form.scanButton.fire('click');
  clip.resolve(inviteCode({ author: THIRD }));
  await flush();
  assert.equal(form.paste.value, '', 'nothing was put into the input');
  assert.ok(form.card.textContent.includes(identityTitle(FRIEND)) && !form.card.textContent.includes(identityTitle(THIRD)) && !form.card.textContent.includes(identityTitle(OTHER)), 'the card did not change');
  gate.resolve({ node: 'n9' });
  await flush();
  assert.ok(form.card.textContent.includes('已成为好友'));
  assert.deepEqual(controls(), [false, false, false, false], 'free again once the handshake is over');
  assert.equal(log.calls.filter(c => c.op === 'accept').length, 1);
  assert.ok(hasNoSecret(page, log, form));
});

function assertAcceptRefused(page, log, invite, form, code) {
  assert.ok(!invite.hidden && !form.paste.parentNode.hidden && !form.paste.hidden);
  const text = form.paste.parentNode.textContent;
  assert.ok(!/没(?:有)?用掉|未使用|仍然?有效|还能用|重新粘贴|重试|接受邀请的结果不明/.test(text), '明确拒绝不推断邀请码可用，也不引导重交');
  assert.ok(text.includes('本次没有接受邀请：forbidden') && text.includes('入网码和口令已清空'));
  assert.ok(/此前.*未确认.*先核对好友列表和通道状态/.test(text));
  assert.equal(form.paste.value, '');
  assert.equal(form.card.hidden, true);
  assert.ok(hasNoSecret(page, log, form) && !everywhere(page, log, form).includes(code));
}

test('when accept is refused the credentials are cleared and not shown in the error either, and they are not handed out a second time', async t => {
  let fail = true;
  const { page, log, invite, form } = await openAccept(t, { call: backend(() => { if (fail) throw Object.assign(new Error('forbidden'), { effects: 'none' }); return { node: 'n9' }; }) });
  const code = inviteCode();
  pasteInvite(form, code);
  form.submit.fire('click');
  await flush();
  assertAcceptRefused(page, log, invite, form, code);
  fail = false;
  form.submit.fire('click');
  await flush();
  assert.deepEqual(log.calls.map(c => c.op), ['accept'], 'a second click has no credential to hand out');
  pasteInvite(form, inviteCode({ bindingToken: 'bt-second' }));
  form.submit.fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'accept').map(c => c.input.bindingToken), [TOKEN_TEXT, 'bt-second']);
});

test('when accept is refused after an unanswered attempt with the same code, only this attempt is refused', async t => {
  const code = inviteCode();
  let attempts = 0;
  const { page, log } = await open(t, { machines: [A, B], paste: () => code, call: backend(() => {
    if (++attempts === 1) throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' });
    throw refusedWith('forbidden', 'forbidden');
  }) });
  addButtons(page)[1].fire('click');
  const invite = scrims(page)[1], form = acceptForm(page, invite);
  const queries = log.queries.length;
  buttonIn(page, invite, '接受邀请').fire('click');
  form.pasteButton.fire('click');
  await flush();
  form.submit.fire('click');
  await flush();
  assert.ok(invite.textContent.includes('接受邀请的结果不明：等不到回应') && invite.textContent.includes('好友列表'));
  assert.ok(hasNoSecret(page, log, form) && !everywhere(page, log, form).includes(code));
  assert.ok(!form.pasteButton.parentNode.hidden && !form.pasteButton.disabled);
  form.pasteButton.fire('click');
  await flush();
  log.handlers.find(([type]) => type === 'context')[1]({ args: { add: true } });
  await flush();
  assert.ok(!form.paste.parentNode.hidden && !form.card.hidden && !form.submit.hidden && !form.submit.disabled);
  assert.equal(log.calls.length, 1, 'the recognized draft stays on B without submitting');
  form.submit.fire('click');
  await flush();
  assertAcceptRefused(page, log, invite, form, code);
  assert.deepEqual(log.calls.map(c => [c.op, c.machine]), [['accept', 'b'], ['accept', 'b']]);
  assert.ok(log.calls.every(c => c.input.bindingToken === TOKEN_TEXT));
  assert.equal(log.queries.length, queries);
  assert.equal(log.sent.length, 0);
});

test('an accept whose result is unknown (no answer) is never told as refused: it asks to check the friend list and the channel first, not to paste the code again', async t => {
  const { invite, form, log } = await openAccept(t, { call: backend(() => { throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' }); }) });
  pasteInvite(form, inviteCode());
  form.submit.fire('click');
  await flush();
  const text = invite.textContent;
  assert.ok(text.includes('接受邀请的结果不明：等不到回应') && text.includes('可能已经加入了对方的通道') && text.includes('好友列表'), text);
  assert.ok(!text.includes('没有接受邀请') && !text.includes('重新粘贴'), '不说成明确失败，也不诱导重贴重交');
  assert.equal(form.paste.value, '', '口令照样清空');
  assert.equal(log.calls.filter(c => c.op === 'accept').length, 1);
});

test('a handshake that does not finish leaves the card saying they only joined the channel, with the reason and how to retry', async t => {
  const { page, log, invite, form } = await openAccept(t, { call: input => { if (!input.control) throw new Error('对方不在线'); return { node: 'n9' }; } });
  pasteInvite(form, inviteCode());
  form.submit.fire('click');
  await flush();
  assert.ok(form.card.textContent.includes('已加入通道，但互认暂未完成') && !form.card.textContent.includes('已成为好友'));
  assert.ok(invite.textContent.includes('对方不在线') && invite.textContent.includes('重新互认'));
  assert.ok(hasNoSecret(page, log, form));
});

test('a code that cannot be read, or has no bindingToken or peerNode, is refused with the reason and nothing is sent', async t => {
  const { page, log, invite, form } = await openAccept(t);
  pasteInvite(form, 'coda-friend-v1:@@@');
  assert.ok(invite.textContent.includes('不是合法的 base64url'));
  assert.equal(form.card.hidden, true);
  pasteInvite(form, JSON.stringify({ control: 'https://control.example', authKey: 'tskey-secret', peerNode: 'p' }));
  assert.ok(invite.textContent.includes('邀请缺少 bindingToken（一次性口令），请让对方重新生成邀请'));
  pasteInvite(form, JSON.stringify({ control: 'https://control.example', authKey: 'tskey-secret', bindingToken: TOKEN_TEXT }));
  assert.ok(invite.textContent.includes('peerNode') && !invite.textContent.includes(TOKEN_TEXT));
  form.submit.fire('click');
  await flush();
  assert.deepEqual(log.calls, []);
  pasteInvite(form, '');
  assert.ok(!invite.textContent.includes('peerNode'), 'clearing the box clears the error');
  assert.ok(hasNoSecret(page, log, { ...form, paste: { value: '' } }));
});

test('a new paste replaces the recognized invite, and a new one that cannot be read drops the old card', async t => {
  const { log, form } = await openAccept(t);
  pasteInvite(form, inviteCode({ bindingToken: 'bt-old' }));
  pasteInvite(form, inviteCode({ bindingToken: 'bt-new' }));
  form.submit.fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'accept').map(c => c.input.bindingToken), ['bt-new']);
  form.again.fire('click');
  assert.equal(form.paste.hidden, false, 'another code can be entered');
  pasteInvite(form, inviteCode({ bindingToken: 'bt-3' }));
  assert.equal(form.card.hidden, false);
  pasteInvite(form, 'coda-friend-v1:@@@');
  assert.equal(form.card.hidden, true, 'the old invite is not kept behind a broken paste');
  form.submit.fire('click');
  await flush();
  assert.equal(log.calls.filter(c => c.op === 'accept').length, 1);
});

test('while the accept call is pending the page holds no credential: not in the input, the text or its state', async t => {
  const gate = deferred();
  const { page, log, form } = await openAccept(t, { call: backend(() => gate.promise) });
  pasteInvite(form, inviteCode());
  form.submit.fire('click');
  await flush();
  assert.equal(log.calls.filter(c => c.op === 'accept').length, 1, 'the call is out and unanswered');
  assert.equal(form.submit.disabled, true);
  assert.ok(hasNoSecret(page, log, form));
  gate.reject(new Error('boom'));
  await flush();
  assert.ok(hasNoSecret(page, log, form));
});

test('the paste button reads the clipboard in the tap and recognizes it; the scan button only exists with coda.scanCode, and a canceled scan is silent', async t => {
  let clip = inviteCode();
  const bare = await openAccept(t, { paste: () => clip });
  assert.equal(bare.form.scanButton, undefined, 'no scan button without coda.scanCode');
  bare.form.pasteButton.fire('click');
  await flush();
  assert.equal(bare.form.paste.value, clip);
  assert.equal(bare.form.card.hidden, false);
  assert.ok(bare.form.card.textContent.includes(identityTitle(FRIEND)));

  let scan = () => inviteCode({ author: OTHER });
  const { page, log, invite, form } = await openAccept(t, { paste: () => { throw bridgeError('permission', '没有权限读取剪贴板'); }, scanCode: () => scan() });
  assert.ok(form.scanButton);
  assert.equal(log.scans, 0, 'nothing is scanned until the button is tapped');
  form.scanButton.fire('click');
  await flush();
  assert.equal(log.scans, 1);
  assert.ok(form.card.textContent.includes(identityTitle(OTHER)));
  form.again.fire('click');
  scan = () => { throw bridgeError('canceled', '已取消'); };
  form.scanButton.fire('click');
  await flush();
  assert.ok(!invite.textContent.includes('已取消') && !invite.textContent.includes('读取失败') && form.card.hidden);
  scan = () => ({ text: inviteCode({ author: THIRD }) });
  form.scanButton.fire('click');
  await flush();
  assert.ok(form.card.textContent.includes(identityTitle(THIRD)), 'a { text } answer is read too');
  form.again.fire('click');
  form.pasteButton.fire('click');
  await flush();
  assert.ok(invite.textContent.includes('读取失败：没有权限读取剪贴板'));
  assert.ok(hasNoSecret(page, log, form));
});

test('canceling a failed paste clears its error so a new invite entry can switch tabs on the same machine', async t => {
  const { page, log, invite, form } = await openAccept(t, { paste: () => { throw bridgeError('permission', '没有权限读取剪贴板'); } });
  const [, context] = log.handlers.find(([type]) => type === 'context');
  const hasError = () => invite.textContent.includes('读取失败：没有权限读取剪贴板');
  form.pasteButton.fire('click');
  await flush();
  assert.ok(hasError());
  context({ args: { add: true, tab: 'invite' } });
  assert.ok(!form.paste.parentNode.hidden && hasError(), 'the current error stays until canceled');

  buttonIn(page, invite, '取消').fire('click');
  assert.equal(invite.hidden, true);
  page.button('添加好友').fire('click');
  buttonIn(page, invite, '接受邀请').fire('click');
  assert.ok(!invite.hidden && !form.paste.parentNode.hidden && !form.paste.hidden && form.paste.value === '');
  const staleError = hasError();
  context({ args: { add: true, tab: 'invite' } });
  await flush();
  assert.deepEqual({ staleError, inviteTab: cls(buttonIn(page, invite, '邀请对方')), accepts: callsOf(log, 'accept').length },
    { staleError: false, inviteTab: 'on', accepts: 0 });
});

for (const [source, button] of [['scanCode', 'scanButton'], ['paste', 'pasteButton']]) {
  for (const change of ['reopen empty', 'reopen A', 'reopen B', 'type', 'clear', 'switch tabs']) {
    for (const outcome of ['success', 'failure', 'cancel']) {
      test(`invite read: ignore late ${source} ${outcome} after ${change}`, async t => {
        const old = deferred();
        const { page, log, invite, form } = await openAccept(t, { machines: [A, B], [source]: () => old.promise });
        const target = change === 'reopen B' ? B : A;
        const code = inviteCode({ author: OTHER, peerNode: 'new-peer', bindingToken: 'new-token' });
        form[button].fire('click');
        await flush();
        if (change.startsWith('reopen')) {
          buttonIn(page, invite, '取消').fire('click');
          assert.equal(invite.hidden, true);
          addButtons(page)[target === B ? 1 : 0].fire('click');
          buttonIn(page, invite, '接受邀请').fire('click');
        }
        if (change === 'switch tabs') {
          buttonIn(page, invite, '邀请对方').fire('click');
          buttonIn(page, invite, '接受邀请').fire('click');
        } else if (change !== 'reopen empty') {
          pasteInvite(form, code);
          assert.ok(form.card.textContent.includes(identityTitle(OTHER)));
          if (change === 'clear') form.again.fire('click');
        }
        if (outcome === 'success') old.resolve(inviteCode());
        else old.reject(bridgeError(outcome === 'cancel' ? 'canceled' : 'permission', '旧读取'));
        await flush();
        assert.equal(invite.hidden, false);
        assert.ok(invite.textContent.includes(`添加好友 · ${target.name}`));
        assert.ok(!invite.textContent.includes('读取失败'));
        if (['reopen empty', 'clear', 'switch tabs'].includes(change)) {
          assert.ok(form.paste.value === '' && !form.paste.hidden && !form.paste.disabled);
          assert.ok(form.card.hidden && form.submit.hidden);
          pasteInvite(form, code);
        }
        assert.ok(form.paste.value === code);
        assert.ok(!form.card.hidden && form.card.textContent.includes(identityTitle(OTHER)));
        assert.ok(!form.submit.hidden && !form.submit.disabled);
        assert.equal(log.calls.length, 0);
        form.submit.fire('click');
        await flush();
        assert.deepEqual(log.calls.map(c => [c.op, c.machine, c.input.peerNode]), [['accept', target.id, 'new-peer'], ['handshake', target.id, 'new-peer']]);
        assert.ok(log.calls[0].input.bindingToken === 'new-token');
      });
    }
  }

  test(`invite read: only the latest ${source} can report failure or fill the form, cancellation is silent`, async t => {
    let gate;
    const { log, invite, form } = await openAccept(t, { [source]: () => gate.promise });
    const start = async () => {
      gate = deferred();
      form[button].fire('click');
      await flush();
      return gate;
    };
    const canceled = await start();
    canceled.reject(bridgeError('canceled', '已取消'));
    await flush();
    assert.ok(form.card.hidden && !invite.textContent.includes('读取失败'));
    const old = await start(), current = await start();
    current.reject(bridgeError('permission', '无法读取'));
    await flush();
    old.resolve(inviteCode({ author: OTHER }));
    await flush();
    assert.ok(form.card.hidden && invite.textContent.includes('读取失败：无法读取'));
    const retry = await start();
    retry.resolve(inviteCode());
    await flush();
    assert.ok(!form.card.hidden && form.card.textContent.includes(identityTitle(FRIEND)));
    assert.ok(!invite.textContent.includes('读取失败'));
    assert.equal(log.calls.length, 0);
  });
}

test('re-handshake from the friend detail only calls handshake with the node: no accept, no token, no invite asked for again', async t => {
  const { page, log, form } = await openAccept(t);
  pasteInvite(form, inviteCode());
  form.submit.fire('click');
  await flush();
  page.dispatch('keydown', { key: 'Escape' });
  log.calls.length = 0;
  log.watches[0].cb(accord({ friends: [{ node: 'n9', author: FRIEND, bound: false, peerNode: 'node-5d2a8f' }] }));
  await flush();
  tiles(page)[0].fire('click');
  const detail = scrims(page)[0];
  buttonIn(page, detail, '重新互认').fire('click');
  await flush();
  assert.deepEqual(log.calls.map(c => [c.op, c.input, c.machine]), [['handshake', { node: 'n9', peerNode: 'node-5d2a8f' }, 'a']]);
  assert.ok(hasNoSecret(page, log, form));
  assert.equal(form.paste.value, '', 'and the invite form was not asked to be filled again');
});

// ---- 视图里有几台：页面都读，身份按公钥归组，好友按电脑分节 ----

test('one watch without a machine reads the directory records, drawn once after the first read; machines are matched by owner, and the page keeps no machine choice or machine bar', async t => {
  const gate = deferred();
  const holder = {};
  const { coda, log } = strictCoda({ reply: () => {} }, { machines: [A, B, C], records: ['a', 'b'], watch: () => gate.promise });
  holder.page = await openPage(t, 'plugins/friends/view/app.mjs', coda);
  await flush();
  assert.deepEqual(log.watches.map(w => w.kind), ['friends/machine@1']);
  assert.deepEqual(log.lists, ['coda/plugin@1', 'coda/machine@1']);
  assert.deepEqual(heroes(holder.page), [], 'nothing is drawn while the first read is not done: no loading placeholders');
  gate.resolve({ dispose() {} });
  await flush();
  assert.deepEqual(sectionTitles(holder.page), ['A', 'B'], 'C has no record: no section, no error');
  assert.ok(!holder.page.text().includes('读取中…') && !holder.page.text().includes('读不到'));
  assert.deepEqual(holder.page.all(n => n.tag === 'nav'), []);
  assert.deepEqual(holder.page.all(n => n.tag === 'button' && n.attrs['aria-pressed'] !== undefined), []);
});

test('two machines of one identity show one hero; machines of two identities show one hero each', async t => {
  const { page, log } = await open(t, { machines: [A, B] });
  feed(log, 'a', {});
  feed(log, 'b', {});
  await flush();
  assert.equal(heroes(page).length, 1);
  assert.ok(heroes(page)[0].textContent.includes(identityTitle(AUTHOR)));
  feed(log, 'b', {}, ME2);
  await flush();
  assert.deepEqual(heroes(page).map(hero => [AUTHOR, ME2].find(author => hero.textContent.includes(identityTitle(author)))), [AUTHOR, ME2]);
});

test('same nickname and last 4 digits across the page: the self of one machine and a friend of another get one more digit each, in the heroes and the rows', async t => {
  const { page, log } = await open(t, { machines: [A, B] });
  feed(log, 'a', {}, XS_A);
  feed(log, 'b', { friends: [{ node: 'n1', author: XS_B, bound: true }] }, ME2);
  await flush();
  assert.ok(heroes(page)[0].textContent.includes('xs #04084'));
  assert.ok(page.text().includes('xs #14084'));
  assert.ok(!page.text().includes('xs #4084'));
  feed(log, 'b', {}, ME2);
  await flush();
  assert.ok(heroes(page)[0].textContent.includes('xs #4084'), 'alone it needs no extra digit');
});

test('the friend list is space-wide: a person certified on two machines is one tile with how many machines reach TA; a machine-only friend says which machine; each machine keeps its own section of entries', async t => {
  const { page, log } = await open(t, { machines: [A, B, C] });
  const friend = { node: 'n1', author: FRIEND, bound: true, certified: true };
  feed(log, 'a', { friends: [friend] });
  feed(log, 'b', { friends: [friend, { node: 'n2', author: OTHER }] });
  feed(log, 'c', {});
  await flush();
  assert.deepEqual(sectionTitles(page), ['A', 'B', 'C']);
  const person = tiles(page).find(tile => tile.textContent.includes(identityTitle(FRIEND)));
  assert.equal(tiles(page).filter(tile => tile.textContent.includes(identityTitle(FRIEND))).length, 1, 'one person, one tile');
  assert.ok(person.textContent.includes('全空间 2/2 台可达'));
  const pending = tiles(page).find(tile => tile.textContent.includes(identityTitle(OTHER)));
  assert.ok(pending.textContent.includes('仅 B') && pending.textContent.includes('待互认'), 'never merged into a person, its machine is named');
  const [a, b, c] = machineSections(page);
  assert.deepEqual([a, b, c].map(section => page.all(n => n.tag === 'button' && cls(n).startsWith('f-tile'), section).length), [0, 0, 0], 'machine sections hold no friend tiles');
  assert.equal(addButtons(page).length, 3, 'every machine, even one without friends, has its own add-friend');
  assert.deepEqual(page.all(n => n.tag === 'button', c).map(n => n.textContent), ['群聊', '发红包', '添加好友']);
  assert.ok(!a.textContent.includes('位已互认'), 'nothing needs attention on A, so no status strip');
  assert.ok(b.textContent.includes('1 位已互认') && b.textContent.includes('1 待互认'), 'B has a pending friend, so its own strip shows');
});

test('an operation on an offline machine still goes to that machine, and the page says why it failed', async t => {
  const { page, log } = await open(t, { machines: [A, B], offline: ['b'], call: (input, options) => { if (options.machine === 'b') throw Object.assign(new Error('b 离线，连不上'), { code: 'unavailable' }); return {}; } });
  feed(log, 'b', { friends: [{ node: 'n1', author: FRIEND, bound: true }] });
  await flush();
  tiles(page)[0].fire('click');
  const detail = scrims(page)[0];
  buttonIn(page, detail, '重新互认').fire('click');
  await flush();
  assert.deepEqual(callsOf(log, 'handshake'), [[{ node: 'n1' }, 'b']]);
  assert.ok(detail.textContent.includes('互认失败：b 离线，连不上'));
});

test('an offline machine keeps its section with the last identity and friends it wrote, marked offline; the others are unaffected, and the add-friend is still there', async t => {
  const { page, log } = await open(t, { machines: [A, B, C], offline: ['c'] });
  feed(log, 'a', { friends: [{ node: 'n1', author: FRIEND, bound: true }] });
  feed(log, 'c', { friends: [{ node: 'n2', author: OTHER, bound: true }] });
  await flush();
  assert.deepEqual(sectionTitles(page), ['A', 'B', 'C']);
  const [a, b, c] = machineSections(page);
  assert.ok(c.textContent.includes('离线') && !a.textContent.includes('离线') && !b.textContent.includes('离线'));
  assert.equal(tiles(page).length, 2);
  assert.ok(tiles(page).some(tile => tile.textContent.includes(identityTitle(OTHER)) && tile.textContent.includes('仅 C')), 'its friend is shown, named as on C');
  assert.equal(addButtons(page).length, 3);
});

test('a machine without a record gets no section and no error, and a record that shows up later adds its section', async t => {
  const { page, log } = await open(t, { machines: [A, B], records: ['b'] });
  assert.deepEqual(sectionTitles(page), ['B']);
  assert.equal(heroes(page).length, 1);
  assert.ok(!page.text().includes('读不到'));
  feed(log, 'a', { friends: [{ node: 'n1', author: FRIEND, bound: true }] });
  await flush();
  assert.deepEqual(sectionTitles(page), ['A', 'B']);
  assert.equal(tiles(page).length, 1);
});

test('a record that is deleted takes its section away; a record of a machine outside the view is ignored', async t => {
  const { page, log } = await open(t, { machines: [A, B] });
  log.watches[0].cb({ type: 'DELETED', entry: { owner: 'b', spec: { author: AUTHOR }, status: { friends: [] } } });
  log.watches[0].cb(accord({ friends: [{ node: 'x', author: FRIEND, bound: true }] }, 'zzz'));
  await flush();
  assert.deepEqual(sectionTitles(page), ['A']);
  assert.equal(tiles(page).length, 0);
});

test('records are matched to machines by owner whatever its case', async t => {
  const { page, log } = await open(t, { machines: [{ id: 'AbC', name: 'Mac' }], records: [] });
  log.watches[0].cb(accord({ friends: [{ node: 'n1', author: FRIEND, bound: true }] }, 'abc'));
  await flush();
  assert.equal(tiles(page).length, 1);
});

test('when the directory cannot be read, the hero says so with the reason instead of staying on loading', async t => {
  const { page } = await open(t, { machines: [A, B], records: [], watch: () => Promise.reject(new Error('boom')) });
  await flush();
  const [hero] = heroes(page);
  assert.equal(heroes(page).length, 1);
  assert.ok(hero.textContent.includes('读不到身份') && hero.textContent.includes('读不到公钥') && hero.textContent.includes('读不到好友信息：boom'));
  assert.ok(!hero.textContent.includes('读取中…'));
});

test('with one machine there is no machine title and the add-friend and status stay on the hero', async t => {
  const { page, log } = await open(t, { machines: [A] });
  feed(log, 'a', {});
  await flush();
  assert.deepEqual(machineSections(page), [], 'no machine sections');
  assert.deepEqual(page.all(n => n.tag === 'h2' && cls(n) === 'sec').map(n => n.children[0]), ['好友']);
  assert.ok(!page.text().includes('读不到：'));
  assert.equal(addButtons(page).length, 1);
  assert.equal(addButtons(page)[0].attrs.class, 'pill strong');
  assert.ok(heroes(page)[0].textContent.includes('添加好友') && heroes(page)[0].textContent.includes('0 位已互认'));
});

test('an invite accepted in a section, and the handshake after it, go to that section\'s machine only', async t => {
  const { page, log } = await open(t, { machines: [A, B], call: input => (input.control ? { node: 'n9' } : {}) });
  feed(log, 'a', {});
  feed(log, 'b', {});
  await flush();
  addButtons(page)[1].fire('click');
  const invite = scrims(page)[1];
  assert.ok(invite.textContent.includes('添加好友 · B'));
  buttonIn(page, invite, '接受邀请').fire('click');
  const form = acceptForm(page, invite);
  pasteInvite(form, inviteCode());
  form.submit.fire('click');
  await flush();
  assert.deepEqual(log.calls.map(c => [c.op, c.machine]), [['accept', 'b'], ['handshake', 'b']]);
  assert.ok(form.card.textContent.includes('已成为好友'));
});

test('a friend\'s re-handshake and removal go to the machine of the row, even when the other machine has the same node', async t => {
  const { page, log } = await open(t, { machines: [A, B] });
  const friend = { node: 'n1', author: FRIEND, bound: true, peerNode: 'qing-mac' };
  feed(log, 'a', { friends: [friend] });
  feed(log, 'b', { friends: [friend] });
  await flush();
  assert.equal(tiles(page).length, 2);
  tiles(page)[1].fire('click');
  const detail = scrims(page)[0];
  assert.ok(detail.textContent.includes('B'));
  buttonIn(page, detail, '重新互认').fire('click');
  await flush();
  assert.deepEqual(callsOf(log, 'handshake'), [[{ node: 'n1', peerNode: 'qing-mac' }, 'b']]);
  buttonIn(page, detail, '移除好友…').fire('click');
  buttonIn(page, detail, '移除好友').fire('click');
  await flush();
  assert.deepEqual(callsOf(log, 'remove'), [[{ node: 'n1' }, 'b']]);
});

// ---- 添加好友：邀请对方、分段与带参数打开 ----

const INVITE = '{"control":"https://control.example","authKey":"hskey-auth-secret","scope":"coda-tailnet/https://control.example","peerNode":"node-5d2a8f","bindingToken":"bt-gen-1"}';
const EXPIRES = 1795600000000;
const isVisible = scrim => scrim.hidden === false;
// 持有方明确拒绝（什么也没写），与「不确定写没写」的错误不同。
const refusal = message => Object.assign(new Error(message), { effects: 'none' });
const bridgeError = (code, message) => Object.assign(new Error(message), { code });
const codeLine = (page, node) => page.all(n => cls(n).startsWith('code-line'), node)[0];
const qrOf = (page, node) => page.all(n => cls(n) === 'qr', node)[0];
// 同一份文字按纠错级别 M 画出来的路径：页面上的二维码应当与它一致。
const qrPath = text => {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  let d = '';
  for (let r = 0; r < qr.getModuleCount(); r++) for (let c = 0; c < qr.getModuleCount(); c++) if (qr.isDark(r, c)) d += `M${c} ${r}h1v1h-1z`;
  return { d, count: qr.getModuleCount() };
};

test('generating shows the inviter, a QR code, the one-line code and the copy and renew buttons; the code carries what the client gave, the author and the expiry', async t => {
  let outcome = () => new Promise(() => {});
  const { page, log } = await open(t, { inviteFriend: () => outcome() });
  page.button('添加好友').fire('click');
  const invite = scrims(page)[1];
  const generate = page.button('生成邀请码');
  assert.equal(generate.disabled, false);
  assert.ok(invite.textContent.includes('生成一个邀请码，发给对方或让对方扫码') && invite.textContent.includes('24 小时内有效，只能用一次'));
  assert.deepEqual(qrOf(page, invite), undefined);
  // 生成中：按钮禁用，写「正在生成…」。
  const first = deferred();
  outcome = () => first.promise;
  generate.fire('click');
  assert.deepEqual([generate.disabled, invite.textContent.includes('正在生成…')], [true, true]);
  generate.fire('click');
  assert.equal(log.invites.length, 1, 'a second click while generating does nothing');
  first.resolve({ text: INVITE, expires: EXPIRES, machine: 'a', space: 's' });
  await flush();
  const code = codeLine(page, invite).textContent;
  assert.match(code, /^coda-friend-v1:[A-Za-z0-9_-]+$/, 'one line, no padding');
  assert.deepEqual({ ...parseInvite(code), linkId: undefined }, { control: 'https://control.example', authKey: 'hskey-auth-secret', scope: 'coda-tailnet/https://control.example', peerNode: 'node-5d2a8f', bindingToken: 'bt-gen-1',
    linkId: undefined, inviter: AUTHOR, expires: EXPIRES });
  assert.ok(cls(codeLine(page, invite)).includes('mono'), 'monospace');
  assert.ok(invite.textContent.includes(identityTitle(AUTHOR)) && invite.textContent.includes('24 小时内有效，只能用一次'));
  assert.equal(identiconCells(page, invite), identiconPattern(AUTHOR).flat().filter(Boolean).length, 'the inviter has the identicon of the key');
  const [svg] = page.all(n => n.tag === 'svg', qrOf(page, invite)), want = qrPath(code);
  assert.equal(svg.namespaceURI, SVG_NS);
  assert.equal(page.all(n => n.tag === 'path', svg)[0].attrs.d, want.d, 'the QR draws exactly this code at error correction M');
  assert.equal(svg.attrs.viewBox, `-4 -4 ${want.count + 8} ${want.count + 8}`, 'four modules of quiet zone');
  assert.deepEqual(page.all(n => n.tag === 'rect', svg).map(n => n.attrs.fill), ['#fff'], 'white ground');
  assert.equal(page.all(n => n.tag === 'path', svg)[0].attrs.fill, '#000');
  assert.ok(buttonIn(page, invite, '复制邀请码') && buttonIn(page, invite, '换一个'));
  // 失败：写错误消息，按钮「重试」。
  outcome = () => Promise.reject(bridgeError('service_unavailable', '控制服务器没有应答'));
  buttonIn(page, invite, '换一个').fire('click');
  await flush();
  assert.deepEqual([generate.disabled, generate.textContent, invite.textContent.includes('控制服务器没有应答')], [false, '重试', true]);
  assert.equal(qrOf(page, invite), undefined, 'a new try drops the old invite');
  assert.ok(!page.text().includes(code));
  // 在确认框里取消：回到空闲，不显示错误。
  outcome = () => Promise.reject(bridgeError('canceled', '已取消'));
  generate.fire('click');
  await flush();
  assert.deepEqual([generate.disabled, generate.textContent, invite.textContent.includes('已取消')], [false, '生成邀请码', false]);
  assert.deepEqual(log.invites, [{ machine: 'a' }, { machine: 'a' }, { machine: 'a' }], 'asks for the machine of the section it was opened from');
});

test('opening the dialog for another machine drops the generated code and a generation still on its way, so one machine\'s title never shows another\'s code', async t => {
  const first = deferred();
  let outcome = () => ({ text: INVITE, expires: EXPIRES });
  const { page, log } = await open(t, { machines: [A, B], inviteFriend: () => outcome() });
  feed(log, 'a', {});
  feed(log, 'b', {});
  await flush();
  addButtons(page)[0].fire('click');
  const invite = scrims(page)[1];
  page.button('生成邀请码').fire('click');
  await flush();
  assert.ok(codeLine(page, invite));
  addButtons(page)[1].fire('click');
  assert.ok(invite.textContent.includes('添加好友 · B'));
  assert.equal(codeLine(page, invite), undefined, 'A\'s code is gone');
  assert.ok(page.button('生成邀请码'));
  outcome = () => first.promise;
  page.button('生成邀请码').fire('click');
  addButtons(page)[0].fire('click');
  first.resolve({ text: INVITE, expires: EXPIRES });
  await flush();
  assert.equal(codeLine(page, invite), undefined, 'a result for the other machine is not shown');
  assert.deepEqual(log.invites, [{ machine: 'a' }, { machine: 'b' }]);
});

test('a machine without an identity gives a code with no inviter, and the same code is drawn again for 换一个', async t => {
  const { page, log } = await open(t, { inviteFriend: () => ({ text: INVITE, expires: EXPIRES }) });
  log.watches[0].cb({ type: 'MODIFIED', entry: { owner: 'a', spec: { author: null }, status: { certificate: null, friends: [] } } });
  await flush();
  page.button('添加好友').fire('click');
  const invite = scrims(page)[1];
  page.button('生成邀请码').fire('click');
  await flush();
  const code = codeLine(page, invite).textContent;
  assert.ok(!('inviter' in parseInvite(code)) && parseInvite(code).expires === EXPIRES);
  assert.ok(invite.textContent.includes('我'));
  buttonIn(page, invite, '换一个').fire('click');
  await flush();
  assert.equal(log.invites.length, 2);
  assert.equal(codeLine(page, invite).textContent, code);
});

test('without window.coda.inviteFriend the generate button is disabled and says to open the page in the Coda client', async t => {
  const { page, log } = await open(t);
  page.button('添加好友').fire('click');
  const invite = scrims(page)[1];
  const generate = page.button('生成邀请码');
  assert.equal(generate.disabled, true);
  assert.ok(invite.textContent.includes('请在 Coda 客户端里打开好友页来生成邀请'));
  generate.fire('click');
  await flush();
  assert.deepEqual(log.invites, []);
  assert.equal(generate.disabled, true);
});

test('the generated code is shown once: copied whole through coda.copy, kept in no page state, and gone when the dialog closes, even for a result that arrives after', async t => {
  let outcome = () => Promise.resolve({ text: INVITE, expires: EXPIRES });
  const { page, log } = await open(t, { inviteFriend: () => outcome() });
  page.button('添加好友').fire('click');
  const invite = scrims(page)[1];
  page.button('生成邀请码').fire('click');
  await flush();
  const code = codeLine(page, invite).textContent;
  buttonIn(page, invite, '复制邀请码').fire('click');
  await flush();
  assert.deepEqual(log.copied, [code], 'the whole code, not the shortened view');
  assert.ok(buttonIn(page, invite, '已复制'));
  assert.deepEqual(log.states, [], 'setState is never called');
  page.dispatch('keydown', { key: 'Escape' });
  assert.equal(invite.hidden, true);
  assert.ok(!page.text().includes(code) && qrOf(page, invite) === undefined, 'closed: the invite is gone from the page');
  page.button('添加好友').fire('click');
  assert.ok(page.button('生成邀请码'));
  assert.ok(!invite.textContent.includes('已复制'));

  // 生成还没回来就关掉弹层：迟到的结果不再显示。
  const late = deferred();
  outcome = () => late.promise;
  page.button('生成邀请码').fire('click');
  page.dispatch('keydown', { key: 'Escape' });
  late.resolve({ text: INVITE, expires: EXPIRES });
  await flush();
  page.button('添加好友').fire('click');
  assert.equal(qrOf(page, invite), undefined);
  assert.ok(!page.text().includes('coda-friend-v1:'));
  assert.deepEqual(log.states, []);
});

test('closing the dialog or opening another machine\'s clears the accept side: no input, no card, nothing to submit, and a paste or scan answer that comes back while it is closed is dropped', async t => {
  const clip = deferred();
  let paste = () => inviteCode();
  const { page, log } = await open(t, { machines: [A, B], call: backend(), paste: () => paste() });
  feed(log, 'a', {});
  feed(log, 'b', {});
  await flush();
  addButtons(page)[0].fire('click');
  const invite = scrims(page)[1];
  buttonIn(page, invite, '接受邀请').fire('click');
  const form = acceptForm(page, invite);
  pasteInvite(form, inviteCode());
  assert.equal(form.card.hidden, false);
  page.dispatch('keydown', { key: 'Escape' });
  addButtons(page)[1].fire('click');
  assert.ok(invite.textContent.includes('添加好友 · B'));
  assert.deepEqual([form.paste.value, form.card.hidden, form.submit.hidden, form.paste.hidden], ['', true, true, false]);
  form.submit.fire('click');
  await flush();
  assert.equal(log.calls.filter(c => c.op === 'accept').length, 0, 'the code from A\'s dialog is not submitted for B');

  pasteInvite(form, inviteCode());
  addButtons(page)[0].fire('click');
  assert.deepEqual([form.paste.value, form.card.hidden], ['', true], 'another machine, closed or not, starts empty');

  paste = () => clip.promise;
  form.pasteButton.fire('click');
  page.dispatch('keydown', { key: 'Escape' });
  clip.resolve(inviteCode());
  await flush();
  assert.deepEqual([form.paste.value, form.card.hidden], ['', true], 'an answer that arrives with the dialog closed is dropped');
});

test('a copy that fails says why, and the tabs keep each side\'s state: a generated code survives a switch to 接受邀请 and back, a recognized invite survives too', async t => {
  const { page, log } = await open(t, { inviteFriend: () => ({ text: INVITE, expires: EXPIRES }), copy: () => { throw new Error('没有权限'); }, call: backend() });
  page.button('添加好友').fire('click');
  const invite = scrims(page)[1], [inviteTab, acceptTab] = ['邀请对方', '接受邀请'].map(label => buttonIn(page, invite, label));
  const [invitePane, acceptPane] = page.all(n => n.tag === 'section' && cls(n) === 'pane', invite);
  assert.deepEqual([invitePane.hidden, acceptPane.hidden, cls(inviteTab), inviteTab.attrs['aria-selected']], [false, true, 'on', 'true'], 'it opens on the invite side');
  page.button('生成邀请码').fire('click');
  await flush();
  buttonIn(page, invite, '复制邀请码').fire('click');
  await flush();
  assert.ok(invite.textContent.includes('复制失败：没有权限'));
  const code = codeLine(page, invite).textContent;
  acceptTab.fire('click');
  assert.deepEqual([invitePane.hidden, acceptPane.hidden, cls(acceptTab), cls(inviteTab)], [true, false, 'on', ''], 'the other side is hidden, not rebuilt');
  const form = acceptForm(page, invite);
  pasteInvite(form, inviteCode());
  inviteTab.fire('click');
  assert.equal(codeLine(page, invite).textContent, code);
  acceptTab.fire('click');
  assert.equal(form.card.hidden, false);
  form.submit.fire('click');
  await flush();
  assert.equal(log.calls.filter(c => c.op === 'accept').length, 1);
  assert.equal(codeLine(page, invite).textContent, code, 'accepting does not touch the generated code');
  page.dispatch('keydown', { key: 'Escape' });
  assert.ok(!page.text().includes(code), 'the generated code is cleared on close as before');
});

test('opened with { add: true } the page pops the add-friend dialog after its first draw, on the invite side; tab "accept" opens the accept side', async t => {
  const gate = deferred();
  const { page, log } = await open(t, { args: { add: true }, watch: () => gate.promise });
  assert.equal(scrims(page)[1].hidden, true, 'nothing is drawn, so no dialog yet');
  gate.resolve({ dispose() {} });
  await flush();
  const invite = scrims(page)[1];
  assert.equal(invite.hidden, false);
  assert.equal(cls(buttonIn(page, invite, '邀请对方')), 'on');
  assert.equal(invite.textContent.includes('添加好友 · '), false, 'one machine: no machine in the title');
  page.dispatch('keydown', { key: 'Escape' });
  feed(log, 'a', { friends: [] });
  await flush();
  assert.equal(invite.hidden, true, 'it pops once, not on every redraw');

  const accept = await open(t, { args: { add: true, tab: 'accept' } });
  const second = scrims(accept.page)[1];
  assert.equal(second.hidden, false);
  assert.deepEqual([cls(buttonIn(accept.page, second, '接受邀请')), cls(buttonIn(accept.page, second, '邀请对方'))], ['on', '']);
  for (const args of [undefined, {}, { add: false }, { add: 'true' }, { tab: 'accept' }]) assert.equal(scrims((await open(t, { args })).page)[1].hidden, true, JSON.stringify(args));
});

test('a context event with { add: true } while the page is open pops the dialog the same way; one without it does nothing', async t => {
  const { page, log } = await open(t);
  const [, context] = log.handlers.find(([type]) => type === 'context');
  const invite = scrims(page)[1];
  context({ args: { other: 1 } });
  context({ args: undefined });
  assert.equal(invite.hidden, true);
  context({ args: { add: true, tab: 'accept' } });
  assert.equal(invite.hidden, false);
  assert.equal(cls(buttonIn(page, invite, '接受邀请')), 'on');
  page.dispatch('keydown', { key: 'Escape' });
  context({ args: { add: true } });
  assert.equal(invite.hidden, false);
  assert.equal(cls(buttonIn(page, invite, '邀请对方')), 'on', 'and it goes back to the invite side');
});

test('with several machines { add: true } opens the dialog of the first section, as the single machine\'s button would', async t => {
  const { page, log } = await open(t, { machines: [A, B], args: { add: true } });
  assert.equal(scrims(page)[1].hidden, false);
  assert.ok(scrims(page)[1].textContent.includes('添加好友 · A'));
  log.invites.length = 0;
  const second = await open(t, { machines: [A, B], records: ['b'], args: { add: true } });
  assert.ok(scrims(second.page)[1].textContent.includes('添加好友 · B'), 'the first section that has a record');
});

// ---- 网络节点：分节入口、抽屉、网络节点待移除 ----
const netEntries = page => page.all(n => n.tag === 'button' && n.attrs['aria-label'] === '网络节点');
const netNode = (node, name, state, extra = {}) => ({ node, name, online: false, attributed: false, state, ...extra });
const netRead = (nodes, extra = {}) => ({ machine: 'a', space: '家里', network: { name: 'coda-home', kind: 'headscale' }, complete: true, unreadable: [], nodes, ...extra });
const netError = (code, message = code, effects = 'none') => Object.assign(new Error(message), { code, effects });
const SINCE = Date.UTC(2026, 10, 24, 6, 30);
const fmtTime = ms => new Date(ms).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const gRows = (page, node) => page.all(n => n.tag === 'li' && cls(n).startsWith('g-row'), node);
const rowWith = (page, node, text) => gRows(page, node).find(row => row.textContent.includes(text));
const isDisabled = node => 'disabled' in node.attrs;
const netBlock = page => page.all(n => cls(n) === 'netblock')[0];
// status 按电脑 ID 给；页面按各台 Accord 记录里的 networkRemovals 显示待移除。
async function openNetPage(t, { machines = [A], status = {}, ...options } = {}) {
  const { page, log } = await open(t, { machines, ...options });
  for (const m of machines.filter(x => !x.unreachable)) feed(log, m.id, status[m.id] ?? {});
  await flush();
  return { page, log };
}
async function openDrawer(page, index = 0) {
  netEntries(page)[index].fire('click');
  await flush();
  return scrims(page)[3];
}
const removal = (node, since = SINCE) => ({ node, since });

test('without window.coda.friendNodes there is no network entry and no pending-removal block, even when networkRemovals is not empty', async t => {
  const { page } = await openNetPage(t, { machines: [A, B], status: { a: { networkRemovals: [removal('41')] }, b: { networkRemovals: [removal('42')] } } });
  assert.deepEqual(netEntries(page), []);
  assert.equal(netBlock(page), undefined);
  assert.ok(!page.text().includes('待移除'));
  // 只有 removeFriendNode 也不算有这块能力。
  const only = await openNetPage(t, { removeFriendNode: () => ({}), status: { a: { networkRemovals: [removal('41')] } } });
  assert.deepEqual(netEntries(only.page), []);
  assert.equal(netBlock(only.page), undefined);
});

test('with friendNodes each section, an offline one too, has an icon entry at the end of its heading row; one machine puts it on the Friends row; nothing is called on open or on receiving removals', async t => {
  const { page, log } = await openNetPage(t, { machines: [A, B, C], offline: ['c'], friendNodes: () => netRead([]), status: { a: { networkRemovals: [removal('41')] } } });
  const entries = netEntries(page);
  assert.equal(entries.length, 3);
  for (const entry of entries) assert.deepEqual([entry.attrs.title, cls(entry), entry.children[0].namespaceURI, isDisabled(entry)], ['网络节点', 'kebab', SVG_NS, false]);
  const heads = machineSections(page).map(section => page.all(n => n.tag === 'h2' && cls(n) === 'sec', section)[0]);
  assert.deepEqual(heads.map((head, i) => head.children.includes(entries[i])), [true, true, true]);
  assert.ok(cls(heads[0].children.at(-2)).includes('spacer') && heads[0].children.at(-1) === entries[0]);
  assert.deepEqual(log.nodes, [], 'opening the page and receiving removals never calls friendNodes');

  const single = await openNetPage(t, { friendNodes: () => netRead([]) });
  const [entry] = netEntries(single.page);
  const [head] = single.page.all(n => n.tag === 'h2' && cls(n) === 'sec');
  assert.equal(entry.parentNode, head, 'the entry sits right in the heading row');
  assert.equal(head.children[0], '好友');
  assert.equal(head.children.at(-1), entry);
  assert.equal(netBlock(single.page), undefined, 'no removals, no block');
});

test('pending removals show under the friend list with the node ID when no name has been read, and offer a retry; they are per section', async t => {
  const { page } = await openNetPage(t, { machines: [A, B], friendNodes: () => netRead([]), status: { a: { friends: [{ node: 'n1', author: FRIEND, bound: true }], networkRemovals: [removal('41'), removal('44', SINCE + 1)] } } });
  const blocks = page.all(n => cls(n) === 'netblock');
  assert.equal(blocks.length, 1, 'only the section that has removals');
  const block = blocks[0];
  assert.equal(page.all(n => n.tag === 'h3' && cls(n) === 'sub-head', block)[0].textContent, '网络节点待移除2');
  const rows = gRows(page, block);
  assert.deepEqual(rows.map(row => cls(row)), ['g-row', 'g-row']);
  assert.ok(rows[0].textContent.includes('节点 41') && rows[0].textContent.includes(`${fmtTime(SINCE)} 移除`));
  assert.ok(page.all(n => cls(n).includes('mono'), rows[0]).length);
  assert.deepEqual(rows.map(row => buttonIn(page, row, '重试')?.attrs.class), ['btn quiet small', 'btn quiet small']);
  const section = page.all(n => n.tag === 'section').find(n => n.children.includes(block));
  assert.ok(section.children.indexOf(block) > section.children.findIndex(n => cls(n) === 'friends'), 'below the friend list');
});

test('the drawer reads once for its machine, groups the leftovers, leaves out friends, and shows network, presence and state', async t => {
  const gate = deferred();
  const lastSeen = '2026-11-23T06:02:00Z', numericSeen = Date.UTC(2026, 10, 20, 8, 5);
  const nodes = [
    netNode('41', 'mei-iphone', 'pending', { attributed: true, lastSeen }),
    netNode('42', 'kept-laptop', 'friend', { attributed: true, online: true, heldBy: ['a'] }),
    netNode('44', 'ipad-7c1e', 'candidate', { attributed: true, lastSeen: numericSeen }),
    netNode('47', 'rob-laptop', 'candidate', { attributed: true, online: true, inviteOpen: true }),
    netNode('29', 'DESKTOP-4KQ2', 'candidate', { lastSeen: 'bad' }),
    netNode('33', 'localhost', 'candidate', { online: true }),
  ];
  const { page, log } = await openNetPage(t, { machines: [A, B], friendNodes: () => gate.promise });
  netEntries(page)[1].fire('click');
  const drawer = scrims(page)[3];
  assert.equal(drawer.hidden, false);
  assert.deepEqual(log.nodes, [['friendNodes', { machine: 'b' }]]);
  assert.equal(drawer.children[0].children[1].children[0].textContent, '网络节点 · B');
  assert.equal(buttonIn(page, drawer, '关闭').textContent, '关闭');
  assert.equal(page.all(n => cls(n) === 'empty', drawer)[0].textContent, '正在读取…');
  assert.equal(buttonIn(page, drawer, '重新读取'), undefined, 'no manual read button');
  gate.resolve(netRead(nodes));
  await flush();
  assert.equal(log.nodes.length, 1);
  assert.deepEqual(page.all(n => cls(n) === 'tag', drawer).map(n => n.textContent), ['Headscale']);
  assert.ok(drawer.textContent.includes('coda-home'));
  const heads = page.all(n => n.tag === 'h4' && cls(n) === 'sub-head', drawer);
  assert.deepEqual(heads.map(n => n.textContent), ['本空间邀请带入的3', '归属未确认2']);
  assert.deepEqual(heads.map(n => cls(n.children[0])), ['dot ok-dot', 'dot warn-dot']);
  const rows = gRows(page, drawer);
  assert.deepEqual(rows.map(row => cls(row)), ['g-row stripe attr', 'g-row stripe attr', 'g-row stripe attr', 'g-row stripe unk', 'g-row stripe unk']);
  assert.ok(!drawer.textContent.includes('kept-laptop'), 'friends do not go in the drawer');
  const meta = row => page.all(n => cls(n) === 'g-sub meta', row)[0];
  assert.equal(meta(rows[0]).textContent, `${fmtTime(Date.parse(lastSeen))} 离线 · 已断交`);
  assert.equal(cls(meta(rows[0]).children[0]), 'dot off-dot');
  assert.equal(meta(rows[1]).textContent, `${fmtTime(numericSeen)} 离线 · 未完成互认`, 'a millisecond lastSeen works too');
  assert.equal(meta(rows[2]).textContent, '在线 · 未完成互认');
  assert.equal(cls(meta(rows[2]).children[0]), 'dot ok-dot');
  assert.equal(meta(rows[3]).textContent, '离线 · 未完成互认', 'a lastSeen that cannot be parsed is left out');
  assert.equal(meta(rows[4]).textContent, '在线 · 未完成互认');
  assert.ok(!drawer.textContent.includes('已互认'), 'it says 未完成互认, never 未互认 on its own');
  // 邀请待用：只有徽标，没有删除。
  assert.deepEqual([...rows.map(row => Boolean(buttonIn(page, row, '删除')))], [true, true, false, true, true]);
  assert.equal(page.all(n => cls(n) === 'badge pending', rows[2])[0].textContent, '邀请待用');
  // Escape 收起。
  page.dispatch('keydown', { key: 'Escape' });
  assert.equal(drawer.hidden, true);
});

test('with one machine the drawer is titled 网络节点, a Tailscale network is labeled, and an empty list says there are no leftovers', async t => {
  const { page } = await openNetPage(t, { friendNodes: () => netRead([netNode('52', 'a-friend', 'friend', { heldBy: ['a'] })], { network: { name: 'tailnet.example', kind: 'tailscale' } }) });
  const drawer = await openDrawer(page);
  assert.equal(drawer.children[0].children[1].children[0].textContent, '网络节点');
  assert.deepEqual(page.all(n => cls(n) === 'tag', drawer).map(n => n.textContent), ['Tailscale']);
  assert.ok(drawer.textContent.includes('tailnet.example') && drawer.textContent.includes('没有残留节点'));
  assert.deepEqual(page.all(n => n.tag === 'h4', drawer), []);
});

test('delete goes to the section\'s machine; success or effects some removes the row silently, canceled leaves it silent, other errors say why on the row', async t => {
  const nodes = [netNode('44', 'ipad', 'candidate', { attributed: true }), netNode('45', 'phone', 'candidate'), netNode('46', 'tablet', 'candidate'), netNode('48', 'watch', 'candidate')];
  const outcomes = {
    44: () => ({ node: '44', removed: true }), 45: () => { throw netError('service_unavailable', '节点已删，待移除记录没结清，下次查看好友节点时会补上', 'some'); },
    46: () => { throw netError('canceled'); }, 48: () => { throw netError('invalid_state', 'rob-mac 还认着它', 'none'); },
  };
  const { page, log } = await openNetPage(t, { machines: [A, B], friendNodes: () => netRead(nodes), removeFriendNode: ({ node }) => outcomes[node](), status: { b: { networkRemovals: [removal('44'), removal('46')] } } });
  const drawer = await openDrawer(page, 1);
  const press = async name => { buttonIn(page, rowWith(page, drawer, name), '删除').fire('click'); await flush(); };
  await press('ipad');
  assert.deepEqual(log.nodes.at(-1), ['removeFriendNode', { machine: 'b', node: '44' }]);
  assert.equal(rowWith(page, drawer, 'ipad'), undefined, 'success: the row is gone');
  assert.equal(gRows(page, netBlock(page)).length, 1, 'and so is its pending removal, though networkRemovals did not change');
  await press('phone');
  assert.deepEqual(log.nodes.at(-1), ['removeFriendNode', { machine: 'b', node: '45' }]);
  assert.equal(rowWith(page, drawer, 'phone'), undefined, 'effects some: the node is deleted');
  assert.ok(!drawer.textContent.includes('没结清'), 'no message for it');
  await press('tablet');
  const tablet = rowWith(page, drawer, 'tablet');
  assert.ok(tablet && !page.all(n => cls(n).includes('error'), tablet).length, 'canceled leaves the row, with no text');
  assert.ok(buttonIn(page, tablet, '删除') && !isDisabled(buttonIn(page, tablet, '删除')));
  assert.equal(tablet.textContent, 'tablet离线 · 未完成互认删除');
  await press('watch');
  const watch = rowWith(page, drawer, 'watch');
  assert.equal(page.all(n => cls(n) === 'g-sub error', watch)[0].textContent, 'rob-mac 还认着它');
  assert.ok(buttonIn(page, watch, '删除'));
  assert.deepEqual(log.nodes.map(c => c[1].machine), ['b', 'b', 'b', 'b', 'b']);
});

test('a delete shows 正在删除… on its row while it is in flight', async t => {
  const gate = deferred();
  const { page } = await openNetPage(t, { friendNodes: () => netRead([netNode('44', 'ipad', 'candidate')]), removeFriendNode: () => gate.promise });
  const drawer = await openDrawer(page);
  buttonIn(page, drawer, '删除').fire('click');
  await flush();
  const row = rowWith(page, drawer, 'ipad');
  assert.equal(page.all(n => cls(n) === 'badge busy', row)[0].textContent, '正在删除…');
  assert.equal(buttonIn(page, row, '删除'), undefined);
  gate.resolve({ node: '44', removed: true });
  await flush();
  assert.equal(rowWith(page, drawer, 'ipad'), undefined);
});

test('an incomplete read names the unreadable machines, disables every delete, and 重新读取 reads again', async t => {
  const reads = [
    netRead([netNode('44', 'ipad', 'candidate', { attributed: true }), netNode('45', 'phone', 'candidate')], { complete: false, unreadable: [{ machine: 'r', name: 'rig' }, { machine: 'x', name: 'x1' }] }),
    netRead([netNode('44', 'ipad', 'candidate', { attributed: true }), netNode('45', 'phone', 'candidate')]),
  ];
  const { page, log } = await openNetPage(t, { friendNodes: () => reads.shift() });
  const drawer = await openDrawer(page);
  const note = page.all(n => cls(n) === 'note-box', drawer)[0];
  assert.ok(note.textContent.startsWith('rig、x1 读不到，暂时不能删除'));
  const deletes = () => page.all(n => n.tag === 'button' && n.textContent === '删除', drawer);
  assert.equal(deletes().length, 2);
  assert.ok(deletes().every(isDisabled));
  buttonIn(page, note, '重新读取').fire('click');
  await flush();
  assert.equal(log.nodes.filter(c => c[0] === 'friendNodes').length, 2);
  assert.equal(page.all(n => cls(n) === 'note-box', drawer).length, 0);
  assert.ok(deletes().every(n => !isDisabled(n)));
});

test('a read that fails: canceled quietly closes the drawer, not_found says where to remove and marks the machine, any other error shows its message with 重新读取', async t => {
  const answers = [() => { throw netError('canceled'); }, () => { throw netError('service_unavailable', '控制服务器没有应答'); }, () => netRead([])];
  const { page, log } = await openNetPage(t, { friendNodes: () => answers.shift()(), status: { a: { networkRemovals: [removal('41')] } } });
  const drawer = await openDrawer(page);
  assert.equal(drawer.hidden, true, 'canceled: closed, nothing said');
  assert.deepEqual([document.activeElement.getAttribute('data-focus-id'), document.activeElement.isConnected], ['friends', true]);
  assert.ok(!page.text().includes('读不到') && !page.text().includes('canceled'));
  assert.ok(buttonIn(page, netBlock(page), '重试'), 'canceled does not mark the machine');
  await openDrawer(page);
  assert.equal(drawer.hidden, false);
  assert.equal(page.all(n => cls(n) === 'error selectable', drawer)[0].textContent, '控制服务器没有应答');
  buttonIn(page, drawer, '重新读取').fire('click');
  await flush();
  assert.ok(drawer.textContent.includes('没有残留节点'));
  assert.equal(log.nodes.length, 3);
});

for (const { scenario, initial, typed, closed, result } of [
  { scenario: 'canceled after picking a friend on late initial locate', initial: true },
  { scenario: 'canceled while typing an Agent label', typed: true },
  { scenario: 'late cancellation after leaving the drawer', closed: true },
  { scenario: 'normal response', result: '没有残留节点' },
  { scenario: 'service failure', result: '控制服务器没有应答' },
]) {
  test(`network read under a session grant: ${scenario}`, async t => {
    const read = deferred(), locate = deferred(), reads = [read.promise, netRead([])];
    const args = { sessionShare: { kind: 'coda/thread@1', id: 'ta', title: 'A 上的会话', owner: 'a' } };
    const { page, log } = await openNetPage(t, {
      machines: [B], status: { b: { friends: [PERSON('n2')] } }, friendNodes: () => reads.shift(),
      args: initial ? args : undefined, directory: { 'coda/machine@1': [{ id: 'a', spec: { name: 'A' } }], 'coda/thread@1': locate.promise },
      share: { 'agents.targets': () => [{ id: AG, title: 'Claude' }] },
    });
    const drawer = await openDrawer(page), form = formOf(page);
    assert.ok(drawer.textContent.includes('正在读取…') && form.hidden);
    if (closed) headCloseOf(page, drawer).fire('click');
    if (!initial) log.handlers.find(([type]) => type === 'context')[1]({ args });
    locate.resolve([{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }]);
    await flush();
    pickIn(page, form, identityTitle(FRIEND)).fire('click');
    await flush();
    const chips = () => page.all(n => cls(n) === 'chip-line', form);
    assert.ok(chips()[1].textContent.includes('A 上的会话'));
    if (typed) {
      buttonIn(page, chips()[1], '更换').fire('click');
      tabIn(page, form, 'Agent').fire('click');
      pickIn(page, form, 'Claude').fire('click');
    }
    const field = () => typed ? inputIn(page, form, '展示名') : buttonIn(page, chips()[0], '更换');
    const label = field();
    label.focus();
    if (typed) type(label, '写文档');
    if (result === '没有残留节点') read.resolve(netRead([]));
    else read.reject(result ? netError('service_unavailable', result) : netError('canceled'));
    await flush();
    assert.deepEqual([form.hidden, form.inert, drawer.hidden, drawer.inert], [false, false, !!closed, true]);
    assert.ok(chips()[0].textContent.includes(identityTitle(FRIEND)) && chips()[1].textContent.includes(typed ? 'Claude' : 'A 上的会话'));
    assert.ok(document.activeElement === field() && document.activeElement.isConnected);
    if (typed) {
      assert.ok(field() === label && label.value === '写文档');
      type(label, '继续编辑');
      assert.equal(buttonIn(page, footOf(page, form), '借出').disabled, false);
      form.fire('click');
    } else page.dispatch('keydown', { key: 'Escape' });
    await flush();
    assert.deepEqual([form.hidden, drawer.hidden], [true, !result]);
    if (result) {
      assert.ok(!drawer.inert && drawer.textContent.includes(result));
      headCloseOf(page, drawer).fire('click');
    } else if (!closed) assert.ok(document.activeElement === netEntries(page)[0]);
    assert.deepEqual(log.nodes.map(([op]) => op), ['friendNodes']);
    assert.deepEqual(log.calls, []);
    assert.deepEqual(sentOf(log, 'agents.grant'), []);
    await openDrawer(page);
    assert.ok(!drawer.hidden && !drawer.inert && drawer.textContent.includes('没有残留节点'));
  });
}

test('without network credentials (not_found) the drawer says to remove elsewhere, and the pending rows lose their retry for that machine only', async t => {
  const { page, log } = await openNetPage(t, { machines: [A, B], friendNodes: ({ machine }) => { throw netError('not_found', machine === 'a' ? '没有凭据' : '另一个'); },
    status: { a: { networkRemovals: [removal('41')] }, b: { networkRemovals: [removal('41')] } } });
  const blocks = () => page.all(n => cls(n) === 'netblock');
  assert.equal(blocks().length, 2);
  const drawer = await openDrawer(page, 0);
  assert.equal(page.all(n => cls(n) === 'empty', drawer)[0].textContent, '需在有网络凭据的设备上移除');
  assert.ok(!drawer.textContent.includes('没有凭据'), 'not the raw message');
  const [first, second] = blocks();
  assert.equal(buttonIn(page, first, '重试'), undefined);
  assert.equal(gRows(page, first)[0].textContent, '节点 41需在有网络凭据的设备上移除');
  assert.ok(buttonIn(page, second, '重试'), 'the other machine still has its retry');
  assert.equal(log.nodes.length, 1);
});

test('retry reads first and only then removes; the row takes the node name, and the result lands on the row without a prompt', async t => {
  const { page, log } = await openNetPage(t, { machines: [A, B], friendNodes: () => netRead([netNode('41', 'mei-iphone', 'pending', { attributed: true })]), removeFriendNode: () => ({ node: '41', removed: true }),
    status: { a: { networkRemovals: [removal('41')] }, b: { networkRemovals: [removal('41')] } } });
  buttonIn(page, page.all(n => cls(n) === 'netblock')[0], '重试').fire('click');
  await flush();
  assert.deepEqual(log.nodes, [['friendNodes', { machine: 'a' }], ['removeFriendNode', { machine: 'a', node: '41' }]]);
  assert.equal(page.all(n => cls(n) === 'netblock').length, 1, 'removed: gone though networkRemovals did not change');
  assert.ok(page.all(n => cls(n) === 'netblock')[0].textContent.includes('节点 41'), 'names are kept per machine: B still has no name for 41');
  assert.ok(!page.all(n => cls(n) === 'netblock')[0].textContent.includes('mei-iphone'));
});

test('retry shows the node name after a read that still leaves the node; a held node says which machines hold it and is not deleted', async t => {
  const state = { read: netRead([netNode('41', 'mei-iphone', 'friend', { heldBy: ['b', 'zz'] })]) };
  const { page, log } = await openNetPage(t, { machines: [A, B], friendNodes: () => state.read, removeFriendNode: () => ({ removed: true }), status: { a: { networkRemovals: [removal('41')] } } });
  buttonIn(page, netBlock(page), '重试').fire('click');
  await flush();
  const row = gRows(page, netBlock(page))[0];
  assert.ok(row.textContent.startsWith('mei-iphone'), 'the name replaces 节点 41');
  assert.equal(page.all(n => cls(n) === 'g-sub error', row)[0].textContent, 'B 等 2 台还认着它，先在那几台上移除好友', 'only part of them can be named: the count is of all');
  assert.deepEqual(log.nodes.map(c => c[0]), ['friendNodes']);
  state.read = netRead([netNode('41', 'mei-iphone', 'friend', { heldBy: ['a', 'b'] })]);
  buttonIn(page, netBlock(page), '重试').fire('click');
  await flush();
  assert.equal(page.all(n => cls(n) === 'g-sub error', netBlock(page))[0].textContent, 'A、B 还认着它，先在那几台上移除好友');
  state.read = netRead([netNode('41', 'mei-iphone', 'friend', { heldBy: ['unknown'] })]);
  buttonIn(page, netBlock(page), '重试').fire('click');
  await flush();
  assert.equal(page.all(n => cls(n) === 'g-sub error', netBlock(page))[0].textContent, '还有后端认着它，先在那台上移除好友');
  state.read = netRead([netNode('41', 'mei-iphone', 'friend', { heldBy: ['unknown', 'zz'] })]);
  buttonIn(page, netBlock(page), '重试').fire('click');
  await flush();
  assert.equal(page.all(n => cls(n) === 'g-sub error', netBlock(page))[0].textContent, '还有后端认着它，先在那几台上移除好友');
  assert.deepEqual(log.nodes.map(c => c[0]), ['friendNodes', 'friendNodes', 'friendNodes', 'friendNodes']);
});

test('two removals held by B: retrying the second keeps the first one\'s hold notice, and a node with no notice still shows its removal time', async t => {
  const held = { read: netRead([netNode('41', 'mei-iphone', 'friend', { heldBy: ['b'] }), netNode('44', 'ipad', 'friend', { heldBy: ['b'] }), netNode('50', 'watch', 'friend', { heldBy: ['b'] })]) };
  const { page } = await openNetPage(t, { machines: [A, B], friendNodes: () => held.read, status: { a: { networkRemovals: [removal('41'), removal('44'), removal('50', SINCE + 1)] } } });
  const retryRow = async i => { buttonIn(page, gRows(page, netBlock(page))[i], '重试').fire('click'); await flush(); };
  const subs = () => gRows(page, netBlock(page)).map(row => page.all(n => cls(n).startsWith('g-sub'), row)[0].textContent);
  await retryRow(0);
  await retryRow(1);
  assert.deepEqual(subs(), ['B 还认着它，先在那台上移除好友', 'B 还认着它，先在那台上移除好友', `${fmtTime(SINCE + 1)} 移除`]);
  // 之后 B 放手了：已有提示的行跟着新结果清掉，没点过的行仍是移除时间。
  held.read = netRead([netNode('41', 'mei-iphone', 'candidate'), netNode('44', 'ipad', 'friend', { heldBy: ['a'] }), netNode('50', 'watch', 'friend', { heldBy: ['b'] })]);
  await retryRow(2);
  assert.deepEqual(subs(), [`${fmtTime(SINCE)} 移除`, 'A 还认着它，先在那台上移除好友', 'B 还认着它，先在那台上移除好友']);
});

test('a failed read on retry is not kept once a later read succeeds: neither the drawer row nor the pending row shows it, while a failed delete stays', async t => {
  const reads = [() => { throw netError('service_unavailable', '控制服务器没有应答'); }, () => netRead([netNode('41', 'mei-iphone', 'candidate'), netNode('44', 'ipad', 'candidate')])];
  const { page } = await openNetPage(t, { friendNodes: () => reads.shift()(), removeFriendNode: ({ node }) => { throw netError('invalid_state', `${node} 删不掉`); }, status: { a: { networkRemovals: [removal('41'), removal('44')] } } });
  buttonIn(page, gRows(page, netBlock(page))[0], '重试').fire('click');
  await flush();
  assert.ok(gRows(page, netBlock(page))[0].textContent.includes('控制服务器没有应答'));
  const drawer = await openDrawer(page);
  assert.ok(!gRows(page, netBlock(page))[0].textContent.includes('控制服务器没有应答'), 'the pending row');
  assert.ok(!drawer.textContent.includes('控制服务器没有应答'), 'the drawer row');
  buttonIn(page, rowWith(page, drawer, 'ipad'), '删除').fire('click');
  await flush();
  assert.ok(gRows(page, netBlock(page))[1].textContent.includes('44 删不掉'), 'a failed delete is not cleared by reads');
});

test('retry on an incomplete read says who cannot be read and does not delete; a node that is gone from a complete read is treated as removed without a delete', async t => {
  const state = { read: netRead([netNode('41', 'mei-iphone', 'pending')], { complete: false, unreadable: [{ machine: 'r', name: 'rig' }] }) };
  const { page, log } = await openNetPage(t, { friendNodes: () => state.read, removeFriendNode: () => ({ removed: true }), status: { a: { networkRemovals: [removal('41'), removal('50')] } } });
  buttonIn(page, gRows(page, netBlock(page))[0], '重试').fire('click');
  await flush();
  assert.equal(page.all(n => cls(n) === 'g-sub error', netBlock(page))[0].textContent, 'rig 读不到，暂时不能移除');
  state.read = netRead([], { complete: false, unreadable: [{ machine: 'r', name: 'rig' }] });
  buttonIn(page, gRows(page, netBlock(page))[1], '重试').fire('click');
  await flush();
  assert.equal(gRows(page, netBlock(page)).length, 2, 'not found but incomplete: it may be held by one we cannot read');
  state.read = netRead([]);
  buttonIn(page, gRows(page, netBlock(page))[1], '重试').fire('click');
  await flush();
  assert.equal(gRows(page, netBlock(page)).length, 1, 'complete and gone: removed');
  assert.deepEqual(log.nodes.map(c => c[0]), ['friendNodes', 'friendNodes', 'friendNodes'], 'removeFriendNode is never called');
});

test('retry errors: canceled and not_found leave nothing on the row (not_found drops the retry), other errors and a failed delete show their message', async t => {
  const reads = [() => { throw netError('canceled'); }, () => { throw netError('service_unavailable', '控制服务器没有应答'); }, () => netRead([netNode('41', 'mei-iphone', 'candidate')])];
  const { page, log } = await openNetPage(t, { friendNodes: () => reads.shift()(), removeFriendNode: () => { throw netError('invalid_state', 'rig 还认着它'); }, status: { a: { networkRemovals: [removal('41')] } } });
  const retry = () => buttonIn(page, netBlock(page), '重试');
  retry().fire('click');
  await flush();
  assert.equal(gRows(page, netBlock(page))[0].textContent, `节点 41${fmtTime(SINCE)} 移除重试`);
  retry().fire('click');
  await flush();
  assert.ok(gRows(page, netBlock(page))[0].textContent.includes('控制服务器没有应答'));
  assert.ok(retry(), 'a failed read can be retried');
  retry().fire('click');
  await flush();
  assert.ok(gRows(page, netBlock(page))[0].textContent.includes('rig 还认着它'));
  assert.deepEqual(log.nodes.map(c => c[0]), ['friendNodes', 'friendNodes', 'friendNodes', 'removeFriendNode']);
  assert.equal(page.all(n => n.tag === 'button' && n.textContent === '重试').length, 1, 'a failed attempt can be retried');
});

test('retry hitting not_found on the read, or on the delete, marks the machine without credentials', async t => {
  const first = await openNetPage(t, { friendNodes: () => netRead([netNode('41', 'x', 'candidate')]), removeFriendNode: () => { throw netError('not_found'); }, status: { a: { networkRemovals: [removal('41')] } } });
  buttonIn(first.page, netBlock(first.page), '重试').fire('click');
  await flush();
  assert.equal(buttonIn(first.page, netBlock(first.page), '重试'), undefined);
  assert.equal(gRows(first.page, netBlock(first.page))[0].textContent, 'x需在有网络凭据的设备上移除');
});

test('a successful read clears the machine\'s no-credentials mark, so the retry comes back', async t => {
  const reads = [() => { throw netError('not_found'); }, () => netRead([netNode('41', 'x', 'candidate')])];
  const { page } = await openNetPage(t, { friendNodes: () => reads.shift()(), status: { a: { networkRemovals: [removal('41')] } } });
  buttonIn(page, netBlock(page), '重试').fire('click');
  await flush();
  assert.equal(buttonIn(page, netBlock(page), '重试'), undefined);
  assert.ok(netBlock(page).textContent.includes('需在有网络凭据的设备上移除'));
  await openDrawer(page);
  assert.ok(buttonIn(page, netBlock(page), '重试'));
  assert.ok(!netBlock(page).textContent.includes('需在有网络凭据的设备上移除'));
});

test('a successful read clears what an earlier read blocked the row for, but not a failed delete', async t => {
  const reads = [netRead([netNode('41', 'x', 'candidate')], { complete: false, unreadable: [{ machine: 'r', name: 'rig' }] }), netRead([netNode('41', 'x', 'friend', { heldBy: ['a'] })]),
    netRead([netNode('41', 'x', 'candidate')]), netRead([netNode('41', 'x', 'candidate')]), netRead([netNode('41', 'x', 'candidate')])];
  const { page, log } = await openNetPage(t, { friendNodes: () => reads.shift(), removeFriendNode: () => { throw netError('invalid_state', 'rig 还认着它'); }, status: { a: { networkRemovals: [removal('41')] } } });
  const retry = async () => { buttonIn(page, netBlock(page), '重试').fire('click'); await flush(); };
  const hint = () => page.all(n => cls(n) === 'g-sub error', netBlock(page))[0]?.textContent;
  await retry();
  assert.equal(hint(), 'rig 读不到，暂时不能移除');
  await retry();
  assert.equal(hint(), 'A 还认着它，先在那台上移除好友');
  const drawer = await openDrawer(page);
  assert.equal(hint(), undefined, 'the drawer read is complete and the node is no longer a friend');
  assert.ok(!isDisabled(buttonIn(page, rowWith(page, drawer, 'x'), '删除')));
  await retry();
  assert.equal(hint(), 'rig 还认着它', 'a failed delete stays');
  await openDrawer(page);
  assert.equal(hint(), 'rig 还认着它', 'a successful read does not clear a delete error');
  assert.deepEqual(log.nodes.map(c => c[0]), ['friendNodes', 'friendNodes', 'friendNodes', 'friendNodes', 'removeFriendNode', 'friendNodes']);
});

test('only one friend-node operation is in flight: while one runs every entry, delete, retry and re-read is disabled and extra clicks send nothing', async t => {
  const gate = deferred();
  const nodes = [netNode('44', 'ipad', 'candidate'), netNode('45', 'phone', 'candidate')];
  const { page, log } = await openNetPage(t, { machines: [A, B], friendNodes: () => netRead(nodes), removeFriendNode: () => gate.promise,
    status: { a: { networkRemovals: [removal('41')] }, b: { networkRemovals: [removal('42')] } } });
  const drawer = await openDrawer(page, 0);
  buttonIn(page, rowWith(page, drawer, 'ipad'), '删除').fire('click');
  await flush();
  const [pageRoot] = page.all(n => cls(n) === 'page');
  const all = () => [...netEntries(page), ...page.all(n => n.tag === 'button' && ['删除', '重试'].includes(n.textContent), pageRoot)];
  const inDrawer = () => page.all(n => n.tag === 'button' && n.textContent === '删除', drawer);
  assert.ok(all().length >= 4 && inDrawer().length === 1);
  assert.ok([...all(), ...inDrawer(), buttonIn(page, drawer, '重新读取')].filter(Boolean).every(isDisabled), 'every other button is disabled');
  for (const button of [...all(), ...inDrawer()]) button.fire('click');
  await flush();
  assert.deepEqual(log.nodes.map(c => c[0]), ['friendNodes', 'removeFriendNode'], 'no second call');
  // 删除在途：标题栏的「关闭」禁用，点它、点遮罩、按 Escape 都不收抽屉。
  assert.equal(buttonIn(page, drawer, '关闭').disabled, true);
  buttonIn(page, drawer, '关闭').fire('click');
  drawer.fire('click');
  page.dispatch('keydown', { key: 'Escape' });
  assert.equal(drawer.hidden, false, 'the drawer stays while the delete is in flight');
  gate.resolve({ node: '44', removed: true });
  await flush();
  assert.equal(buttonIn(page, drawer, '关闭').disabled, false);
  buttonIn(page, drawer, '关闭').fire('click');
  assert.equal(drawer.hidden, true);
  assert.ok(all().every(n => !isDisabled(n)));
  const again = await openDrawer(page, 0);
  assert.ok(rowWith(page, again, 'ipad'), 'a node the read still lists shows again, whatever was recorded as removed');
  assert.ok(rowWith(page, again, 'phone'));
  // 读的时候同样互斥。
  const slow = deferred();
  const second = await openNetPage(t, { friendNodes: () => slow.promise, status: { a: { networkRemovals: [removal('41')] } } });
  buttonIn(second.page, netBlock(second.page), '重试').fire('click');
  assert.ok([...netEntries(second.page), ...second.page.all(n => n.tag === 'button' && n.textContent === '重试')].every(isDisabled));
  assert.equal(second.page.all(n => cls(n) === 'badge busy', netBlock(second.page))[0].textContent, '正在移除…');
  netEntries(second.page)[0].fire('click');
  assert.equal(second.log.nodes.length, 1);
  slow.resolve(netRead([]));
  await flush();
});

test('node names and messages are shown as text, never as markup', async t => {
  const name = '<b>evil</b><img src=x onerror=alert(1)>';
  const { page } = await openNetPage(t, { friendNodes: () => netRead([netNode('44', name, 'candidate', { attributed: true })], { network: { name: '<i>net</i>', kind: 'headscale' } }), removeFriendNode: () => { throw netError('invalid_state', '<u>no</u>'); },
    status: { a: { networkRemovals: [removal('44')] } } });
  const drawer = await openDrawer(page);
  assert.ok(drawer.textContent.includes(name) && drawer.textContent.includes('<i>net</i>'));
  buttonIn(page, rowWith(page, drawer, 'evil'), '删除').fire('click');
  await flush();
  assert.ok(drawer.textContent.includes('<u>no</u>'));
  assert.ok(netBlock(page).textContent.includes(name), 'the pending row takes the name read in the drawer');
  assert.deepEqual(page.all(n => ['b', 'i', 'u', 'img'].includes(n.tag)), []);
});

const groupButtons = page => page.all(n => n.tag === 'button' && n.textContent === '群聊');

test('the group-chat entry on the hero opens the friend-chat groups view on the machine, without touching Accord', async t => {
  const { page, log } = await open(t, { machines: [A], openView: () => {} });
  feed(log, 'a', {});
  await flush();
  assert.equal(groupButtons(page).length, 1);
  groupButtons(page)[0].fire('click');
  await flush();
  assert.deepEqual(log.opens, [[{ plugin: 'friend-chat', view: 'groups' }, { machine: 'a' }]]);
  assert.deepEqual([log.calls, log.sent], [[], []]);
  assert.ok(!page.text().includes('打不开群聊页'));
});

test('with several machines each section opens the groups view on its own machine', async t => {
  const { page, log } = await open(t, { machines: [A, B], openView: () => {} });
  feed(log, 'a', {});
  feed(log, 'b', {});
  await flush();
  assert.equal(groupButtons(page).length, 2);
  groupButtons(page)[1].fire('click');
  await flush();
  groupButtons(page)[0].fire('click');
  await flush();
  assert.deepEqual(log.opens, [[{ plugin: 'friend-chat', view: 'groups' }, { machine: 'b' }], [{ plugin: 'friend-chat', view: 'groups' }, { machine: 'a' }]]);
});

test('when the groups view cannot be opened (friend-chat not installed, no open API) the page says so instead of throwing', async t => {
  const { page, log } = await open(t, { machines: [A, B], openView: () => { throw new Error('没有安装插件 friend-chat'); } });
  feed(log, 'a', {});
  feed(log, 'b', {});
  await flush();
  groupButtons(page)[1].fire('click');
  await flush();
  assert.ok(page.text().includes('打不开群聊页（需要安装好友对话插件）：没有安装插件 friend-chat'));
  const bare = await open(t, { machines: [A] });
  feed(bare.log, 'a', {});
  await flush();
  groupButtons(bare.page)[0].fire('click');
  await flush();
  assert.ok(bare.page.text().includes('打不开群聊页'));
});

// ---- 幸运尾号的统一昵称样式（coda-view://lib/v1/accord-name.js，由 test/coda-view-loader.mjs 映射到契约实现） ----
// 昵称都是 sakura，尾号末 4 位依次 8888（曜金）、6666（铂银）、0000（寒霜）；GOLD_2 与 GOLD 撞号，撞号后各扩到 5 位（#38888、#48888），后缀保留。
const key28 = tail => `ed25519:24005142202c7fffffffffffffffffffffffffffffffffffffffffff${tail}`;
const GOLD = key28('00000ae8'), GOLD_2 = key28('000031f8'), SILVER = key28('0000023a'), FROST = key28('00000f40');
const styled = (page, node) => page.all(n => n.attrs['data-accord-style'] !== undefined, node).map(n => [n.textContent, n.attrs['data-accord-style']]);
const NAMES = identityTitles([GOLD, GOLD_2, SILVER, FROST, FRIEND]);

test('with accord-name.js the hero, the friend list and the friend detail style lucky tails: 8888 gold, 6666 silver, 0000 frost, others standard, a widened tail keeps its suffix, and the spoken labels stay plain text', async t => {
  const { page, log } = await open(t);
  await flush();
  feed(log, 'a', { friends: [{ node: 'n1', author: SILVER, bound: true }, { node: 'n2', author: FROST, bound: true }, { node: 'n3', author: FRIEND, bound: true }, { node: 'n4', author: GOLD_2, bound: true }] }, GOLD);
  await flush();
  assert.match(NAMES.get(GOLD), /#38888$/);
  assert.match(NAMES.get(GOLD_2), /#48888$/);
  assert.deepEqual(styled(page, heroes(page)[0]), [[NAMES.get(GOLD), 'gold']]);
  assert.ok(cls(page.all(n => cls(n).startsWith('hero-name '))[0].children[0]).includes('coda-accord-name--gold'));
  const rows = new Map(tiles(page).map(tile => [styled(page, tile)[0][0], [styled(page, tile)[0][1], tile.attrs['aria-label']]]));
  const expected = [[SILVER, 'silver'], [FROST, 'frost'], [FRIEND, 'standard'], [GOLD_2, 'gold']];
  assert.deepEqual([...rows.keys()].sort(), expected.map(([author]) => NAMES.get(author)).sort());
  for (const [author, style] of expected) assert.deepEqual(rows.get(NAMES.get(author)), [style, `${NAMES.get(author)}，已互认`]);
  assert.ok(page.all(n => cls(n).startsWith('f-name truncate')).length === 4, 'the single-line ellipsis container stays');
  tiles(page).find(tile => styled(page, tile)[0][1] === 'frost').fire('click');
  await flush();
  const detail = scrims(page)[0];
  const head = page.all(n => n.tag === 'h3', detail)[0];
  assert.deepEqual([head.textContent, styled(page, head)], [NAMES.get(FROST), [[NAMES.get(FROST), 'frost']]]);
  assert.deepEqual(styled(page, page.all(n => cls(n).startsWith('mini-name'), detail)[0]), [[NAMES.get(FROST), 'frost']]);
});

test('on several machines the detail heading styles only the name and appends the machine name as plain text', async t => {
  const { page, log } = await open(t, { machines: [A, B] });
  feed(log, 'a', { friends: [{ node: 'n1', author: SILVER, bound: true }] }, GOLD);
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const head = page.all(n => n.tag === 'h3', scrims(page)[0])[0];
  assert.equal(head.textContent, `${NAMES.get(SILVER)} · A`);
  assert.deepEqual(styled(page, head), [[identityTitles([GOLD, SILVER]).get(SILVER), 'silver']]);
});

test('the generated invite card styles the inviter, and the mismatch notice styles both names it spells out', async t => {
  const { page, log } = await open(t, { inviteFriend: () => ({ text: INVITE, expires: EXPIRES, machine: 'a', space: 's' }), call: input => (input.control ? { node: 'n9' } : { author: FROST }) });
  feed(log, 'a', { friends: [] }, GOLD);
  await flush();
  page.button('添加好友').fire('click');
  const invite = scrims(page)[1];
  page.button('生成邀请码').fire('click');
  await flush();
  assert.deepEqual(styled(page, invite), [[identityTitle(GOLD), 'gold']]);
  buttonIn(page, invite, '接受邀请').fire('click');
  const form = acceptForm(page, invite);
  pasteInvite(form, inviteCode({ author: SILVER }));
  assert.deepEqual(styled(page, form.card), [[identityTitle(SILVER), 'silver']]);
  form.submit.fire('click');
  await flush();
  assert.ok(form.card.textContent.includes(`互认出的身份是 ${identityTitle(FROST)}，和邀请码里写的 ${identityTitle(SILVER)} 不一样`));
  assert.deepEqual(styled(page, form.card).slice(-2), [[identityTitle(FROST), 'frost'], [identityTitle(SILVER), 'silver']]);
});

// ---- 资源化的好友详情：个人 → 方向 → 类型 → 统一资源行 ----
const GRANT_KIND = 'remote-exec/machine@1';
const FM = `ed25519:${'4a'.repeat(32)}`, AG = '00000000-0000-4000-8000-010000000002';
const listRows = (page, node) => page.all(n => n.tag === 'li' && cls(n).startsWith('g-row') && !cls(n).includes('conn'), node);
const badgeOf = (page, row) => page.all(n => cls(n).startsWith('badge'), row)[0].textContent;
const kebabOf = (page, row) => page.all(n => n.tag === 'button' && cls(n) === 'kebab', row)[0];
const menuItem = (page, node, label) => page.all(n => n.tag === 'button' && n.attrs.role === 'menuitem' && n.textContent.startsWith(label), node)[0];
const sentOf = (log, type) => log.sent.filter(s => s.msg.type === type);
const groupHeads = (page, node) => page.all(n => n.tag === 'h4' && cls(n) === 'sub-head', node).map(n => n.children[0]);
const tabIn = (page, node, label) => page.all(n => n.tag === 'button' && n.attrs.role === 'tab' && n.children[0] === label, node)[0];
const formOf = page => scrims(page)[2];
const footOf = (page, form) => page.all(n => cls(n) === 'dlg-foot', form)[0];
const pickIn = (page, form, text) => page.all(n => n.tag === 'button' && cls(n) === 'pick' && n.textContent.includes(text), form)[0];
const inputIn = (page, node, label) => page.all(n => n.tag === 'input' && n.attrs['aria-label'] === label, node)[0];
const type = (node, value) => { node.value = value; node.fire('input', { target: node }); };
const refusedWith = (code, message) => Object.assign(new Error(message), { code, effects: 'none' });
// 超过 1 秒的定时器（模块回应的期限、写管线的恢复间隔）交给测试手动拨。
function stubTimers(t) {
  const real = globalThis.setTimeout, clear = globalThis.clearTimeout, timers = [];
  // 详情同时读通知和处理授权写。已回包的读会取消超时，不能抢走仍在途的写的同档计时器。
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms < 1000 || !ms) return real(fn, ms, ...args);
    const timer = { fn, ms, unref() {} };
    timers.push(timer);
    return timer;
  };
  globalThis.clearTimeout = timer => {
    const at = timers.indexOf(timer);
    if (at < 0) clear(timer); else timers.splice(at, 1);
  };
  t.after(() => { globalThis.setTimeout = real; globalThis.clearTimeout = clear; });
  return { has: ms => timers.some(one => one.ms === ms), fire: ms => { const at = timers.findLastIndex(x => x.ms === ms); const [one] = timers.splice(at, 1); one.fn(); } };
}
const TARGETS = [{ id: 'rx-1', name: '书房的 Mac mini', os: 'Darwin 24.2.0', user: 'leavan', available: true, restrictHint: true, owner: 'a' },
  { id: 'rx-2', name: '阳台的树莓派', os: 'Debian 12', user: 'pi', available: false, restrictHint: false, owner: 'a' },
  { id: 'rx-3', name: '车库的 Linux', os: 'Ubuntu 24.04', user: 'coda', available: true, restrictHint: false, owner: 'b' }];
const PERSON = node => ({ node, author: FRIEND, bound: true, certified: true, machine: FM, peerNode: 'studio' });
// 一位在 A、B 上都经个人证书认证的好友；`share` 按（消息, 电脑）答。
async function openPerson(t, { share = {}, offline = [], ...options } = {}) {
  const { page, log } = await open(t, { machines: [A, B], offline, share, ...options });
  feed(log, 'a', { friends: [PERSON('n1')] });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  return { page, log, detail: scrims(page)[0] };
}
const execOut = (grant, over = {}) => ({ grant, friend: FRIEND, granteePerson: true, target: { kind: GRANT_KIND, id: 'rx-1', name: '书房的 Mac mini', owner: 'a' }, createdAt: 1, status: 'available', ...over });
const byMachine = table => (msg, machine) => (typeof table[machine] === 'function' ? table[machine](msg) : table[machine] ?? table.default);
const THREE_WAYS = {
  'grants.list': byMachine({ a: { grants: [execOut('g1')] }, default: { grants: [] } }),
  'agents.list': byMachine({ a: { grants: [{ grant: 'l1', agent: AG, subject: { kind: 'rootAuthor', key: FRIEND }, label: 'Claude 主力', holder: 'a', status: 'available', createdAt: 1 }] }, default: { grants: [] } }),
  'sessions.list': byMachine({ a: { granted: [{ id: 's1', to: FRIEND, target: { kind: 'coda/thread@1', id: 't1', title: '调试会话' }, state: 'active' }],
    received: [{ id: 's2', from: FM, channel: { node: 'n1' }, target: { kind: 'coda/thread@1', id: 't2', title: 'TA 的会话' } }] }, default: { granted: [], received: [] } }),
  'proxies.list': byMachine({ b: [{ key: 'k1', grant: 'pg', holder: FM, name: 'studio@xs', status: 'available' }], default: [] }),
  'borrowed.list': byMachine({ b: { targets: [{ targetId: 't9', grant: 'bg', friend: FRIEND, channel: 'n2', label: '借来的 Claude', agent: 'claude-sdk', available: true, shareQuota: false }] }, default: { targets: [] } }),
};

const verifiedPerson = { selfRoot: AUTHOR, providerRoot: FRIEND, activeRoundId: 'ab'.repeat(16) };
const notifyNavigation = (log, hints) => log.handlers.find(([type]) => type === 'packagedNavigation')[1](hints);
const tap = button => button.fire('click', { isTrusted: true });
const activity = log => [log.sent.length, log.calls.length, log.queries.length, log.lists.length, log.watches.length];
const packagedRequest = [{ view: 'friends', args: { packagedAccess: { providerRoot: FRIEND } } }, undefined];

test('封装助手：本机没有好友插件，只有另一台同根 Mac 有通道；只点一次本页导航，不计入授权，拒绝后可再点', async t => {
  const pending = deferred(), args = { packagedAccess: { providerRoot: OTHER } };
  const { page, log } = await open(t, { machines: [A, B], records: [], args,
    watch: (kind, log) => {
      assert.equal(kind, 'friends/machine@1');
      notifyNavigation(log, [verifiedPerson]);
    }, openView: () => log.opens.length === 1 ? pending.promise : undefined });
  feed(log, 'b', { friends: [PERSON('n2')] });
  tiles(page)[0].click();
  await flush();
  const detail = scrims(page)[0], incoming = () => tabIn(page, detail, 'TA 授给我');
  assert.equal(page.button('封装助手'), undefined);
  incoming().click();
  assert.equal(incoming().textContent, 'TA 授给我0');
  assert.match(detail.textContent, /确认好友后再查找/);
  tabIn(page, detail, '模型').click();
  tabIn(page, detail, '全部').click();
  log.handlers.find(([type]) => type === 'context')[1]({ args });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  assert.deepEqual(log.opens, []);
  const before = activity(log), button = page.button('封装助手');
  button.click(); // 脚本点击
  document.visibilityState = 'hidden';
  tap(button);
  document.visibilityState = 'visible';
  assert.deepEqual(log.opens, []);
  tap(button);
  tap(button);
  tabIn(page, detail, '模型').click();
  assert.equal(page.button('封装助手').getAttribute('disabled'), '');
  tap(page.button('封装助手'));
  assert.deepEqual(log.opens, [packagedRequest]);
  pending.reject(new Error('拒绝'));
  await flush();
  assert.match(detail.textContent, /未能打开封装助手/);
  assert.deepEqual(log.opens, [packagedRequest]);
  tap(page.button('封装助手'));
  await flush();
  assert.doesNotMatch(detail.textContent, /未能打开封装助手/);
  assert.deepEqual(log.opens, [packagedRequest, packagedRequest]);
  assert.deepEqual(activity(log), before);
});

test('封装助手：只有普通通道和通用 open，外来 args、context 和普通消息都不能启用入口', async t => {
  const args = { packagedAccess: verifiedPerson, packagedNavigation: [verifiedPerson] };
  const { page, log, detail } = await openPerson(t, { args, openView: () => {} });
  log.handlers.find(([type]) => type === 'context')[1]({ args });
  page.reply({ type: 'packagedNavigation', name: 'packagedNavigation', value: [verifiedPerson] }, A);
  tabIn(page, detail, 'TA 授给我').click();
  assert.doesNotMatch(detail.textContent, /封装助手/);
  assert.deepEqual(log.opens, []);
});

test('封装助手：旧端没有 open 时不显示按钮', async t => {
  const { page, log, detail } = await openPerson(t);
  notifyNavigation(log, [verifiedPerson]);
  tabIn(page, detail, 'TA 授给我').click();
  assert.doesNotMatch(detail.textContent, /封装助手/);
});

test('封装助手：本机就是通道机，无助手授权；迟到的提示只刷新按钮，同值换证和关轮后不接旧点击或晚答', async t => {
  const pending = deferred();
  const { page, log } = await open(t, { openView: () => pending.promise });
  feed(log, 'a', { friends: [PERSON('n1')] });
  tiles(page)[0].click();
  await flush();
  const detail = scrims(page)[0], button = () => page.button('封装助手');
  tabIn(page, detail, 'TA 授给我').click();
  const incoming = tabIn(page, detail, 'TA 授给我'), before = activity(log);
  assert.equal(button(), undefined);
  assert.equal(incoming.textContent, 'TA 授给我0');
  for (const replacement of [[verifiedPerson], [], [{ ...verifiedPerson, selfRoot: ME2 }]]) {
    incoming.focus();
    notifyNavigation(log, [verifiedPerson]);
    assert.equal(document.activeElement, incoming, '提示到达不抢方向标签的焦点');
    const stale = button();
    stale.focus();
    notifyNavigation(log, replacement);
    if (replacement[0] === verifiedPerson) {
      assert.equal(document.activeElement, button(), '同值换证后焦点跟到新按钮');
    } else {
      assert.equal(button(), undefined);
      notifyNavigation(log, [verifiedPerson]);
    }
    assert.ok(button() && !stale.isConnected);
    tap(stale);
  }
  assert.deepEqual(log.opens, []);
  tap(button());
  assert.deepEqual(log.opens, [packagedRequest]);
  notifyNavigation(log, [verifiedPerson]);
  const fresh = button();
  assert.equal(fresh.getAttribute('disabled'), null);
  pending.reject(new Error('旧拒绝'));
  await flush();
  assert.equal(button(), fresh);
  assert.doesNotMatch(detail.textContent, /未能打开封装助手/);
  assert.equal(tabIn(page, detail, 'TA 授给我'), incoming);
  assert.deepEqual(activity(log), before);
  page.dispatch('pagehide');
  tap(fresh);
  assert.equal(button(), undefined);
  assert.deepEqual(log.opens, [packagedRequest]);
});

test('封装助手：关闭重开详情丢弃旧请求，重开页面不继承原生提示', async t => {
  const pending = deferred();
  const { page, log, detail } = await openPerson(t, { openView: () => pending.promise });
  notifyNavigation(log, [verifiedPerson]);
  tabIn(page, detail, 'TA 授给我').click();
  tap(page.button('封装助手'));
  buttonIn(page, detail, '关闭').click();
  tiles(page)[0].click();
  tabIn(page, detail, 'TA 授给我').click();
  pending.reject(new Error('旧拒绝'));
  await flush();
  assert.doesNotMatch(detail.textContent, /未能打开封装助手/);
  assert.equal(page.button('封装助手').getAttribute('disabled'), null);
  const reopened = await openPerson(t, { openView: () => {} });
  tabIn(reopened.page, reopened.detail, 'TA 授给我').click();
  assert.doesNotMatch(reopened.detail.textContent, /封装助手/);
});

test('封装助手：只剩待撤销授权的个人详情不显示入口', async t => {
  const { page, log } = await open(t, { machines: [B], grants: () => ({ grants: [v2Grant('g1')] }), openView: () => {} });
  notifyNavigation(log, [verifiedPerson]);
  tiles(page)[0].click();
  await flush();
  const detail = scrims(page)[0];
  assert.match(detail.textContent, /无好友连接/);
  tabIn(page, detail, 'TA 授给我').click();
  assert.doesNotMatch(detail.textContent, /封装助手/);
});

test('封装助手：整份替换，非法字段、歧义、混根、错人均不保留旧提示', async t => {
  const { page, log, detail } = await openPerson(t, { openView: () => {} });
  tabIn(page, detail, 'TA 授给我').click();
  const other = { ...verifiedPerson, providerRoot: OTHER };
  for (const invalid of [null, verifiedPerson, [other], [verifiedPerson, null], [verifiedPerson, verifiedPerson],
    [verifiedPerson, { ...verifiedPerson, activeRoundId: '1'.repeat(32) }], [verifiedPerson, { ...other, selfRoot: ME2 }],
    [{ ...verifiedPerson, selfRoot: FRIEND }], [verifiedPerson, { selfRoot: AUTHOR, providerRoot: OTHER }],
    ...[{ supported: true }, { unrestrictedOwner: true }, { activeRoundId: 'AB'.repeat(16) }, { activeRoundId: 'abc' },
      { activeRoundId: [verifiedPerson.activeRoundId] }, { selfRoot: 'bad' }, { providerRoot: 'bad' }]
      .map(fields => [verifiedPerson, { ...other, ...fields }])]) {
    notifyNavigation(log, [verifiedPerson]);
    const old = page.button('封装助手');
    notifyNavigation(log, invalid);
    tap(old);
    assert.doesNotMatch(detail.textContent, /封装助手/);
  }
  assert.deepEqual(log.opens, []);
});

test('封装助手：本人根须与无冲突的个人通道相符，裸绑定不够', async t => {
  const { page, log, detail } = await openPerson(t, { openView: () => {} });
  tabIn(page, detail, 'TA 授给我').click();
  notifyNavigation(log, [verifiedPerson]);
  feed(log, 'b', { friends: [PERSON('n2')] }, ME2);
  const old = page.button('封装助手');
  feed(log, 'a', { friends: [{ ...PERSON('n1'), conflict: true }] });
  tap(old);
  assert.doesNotMatch(detail.textContent, /封装助手/);
  feed(log, 'a', { friends: [PERSON('n1')] });
  feed(log, 'b', { friends: [] });
  const beforeExpiry = page.button('封装助手');
  feed(log, 'a', { friends: [{ ...PERSON('n1'), certified: false }] });
  tap(beforeExpiry);
  assert.doesNotMatch(detail.textContent, /封装助手/);
  assert.deepEqual(log.opens, []);
});

test('封装助手：同一节点换人，旧点击和晚到拒绝不落到新好友，关闭后不导航', async t => {
  const pending = deferred(), other = { ...verifiedPerson, providerRoot: OTHER };
  const { page, log, detail } = await openPerson(t, { openView: () => pending.promise });
  notifyNavigation(log, [verifiedPerson, other]);
  tabIn(page, detail, 'TA 授给我').click();
  feed(log, 'b', { friends: [] });
  tap(page.button('封装助手'));
  const old = page.button('封装助手');
  feed(log, 'a', { friends: [{ ...PERSON('n1'), author: OTHER }] });
  pending.reject(new Error('拒绝'));
  await flush();
  tap(old);
  assert.doesNotMatch(detail.textContent, /未能打开封装助手/);
  const next = page.button('封装助手');
  assert.equal(next.getAttribute('disabled'), null);
  buttonIn(page, detail, '关闭').click();
  tap(next);
  assert.deepEqual(log.opens, [packagedRequest]);
});

test('a person on two machines has one detail: 我授给 TA and TA 授给我 each list sessions, Agents and remote-exec machines as uniform rows with type, holder, scope, status and where the grant lives; the type filter narrows them', async t => {
  const { page, detail } = await openPerson(t, { share: THREE_WAYS });
  assert.ok(detail.textContent.includes('个人好友 · 全空间 2/2 台可达'));
  assert.deepEqual(groupHeads(page, page.all(n => cls(n) === 'share', detail)[0]).filter(head => head !== '最近的操作'), ['授给 TA 的会话', '借给 TA 的 Agent', '授给 TA 的远程执行机器']);
  const out = listRows(page, detail);
  assert.deepEqual(out.map(row => badgeOf(page, row)), ['可用', '可用', '可用']);
  const [session, agent, exec] = out;
  assert.ok(session.textContent.includes('调试会话') && session.textContent.includes('会话') && session.textContent.includes('只读') && session.textContent.includes(`授给 ${identityTitle(FRIEND)}`)
    && session.textContent.includes('单机签发'), session.textContent);
  assert.ok(agent.textContent.includes('Claude 主力') && agent.textContent.includes('持有机 A') && agent.textContent.includes('正本在持有机 A'), agent.textContent);
  assert.ok(exec.textContent.includes('书房的 Mac mini') && exec.textContent.includes('远程执行机器') && exec.textContent.includes('整台机器') && exec.textContent.includes('持有机 A'), exec.textContent);
  tabIn(page, detail, 'TA 授给我').fire('click');
  await flush();
  assert.deepEqual(groupHeads(page, page.all(n => cls(n) === 'share', detail)[0]).filter(head => head !== '最近的操作'), ['分享给我的会话', '借入的 Agent', 'TA 授给我的远程执行机器']);
  const theirs = listRows(page, detail);
  assert.ok(theirs[0].textContent.includes('TA 的会话') && theirs[0].textContent.includes(`来自 ${identityTitle(FRIEND)}`));
  assert.ok(theirs[1].textContent.includes('借来的 Claude') && theirs[2].textContent.includes('studio@xs'));
  kebabOf(page, theirs[0]).fire('click');
  assert.ok(menuItem(page, detail, '打开只读会话'), 'a shared session can be opened from its row');
  buttonIn(page, detail, 'Agent').fire('click');
  await flush();
  assert.deepEqual(listRows(page, detail).map(row => row.textContent.includes('借来的 Claude')), [true], 'only the Agent rows');
  assert.deepEqual(page.all(n => cls(n) === 'session-sharing'), [], 'no separate folded session-sharing block any more');
  const conns = page.all(n => n.tag === 'details' && cls(n) === 'conn-details', detail)[0];
  assert.ok(conns.textContent.includes('连接详情') && conns.textContent.includes('在 A') && conns.textContent.includes('在 B'), 'the channels sit in the secondary connection details');
});

test('a legacy bare-machine remote-exec grant is kept apart under its machine, and its revoke goes to that gateway B and stays 待确认 (not 已撤销) until B confirms', async t => {
  const gate = deferred();
  let revoked = false;
  const legacy = execOut('old', { granteePerson: false, target: { kind: GRANT_KIND, id: 'rx-9', name: '旧机器', owner: 'b' } });
  const { page, log, detail } = await openPerson(t, { share: {
    'grants.list': byMachine({ b: () => ({ grants: [revoked ? { ...legacy, revokedAt: 5, status: 'revoked' } : legacy] }), default: { grants: [] } }),
    'grants.revoke': async () => { await gate.promise; revoked = true; return { ...legacy, revokedAt: 5 }; } } });
  const block = page.all(n => cls(n) === 'legacy', detail)[0];
  assert.ok(block.textContent.includes('单机旧授权 · 在 B 上') && block.textContent.includes('不并入个人好友'));
  const row = () => listRows(page, page.all(n => cls(n) === 'legacy', detail)[0])[0];
  assert.ok(row().textContent.includes('单机签发：授权正本在 B'));
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'grants.revoke').map(s => [s.msg.grant, s.machine, Boolean(s.msg.requestId)]), [['old', 'b', true]]);
  assert.equal(badgeOf(page, row()), '撤销待确认');
  assert.ok(row().textContent.includes('撤销请求已发往 B，它确认前仍未撤销') && !row().textContent.includes('已撤销'));
  gate.resolve();
  await flush();
  assert.equal(badgeOf(page, row()), '已撤销', 'after B answered and the list was read again');
});

// 每台的回执与目录推送独立控制；假 DOM 也能触发禁用或重画前的按钮，检查真正的发送入口。
async function removalPage(t, nextA, share) {
  const a = deferred(), b = deferred();
  const replies = { a: [a.promise, nextA], b: [b.promise] };
  const { page, log, detail } = await openPerson(t, { share, call: (_, { machine }) => replies[machine].shift() });
  const button = (label, index) => buttonIn(page, index == null ? detail : channelsIn(page, detail)[index], label);
  const click = (label, index) => button(label, index).fire('click');
  const all = () => { click('从所有电脑移除…'); click('从所有电脑移除'); };
  const single = index => { click('移除…', index); click('移除这条连接', index); };
  const calls = () => log.calls.map(c => [c.machine, c.input.node, c.op]);
  const locked = index => {
    for (const label of ['重新互认', '移除…']) assert.notEqual(button(label, index).attrs.disabled, undefined, label);
  };
  return { a, b, page, log, detail, button, click, all, single, calls, locked };
}

const removeA = ['a', 'n1', 'remove'], removeB = ['b', 'n2', 'remove'];
const replacement = { friends: [{ ...PERSON('n1'), author: OTHER }] };
async function checkReplacement(page, detail, author = OTHER) {
  const tile = tiles(page).find(one => one.textContent.includes(identityTitle(author)));
  assert.ok(tile, 'replacement is listed');
  if (detail.hidden) tile.fire('click');
  await flush();
  assert.ok(detail.textContent.includes(author));
  assert.doesNotMatch(detail.textContent, /正在移除|正在逐机移除|移除失败|已移除|已从|没有全部移除/);
  for (const label of ['重新互认', '移除好友…']) assert.equal(buttonIn(page, detail, label).attrs.disabled, undefined);
  buttonIn(page, detail, '授予…').fire('click');
  await flush();
  const form = formOf(page);
  buttonIn(page, form, '更换').fire('click');
  assert.equal(pickIn(page, form, identityTitle(author)).attrs.disabled, undefined);
}

for (const order of ['reply first', 'directory first']) {
  test(`reused node: single removal, ${order}`, async t => {
    const { page, log, detail, removal, status } = await startRemoval(t);
    if (order === 'reply first') {
      removal.resolve({});
      await flush();
      for (const record of [{ friends: [{ ...PERSON('n1'), peerNode: 'renamed' }] }, status]) {
        feed(log, 'a', record);
        assert.equal(tiles(page).length, 0, 'late records for the removed identity stay hidden');
      }
    } else feed(log, 'a', { friends: [] });
    feed(log, 'a', replacement);
    assert.equal(tiles(page).length, 1);
    if (order === 'directory first') removal.resolve({});
    await flush();
    feed(log, 'a', replacement);
    await checkReplacement(page, detail);
    assert.deepEqual(log.calls, [{ machine: 'a', op: 'remove', input: { node: 'n1' } }]);
  });
}

test('reused node: bulk removal leaves the other machine locked only for its original friend', async t => {
  const { a, b, page, log, detail, all, calls, locked } = await removalPage(t);
  feed(log, 'b', { friends: [PERSON('n1')] });
  all();
  a.resolve();
  await flush();
  b.resolve();
  await flush();
  feed(log, 'a', { friends: [{ ...PERSON('n1'), peerNode: 'renamed' }] });
  locked(0);
  locked(1);
  feed(log, 'a', replacement);
  assert.notEqual(buttonIn(page, detail, '重新互认').attrs.disabled, undefined);
  headCloseOf(page, detail).fire('click');
  await checkReplacement(page, detail);
  assert.deepEqual(calls(), [removeA, ['b', 'n1', 'remove']]);
});

test('reused node: late bulk reply and summary belong to the original friend', async t => {
  const { a, b, page, log, detail, all, calls } = await removalPage(t);
  all();
  a.resolve();
  await flush();
  feed(log, 'a', { friends: [] });
  feed(log, 'b', { friends: [{ ...PERSON('n2'), author: OTHER }] });
  b.resolve();
  await flush();
  await checkReplacement(page, detail);
  assert.deepEqual(calls(), [removeA, removeB]);
});

test('reused node: a late refusal cannot overwrite a new handshake', async t => {
  const next = deferred();
  const { a, page, log, detail, click, calls } = await removalPage(t, next.promise);
  feed(log, 'b', { friends: [] });
  click('移除好友…');
  click('移除好友');
  feed(log, 'a', replacement);
  assert.ok(buttonIn(page, detail, '重新互认'), 'new friend has no old confirmation');
  click('重新互认');
  a.reject(new Error('旧连接拒绝'));
  await flush();
  assert.ok(detail.textContent.includes('正在互认…'));
  assert.doesNotMatch(detail.textContent, /旧连接拒绝/);
  assert.notEqual(buttonIn(page, detail, '移除好友…').attrs.disabled, undefined);
  next.resolve();
  await flush();
  assert.ok(detail.textContent.includes('互认完成'));
  assert.deepEqual(calls(), [removeA, ['a', 'n1', 'handshake']]);
});

const originalTime = 1700000000000;
const admitted = (node, createdAt = originalTime) => ({ friends: [{ ...PERSON(node), createdAt }] });
for (const order of ['direct', 'via-empty']) {
  test(`readmission: ${order} keeps the new connection usable before and after the old reply`, async t => {
    const { a, page, log, detail, click, calls } = await removalPage(t);
    feed(log, 'b', { friends: [] });
    feed(log, 'a', admitted('n1'));
    click('移除好友…');
    click('移除好友');
    if (order === 'via-empty') feed(log, 'a', { friends: [] });
    feed(log, 'a', admitted('n1', originalTime + 1000));
    assert.equal(tiles(page).length, 1);
    assert.doesNotMatch(detail.textContent, /确定吗/);
    await checkReplacement(page, detail, FRIEND);
    buttonIn(page, footOf(page, formOf(page)), '取消').fire('click');
    assert.deepEqual(calls(), [removeA]);
    a.resolve({ ok: true });
    await flush();
    assert.equal(detail.hidden, false);
    await checkReplacement(page, detail, FRIEND);
    assert.deepEqual(calls(), [removeA]);
  });
}

test('readmission: bulk removal skips B rebuilt before its turn and leaves A’s new connection alone', async t => {
  const { a, page, log, detail, all, button, calls } = await removalPage(t);
  feed(log, 'a', admitted('n1'));
  feed(log, 'b', admitted('n2'));
  all();
  feed(log, 'b', admitted('n2', originalTime + 1000));
  a.resolve();
  await flush();
  assert.deepEqual(calls(), [removeA]);
  assert.ok(detail.textContent.includes('B：跳过 1 条'));
  for (const label of ['重新互认', '移除…']) assert.equal(button(label, 1).attrs.disabled, undefined);
  feed(log, 'a', admitted('n1', originalTime + 1000));
  for (const label of ['重新互认', '移除…']) assert.equal(button(label, 0).attrs.disabled, undefined);
  assert.doesNotMatch(detail.textContent, /已移除|没有全部移除/);
  assert.equal(buttonIn(page, detail, '从所有电脑移除…').attrs.disabled, undefined);
  assert.deepEqual(calls(), [removeA]);
});

test('readmission: a late bulk reply does not lock a rebuilt connection or leave its progress', async t => {
  const { a, b, page, log, detail, all, calls } = await removalPage(t);
  feed(log, 'b', admitted('n2'));
  all();
  a.resolve();
  await flush();
  feed(log, 'a', { friends: [] });
  feed(log, 'b', { friends: [] });
  feed(log, 'b', admitted('n2', originalTime + 1000));
  await checkReplacement(page, detail, FRIEND);
  buttonIn(page, footOf(page, formOf(page)), '取消').fire('click');
  b.resolve();
  await flush();
  await checkReplacement(page, detail, FRIEND);
  assert.deepEqual(calls(), [removeA, removeB]);
});

test('readmission: updatedAt, directory version and missing createdAt preserve the original removal', async t => {
  const { a, page, log, detail, click, calls } = await removalPage(t);
  feed(log, 'b', { friends: [] });
  feed(log, 'a', admitted('n1'));
  click('移除好友…');
  click('移除好友');
  for (const [version, createdAt] of [[1001, originalTime], [1002, undefined]]) {
    log.watches[0].cb({ type: 'MODIFIED', entry: { owner: 'a', version, spec: { author: AUTHOR },
      status: { friends: [{ ...PERSON('n1'), createdAt, updatedAt: originalTime + version }] } } });
    assert.ok(detail.textContent.includes('正在移除…'));
    click('移除好友');
  }
  a.resolve();
  await flush();
  assert.equal(tiles(page).length, 0);
  feed(log, 'a', admitted('n1', originalTime + 1000));
  await checkReplacement(page, detail, FRIEND);
  assert.deepEqual(calls(), [removeA]);
});

test('regrouped channel: binding a pending node keeps its removal locked and its refusal visible', async t => {
  const gate = deferred();
  const { page, log } = await open(t, { call: () => gate.promise });
  feed(log, 'a', { friends: [{ node: 'n1', bound: false }] });
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0], button = label => buttonIn(page, detail, label);
  const handshake = button('重新互认');
  button('移除好友…').fire('click');
  const confirm = button('移除好友');
  confirm.fire('click');
  feed(log, 'a', { friends: [PERSON('n1')] });
  assert.ok(detail.textContent.includes(FRIEND));
  handshake.fire('click');
  confirm.fire('click');
  button('移除好友…')?.fire('click');
  button('移除好友').fire('click');
  assert.deepEqual(log.calls, [{ machine: 'a', op: 'remove', input: { node: 'n1' } }]);
  assert.notEqual(button('移除好友').attrs.disabled, undefined);
  assert.ok(detail.textContent.includes('正在移除…'));
  gate.reject(new Error('持有机拒绝'));
  await flush();
  assert.ok(detail.textContent.includes('移除失败：持有机拒绝'));
  assert.equal(button('移除好友').attrs.disabled, undefined);
});

test('regrouped channel: a removed machine upgrading to a person stays removed until the root changes', async t => {
  const { page, log } = await open(t);
  const machine = { node: 'n1', author: FM, machine: FM, bound: true };
  feed(log, 'a', { friends: [machine] });
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0];
  buttonIn(page, detail, '移除好友…').fire('click');
  buttonIn(page, detail, '移除好友').fire('click');
  await flush();
  for (const record of [
    { node: 'n1', machine: FM, certified: true },
    PERSON('n1'),
    { ...PERSON('n1'), certified: false, peerNode: 'renamed' },
    PERSON('n1'),
    { node: 'n1' },
  ]) {
    feed(log, 'a', { friends: [record] });
    assert.equal(tiles(page).length, 0, 'the old connection stays hidden');
  }
  feed(log, 'a', replacement);
  await checkReplacement(page, detail);
  assert.deepEqual(log.calls, [{ machine: 'a', op: 'remove', input: { node: 'n1' } }]);
});

for (const prior of ['unopened', 'cached', 'late']) {
  test(`regrouped channel: bulk removal retains the result when only B’s conflict remains, operations ${prior}`, async t => {
    const old = deferred();
    const share = { 'ledger.list': byMachine({ a: old.promise, b: () => { throw new Error('旧分组读取失败'); } }) };
    const { a, b, page, log, detail, all, calls } = await removalPage(t, undefined, share);
    const reads = () => sentOf(log, 'ledger.list').map(({ machine, msg }) => [machine, msg.friend, msg.limit]);
    feed(log, 'b', { friends: [{ ...PERSON('n2'), conflict: true }] });
    if (prior !== 'unopened') {
      await openOps(page);
      assert.deepEqual(reads(), [['a', FRIEND, 20], ['b', FRIEND, 20]]);
      if (prior === 'cached') {
        old.resolve(ledgerRows('旧分组记录'));
        await flush();
        assert.match(opsOf(page).textContent, /旧分组记录/);
      }
    }
    all();
    a.resolve();
    await flush();
    assert.deepEqual(calls(), [removeA, removeB]);
    feed(log, 'a', { friends: [] });
    b.reject(new Error('冲突未解决'));
    await flush();
    assert.equal(detail.hidden, false);
    const previous = opsOf(page).textContent;
    share['ledger.list'] = () => {
      if (prior === 'cached') throw new Error('账本不可用');
      return ledgerRows('B 的单机记录');
    };
    const before = reads().length;
    await openOps(page);
    if (prior === 'late') {
      old.resolve(ledgerRows('旧分组记录'));
      await flush();
    }
    assert.doesNotMatch(previous, /旧分组/);
    assert.deepEqual(reads().slice(before), [['b', FRIEND, 20]]);
    assert.match(opsOf(page).textContent, prior === 'cached' ? /B 读不到操作记录：账本不可用/ : /B 的单机记录/);
    assert.doesNotMatch(opsOf(page).textContent, /正在读取|旧分组/);
    assert.ok(detail.textContent.includes('A：已移除 1 条连接'));
    assert.ok(detail.textContent.includes('B：失败：冲突未解决'));
    assert.deepEqual(calls(), [removeA, removeB]);
  });
}

test('directory gap: a node alone cannot attach a keyless removal to a new friend', async t => {
  const gate = deferred();
  const { page, log } = await open(t, { call: () => gate.promise });
  feed(log, 'a', { friends: [{ node: 'n1', bound: false }] });
  tiles(page)[0].fire('click');
  const detail = scrims(page)[0];
  buttonIn(page, detail, '移除好友…').fire('click');
  buttonIn(page, detail, '移除好友').fire('click');
  feed(log, 'a', { friends: [] });
  feed(log, 'a', replacement);
  gate.resolve();
  await flush();
  await checkReplacement(page, detail);
  assert.deepEqual(log.calls, [{ machine: 'a', op: 'remove', input: { node: 'n1' } }]);
});

for (const result of ['success', 'refused', 'timeout']) {
  test(`directory gap: single removal still owns the restored connection until ${result}`, async t => {
    const { page, log, detail, removal, status } = await startRemoval(t);
    const button = label => buttonIn(page, detail, label);
    feed(log, 'a', { friends: [] });
    assert.equal(tiles(page).length, 0);
    feed(log, 'a', status);
    assert.equal(tiles(page).length, 1);
    assert.ok(detail.textContent.includes(FRIEND) && detail.textContent.includes('正在移除…'));
    assert.notEqual(button('移除好友').attrs.disabled, undefined);
    button('移除好友').fire('click');
    const reason = result === 'timeout' ? '请求超时' : '拒绝移除';
    if (result === 'success') removal.resolve({});
    else removal.reject(new Error(reason));
    await flush();
    feed(log, 'a', status);
    assert.equal(detail.hidden, result === 'success');
    assert.equal(tiles(page).length, result === 'success' ? 0 : 1);
    if (result !== 'success') {
      assert.ok(detail.textContent.includes(`移除失败：${reason}`));
      assert.equal(button('移除好友').attrs.disabled, undefined);
    }
    assert.deepEqual(log.calls, [{ machine: 'a', op: 'remove', input: { node: 'n1' } }]);
  });
}

for (const result of ['success', 'refused']) {
  test(`directory gap: bulk removal keeps the restored row locked and reports ${result}`, async t => {
    const { a, b, page, log, detail, all, button, click, calls, locked } = await removalPage(t);
    all();
    feed(log, 'a', { friends: [] });
    feed(log, 'a', { friends: [PERSON('n1')] });
    assert.equal(channelsIn(page, detail).length, 2);
    locked(0);
    click('重新互认', 0);
    click('移除…', 0);
    assert.deepEqual(calls(), [removeA]);
    if (result === 'success') a.resolve();
    else a.reject(new Error('拒绝移除'));
    await flush();
    b.resolve();
    await flush();
    feed(log, 'a', { friends: [PERSON('n1')] });
    assert.equal(detail.hidden, false);
    assert.ok(detail.textContent.includes('B：已移除 1 条连接'));
    assert.ok(detail.textContent.includes(result === 'success' ? 'A：已移除 1 条连接' : 'A：失败：拒绝移除'));
    if (result === 'success') locked(0);
    else assert.equal(button('移除…', 0).attrs.disabled, undefined);
    locked(1);
    assert.deepEqual(calls(), [removeA, removeB]);
  });
}

for (const action of ['single', 'handshake']) {
  test(`all-${action}: a pending bulk removal owns A until the directory drops it`, async t => {
    const { a, b, all, button, click, calls, locked } = await removalPage(t);
    click('移除…', 0);
    const confirm = button('移除这条连接', 0);
    click('取消');
    all();
    if (action === 'single') confirm.fire('click');
    else click('重新互认', 0);
    assert.deepEqual(calls(), [removeA]);
    locked(0);
    a.resolve();
    await flush();
    locked(0);
    locked(1);
    b.resolve();
    await flush();
    locked(0);
    locked(1);
    assert.deepEqual(calls(), [removeA, removeB]);
  });

  test(`${action}-all: a pending A blocks bulk confirmation but leaves B usable`, async t => {
    const { a, b, button, click, single, calls, locked } = await removalPage(t);
    click('从所有电脑移除…');
    const confirm = button('从所有电脑移除');
    if (action === 'single') single(0);
    else click('重新互认', 0);
    confirm.fire('click');
    const first = action === 'single' ? removeA : ['a', 'n1', 'handshake'];
    assert.deepEqual(calls(), [first]);
    assert.notEqual(button(action === 'single' ? '从所有电脑移除…' : '从所有电脑移除').attrs.disabled, undefined);
    single(1);
    b.resolve();
    await flush();
    a.resolve();
    await flush();
    locked(1);
    assert.deepEqual(calls(), [first, removeB]);
  });
}

for (const timing of ['pending', 'gone', 'success-before-watch']) {
  test(`later-${timing}: bulk removal never repeats the independent removal of B`, async t => {
    const { a, b, page, log, detail, all, single, button, calls, locked } = await removalPage(t);
    all();
    assert.equal(button('移除…', 1).attrs.disabled, undefined);
    single(1);
    assert.deepEqual(calls(), [removeA, removeB]);
    if (timing !== 'pending') {
      b.resolve();
      await flush();
      locked(1);
      if (timing === 'gone') feed(log, 'b', { friends: [] });
    }
    a.resolve();
    await flush();
    assert.deepEqual(calls(), [removeA, removeB]);
    assert.ok(detail.textContent.includes('A：已移除 1 条连接'));
    if (timing === 'pending') {
      assert.ok(detail.textContent.includes('没有全部移除') && detail.textContent.includes('处理中'));
      assert.equal(headCloseOf(page, detail).disabled, true);
      assert.notEqual(button('移除这条连接', 1).attrs.disabled, undefined);
      button('移除这条连接', 1).fire('click');
      b.resolve();
      await flush();
    }
    if (timing !== 'pending') assert.ok(detail.textContent.includes(timing === 'gone' ? '原连接已不在目录中' : '已单独移除'));
    if (timing !== 'gone') locked(1);
    assert.deepEqual(calls(), [removeA, removeB]);
    assert.equal(headCloseOf(page, detail).disabled, false);
  });
}

test('bulk removal locks only the machine-node pair and counts partial results on one machine', async t => {
  const next = deferred();
  const { a, b, log, detail, all, click, calls, locked } = await removalPage(t, next.promise);
  feed(log, 'a', { friends: [PERSON('n1'), PERSON('n2')] });
  feed(log, 'b', { friends: [PERSON('n1')] });
  all();
  locked(0);
  click('重新互认', 1);
  click('重新互认', 2);
  const expected = [removeA, ['a', 'n2', 'handshake'], ['b', 'n1', 'handshake']];
  assert.deepEqual(calls(), expected);
  a.resolve();
  await flush();
  assert.ok(detail.textContent.includes('A：已移除 1 条连接；跳过 1 条'));
  locked(1);
  locked(2);
  next.resolve();
  b.resolve();
  await flush();
  assert.deepEqual(calls(), expected);
});

test('bulk removal skips a reassigned node and never adds new connections to the confirmed list', async t => {
  const { a, log, detail, all, calls } = await removalPage(t);
  all();
  feed(log, 'b', { friends: [{ ...PERSON('n2'), author: OTHER }, PERSON('n3')] });
  a.resolve();
  await flush();
  assert.deepEqual(calls(), [removeA]);
  assert.ok(detail.textContent.includes('没有全部移除') && detail.textContent.includes('B：'));
});

test('both cancellations write nothing, single removal holds the detail and a rejection permits confirmed retry', async t => {
  const { a, page, detail, click, single, button, calls, locked } = await removalPage(t);
  click('移除…', 0);
  click('取消');
  click('从所有电脑移除…');
  click('取消');
  assert.deepEqual(calls(), []);
  single(0);
  for (const label of ['取消', '移除这条连接']) {
    assert.notEqual(button(label, 0).attrs.disabled, undefined);
    click(label, 0);
  }
  headCloseOf(page, detail).fire('click');
  detail.fire('click');
  page.dispatch('keydown', { key: 'Escape' });
  assert.equal(detail.hidden, false);
  assert.deepEqual(calls(), [removeA]);
  a.reject(new Error('拒绝移除'));
  await flush();
  assert.ok(detail.textContent.includes('移除失败：拒绝移除'));
  assert.equal(button('移除这条连接', 0).attrs.disabled, undefined);
  click('移除这条连接', 0);
  await flush();
  assert.deepEqual(calls(), [removeA, removeA]);
  locked(0);
});

test('bulk removal reports partial failure and only the failed row can retry', async t => {
  const { a, b, detail, all, single, button, calls, locked } = await removalPage(t);
  all();
  a.reject(new Error('拒绝移除'));
  b.resolve();
  await flush();
  assert.ok(detail.textContent.includes('没有全部移除') && detail.textContent.includes('A：失败：拒绝移除') && detail.textContent.includes('B：已移除 1 条连接'));
  locked(1);
  assert.equal(button('移除…', 0).attrs.disabled, undefined);
  single(0);
  await flush();
  assert.deepEqual(calls(), [removeA, removeB, removeA]);
  locked(0);
  locked(1);
});

test('removing from every machine goes machine by machine and sums up per machine: an offline one is said to be left, never 全部完成', async t => {
  const { page, log, detail } = await openPerson(t, { offline: ['b'] });
  buttonIn(page, detail, '从所有电脑移除…').fire('click');
  buttonIn(page, detail, '从所有电脑移除').fire('click');
  await flush();
  assert.deepEqual(callsOf(log, 'remove'), [[{ node: 'n1' }, 'a']], 'nothing is sent to the offline machine');
  const text = detail.textContent;
  assert.ok(text.includes('没有全部移除') && text.includes('A：已移除 1 条连接') && text.includes('B：离线，没有移除'), text);
  assert.ok(!text.includes('已从 2 台电脑移除'));
});

test('a machine-only friend (not certified) is never merged into the person: it has its own tile naming its machine and its own detail', async t => {
  const { page, log } = await open(t, { machines: [A, B] });
  feed(log, 'a', { friends: [PERSON('n1')] });
  feed(log, 'b', { friends: [{ node: 'n2', author: FRIEND, bound: true }] });
  await flush();
  assert.equal(tiles(page).length, 2);
  const lone = tiles(page).find(tile => tile.textContent.includes('仅 B'));
  lone.fire('click');
  await flush();
  assert.ok(scrims(page)[0].textContent.includes('单机好友 · 仅在 B'));
});

// ---- 统一表单：授予对象、资源选择器、资源专属配置、底部确认区 ----
async function openForm(t, options) {
  const opened = await openPerson(t, options);
  buttonIn(opened.page, opened.detail, '授予…').fire('click');
  await flush();
  return { ...opened, form: formOf(opened.page) };
}

test('the unified form is prefilled with the friend (changeable), its resource picker searches as you type and groups by holder machine, names the reason of what cannot be picked, and the fixed footer restates what will be granted', async t => {
  const { page, form } = await openForm(t, { directory: { 'coda/thread@1': [{ id: 'tb', owner: 'b', spec: { title: '调试会话' } }, { id: 'ta', owner: 'a', spec: { title: '调试会话' } }] },
    share: { 'grants.targets': () => TARGETS, 'agents.targets': () => [{ id: AG, title: 'Claude' }] } });
  assert.equal(form.hidden, false);
  assert.ok(page.all(n => cls(n) === 'chip-line', form)[0].textContent.includes(identityTitle(FRIEND)), 'the friend is prefilled');
  assert.ok(buttonIn(page, form, '更换'), 'and can be changed');
  assert.deepEqual(page.all(n => cls(n) === 'pick-head', form).map(n => n.children[0]), ['A', 'B'], 'grouped by holder machine');
  assert.equal(page.all(n => n.tag === 'select', form).length, 0, 'no bare native select');
  const pi = pickIn(page, form, '阳台的树莓派');
  assert.ok('disabled' in pi.attrs && pi.textContent.includes('远程执行没打开'));
  const sessions = page.all(n => n.tag === 'button' && cls(n) === 'pick' && n.textContent.includes('调试会话'), form);
  assert.equal(sessions.length, 2, 'the same name on two machines stays two items');
  const search = inputIn(page, form, '搜索资源');
  type(search, '车库');
  assert.deepEqual(page.all(n => n.tag === 'button' && cls(n) === 'pick', form).map(n => n.textContent.includes('车库的 Linux')), [true]);
  assert.equal(inputIn(page, form, '搜索资源'), search, 'the search box is not rebuilt while typing');
  type(search, '');
  buttonIn(page, form, '远程执行机器').fire('click');
  assert.ok(page.all(n => n.tag === 'button' && cls(n) === 'pick', form).every(n => n.textContent.includes('远程执行机器')));
  pickIn(page, form, '书房的 Mac mini').fire('click');
  const foot = footOf(page, form).textContent;
  for (const part of ['对象', identityTitle(FRIEND), '资源', '远程执行机器 · 书房的 Mac mini', '持有机', 'A', '权限', '整台机器']) assert.ok(foot.includes(part), part);
  assert.ok(form.textContent.includes('以目标机后端所在的系统用户（leavan）身份执行'), 'the whole machine warns it runs as that user');
});

// 跨机会话授权（v2）：持有机 coda/resource-grant@1 上的一份授权。
const v2Grant = (grantId, over = {}) => ({ grantId, resource: { kind: 'coda/thread@1', id: 'tb', holder: 'b' }, subject: { kind: 'rootAuthor', key: FRIEND }, capability: 'session-read',
  state: 'active', createdAt: 1, updatedAt: 1, ...over });
test('opened with args.sessionShare the form prefills the session on the machine its target names (not the first one), the friend is picked, and the grant is issued on that holder\'s coda/resource-grant@1 with the requestId as the call id, then announced through a gateway', async t => {
  const { page, log } = await open(t, { machines: [A, B], args: { sessionShare: { kind: 'coda/thread@1', id: 'tb', title: '在 B 上的会话', memberId: 'b' } },
    grants: (target, op, input) => (op === 'issue' ? v2Grant('g9', { resource: input.resource }) : { grants: [] }) });
  feed(log, 'a', { friends: [PERSON('n1')] });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  const form = formOf(page);
  assert.equal(form.hidden, false);
  assert.ok(form.textContent.includes('在 B 上的会话') && form.textContent.includes('持有机 B'));
  assert.ok(form.textContent.includes('只读'));
  pickIn(page, form, identityTitle(FRIEND)).fire('click');
  // TA 的详情没开：表单先向持有机 B 核对 TA 对这个会话有没有有效授权，核对完才放提交。
  assert.equal(buttonIn(page, footOf(page, form), '授权只读').disabled, true);
  assert.ok(footOf(page, form).textContent.includes('正在核对 TA 是否已有这个会话的授权'), footOf(page, form).textContent);
  await flush();
  assert.deepEqual(log.queries.filter(q => q.target.kind === RG && q.target.id === 'b' && q.params.subject).map(q => [q.op, q.params]),
    [['list', { resource: { kind: 'coda/thread@1', id: 'tb' }, subject: { kind: 'rootAuthor', key: FRIEND }, state: 'active', limit: 100 }]]);
  buttonIn(page, footOf(page, form), '授权只读').fire('click');
  await flush();
  const issued = log.calls.filter(c => c.op === 'issue');
  assert.deepEqual(issued.map(c => [c.machine, c.input]), [['b', { resource: { kind: 'coda/thread@1', id: 'tb', holder: 'b' }, subject: { kind: 'rootAuthor', key: FRIEND }, capability: 'session-read' }]]);
  assert.ok(issued[0].id, 'the call id is the requestId');
  assert.deepEqual(sentOf(log, 'sessions.grant'), [], 'no single-machine grant any more');
  assert.deepEqual(sentOf(log, 'sessions.announce').map(s => [s.machine, s.msg.grantId, s.msg.holder, s.msg.friend, s.msg.target]),
    [['a', 'g9', 'b', FRIEND, { kind: 'coda/thread@1', id: 'tb', title: '在 B 上的会话' }]]);
  assert.equal(form.hidden, true);
});

test('directories: each row is its own card with an inline error (absolute path, overlap with the row it overlaps); at most 50 rows; at least one read-write; the confirm stays off until all is right', async t => {
  const { page, log, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': msg => execOut('g2', { restrict: msg.restrict }) } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  page.all(n => n.tag === 'input' && n.attrs.type === 'radio', form)[1].fire('change');
  const submit = () => buttonIn(page, footOf(page, form), '授予');
  const cards = () => page.all(n => n.tag === 'li' && cls(n).startsWith('dir-card'), form);
  const errors = () => cards().map(card => page.all(n => cls(n) === 'row-error' && !n.hidden, card).map(n => n.textContent)[0] ?? null);
  assert.equal(submit().disabled, true);
  const first = inputIn(page, form, '第 1 行的路径');
  type(first, 'work');
  assert.deepEqual(errors(), ['第 1 行：要填目标机上的绝对路径，以 / 开头']);
  assert.equal(inputIn(page, form, '第 1 行的路径'), first, 'typing never rebuilds the row');
  type(first, '/Users/me/work');
  buttonIn(page, form, '添加目录').fire('click');
  type(inputIn(page, form, '第 2 行的路径'), '/Users/me/work/sub');
  assert.ok(errors()[0].includes('与第 2 行（/Users/me/work/sub）重叠') && errors()[1].includes('与第 1 行（/Users/me/work）重叠'));
  assert.equal(submit().disabled, true);
  type(inputIn(page, form, '第 2 行的路径'), '/Users/me/notes');
  assert.deepEqual(errors(), [null, null]);
  buttonIn(page, form, '只读').fire('click');
  assert.ok(form.textContent.includes('至少要有一个「读写」的目录'));
  assert.equal(submit().disabled, true);
  page.all(n => n.tag === 'button' && n.attrs['aria-label'] === '第 1 行读写', form)[0].fire('click');
  assert.equal(submit().disabled, false);
  while (cards().length < 50) buttonIn(page, form, '添加目录').fire('click');
  assert.equal(buttonIn(page, form, '添加目录').disabled, true, 'no 51st row');
  while (cards().length > 2) buttonIn(page, cards().at(-1), '移除').fire('click');
  submit().fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'grants.grant')[0].msg.restrict, { dirs: [{ path: '/Users/me/work', access: 'rw' }, { path: '/Users/me/notes', access: 'ro' }] });
});

test('directories: three rows where the second and third both lie in the first (/work, /work/a, /work/b) each get an inline overlap error, not only the first pair; a malformed row is the only one left out of the comparison', async t => {
  const { page, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  page.all(n => n.tag === 'input' && n.attrs.type === 'radio', form)[1].fire('change');
  const cards = () => page.all(n => n.tag === 'li' && cls(n).startsWith('dir-card'), form);
  const errors = () => cards().map(card => page.all(n => cls(n) === 'row-error' && !n.hidden, card).map(n => n.textContent)[0] ?? null);
  type(inputIn(page, form, '第 1 行的路径'), '/work');
  buttonIn(page, form, '添加目录').fire('click');
  type(inputIn(page, form, '第 2 行的路径'), '/work/a');
  buttonIn(page, form, '添加目录').fire('click');
  type(inputIn(page, form, '第 3 行的路径'), '/work/b');
  const [one, two, three] = errors();
  assert.ok(one?.startsWith('第 1 行：与第 2 行（/work/a）重叠'), one);
  assert.ok(two?.startsWith('第 2 行：与第 1 行（/work）重叠'), two);
  assert.ok(three?.startsWith('第 3 行：与第 1 行（/work）重叠'), three);
  assert.equal(buttonIn(page, footOf(page, form), '授予').disabled, true);
  type(inputIn(page, form, '第 1 行的路径'), 'work');
  assert.deepEqual(errors(), ['第 1 行：要填目标机上的绝对路径，以 / 开头', null, null], 'a row that cannot be parsed is not compared');
});

test('the target machine\'s answers: a directory that does not exist marks its row; sandbox_unsupported is told as the platform precondition, not a row; neither falls back to the whole machine', async t => {
  const answers = [refusedWith('restrict_dir_not_found', '目录不存在：/Users/me/gone'), refusedWith('sandbox_unsupported', 'sandbox-exec 不在')];
  const { page, log, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => { throw answers.shift(); } } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  page.all(n => n.tag === 'input' && n.attrs.type === 'radio', form)[1].fire('change');
  type(inputIn(page, form, '第 1 行的路径'), '/Users/me/gone');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  assert.ok(form.textContent.includes('第 1 行（/Users/me/gone）：目录在目标机上不存在'));
  assert.ok(cls(page.all(n => n.tag === 'li' && cls(n).startsWith('dir-card'), form)[0]).includes('bad'), 'the row is marked');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  const platform = page.all(n => cls(n) === 'note-box platform', form)[0];
  assert.ok(platform.textContent.includes('平台前提') && platform.textContent.includes('/usr/bin/sandbox-exec') && platform.textContent.includes('不会改成整台机器'));
  assert.ok(!platform.textContent.includes('第 1 行'), 'not pinned on a row');
  assert.equal(form.hidden, false);
  assert.deepEqual(sentOf(log, 'grants.grant').map(s => s.msg.restrict === undefined), [false, false], 'never retried as the whole machine');
});

test('仅限目录 is greyed out for a machine that is not a Mac, naming the sandbox-exec precondition', async t => {
  const { page, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS } });
  pickIn(page, form, '车库的 Linux').fire('click');
  const [, dirs] = page.all(n => n.tag === 'input' && n.attrs.type === 'radio', form);
  assert.ok('disabled' in dirs.attrs);
  assert.ok(form.textContent.includes('需要目标机是 macOS 并有 /usr/bin/sandbox-exec（这台是 Ubuntu 24.04）'));
});

test('the Agent display name is checked inline: at most 120 characters, no line breaks or control characters', async t => {
  const { page, form } = await openForm(t, { share: { 'agents.targets': () => [{ id: AG, title: 'Claude' }] } });
  pickIn(page, form, 'Claude').fire('click');
  const label = inputIn(page, form, '展示名');
  type(label, 'x'.repeat(121));
  assert.ok(form.textContent.includes('展示名至多 120 个字符'));
  assert.equal(buttonIn(page, footOf(page, form), '借出').disabled, true);
  type(label, '第一行\n第二行');
  assert.ok(form.textContent.includes('不能有换行或控制字符'));
  type(label, '主力');
  assert.equal(buttonIn(page, footOf(page, form), '借出').disabled, false);
});

// 选过 Agent（配置区画了展示名输入与它的错误提示）后：更换资源、改选会话或远程执行、换授予对象，配置区重建或清空，不残留旧的展示名控件。
test('after an Agent was picked, 更换 to no resource, then a session, then a remote-exec machine, and switching the friend (which drops the picked Agent) all redraw the form without throwing', async t => {
  const { page, log, form } = await openForm(t, { directory: { 'coda/thread@1': [{ id: 'ta', owner: 'a', spec: { title: '调试会话' } }] },
    share: { 'agents.targets': () => [{ id: AG, title: 'Claude' }], 'grants.targets': () => TARGETS } });
  feed(log, 'a', { friends: [PERSON('n1'), { node: 'n3', author: OTHER, bound: true, certified: true, machine: `ed25519:${'4b'.repeat(32)}`, peerNode: 'other' }] });
  await flush();
  const changeResource = () => page.all(n => n.tag === 'button' && n.textContent === '更换' && n.attrs['data-focus-id'] !== 'who-toggle', form)[0];
  const pickAgent = () => { pickIn(page, form, 'Claude').fire('click'); assert.ok(inputIn(page, form, '展示名'), 'the Agent label is drawn'); };
  pickAgent();
  changeResource().fire('click');
  assert.ok(inputIn(page, form, '搜索资源') && !inputIn(page, form, '展示名'), 'back to the picker');
  assert.equal(buttonIn(page, footOf(page, form), '授予').disabled, true);
  pickIn(page, form, '调试会话').fire('click');
  await flush();
  assert.ok(form.textContent.includes('只读：TA 只能查看这个会话'), form.textContent);
  changeResource().fire('click');
  pickAgent();
  changeResource().fire('click');
  pickIn(page, form, '书房的 Mac mini').fire('click');
  assert.ok(form.textContent.includes('整台机器') && !inputIn(page, form, '展示名'), form.textContent);
  changeResource().fire('click');
  pickAgent();
  buttonIn(page, form, '更换').fire('click');
  pickIn(page, form, identityTitle(OTHER)).fire('click');
  await flush();
  assert.ok(inputIn(page, form, '搜索资源') && !inputIn(page, form, '展示名'), 'switching the friend dropped the Agent and its label');
  assert.ok(page.all(n => cls(n) === 'chip-line', form)[0].textContent.includes(identityTitle(OTHER)));
});

// ---- 写的恢复：requestId 与只读查回 ----
test('a grant with no answer is 结果待确认 on the form and as a row; 查回 with the same requestId: not-found turns it 结果无法确认 and stops resending, an unreachable lookup keeps it pending', async t => {
  const timers = stubTimers(t);
  const lookups = [() => { throw new Error('网关不可达'); }, () => ({ status: 'not-found' })];
  const { page, log, detail, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => deferred().promise,
    'grants.lookup': () => lookups.shift()() } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  assert.ok(footOf(page, form).textContent.includes('结果待确认'));
  const [grant] = sentOf(log, 'grants.grant');
  const pendingRow = () => listRows(page, detail).find(row => row.textContent.includes('rx-1') || row.textContent.includes('提交中'));
  assert.equal(badgeOf(page, pendingRow()), '结果待确认');
  buttonIn(page, footOf(page, form), '查回').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'grants.lookup').map(s => [s.msg.requestId, s.machine]), [[grant.msg.requestId, 'a']]);
  assert.ok(footOf(page, form).textContent.includes('结果待确认'), 'an unreachable lookup keeps it pending');
  buttonIn(page, footOf(page, form), '查回').fire('click');
  await flush();
  assert.ok(footOf(page, form).textContent.includes('结果无法确认'));
  assert.equal(badgeOf(page, pendingRow()), '结果无法确认');
  while (timers.has(3000)) { timers.fire(3000); await flush(); }
  assert.equal(sentOf(log, 'grants.grant').length, 1, 'never resent once unconfirmed');
});

test('within the window the write is resent on its original path with the original requestId until it lands; a lookup that finds it ends it as done', async t => {
  const timers = stubTimers(t);
  let answer = () => deferred().promise;
  const { page, log, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => answer() } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  answer = () => execOut('g7');
  timers.fire(3000);
  await flush();
  const sent = sentOf(log, 'grants.grant');
  assert.equal(sent.length, 2);
  assert.deepEqual([sent[1].machine, sent[1].msg.requestId, sent[1].msg.target], [sent[0].machine, sent[0].msg.requestId, sent[0].msg.target], 'same path, same requestId');
  assert.equal(form.hidden, true, 'it landed: the form closes');
});

test('a retry the writing end answers request_expired at the edge of the window (the first send had landed) is not ended as failed: no more rewrites, the original requestId is looked up at once and found settles it as done', async t => {
  const timers = stubTimers(t);
  const answers = [() => deferred().promise, () => { throw refusedWith('request_expired', '请求号已超出重试窗口，请用 lookup 查回结果'); }];
  const { page, log, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => answers.shift()(),
    'grants.lookup': msg => ({ status: 'found', operation: 'grants.grant', outcome: execOut('g8', { requestId: msg.requestId }) }) } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  timers.fire(3000);
  await flush();
  const [first, retry] = sentOf(log, 'grants.grant');
  assert.equal(retry.msg.requestId, first.msg.requestId);
  assert.deepEqual(sentOf(log, 'grants.lookup').map(s => [s.msg.requestId, s.machine]), [[first.msg.requestId, 'a']], 'looked up at once by the original requestId');
  assert.equal(form.hidden, true, 'found: it ends as done and the form closes');
  assert.ok(!page.text().includes('没有成功') && !page.text().includes('超出重试窗口'), page.text());
  while (timers.has(3000)) { timers.fire(3000); await flush(); }
  assert.equal(sentOf(log, 'grants.grant').length, 2, 'never written again');
});

test('past the retry window nothing is written again: the recovery only looks up, and a found answer settles it', async t => {
  const timers = stubTimers(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { page, log, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => deferred().promise,
    'grants.lookup': () => ({ status: 'found', operation: 'grants.grant', outcome: execOut('g8') }) } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  now += 25 * 60 * 60 * 1000;
  timers.fire(3000);
  await flush();
  assert.equal(sentOf(log, 'grants.grant').length, 1, 'no write past the window');
  assert.equal(sentOf(log, 'grants.lookup').length, 1, 'only a read-only lookup');
  assert.equal(form.hidden, true);
});

// ---- 弹层与焦点 ----
test('dialogs are labelled modal dialogs; Escape closes one layer at a time and gives focus back to what opened it', async t => {
  const { page, detail } = await openPerson(t, { share: { 'grants.targets': () => TARGETS } });
  const panelOf = scrim => scrim.children[0];
  const heading = scrim => page.all(n => n.tag === 'h3', scrim)[0];
  for (const scrim of [detail, formOf(page)]) {
    assert.deepEqual([panelOf(scrim).attrs.role, panelOf(scrim).attrs['aria-modal'], panelOf(scrim).attrs['aria-labelledby']], ['dialog', 'true', heading(scrim).attrs.id]);
  }
  const trigger = buttonIn(page, detail, '授予…');
  let focused = 0;
  trigger.focus = () => { focused++; };
  trigger.fire('click');
  await flush();
  assert.equal(formOf(page).hidden, false);
  page.dispatch('keydown', { key: 'Escape' });
  assert.deepEqual([formOf(page).hidden, detail.hidden, focused], [true, false, 1], 'only the form closes, focus goes back to 授予…');
  page.dispatch('keydown', { key: 'Escape' });
  assert.equal(detail.hidden, true);
});

test('a page redraw while typing keeps the very same input nodes and what was typed', async t => {
  const { page, log, form } = await openForm(t, { share: { 'agents.targets': () => [{ id: AG, title: 'Claude' }] } });
  const search = inputIn(page, form, '搜索资源');
  type(search, 'Cla');
  feed(log, 'a', { friends: [PERSON('n1')] });
  await flush();
  assert.equal(inputIn(page, form, '搜索资源'), search);
  pickIn(page, form, 'Claude').fire('click');
  const label = inputIn(page, form, '展示名');
  type(label, '写文档');
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  assert.equal(inputIn(page, form, '展示名'), label);
  assert.equal(label.value, '写文档');
});

test('a received proxy row with its split fields styles only the friend part of machine@friend; without them it stays the plain name', async t => {
  const row = (key, extra) => ({ key, grant: key, holder: SILVER, name: 'box@sakura #6666', os: 'linux', user: 'u', status: 'available', ...extra });
  const { page, log } = await open(t, { share: { 'proxies.list': () => [
    row('k1', { machineName: 'box', ownerAuthor: SILVER, ownerTitle: 'sakura #6666' }), row('k2', { name: 'mac@sakura #8888', machineName: 'mac', ownerAuthor: GOLD, ownerTitle: 'sakura #8888' }),
    row('k3', { name: 'old@sakura #0000' }), row('k4', { name: 'plain@xs #1234', machineName: 'plain', ownerAuthor: FRIEND, ownerTitle: 'xs #1234' })] } });
  feed(log, 'a', { friends: [{ node: 'n1', author: SILVER, bound: true }] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const theirs = listRows(page, scrims(page)[0]);
  // 收到的代理按它的主人归到好友：别人的（GOLD、FRIEND 名下的）不在这位好友的详情里。
  assert.deepEqual(theirs.map(one => page.all(n => cls(n).startsWith('g-name'), one)[0].textContent), ['box@sakura #6666', 'old@sakura #0000']);
  assert.deepEqual(theirs.map(one => styled(page, one)), [[['sakura #6666', 'silver']], []]);
});

// ---- 评审修正的回归 ----
test('after the first send went out with no answer, a retry that cannot be sent or finds the holder offline keeps the write 结果待确认 on its original requestId, still answerable by 查回', async t => {
  const timers = stubTimers(t);
  const answers = [() => deferred().promise, () => { throw Object.assign(new Error('桥不可用'), { effects: 'none' }); }, () => { throw refusedWith('peer_offline', 'A 离线'); }];
  const { page, log, detail, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => answers.shift()(), 'grants.lookup': () => ({ status: 'pending' }) } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  for (let retry = 0; retry < 2; retry++) { timers.fire(3000); await flush(); }
  const sent = sentOf(log, 'grants.grant');
  assert.equal(sent.length, 3, 'the first send and two retries');
  assert.ok(sent.every(one => one.msg.requestId === sent[0].msg.requestId), 'one requestId throughout');
  assert.ok(footOf(page, form).textContent.includes('结果待确认') && !form.textContent.includes('没有成功'), 'never turned into a failure');
  assert.ok(listRows(page, detail).some(row => badgeOf(page, row) === '结果待确认'), 'the pending row stays');
  assert.ok(timers.has(3000), 'and it keeps recovering');
  buttonIn(page, footOf(page, form), '查回').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'grants.lookup').map(s => s.msg.requestId), [sent[0].msg.requestId]);
});

test('a grants.list asked before a revoke and arriving after the revoke settled does not bring the revoked grant back to usable', async t => {
  let late = null, calls = 0;
  const state = { g1: false, g2: false };
  const list = () => ({ grants: [execOut('g1', state.g1 ? { revokedAt: 5 } : {}), execOut('g2', { target: { kind: GRANT_KIND, id: 'rx-3', name: '车库的 Linux', owner: 'b' }, ...(state.g2 ? { revokedAt: 5 } : {}) })] });
  const { page, detail } = await openPerson(t, { share: {
    'grants.list': byMachine({ a: () => { calls++; if (calls === 2) { const old = list(); late = deferred(); return late.promise.then(() => old); } return list(); }, default: { grants: [] } }),
    'grants.revoke': msg => { state[msg.grant] = true; return execOut(msg.grant, { revokedAt: 5 }); } } });
  const row = name => listRows(page, detail).find(one => one.textContent.includes(name));
  const revoke = async name => { kebabOf(page, row(name)).fire('click'); menuItem(page, detail, '撤销').fire('click'); await flush(); };
  await revoke('车库的 Linux');
  assert.ok(late, 'the re-read after the first revoke is still on its way');
  await revoke('书房的 Mac mini');
  assert.equal(badgeOf(page, row('书房的 Mac mini')), '已撤销');
  late.resolve();
  await flush();
  assert.equal(badgeOf(page, row('书房的 Mac mini')), '已撤销', 'the stale list is dropped');
});

test('a catalog that cannot be read is said so in the picker, with the machine and the kind, the readable entries stay pickable, and 重新读取 asks again', async t => {
  let broken = true;
  const { page, log, form } = await openForm(t, { share: {
    'grants.targets': () => { if (broken) throw new Error('远程执行没装'); return TARGETS; },
    'agents.targets': () => [{ id: AG, title: 'Claude' }] }, directory: { 'coda/thread@1': [{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }, { id: 'tb', owner: 'b', spec: { title: 'B 上的会话' } }] },
    grants: target => { if (target.id === 'b') throw new Error('授权簿读不出来'); return { grants: [] }; } });
  const alert = () => page.all(n => n.attrs.role === 'alert' && cls(n) === 'warn-box', form)[0];
  assert.ok(alert().textContent.includes('读不到 A 上的远程执行机器：远程执行没装') && alert().textContent.includes('读不到 B 上的会话：不能经它授出跨机会话：授权簿读不出来'), alert().textContent);
  assert.ok(pickIn(page, form, 'A 上的会话') && !('disabled' in pickIn(page, form, 'A 上的会话').attrs), 'what was read stays pickable');
  assert.ok(pickIn(page, form, 'Claude'));
  broken = false;
  buttonIn(page, form, '重新读取').fire('click');
  await flush();
  assert.equal(sentOf(log, 'grants.targets').length, 2);
  assert.ok(pickIn(page, form, '书房的 Mac mini'));
  assert.ok(!alert().textContent.includes('远程执行机器'));
});

// 会话多的机器：模块的一条回复装不下（宿主丢弃超过 128 KiB 的消息，页面等到超时），清单改由页面直接向那台读。
test('a machine with more sessions than one 128 KiB module message can carry has every one of them listed, without asking its module', async t => {
  const many = Array.from({ length: 1600 }, (_, i) => ({ id: `${String(i).padStart(8, '0')}-0000-4000-8000-000000000000`, owner: 'a', spec: { title: `会话 ${i} ${'长标题'.repeat(10)}` } }));
  assert.ok(JSON.stringify(many.map(one => ({ kind: 'coda/thread@1', id: one.id, title: one.spec.title }))).length > 128 * 1024);
  const { page, log, form } = await openForm(t, { directory: { 'coda/thread@1': many } });
  assert.equal(page.all(n => n.tag === 'button' && cls(n) === 'pick', form).length, 1600);
  assert.ok(!form.textContent.includes('读不到'), 'nothing timed out');
  assert.deepEqual(sentOf(log, 'sessions.targets'), []);
});

test('each kind is listed as it is read: with the sessions still on their way the Agent can be picked and lent, a kind that failed is said at once, and only the kinds not read yet say 正在读取', async t => {
  const slow = deferred();
  const { page, log, form } = await openForm(t, { directory: { 'coda/thread@1': slow.promise }, share: { 'agents.targets': () => [{ id: AG, title: 'Claude' }], 'grants.targets': () => { throw new Error('远程执行没装'); } } });
  const reading = () => page.all(n => ['hint', 'empty'].includes(cls(n)) && n.textContent.startsWith('正在读取'), form).map(n => n.textContent);
  assert.deepEqual(reading(), ['正在读取会话…']);
  assert.ok(form.textContent.includes('读不到 A 上的远程执行机器：远程执行没装'));
  tabIn(page, form, '会话').fire('click');
  assert.deepEqual(reading(), ['正在读取会话…']);
  assert.ok(!form.textContent.includes('没有符合的资源'), 'a kind not read yet is not passed off as empty');
  tabIn(page, form, 'Agent').fire('click');
  assert.deepEqual(reading(), []);
  pickIn(page, form, 'Claude').fire('click');
  slow.resolve([{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }]);
  await flush();
  assert.ok(footOf(page, form).textContent.includes('Agent · Claude'), 'the late sessions leave the picked Agent alone');
  buttonIn(page, footOf(page, form), '借出').fire('click');
  await flush();
  assert.equal(sentOf(log, 'agents.grant').length, 1);
});

test('an Agent picked before the models are read, one of them held by another machine of the same name: its machine is respelled with the ID tail on the chosen resource and in the footer', async t => {
  const slow = deferred();
  const { page, form } = await openForm(t, { directory: { 'coda/machine@1': [{ id: 'mac-2-d4e5f6', spec: { name: 'Mac Studio' } }] }, share: { 'models.targets': () => slow.promise,
    'agents.targets': () => [{ id: AG, title: 'Claude', holder: 'mac-1-a1b2c3', machineName: 'Mac Studio' }] } });
  pickIn(page, form, 'Claude').fire('click');
  assert.ok(footOf(page, form).textContent.includes('持有机Mac Studio') && !form.textContent.includes('a1b2c3'), 'nothing to tell apart yet');
  slow.resolve([nativeService('mac-2-d4e5f6', 'Mac Studio')]);
  await flush();
  assert.ok(footOf(page, form).textContent.includes('持有机Mac Studio · a1b2c3'), footOf(page, form).textContent);
  assert.ok(page.all(n => cls(n) === 'chip-line', form)[1].textContent.includes('出借机：Mac Studio · a1b2c3'));
});

test('the models naming a second machine of the same name arrive while the Agent is being lent: the footer keeps what was submitted, and once the lend is refused the chosen resource and the footer to retry from carry the ID tail', async t => {
  const slow = deferred(), lend = deferred();
  const { page, form } = await openForm(t, { directory: { 'coda/machine@1': [{ id: 'mac-2-d4e5f6', spec: { name: 'Mac Studio' } }] }, share: { 'models.targets': () => slow.promise, 'agents.grant': () => lend.promise,
    'agents.targets': () => [{ id: AG, title: 'Claude', holder: 'mac-1-a1b2c3', machineName: 'Mac Studio' }] } });
  pickIn(page, form, 'Claude').fire('click');
  buttonIn(page, footOf(page, form), '借出').fire('click');
  await flush();
  slow.resolve([nativeService('mac-2-d4e5f6', 'Mac Studio')]);
  await flush();
  assert.ok(!footOf(page, form).textContent.includes('a1b2c3'), 'locked on what was submitted');
  lend.reject(refusedWith('invalid_state', '出借机拒绝'));
  await flush();
  assert.equal(buttonIn(page, footOf(page, form), '借出').disabled, false, 'can be retried');
  assert.ok(footOf(page, form).textContent.includes('持有机Mac Studio · a1b2c3'), footOf(page, form).textContent);
  assert.ok(page.all(n => cls(n) === 'chip-line', form)[1].textContent.includes('出借机：Mac Studio · a1b2c3'));
});

test('when every catalog fails the picker says so per source instead of showing an empty catalog', async t => {
  const fail = message => () => { throw new Error(message); };
  const { page, form } = await openForm(t, { directory: { 'coda/thread@1': new Error('坏了 3') }, share: { 'grants.targets': fail('坏了 1'), 'agents.targets': fail('坏了 2') } });
  const text = form.textContent;
  for (const part of ['读不到 A 上的远程执行机器：坏了 1', '读不到 A 上的Agent：坏了 2', '读不到 A 上的会话：坏了 3', '读不到 B 上的会话：坏了 3', '读到的来源里没有可选的资源']) assert.ok(text.includes(part), part);
  assert.ok(!text.includes('没有可选的资源。') && !page.all(n => cls(n) === 'empty' && n.textContent === '没有可选的资源', form).length, 'not passed off as an empty catalog');
});

test('a remote-exec machine TA granted me has a 详情 that shows the target, the scope, the status, how it comes in and the record ID to copy; Escape closes it back onto the row menu', async t => {
  const proxy = { key: 'k1', grant: 'pg', holder: FM, name: 'studio@xs', os: 'macOS 15', user: 'xs', status: 'available', restrict: { dirs: [{ path: '/Users/xs/share', access: 'ro' }] } };
  const { page, log, detail } = await openPerson(t, { share: { 'proxies.list': byMachine({ b: [proxy], default: [] }) } });
  const [row] = listRows(page, detail);
  kebabOf(page, row).fire('click');
  menuItem(page, detail, '详情').fire('click');
  await flush();
  const sheet = scrims(page)[4], text = sheet.textContent;
  assert.equal(sheet.hidden, false);
  for (const part of ['studio@xs', 'macOS 15 · xs', '/Users/xs/share', '只读', '可用', '经 B', '持有机 @', 'pg', 'k1', '调用 exec']) assert.ok(text.includes(part), part);
  buttonIn(page, sheet, '复制').fire('click');
  await flush();
  assert.deepEqual(log.copied, ['k1']);
  assert.ok(sheet.textContent.includes('记录 ID 已复制'));
  page.dispatch('keydown', { key: 'Escape' });
  assert.deepEqual([sheet.hidden, detail.hidden], [true, false]);
  assert.equal(document.activeElement.getAttribute('data-focus-id'), `menu:${listRows(page, detail)[0] && 'exec:in:' + FM + ':pg'}`);
  assert.equal(document.activeElement.isConnected, true, 'back on the row menu as it is drawn now');
});

test('after a redraw replaced the control that opened a dialog, closing it puts focus on the control as drawn now: the friend tile, 授予…, the row menu of 修改范围…', async t => {
  const { page, log, detail } = await openPerson(t, { share: { ...THREE_WAYS, 'grants.targets': () => TARGETS } });
  const redraw = async () => { feed(log, 'a', { friends: [PERSON('n1')] }); await flush(); };
  const focused = () => document.activeElement;
  // 详情从好友卡打开；重画换掉了好友卡。
  await redraw();
  page.dispatch('keydown', { key: 'Escape' });
  assert.equal(detail.hidden, true);
  assert.deepEqual([focused().getAttribute('data-focus-id'), focused().isConnected, focused() === tiles(page)[0]], [`person:${FRIEND}`.replace(/^/, 'friend:'), true, true]);
  tiles(page)[0].fire('click');
  await flush();
  buttonIn(page, detail, '授予…').fire('click');
  await flush();
  await redraw();
  buttonIn(page, formOf(page), '取消').fire('click');
  assert.deepEqual([focused().getAttribute('data-focus-id'), focused().isConnected, focused() === buttonIn(page, detail, '授予…')], ['grant', true, true]);
  const exec = listRows(page, detail).find(row => row.textContent.includes('书房的 Mac mini'));
  kebabOf(page, exec).fire('click');
  menuItem(page, detail, '修改范围…').fire('click');
  await flush();
  await redraw();
  page.dispatch('keydown', { key: 'Escape' });
  const menuNow = kebabOf(page, listRows(page, detail).find(row => row.textContent.includes('书房的 Mac mini')));
  assert.deepEqual([focused() === menuNow, focused().isConnected], [true, true]);
});

// ---- 第二轮评审修正的回归 ----
test('a session grant left 结果待确认 (holder B never said) is resent inside the window on its path — B\'s grant book, the same call id; B unreachable on the retry keeps it 待确认; 查回 asks B\'s lookup-request by the original requestId and found ends it', async t => {
  const timers = stubTimers(t);
  const answers = [() => { throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' }); }, () => { throw refusedWith('peer_offline', 'B 离线'); }];
  const { page, log } = await open(t, { machines: [A, B], args: { sessionShare: { kind: 'coda/thread@1', id: 'tb', title: '在 B 上的会话', memberId: 'b' } },
    grants: (target, op) => (op === 'issue' ? answers.shift()() : op === 'lookup-request' ? { status: 'found', operation: 'issue', outcome: { result: v2Grant('g9') } } : { grants: [] }) });
  feed(log, 'a', { friends: [PERSON('n1')] });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  const form = formOf(page);
  pickIn(page, form, identityTitle(FRIEND)).fire('click');
  await flush();
  buttonIn(page, footOf(page, form), '授权只读').fire('click');
  await flush();
  assert.ok(footOf(page, form).textContent.includes('结果待确认'), footOf(page, form).textContent);
  timers.fire(3000);
  await flush();
  const issued = log.calls.filter(c => c.op === 'issue');
  assert.deepEqual(issued.map(c => [c.machine, c.id]), [['b', issued[0].id], ['b', issued[0].id]], 'same holder, same requestId');
  const foot = footOf(page, form).textContent;
  assert.ok(foot.includes('结果待确认') && !form.textContent.includes('没有成功'), foot);
  assert.ok(timers.has(3000), 'still recovering');
  buttonIn(page, footOf(page, form), '查回').fire('click');
  await flush();
  assert.deepEqual(log.queries.filter(q => q.op === 'lookup-request').map(q => [q.target, q.params]), [[{ kind: RG, id: 'b' }, { requestId: issued[0].id }]]);
  assert.equal(form.hidden, true, 'found on the holder: done');
  assert.equal(log.calls.filter(c => c.op === 'issue').length, 2, 'the lookup wrote nothing');
});

test('a friend tile clicked on its avatar opens the detail with the tile itself as the focus source: closing gives focus back to the tile, also after a redraw replaced it', async t => {
  const { page, log } = await open(t, { machines: [A, B] });
  feed(log, 'a', { friends: [PERSON('n1')] });
  await flush();
  const clickChild = () => { const tile = tiles(page)[0], [avatarNode] = page.all(n => cls(n).startsWith('av '), tile); tile.fire('click', { target: avatarNode }); };
  clickChild();
  await flush();
  page.dispatch('keydown', { key: 'Escape' });
  assert.equal(document.activeElement, tiles(page)[0], 'the tile button, not its avatar');
  clickChild();
  await flush();
  feed(log, 'a', { friends: [PERSON('n1')] });
  await flush();
  page.dispatch('keydown', { key: 'Escape' });
  assert.deepEqual([document.activeElement === tiles(page)[0], document.activeElement.isConnected, document.activeElement.getAttribute('data-focus-id')], [true, true, `friend:person:${FRIEND}`]);
});

test('the picker drops a late catalog of the friend it no longer shows: A\'s re-read arriving after switching to B leaves B\'s catalog and state alone', async t => {
  let calls = 0, lateA;
  const { page, log } = await open(t, { machines: [A, B], share: {
    'grants.targets': () => {
      calls++;
      if (calls === 1) throw new Error('A 那轮读不到');
      if (calls === 2) { lateA = deferred(); return lateA.promise; }
      return [{ id: 'rx-b', name: 'B 的机器', os: 'Ubuntu', user: 'b', available: true, owner: 'a' }];
    } } });
  feed(log, 'a', { friends: [PERSON('n1'), { node: 'n3', author: OTHER, bound: true }] });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  tiles(page).find(tile => tile.textContent.includes(identityTitle(FRIEND))).fire('click');
  await flush();
  buttonIn(page, scrims(page)[0], '授予…').fire('click');
  await flush();
  const form = formOf(page), alert = () => page.all(n => n.attrs.role === 'alert' && cls(n) === 'warn-box', form)[0];
  assert.ok(alert().textContent.includes('A 那轮读不到'));
  buttonIn(page, form, '重新读取').fire('click');
  await flush();
  buttonIn(page, form, '更换').fire('click');
  pickIn(page, form, identityTitle(OTHER)).fire('click');
  await flush();
  assert.ok(pickIn(page, form, 'B 的机器') && !alert(), 'B is loaded, with no failure of its own');
  lateA.resolve([{ id: 'rx-a', name: 'A 的机器', os: 'macOS', user: 'a', available: true, owner: 'a' }]);
  await flush();
  assert.ok(pickIn(page, form, 'B 的机器'));
  assert.equal(pickIn(page, form, 'A 的机器'), undefined, 'A\'s late entries are dropped');
  assert.equal(alert(), undefined, 'and so is A\'s old state');
});

test('a remote-exec machine granted to me whose scope has not synced yet says so on its row and in its details, never 整台机器; synced whole-machine and directory grants show as they are', async t => {
  const proxy = (key, more) => ({ key, grant: `g-${key}`, holder: FM, name: `${key}@xs`, status: 'available', ...more });
  const { page, detail } = await openPerson(t, { share: { 'proxies.list': byMachine({ b: [proxy('box', { scope: 'unsynced', status: 'channel' }), proxy('whole'),
    proxy('dirs', { restrict: { dirs: [{ path: '/Users/xs/share', access: 'ro' }] } })], default: [] }) } });
  const row = name => listRows(page, detail).find(one => one.textContent.includes(`${name}@xs`));
  assert.ok(row('box').textContent.includes('权限范围尚未同步（待连接同步后确认）') && !row('box').textContent.includes('整台机器'), row('box').textContent);
  assert.ok(row('whole').textContent.includes('整台机器') && !row('whole').textContent.includes('尚未同步'));
  assert.ok(row('dirs').textContent.includes('仅限目录') && row('dirs').textContent.includes('/Users/xs/share'));
  const details = async name => { kebabOf(page, row(name)).fire('click'); menuItem(page, detail, '详情').fire('click'); await flush(); return scrims(page)[4].textContent; };
  const box = await details('box');
  assert.ok(box.includes('权限范围尚未同步（待连接同步后确认）') && !box.includes('整台机器'), box);
  page.dispatch('keydown', { key: 'Escape' });
  assert.ok((await details('whole')).includes('整台机器'));
});

test('添加好友 and 网络节点 opened from their buttons give focus back to the button as drawn now after a redraw replaced it', async t => {
  const { page, log } = await openNetPage(t, { machines: [A, B], friendNodes: () => netRead([]) });
  const button = (id) => page.all(n => n.tag === 'button' && n.getAttribute('data-focus-id') === id)[0];
  const redraw = async () => { feed(log, 'a', {}); await flush(); };
  for (const [id, scrim] of [['invite:a', 1], ['net:a', 3]]) {
    const before = button(id), [icon] = before.children.filter(c => typeof c !== 'string');
    before.fire('click', icon ? { target: icon } : {});
    await flush();
    assert.equal(scrims(page)[scrim].hidden, false, id);
    await redraw();
    assert.equal(before.isConnected, false, `${id}: the old button was replaced`);
    page.dispatch('keydown', { key: 'Escape' });
    assert.equal(scrims(page)[scrim].hidden, true, id);
    assert.deepEqual([document.activeElement === button(id), document.activeElement.isConnected], [true, true], id);
  }
});

// ---- 第一波整体评审（视图与资源投影层）修正的回归 ----
const CLAUDE_TARGET = more => [{ id: AG, title: 'Claude', ...more }];
const lentRow = (over = {}) => ({ grant: 'l1', agent: AG, subject: { kind: 'rootAuthor', key: FRIEND }, label: 'Claude 主力', holder: 'a', status: 'available', createdAt: 1, ...over });
async function lendClaude(page, form) {
  pickIn(page, form, 'Claude').fire('click');
  buttonIn(page, footOf(page, form), '借出').fire('click');
  await flush();
}

test('an Agent grant whose entrance declares idempotent requests is resent after an unanswered first send, on its original path with the same requestId, until it lands', async t => {
  const timers = stubTimers(t);
  let answer = () => deferred().promise;
  const { page, log, form } = await openForm(t, { share: { 'agents.targets': () => CLAUDE_TARGET({ idempotentRequests: true }), 'agents.grant': msg => answer(msg) } });
  await lendClaude(page, form);
  timers.fire(10_000);
  await flush();
  answer = msg => lentRow({ grant: 'l9', subject: msg.subject });
  timers.fire(3000);
  await flush();
  const sent = sentOf(log, 'agents.grant');
  assert.equal(sent.length, 2);
  assert.deepEqual([sent[1].machine, sent[1].msg.requestId, sent[1].msg.holder], [sent[0].machine, sent[0].msg.requestId, sent[0].msg.holder], 'same path, same requestId');
  assert.equal(form.hidden, true, 'it landed: the form closes');
});

test('an Agent grant whose entrance does not declare idempotent requests (an older member) is never resent after an unanswered first send: it says to check the list first', async t => {
  const timers = stubTimers(t);
  const { page, log, detail, form } = await openForm(t, { share: { 'agents.targets': () => CLAUDE_TARGET(), 'agents.grant': () => deferred().promise } });
  await lendClaude(page, form);
  timers.fire(10_000);
  await flush();
  const foot = footOf(page, form).textContent;
  assert.ok(foot.includes('结果无法确认') && foot.includes('没有自动重发') && foot.includes('请先刷新列表核对是否已经授出'), foot);
  assert.ok(buttonIn(page, footOf(page, form), '知道了') && !buttonIn(page, footOf(page, form), '查回'));
  assert.ok(listRows(page, detail).some(row => badgeOf(page, row) === '结果无法确认'));
  assert.equal(timers.has(3000), false, 'no recovery round is scheduled');
  assert.equal(sentOf(log, 'agents.grant').length, 1, 'never sent a second time');
  assert.equal(sentOf(log, 'agents.lookup').length, 0);
});

test('a periodic poll never voids an Agent list slower than its interval: two polls meanwhile send nothing more, the late answer lands; a list asked before a write still loses to the re-read after it', async t => {
  stubTimers(t);
  const slow = [deferred(), deferred()];
  let calls = 0, revoked = false;
  const listA = () => ({ grants: [lentRow(revoked ? { status: 'revoked', revokedAt: 5 } : {})] });
  const { page, log, detail } = await openPerson(t, { share: {
    'agents.list': byMachine({ a: () => { calls++; const late = slow[calls - 1]; return late ? late.promise.then(() => listA()) : listA(); }, default: { grants: [] } }),
    'agents.revoke': () => { revoked = true; return lentRow({ status: 'revoked', revokedAt: 5 }); } } });
  const poll = page.intervals[1];
  const row = () => listRows(page, detail).find(one => one.textContent.includes('Claude 主力'));
  const listsToA = () => sentOf(log, 'agents.list').filter(s => s.machine === 'a').length;
  assert.equal(row(), undefined, 'the first list is still on its way');
  poll(); await flush();
  poll(); await flush();
  assert.equal(listsToA(), 1, 'the polls merge into the read in flight');
  slow[0].resolve();
  await flush();
  assert.equal(badgeOf(page, row()), '可用', 'the slow answer is not voided by the polls');
  poll(); await flush();
  assert.equal(listsToA(), 2, 'a poll reads again once nothing is in flight');
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.equal(listsToA(), 3, 'the settled write reads again');
  assert.equal(badgeOf(page, row()), '已撤销');
  slow[1].resolve();
  await flush();
  assert.equal(badgeOf(page, row()), '已撤销', 'the list asked before the write is dropped');
});

const FRIENDS_ON_AB = { 'coda/plugin@1': [{ id: 'friends', owner: 'a' }, { id: 'friends', owner: 'b' }] };
test('the details page reads each machine\'s Agent grants as that machine\'s own copy only (local: true), on open and on every poll, so no machine is made to ask its peers; rows from each machine still show', async t => {
  stubTimers(t);
  const { page, log, detail } = await openPerson(t, { directory: FRIENDS_ON_AB, share: { 'agents.list': byMachine({ a: { grants: [lentRow()] }, b: { grants: [lentRow({ grant: 'l2', label: 'B 的', holder: 'b' })] } }) } });
  feed(log, 'b', { friends: [] });
  await flush();
  page.intervals[1](); await flush();
  page.intervals[1](); await flush();
  const lists = sentOf(log, 'agents.list');
  assert.ok(lists.length >= 2);
  assert.deepEqual(lists.map(s => s.msg.local), lists.map(() => true));
  const text = listRows(page, detail).map(one => one.textContent).join('\n');
  assert.ok(text.includes('Claude 主力') && text.includes('B 的'), text);
});

const CORRUPT = { 'grants.list': byMachine({ a: { corrupt: 'grants.json', grants: [] }, default: { grants: [] } }) };
test('a grants.list whose table is corrupt is that machine\'s read failure, not an empty list; remote exec is granted through the healthy machine instead', async t => {
  const { page, log, detail, form } = await openForm(t, { share: { ...CORRUPT, 'grants.targets': () => TARGETS, 'grants.grant': () => execOut('g5') } });
  assert.ok(detail.textContent.includes('A：读不到授出的远程执行：状态文件 grants.json 损坏，已停止准入'), detail.textContent);
  const pick = pickIn(page, form, '书房的 Mac mini');
  assert.ok(!('disabled' in pick.attrs), 'B is healthy: the machine can still be granted');
  pick.fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'grants.grant').map(s => s.machine), ['b'], 'never through the corrupt A');
});

test('with only the corrupt machine to go through, remote exec cannot be picked and says why, while the other kinds stay pickable', async t => {
  const { page, form } = await openForm(t, { offline: ['b'], share: { ...CORRUPT, 'grants.targets': () => TARGETS, 'agents.targets': () => CLAUDE_TARGET() } });
  const pick = pickIn(page, form, '书房的 Mac mini');
  assert.ok('disabled' in pick.attrs && pick.textContent.includes('A 上的远程执行授权表 grants.json 损坏'), pick.textContent);
  assert.ok(!('disabled' in pickIn(page, form, 'Claude').attrs), 'the Agent through A is not affected');
});

test('stopped and paused states are never 可用: a remote exec whose target is off, gone or has no identity, one TA turned off (not 持有机离线), a used-up or audit-paused packet; an Agent grant waiting for its catalog keeps 撤销 and 修改展示名', async t => {
  const { page, detail } = await openPerson(t, { share: {
    'grants.list': byMachine({ a: { grants: ['target_off', 'target_missing', 'no_identity'].map(status => execOut(`g-${status}`, { status, target: { kind: GRANT_KIND, id: `rx-${status}`, name: `机器 ${status}`, owner: 'a' } })) }, default: { grants: [] } }),
    'agents.list': byMachine({ a: { grants: [lentRow({ grant: 'cp', label: '待同步的', status: 'catalog_pending', catalogError: '目录发布失败' }),
      ...['exhausted', 'paused_audit'].map(status => lentRow({ grant: `pk-${status}`, label: `红包 ${status}`, kind: 'packet', packet: { packetId: 'P', status } }))] }, default: { grants: [] } }),
    'proxies.list': byMachine({ b: [{ key: 'k1', grant: 'pg', holder: FM, name: 'studio@xs', status: 'off' }], default: [] }) } });
  const row = name => listRows(page, detail).find(one => one.textContent.includes(name));
  for (const [status, note] of [['target_off', '目标已关闭'], ['target_missing', '目标不在了'], ['no_identity', '读不出本机身份']]) {
    assert.deepEqual([badgeOf(page, row(`机器 ${status}`)), row(`机器 ${status}`).textContent.includes(note)], ['不可用', true], status);
  }
  assert.deepEqual([badgeOf(page, row('红包 exhausted')), badgeOf(page, row('红包 paused_audit'))], ['已用完', '待核算，已暂停']);
  assert.equal(badgeOf(page, row('待同步的')), '目录待同步');
  assert.ok(row('待同步的').textContent.includes('目录发布失败'));
  kebabOf(page, row('待同步的')).fire('click');
  assert.ok(menuItem(page, detail, '撤销') && menuItem(page, detail, '修改展示名'), 'the grant on disk can still be taken back or renamed');
  page.dispatch('keydown', { key: 'Escape' });
  tabIn(page, detail, 'TA 授给我').fire('click');
  await flush();
  const off = row('studio@xs');
  assert.ok(badgeOf(page, off) === '不可用' && off.textContent.includes('TA 那边没开远程执行') && !off.textContent.includes('持有机离线'), off.textContent);
});

test('remote exec states are told apart on the rows: a target offline says 持有机离线, a target the gateway cannot read says 目标读取失败 (not 持有机离线), a received machine without a signing certificate here says 本机签名不可用 (not 网关不可达)', async t => {
  const { page, detail } = await openPerson(t, { share: {
    'grants.list': byMachine({ a: { grants: ['target_offline', 'target_unreachable'].map(status => execOut(`g-${status}`, { status, target: { kind: GRANT_KIND, id: `rx-${status}`, name: `机器 ${status}`, owner: 'a' } })) }, default: { grants: [] } }),
    'proxies.list': byMachine({ b: [{ key: 'k1', grant: 'pg', holder: FM, name: 'studio@xs', status: 'sign' }], default: [] }) } });
  const row = name => listRows(page, detail).find(one => one.textContent.includes(name));
  assert.deepEqual([badgeOf(page, row('机器 target_offline')), row('机器 target_offline').textContent.includes('目标离线')], ['持有机离线', true]);
  const unread = row('机器 target_unreachable');
  assert.ok(badgeOf(page, unread) === '目标读取失败' && unread.textContent.includes('网关读不到这台目标') && !unread.textContent.includes('持有机离线'), unread.textContent);
  tabIn(page, detail, 'TA 授给我').fire('click');
  await flush();
  const sign = row('studio@xs');
  assert.ok(badgeOf(page, sign) === '本机签名不可用' && sign.textContent.includes('本机没有可用的签名证书') && !sign.textContent.includes('网关不可达'), sign.textContent);
});

test('a grant form whose write was left 结果待确认 and then refused by the holder on a background retry is unlocked and shows the reason', async t => {
  const timers = stubTimers(t);
  const answers = [() => deferred().promise, () => { throw refusedWith('forbidden', '好友已不在这台网关上'); }];
  const { page, log, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => answers.shift()() } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  assert.equal(buttonIn(page, footOf(page, form), '授予').disabled, true, 'locked while 结果待确认');
  timers.fire(3000);
  await flush();
  assert.equal(sentOf(log, 'grants.grant').length, 2);
  assert.ok(form.textContent.includes('好友已不在这台网关上') && !footOf(page, form).textContent.includes('结果待确认'), form.textContent);
  assert.equal(buttonIn(page, footOf(page, form), '授予').disabled, false, 'unlocked: it can be changed and sent again');
});

test('a row revoke left 撤销待确认 and then refused by the holder on a background retry shows the refusal on the row', async t => {
  const timers = stubTimers(t);
  const answers = [() => deferred().promise, () => { throw refusedWith('invalid_state', '这份授权正被别的请求改动'); }];
  const { page, detail } = await openPerson(t, { share: { 'grants.list': byMachine({ a: { grants: [execOut('g1')] }, default: { grants: [] } }), 'grants.revoke': () => answers.shift()() } });
  const row = () => listRows(page, detail).find(one => one.textContent.includes('书房的 Mac mini'));
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  assert.equal(badgeOf(page, row()), '撤销待确认');
  timers.fire(3000);
  await flush();
  assert.ok(row().textContent.includes('没有撤销：这份授权正被别的请求改动'), row().textContent);
  assert.equal(badgeOf(page, row()), '可用');
});

const ledgerRows = summary => [{ at: 1000, request: summary, exitCode: 0, ms: 1200, command: { summary } }];
const opsOf = page => page.all(n => n.tag === 'details' && cls(n) === 'ops', scrims(page)[0])[0];
const openOps = async page => { const ops = opsOf(page); ops.open = true; ops.fire('toggle'); await flush(); return opsOf(page); };

test('recent operations of a bare machine key bound on A and on B ask only that entry\'s machine; a person asks only the machines TA has channels on', async t => {
  const ledger = byMachine({ a: ledgerRows('A 上的记录'), b: ledgerRows('B 上的记录'), c: ledgerRows('C 上的记录') });
  const bare = await open(t, { machines: [A, B], share: { 'ledger.list': ledger } });
  feed(bare.log, 'a', { friends: [{ node: 'n1', author: FRIEND, bound: true }] });
  feed(bare.log, 'b', { friends: [{ node: 'n2', author: FRIEND, bound: true }] });
  await flush();
  tiles(bare.page).find(tile => tile.textContent.includes('仅 A')).fire('click');
  await flush();
  const ops = await openOps(bare.page);
  assert.deepEqual(sentOf(bare.log, 'ledger.list').map(s => s.machine), ['a']);
  assert.ok(ops.textContent.includes('A 上的记录') && !ops.textContent.includes('B 上的记录'), ops.textContent);
  const person = await open(t, { machines: [A, B, C], share: { 'ledger.list': ledger } });
  feed(person.log, 'a', { friends: [PERSON('n1')] });
  feed(person.log, 'b', { friends: [PERSON('n2')] });
  feed(person.log, 'c', { friends: [] });
  await flush();
  tiles(person.page)[0].fire('click');
  await flush();
  await openOps(person.page);
  assert.deepEqual(sentOf(person.log, 'ledger.list').map(s => s.machine).sort(), ['a', 'b'], 'not C, where TA has no channel');
});

async function removeWithOps(t, timing, result) {
  const removal = deferred(), ledger = deferred(), status = { friends: [PERSON('n1')] };
  const { page, log } = await open(t, { machines: [A, B], call: () => removal.promise,
    share: { 'ledger.list': msg => msg.friend === FRIEND ? ledger.promise : ledgerRows('Q 的记录') } });
  const reads = () => sentOf(log, 'ledger.list').map(({ machine, msg }) => [machine, msg.friend, msg.limit]);
  const reply = async () => {
    if (result === 'error') ledger.reject(new Error('P 的读取错误'));
    else ledger.resolve(ledgerRows('P 的记录'));
    await flush();
  };
  feed(log, 'a', status);
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0];
  await openOps(page);
  assert.deepEqual(reads(), [['a', FRIEND, 20]]);
  if (timing === 'cached') {
    await reply();
    assert.ok(opsOf(page).textContent.includes(result === 'error' ? 'P 的读取错误' : 'P 的记录'));
  }
  const conns = page.all(n => cls(n) === 'conn-details', detail)[0];
  conns.open = true;
  conns.fire('toggle');
  buttonIn(page, detail, '移除好友…').fire('click');
  buttonIn(page, detail, '移除好友').fire('click');
  assert.match(detail.textContent, /正在移除/);
  assert.deepEqual(log.calls, [{ machine: 'a', op: 'remove', input: { node: 'n1' } }]);
  return { page, log, detail, removal, status, reads, reply };
}

for (const [route, timing, result] of [
  ['gap', 'cached', 'row'], ['gap', 'cached', 'error'], ['gap', 'late', 'row'], ['gap', 'late', 'error'],
  ['direct', 'late', 'row'], ['direct', 'late', 'error'], ['cross-machine', 'late', 'row'],
]) {
  test(`recent operations during removal: ${route}, ${timing} ${result}`, async t => {
    const { page, log, detail, removal, reads, reply } = await removeWithOps(t, timing, result);
    const holder = route === 'cross-machine' ? 'b' : 'a';
    const checkQ = () => {
      assert.equal(detail.hidden, false);
      assert.ok(detail.textContent.includes(OTHER));
      assert.doesNotMatch(detail.textContent, /P 的记录|P 的读取错误|正在移除|移除失败|已移除|确定吗/);
      assert.equal(buttonIn(page, detail, '移除好友…').attrs.disabled, undefined);
    };
    if (route !== 'direct') feed(log, 'a', { friends: [] });
    feed(log, holder, replacement);
    if (holder === 'b') {
      assert.ok(detail.textContent.includes(FRIEND));
      removal.resolve({});
      await flush();
      assert.equal(detail.hidden, true);
      tiles(page)[0].fire('click');
      await flush();
    }
    checkQ();
    if (route === 'gap' && timing === 'late') {
      await reply();
      checkQ();
    }
    assert.deepEqual(reads(), [['a', FRIEND, 20]]);
    const ops = opsOf(page);
    if (ops.attrs.open !== undefined) { ops.open = false; ops.fire('toggle'); }
    await openOps(page);
    assert.match(opsOf(page).textContent, /Q 的记录/);
    if (route !== 'gap') {
      await reply();
      checkQ();
      assert.match(opsOf(page).textContent, /Q 的记录/);
    }
    if (holder === 'a') removal.resolve({});
    await flush();
    feed(log, holder, replacement);
    checkQ();
    assert.match(opsOf(page).textContent, /Q 的记录/);
    assert.deepEqual(reads(), [['a', FRIEND, 20], [holder, OTHER, 20]]);
    assert.deepEqual(log.calls, [{ machine: 'a', op: 'remove', input: { node: 'n1' } }]);
  });
}

test('recent operations during removal: restored friend keeps history and pending confirmation', async t => {
  const { page, log, detail, removal, status, reads } = await removeWithOps(t, 'cached', 'row');
  feed(log, 'a', { friends: [] });
  feed(log, 'a', status);
  assert.ok(detail.textContent.includes(FRIEND));
  assert.match(opsOf(page).textContent, /P 的记录/);
  const confirm = buttonIn(page, detail, '移除好友');
  assert.notEqual(confirm.attrs.disabled, undefined);
  confirm.fire('click');
  removal.resolve({});
  await flush();
  feed(log, 'a', status);
  assert.equal(detail.hidden, true);
  assert.equal(tiles(page).length, 0);
  assert.deepEqual(reads(), [['a', FRIEND, 20]]);
  assert.deepEqual(log.calls, [{ machine: 'a', op: 'remove', input: { node: 'n1' } }]);
});

test('a directories-only remote exec grant left 结果待确认 shows the directories it was submitted with on its placeholder row, never 整台机器', async t => {
  const timers = stubTimers(t);
  const { page, detail, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => deferred().promise } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  page.all(n => n.tag === 'input' && n.attrs.type === 'radio', form)[1].fire('change');
  type(inputIn(page, form, '第 1 行的路径'), '/Users/me/work');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  const row = listRows(page, detail).find(one => one.textContent.includes('rx-1'));
  assert.equal(badgeOf(page, row), '结果待确认');
  const text = row.textContent;
  assert.ok(text.includes('仅限目录：/Users/me/work') && text.includes('仅限目录 · /Users/me/work') && !text.includes('整台机器'), text);
});

test('redraws keep focus: a resource filter clicked and redrawn, a row menu redrawn by a poll, and the friend choice and its toggle in the grant form', async t => {
  const { page, log, detail } = await openPerson(t, { share: { ...THREE_WAYS, 'grants.targets': () => TARGETS } });
  const focused = () => document.activeElement;
  const poll = async () => { page.intervals[1](); await flush(); };
  tabIn(page, detail, 'Agent').focus();
  tabIn(page, detail, 'Agent').fire('click');
  await flush();
  assert.deepEqual([focused() === tabIn(page, detail, 'Agent'), focused().isConnected, focused().getAttribute('data-focus-id')], [true, true, 'filter:agent']);
  await poll();
  assert.deepEqual([focused() === tabIn(page, detail, 'Agent'), focused().isConnected], [true, true], 'still there after the poll redrew it');
  kebabOf(page, listRows(page, detail)[0]).focus();
  await poll();
  assert.deepEqual([focused() === kebabOf(page, listRows(page, detail)[0]), focused().isConnected], [true, true], 'the row menu button');
  buttonIn(page, detail, '授予…').fire('click');
  await flush();
  const form = formOf(page);
  buttonIn(page, form, '更换').fire('click');
  pickIn(page, form, identityTitle(FRIEND)).focus();
  feed(log, 'a', { friends: [PERSON('n1')] });
  await flush();
  assert.deepEqual([focused() === pickIn(page, form, identityTitle(FRIEND)), focused().isConnected, focused().getAttribute('data-focus-id')], [true, true, `who:person:${FRIEND}`]);
  buttonIn(page, form, '收起').focus();
  buttonIn(page, form, '收起').fire('click');
  assert.deepEqual([focused() === buttonIn(page, form, '更换'), focused().isConnected], [true, true], 'the toggle redrawn by drawWho itself');
});

test('the resource type filter of the grant form picker keeps focus on the option triggered: after the redraw the focused button is in the document and is that same option', async t => {
  const { page, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'agents.targets': () => [{ id: AG, title: 'Claude' }] } });
  for (const label of ['Agent', '远程执行机器', '全部']) {
    const segs = page.all(n => n.attrs.role === 'tablist' && n.attrs['aria-label'] === '资源类型', form)[0];
    const button = tabIn(page, segs, label);
    button.focus();
    button.fire('click');
    const now = document.activeElement;
    assert.ok(now.isConnected && now !== button && now.attrs.role === 'tab' && now.children[0] === label && now.attrs['aria-selected'] === 'true', label);
  }
});

test('a dialog whose opener is disabled when it closes (网络节点 while its read is in flight) gives focus to the section heading, not to the disabled button', async t => {
  const { page } = await openNetPage(t, { machines: [A, B], friendNodes: () => deferred().promise });
  const button = page.all(n => n.tag === 'button' && n.getAttribute('data-focus-id') === 'net:a')[0];
  button.fire('click');
  await flush();
  const now = page.all(n => n.tag === 'button' && n.getAttribute('data-focus-id') === 'net:a')[0];
  assert.ok('disabled' in now.attrs, 'the read is in flight: the entry is disabled');
  page.dispatch('keydown', { key: 'Escape' });
  assert.equal(scrims(page)[3].hidden, true);
  assert.deepEqual([document.activeElement.getAttribute('data-focus-id'), document.activeElement.isConnected], ['friends', true]);
});

// ---- 第一波整体评审复审（必须修 #1–#4）的回归 ----
test('through a new entrance, an Agent held by an old holder that has not declared idempotent requests is not resent after an unanswered first send, while the entrance\'s own Agent still is', async t => {
  const timers = stubTimers(t);
  const OLD = '00000000-0000-4000-8000-010000000009';
  let answer = () => deferred().promise;
  const { page, log, detail, form } = await openForm(t, { share: {
    'agents.targets': () => [{ id: AG, title: '本机的 Claude', idempotentRequests: true }, { id: OLD, title: '旧持有机的 Agent', holder: 'b', machineName: 'B', idempotentRequests: false }],
    'agents.grant': msg => answer(msg) } });
  const lend = async title => { pickIn(page, form, title).fire('click'); buttonIn(page, footOf(page, form), '借出').fire('click'); await flush(); timers.fire(10_000); await flush(); };
  await lend('旧持有机的 Agent');
  assert.ok(footOf(page, form).textContent.includes('结果无法确认'), footOf(page, form).textContent);
  assert.equal(timers.has(3000), false, 'no recovery round for the old holder');
  assert.deepEqual(sentOf(log, 'agents.grant').map(s => [s.machine, s.msg.agent, s.msg.holder]), [['a', OLD, 'b']], 'sent once through A, never again');
  buttonIn(page, footOf(page, form), '知道了').fire('click');
  buttonIn(page, detail, '授予…').fire('click');
  await flush();
  await lend('本机的 Claude');
  answer = msg => lentRow({ grant: 'l9', subject: msg.subject });
  timers.fire(3000);
  await flush();
  const own = sentOf(log, 'agents.grant').filter(s => s.msg.agent === AG);
  assert.equal(own.length, 2, 'the entrance\'s own Agent is resent');
  assert.equal(own[1].msg.requestId, own[0].msg.requestId);
  assert.equal(formOf(page).hidden, true, 'and it landed');
});

test('remote exec is not granted through a machine whose grants table is not confirmed yet: while grants.list is still on its way the machine cannot be picked, and when it comes back corrupt the picker turns to that reason at once', async t => {
  const table = deferred();
  const { page, log, form } = await openForm(t, { offline: ['b'], share: { 'grants.targets': () => TARGETS, 'grants.list': byMachine({ a: () => table.promise, default: { grants: [] } }) } });
  const pick = () => pickIn(page, form, '书房的 Mac mini');
  assert.ok('disabled' in pick().attrs && pick().textContent.includes('正在读取 A 的远程执行授权表'), pick().textContent);
  pick().fire('click');
  assert.ok(!footOf(page, form).textContent.includes('书房的 Mac mini'), 'it was not picked');
  table.resolve({ corrupt: 'grants.json', grants: [] });
  await flush();
  assert.ok('disabled' in pick().attrs && pick().textContent.includes('A 上的远程执行授权表 grants.json 损坏'), pick().textContent);
  pick().fire('click');
  assert.equal(buttonIn(page, footOf(page, form), '授予').disabled, true);
  assert.equal(sentOf(log, 'grants.grant').length, 0, 'nothing was submitted');
});

test('a row revoke refused on a background retry after its detail was closed is kept for that friend and that row: another friend\'s same-keyed row shows nothing, and reopening the friend shows the refusal', async t => {
  const timers = stubTimers(t);
  const answers = [() => deferred().promise, () => { throw refusedWith('invalid_state', '这份授权正被别的请求改动'); }];
  const { page, log } = await open(t, { machines: [A, B], share: {
    'grants.list': byMachine({ a: { grants: [execOut('g1'), execOut('g1', { friend: OTHER })] }, default: { grants: [] } }), 'grants.revoke': () => answers.shift()() } });
  feed(log, 'a', { friends: [PERSON('n1'), { node: 'n3', author: OTHER, bound: true, certified: true }] });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  const detail = scrims(page)[0];
  const openFriend = async author => { tiles(page).find(tile => tile.textContent.includes(identityTitle(author))).fire('click'); await flush(); };
  const row = () => listRows(page, detail).find(one => one.textContent.includes('书房的 Mac mini'));
  await openFriend(FRIEND);
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  assert.equal(badgeOf(page, row()), '撤销待确认');
  page.dispatch('keydown', { key: 'Escape' });
  await openFriend(OTHER);
  timers.fire(3000);
  await flush();
  assert.equal(sentOf(log, 'grants.revoke').length, 2, 'the retry was refused while another friend was open');
  assert.ok(row() && !row().textContent.includes('没有撤销'), 'not shown on the other friend\'s row of the same key');
  page.dispatch('keydown', { key: 'Escape' });
  await openFriend(FRIEND);
  assert.ok(row().textContent.includes('没有撤销：这份授权正被别的请求改动'), row().textContent);
});

test('使用中 never covers a real state: with inUse it replaces only 可用, while 目录待同步, 已用完 and 待核算，已暂停 keep their badge and say 使用中 beside it', async t => {
  const packet = (status, label) => lentRow({ grant: `pk-${status}`, label, kind: 'packet', packet: { packetId: 'P', status }, inUse: true });
  const { page, detail } = await openPerson(t, { share: { 'agents.list': byMachine({ a: { grants: [lentRow({ grant: 'u1', label: '在用的可用', inUse: true }),
    lentRow({ grant: 'u2', label: '在用的待同步', status: 'catalog_pending', catalogError: '目录发布失败', inUse: true }),
    packet('exhausted', '在用的已用完'), packet('paused_audit', '在用的暂停')] }, default: { grants: [] } }) } });
  const row = name => listRows(page, detail).find(one => one.textContent.includes(name));
  assert.equal(badgeOf(page, row('在用的可用')), '使用中');
  for (const [name, badge] of [['在用的待同步', '目录待同步'], ['在用的已用完', '已用完'], ['在用的暂停', '待核算，已暂停']]) {
    assert.deepEqual([badgeOf(page, row(name)), row(name).textContent.includes('使用中')], [badge, true], name);
  }
});

// ---- 复审 #5：详情与表单共用按成员的授权表健康 ----
test('a gateway that comes online after the grant form opened has its grants table read once on the next redraw, and once that lands the grant goes through it: never stuck on 正在读取', async t => {
  const offline = ['b'], tableB = deferred();
  const { page, log, form } = await openForm(t, { offline, share: { 'grants.targets': () => TARGETS, 'grants.grant': () => execOut('g6'),
    'grants.list': byMachine({ b: () => tableB.promise, default: { grants: [] } }) } });
  const pick = () => pickIn(page, form, '书房的 Mac mini');
  const readsOfB = () => sentOf(log, 'grants.list').filter(s => s.machine === 'b').length;
  assert.ok(!('disabled' in pick().attrs), 'A is online and its table healthy');
  assert.equal(readsOfB(), 0, 'B is offline: not read');
  offline.splice(0, 1, 'a');
  await page.intervals[0]();
  await flush();
  assert.equal(readsOfB(), 1, 'B came online and A went offline: B\'s table is read');
  assert.ok('disabled' in pick().attrs && pick().textContent.includes('正在读取 B 的远程执行授权表'), pick().textContent);
  feed(log, 'a', { friends: [PERSON('n1')] });
  await flush();
  assert.equal(readsOfB(), 1, 'a redraw while it is on its way does not read it again');
  tableB.resolve({ grants: [] });
  await flush();
  assert.ok(!('disabled' in pick().attrs), 'B is healthy: pickable again');
  pick().focus();
  feed(log, 'a', { friends: [PERSON('n1')] });
  await flush();
  assert.deepEqual([document.activeElement === pick(), document.activeElement.isConnected], [true, true], 'the picker redrawn by refresh keeps focus on the same option');
  pick().fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'grants.grant').map(s => s.machine), ['b']);
});

test('the grant form follows the grants table health the detail reads later: once the detail finds A corrupt and B healthy, a grant picked while A looked healthy goes through B, never A', async t => {
  let corrupt = false;
  const { page, log, detail, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => execOut('g7'),
    'grants.list': byMachine({ a: () => (corrupt ? { corrupt: 'grants.json', grants: [] } : { grants: [execOut('g1')] }), default: { grants: [] } }),
    'grants.revoke': () => { corrupt = true; return execOut('g1', { revokedAt: 5 }); } } });
  pickIn(page, form, '车库的 Linux').fire('click');
  // 详情里的一次写结案后重读：这回读到 A 的授权表损坏。
  kebabOf(page, listRows(page, detail).find(row => row.textContent.includes('书房的 Mac mini'))).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.ok(detail.textContent.includes('A：读不到授出的远程执行：状态文件 grants.json 损坏'), 'the detail found A corrupt');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'grants.grant').map(s => s.machine), ['b']);
});

// ---- 复审 #6：显式 load 重读核验已结案的授权表 ----
test('reopening the grant form or 重新读取 checks a settled grants table again: the only gateway, unreadable once, is pickable and grants once it reads healthy', async t => {
  let broken = true, targetsDown = false;
  const { page, log, detail } = await openPerson(t, { offline: ['b'], share: {
    'grants.targets': () => { if (targetsDown) throw new Error('目录暂时读不到'); return TARGETS; },
    'grants.list': byMachine({ a: () => { if (broken) throw new Error('暂时读不到'); return { grants: [] }; }, default: { grants: [] } }),
    'grants.grant': () => execOut('g8') } });
  const form = formOf(page), pick = () => pickIn(page, form, '书房的 Mac mini');
  const readsOfA = () => sentOf(log, 'grants.list').filter(s => s.machine === 'a').length;
  const reopen = async () => { buttonIn(page, form, '取消').fire('click'); buttonIn(page, detail, '授予…').fire('click'); await flush(); };
  buttonIn(page, detail, '授予…').fire('click');
  await flush();
  assert.ok('disabled' in pick().attrs && pick().textContent.includes('读不到 A 的远程执行授权表（暂时读不到）'), pick().textContent);
  broken = false;
  let before = readsOfA();
  await reopen();
  assert.equal(readsOfA(), before + 1, 'reopening reads the settled table again');
  assert.ok(!('disabled' in pick().attrs), 'healthy now: pickable');
  broken = true; targetsDown = true;
  await reopen();
  assert.ok(buttonIn(page, form, '重新读取'), 'the catalog failed too: 重新读取 is offered');
  broken = false; targetsDown = false;
  before = readsOfA();
  const retry = buttonIn(page, form, '重新读取');
  retry.fire('click');
  retry.fire('click');
  await flush();
  assert.equal(readsOfA(), before + 1, '重新读取 reads the table again, once: the second finds it in flight');
  pick().fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'grants.grant').map(s => s.machine), ['a']);
});

// ---- 第一波整体评审二（overall-review-2）六项的回归 ----
// #1 四种写各起一张表单提交、首发没有回应。`declared`：实际写入端读到的答复声明了按 requestId 幂等恢复（新版），否则是旧版。
const flagIf = declared => (declared ? { idempotentRequests: true } : {});
async function editFrom(page, detail, name, action) {
  kebabOf(page, listRows(page, detail).find(row => row.textContent.includes(name))).fire('click');
  menuItem(page, detail, action).fire('click');
  await flush();
  return formOf(page);
}
async function grantFrom(page, detail, pick, label) {
  buttonIn(page, detail, '授予…').fire('click');
  await flush();
  const form = formOf(page);
  pickIn(page, form, pick).fire('click');
  buttonIn(page, footOf(page, form), label).fire('click');
}
const UNANSWERED = {
  // 正本在网关机：看它自己的 grants.list。
  'grants.grant': declared => ({ share: { 'grants.targets': () => TARGETS, 'grants.list': () => ({ grants: [], ...flagIf(declared) }) },
    submit: (page, detail) => grantFrom(page, detail, '书房的 Mac mini', '授予') }),
  'grants.restrict': declared => ({ share: { 'grants.list': byMachine({ a: { grants: [execOut('g1')], ...flagIf(declared) }, default: { grants: [], ...flagIf(declared) } }) },
    submit: async (page, detail) => buttonIn(page, footOf(page, await editFrom(page, detail, '书房的 Mac mini', '修改范围…')), '保存范围').fire('click') }),
  // 经入口 A 转给持有机 B：看入口给这一项标的。
  'agents.grant': declared => ({ share: { 'agents.targets': () => [{ id: '00000000-0000-4000-8000-010000000008', title: 'B 上的 Agent', holder: 'b', machineName: 'B', ...flagIf(declared) }] },
    submit: (page, detail) => grantFrom(page, detail, 'B 上的 Agent', '借出') }),
  // 经列出这一行的那台转给持有机：看它的 agents.list 给这一行标的。
  'agents.edit': declared => ({ share: { 'agents.list': byMachine({ a: { grants: [lentRow(flagIf(declared))] }, default: { grants: [] } }) },
    submit: async (page, detail) => {
      const form = await editFrom(page, detail, 'Claude 主力', '修改展示名…');
      type(inputIn(page, form, '展示名'), '写文档');
      buttonIn(page, footOf(page, form), '保存').fire('click');
    } }),
};
async function unanswered(t, send, declared) {
  const timers = stubTimers(t);
  const { share, submit } = UNANSWERED[send](declared);
  const { page, log, detail } = await openPerson(t, { share: { ...share, [send]: () => deferred().promise } });
  await submit(page, detail);
  await flush();
  timers.fire(10_000);
  await flush();
  return { page, log, timers, foot: () => footOf(page, formOf(page)) };
}

test('an unanswered write whose writing end is an older member that does not declare requestId-idempotent recovery is never resent — grants.grant, grants.restrict, agents.grant, agents.edit: it carries no requestId and says to check the list first', async t => {
  for (const send of Object.keys(UNANSWERED)) await t.test(send, async t => {
    const { page, log, timers, foot } = await unanswered(t, send, false);
    const text = foot().textContent;
    assert.ok(text.includes('结果无法确认') && text.includes('旧版好友插件') && text.includes('没有自动重发') && text.includes('请先刷新列表核对'), text);
    assert.ok(buttonIn(page, foot(), '知道了'), 'left for a person to check');
    assert.equal(timers.has(3000), false, 'no recovery round is scheduled');
    assert.equal(sentOf(log, send).length, 1, 'sent once, never again');
    assert.ok(!('requestId' in sentOf(log, send)[0].msg), 'an old writing end (and the old holder bridge an old entrance passes it on to) does not take a requestId');
  });
});

test('revoking an Agent lent on an older holder (its row not marked requestId-idempotent) sends no requestId and is not resent when unanswered; a marked one still is, with the same requestId', async t => {
  for (const declared of [false, true]) await t.test(String(declared), async t => {
    const timers = stubTimers(t);
    const { page, log, detail } = await openPerson(t, { share: { 'agents.list': byMachine({ a: { grants: [lentRow(flagIf(declared))] }, default: { grants: [] } }),
      'agents.revoke': () => deferred().promise } });
    kebabOf(page, listRows(page, detail).find(row => row.textContent.includes('Claude 主力'))).fire('click');
    menuItem(page, detail, '撤销').fire('click');
    await flush();
    timers.fire(10_000);
    await flush();
    assert.equal(timers.has(3000), declared, declared ? 'a recovery round is scheduled' : 'no recovery round');
    if (declared) { timers.fire(3000); await flush(); }
    const sent = sentOf(log, 'agents.revoke');
    assert.deepEqual(sent.map(one => [one.machine, one.msg.grant, one.msg.requestId]), declared ? [['a', 'l1', sent[0].msg.requestId], ['a', 'l1', sent[0].msg.requestId]] : [['a', 'l1', undefined]]);
    if (declared) assert.ok(sent[0].msg.requestId);
    else assert.ok(listRows(page, detail).some(row => badgeOf(page, row) === '结果无法确认'), 'left for a person to check');
  });
});

test('the same unanswered writes whose writing end declares requestId-idempotent recovery are still resent on their original path with the same requestId', async t => {
  for (const send of Object.keys(UNANSWERED)) await t.test(send, async t => {
    const { log, timers, foot } = await unanswered(t, send, true);
    assert.ok(foot().textContent.includes('结果待确认'), foot().textContent);
    timers.fire(3000);
    await flush();
    const sent = sentOf(log, send);
    assert.equal(sent.length, 2, 'resent when the recovery round came');
    assert.ok(sent[0].msg.requestId, 'it carries the requestId');
    assert.deepEqual([sent[1].machine, sent[1].msg.requestId], [sent[0].machine, sent[0].msg.requestId], 'same path, same requestId');
  });
});

// #2 入口机找不到持有机的好友桥（没转到正本就拒了，routed: false）不是正本的业务拒绝。
test('a forwarded Agent grant left 结果待确认 stays so when on a retry the entrance cannot find the holder\'s bridge (a refusal that never reached the holder): same requestId, its row and 查回 stay; only the holder\'s own refusal ends it', async t => {
  const timers = stubTimers(t);
  const HELD = '00000000-0000-4000-8000-010000000007';
  const unrouted = Object.assign(new Error('持有机没有 Agent 授权管理入口'), { code: 'not_found', effects: 'none', routed: false });
  const answers = [() => deferred().promise, () => { throw unrouted; }, () => { throw refusedWith('forbidden', '好友已不在这台持有机上'); }];
  const { page, log, detail, form } = await openForm(t, { share: {
    'agents.targets': () => [{ id: HELD, title: 'B 上的 Agent', holder: 'b', machineName: 'B', idempotentRequests: true }],
    'agents.grant': () => answers.shift()(), 'agents.lookup': () => ({ status: 'pending' }) } });
  pickIn(page, form, 'B 上的 Agent').fire('click');
  buttonIn(page, footOf(page, form), '借出').fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  timers.fire(3000);
  await flush();
  const sent = sentOf(log, 'agents.grant'), [{ msg: { requestId } }] = sent;
  assert.deepEqual(sent.map(s => [s.machine, s.msg.holder, s.msg.requestId]), [['a', 'b', requestId], ['a', 'b', requestId]], 'the retry went through the entrance A and was refused there');
  const foot = footOf(page, form).textContent;
  assert.ok(foot.includes('结果待确认') && foot.includes('持有机没有 Agent 授权管理入口') && !form.textContent.includes('没有成功'), foot);
  assert.ok(listRows(page, detail).some(row => badgeOf(page, row) === '结果待确认'), 'the pending row stays');
  assert.ok(timers.has(3000), 'still recovering');
  buttonIn(page, footOf(page, form), '查回').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'agents.lookup').map(s => [s.machine, s.msg.requestId, s.msg.holder]), [['a', requestId, 'b']]);
  timers.fire(3000);
  await flush();
  assert.ok(form.textContent.includes('好友已不在这台持有机上') && !footOf(page, form).textContent.includes('结果待确认'), form.textContent);
});

// #4 提交态冻结全部可改控件、确认栏停在提交时的快照。
test('while a whole-machine grant is in flight every control that could change it is frozen — both 更换, the friend choices and the scope radios — and the footer keeps the whole machine that was sent, also once it is left 结果待确认', async t => {
  const timers = stubTimers(t);
  const { page, log, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => deferred().promise } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, form, '更换').fire('click');
  const radios = () => page.all(n => n.tag === 'input' && n.attrs.type === 'radio', form);
  const controls = () => [...page.all(n => n.tag === 'button' && ['更换', '收起'].includes(n.textContent), form),
    ...page.all(n => n.tag === 'button' && n.attrs.role === 'radio' && cls(n) === 'pick', form), ...radios()];
  assert.equal(controls().length, 5, 'the friend toggle, the resource 更换, one friend choice and two scope radios');
  assert.ok(controls().every(n => !('disabled' in n.attrs)), 'all of them can be used before submitting');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  const whole = () => { const foot = footOf(page, form).textContent; return foot.includes('权限整台机器') && !foot.includes('仅限目录'); };
  assert.deepEqual(controls().filter(n => !('disabled' in n.attrs)).map(n => n.textContent || n.attrs.type), [], 'all frozen while it is being submitted');
  assert.ok(whole(), footOf(page, form).textContent);
  // 假 DOM 不拦禁用控件上的事件：硬发一次「仅限目录」也只动了草稿，确认栏仍是提交那一刻的快照。
  radios()[1].fire('change');
  assert.ok(whole(), 'the footer keeps what was sent');
  await flush();
  timers.fire(10_000);
  await flush();
  assert.ok(footOf(page, form).textContent.includes('结果待确认'));
  assert.deepEqual(controls().filter(n => !('disabled' in n.attrs)).map(n => n.textContent || n.attrs.type), [], 'still frozen while 结果待确认');
  assert.ok(whole(), footOf(page, form).textContent);
  timers.fire(3000);
  await flush();
  assert.deepEqual(sentOf(log, 'grants.grant').map(s => s.msg.restrict), [undefined, undefined], 'what goes out is the whole machine, the first time and on the retry');
});

// #5 同名持有机按机器 ID 分组，带 ID 短尾号消歧。
test('two machines both named Mac Studio, each with a 书房的 Mac of the same user: the picker keeps two groups by machine ID with the ID tail, and the chosen one\'s machine is spelled out the same way on the chosen resource and in the footer', async t => {
  const M1 = { id: 'mac-1-a1b2c3', name: 'Mac Studio' }, M2 = { id: 'mac-2-d4e5f6', name: 'Mac Studio' };
  const target = (id, owner) => ({ id, name: '书房的 Mac', os: 'Darwin 24.2.0', user: 'leavan', available: true, restrictHint: true, owner });
  const { page, log } = await open(t, { machines: [M1, M2], share: { 'grants.targets': () => [target('rx-1', M1.id), target('rx-2', M2.id)], 'grants.grant': () => execOut('g9') } });
  feed(log, M1.id, { friends: [PERSON('n1')] });
  feed(log, M2.id, { friends: [PERSON('n2')] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  buttonIn(page, scrims(page)[0], '授予…').fire('click');
  await flush();
  const form = formOf(page), groups = page.all(n => cls(n) === 'pick-group', form);
  assert.deepEqual(groups.map(group => page.all(n => cls(n) === 'pick-head', group)[0].children[0]), ['Mac Studio · a1b2c3', 'Mac Studio · d4e5f6']);
  assert.deepEqual(groups.map(group => page.all(n => n.tag === 'button' && cls(n) === 'pick', group).length), [1, 1], 'never mixed into one group');
  const options = groups.map(group => page.all(n => n.tag === 'button' && cls(n) === 'pick', group)[0].textContent);
  assert.ok(options[0].includes('持有机 Mac Studio · a1b2c3') && options[1].includes('持有机 Mac Studio · d4e5f6'), `each option names its machine with the tail: ${options.join(' | ')}`);
  // 窄屏：尾号单独一行（.holder，样式见 view-scrim 的用例），不在会被单行省略号裁掉的 .truncate 里。
  assert.deepEqual(groups.map(group => page.all(n => cls(n).split(' ').includes('holder'), group).map(n => [n.textContent, cls(n).includes('truncate')])),
    [[['持有机 Mac Studio · a1b2c3', false]], [['持有机 Mac Studio · d4e5f6', false]]]);
  assert.deepEqual(groups.flatMap(group => page.all(n => cls(n).includes('truncate') && /a1b2c3|d4e5f6/.test(n.textContent), group)), [], 'no ellipsized line carries the tail');
  page.all(n => n.tag === 'button' && cls(n) === 'pick', groups[1])[0].fire('click');
  assert.ok(page.all(n => cls(n) === 'chip-line', form)[1].textContent.includes('持有机 Mac Studio · d4e5f6'), 'the chosen resource names its machine with the tail');
  assert.ok(footOf(page, form).textContent.includes('持有机Mac Studio · d4e5f6'), footOf(page, form).textContent);
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'grants.grant').map(s => s.msg.target.id), ['rx-2']);
});

test('opened from a session entry on the second of two machines both named Mac Studio, the prefilled session names its machine with the ID tail on the chosen resource and in the footer', async t => {
  const M1 = { id: 'mac-1-a1b2c3', name: 'Mac Studio' }, M2 = { id: 'mac-2-d4e5f6', name: 'Mac Studio' };
  const { page, log } = await open(t, { machines: [M1, M2], args: { sessionShare: { kind: 'coda/thread@1', id: 'tb', title: '第二台上的会话', memberId: M2.id } } });
  feed(log, M1.id, { friends: [PERSON('n1')] });
  feed(log, M2.id, { friends: [PERSON('n2')] });
  await flush();
  const form = formOf(page);
  assert.equal(form.hidden, false);
  assert.ok(page.all(n => cls(n) === 'chip-line', form).some(n => n.textContent.includes('第二台上的会话') && n.textContent.includes('持有机 Mac Studio · d4e5f6')), form.textContent);
  assert.ok(footOf(page, form).textContent.includes('持有机Mac Studio · d4e5f6'), footOf(page, form).textContent);
});

// #6 「更多操作」按钮与每个菜单项各有自己的 data-focus-id。
test('the row menu button and each of its items have their own focus id: with focus on the second item (撤销) a poll redraw keeps it there, and Escape closing the menu gives focus back to the menu button', async t => {
  const { page, detail } = await openPerson(t, { share: { ...THREE_WAYS, 'grants.targets': () => TARGETS } });
  const row = () => listRows(page, detail).find(one => one.textContent.includes('书房的 Mac mini'));
  const focused = () => document.activeElement;
  kebabOf(page, row()).fire('click');
  const items = page.all(n => n.attrs.role === 'menuitem', detail);
  assert.deepEqual(items.map(n => n.children[0]), ['修改范围…', '撤销']);
  const ids = [kebabOf(page, row()), ...items].map(n => n.getAttribute('data-focus-id'));
  assert.equal(new Set(ids).size, 3, `three different focus ids: ${ids.join(', ')}`);
  const before = menuItem(page, detail, '撤销');
  before.focus();
  page.intervals[1]();
  await flush();
  assert.equal(before.isConnected, false, 'the poll redrew the menu');
  assert.deepEqual([focused() === menuItem(page, detail, '撤销'), focused().isConnected], [true, true], 'focus stays on 撤销, not on the menu button');
  page.dispatch('keydown', { key: 'Escape' });
  assert.equal(menuItem(page, detail, '撤销'), undefined, 'the menu is closed');
  assert.deepEqual([focused() === kebabOf(page, row()), focused().isConnected], [true, true], 'back on the menu button');
});

// ---- 跨机会话授权（v2）：持有机 C 没装好友插件，A、B 是己方的好友网关 ----
const BARE_C = { ...C, unreachable: true };
const onC = (over = {}) => ({ grantId: 'gc', resource: { kind: 'coda/thread@1', id: 'tc', holder: 'c' }, subject: { kind: 'rootAuthor', key: FRIEND }, capability: 'session-read',
  state: 'active', createdAt: 1, updatedAt: 1, ...over });
// C 的授权簿：issue、revoke 改它，list 列它（只在 C 上）。
function bookOnC(start = null) {
  const book = { grant: start, calls: [] };
  book.grants = (target, op) => {
    if (op === 'issue') return (book.grant = onC());
    if (op === 'revoke') return (book.grant = onC({ state: 'revoked', revokedAt: 5, updatedAt: 5 }));
    if (op === 'list') return { grants: target.id === 'c' && book.grant ? [book.grant] : [] };
    return { status: 'not-found' };
  };
  return book;
}
// 发过的发现通知按网关记着，sessions.list 的 announced 据此列出。
function gateways() {
  const sent = new Map();
  return { share: {
    'sessions.announce': (msg, machine) => { sent.set(machine, [{ grantId: msg.grantId, holder: msg.holder, to: msg.friend, target: { ...msg.target, operation: 'read' } }]); return { grantId: msg.grantId, state: 'announced' }; },
    'sessions.list': (msg, machine) => ({ granted: [], received: [], announced: sent.get(machine) ?? [] }) } };
}

test('a session held by C, a machine without the friends plugin, is offered from the space directory under C; the grant is issued on C\'s grant book to the person\'s rootAuthor and announced through a gateway; the row says the original is on C', async t => {
  const book = bookOnC(), { share } = gateways();
  const { page, log, form, detail } = await openForm(t, { machines: [A, B, BARE_C], share, grants: book.grants,
    directory: { 'coda/thread@1': [{ id: 'tc', owner: 'c', spec: { title: 'C 上的会话' } }] } });
  assert.ok(page.all(n => cls(n) === 'pick-head', form).some(n => n.children[0] === 'C'), 'grouped under its holder C');
  pickIn(page, form, 'C 上的会话').fire('click');
  assert.ok(footOf(page, form).textContent.includes('持有机C'), footOf(page, form).textContent);
  buttonIn(page, footOf(page, form), '授权只读').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'issue').map(c => [c.machine, c.input]),
    [['c', { resource: { kind: 'coda/thread@1', id: 'tc', holder: 'c' }, subject: { kind: 'rootAuthor', key: FRIEND }, capability: 'session-read' }]]);
  assert.deepEqual(sentOf(log, 'sessions.announce').map(s => [s.machine, s.msg.grantId, s.msg.holder]), [['a', 'gc', 'c']]);
  assert.equal(form.hidden, true);
  await flush();
  const row = listRows(page, detail).find(one => one.textContent.includes('C 上的会话'));
  assert.ok(row, detail.textContent);
  assert.equal(badgeOf(page, row), '可用');
  assert.ok(row.textContent.includes('持有机 C') && row.textContent.includes('正本在持有机 C，经 A 通知 TA') && row.textContent.includes('只读'), row.textContent);
});

test('with both gateways offline a cross-machine session grant is not passed off as synced (发现同步未确认) and is still revoked on its holder C alone: no gateway is asked, C says revoked and the row turns 已撤销', async t => {
  const book = bookOnC(onC());
  const { page, log, detail } = await openPerson(t, { machines: [A, B, BARE_C], offline: ['a', 'b'], grants: book.grants });
  const row = () => listRows(page, detail).find(one => one.textContent.includes('持有机 C'));
  assert.equal(badgeOf(page, row()), '发现同步未确认');
  assert.ok(row().textContent.includes('确认不了 TA 是否已收到发现通知'), row().textContent);
  kebabOf(page, row()).fire('click');
  assert.ok(menuItem(page, detail, '补发发现通知'), 'the notice can still be sent again');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  const revokes = log.calls.filter(c => c.op === 'revoke');
  assert.deepEqual(revokes.map(c => [c.machine, c.input]), [['c', { grantId: 'gc' }]]);
  assert.ok(revokes[0].id, 'with the requestId as the call id');
  assert.deepEqual(log.sent.filter(s => s.msg.type.startsWith('sessions.') && s.msg.type !== 'sessions.list'), [], 'no gateway was asked for anything');
  assert.equal(badgeOf(page, row()), '已撤销');
});

test('a cross-machine grant no gateway announced says 发现同步待补 and can still be revoked; 补发发现通知 sends it through an online gateway and the row becomes usable', async t => {
  const book = bookOnC(onC()), { share } = gateways();
  const { page, log, detail } = await openPerson(t, { machines: [A, B, BARE_C], share, grants: book.grants });
  const row = () => listRows(page, detail).find(one => one.textContent.includes('持有机 C'));
  assert.equal(badgeOf(page, row()), '发现同步待补');
  assert.ok(row().textContent.includes('授权已在持有机生效，TA 那边还看不到入口'), row().textContent);
  kebabOf(page, row()).fire('click');
  assert.ok(menuItem(page, detail, '撤销'), 'still revocable');
  menuItem(page, detail, '补发发现通知').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'sessions.announce').map(s => [s.machine, s.msg.grantId, s.msg.holder, s.msg.friend]), [['a', 'gc', 'c', FRIEND]]);
  assert.equal(badgeOf(page, row()), '可用');
});

test('a machine-only friend (no personal certificate) cannot be granted a session: the picker says why, and nothing is issued', async t => {
  const { page, log } = await open(t, { machines: [A, B], directory: { 'coda/thread@1': [{ id: 'tb', owner: 'b', spec: { title: 'B 上的会话' } }] } });
  feed(log, 'b', { friends: [{ node: 'n2', author: FRIEND, bound: true }] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  buttonIn(page, scrims(page)[0], '授予…').fire('click');
  await flush();
  const item = pickIn(page, formOf(page), 'B 上的会话');
  assert.ok('disabled' in item.attrs && item.textContent.includes('对方尚未完成个人证书认证，暂无法授权会话'), item.textContent);
  assert.deepEqual(log.calls.filter(c => c.op === 'issue'), []);
});

test('a cross-machine session TA shared, received on both of my gateways, is one row; it opens the v2 locator on an online one', async t => {
  const HOLDER = '9f0c0a9e-6d0b-4a4c-9a36-0c4b8ae7e0d1';
  const got = node => ({ v: 2, id: 'g7', from: FRIEND, holder: HOLDER, target: { kind: 'coda/session@1', id: 's-7', operation: 'read', title: 'TA 的外部会话' }, channel: { node } });
  const url = `coda://shared-sessions/g7?author=${encodeURIComponent(FRIEND)}&holder=${HOLDER}&kind=${encodeURIComponent('coda/session@1')}&session=s-7`;
  const share = { 'sessions.list': byMachine({ a: { granted: [], received: [got('n1')] }, b: { granted: [], received: [got('n2')] } }) };
  for (const [offline, machine] of [[[], 'a'], [['a'], 'b']]) {
    const { page, log, detail } = await openPerson(t, { offline, openView: () => {}, share });
    tabIn(page, detail, 'TA 授给我').fire('click');
    await flush();
    const rows = listRows(page, detail).filter(one => one.textContent.includes('TA 的外部会话'));
    assert.equal(rows.length, 1, 'one row whichever gateways received it');
    assert.ok(rows[0].textContent.includes(`来自 ${identityTitle(FRIEND)}`) && rows[0].textContent.includes('正本在 TA 的持有机上'), rows[0].textContent);
    kebabOf(page, rows[0]).fire('click');
    menuItem(page, detail, '打开只读会话').fire('click');
    await flush();
    assert.deepEqual(log.opens, [[url, { machine }]], `opened through ${machine}`);
  }
});

// 持有机 C 的授权簿：issue 新签一份，revoke 撤掉那份，list 按资源、被授权人与状态筛（同协议的 list 筛选）。
function pageBook() {
  const grants = [];
  return { grants, handle: (target, op, input) => {
    if (op === 'issue') { const one = onC({ grantId: `g${grants.length + 1}`, resource: input.resource, subject: input.subject }); grants.push(one); return { ...one }; }
    if (op === 'revoke') { const one = grants.find(g => g.grantId === input.grantId); Object.assign(one, { state: 'revoked', revokedAt: 5 }); return { ...one }; }
    if (op === 'list') return { grants: grants.filter(g => g.resource.holder === target.id && (!input.resource || (g.resource.kind === input.resource.kind && g.resource.id === input.resource.id))
      && (!input.subject || g.subject.key === input.subject.key) && (!input.state || g.state === input.state)).map(g => ({ ...g })) };
    return { status: 'not-found' };
  } };
}
const ON_C = { 'coda/thread@1': [{ id: 'tc', owner: 'c', spec: { title: 'C 上的会话' } }] };

test('a cross-machine grant made while both gateways are offline is saved on C and, with them still offline, shows 发现同步待补 (not 可用) with 补发 and revoke at C; 补发 fails while they are away, and once a gateway is back it is sent and the row turns 可用', async t => {
  const book = pageBook(), { share } = gateways(), offline = ['a', 'b'];
  const { page, log, form, detail } = await openForm(t, { machines: [A, B, BARE_C], offline, share, grants: book.handle, directory: ON_C });
  pickIn(page, form, 'C 上的会话').fire('click');
  buttonIn(page, footOf(page, form), '授权只读').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'issue').map(c => c.machine), ['c']);
  assert.deepEqual(sentOf(log, 'sessions.announce'), [], 'no gateway online to announce it');
  assert.equal(form.hidden, true, 'the grant stands on C');
  const row = () => listRows(page, detail).find(one => one.textContent.includes('持有机 C'));
  assert.equal(badgeOf(page, row()), '发现同步待补', 'right now, with both gateways still offline');
  assert.ok(row().textContent.includes('发现通知待补发') && row().textContent.includes('TA 那边还看不到入口'), row().textContent);
  kebabOf(page, row()).fire('click');
  assert.ok(menuItem(page, detail, '撤销'), 'revocable at C');
  menuItem(page, detail, '补发发现通知').fire('click');
  await flush();
  assert.equal(badgeOf(page, row()), '发现同步待补');
  assert.ok(row().textContent.includes('没有补发出去'), row().textContent);
  // A 回来了（B 仍离线）：补发经 A 发出，行转为可用。
  offline.splice(0, 1);
  page.intervals[0]();
  await flush();
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '补发发现通知').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'sessions.announce').map(s => [s.machine, s.msg.grantId, s.msg.holder, s.msg.friend]), [['a', 'g1', 'c', FRIEND]]);
  assert.equal(badgeOf(page, row()), '可用');
  assert.ok(row().textContent.includes('经 A 通知 TA'), row().textContent);
});

test('a cross-machine grant whose notice B signed but whose sessions.announce answer timed out (A refused outright) is not taken for unannounced: with B then offline the row says 发现同步未确认, never 发现同步待补', async t => {
  const timers = stubTimers(t);
  const book = pageBook(), offline = [], sent = new Map();
  const share = {
    'sessions.announce': byMachine({
      a: () => { throw refusedWith('invalid_state', '这台电脑没有个人证书，发不了跨机会话的发现通知'); },
      // B 签发了通知，回执却没回来。
      b: msg => { sent.set('b', [{ grantId: msg.grantId, holder: msg.holder, to: msg.friend, target: { ...msg.target, operation: 'read' } }]); return deferred().promise; } }),
    'sessions.list': (msg, machine) => ({ granted: [], received: [], announced: sent.get(machine) ?? [] }) };
  const { page, log, form, detail } = await openForm(t, { machines: [A, B, BARE_C], offline, share, grants: book.handle, directory: ON_C });
  pickIn(page, form, 'C 上的会话').fire('click');
  buttonIn(page, footOf(page, form), '授权只读').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'sessions.announce').map(s => s.machine).sort(), ['a', 'b']);
  timers.fire(10_000);
  await flush();
  assert.equal(form.hidden, true, 'the grant stands on C');
  const row = () => listRows(page, detail).find(one => one.textContent.includes('持有机 C'));
  assert.equal(badgeOf(page, row()), '可用', 'B lists the notice it signed');
  offline.push('b');
  page.intervals[0]();
  await flush();
  assert.equal(badgeOf(page, row()), '发现同步未确认');
  const text = row().textContent;
  assert.ok(text.includes('确认不了 TA 是否已收到发现通知') && !text.includes('TA 那边还看不到入口'), text);
});

test('a session already granted to TA is marked 已授给 TA in the picker and cannot be picked again; once revoked it is pickable again and a new grant is issued, the revoked one staying revoked', async t => {
  const book = pageBook(), { share } = gateways();
  const { page, log, form, detail } = await openForm(t, { machines: [A, B, BARE_C], share, grants: book.handle, directory: ON_C });
  pickIn(page, form, 'C 上的会话').fire('click');
  buttonIn(page, footOf(page, form), '授权只读').fire('click');
  await flush();
  const regrant = async () => { buttonIn(page, detail, '授予…').fire('click'); await flush(); return pickIn(page, formOf(page), 'C 上的会话'); };
  let item = await regrant();
  assert.ok('disabled' in item.attrs && item.textContent.includes('已授给 TA'), item.textContent);
  item.fire('click');
  assert.equal(buttonIn(page, footOf(page, formOf(page)), '授予').disabled, true, 'nothing picked, nothing to submit');
  buttonIn(page, formOf(page), '取消').fire('click');
  kebabOf(page, listRows(page, detail).find(one => one.textContent.includes('持有机 C'))).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  item = await regrant();
  assert.ok(!('disabled' in item.attrs), item.textContent);
  item.fire('click');
  buttonIn(page, footOf(page, formOf(page)), '授权只读').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'issue').map(c => c.machine), ['c', 'c']);
  assert.deepEqual(book.grants.map(g => [g.grantId, g.state]), [['g1', 'revoked'], ['g2', 'active']]);
});

test('opened again from the session entry for a session TA already holds, with TA\'s detail closed: the form checks the holder by itself, says 已授给 TA and lets nothing be submitted; with the detail open it says the same', async t => {
  const book = pageBook(), { share } = gateways(), args = { sessionShare: { kind: 'coda/thread@1', id: 'tc', title: 'C 上的会话', memberId: 'c' } };
  const { page, log } = await open(t, { machines: [A, B, BARE_C], args, share, grants: book.handle });
  feed(log, 'a', { friends: [PERSON('n1')] });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  const [, onContext] = log.handlers.find(([type]) => type === 'context');
  const pick = async () => { const form = formOf(page); pickIn(page, form, identityTitle(FRIEND)).fire('click'); await flush(); return form; };
  const first = await pick();
  buttonIn(page, footOf(page, first), '授权只读').fire('click');
  await flush();
  assert.equal(first.hidden, true);
  assert.deepEqual([book.grants.map(g => [g.grantId, g.state]), scrims(page)[0].hidden], [[['g1', 'active']], true], 'granted, and TA\'s detail is not open');
  onContext({ args });
  await flush();
  const again = await pick();
  assert.equal(again.hidden, false, 'prefilled again');
  const submit = buttonIn(page, footOf(page, again), '授权只读');
  assert.equal(submit.disabled, true);
  assert.ok(footOf(page, again).textContent.includes('已授给 TA'), footOf(page, again).textContent);
  submit.fire('click');
  await flush();
  assert.deepEqual([log.calls.filter(c => c.op === 'issue').length, book.grants.length, sentOf(log, 'sessions.announce').length], [1, 1, 1], 'nothing issued or announced again');
  buttonIn(page, again, '取消').fire('click');
  tiles(page)[0].fire('click');
  await flush();
  onContext({ args });
  await flush();
  const withDetail = await pick();
  assert.equal(buttonIn(page, footOf(page, withDetail), '授权只读').disabled, true);
  assert.ok(footOf(page, withDetail).textContent.includes('已授给 TA'), footOf(page, withDetail).textContent);
  assert.equal(log.calls.filter(c => c.op === 'issue').length, 1);
});

test('a grant whose notice cannot be confirmed (the gateway that sent it went offline) stays 发现同步未确认 when a 补发 fails, never turned into 发现同步待补, and the row says the 补发 failed; a later 补发 that goes through makes it 可用', async t => {
  const book = bookOnC(onC()), sent = new Map();
  let failing = true;
  const share = {
    'sessions.announce': (msg, machine) => {
      if (failing) throw refusedWith('invalid_state', '这台电脑没有个人证书，发不了跨机会话的发现通知');
      sent.set(machine, [{ grantId: msg.grantId, holder: msg.holder, to: msg.friend, target: { ...msg.target, operation: 'read' } }]);
      return { grantId: msg.grantId, state: 'announced' };
    },
    'sessions.list': (msg, machine) => ({ granted: [], received: [], announced: sent.get(machine) ?? [] }) };
  // B 发过通知后离线了：读不到它的列表，确认不了。
  const { page, log, detail } = await openPerson(t, { machines: [A, B, BARE_C], offline: ['b'], share, grants: book.grants });
  const row = () => listRows(page, detail).find(one => one.textContent.includes('持有机 C'));
  assert.equal(badgeOf(page, row()), '发现同步未确认');
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '补发发现通知').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'sessions.announce').map(s => s.machine), ['a'], 'tried through the online gateway A');
  assert.equal(badgeOf(page, row()), '发现同步未确认', 'a failed 补发 proves nothing about the notice B sent');
  const text = row().textContent;
  assert.ok(text.includes('没有补发出去') && text.includes('确认不了 TA 是否已收到发现通知'), text);
  assert.ok(!text.includes('发现同步待补') && !text.includes('TA 那边还看不到入口') && !text.includes('发现通知待补发'), text);
  failing = false;
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '补发发现通知').fire('click');
  await flush();
  assert.equal(badgeOf(page, row()), '可用');
  assert.ok(!row().textContent.includes('没有补发出去'), row().textContent);
});

const ENTRY_C = { sessionShare: { kind: 'coda/thread@1', id: 'tc', title: 'C 上的会话', memberId: 'c' } };

test('with TA\'s detail closed, a holder check that fails is not taken for "not granted": the form says it cannot check, keeps 授权只读 disabled and offers 重新核对; once the recheck answers none the grant goes through', async t => {
  const book = pageBook();
  let down = true;
  const grants = (target, op, input) => {
    if (op === 'list' && input.subject && down) throw refusedWith('peer_offline', 'C 暂时连不上');
    return book.handle(target, op, input);
  };
  const { page, log } = await open(t, { machines: [A, B, BARE_C], args: ENTRY_C, grants, share: gateways().share });
  feed(log, 'a', { friends: [PERSON('n1')] });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  const form = formOf(page), foot = () => footOf(page, form), submit = () => buttonIn(page, foot(), '授权只读');
  pickIn(page, form, identityTitle(FRIEND)).fire('click');
  await flush();
  assert.equal(submit().disabled, true);
  assert.ok(foot().textContent.includes('核对不了 TA 是否已有这个会话的授权') && foot().textContent.includes('C 暂时连不上'), foot().textContent);
  submit().fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'issue'), [], 'nothing issued while it cannot be checked');
  down = false;
  buttonIn(page, foot(), '重新核对').fire('click');
  assert.ok(foot().textContent.includes('正在核对 TA 是否已有这个会话的授权'), foot().textContent);
  await flush();
  assert.equal(submit().disabled, false);
  assert.ok(!foot().textContent.includes('核对不了'), foot().textContent);
  submit().fire('click');
  await flush();
  assert.equal(form.hidden, true);
  assert.deepEqual(book.grants.map(g => [g.grantId, g.state]), [['g1', 'active']]);
});

test('with TA\'s detail closed, every reselection asks the holder again: after TA\'s grant is revoked elsewhere while the form is open, switching to another friend and back clears 已授给 TA; a late answer for the friend switched away from is dropped', async t => {
  const book = pageBook(), slow = deferred();
  book.grants.push(onC({ grantId: 'g0' }));
  const grants = (target, op, input) => (op === 'list' && input.subject?.key === OTHER ? slow.promise : book.handle(target, op, input));
  const { page, log } = await open(t, { machines: [A, B, BARE_C], args: ENTRY_C, grants, share: gateways().share });
  feed(log, 'a', { friends: [PERSON('n1')] });
  feed(log, 'b', { friends: [{ node: 'n3', author: OTHER, bound: true, certified: true, machine: MACHINE_2, peerNode: 'other-mac' }] });
  await flush();
  const form = formOf(page), foot = () => footOf(page, form), submit = () => buttonIn(page, foot(), '授权只读');
  const choose = async title => { if (!pickIn(page, form, title)) buttonIn(page, form, '更换').fire('click'); pickIn(page, form, title).fire('click'); await flush(); };
  const checks = key => log.queries.filter(q => q.target.kind === RG && q.params.subject?.key === key).length;
  await choose(identityTitle(FRIEND));
  assert.equal(submit().disabled, true);
  assert.ok(foot().textContent.includes('已授给 TA'), foot().textContent);
  // 别处把它撤了：表单开着。
  book.grants[0].state = 'revoked';
  await choose(identityTitle(OTHER));
  assert.ok(foot().textContent.includes('正在核对') && submit().disabled, foot().textContent);
  await choose(identityTitle(FRIEND));
  assert.equal(checks(FRIEND), 2, 'asked again on reselecting TA');
  assert.equal(submit().disabled, false);
  assert.ok(!foot().textContent.includes('已授给 TA'), foot().textContent);
  // 换走的那位晚到的回答（说已授过）丢掉，不盖掉此刻的结果。
  slow.resolve({ grants: [onC({ grantId: 'gx', subject: { kind: 'rootAuthor', key: OTHER } })] });
  await flush();
  assert.equal(submit().disabled, false);
  assert.ok(!foot().textContent.includes('已授给 TA'), foot().textContent);
  submit().fire('click');
  await flush();
  assert.equal(form.hidden, true);
  assert.deepEqual(book.grants.map(g => [g.grantId, g.state]), [['g0', 'revoked'], ['g2', 'active']]);
});

// ---- 单网关页面（pinned）：客户端在没装好友插件的 A 上打开网关 B 的管理页，成员只有 B，会话入口写明持有机是 A ----
test('the pinned page of gateway B, opened from a session on holder A (no friends plugin, not a member) with sessionShare.owner A: the session on A is prefilled, the picker lists A\'s sessions under A, TA\'s grant is checked on A, and the grant is written straight to A\'s grant book and announced through B', async t => {
  const book = pageBook(), { share } = gateways();
  const directory = { 'coda/machine@1': [{ id: 'a', spec: { name: '书房 A' }, status: { offline: false } }],
    'coda/thread@1': [{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }, { id: 'ta2', owner: 'a', spec: { title: 'A 上的另一个会话' } }] };
  const { page, log } = await open(t, { machines: [B], args: { sessionShare: { kind: 'coda/thread@1', id: 'ta', title: 'A 上的会话', owner: 'a' } }, directory, share, grants: book.handle });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  const form = formOf(page), foot = () => footOf(page, form), submit = () => buttonIn(page, foot(), '授权只读');
  assert.equal(form.hidden, false);
  assert.ok(form.textContent.includes('A 上的会话') && form.textContent.includes('持有机 书房 A') && !form.textContent.includes('找不到这个会话所在的电脑'), form.textContent);
  // 换一个会话：选择器在 A 下列出 A 上的会话（来自空间目录），A 没装好友插件、从不被问。
  buttonIn(page, form, '更换').fire('click');
  await flush();
  const picker = page.all(n => cls(n) === 'pick-group', form).find(group => page.all(n => cls(n) === 'pick-head', group)[0].children[0] === '书房 A');
  assert.ok(picker && picker.textContent.includes('A 上的会话') && picker.textContent.includes('A 上的另一个会话'), form.textContent);
  pickIn(page, form, 'A 上的另一个会话').fire('click');
  pickIn(page, form, identityTitle(FRIEND)).fire('click');
  await flush();
  assert.deepEqual(log.queries.filter(q => q.target.kind === RG && q.params.subject).map(q => [q.target.id, q.params.resource]), [['a', { kind: 'coda/thread@1', id: 'ta2' }]], 'checked on A');
  assert.equal(submit().disabled, false, foot().textContent);
  submit().fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'issue').map(c => [c.machine, c.input.resource]), [['a', { kind: 'coda/thread@1', id: 'ta2', holder: 'a' }]]);
  assert.deepEqual(sentOf(log, 'sessions.announce').map(s => [s.machine, s.msg.holder]), [['b', 'a']]);
  assert.deepEqual(log.sent.filter(s => s.machine === 'a'), [], 'nothing is sent to A\'s (missing) friends module');
  assert.equal(form.hidden, true);
  assert.deepEqual(book.grants.map(g => [g.grantId, g.resource.holder, g.state]), [['g1', 'a', 'active']]);
});

test('the pinned page of gateway B with sessionShare.owner naming a machine the space directory does not have holding that session: nothing is guessed, the form asks to pick a session', async t => {
  const { page, log } = await open(t, { machines: [B], args: { sessionShare: { kind: 'coda/thread@1', id: 'ta', title: 'A 上的会话', owner: 'a' } },
    directory: { 'coda/machine@1': [{ id: 'a', spec: { name: '书房 A' }, status: {} }], 'coda/thread@1': [] } });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  assert.ok(formOf(page).textContent.includes('找不到这个会话所在的电脑'), formOf(page).textContent);
});

test('with the gateways offline and no title on two grants of one friend on holder C, each row says which session it is (the session id tail) and so does its 撤销, and revoking one revokes only that one on C', async t => {
  const grants = [onC({ grantId: 'grant-aaaa01', resource: { kind: 'coda/thread@1', id: 'thread-111111', holder: 'c' } }),
    onC({ grantId: 'grant-bbbb02', resource: { kind: 'coda/thread@1', id: 'thread-222222', holder: 'c' } })];
  const handle = (target, op, input) => {
    if (op === 'revoke') { const one = grants.find(g => g.grantId === input.grantId); Object.assign(one, { state: 'revoked', revokedAt: 5 }); return { ...one }; }
    return op === 'list' ? { grants: target.id === 'c' ? grants.map(g => ({ ...g })) : [] } : { status: 'not-found' };
  };
  const { page, log, detail } = await openPerson(t, { machines: [A, B, BARE_C], offline: ['a', 'b'], grants: handle });
  const rows = () => listRows(page, detail).filter(one => one.textContent.includes('持有机 C'));
  assert.equal(rows().length, 2);
  assert.ok(rows()[0].textContent.includes('会话 …111111') && rows()[1].textContent.includes('会话 …222222'), rows().map(r => r.textContent).join('\n'));
  kebabOf(page, rows()[1]).fire('click');
  const item = menuItem(page, detail, '撤销');
  assert.ok(item.textContent.includes('会话 …222222') && !item.textContent.includes('111111'), item.textContent);
  item.fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'revoke').map(c => [c.machine, c.input]), [['c', { grantId: 'grant-bbbb02' }]]);
  assert.deepEqual(grants.map(g => g.state), ['active', 'revoked']);
});

// ---- 会话入口的定位代次：晚到的旧定位不覆盖此刻的表单 ----
test('a session entry for holder A that needs a directory lookup, then one for member B: A\'s late lookup is dropped, the form keeps B\'s session and the friend picked on it; an entry whose form was closed while it was being located does not reopen it', async t => {
  const slow = deferred(), later = deferred();
  // 会话目录只在两次定位时答得慢，表单自己读清单时照常。
  const directory = { 'coda/machine@1': [{ id: 'a', spec: { name: '书房 A' }, status: {} }], 'coda/thread@1': slow.promise };
  const { page, log } = await open(t, { machines: [B], args: { sessionShare: { kind: 'coda/thread@1', id: 'ta', title: 'A 上的会话', owner: 'a' } }, directory });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  directory['coda/thread@1'] = [];
  const [, onContext] = log.handlers.find(([type]) => type === 'context');
  onContext({ args: { sessionShare: { kind: 'coda/thread@1', id: 'tb', title: 'B 上的会话', memberId: 'b' } } });
  await flush();
  const form = formOf(page), chips = () => page.all(n => cls(n) === 'chip-line', form).map(n => n.textContent).join(' | ');
  assert.ok(form.textContent.includes('B 上的会话'), form.textContent);
  pickIn(page, form, identityTitle(FRIEND)).fire('click');
  await flush();
  slow.resolve([{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }]);
  await flush();
  assert.equal(form.hidden, false);
  assert.ok(chips().includes('B 上的会话') && chips().includes(identityTitle(FRIEND)) && !form.textContent.includes('A 上的会话'), chips());
  assert.deepEqual(log.queries.filter(q => q.target.kind === RG).map(q => q.target.id).filter(id => id === 'a'), [], 'A was never added nor asked');
  // 又一个要查目录的入口在定位时，人把表单关了：它晚到也不重开表单。
  directory['coda/thread@1'] = later.promise;
  onContext({ args: { sessionShare: { kind: 'coda/thread@1', id: 'ta', title: 'A 上的会话', owner: 'a' } } });
  await flush();
  buttonIn(page, form, '取消').fire('click');
  assert.equal(form.hidden, true);
  later.resolve([{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }]);
  await flush();
  assert.equal(form.hidden, true, 'not reopened by a lookup that came back after the form was closed');
});

// ---- 已确认发过通知的网关：B 这次读不全或读不到，撤权仍请它撤回 ----
for (const [label, later] of [['truncated', () => ({ granted: [], received: [], announced: [], truncated: true })], ['failed', () => { throw new Error('模块没有回应'); }]]) {
  test(`gateways A and B both listed a notice; B's next sessions.list is ${label}: revoking still asks both A and B to take it back`, async t => {
    const book = bookOnC(onC()), listing = msg => ({ granted: [], received: [], announced: [{ grantId: 'gc', holder: 'c', to: FRIEND, target: { kind: 'coda/thread@1', id: 'tc', operation: 'read', title: 'C 上的会话' } }] });
    let phase = 0;
    const share = { 'sessions.list': (msg, machine) => (machine === 'b' && phase > 0 ? later() : listing(msg)) };
    const { page, log, detail } = await openPerson(t, { machines: [A, B, BARE_C], share, grants: book.grants });
    const row = () => listRows(page, detail).find(one => one.textContent.includes('持有机 C'));
    assert.ok(row().textContent.includes('经 A、B 通知 TA'), row().textContent);
    // 关了详情再开：重读一遍，这回 B 读不全（或读不到）。
    phase = 1;
    page.dispatch('keydown', { key: 'Escape' });
    tiles(page)[0].fire('click');
    await flush();
    assert.equal(badgeOf(page, row()), '可用', 'A still lists it');
    kebabOf(page, row()).fire('click');
    menuItem(page, detail, '撤销').fire('click');
    await flush();
    assert.deepEqual(log.calls.filter(c => c.op === 'revoke').map(c => c.machine), ['c']);
    assert.deepEqual(sentOf(log, 'sessions.unannounce').map(s => [s.machine, s.msg.grantId]), [['a', 'gc'], ['b', 'gc']]);
  });
}

// ---- 尾号撞了的会话行：行与撤销说明都加长到分得清 ----
test('two untitled sessions of one friend on C whose 6-character tails collide (first-123456, second-123456) are told apart in their rows and in 撤销 with a longer tail', async t => {
  const grants = [onC({ grantId: 'g-1', resource: { kind: 'coda/thread@1', id: 'first-123456', holder: 'c' } }), onC({ grantId: 'g-2', resource: { kind: 'coda/thread@1', id: 'second-123456', holder: 'c' } })];
  const handle = (target, op) => (op === 'list' ? { grants: target.id === 'c' ? grants.map(g => ({ ...g })) : [] } : { status: 'not-found' });
  const { page, detail } = await openPerson(t, { machines: [A, B, BARE_C], offline: ['a', 'b'], grants: handle });
  const rows = () => listRows(page, detail).filter(one => one.textContent.includes('持有机 C'));
  assert.deepEqual(rows().map(r => [r.textContent.includes('会话 …t-123456'), r.textContent.includes('会话 …d-123456')]), [[true, false], [false, true]], rows().map(r => r.textContent).join('\n'));
  const notes = [];
  for (const at of [0, 1]) {
    kebabOf(page, rows()[at]).fire('click');
    notes.push(menuItem(page, detail, '撤销').textContent);
    page.dispatch('keydown', { key: 'Escape' });
  }
  assert.ok(notes[0].includes('…t-123456') && notes[1].includes('…d-123456') && notes[0] !== notes[1], notes.join('\n'));
});

test('an old detail\'s slow sessions refresh arriving after the detail was closed and reopened does not wipe gateway B the new detail confirmed: with B then truncated, revoking still asks both A and B', async t => {
  const grants = [onC(), onC({ grantId: 'gc2', resource: { kind: 'coda/thread@1', id: 'tc2', holder: 'c' } })];
  const handle = (target, op, input) => {
    if (op === 'revoke') { const one = grants.find(g => g.grantId === input.grantId); Object.assign(one, { state: 'revoked', revokedAt: 5 }); return { ...one }; }
    return op === 'list' ? { grants: target.id === 'c' ? grants.map(g => ({ ...g })) : [] } : { status: 'not-found' };
  };
  const notice = { grantId: 'gc', holder: 'c', to: FRIEND, target: { kind: 'coda/thread@1', id: 'tc', operation: 'read', title: 'C 上的会话' } };
  const list = (announced, more = {}) => ({ granted: [], received: [], announced, ...more }), slow = deferred();
  let phase = 0;
  // 0：旧详情首读，B 读全了、还没有 gc 的通知；1：旧详情补发后的重读，B 慢；2：新详情，A、B 都列出；3：再开一次，B 只读到截断的一页。
  const answers = { a: () => list([notice]), b: [() => list([]), () => slow.promise, () => list([notice]), () => list([], { truncated: true })] };
  const share = { 'sessions.list': (msg, machine) => (machine === 'a' ? answers.a() : answers.b[phase]()) };
  const { page, log, detail } = await openPerson(t, { machines: [A, B, BARE_C], share, grants: handle });
  const row = id => listRows(page, detail).find(one => one.textContent.includes('持有机 C') && one.textContent.includes(id));
  const reopen = async next => { phase = next; page.dispatch('keydown', { key: 'Escape' }); tiles(page)[0].fire('click'); await flush(); };
  // 旧详情：补发 gc2 的通知，之后的重读挂在 B 上。
  phase = 1;
  kebabOf(page, listRows(page, detail).find(one => badgeOf(page, one) === '发现同步待补')).fire('click');
  menuItem(page, detail, '补发发现通知').fire('click');
  await flush();
  await reopen(2);
  assert.ok(row('经 A、B 通知 TA'), listRows(page, detail).map(r => r.textContent).join('\n'));
  // 旧详情那次重读这才回来：B 那份旧的完整列表里没有 gc。
  slow.resolve(list([]));
  await flush();
  await reopen(3);
  kebabOf(page, row('经 A 通知 TA')).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'revoke').map(c => [c.machine, c.input.grantId]), [['c', 'gc']]);
  assert.deepEqual(sentOf(log, 'sessions.unannounce').map(s => [s.machine, s.msg.grantId]), [['a', 'gc'], ['b', 'gc']]);
});

// ---- 单网关页面撤销经它授出、列出的异机 Agent ----
test('the pinned page of gateway B revokes an Agent lent on holder A (not a member) through B with holder A; left 撤销待确认 by a lost answer, 查回 goes through B for A and the row turns 已撤销', async t => {
  const timers = stubTimers(t);
  let revoked = false;
  const lent = () => ({ grant: 'la', agent: AG, subject: { kind: 'rootAuthor', key: FRIEND }, label: 'A 上的 Claude', holder: 'a', status: revoked ? 'revoked' : 'available', createdAt: 1,
    idempotentRequests: true, ...(revoked ? { revokedAt: 5 } : {}) });
  // B 遵守 local：只带 local 时只回 B 自己持有的（没有）；A 不在视图里，页面够不到它，所以不带 local 的旧调用才由 B 代列 A 的。
  const { page, log } = await open(t, { machines: [B], directory: FRIENDS_ON_AB, share: { 'agents.list': msg => ({ grants: msg.local ? [] : [lent()] }),
    'agents.revoke': () => { revoked = true; return deferred().promise; }, 'agents.lookup': () => ({ status: 'found', operation: 'agents.revoke', outcome: lent() }) } });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0], row = () => listRows(page, detail).find(one => one.textContent.includes('A 上的 Claude'));
  assert.equal(badgeOf(page, row()), '可用');
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.ok(!detail.textContent.includes('不在这个视图里'), detail.textContent);
  const [sent] = sentOf(log, 'agents.revoke');
  assert.deepEqual([sent.machine, sent.msg.agent, sent.msg.holder, sent.msg.grant], ['b', AG, 'a', 'la'], 'sent through B, holder A kept');
  assert.ok(sent.msg.requestId);
  timers.fire(10_000);
  await flush();
  assert.equal(badgeOf(page, row()), '撤销待确认');
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '查回').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'agents.lookup').map(s => [s.machine, s.msg.requestId, s.msg.holder]), [['b', sent.msg.requestId, 'a']], 'looked up through B, for holder A');
  assert.equal(badgeOf(page, row()), '已撤销');
  assert.equal(sentOf(log, 'agents.revoke').length, 1);
});

// 单网关页面里持有机 A 离线：B 代列时记下读不到 A 的借出授权，页面写明是哪台，不当成没有。
test('on a single-gateway page the Agent grants of an offline holder A not in the view are named as unreadable, not shown as none', async t => {
  const listed = msg => ({ grants: [], ...(msg.local ? {} : { memberErrors: [{ holder: 'a', code: 'peer_offline' }] }) });
  const { page, log } = await open(t, { machines: [B], directory: FRIENDS_ON_AB, share: { 'agents.list': listed } });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0];
  assert.ok(detail.textContent.includes('a：读不到借出的 Agent：peer_offline'), detail.textContent);
});

test('with both machines in the view, an offline holder A is named as unreadable for its Agent grants', async t => {
  const { detail } = await openPerson(t, { offline: ['a'], directory: FRIENDS_ON_AB, share: { 'agents.list': byMachine({ b: { grants: [] } }) } });
  assert.ok(detail.textContent.includes('A：读不到借出的 Agent：A 离线'), detail.textContent);
});

// 还没升级的成员忽略 local，照旧跨机列别台的：同一份授权被两台各列一次，页面按持有机与授权号去重，不重复也不丢。
test('a page that sends local: true to members still on the old version, which ignore it and each list the other holder\'s grants too, shows every grant exactly once', async t => {
  const onA = lentRow({ grant: 'l1', label: 'A 的', holder: 'a' }), onB = lentRow({ grant: 'l2', label: 'B 的', holder: 'b' });
  const { page, log, detail } = await openPerson(t, { directory: FRIENDS_ON_AB, share: { 'agents.list': () => ({ grants: [onA, onB] }) } });
  assert.ok(sentOf(log, 'agents.list').every(s => s.msg.local === true), 'the page asks as the new version does');
  const rows = listRows(page, detail).map(one => one.textContent);
  assert.deepEqual([rows.filter(text => text.includes('A 的')).length, rows.filter(text => text.includes('B 的')).length], [1, 1], rows.join('\n'));
});

// ---- 移除最后一条好友连接后，持有机上仍有效的会话授权照样能看、能撤 ----
test('after a session on holder C (no friends plugin) is granted to TA and the last friend connection is removed on gateway B, the list keeps TA as 无好友连接; its detail shows the grant on C and revokes it on C straight, and with nothing left TA leaves the list', async t => {
  const book = bookOnC(), { share } = gateways();
  const { page, log } = await open(t, { machines: [B, BARE_C], share, grants: book.grants, directory: { 'coda/thread@1': [{ id: 'tc', owner: 'c', spec: { title: 'C 上的会话' } }] } });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0];
  buttonIn(page, detail, '授予…').fire('click');
  await flush();
  const form = formOf(page);
  pickIn(page, form, 'C 上的会话').fire('click');
  buttonIn(page, footOf(page, form), '授权只读').fire('click');
  await flush();
  assert.equal(form.hidden, true);
  assert.equal(book.grant.state, 'active');
  buttonIn(page, detail, '移除好友…').fire('click');
  buttonIn(page, detail, '移除好友').fire('click');
  await flush();
  assert.deepEqual(callsOf(log, 'remove'), [[{ node: 'n2' }, 'b']]);
  feed(log, 'b', { friends: [] });
  await flush();
  assert.equal(detail.hidden, true);
  const [tile] = tiles(page);
  assert.ok(tile && tile.textContent.includes(identityTitle(FRIEND)) && tile.textContent.includes('无好友连接') && tile.textContent.includes('只剩待撤销的授权'), page.text());
  tile.fire('click');
  await flush();
  assert.equal(detail.hidden, false);
  const row = listRows(page, detail).find(one => one.textContent.includes('C 上的会话'));
  assert.ok(row && row.textContent.includes('持有机 C'), detail.textContent);
  kebabOf(page, row).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'revoke').map(c => [c.machine, c.input]), [['c', { grantId: 'gc' }]], 'revoked on C straight');
  assert.equal(book.grant.state, 'revoked');
  assert.deepEqual(tiles(page), [], 'nothing left on C: TA leaves the list');
  assert.equal(detail.hidden, true);
});

// ---- 查回确认跨机会话撤销后，统一收尾请在线网关撤回发现通知 ----
test('a session revoke that went through on holder C but lost its answer stays 撤销待确认 with no notice taken back; 查回 only reads C\'s lookup-request, and once it confirms the revoke the same closing path asks the online gateway that announced it to take the notice back', async t => {
  stubTimers(t);
  const notice = { grantId: 'gc', holder: 'c', to: FRIEND, target: { kind: 'coda/thread@1', id: 'tc', operation: 'read', title: 'C 上的会话' } };
  let grant = onC();
  const handle = (target, op) => {
    if (op === 'revoke') { grant = onC({ state: 'revoked', revokedAt: 5, updatedAt: 5 }); throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' }); }
    if (op === 'lookup-request') return grant.state === 'revoked' ? { status: 'found', operation: 'revoke', outcome: { result: grant } } : { status: 'not-found' };
    return op === 'list' ? { grants: target.id === 'c' ? [grant] : [] } : { status: 'not-found' };
  };
  const share = { 'sessions.list': (msg, machine) => ({ granted: [], received: [], announced: machine === 'a' ? [notice] : [] }) };
  const { page, log, detail } = await openPerson(t, { machines: [A, B, BARE_C], share, grants: handle });
  const row = () => listRows(page, detail).find(one => one.textContent.includes('持有机 C'));
  assert.equal(badgeOf(page, row()), '可用');
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.equal(grant.state, 'revoked', 'C did revoke it');
  assert.equal(badgeOf(page, row()), '撤销待确认');
  assert.deepEqual(sentOf(log, 'sessions.unannounce'), [], 'not confirmed yet: no notice is taken back');
  const writes = log.calls.length;
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '查回').fire('click');
  await flush();
  assert.deepEqual(log.queries.filter(q => q.op === 'lookup-request').map(q => q.target.id), ['c']);
  assert.equal(log.calls.length, writes, 'the lookup wrote nothing');
  assert.deepEqual(sentOf(log, 'sessions.unannounce').map(s => [s.machine, s.msg.grantId]), [['a', 'gc']], 'confirmed: the gateway that announced it is asked to take it back');
  assert.equal(badgeOf(page, row()), '已撤销');
});

// ---- 成员上下线变了：开着的详情重读那台 ----
test('a detail opened while holder A is offline says so; when A comes back online the detail reads A again by itself and shows A\'s session grant, and the read sent while A was offline, arriving late, is dropped by its generation', async t => {
  const slow = deferred(), offline = ['a'];
  let first = true;
  const notice = { grantId: 'ga', holder: 'a', to: FRIEND, target: { kind: 'coda/thread@1', id: 'ta', operation: 'read', title: 'A 上的会话' } };
  const share = { 'sessions.list': (msg, machine) => {
    if (machine === 'b' && first) { first = false; return slow.promise; }
    return { granted: [], received: [], announced: machine === 'a' ? [notice] : [] };
  } };
  const grants = (target, op) => (op === 'list' ? { grants: target.id === 'a' ? [v2Grant('ga', { resource: { kind: 'coda/thread@1', id: 'ta', holder: 'a' } })] : [] } : { status: 'not-found' });
  const { page, log, detail } = await openPerson(t, { offline, share, grants });
  const row = () => listRows(page, detail).find(one => one.textContent.includes('A 上的会话'));
  assert.ok(detail.textContent.includes('A 离线') && !row(), detail.textContent);
  offline.length = 0;
  await page.intervals[0]();
  await flush();
  assert.ok(sentOf(log, 'grants.list').some(s => s.machine === 'a'), 'A is read again');
  assert.equal(badgeOf(page, row()), '可用');
  assert.ok(!detail.textContent.includes('A 离线'), detail.textContent);
  slow.resolve({ granted: [], received: [], announced: [] });
  await flush();
  assert.equal(badgeOf(page, row()), '可用', 'the late read from while A was offline does not bring 持有机离线 back');
  assert.ok(!detail.textContent.includes('持有机离线'), detail.textContent);
});

// ---- 首页共用的持有机有效授权：持有机回到在线、会话写结案时（详情没开也一样）重读 ----
test('with no friend connection left and holder C offline when the page opens, nothing is listed; once C comes back online the page reads C\'s grant book by itself and TA shows up as 无好友连接, with no detail open', async t => {
  const offline = ['c'], book = bookOnC(onC());
  const { page, log } = await open(t, { machines: [B, BARE_C], offline, grants: book.grants });
  feed(log, 'b', { friends: [] });
  await flush();
  assert.deepEqual(tiles(page), []);
  assert.deepEqual(log.queries.filter(q => q.target.kind === RG && q.target.id === 'c'), [], 'C is not read while offline');
  offline.length = 0;
  await page.intervals[0]();
  await flush();
  assert.deepEqual(log.queries.filter(q => q.target.kind === RG && q.target.id === 'c').map(q => [q.op, q.params.state]), [['list', 'active']]);
  const [tile] = tiles(page);
  assert.ok(tile && tile.textContent.includes(identityTitle(FRIEND)) && tile.textContent.includes('无好友连接'), page.text());
  assert.equal(scrims(page)[0].hidden, true, 'no detail was opened');
});

test('with no friend connection left, a first read of online holder C\'s active grants that fails is not taken for none: the home page says C is not checked and offers 重读; once it reads, TA shows up as 无好友连接 and the grant on C can be revoked straight', async t => {
  const book = bookOnC(onC());
  let failing = true;
  const grants = (target, op, input) => {
    if (op === 'list' && target.id === 'c' && failing) { failing = false; throw new Error('C 的授权簿暂时读不到'); }
    return book.grants(target, op, input);
  };
  const { page, log } = await open(t, { machines: [B, BARE_C], grants });
  feed(log, 'b', { friends: [] });
  await flush();
  assert.deepEqual(tiles(page), []);
  assert.ok(page.text().includes('没查清 C 上的会话授权（C 的授权簿暂时读不到）'), page.text());
  const reread = page.button('重读');
  assert.ok(reread, 'an in-place re-read');
  reread.fire('click');
  await flush();
  assert.deepEqual(log.queries.filter(q => q.target.kind === RG && q.target.id === 'c').map(q => [q.op, q.params.state]), [['list', 'active'], ['list', 'active']]);
  assert.ok(!page.text().includes('没查清'), page.text());
  const [tile] = tiles(page);
  assert.ok(tile && tile.textContent.includes(identityTitle(FRIEND)) && tile.textContent.includes('无好友连接'), page.text());
  tile.fire('click');
  await flush();
  const detail = scrims(page)[0], row = listRows(page, detail).find(one => one.textContent.includes('持有机 C'));
  assert.ok(row, detail.textContent);
  kebabOf(page, row).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'revoke').map(c => [c.machine, c.input]), [['c', { grantId: 'gc' }]], 'revoked on C straight');
});

test('a session granted on holder C from the session entry, with TA\'s detail never opened, is read back when the write settles: once TA\'s last connection goes away, TA stays listed as 无好友连接', async t => {
  const book = bookOnC(), { share } = gateways();
  const { page, log } = await open(t, { machines: [B, BARE_C], share, grants: book.grants, args: { sessionShare: { kind: 'coda/thread@1', id: 'tc', title: 'C 上的会话', owner: 'c' } } });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  const form = formOf(page);
  pickIn(page, form, identityTitle(FRIEND)).fire('click');
  await flush();
  buttonIn(page, footOf(page, form), '授权只读').fire('click');
  await flush();
  assert.equal(form.hidden, true);
  assert.equal(book.grant.state, 'active');
  assert.equal(scrims(page)[0].hidden, true, 'TA\'s detail was never opened');
  feed(log, 'b', { friends: [] });
  await flush();
  const [tile] = tiles(page);
  assert.ok(tile && tile.textContent.includes(identityTitle(FRIEND)) && tile.textContent.includes('无好友连接'), page.text());
});

// ---- 只剩授权的身份上撤销没结案：持有机读到已撤也留着身份与「查回」 ----
test('TA has no connection and one grant left on C; its revoke goes through on C but the answer is lost: after a re-read sees C revoked, TA and the detail with 查回 stay, and only 查回 settling it (notice taken back) lets TA leave the list', async t => {
  stubTimers(t);
  const notice = { grantId: 'gc', holder: 'c', to: FRIEND, target: { kind: 'coda/thread@1', id: 'tc', operation: 'read', title: 'C 上的会话' } };
  let grant = onC();
  const handle = (target, op) => {
    if (op === 'revoke') { grant = onC({ state: 'revoked', revokedAt: 5, updatedAt: 5 }); throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' }); }
    if (op === 'lookup-request') return grant.state === 'revoked' ? { status: 'found', operation: 'revoke', outcome: { result: grant } } : { status: 'not-found' };
    return op === 'list' ? { grants: target.id === 'c' ? [grant] : [] } : { status: 'not-found' };
  };
  const share = { 'sessions.list': (msg, machine) => ({ granted: [], received: [], announced: machine === 'b' ? [notice] : [] }) };
  const { page, log } = await open(t, { machines: [B, BARE_C], share, grants: handle });
  feed(log, 'b', { friends: [] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0], row = () => listRows(page, detail).find(one => one.textContent.includes('持有机 C'));
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.equal(grant.state, 'revoked');
  assert.equal(badgeOf(page, row()), '撤销待确认');
  // 关了再开：详情重读，持有机 C 上那份已是 revoked。
  page.dispatch('keydown', { key: 'Escape' });
  tiles(page)[0].fire('click');
  await flush();
  assert.ok(tiles(page)[0]?.textContent.includes('无好友连接'), page.text());
  assert.equal(detail.hidden, false, 'the detail is not closed under the unsettled revoke');
  assert.equal(badgeOf(page, row()), '撤销待确认');
  kebabOf(page, row()).fire('click');
  assert.ok(menuItem(page, detail, '查回'), '查回 is still there');
  menuItem(page, detail, '查回').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'sessions.unannounce').map(s => [s.machine, s.msg.grantId]), [['b', 'gc']]);
  assert.deepEqual(tiles(page), [], 'settled and nothing left: TA leaves the list');
  assert.equal(detail.hidden, true);
});

// ---- 撤销确认收尾按此刻最新的 noticeGateways 撤回通知 ----
test('the gateway A that announced a grant is offline when its revoke is sent and comes online while it waits; refreshed, A is on record as having announced it, so when 查回 confirms the revoke A is asked to take the notice back', async t => {
  stubTimers(t);
  const offline = ['a'], notice = { grantId: 'gc', holder: 'c', to: FRIEND, target: { kind: 'coda/thread@1', id: 'tc', operation: 'read', title: 'C 上的会话' } };
  let grant = onC();
  const handle = (target, op) => {
    if (op === 'revoke') { grant = onC({ state: 'revoked', revokedAt: 5, updatedAt: 5 }); throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' }); }
    if (op === 'lookup-request') return grant.state === 'revoked' ? { status: 'found', operation: 'revoke', outcome: { result: grant } } : { status: 'not-found' };
    return op === 'list' ? { grants: target.id === 'c' ? [grant] : [] } : { status: 'not-found' };
  };
  const share = { 'sessions.list': (msg, machine) => ({ granted: [], received: [], announced: machine === 'a' ? [notice] : [] }) };
  const { page, log, detail } = await openPerson(t, { machines: [A, B, BARE_C], offline, share, grants: handle });
  const row = () => listRows(page, detail).find(one => one.textContent.includes('持有机 C'));
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.equal(badgeOf(page, row()), '撤销待确认');
  offline.length = 0;
  await page.intervals[0]();
  await flush();
  assert.ok(row().textContent.includes('经 A 通知 TA'), row().textContent);
  assert.deepEqual(sentOf(log, 'sessions.unannounce'), []);
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '查回').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'sessions.unannounce').map(s => [s.machine, s.msg.grantId]), [['a', 'gc']]);
});

// ---- 同一轮刷新每台持有机只读一次授权簿：详情这一轮已读的，首页用它那一份 ----
const OTHER_PERSON = { node: 'n3', author: OTHER, bound: true, certified: true, machine: `ed25519:${'4b'.repeat(32)}`, peerNode: 'other' };
// 只数会话授权的读：模型授权按三种接口各读一次，不算在内。
const MODEL_GRANT_KINDS = ['openai-completions', 'openai-responses', 'anthropic-messages'];
const listsOn = (log, id) => log.queries.filter(q => q.target.kind === RG && q.target.id === id && q.op === 'list' && !MODEL_GRANT_KINDS.includes(q.params?.resource?.kind)).length;
test('with another friend\'s detail open, holder C coming back online is read once: the detail\'s read feeds the list too, so a second read that would fail never pushes out TA, who still shows up as 无好友连接', async t => {
  const offline = ['c'];
  let reads = 0;
  const grants = (target, op) => {
    if (op !== 'list') return { status: 'not-found' };
    if (target.id === 'c' && ++reads > 1) throw new Error('第二次读失败');
    return { grants: target.id === 'c' ? [onC()] : [] };
  };
  const { page, log } = await open(t, { machines: [B, BARE_C], offline, grants });
  feed(log, 'b', { friends: [OTHER_PERSON] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  assert.equal(listsOn(log, 'c'), 0, 'C is offline: not read yet');
  offline.length = 0;
  await page.intervals[0]();
  await flush();
  assert.equal(listsOn(log, 'c'), 1, 'C is read once this round');
  assert.equal(scrims(page)[0].hidden, false, 'the other friend\'s detail is still open');
  assert.ok(tiles(page).some(one => one.textContent.includes(identityTitle(FRIEND)) && one.textContent.includes('无好友连接')), page.text());
});

test('with another friend\'s detail open, holder C coming back online whose first read (the detail\'s) fails is not taken for none: back on the home page C is said not checked with 重读; once it reads, TA shows up as 无好友连接 with the revoke straight on C', async t => {
  const offline = ['c'], book = bookOnC(onC());
  let failing = true;
  const grants = (target, op, input) => {
    if (op === 'list' && target.id === 'c' && failing) { failing = false; throw new Error('C 的授权簿暂时读不到'); }
    return book.grants(target, op, input);
  };
  const { page, log } = await open(t, { machines: [B, BARE_C], offline, grants });
  feed(log, 'b', { friends: [OTHER_PERSON] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  offline.length = 0;
  await page.intervals[0]();
  await flush();
  assert.equal(listsOn(log, 'c'), 1, 'C is read once this round, by the detail');
  const detail = scrims(page)[0];
  buttonIn(page, detail, '关闭').fire('click');
  assert.equal(detail.hidden, true, 'back on the home page');
  assert.ok(page.text().includes('没查清 C 上的会话授权（C 的授权簿暂时读不到）'), page.text());
  assert.ok(!tiles(page).some(one => one.textContent.includes('无好友连接')), page.text());
  page.button('重读').fire('click');
  await flush();
  assert.equal(listsOn(log, 'c'), 2);
  assert.ok(!page.text().includes('没查清'), page.text());
  const tile = tiles(page).find(one => one.textContent.includes(identityTitle(FRIEND)) && one.textContent.includes('无好友连接'));
  assert.ok(tile, page.text());
  tile.fire('click');
  await flush();
  const row = listRows(page, detail).find(one => one.textContent.includes('持有机 C'));
  assert.ok(row, detail.textContent);
  kebabOf(page, row).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'revoke').map(c => [c.machine, c.input]), [['c', { grantId: 'gc' }]], 'revoked on C straight');
});

// 网关 B 上真的 sessions.list 与 sessions.unannounce（lib/session-read.mjs）：它发过 `grantIds` 这几份授权的发现通知；`state.key` 是此刻读得出的机器钥匙，null 是读不出。
function gatewayB(grantIds) {
  const BM = `ed25519:${'9b'.repeat(32)}`;
  const state = { BM, key: BM, notices: grantIds.map(id => ({ author: BM, kind: KIND_SESSION_READ_NOTICE, id, version: 1, local: true, audience: [FRIEND],
    body: { v: 2, grantId: id, holder: 'c', issuerRoot: AUTHOR, target: { kind: 'coda/thread@1', id: `t-${id}`, operation: 'read', title: `会话 ${id}` } } })) };
  const coda = { get: async () => ({ spec: { author: AUTHOR }, status: { friends: [], certificate: { key: state.key } } }),
    error: (code, message, { effects } = {}) => Object.assign(new Error(message), { code, effects }) };
  const pages = async ({ kind, author, id }) => ({ records: state.notices.filter(r => r.kind === kind && (author === undefined || r.author === author) && (id === undefined || r.id === id)), truncated: false });
  const retractSessionRead = async ({ id }) => { state.notices.find(r => r.id === id).audience = []; };
  return { state, sessions: createSessionRead(coda, { pages, retractSessionRead, signSessionRead: async () => {} }) };
}

test('gateway B that cannot read its machine key when a revoke settles: the refresh it triggers takes B\'s empty notice list as not read in full, so B stays on record for the other grant — still 发现同步未确认 (never 待补) — and is asked to take that notice back when it is revoked with the key back', async t => {
  const gw = gatewayB(['g1', 'g2']), book = pageBook();
  book.grants.push(onC({ grantId: 'g1', resource: { kind: 'coda/thread@1', id: 't-g1', holder: 'c' } }), onC({ grantId: 'g2', resource: { kind: 'coda/thread@1', id: 't-g2', holder: 'c' } }));
  const share = { 'sessions.list': byMachine({ b: () => gw.sessions.list(), default: { granted: [], received: [] } }),
    'sessions.unannounce': byMachine({ b: msg => gw.sessions.unannounce(msg), default: msg => ({ grantId: msg.grantId, state: 'absent' }) }) };
  const directory = { 'coda/thread@1': ['g1', 'g2'].map(id => ({ id: `t-${id}`, owner: 'c', spec: { title: `会话 ${id}` } })) };
  const { page, log, detail } = await openPerson(t, { machines: [A, B, BARE_C], share, grants: book.handle, directory });
  const row = id => listRows(page, detail).find(one => one.textContent.includes(`会话 ${id}`));
  assert.deepEqual([badgeOf(page, row('g1')), badgeOf(page, row('g2'))], ['可用', '可用'], 'B lists both notices');
  gw.state.key = null;
  kebabOf(page, row('g1')).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.equal(badgeOf(page, row('g1')), '已撤销');
  assert.deepEqual(sentOf(log, 'sessions.unannounce').map(s => [s.machine, s.msg.grantId]), [['b', 'g1']], 'B was asked and could not take it back');
  assert.equal(badgeOf(page, row('g2')), '发现同步未确认', 'B\'s list without its key is not a full list');
  assert.ok(!row('g2').textContent.includes('TA 那边还看不到入口'), row('g2').textContent);
  gw.state.key = gw.state.BM;
  kebabOf(page, row('g2')).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'sessions.unannounce').map(s => [s.machine, s.msg.grantId]), [['b', 'g1'], ['b', 'g2']], 'B is still on record for g2');
  assert.deepEqual(gw.state.notices.find(r => r.id === 'g2').audience, [], 'and takes it back');
});

test('with gateway B unable to read its machine key and nothing else granted, 我授给 TA does not say 还没有授给 TA 的东西 nor that there are too many session grants: it says some session grants were not read in full, also under the 会话 filter; with the key back it is empty for sure', async t => {
  const gw = gatewayB([]);
  gw.state.key = null;
  const share = { 'sessions.list': byMachine({ b: () => gw.sessions.list(), default: { granted: [], received: [] } }) };
  const { page, detail } = await openPerson(t, { share });
  const text = () => detail.textContent;
  assert.ok(text().includes('部分会话授权未读全') && !text().includes('还没有授给 TA 的东西') && !text().includes('会话授权太多'), text());
  tabIn(page, detail, '会话').fire('click');
  assert.ok(text().includes('部分会话授权未读全') && !text().includes('还没有授给 TA 的会话'), text());
  tabIn(page, detail, '全部').fire('click');
  gw.state.key = gw.state.BM;
  buttonIn(page, detail, '关闭').fire('click');
  tiles(page)[0].fire('click');
  await flush();
  assert.ok(text().includes('还没有授给 TA 的东西') && !text().includes('部分会话授权未读全'), text());
});

test('a session revoke settling with the detail open reads holder C\'s grant book once for both the detail and the list', async t => {
  const book = bookOnC(onC());
  const { page, log } = await open(t, { machines: [B, BARE_C], grants: book.grants });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0], before = listsOn(log, 'c');
  kebabOf(page, listRows(page, detail).find(one => one.textContent.includes('持有机 C'))).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.equal(book.grant.state, 'revoked');
  assert.equal(listsOn(log, 'c') - before, 1);
});

// ---- 撤销没结案、持有机离线读不到：照提交时记下的那一行补出行与「查回」 ----
test('a revoke that went through on C but lost its answer keeps TA, its 撤销待确认 row and 查回 while C is offline and the detail is read again (also reopened); with C back, 查回 settles it and the notice is taken back', async t => {
  stubTimers(t);
  const offline = [], notice = { grantId: 'gc', holder: 'c', to: FRIEND, target: { kind: 'coda/thread@1', id: 'tc', operation: 'read', title: 'C 上的会话' } };
  let grant = onC();
  const handle = (target, op) => {
    if (op === 'revoke') { grant = onC({ state: 'revoked', revokedAt: 5, updatedAt: 5 }); throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' }); }
    if (op === 'lookup-request') return grant.state === 'revoked' ? { status: 'found', operation: 'revoke', outcome: { result: grant } } : { status: 'not-found' };
    return op === 'list' ? { grants: target.id === 'c' ? [grant] : [] } : { status: 'not-found' };
  };
  const share = { 'sessions.list': (msg, machine) => ({ granted: [], received: [], announced: machine === 'b' ? [notice] : [] }) };
  const { page, log } = await open(t, { machines: [B, BARE_C], offline, share, grants: handle });
  feed(log, 'b', { friends: [] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0], row = () => listRows(page, detail).find(one => one.textContent.includes('C 上的会话'));
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.equal(grant.state, 'revoked');
  const intact = () => {
    assert.ok(tiles(page)[0]?.textContent.includes('无好友连接'), page.text());
    assert.equal(detail.hidden, false);
    assert.equal(badgeOf(page, row()), '撤销待确认');
    kebabOf(page, row()).fire('click');
    assert.ok(menuItem(page, detail, '查回'), detail.textContent);
    page.dispatch('keydown', { key: 'Escape' });
  };
  offline.push('c');
  await page.intervals[0]();
  await flush();
  assert.ok(detail.textContent.includes('持有机离线'), 'C cannot be read now');
  intact();
  page.dispatch('keydown', { key: 'Escape' });
  tiles(page)[0].fire('click');
  await flush();
  intact();
  offline.length = 0;
  await page.intervals[0]();
  await flush();
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '查回').fire('click');
  await flush();
  assert.deepEqual(log.queries.filter(q => q.op === 'lookup-request').map(q => q.target.id), ['c']);
  assert.deepEqual(sentOf(log, 'sessions.unannounce').map(s => [s.machine, s.msg.grantId]), [['b', 'gc']]);
  assert.deepEqual(tiles(page), [], 'settled and nothing left: TA leaves the list');
  assert.equal(detail.hidden, true);
});

test('with another friend\'s detail open, holder C coming back online shows TA as 无好友连接 as soon as C\'s grant book is read, while gateway B\'s sessions.list of that round still hangs; C is read once', async t => {
  stubTimers(t);
  const offline = ['c'];
  let listsOnB = 0;
  const share = { 'sessions.list': (msg, machine) => (machine === 'b' && ++listsOnB > 1 ? deferred().promise : { granted: [], received: [], announced: [] }) };
  const grants = (target, op) => (op === 'list' ? { grants: target.id === 'c' ? [onC()] : [] } : { status: 'not-found' });
  const { page, log } = await open(t, { machines: [B, BARE_C], offline, share, grants });
  feed(log, 'b', { friends: [OTHER_PERSON] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  offline.length = 0;
  await page.intervals[0]();
  await flush();
  assert.equal(listsOnB, 2, 'B\'s sessions.list of this round is still on its way');
  assert.equal(listsOn(log, 'c'), 1);
  assert.ok(tiles(page).some(one => one.textContent.includes(identityTitle(FRIEND)) && one.textContent.includes('无好友连接')), page.text());
});

// ---- 统一填单收口：底栏左取消右主动作、在途锁住所有关闭路径、破坏性确认回车安全 ----
const headCloseOf = (page, scrim) => page.all(n => n.tag === 'button', page.all(n => cls(n) === 'dlg-head', scrim)[0])[0];
const shownIn = (page, node) => page.all(n => n.tag === 'button' && !n.hidden, node).map(n => n.textContent);

test('the grant form footer has 取消 on the left and the concrete action on the right; while the write is in flight the header 关闭, the backdrop, Escape, 取消 and an add-friend request cannot close or replace it, and a second click sends nothing', async t => {
  const gate = deferred();
  const { page, log, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => gate.promise } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  const actions = () => footOf(page, form).children.at(-1);
  assert.deepEqual(shownIn(page, actions()), ['取消', '授予']);
  assert.equal(headCloseOf(page, form).textContent, '关闭');
  buttonIn(page, actions(), '授予').fire('click');
  await flush();
  assert.equal(headCloseOf(page, form).disabled, true);
  assert.equal(buttonIn(page, actions(), '取消').disabled, true);
  headCloseOf(page, form).fire('click');
  buttonIn(page, actions(), '取消').fire('click');
  form.fire('click');
  page.dispatch('keydown', { key: 'Escape' });
  log.handlers.find(([type]) => type === 'context')[1]({ args: { add: true } });
  buttonIn(page, actions(), '正在提交…').fire('click');
  await flush();
  assert.equal(form.hidden, false, 'nothing closes the form while the grant is in flight');
  assert.equal(scrims(page)[1].hidden, true, 'the add-friend dialog does not replace it');
  assert.equal(sentOf(log, 'grants.grant').length, 1);
  gate.resolve({ grant: 'g9' });
  await flush();
  assert.equal(form.hidden, true, 'done closes the form');
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  assert.equal(scrims(page)[1].hidden, false, 'the add-friend request waited and opens now');
});

// 写结案不再忙不等于可以收掉表单：被拒回到的草稿与原因、待确认的状态与查回都还在上面，排着的添加好友等人关了表单才弹，只弹一次。
for (const [label, settle, check, leave] of [
  ['refused', ({ gate }) => gate.reject(refusedWith('forbidden', '好友已不在这台网关上')), ({ page, form }) => {
    assert.ok(form.textContent.includes('好友已不在这台网关上'), 'the reason stays');
    assert.ok(footOf(page, form).textContent.includes('书房的 Mac mini'), 'the picked resource stays');
    assert.equal(buttonIn(page, footOf(page, form), '授予').disabled, false, 'it can be sent again');
    const swaps = page.all(n => n.tag === 'button' && n.textContent === '更换', form);
    assert.ok(swaps.length && swaps.every(n => !n.disabled && !('disabled' in n.attrs)), 'and changed');
  }, '取消'],
  ['unknown', ({ timers }) => timers.fire(10_000), ({ page, form }) => {
    assert.ok(footOf(page, form).textContent.includes('结果待确认'), footOf(page, form).textContent);
    buttonIn(page, footOf(page, form), '查回').fire('click');
  }, '关闭']]) {
  test(`an add-friend request arriving while a grant is in flight waits (${label}): after the write settles a redraw does not close or replace the form, and closing it opens the add-friend dialog once`, async t => {
    const gate = deferred(), timers = label === 'unknown' ? stubTimers(t) : null;
    const { page, log, form, detail } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => gate.promise, 'grants.lookup': () => ({ status: 'pending' }) } });
    const invite = scrims(page)[1], context = log.handlers.find(([type]) => type === 'context')[1];
    pickIn(page, form, '书房的 Mac mini').fire('click');
    buttonIn(page, footOf(page, form), '授予').fire('click');
    await flush();
    context({ args: { add: true } });
    await flush();
    settle({ gate, timers });
    await flush();
    feed(log, 'b', { friends: [PERSON('n2')] });
    feed(log, 'a', { friends: [PERSON('n1')] });
    await flush();
    assert.deepEqual(scrims(page).filter(n => !n.hidden), [detail, form], 'the form stays on the friend\'s detail');
    check({ page, form });
    await flush();
    const [sent] = sentOf(log, 'grants.grant');
    assert.deepEqual(sentOf(log, 'grants.grant').map(s => [s.machine, s.msg.target]), [[sent.machine, sent.msg.target]], 'one write, to its own target');
    if (label === 'unknown') assert.deepEqual(sentOf(log, 'grants.lookup').map(s => s.msg.requestId), [sent.msg.requestId], '查回 asks for the original request');
    buttonIn(page, footOf(page, form), leave).fire('click');
    await flush();
    assert.deepEqual(scrims(page).filter(n => !n.hidden), [invite], 'opened once the form is closed, not stuck on the detail');
    headCloseOf(page, invite).fire('click');
    feed(log, 'b', { friends: [PERSON('n2')] });
    await flush();
    assert.deepEqual(scrims(page).filter(n => !n.hidden), [], 'and not again');
    assert.equal(sentOf(log, 'grants.grant').length, 1);
  });
}

async function startRemoval(t, share) {
  const removal = deferred(), status = { friends: [PERSON('n1')] };
  const { page, log } = await open(t, { call: () => removal.promise, share });
  feed(log, 'a', status);
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const [detail, invite, form] = scrims(page);
  const opened = t.mock.method(invite.children[0], 'focus');
  buttonIn(page, detail, '移除好友…').fire('click');
  buttonIn(page, detail, '移除好友').fire('click');
  assert.ok(detail.textContent.includes('正在移除…'));
  return { page, log, detail, invite, form, opened, removal, status };
}

for (const [heading, resource, field, value, action, operation] of [
  ['授予', '新 Agent', '展示名', '新草稿', '借出', 'agents.grant'],
  ['修改范围', '书房的 Mac mini', '第 1 行的路径', '/new', '保存范围', 'grants.restrict'],
  ['修改展示名', 'Claude 主力', '展示名', '新名称', '保存', 'agents.edit'],
]) {
  for (const order of ['refused with queued add', 'reply first', 'directory first']) test(`removal handoff: ${order} keeps an unsubmitted ${heading} draft`, async t => {
    const { page, log, detail, invite, form, opened, removal, status } = await startRemoval(t, {
      'agents.targets': () => [{ id: '00000000-0000-4000-8000-010000000008', title: '新 Agent', holder: 'a' }],
      'agents.list': () => ({ grants: [lentRow()] }),
      'grants.targets': () => TARGETS,
      'grants.list': () => ({ grants: [execOut('g1', { restrict: { dirs: [{ path: '/old', access: 'rw' }] } })] }),
    });
    const refused = order === 'refused with queued add';
    if (refused) log.handlers.find(([type]) => type === 'context')[1]({ args: { add: true, tab: 'accept' } });
    if (heading === '授予') {
      buttonIn(page, detail, '授予…').fire('click');
      await flush();
      pickIn(page, form, resource).fire('click');
    } else await editFrom(page, detail, resource, `${heading}…`);
    type(inputIn(page, form, field), value);
    const check = unavailable => {
      assert.deepEqual([detail.hidden, detail.inert, form.hidden, invite.hidden], [false, true, false, true]);
      assert.equal(headingOf(page, form), heading);
      const chips = page.all(n => cls(n) === 'chip-line', form);
      assert.ok(chips[0].textContent.includes(identityTitle(FRIEND)));
      assert.ok(chips[1].textContent.includes(resource) && chips[1].textContent.includes('持有机 A'), chips[1].textContent);
      assert.equal(inputIn(page, form, field).value, value);
      const submit = buttonIn(page, footOf(page, form), action);
      assert.equal(submit.disabled, unavailable);
      if (unavailable) submit.fire('click'); // 假 DOM 能硬发，提交处也须拦住。
    };
    check(false);
    const reply = () => removal.resolve({}), directory = () => feed(log, 'a', { friends: [] });
    const steps = refused ? [() => removal.reject(refusedWith('forbidden', '拒绝移除')), () => feed(log, 'a', status)]
      : order === 'reply first' ? [reply, directory] : [directory, reply];
    for (const deliver of steps) {
      deliver();
      await flush();
      check(!refused);
    }
    buttonIn(page, footOf(page, form), '取消').fire('click');
    await flush();
    assert.deepEqual(scrims(page).filter(n => !n.hidden), refused ? [invite] : []);
    if (refused) {
      assert.equal(cls(buttonIn(page, invite, '接受邀请')), 'on');
      headCloseOf(page, invite).fire('click');
      feed(log, 'a', status);
      await flush();
      assert.equal(invite.hidden, true, 'the queued add opens only once');
    }
    assert.equal(opened.mock.callCount(), refused ? 1 : 0);
    assert.deepEqual(callsOf(log, 'remove'), [[{ node: 'n1' }, 'a']]);
    assert.equal(sentOf(log, operation).length, 0);
  });
}

test('removal handoff: an existing draft keeps the underlying removal inert and a queued add waits for cancel', async t => {
  const { page, log, form, detail } = await openForm(t, { share: { 'agents.targets': () => CLAUDE_TARGET({ holder: 'a' }) } });
  pickIn(page, form, 'Claude').fire('click');
  type(inputIn(page, form, '展示名'), '旧草稿');
  log.handlers.find(([type]) => type === 'context')[1]({ args: { add: true } });
  feed(log, 'a', { friends: [PERSON('n1')] });
  await flush();
  assert.deepEqual([detail.inert, form.hidden, scrims(page)[1].hidden], [true, false, true]);
  assert.equal(inputIn(page, form, '展示名').value, '旧草稿');
  assert.deepEqual(callsOf(log, 'remove'), []);
  assert.equal(sentOf(log, 'agents.grant').length, 0);
  buttonIn(page, footOf(page, form), '取消').fire('click');
  await flush();
  assert.deepEqual(scrims(page).filter(n => !n.hidden), [scrims(page)[1]]);
});

// 只有 A 直连好友。A 可转发，B 自己列出持有的授权时，详情优先用 B 管理。
for (const entrance of ['b', 'a']) test(`Agent rename via ${entrance} with only A connected: save and look up once on the selected route`, async t => {
  const timers = stubTimers(t);
  const grant = lentRow({ holder: 'b', idempotentRequests: true });
  const { page, log, detail } = await openPerson(t, { share: {
    'agents.list': byMachine({ a: { grants: [grant] }, b: { grants: entrance === 'b' ? [grant] : [] } }),
    'agents.edit': () => deferred().promise,
    'agents.lookup': () => ({ status: 'found', operation: 'agents.edit', outcome: { ...grant, label: '新名称' } }),
  } });
  feed(log, 'b', { friends: [] });
  await flush();
  const form = await editFrom(page, detail, 'Claude 主力', '修改展示名…');
  type(inputIn(page, form, '展示名'), '新名称');
  const foot = footOf(page, form), save = buttonIn(page, foot, '保存');
  assert.equal(save.disabled, false, foot.textContent);
  save.fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  assert.ok(foot.textContent.includes('结果待确认'), foot.textContent);
  const requestId = sentOf(log, 'agents.edit')[0].msg.requestId;
  assert.ok(requestId);
  feed(log, 'a', { friends: [] });
  await flush();
  buttonIn(page, foot, '查回').fire('click');
  await flush();
  assert.equal(form.hidden, true);
  timers.fire(3000);
  await flush();
  const calls = log.sent.filter(s => ['agents.edit', 'agents.lookup'].includes(s.msg.type));
  assert.deepEqual(calls.map(({ machine, msg: { rid, ...msg } }) => [machine, msg]), [
    [entrance, { type: 'agents.edit', agent: AG, holder: 'b', grant: 'l1', label: '新名称', requestId }],
    [entrance, { type: 'agents.lookup', holder: 'b', requestId }],
  ]);
});

async function renameBeforeHolderList(t) {
  const grant = lentRow({ holder: 'b', idempotentRequests: true });
  const holder = deferred(), edit = deferred();
  const lists = { a: { grants: [grant] }, b: () => holder.promise };
  const { page, log } = await open(t, { machines: [A, B], share: {
    'agents.list': byMachine(lists), 'agents.edit': () => edit.promise,
  } });
  feed(log, 'a', { friends: [PERSON('n1')] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0];
  const form = await editFrom(page, detail, 'Claude 主力', '修改展示名…');
  type(inputIn(page, form, '展示名'), '新名称');
  const save = buttonIn(page, footOf(page, form), '保存');
  assert.equal(save.disabled, false);
  holder.resolve({ grants: [{ ...grant, label: '持有机名称' }] });
  await flush();
  const rows = listRows(page, detail);
  assert.equal(rows.length, 1);
  assert.ok(rows[0].textContent.includes('持有机名称'));
  assert.equal(inputIn(page, form, '展示名').value, '新名称');
  assert.deepEqual(sentOf(log, 'agents.list').map(s => s.machine).sort(), ['a', 'b']);
  assert.equal(sentOf(log, 'agents.edit').length, 0);
  assert.equal(save.disabled, false);
  return { page, log, form, save, lists, grant, edit };
}

test('Agent rename via A stays editable when B wins the list and saves once through A', async t => {
  const { log, form, save, grant, edit } = await renameBeforeHolderList(t);
  save.fire('click');
  save.fire('click');
  await flush();
  const calls = sentOf(log, 'agents.edit');
  assert.equal(calls.length, 1);
  const { machine, msg: { rid, requestId, ...msg } } = calls[0];
  assert.ok(requestId);
  assert.equal(machine, 'a');
  assert.deepEqual(msg, { type: 'agents.edit', agent: AG, holder: 'b', grant: 'l1', label: '新名称' });
  assert.equal(sentOf(log, 'agents.list').length, 2);
  edit.resolve({ ...grant, label: '新名称' });
  await flush();
  assert.equal(form.hidden, true);
  assert.equal(sentOf(log, 'agents.edit').length, 1);
});

for (const [change, list] of [
  ['read failed', () => { throw new Error('入口不可用'); }],
  ['missing grant', () => []],
  ['different friend', grant => [{ ...grant, subject: { kind: 'rootAuthor', key: OTHER } }]],
  ['different holder', grant => [{ ...grant, holder: 'a' }]],
  ['different Agent', grant => [{ ...grant, agent: 'another' }]],
  ['different grant', grant => [{ ...grant, grant: 'l2' }]],
  ['revoked', grant => [{ ...grant, status: 'revoked' }]],
]) test(`Agent rename cannot use B's matching grant after A changes: ${change}`, async t => {
  const { page, log, form, save, lists, grant } = await renameBeforeHolderList(t);
  lists.a = () => ({ grants: list(grant) });
  page.intervals[1]();
  await flush();
  assert.equal(save.disabled, true);
  save.fire('click');
  await flush();
  assert.equal(form.hidden, false);
  assert.equal(inputIn(page, form, '展示名').value, '新名称');
  assert.equal(sentOf(log, 'agents.edit').length, 0);
});

for (const change of ['direct channel lost', 'friend removed', 'entrance replaced', 'grant revoked', 'agent replaced']) {
  test(`Agent rename keeps the draft and refuses a stale save: ${change}`, async t => {
    const direct = change === 'direct channel lost';
    const grant = lentRow({ holder: direct ? 'a' : 'b' });
    const lists = { a: { grants: [grant] }, b: { grants: direct ? [] : [grant] } };
    const { page, log, detail } = await openPerson(t, { share: { 'agents.list': byMachine(lists) } });
    if (!direct) feed(log, 'b', { friends: [] });
    await flush();
    const form = await editFrom(page, detail, 'Claude 主力', '修改展示名…');
    type(inputIn(page, form, '展示名'), '新名称');
    const save = buttonIn(page, footOf(page, form), '保存');
    assert.equal(save.disabled, false);
    if (direct || change === 'friend removed') feed(log, 'a', { friends: [] });
    if (change === 'entrance replaced') lists.b.grants = [];
    if (change === 'grant revoked') lists.b.grants = [{ ...grant, status: 'revoked' }];
    if (change === 'agent replaced') lists.b.grants = [{ ...grant, agent: 'another' }];
    page.intervals[1]();
    await flush();
    assert.equal(save.disabled, true);
    save.fire('click');
    await flush();
    assert.equal(form.hidden, false);
    assert.equal(inputIn(page, form, '展示名').value, '新名称');
    assert.equal(sentOf(log, 'agents.edit').length, 0);
  });
}

test('removal handoff: a scope edit cannot follow a removed gateway to another connection', async t => {
  const removal = deferred();
  const { page, log, detail } = await openPerson(t, { call: () => removal.promise, share: {
    'grants.list': byMachine({ a: { grants: [execOut('g1')] }, b: { grants: [] } }),
  } });
  buttonIn(page, channelsIn(page, detail)[0], '移除…').fire('click');
  buttonIn(page, detail, '移除这条连接').fire('click');
  const form = await editFrom(page, detail, '书房的 Mac mini', '修改范围…');
  const save = buttonIn(page, footOf(page, form), '保存范围');
  assert.equal(save.disabled, false);
  removal.resolve({});
  await flush();
  assert.equal(save.disabled, true);
  feed(log, 'a', { friends: [] });
  await flush();
  assert.ok(!form.hidden && form.textContent.includes('原授权网关当前不可用'));
  save.fire('click');
  assert.deepEqual(callsOf(log, 'remove'), [[{ node: 'n1' }, 'a']]);
  assert.equal(sentOf(log, 'grants.restrict').length, 0);
  buttonIn(page, footOf(page, form), '取消').fire('click');
  await flush();
  assert.equal(detail.hidden, false, 'B remains connected');
});

for (const submit of [false, true]) test(`removal handoff: queued add after ${submit ? 'parallel refusals' : 'success without a draft'}`, async t => {
  const grant = deferred();
  const { page, log, detail, invite, form, opened, removal } = await startRemoval(t, {
    'grants.targets': () => TARGETS, 'grants.grant': () => grant.promise,
  });
  log.handlers.find(([type]) => type === 'context')[1]({ args: { add: true } });
  if (submit) {
    await grantFrom(page, detail, '书房的 Mac mini', '授予');
    await flush();
    assert.equal(sentOf(log, 'grants.grant').length, 1, 'grant sent before removal settled');
    grant.reject(refusedWith('forbidden', '拒绝授予'));
    await flush();
    removal.reject(refusedWith('forbidden', '拒绝移除'));
    await flush();
    assert.equal(opened.mock.callCount(), 0);
    assert.ok(!form.hidden && form.textContent.includes('拒绝授予') && form.textContent.includes('书房的 Mac mini'));
    buttonIn(page, footOf(page, form), '取消').fire('click');
  } else removal.resolve({});
  await flush();
  assert.deepEqual(scrims(page).filter(n => !n.hidden), [invite]);
  headCloseOf(page, invite).fire('click');
  feed(log, 'a', { friends: submit ? [PERSON('n1')] : [] });
  await flush();
  assert.equal(opened.mock.callCount(), 1);
  assert.deepEqual(callsOf(log, 'remove'), [[{ node: 'n1' }, 'a']]);
  assert.deepEqual(sentOf(log, 'grants.grant').map(s => [s.machine, s.msg.friend, s.msg.target.id]), submit ? [['a', FRIEND, 'rx-1']] : []);
});

// 好友在各台的连接都没了（目录刷新）：自动收起详情不连带收掉上面那张被拒或待确认的授予表单；人关了表单才按最新记录收起详情，排着的添加好友只弹一次。
// 「授予对象」一节仍写着原来那位、只说原选定的对象当前不可用（不断言 TA 在各台都没了）：不凭旧信息提交、不自动换人；被拒的可经对象选择器改选，待确认的锁着。
const whoOf = (page, form) => page.all(n => cls(n) === 'form-sec', form)[0];
const off = n => n.disabled === true || 'disabled' in n.attrs;
const staleWho = (page, form) => {
  const who = whoOf(page, form);
  assert.ok(who.textContent.includes('授予对象') && who.textContent.includes(identityTitle(FRIEND)) && who.textContent.includes('原选定的授权对象当前不可用'), who.textContent);
  assert.ok(!who.textContent.includes('不在任何一台'), 'no claim that TA is gone everywhere');
  assert.equal(buttonIn(page, footOf(page, form), '授予').disabled, true, 'the gone friend cannot be granted to');
  return who;
};
for (const [label, settle, check, leave] of [
  ['refused', ({ gate }) => gate.reject(refusedWith('forbidden', '好友已不在这台网关上')), ({ page, form }) => {
    assert.ok(form.textContent.includes('好友已不在这台网关上'), 'the reason stays');
    assert.ok(footOf(page, form).textContent.includes('书房的 Mac mini'), 'the picked resource stays');
    const swap = buttonIn(page, staleWho(page, form), '更换');
    assert.ok(swap && !off(swap) && !off(buttonIn(page, footOf(page, form), '取消')), 'the draft can still be changed or cancelled');
    swap.fire('click');
    assert.ok(whoOf(page, form).textContent.includes('还没有已互认的好友'), 'nobody else to pick');
  }, '取消'],
  ['unknown', ({ timers }) => timers.fire(10_000), ({ page, form }) => {
    assert.ok(footOf(page, form).textContent.includes('结果待确认'), footOf(page, form).textContent);
    assert.ok(off(buttonIn(page, staleWho(page, form), '更换')), 'locked while the result is unknown');
    buttonIn(page, footOf(page, form), '查回').fire('click');
  }, '关闭']]) {
  for (const first of ['reply', 'directory']) test(`removing the last connection keeps the grant form open (${label}, ${first} first)`, async t => {
    const removal = deferred(), gate = deferred(), timers = label === 'unknown' ? stubTimers(t) : null;
    const { page, log } = await open(t, { call: () => removal.promise,
      share: { 'grants.targets': () => TARGETS, 'grants.grant': () => gate.promise, 'grants.lookup': () => ({ status: 'pending' }) } });
    feed(log, 'a', { friends: [PERSON('n1')] });
    await flush();
    tiles(page)[0].fire('click');
    await flush();
    const detail = scrims(page)[0], form = formOf(page);
    buttonIn(page, detail, '移除好友…').fire('click');
    buttonIn(page, detail, '移除好友').fire('click');
    assert.ok(detail.textContent.includes('正在移除…'));
    buttonIn(page, detail, '授予…').fire('click');
    await flush();
    pickIn(page, form, '书房的 Mac mini').fire('click');
    buttonIn(page, footOf(page, form), '授予').fire('click');
    await flush();
    settle({ gate, timers });
    await flush();
    assert.ok(form.textContent.includes(label === 'unknown' ? '结果待确认' : '好友已不在这台网关上'));

    const reply = () => removal.resolve({}), directory = () => feed(log, 'a', { friends: [] });
    for (const deliver of first === 'reply' ? [reply, directory] : [directory, reply]) {
      deliver();
      await flush();
      assert.equal(form.hidden, false, 'the submitted form stays open');
      assert.equal(detail.hidden, false);
    }
    assert.equal(tiles(page).length, 0);
    assert.equal(sentOf(log, 'grants.lookup').length, 0);
    check({ page, form });
    await flush();
    buttonIn(page, footOf(page, form), leave).fire('click');
    await flush();
    assert.deepEqual(scrims(page).filter(n => !n.hidden), []);
    assert.deepEqual(callsOf(log, 'remove'), [[{ node: 'n1' }, 'a']]);
    const grants = sentOf(log, 'grants.grant');
    assert.deepEqual(grants.map(s => [s.machine, s.msg.friend, s.msg.target.id]), [['a', FRIEND, 'rx-1']]);
    assert.ok(grants[0].msg.requestId);
    assert.deepEqual(sentOf(log, 'grants.lookup').map(s => [s.machine, s.msg.requestId]), label === 'unknown' ? [['a', grants[0].msg.requestId]] : []);
  });

  test(`a grant form left ${label} keeps its place when the friend's connections on every machine are gone: the stale detail closes only after the form, then the queued add-friend opens once`, async t => {
    const gate = deferred(), timers = label === 'unknown' ? stubTimers(t) : null;
    const { page, log, form, detail } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => gate.promise, 'grants.lookup': () => ({ status: 'pending' }) } });
    const invite = scrims(page)[1];
    pickIn(page, form, '书房的 Mac mini').fire('click');
    buttonIn(page, footOf(page, form), '授予').fire('click');
    await flush();
    log.handlers.find(([type]) => type === 'context')[1]({ args: { add: true } });
    await flush();
    settle({ gate, timers });
    await flush();
    feed(log, 'a', { friends: [] });
    feed(log, 'b', { friends: [] });
    await flush();
    assert.deepEqual(tiles(page), [], 'the friend is gone from the list');
    assert.deepEqual(scrims(page).filter(n => !n.hidden), [detail, form], 'neither the form nor the detail under it is closed');
    check({ page, form });
    await flush();
    const [sent] = sentOf(log, 'grants.grant');
    assert.equal(sentOf(log, 'grants.grant').length, 1, 'nothing more is written');
    if (label === 'unknown') assert.deepEqual(sentOf(log, 'grants.lookup').map(s => s.msg.requestId), [sent.msg.requestId], '查回 asks for the original request');
    buttonIn(page, footOf(page, form), leave).fire('click');
    await flush();
    assert.deepEqual(scrims(page).filter(n => !n.hidden), [invite], 'the stale detail closed with the form; the add-friend opens');
    headCloseOf(page, invite).fire('click');
    feed(log, 'a', { friends: [] });
    await flush();
    assert.deepEqual(scrims(page).filter(n => !n.hidden), [], 'and not again');
    assert.equal(sentOf(log, 'grants.grant').length, 1);
  });
}

test('a refused grant whose friend is gone everywhere names that friend as unavailable while another bound friend remains: no grant to either until the user explicitly picks the other one, and neither the refresh nor the pick writes', async t => {
  const { page, log, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => { throw refusedWith('forbidden', '好友已不在这台网关上'); } } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  feed(log, 'a', { friends: [] });
  feed(log, 'b', { friends: [OTHER_PERSON] });
  await flush();
  assert.equal(form.hidden, false);
  assert.ok(!whoOf(page, form).textContent.includes(identityTitle(OTHER)), 'not swapped for the remaining friend');
  buttonIn(page, staleWho(page, form), '更换').fire('click');
  const choice = page.all(n => n.tag === 'button' && n.attrs.role === 'radio' && n.textContent.includes(identityTitle(OTHER)), whoOf(page, form))[0];
  assert.ok(choice && !off(choice), 'the remaining friend can be picked');
  choice.fire('click');
  await flush();
  const who = whoOf(page, form);
  assert.ok(who.textContent.includes(identityTitle(OTHER)) && !who.textContent.includes(identityTitle(FRIEND)) && !who.textContent.includes('当前不可用'), who.textContent);
  feed(log, 'b', { friends: [OTHER_PERSON] });
  await flush();
  assert.equal(sentOf(log, 'grants.grant').length, 1, 'neither the refresh nor the pick sends a grant');
});

test('a refused grant whose person entry is gone while B keeps a bound machine-only connection of the same author: the old choice is unavailable but not called gone everywhere, cannot be sent, and B\'s entry is only taken when picked explicitly', async t => {
  const { page, log, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => { throw refusedWith('forbidden', '好友已不在这台网关上'); } } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  feed(log, 'a', { friends: [] });
  feed(log, 'b', { friends: [{ node: 'n2', author: FRIEND, bound: true }] });
  await flush();
  assert.ok(tiles(page).some(tile => tile.textContent.includes('仅 B')), 'B still has a machine-only friend of the same author');
  assert.ok(!whoOf(page, form).textContent.includes('仅在 B'), 'not matched to B\'s entry by itself');
  buttonIn(page, staleWho(page, form), '更换').fire('click');
  const choices = page.all(n => n.tag === 'button' && n.attrs.role === 'radio', whoOf(page, form));
  assert.deepEqual(choices.map(n => n.attrs['aria-checked']), ['false'], 'B\'s entry is offered, not preselected');
  assert.ok(choices[0].textContent.includes('仅在 B') && !off(choices[0]));
  feed(log, 'b', { friends: [{ node: 'n2', author: FRIEND, bound: true }] });
  await flush();
  assert.equal(sentOf(log, 'grants.grant').length, 1, 'the refresh sends nothing');
  page.all(n => n.tag === 'button' && n.attrs.role === 'radio', whoOf(page, form))[0].fire('click');
  await flush();
  const who = whoOf(page, form);
  assert.ok(who.textContent.includes('单机好友 · 仅在 B') && !who.textContent.includes('当前不可用'), who.textContent);
  assert.equal(sentOf(log, 'grants.grant').length, 1, 'the pick sends nothing');
});

test('with nothing queued, cancelling a refused grant form whose friend is gone everywhere closes the stale detail under it too', async t => {
  const { page, log, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => { throw refusedWith('forbidden', '好友已不在这台网关上'); } } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  feed(log, 'a', { friends: [] });
  feed(log, 'b', { friends: [] });
  await flush();
  assert.equal(form.hidden, false);
  buttonIn(page, footOf(page, form), '取消').fire('click');
  await flush();
  assert.deepEqual(scrims(page).filter(n => !n.hidden), [], 'the detail follows the latest records once the form is gone');
});

test('a grant form whose result is unknown calls its way out 关闭, not 取消', async t => {
  const timers = stubTimers(t);
  const { page, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => deferred().promise, 'grants.lookup': () => ({ status: 'pending' }) } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  const actions = footOf(page, form).children.at(-1);
  assert.ok(footOf(page, form).textContent.includes('结果待确认'));
  assert.deepEqual(shownIn(page, actions), ['关闭', '授予']);
  buttonIn(page, actions, '关闭').fire('click');
  assert.equal(form.hidden, true);
});

test('the accept footer has 取消 on the left and 接受邀请 on the right; while accepting, the header 关闭, the backdrop, Escape, 取消 and the 邀请对方 tab are all held; the result is left by 关闭', async t => {
  const gate = deferred();
  const { page, invite, form } = await openAccept(t, { call: input => (input.control ? gate.promise : {}) });
  const foot = page.all(n => cls(n) === 'dlg-foot', invite)[0];
  assert.deepEqual(shownIn(page, foot), ['取消']);
  pasteInvite(form, inviteCode());
  assert.deepEqual(shownIn(page, foot), ['取消', '接受邀请']);
  form.submit.fire('click');
  await flush();
  assert.equal(headCloseOf(page, invite).disabled, true);
  headCloseOf(page, invite).fire('click');
  buttonIn(page, foot, '取消').fire('click');
  invite.fire('click');
  page.dispatch('keydown', { key: 'Escape' });
  buttonIn(page, invite, '邀请对方').fire('click');
  assert.equal(invite.hidden, false, 'nothing closes it while accepting');
  assert.equal(form.paste.parentNode.hidden, false, 'and it stays on 接受邀请');
  gate.resolve({ node: 'n9' });
  await flush();
  assert.ok(form.card.textContent.includes('已成为好友'));
  assert.deepEqual(shownIn(page, foot), ['关闭']);
  assert.equal(headCloseOf(page, invite).disabled, false);
  buttonIn(page, foot, '关闭').fire('click');
  assert.equal(invite.hidden, true);
});

const claimCode = 'coda-packet-v1:clock.signature', deadline = Date.UTC(2030, 0, 1);
const claimPreview = { issuerRoot: FRIEND, packetId: 'p1', agentName: 'Claude', perShareMicroUsd: 330_000, shares: 3, expiresAt: deadline, friend: true };
async function openClaimPage(t, claim, { machines = [A, B, C], preview = () => claimPreview } = {}) {
  const { page, log } = await open(t, { machines, share: {
    'packets.preview': preview,
    'packets.claim': claim,
  } });
  const receipts = [];
  window.coda.completePacketClaim = async receipt => { receipts.push(receipt); };
  if (machines.includes(B)) feed(log, 'b', {}, ME2);
  const [, context] = log.handlers.find(([type]) => type === 'context');
  const dialog = scrims(page).at(-1), foot = footOf(page, dialog);
  const body = page.all(n => cls(n) === 'dlg-body', dialog)[0];
  return {
    page, dialog, log, receipts, buttons: () => shownIn(page, foot), button: label => buttonIn(page, foot, label),
    previewButton: () => buttonIn(page, body, '重新预览'), bodyButtons: () => shownIn(page, body),
    radio: index => page.all(n => n.attrs.name === 'claim-target', dialog)[index],
    redraw: () => feed(log, 'a', {}),
    async show(requestId, code = claimCode) {
      context({ args: { claimPacket: { requestId, code } } });
      await flush();
      assert.equal(dialog.hidden, false);
    },
  };
}

test('claim receipt: retrying a failed close keeps the claim unresolved and locked to the original identity', async t => {
  const view = await openClaimPage(t, msg => {
    if (msg.code === claimCode) throw new Error('模块没有回应');
    throw Object.assign(new Error('红包已过期'), { effects: 'none' });
  }, {
    machines: [A, B],
    preview: msg => msg.code === claimCode ? claimPreview : { ...claimPreview, packetId: 'p2' },
  });
  const { page, dialog, log, receipts } = view;
  window.coda.completePacketClaim = async receipt => {
    receipts.push(receipt);
    if (receipts.length <= 2 || receipt.requestId === 'other') throw new Error(`保存失败 ${receipts.length}`);
  };
  await view.show('first');
  view.radio(0).fire('change');
  await flush();
  view.button('领取').click();
  await flush();
  assert.match(dialog.textContent, /模块没有回应.*领取结果待核对/);
  assert.equal(view.radio(1).attrs.disabled, '');
  assert.deepEqual(receipts, []);
  const checkRequests = reads => {
    assert.equal(sentOf(log, 'packets.preview').length, reads);
    assert.deepEqual(sentOf(log, 'packets.claim').map(({ machine, msg }) => [machine, msg.expectedRoot, msg.code]), [['a', AUTHOR, claimCode]]);
  };
  checkRequests(2);
  headCloseOf(page, dialog).click();
  for (const attempt of [1, 2]) {
    await flush();
    assert.equal(dialog.hidden, false);
    assert.match(dialog.textContent, /领取结果待核对.*尚未通知客户端.*「重试」只补送客户端回执/);
    assert.ok(dialog.textContent.includes(`保存失败 ${attempt}`));
    assert.doesNotMatch(dialog.textContent, /已取消领取|已领到|已确认领取|退回/);
    assert.deepEqual(view.bodyButtons(), ['重试']);
    assert.deepEqual(view.buttons(), ['关闭']);
    assert.deepEqual(receipts, Array(attempt).fill({ requestId: 'first', outcome: 'cancelled' }));
    checkRequests(2);
    buttonIn(page, dialog, '重试').click();
  }
  await flush();
  assert.equal(dialog.hidden, true);
  assert.deepEqual(receipts, Array(3).fill({ requestId: 'first', outcome: 'cancelled' }));
  checkRequests(2);

  await view.show('again');
  assert.equal(view.radio(1).attrs.disabled, '');
  view.radio(1).fire('change');
  await flush();
  checkRequests(3);
  view.radio(0).fire('change');
  await flush();
  assert.match(dialog.textContent, /领取结果待核对/);
  assert.deepEqual(view.buttons(), ['取消', '按原身份重试领取']);
  checkRequests(4);
  headCloseOf(page, dialog).click();
  await flush();
  assert.deepEqual(receipts.at(-1), { requestId: 'again', outcome: 'cancelled' });

  await view.show('other', 'coda-packet-v1:other.signature');
  view.radio(1).fire('change');
  await flush();
  view.button('领取').click();
  await flush();
  assert.match(dialog.textContent, /没有领到.*红包已过期/);
  headCloseOf(page, dialog).click();
  await flush();
  assert.match(dialog.textContent, /已取消领取，但没能告诉客户端：保存失败 5/);
  assert.doesNotMatch(dialog.textContent, /待核对/);
  assert.deepEqual(receipts.at(-1), { requestId: 'other', outcome: 'cancelled' });
});

// 假 DOM 不做布局。逐次查当前正文和底栏的控件及桥调用，同坐标命中由浏览器实点验收。
for (const action of ['取消', '领取']) {
  test(`claim preview: first failure keeps read-only retry separate from ${action}`, async t => {
    const pending = action === '取消' ? deferred() : null;
    let reads = 0;
    const view = await openClaimPage(t, () => ({ status: 'active' }), {
      machines: [A],
      preview() {
        if (++reads === 1) throw new Error('暂时读不到');
        return reads === 2 && pending ? pending.promise : claimPreview;
      },
    });
    const checkRead = (count, state, body, foot) => {
      assert.equal(view.dialog.hidden, false);
      assert.match(view.dialog.textContent, state);
      assert.deepEqual(view.buttons(), foot);
      assert.deepEqual(view.bodyButtons(), body);
      assert.equal(sentOf(view.log, 'packets.preview').length, count);
      assert.equal(sentOf(view.log, 'packets.claim').length, 0);
      assert.deepEqual(view.receipts, []);
    };
    await view.show('first');
    checkRead(1, /暂时读不到/, ['重新预览'], ['取消']);
    view.previewButton().click();
    await flush();
    if (pending) {
      checkRead(2, /正在核对红包/, [], ['取消']);
      pending.reject(new Error('仍然读不到'));
      await flush();
      checkRead(2, /仍然读不到/, ['重新预览'], ['取消']);
      view.previewButton().click();
      await flush();
    }
    checkRead(pending ? 3 : 2, /Claude/, [], ['取消', '领取']);
    view.button(action).click();
    await flush();
    assert.deepEqual(sentOf(view.log, 'packets.claim').map(({ machine, msg }) => [machine, msg.expectedRoot, msg.code]),
      action === '领取' ? [['a', AUTHOR, claimCode]] : []);
    assert.deepEqual(view.receipts, [{ requestId: 'first', outcome: action === '领取' ? 'claimed' : 'cancelled' }]);
    if (action === '领取') assert.deepEqual(view.buttons(), ['关闭']);
    else assert.equal(view.dialog.hidden, true);
  });
}

for (const mode of ['modified', 'rebuilt', 'single', 'late']) {
  test(`claim identity: ${mode} requires a fresh preview and confirmation after a root change`, async t => {
    const single = mode === 'single', late = deferred(), previews = [], requests = [];
    const view = await openClaimPage(t, (msg, machine) => {
      requests.push([machine, msg.expectedRoot]);
      return { status: 'active' };
    }, {
      machines: single ? [A] : [A, B],
      preview(_, machine) {
        previews.push(machine);
        return mode === 'late' && previews.length === 2 ? late.promise : claimPreview;
      },
    });
    await view.show(mode);
    const oldRadio = view.radio(0);
    if (!single) oldRadio.fire('change');
    await flush();
    const old = view.button('领取');
    if (mode !== 'late') assert.equal(old.attrs.disabled, undefined);
    if (mode === 'rebuilt') {
      view.log.watches[0].cb({ type: 'DELETED', entry: entry.entry });
      view.log.watches[0].cb({ type: 'ADDED', entry: { ...entry.entry, spec: { author: ME2 } } });
    } else feed(view.log, 'a', {}, ME2);
    late.resolve(claimPreview);
    await flush();
    old?.fire('click');
    if (mode === 'late') view.button('领取')?.fire('click');
    await flush();
    assert.deepEqual(requests, []);
    assert.deepEqual(view.receipts, []);
    assert.match(view.dialog.textContent, /身份.*重新预览/);
    assert.ok((single ? view.dialog : view.radio(0).parentNode).textContent.includes(identityTitle(ME2)));
    oldRadio?.fire('change');
    await flush();
    assert.deepEqual(previews, single ? ['a'] : ['a', 'a']);
    if (single) view.previewButton().fire('click');
    else view.radio(0).fire('change');
    await flush();
    assert.deepEqual(previews, single ? ['a', 'a'] : ['a', 'a', 'a']);
    old?.fire('click');
    await flush();
    assert.deepEqual(requests, []);
    assert.deepEqual(view.receipts, []);
    assert.ok((single ? view.dialog : view.radio(0).parentNode).textContent.includes(identityTitle(ME2)));
    view.button('领取').fire('click');
    await flush();
    assert.deepEqual(requests, [['a', ME2]]);
    assert.deepEqual(view.receipts, [{ requestId: mode, outcome: 'claimed' }]);
  });
}

test('claim identity: same root refresh keeps confirmation, changes during and after submission preserve the result', async t => {
  const pending = deferred(), requests = [];
  const view = await openClaimPage(t, (msg, machine) => {
    requests.push([machine, msg.expectedRoot]);
    return pending.promise;
  });
  await view.show('busy');
  view.radio(0).fire('change');
  await flush();
  const confirm = view.button('领取');
  view.redraw();
  confirm.fire('click');
  await flush();
  feed(view.log, 'a', {}, ME2);
  assert.deepEqual(view.buttons(), ['取消', '正在领取…']);
  assert.deepEqual(view.receipts, []);
  pending.resolve({ status: 'active' });
  await flush();
  view.redraw();
  confirm.fire('click');
  await flush();
  assert.deepEqual(view.buttons(), ['关闭']);
  assert.match(view.dialog.textContent, /已领到「A」/);
  assert.deepEqual(requests, [['a', AUTHOR]]);
  assert.deepEqual(view.receipts, [{ requestId: 'busy', outcome: 'claimed' }]);
});

test('claim identity: local expiry and root change leave an uncertain claim retryable only on the original root', async t => {
  t.mock.method(Date, 'now', () => deadline + 1000);
  const requests = [];
  const view = await openClaimPage(t, (msg, machine) => {
    requests.push([machine, msg.expectedRoot]);
    if (requests.length === 1) throw new Error('模块没有回应');
    return { status: 'active' };
  });
  await view.show('retry');
  view.radio(0).fire('change');
  await flush();
  view.button('领取').fire('click');
  await flush();
  const retry = view.button('按原身份重试领取');
  feed(view.log, 'a', {}, ME2);
  retry.fire('click');
  await flush();
  assert.equal(view.radio(0).attrs.disabled, '');
  assert.equal(view.radio(1).attrs.disabled, '');
  assert.match(view.dialog.textContent, /领取结果待核对/);
  view.radio(2).fire('change');
  await flush();
  assert.deepEqual(requests, [['a', AUTHOR]]);
  assert.deepEqual(view.receipts, []);
  view.button('按原身份重试领取').fire('click');
  await flush();
  assert.deepEqual(requests, [['a', AUTHOR], ['c', AUTHOR]]);
  assert.deepEqual(view.receipts, [{ requestId: 'retry', outcome: 'claimed' }]);
});

test('claim identity: a single machine changing roots mid-request must return to the original identity before retry', async t => {
  const pending = deferred(), requests = [];
  const view = await openClaimPage(t, (msg, machine) => {
    requests.push([machine, msg.expectedRoot]);
    return requests.length === 1 ? pending.promise : { status: 'active' };
  }, { machines: [A] });
  await view.show('single-retry');
  view.button('领取').fire('click');
  await flush();
  feed(view.log, 'a', {}, ME2);
  pending.reject(new Error('模块没有回应'));
  await flush();
  assert.deepEqual(view.buttons(), ['取消']);
  assert.match(view.dialog.textContent, /模块没有回应.*领取结果待核对/);
  assert.ok(view.dialog.textContent.includes(identityTitle(AUTHOR)));
  view.redraw();
  view.previewButton().fire('click');
  await flush();
  assert.deepEqual(requests, [['a', AUTHOR]]);
  assert.deepEqual(view.receipts, []);
  view.button('按原身份重试领取').fire('click');
  await flush();
  assert.deepEqual(requests, [['a', AUTHOR], ['a', AUTHOR]]);
  assert.deepEqual(view.receipts, [{ requestId: 'single-retry', outcome: 'claimed' }]);
});

test('claim identity: switching roots before submission requires the new preview and a fresh confirmation', async t => {
  const pending = deferred(), previews = [], requests = [];
  const view = await openClaimPage(t, (msg, machine) => {
    requests.push([machine, msg.expectedRoot]);
    return { status: 'active' };
  }, {
    machines: [A, B],
    preview(_, machine) {
      previews.push(machine);
      return machine === 'b' ? pending.promise : claimPreview;
    },
  });
  await view.show('switch');
  view.radio(0).fire('change');
  await flush();
  const old = view.button('领取');
  assert.equal(old.attrs.disabled, undefined);
  view.radio(1).fire('change');
  await flush();
  assert.deepEqual(previews, ['a', 'a', 'b']);
  assert.deepEqual(view.buttons(), ['取消']);
  old.click();
  pending.resolve(claimPreview);
  await flush();
  old.click();
  await flush();
  assert.deepEqual(requests, []);
  view.button('领取').click();
  await flush();
  assert.deepEqual(requests, [['b', ME2]]);
});

test('claim identity: retry a failed preview on the only unlocked machine in the same document without storage', async t => {
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true, get() { throw new DOMException('sandbox', 'SecurityError'); },
  });
  t.after(() => { delete globalThis.sessionStorage; });
  const previews = [], requests = [], shares = new Set();
  let pending;
  const view = await openClaimPage(t, (msg, machine) => {
    requests.push([machine, msg.expectedRoot, msg.code]);
    const created = !shares.has(msg.expectedRoot);
    shares.add(msg.expectedRoot);
    if (requests.length === 1) throw new Error('模块没有回应');
    return { created, status: 'active' };
  }, {
    machines: [A, B],
    preview(msg, machine) {
      previews.push([machine, msg.code]);
      if (previews.length === 4) throw new Error('暂时读不到');
      return pending?.promise ?? claimPreview;
    },
  });
  const checkLocked = count => {
    assert.equal(view.dialog.hidden, false);
    assert.match(view.dialog.textContent, /领取结果待核对/);
    assert.equal(view.radio(0).attrs.checked, '');
    assert.equal(view.radio(0).attrs.disabled, undefined);
    assert.equal(view.radio(1).attrs.disabled, '');
    assert.deepEqual(previews, Array(count).fill(['a', claimCode]));
    assert.deepEqual(requests, [['a', AUTHOR, claimCode]]);
    assert.equal(shares.size, 1);
    assert.deepEqual(view.receipts, count === 2 ? [] : [{ requestId: 'first', outcome: 'cancelled' }]);
  };
  await view.show('first');
  view.radio(0).fire('change');
  await flush();
  view.button('领取').click();
  await flush();
  view.radio(0).click();
  view.radio(1).click();
  await flush();
  checkLocked(2);
  assert.deepEqual(view.buttons(), ['取消', '按原身份重试领取']);
  view.button('取消').click();
  await flush();
  assert.equal(view.dialog.hidden, true);
  await view.show('again');
  assert.equal(view.radio(1).attrs.disabled, '');
  assert.equal(view.button('按原身份重试领取').attrs.disabled, '');
  view.radio(0).fire('change');
  await flush();
  for (let i = 0; i < 2; i++) {
    pending = deferred();
    checkLocked(4 + i);
    assert.match(view.dialog.textContent, /暂时读不到/);
    assert.deepEqual(view.buttons(), ['取消']);
    const retry = view.previewButton();
    assert.equal(retry.attrs.disabled, undefined);
    retry.click();
    await flush();
    retry.click();
    await flush();
    checkLocked(5 + i);
    assert.match(view.dialog.textContent, /正在核对红包/);
    assert.equal(view.previewButton(), undefined);
    assert.deepEqual(view.buttons(), ['取消']);
    if (i === 0) pending.reject(new Error('暂时读不到'));
    else pending.resolve(claimPreview);
    await flush();
  }
  checkLocked(6);
  assert.equal(view.previewButton(), undefined);
  assert.deepEqual(view.buttons(), ['取消', '按原身份重试领取']);
  assert.match(view.dialog.textContent, /尚未领取且红包仍可领.*扣掉一份.*已领取.*取回原来那份/);
  const confirm = view.button('按原身份重试领取');
  assert.equal(confirm.attrs.disabled, undefined);
  confirm.click();
  await flush();
  assert.deepEqual(requests, [['a', AUTHOR, claimCode], ['a', AUTHOR, claimCode]]);
  assert.equal(shares.size, 1);
  assert.deepEqual(view.receipts, [{ requestId: 'first', outcome: 'cancelled' }, { requestId: 'again', outcome: 'claimed' }]);
});

function checkClaimNotice(dialog, expired = true) {
  assert.match(dialog.textContent, expired ? /本机显示已过期.*以发放方为准/ : /本机显示剩 1 天.*以发放方为准/);
  assert.doesNotMatch(dialog.textContent, /查询已领结果|领不了新的一份/);
  assert.match(dialog.textContent, /尚未领取且红包仍可领.*会领取并扣掉一份.*已领取.*取回原来那份/);
  assert.equal(dialog.textContent.match(/扣掉一份/g).length, 1);
}

for (const expired of [false, true]) {
  test(`claim clock: first open past the local deadline, issuer ${expired ? 'refuses' : 'allocates a share'}`, async t => {
    t.mock.method(Date, 'now', () => deadline + 1000);
    const requests = [];
    const view = await openClaimPage(t, (msg, machine) => {
      requests.push([machine, msg.expectedRoot, msg.code]);
      if (expired) throw Object.assign(new Error('红包已过期'), { effects: 'none' });
      return { created: true, status: 'active' };
    });
    await view.show('first');
    assert.deepEqual(view.buttons(), ['取消', '领取']);
    view.radio(0).fire('change');
    await flush();
    checkClaimNotice(view.dialog);
    assert.deepEqual(requests, []);
    view.button('领取').fire('click');
    await flush();
    assert.deepEqual(requests, [['a', AUTHOR, claimCode]]);
    if (expired) {
      assert.match(view.dialog.textContent, /没有领到.*红包已过期/);
      assert.doesNotMatch(view.dialog.textContent, /待核对/);
      assert.equal(view.radio(1).attrs.disabled, undefined);
    } else {
      assert.match(view.dialog.textContent, /已领到/);
      assert.deepEqual(view.buttons(), ['关闭']);
    }
  });
}

for (const [lost, reload, expired] of [['request', false, false], ['receipt', true, false], ['request', true, true]]) {
  test(`claim clock: lost ${lost}, ${reload ? 'reload' : 'reopen'} after local expiry, issuer ${expired ? 'expired' : 'still open'}`, async t => {
    let now = deadline - 1000;
    t.mock.method(Date, 'now', () => now);
    const storage = new Map();
    if (reload) {
      globalThis.sessionStorage = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) };
      t.after(() => { delete globalThis.sessionStorage; });
    }
    const locks = () => Object.values(JSON.parse(storage.get('friends.claimLocks')));
    const requests = [], shares = new Set();
    function claim(msg, machine) {
      requests.push([machine, msg.expectedRoot, msg.code]);
      const first = requests.length === 1, created = !shares.has(msg.expectedRoot);
      if (!first && expired && created) throw Object.assign(new Error('红包已过期'), { effects: 'none' });
      if (!first || lost === 'receipt') shares.add(msg.expectedRoot);
      if (first) throw new Error('模块没有回应');
      return { created, status: 'active' };
    }
    const initial = await openClaimPage(t, claim);
    await initial.show('first');
    initial.radio(0).fire('change');
    await flush();
    assert.deepEqual(initial.buttons(), ['取消', '领取']);
    checkClaimNotice(initial.dialog, false);
    assert.deepEqual(requests, []);
    initial.button('领取').fire('click');
    await flush();
    assert.match(initial.dialog.textContent, /领取结果待核对/);
    assert.equal(shares.size, lost === 'receipt' ? 1 : 0);
    initial.button('取消').fire('click');
    await flush();
    assert.equal(initial.dialog.hidden, true);
    now = deadline + 1000;
    if (reload) {
      assert.deepEqual(locks().map(l => l.root), [AUTHOR]);
      assert.ok(!storage.get('friends.claimLocks').includes(claimCode));
    }
    await t.test('restore through context and retry on another device of the same identity', async t => {
      const view = reload ? await openClaimPage(t, claim) : initial;
      await view.show('again');
      view.redraw();
      await flush();
      if (reload) assert.deepEqual(locks().map(l => l.root), [AUTHOR], 'preview preserves the original lock');
      assert.equal(view.radio(1).attrs.disabled, '');
      assert.deepEqual(view.buttons(), ['取消', '按原身份重试领取']);
      view.radio(1).fire('change');
      await flush();
      assert.equal(view.button('按原身份重试领取').attrs.disabled, '');
      view.radio(2).fire('change');
      await flush();
      assert.match(view.dialog.textContent, /领取结果待核对/);
      checkClaimNotice(view.dialog);
      assert.deepEqual(requests, [['a', AUTHOR, claimCode]]);
      view.button('按原身份重试领取').fire('click');
      await flush();
      assert.deepEqual(requests, [['a', AUTHOR, claimCode], ['c', AUTHOR, claimCode]]);
      assert.equal(shares.size, expired ? 0 : 1);
      if (expired) {
        assert.match(view.dialog.textContent, /本次未能领取.*红包已过期.*领取结果待核对/);
        assert.equal(view.radio(1).attrs.disabled, '');
      } else {
        assert.deepEqual(view.buttons(), ['关闭']);
        assert.doesNotMatch(view.dialog.textContent, /待核对/);
      }
      if (reload) assert.deepEqual(locks().map(l => l.root), expired ? [AUTHOR] : []);
    });
  });
}

test('the friend detail is left by 关闭; a removal confirm has 取消 on the left and the concrete removal on the right, Enter does not remove, and while removing the confirm stays and the detail cannot be closed', async t => {
  const gate = deferred();
  const { page, log } = await open(t, { call: () => gate.promise });
  log.watches[0].cb(accord({ friends: [{ node: 'n1', author: FRIEND, bound: true, peerNode: 'qing-mac' }] }));
  await flush();
  tiles(page)[0].fire('click');
  const detail = scrims(page)[0];
  assert.equal(headCloseOf(page, detail).textContent, '关闭');
  buttonIn(page, detail, '移除好友…').fire('click');
  assert.deepEqual(shownIn(page, buttonIn(page, detail, '移除好友').parentNode), ['取消', '移除好友']);
  page.dispatch('keydown', { key: 'Enter' });
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'remove'), [], 'Enter does not remove');
  buttonIn(page, detail, '移除好友').fire('click');
  await flush();
  assert.equal(headCloseOf(page, detail).disabled, true);
  headCloseOf(page, detail).fire('click');
  detail.fire('click');
  page.dispatch('keydown', { key: 'Escape' });
  buttonIn(page, detail, '取消').fire('click');
  buttonIn(page, detail, '移除好友').fire('click');
  await flush();
  assert.equal(detail.hidden, false, 'nothing closes it while removing');
  assert.ok(detail.textContent.includes('确定吗') && detail.textContent.includes('正在移除…'), 'the confirm and its progress stay');
  assert.equal(log.calls.filter(c => c.op === 'remove').length, 1, 'a second click removes nothing more');
  gate.resolve({});
  await flush();
  assert.equal(detail.hidden, true, 'the last connection removed closes the detail');
});

// ---- 定向复现：定位晚到、记录先于回执消失、资源行撤销在途 ----
for (const [heading, resource, field, value, action, expected] of [
  ['修改展示名', 'Claude 主力', '展示名', '新名称', '保存', { type: 'agents.edit', agent: AG, holder: 'b', grant: 'l1', label: '新名称' }],
  ['修改范围', '书房的 Mac mini', '第 1 行的路径', '/new', '保存范围', { type: 'grants.restrict', grant: 'g1', restrict: { dirs: [{ path: '/new', access: 'rw' }] } }],
  ['授予', '车库的 Linux', null, null, '授予', { type: 'grants.grant', friend: FRIEND, target: { kind: GRANT_KIND, id: 'rx-3' } }],
]) {
  for (const [when, result] of [['before', 'found'], ['during', 'found'], ['during', 'missing'], ['before', 'failed'], ['clean', 'found']]) {
    test(`session lookup with an open ${heading} form: ${when} / ${result}`, async t => {
      const slow = deferred(), kind = 'coda/thread@1';
      const directory = { 'coda/machine@1': [{ id: 'a', spec: { name: '书房 A' } }] };
      const { page, log } = await open(t, { machines: [B], directory, share: {
        'agents.list': () => ({ grants: [lentRow({ holder: 'b', idempotentRequests: true })] }),
        'grants.list': () => ({ grants: [execOut('g1', { target: { ...TARGETS[0], kind: GRANT_KIND, owner: 'b' }, restrict: { dirs: [{ path: '/old', access: 'rw' }] } })], idempotentRequests: true }),
        'grants.targets': () => TARGETS, [expected.type]: () => ({}),
      } });
      const status = { friends: [PERSON('n2')] };
      feed(log, 'b', status);
      await flush();
      tiles(page)[0].fire('click');
      await flush();
      const detail = scrims(page)[0], form = formOf(page), foot = footOf(page, form);
      if (field) await editFrom(page, detail, resource, `${heading}…`);
      else { buttonIn(page, detail, '授予…').fire('click'); await flush(); }
      const edit = () => field ? type(inputIn(page, form, field), value) : pickIn(page, form, resource).fire('click');
      const writes = () => log.sent.filter(s => ['grants.grant', 'grants.restrict', 'agents.grant', 'agents.edit'].includes(s.msg.type));
      const opens = () => log.ownLists.filter(([kind, machine]) => kind === 'coda/session@1' && machine === 'b').length;
      // 命中后选择器也会读取会话清单，只有定位还要查机器目录。
      const machinesRead = () => log.lists.filter(k => k === 'coda/machine@1').length;
      const initial = opens(), reads = machinesRead();
      if (when === 'before') edit();
      directory[kind] = slow.promise;
      log.handlers.find(([type]) => type === 'context')[1]({ args: { sessionShare: { kind, id: 'ta', title: 'A 上的会话', owner: 'a' } } });
      await flush();
      assert.equal(machinesRead(), reads + 1);
      if (when === 'during') edit();
      if (result === 'failed') slow.reject(new Error('目录不可用'));
      else slow.resolve(result === 'missing' ? [] : [{ id: 'ta', owner: 'a' }]);
      await flush();
      const submit = when !== 'clean' && result === 'found';
      if (when !== 'clean') {
        const check = () => {
          assert.deepEqual([form.hidden, form.inert, headingOf(page, form)], [false, false, heading]);
          const chips = page.all(n => cls(n) === 'chip-line', form);
          assert.equal(chips.length, 2);
          assert.ok(chips[0].textContent.includes(identityTitle(FRIEND)));
          assert.ok(chips[1].textContent.includes(resource) && chips[1].textContent.includes('持有机 B'));
          if (field) assert.equal(inputIn(page, form, field).value, value);
          assert.equal(opens(), initial);
          assert.deepEqual(writes(), []);
        };
        check();
        feed(log, 'b', status);
        await flush();
        check();
        buttonIn(page, foot, submit ? action : '取消').fire('click');
        await flush();
      }
      assert.equal(form.hidden, false);
      assert.ok(form.textContent.includes(result === 'found' ? 'A 上的会话' : '找不到这个会话所在的电脑'), form.textContent);
      buttonIn(page, foot, '取消').fire('click');
      await flush();
      feed(log, 'b', status);
      await flush();
      assert.equal(form.hidden, true);
      assert.equal(opens(), initial + 1, 'one prefill or fallback');
      assert.equal(machinesRead(), reads + 1, 'no second lookup on redraw or exit');
      assert.deepEqual(writes().map(({ machine, msg: { rid, requestId, ...msg } }) => [machine, msg]), submit ? [['b', expected]] : []);
      if (submit) assert.ok(writes()[0].msg.requestId);
      assert.deepEqual(log.calls, []);
    });
  }
}

for (const { scenario, newer, heading, resource, missing, untouched } of [
  { scenario: 'the located entry opens once after success' },
  { scenario: 'a newer entry wins over the late lookup', newer: true },
  { scenario: 'a new grant keeps its draft', heading: '授予', resource: '新 Agent' },
  { scenario: 'a scope edit keeps its draft', heading: '修改范围', resource: '书房的 Mac mini' },
  { scenario: 'a rename keeps its draft', heading: '修改展示名', resource: 'Claude 主力' },
  { scenario: 'an untouched manual rename stays open', heading: '修改展示名', resource: 'Claude 主力', untouched: true },
  { scenario: 'a missing session cannot replace a rename', heading: '修改展示名', resource: 'Claude 主力', missing: true },
]) {
  test(`a manual grant succeeds before the session lookup returns: ${scenario}`, async t => {
    const slow = deferred(), gate = deferred();
    const directory = { 'coda/machine@1': [{ id: 'a', spec: { name: '书房 A' }, status: {} }] };
    const { page, log } = await open(t, { machines: [B], directory, share: {
      'grants.targets': () => TARGETS, 'grants.grant': () => gate.promise,
      'grants.list': () => ({ grants: [execOut('g1', { target: { ...TARGETS[0], kind: GRANT_KIND, owner: 'b' }, restrict: { dirs: [{ path: '/old', access: 'rw' }] } })], idempotentRequests: true }),
      'agents.list': () => ({ grants: [lentRow({ holder: 'b' })] }),
      'agents.targets': () => [{ id: '00000000-0000-4000-8000-010000000008', title: '新 Agent', holder: 'b', machineName: 'B' }],
    } });
    const status = { friends: [PERSON('n2')] };
    feed(log, 'b', status);
    await flush();
    tiles(page)[0].fire('click');
    await flush();
    buttonIn(page, scrims(page)[0], '授予…').fire('click');
    await flush();
    const form = formOf(page), [, onContext] = log.handlers.find(([type]) => type === 'context');
    pickIn(page, form, '车库的 Linux').fire('click');
    const kind = 'coda/thread@1', reads = log.lists.filter(k => k === kind).length;
    directory[kind] = slow.promise;
    onContext({ args: { sessionShare: { kind, id: 'ta', title: 'A 上的会话', owner: 'a' } } });
    await flush();
    assert.equal(log.lists.filter(k => k === kind).length, reads + 1, 'lookup started before submission');
    buttonIn(page, footOf(page, form), '授予').fire('click');
    await flush();
    assert.equal(sentOf(log, 'grants.grant').length, 1);
    if (newer) {
      onContext({ args: { sessionShare: { kind, id: 'tb', title: 'B 上的会话', memberId: 'b' } } });
      await flush();
    }
    assert.ok(buttonIn(page, footOf(page, form), '正在提交…') && form.textContent.includes('车库的 Linux'));
    gate.resolve({ grant: 'g9' });
    await flush();
    if (newer) assert.ok(!form.hidden && form.textContent.includes('B 上的会话'));
    else assert.equal(form.hidden, true, 'success closed the manual form before the lookup returned');
    const field = heading === '修改范围' ? '第 1 行的路径' : '展示名';
    const draft = untouched ? resource : heading === '修改范围' ? '/new' : '新草稿';
    const checkDraft = () => {
      assert.equal(form.hidden, false);
      assert.equal(headingOf(page, form), heading);
      const chips = page.all(n => cls(n) === 'chip-line', form).map(n => n.textContent);
      assert.ok(chips[0].includes(identityTitle(FRIEND)), chips);
      assert.ok(chips[1].includes(resource) && chips[1].includes('持有机 B'), chips);
      assert.equal(inputIn(page, form, field).value, draft);
    };
    if (heading) {
      const detail = scrims(page)[0];
      if (heading === '授予') {
        buttonIn(page, detail, '授予…').fire('click');
        await flush();
        pickIn(page, form, resource).fire('click');
      } else await editFrom(page, detail, resource, `${heading}…`);
      if (!untouched) type(inputIn(page, form, field), draft);
      checkDraft();
    }
    slow.resolve(missing ? [] : [{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }]);
    await flush();
    const foot = footOf(page, form);
    if (heading) {
      checkDraft();
      feed(log, 'b', status);
      await flush();
      checkDraft();
    } else {
      assert.equal(form.hidden, false, 'the latest session entry is shown');
      assert.ok(foot.textContent.includes(newer ? 'B 上的会话' : 'A 上的会话'), foot.textContent);
      assert.ok(form.textContent.includes(newer ? '持有机 B' : '持有机 书房 A'), form.textContent);
      assert.equal(buttonIn(page, foot, '授权只读').disabled, true);
    }
    buttonIn(page, foot, '取消').fire('click');
    await flush();
    feed(log, 'b', status);
    await flush();
    assert.equal(form.hidden, true, 'redrawing does not reopen the entry');
    const writes = log.sent.filter(s => ['grants.grant', 'grants.restrict', 'agents.grant', 'agents.edit'].includes(s.msg.type));
    assert.deepEqual(writes.map(({ machine, msg }) => [machine, msg.type, msg.target?.id]), [['b', 'grants.grant', 'rx-3']]);
    assert.deepEqual(log.calls, [], 'no session grant was submitted');
  });
}

test('a session entry whose directory lookup comes back while the grant form is submitting does not replace it: the in-flight draft stays, a refusal returns to that draft, and the entry opens only after the form is closed', async t => {
  const slow = deferred(), gate = deferred();
  const lists = [slow.promise];
  const directory = { 'coda/machine@1': [{ id: 'a', spec: { name: '书房 A' }, status: {} }] };
  Object.defineProperty(directory, 'coda/thread@1', { get: () => lists.shift() ?? [{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }] });
  const { page, log } = await open(t, { machines: [B], args: { sessionShare: { kind: 'coda/thread@1', id: 'ta', title: 'A 上的会话', owner: 'a' } }, directory,
    share: { 'grants.targets': () => TARGETS, 'grants.grant': () => gate.promise } });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  buttonIn(page, scrims(page)[0], '授予…').fire('click');
  await flush();
  const form = formOf(page);
  pickIn(page, form, '车库的 Linux').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  slow.resolve([{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }]);
  await flush();
  assert.ok(form.textContent.includes('车库的 Linux') && !form.textContent.includes('A 上的会话'), 'the late lookup does not replace the in-flight form');
  assert.ok(buttonIn(page, footOf(page, form), '正在提交…'), 'still submitting');
  gate.reject(refusedWith('invalid_state', '目标已关闭'));
  await flush();
  assert.ok(form.textContent.includes('目标已关闭') && form.textContent.includes('车库的 Linux') && !form.textContent.includes('A 上的会话'), 'the refusal comes back to the original draft');
  assert.equal(sentOf(log, 'grants.grant').length, 1);
  buttonIn(page, footOf(page, form), '取消').fire('click');
  await flush();
  assert.equal(form.hidden, false, 'the held entry opens once the form was closed');
  assert.ok(form.textContent.includes('A 上的会话'), form.textContent);
});

test('the friend record disappearing before the removal reply keeps the detail with its confirm and progress; once the removal settles the latest record decides (gone: closed)', async t => {
  const gate = deferred();
  const { page, log } = await open(t, { call: () => gate.promise });
  log.watches[0].cb(accord({ friends: [{ node: 'n1', author: FRIEND, bound: true, peerNode: 'qing-mac' }] }));
  await flush();
  tiles(page)[0].fire('click');
  const detail = scrims(page)[0];
  buttonIn(page, detail, '移除好友…').fire('click');
  buttonIn(page, detail, '移除好友').fire('click');
  await flush();
  feed(log, 'a', { friends: [] });
  await flush();
  assert.equal(detail.hidden, false, 'the record went first: the detail stays while the removal is in flight');
  assert.ok(detail.textContent.includes('确定吗') && detail.textContent.includes('正在移除…'));
  assert.equal(headCloseOf(page, detail).disabled, true);
  gate.resolve({});
  await flush();
  assert.equal(detail.hidden, true, 'settled and the record is gone: closed');
});

test('the friend record disappearing while removing from every machine keeps the detail until the pending reply, then skips the missing machine', async t => {
  const gate = deferred();
  const { page, log, detail } = await openPerson(t, { call: () => gate.promise });
  buttonIn(page, detail, '从所有电脑移除…').fire('click');
  buttonIn(page, detail, '从所有电脑移除').fire('click');
  await flush();
  feed(log, 'a', { friends: [] });
  feed(log, 'b', { friends: [] });
  await flush();
  assert.equal(detail.hidden, false, 'kept while removing everywhere');
  assert.ok(detail.textContent.includes('正在逐机移除…'));
  gate.resolve({});
  await flush();
  assert.deepEqual(callsOf(log, 'remove'), [[{ node: 'n1' }, 'a']], 'B is gone before its turn');
  assert.equal(detail.hidden, true, 'settled and the record is gone: closed');
});

test('the friend record disappearing while a grant form over the detail is submitting closes neither; after the grant settles the gone friend closes the detail', async t => {
  const gate = deferred();
  const { page, log, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => gate.promise } });
  const detail = scrims(page)[0];
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  feed(log, 'a', { friends: [] });
  feed(log, 'b', { friends: [] });
  await flush();
  assert.equal(form.hidden, false, 'the form in flight is not taken down with the detail');
  assert.equal(detail.hidden, false);
  assert.ok(buttonIn(page, footOf(page, form), '正在提交…'));
  gate.resolve({ grant: 'g9' });
  await flush();
  assert.equal(form.hidden, true);
  assert.equal(detail.hidden, true, 'then the latest record (gone) closes the detail');
});

for (const [kind, op] of [['远程执行', 'grants.revoke'], ['Agent', 'agents.revoke']]) {
  test(`a ${kind} row revoke in flight holds the detail: the header 关闭 is disabled and the backdrop and Escape keep it until the revoke settles`, async t => {
    const gate = deferred();
    const { page, log, detail } = await openPerson(t, { share: { ...THREE_WAYS, [op]: () => gate.promise } });
    const row = listRows(page, detail).find(one => one.textContent.includes(kind === 'Agent' ? 'Claude 主力' : '书房的 Mac mini'));
    kebabOf(page, row).fire('click');
    menuItem(page, detail, '撤销').fire('click');
    await flush();
    assert.equal(sentOf(log, op).length, 1);
    assert.equal(headCloseOf(page, detail).disabled, true);
    headCloseOf(page, detail).fire('click');
    detail.fire('click');
    page.dispatch('keydown', { key: 'Escape' });
    assert.equal(detail.hidden, false, 'nothing closes the detail while the revoke is in flight');
    gate.resolve({});
    await flush();
    assert.equal(headCloseOf(page, detail).disabled, false);
    headCloseOf(page, detail).fire('click');
    assert.equal(detail.hidden, true);
  });
}

async function startLegacyRevoke(t) {
  const timers = stubTimers(t), gate = deferred(), retry = deferred(), lookup = deferred();
  let grant = execOut('old', { granteePerson: false });
  const answers = [gate.promise, retry.promise];
  const { page, log } = await open(t, { machines: [A, B], friendNodes: () => netRead([]), share: {
    'grants.list': byMachine({ a: () => ({ grants: [grant] }), b: { grants: [] } }),
    'grants.revoke': () => answers.shift(), 'grants.lookup': () => lookup.promise,
  } });
  feed(log, 'a', { friends: [{ ...PERSON('n1'), certified: false }] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0], close = headCloseOf(page, detail), row = () => listRows(page, detail)[0];
  assert.ok(detail.textContent.includes('单机好友 · 仅在 A'));
  kebabOf(page, row()).fire('click');
  const revoke = menuItem(page, detail, '撤销');
  revoke.fire('click');
  await flush();
  assert.equal(close.disabled, true);
  const requestId = sentOf(log, 'grants.revoke')[0].msg.requestId;
  assert.ok(requestId);
  const checkWrites = count => {
    assert.deepEqual(sentOf(log, 'grants.revoke').map(({ machine, msg }) => [machine, msg.grant, msg.requestId]),
      Array(count).fill(['a', 'old', requestId]));
    assert.equal(sentOf(log, 'grants.grant').length, 0);
    assert.deepEqual(log.calls, []);
  };
  feed(log, 'a', { friends: [PERSON('n1')] });
  await flush();
  assert.ok(detail.textContent.includes('个人好友 ·') && detail.textContent.includes('单机旧授权 · 在 A 上'));
  assert.equal(badgeOf(page, row()), '撤销待确认');
  const disabled = close.disabled;
  page.dispatch('keydown', { key: 'Escape' });
  assert.deepEqual([disabled, detail.hidden], [true, false]);
  checkWrites(1);
  return { page, log, detail, close, row, revoke, timers, gate, retry, lookup, requestId, checkWrites,
    succeed: () => { grant = { ...grant, revokedAt: 5, status: 'revoked' }; gate.resolve(grant); } };
}

test('legacy revoke across certification: success releases the detail and the queued session opens once', async t => {
  const { page, log, detail, close, row, revoke, succeed, checkWrites } = await startLegacyRevoke(t);
  feed(log, 'b', { friends: [OTHER_PERSON] });
  await flush();
  const before = log.sent.length;
  revoke.fire('click');
  close.fire('click');
  detail.fire('click');
  for (const tile of tiles(page)) tile.fire('click');
  addButtons(page)[0].fire('click');
  page.button('发红包').fire('click');
  netEntries(page)[0].fire('click');
  log.handlers.find(([type]) => type === 'context')[1]({ args: { sessionShare: { kind: 'coda/thread@1', id: 'ta', title: 'A 上的会话', memberId: 'a' } } });
  await flush();
  assert.equal(log.sent.length, before);
  assert.deepEqual(scrims(page).filter(n => !n.hidden), [detail]);
  assert.ok(close.disabled && detail.textContent.includes(FRIEND));
  succeed();
  await flush();
  assert.equal(badgeOf(page, row()), '已撤销');
  assert.equal(close.disabled, false);
  assert.equal(formOf(page).hidden, true);
  close.fire('click');
  await flush();
  assert.ok(detail.hidden && !formOf(page).hidden && formOf(page).textContent.includes('A 上的会话'));
  headCloseOf(page, formOf(page)).fire('click');
  await flush();
  assert.equal(formOf(page).hidden, true);
  checkWrites(1);
});

test('legacy revoke across certification: the row moves out and the record disappears before refusal', async t => {
  const { page, log, detail, close, row, gate, checkWrites } = await startLegacyRevoke(t);
  buttonIn(page, detail, '授予…').fire('click');
  await flush();
  assert.ok(!formOf(page).hidden && close.disabled);
  page.dispatch('keydown', { key: 'Escape' });
  assert.ok(formOf(page).hidden && !detail.hidden && close.disabled);
  // 同作者另有未认证通道时，旧授权暂归独立的单机条目。
  feed(log, 'a', { friends: [PERSON('n1'), { node: 'n2', author: FRIEND, bound: true }] });
  await flush();
  assert.equal(row(), undefined);
  assert.ok(close.disabled && !detail.hidden);
  feed(log, 'a', { friends: [] });
  await flush();
  assert.ok(close.disabled && !detail.hidden);
  feed(log, 'a', { friends: [PERSON('n1')] });
  await flush();
  assert.equal(badgeOf(page, row()), '撤销待确认');
  log.handlers.find(([type]) => type === 'context')[1]({ args: { add: true } });
  assert.ok(scrims(page)[1].hidden && !detail.hidden);
  gate.reject(refusedWith('forbidden', '拒绝撤销'));
  await flush();
  assert.equal(close.disabled, false);
  assert.ok(detail.hidden && !scrims(page)[1].hidden, 'queued add can replace the detail after refusal');
  checkWrites(1);
});

test('legacy revoke across certification: refusal follows the same author and issuing gateway through rereads', async t => {
  const timers = stubTimers(t), gate = deferred();
  const old = execOut('old', { granteePerson: null, target: { ...TARGETS[0], kind: GRANT_KIND, owner: 'c' } });
  let grants = [old];
  const { page, log } = await open(t, { machines: [A, B, C], share: {
    'grants.list': byMachine({ a: { grants: [old] }, b: () => ({ grants }), c: { grants: [] } }),
    'grants.revoke': () => gate.promise,
  } });
  feed(log, 'b', { friends: [{ ...PERSON('n1'), certified: false }] });
  await flush();
  const detail = scrims(page)[0], close = headCloseOf(page, detail);
  const openFriend = async () => { tiles(page)[0].fire('click'); await flush(); };
  const rows = () => listRows(page, detail);
  const fromB = () => rows().find(one => one.textContent.includes('经 B 授出 C'));
  await openFriend();
  assert.ok(detail.textContent.includes('单机好友 · 仅在 B'));
  kebabOf(page, fromB()).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.equal(sentOf(log, 'grants.revoke').length, 1);
  feed(log, 'b', { friends: [PERSON('n1')] });
  await flush();
  assert.ok(detail.textContent.includes('单机旧授权 · 在 B 上') && close.disabled);
  assert.equal(badgeOf(page, fromB()), '撤销待确认');
  assert.equal(badgeOf(page, rows().find(one => one.textContent.includes('经 A 授出 C'))), '可用');
  gate.reject(refusedWith('forbidden', '签发机拒绝'));
  await flush();
  const checkRefusal = () => {
    assert.equal(close.disabled, false);
    assert.equal(badgeOf(page, fromB()), '可用');
    assert.ok(fromB().textContent.includes('没有撤销：签发机拒绝'), fromB().textContent);
    assert.equal(rows().filter(one => one.textContent.includes('没有撤销')).length, 1);
  };
  checkRefusal();
  const reread = async list => { close.fire('click'); grants = list; await openFriend(); };
  await reread([]);
  assert.equal(fromB(), undefined);
  await reread([{ ...old, target: { ...old.target, name: '新名称' } }, { ...old, grant: 'other' }]);
  assert.equal(rows().length, 3);
  checkRefusal();
  await reread([{ ...old, revokedAt: 5, status: 'revoked' }]);
  assert.equal(badgeOf(page, fromB()), '已撤销');
  assert.ok(!detail.textContent.includes('没有撤销'));
  assert.equal(timers.has(3000), false);
  assert.deepEqual(sentOf(log, 'grants.revoke').map(({ machine, msg }) => [machine, msg.grant, Boolean(msg.requestId)]), [['b', 'old', true]]);
  assert.ok(log.sent.filter(s => s.machine === 'c').every(s => s.msg.type.endsWith('.list') || s.msg.type === 'agents.targets'));
  assert.deepEqual(log.calls, []);
});

test('legacy revoke across certification: a machine binding to a different author at the same node inherits neither grant nor refusal', async t => {
  const gate = deferred(), old = execOut('old', { friend: FM, granteePerson: null });
  let grants = [old];
  const { page, log } = await open(t, { machines: [A, B], share: {
    'grants.list': byMachine({ a: () => ({ grants }), b: { grants: [] } }),
    'grants.revoke': () => gate.promise,
  } });
  feed(log, 'a', { friends: [{ node: 'n1', author: FM, bound: true }] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0], rows = () => listRows(page, detail);
  kebabOf(page, rows()[0]).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  feed(log, 'a', { friends: [PERSON('n1')] });
  await flush();
  assert.ok(detail.textContent.includes(FRIEND) && headCloseOf(page, detail).disabled);
  assert.equal(rows().length, 0);
  grants = [{ ...old, status: 'grantee_changed' }, execOut('old')];
  gate.reject(refusedWith('forbidden', '签发机拒绝'));
  await flush();
  assert.equal(rows().length, 1);
  assert.equal(badgeOf(page, rows()[0]), '可用');
  assert.ok(!detail.textContent.includes('签发机拒绝'));
  assert.equal(sentOf(log, 'grants.revoke').length, 1);
});

test('legacy revoke across certification: only a new user submission replaces the refusal', async t => {
  const { page, log, detail, row, gate, retry, timers, requestId, checkWrites } = await startLegacyRevoke(t);
  gate.reject(refusedWith('forbidden', '第一次被拒'));
  await flush();
  assert.ok(row().textContent.includes('没有撤销：第一次被拒'));
  assert.equal(timers.has(3000), false);
  checkWrites(1);
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.equal(badgeOf(page, row()), '撤销待确认');
  assert.ok(!row().textContent.includes('第一次被拒'));
  retry.reject(refusedWith('forbidden', '第二次被拒'));
  await flush();
  assert.ok(row().textContent.includes('没有撤销：第二次被拒') && !row().textContent.includes('第一次被拒'));
  const sent = sentOf(log, 'grants.revoke');
  assert.deepEqual(sent.map(({ machine, msg }) => [machine, msg.grant]), [['a', 'old'], ['a', 'old']]);
  assert.ok(sent[1].msg.requestId);
  assert.notEqual(sent[1].msg.requestId, requestId);
});

test('legacy revoke across certification: retry and lookup hold only the reopened owner of the old grant', async t => {
  const { page, log, detail, close, row, revoke, timers, retry, lookup, requestId, checkWrites } = await startLegacyRevoke(t);
  timers.fire(10_000);
  await flush();
  assert.equal(badgeOf(page, row()), '撤销待确认');
  assert.equal(close.disabled, false);
  close.fire('click');
  assert.equal(detail.hidden, true);
  feed(log, 'b', { friends: [{ node: 'n1', author: FRIEND, bound: true }, OTHER_PERSON] });
  timers.fire(3000);
  await flush();
  checkWrites(2);
  for (const key of [`b:a:${FRIEND}`, `person:${OTHER}`, `person:${FRIEND}`]) {
    tiles(page).find(n => n.attrs['data-focus-id'] === `friend:${key}`).fire('click');
    assert.equal(detail.hidden, false);
    assert.equal(close.disabled, key === `person:${FRIEND}`, 'before any resource reply');
    await flush();
    page.dispatch('keydown', { key: 'Escape' });
    assert.equal(detail.hidden, key !== `person:${FRIEND}`);
  }
  assert.equal(badgeOf(page, row()), '撤销待确认');
  retry.reject(refusedWith('request_expired', '请求号已超出重试窗口'));
  await flush();
  assert.equal(close.disabled, true);
  revoke.fire('click');
  lookup.resolve({ status: 'not-found' });
  await flush();
  assert.equal(badgeOf(page, row()), '结果无法确认');
  assert.equal(close.disabled, false);
  assert.equal(timers.has(3000), false);
  page.dispatch('keydown', { key: 'Escape' });
  assert.equal(detail.hidden, true);
  assert.deepEqual(sentOf(log, 'grants.lookup').map(s => [s.machine, s.msg.requestId]), [['a', requestId]]);
  checkWrites(2);
});

for (const restored of [false, true]) {
  test(`personal grant revoke: reopen after certification is ${restored ? 'restored before retry' : 'lost with retry in flight'}`, async t => {
    const timers = stubTimers(t), retry = deferred(), lookup = deferred();
    const grant = execOut('g1', { granteePerson: true, target: { ...TARGETS[0], kind: GRANT_KIND, owner: 'c' } });
    const answers = [deferred().promise, retry.promise];
    const { page, log } = await open(t, { machines: [A, B, C], share: {
      'grants.list': byMachine({ a: { grants: [grant] }, b: { grants: [grant] }, c: { grants: [] } }),
      'grants.revoke': () => answers.shift(), 'grants.lookup': () => lookup.promise,
    } });
    const certify = certified => feed(log, 'b', { friends: [{ ...PERSON('n1'), certified }, OTHER_PERSON] });
    feed(log, 'a', { friends: [{ node: 'n2', author: FRIEND, bound: true }] });
    certify(!restored);
    await flush();
    const detail = scrims(page)[0], close = () => headCloseOf(page, detail);
    const tile = key => tiles(page).find(n => n.attrs['data-focus-id'] === `friend:${key}`);
    const openB = async certified => {
      tile(certified ? `person:${FRIEND}` : `b:a:${FRIEND}`).fire('click');
      await flush();
      assert.ok(detail.textContent.includes(certified ? '个人好友 ·' : '单机好友 · 仅在 B'));
    };
    const row = () => listRows(page, detail).find(one => one.textContent.includes('经 B 授出 C'));
    await openB(!restored);
    kebabOf(page, row()).fire('click');
    menuItem(page, detail, '撤销').fire('click');
    await flush();
    const requestId = sentOf(log, 'grants.revoke')[0].msg.requestId;
    assert.ok(requestId && close().disabled);
    timers.fire(10_000);
    await flush();
    assert.equal(badgeOf(page, row()), '撤销待确认');
    assert.equal(close().disabled, false);
    close().fire('click');
    assert.equal(detail.hidden, true);

    certify(restored);
    await flush();
    if (restored) {
      await openB(true);
      assert.equal(badgeOf(page, row()), '撤销待确认');
      assert.equal(close().disabled, false);
    }
    timers.fire(3000);
    await flush();
    if (!restored) {
      tile(`a:a:${FRIEND}`).fire('click');
      await flush();
      assert.equal(badgeOf(page, listRows(page, detail)[0]), '可用');
      assert.equal(close().disabled, false, 'same author and grant number issued by A');
      close().fire('click');
      assert.equal(detail.hidden, true);
      await openB(false);
    }
    const checkLocked = () => {
      assert.deepEqual(sentOf(log, 'grants.revoke').map(({ machine, msg }) => [machine, msg.grant, msg.requestId]),
        [['b', 'g1', requestId], ['b', 'g1', requestId]]);
      assert.equal(badgeOf(page, row()), '撤销待确认');
      const disabled = close().disabled;
      page.dispatch('keydown', { key: 'Escape' });
      assert.deepEqual([disabled, detail.hidden], [true, false]);
      close().fire('click');
      detail.fire('click');
      tile(`person:${OTHER}`).fire('click');
      addButtons(page)[0].fire('click');
      assert.deepEqual(scrims(page).filter(n => !n.hidden), [detail]);
      assert.ok(detail.textContent.includes(FRIEND) && close().disabled);
    };
    checkLocked();
    log.handlers.find(([type]) => type === 'context')[1]({ args: { sessionShare: { kind: 'coda/thread@1', id: 'ta', title: 'A 上的会话', memberId: 'a' } } });
    await flush();
    assert.ok(!detail.hidden && formOf(page).hidden);
    if (restored) {
      retry.reject(refusedWith('request_expired', '请求号已超出重试窗口'));
      await flush();
      checkLocked();
      lookup.resolve({ status: 'not-found' });
    } else retry.reject(refusedWith('forbidden', '签发机拒绝'));
    await flush();
    assert.equal(close().disabled, false);
    assert.equal(badgeOf(page, row()), restored ? '结果无法确认' : '可用');
    if (!restored) assert.ok(row().textContent.includes('没有撤销：签发机拒绝'));
    assert.ok(!detail.hidden && formOf(page).hidden);
    page.dispatch('keydown', { key: 'Escape' });
    await flush();
    assert.ok(detail.hidden && !formOf(page).hidden && formOf(page).textContent.includes('A 上的会话'));
    assert.equal(timers.has(3000), false);
    assert.equal(sentOf(log, 'grants.revoke').length, 2);
    assert.equal(sentOf(log, 'grants.grant').length, 0);
    assert.deepEqual(sentOf(log, 'grants.lookup').map(s => [s.machine, s.msg.requestId]), restored ? [['b', requestId]] : []);
    assert.deepEqual(log.calls, []);
  });
}

const unboundOnB = [
  { machine: FM, identity: '单机好友 · 仅 B · 个人授权待续签' },
  { machine: null, identity: '待互认 · 在 B' },
];
for (const { name, openFirst, failed, lookup, multi, person } of [
  { name: 'retry before reopen, missing grant' },
  { name: 'retry after reopen, failed read', openFirst: true, failed: true },
  { name: 'lookup after the retry window', lookup: true },
  { name: 'expired B while A stays certified', multi: true },
  { name: 'A keeps the snapshot lock when the row moves to B', multi: true, person: true },
]) {
  for (const { machine, identity } of unboundOnB) test(`personal revoke before first list: ${name}${machine ? '' : ', no machine key'}`, async t => {
    const timers = stubTimers(t), list = deferred(), recovery = deferred();
    const grant = execOut('g1', { target: { ...TARGETS[0], kind: GRANT_KIND, owner: 'c' } });
    const answers = [deferred().promise, recovery.promise];
    let table = { grants: [grant] };
    const { page, log } = await open(t, { machines: [A, B, C], share: {
      'grants.list': byMachine({ b: () => table, default: { grants: [] } }),
      'grants.revoke': () => answers.shift(), 'grants.lookup': () => recovery.promise,
    } });
    if (multi) feed(log, 'a', { friends: [PERSON('n2')] });
    feed(log, 'b', { friends: [PERSON('n1'), OTHER_PERSON] });
    await flush();
    const tile = key => tiles(page).find(n => n.attrs['data-focus-id'] === `friend:${key}`);
    const [detail, invite] = scrims(page), close = headCloseOf(page, detail);
    const row = () => listRows(page, detail).find(one => one.textContent.includes('经 B 授出 C'));
    tile(`person:${FRIEND}`).fire('click');
    await flush();
    kebabOf(page, row()).fire('click');
    menuItem(page, detail, '撤销').fire('click');
    await flush();
    const requestId = sentOf(log, 'grants.revoke')[0].msg.requestId;
    const checkRequests = recovering => {
      assert.deepEqual(sentOf(log, 'grants.revoke').map(({ machine, msg }) => [machine, msg.grant, msg.requestId]),
        Array(recovering && !lookup ? 2 : 1).fill(['b', 'g1', requestId]));
      assert.deepEqual(sentOf(log, 'grants.lookup').map(s => [s.machine, s.msg.requestId]), recovering && lookup ? [['b', requestId]] : []);
      assert.deepEqual(log.calls, []);
    };
    assert.ok(requestId && close.disabled);
    checkRequests(false);
    timers.fire(10_000);
    await flush();
    assert.equal(badgeOf(page, row()), '撤销待确认');
    assert.equal(close.disabled, false);
    close.fire('click');
    assert.ok(detail.hidden);
    table = list.promise;
    feed(log, 'b', { friends: [{ ...PERSON('n1'), bound: false, machine }, OTHER_PERSON] });
    await flush();
    const reopen = () => tile(person ? `person:${FRIEND}` : `b:a:${FRIEND}`).fire('click');
    if (openFirst) {
      reopen();
      await flush();
      assert.ok(!detail.hidden && !close.disabled && !row());
      checkRequests(false);
    }
    if (lookup) {
      const now = Date.now();
      t.mock.method(Date, 'now', () => now + 24 * 60 * 60 * 1000);
    }
    timers.fire(3000);
    await flush();
    checkRequests(true);
    if (!openFirst) reopen();
    assert.ok(detail.textContent.includes(person ? '个人好友 · 全空间 1/1 台可达' : identity));
    assert.equal(close.disabled, true, 'before the first grant list reply');
    await flush();
    assert.ok(document.activeElement === detail.children[0]);
    if (person) assert.equal(badgeOf(page, row()), '撤销待确认');
    else assert.equal(row(), undefined);
    const checkHeld = () => {
      checkRequests(true);
      assert.equal(sentOf(log, 'grants.list').filter(s => s.machine === 'b').length, 2);
      assert.ok(close.disabled && detail.textContent.includes(FRIEND));
      close.fire('click');
      detail.fire('click');
      page.dispatch('keydown', { key: 'Escape' });
      tile(`person:${OTHER}`).fire('click');
      addButtons(page)[0].fire('click');
      assert.deepEqual(scrims(page).filter(n => !n.hidden), [detail]);
      assert.ok(detail.textContent.includes(FRIEND) && close.disabled);
    };
    checkHeld();
    log.handlers.find(([type]) => type === 'context')[1]({ args: { add: true } });
    assert.ok(!detail.hidden && invite.hidden);
    if (failed) list.reject(new Error('授权表暂不可读'));
    else if (person) list.resolve({ grants: [grant] });
    else list.resolve({ grants: multi ? [execOut('g2')] : [] });
    await flush();
    assert.equal(detail.textContent.includes('授权表暂不可读'), Boolean(failed));
    assert.equal(row(), undefined, 'no old grant in this group after the reply');
    if (multi && !person) assert.equal(badgeOf(page, listRows(page, detail)[0]), '可用', 'another grant from B');
    checkHeld();
    if (failed) {
      feed(log, 'b', { friends: [OTHER_PERSON] });
      await flush();
      assert.ok(!detail.hidden && close.disabled, 'directory loss cannot close the held detail');
      recovery.reject(refusedWith('forbidden', '签发机拒绝'));
    } else recovery.resolve(lookup ? { status: 'not-found' } : { ...grant, revokedAt: 5 });
    await flush();
    assert.ok(!close.disabled && detail.hidden && !invite.hidden);
    assert.equal(timers.has(3000), false);
    checkRequests(true);
  });
}

async function startRevokeRetry(t, { keepOpen = false } = {}) {
  const timers = stubTimers(t), retry = deferred();
  let grant = execOut('g1');
  const answers = [deferred().promise, retry.promise.then(() => grant = execOut('g1', { revokedAt: 5 }))];
  const { page, log, detail } = await openPerson(t, { share: {
    'grants.list': byMachine({ a: () => ({ grants: [grant] }), b: { grants: [] } }),
    'grants.revoke': () => answers.shift(), 'grants.lookup': () => ({ status: 'not-found' }),
  } });
  feed(log, 'b', { friends: [PERSON('n2'), { ...PERSON('n3'), author: OTHER, machine: MACHINE_2 }] });
  const tile = key => tiles(page).find(n => n.attrs['data-focus-id'] === `friend:person:${key}`);
  const row = () => listRows(page, detail)[0], close = headCloseOf(page, detail);
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  timers.fire(10_000);
  await flush();
  assert.equal(badgeOf(page, row()), '撤销待确认');
  assert.equal(close.disabled, false);
  if (!keepOpen) close.fire('click');
  assert.equal(detail.hidden, !keepOpen);
  timers.fire(3000);
  await flush();
  const requestId = sentOf(log, 'grants.revoke')[0].msg.requestId;
  assert.ok(requestId);
  const checkWrites = () => assert.deepEqual(sentOf(log, 'grants.revoke').map(({ machine, msg }) => [machine, msg.grant, msg.requestId]),
    [['a', 'g1', requestId], ['a', 'g1', requestId]]);
  checkWrites();
  return { page, log, detail, close, tile, row, retry, requestId, checkWrites };
}

for (const { machine, identity } of unboundOnB) test(`personal revoke before first list: same node with a different author or without the issuer directory stays unlocked${machine ? '' : ', no machine key'}`, async t => {
  const { page, log, detail, close, tile, retry, checkWrites } = await startRevokeRetry(t);
  feed(log, 'a', { friends: [{ ...OTHER_PERSON, node: 'n1' }] });
  await flush();
  tile(OTHER).fire('click');
  assert.ok(!detail.hidden && detail.textContent.includes(OTHER) && !close.disabled);
  close.fire('click');
  assert.ok(detail.hidden);
  log.watches[0].cb({ type: 'DELETED', entry: entry.entry });
  feed(log, 'b', { friends: [{ ...PERSON('n1'), bound: false, machine }] });
  await flush();
  tiles(page).find(n => n.attrs['data-focus-id'] === `friend:b:a:${FRIEND}`).fire('click');
  assert.ok(!detail.hidden && detail.textContent.includes(identity) && !close.disabled);
  await flush();
  page.dispatch('keydown', { key: 'Escape' });
  assert.ok(detail.hidden);
  checkWrites();
  retry.resolve();
  await flush();
});

for (const result of ['已撤销', '结果无法确认']) {
  test(`revoke retry: reopen the same friend, hold until ${result}, then stop polling on close and check session access on the holder`, async t => {
    const { page, log, detail, close, tile, row, retry, requestId, checkWrites } = await startRevokeRetry(t);
    tile(FRIEND).fire('click');
    const locked = close.disabled;
    await flush();
    assert.equal(detail.hidden, false);
    assert.ok(document.activeElement === detail.children[0]);
    assert.equal(locked, true, 'locked before any resource reply');
    assert.equal(badgeOf(page, row()), '撤销待确认');
    const before = [log.sent.length, log.queries.length];
    close.fire('click');
    detail.fire('click');
    page.dispatch('keydown', { key: 'Escape' });
    tile(OTHER).fire('click');
    assert.equal(detail.hidden, false);
    assert.ok(detail.textContent.includes(FRIEND) && document.activeElement === detail.children[0]);
    assert.deepEqual([log.sent.length, log.queries.length], before, 'blocked switch starts no reads');

    if (result === '已撤销') retry.resolve();
    else retry.reject(refusedWith('request_expired', '请求号已超出重试窗口'));
    await flush();
    assert.deepEqual(sentOf(log, 'grants.lookup').map(s => [s.machine, s.msg.requestId]), result === '已撤销' ? [] : [['a', requestId]]);
    assert.equal(badgeOf(page, row()), result);
    assert.equal(close.disabled, false);
    close.fire('click');
    assert.ok(detail.hidden && document.activeElement === tile(FRIEND));
    const sent = log.sent.length;
    page.intervals[1]();
    await flush();
    page.intervals[1]();
    assert.equal(log.sent.length, sent, 'no hidden Agent polls');
    log.handlers.find(([type]) => type === 'context')[1]({ args: { sessionShare: { kind: 'coda/thread@1', id: 'tb', title: 'B 上的会话', memberId: 'b' } } });
    await flush();
    pickIn(page, formOf(page), identityTitle(FRIEND)).fire('click');
    await flush();
    assert.deepEqual(log.queries.filter(q => q.params.subject).map(q => [q.target, q.op, q.params.resource, q.params.subject]),
      [[{ kind: RG, id: 'b' }, 'list', { kind: 'coda/thread@1', id: 'tb' }, { kind: 'rootAuthor', key: FRIEND }]]);
    headCloseOf(page, formOf(page)).fire('click');
    tile(OTHER).fire('click');
    await flush();
    assert.ok(!detail.hidden && detail.textContent.includes(OTHER));
    checkWrites();
  });
}

for (const keepOpen of [true, false]) {
  test(`revoke retry: ${keepOpen ? 'hold the original detail' : 'allow another friend to open and close'}`, async t => {
    const { detail, close, tile, retry, checkWrites } = await startRevokeRetry(t, { keepOpen });
    tile(OTHER).fire('click');
    assert.ok(!detail.hidden && detail.textContent.includes(keepOpen ? FRIEND : OTHER));
    assert.equal(close.disabled, keepOpen);
    close.fire('click');
    assert.equal(detail.hidden, !keepOpen);
    retry.resolve();
    await flush();
    assert.equal(close.disabled, false);
    checkWrites();
  });
}

test('a locked invite keeps focus and blocks friend detail reads and polls', async t => {
  const gate = deferred();
  const { page, log, invite, form } = await openAccept(t, { call: input => input.control ? gate.promise : {} });
  feed(log, 'a', { friends: [PERSON('n1')] });
  pasteInvite(form, inviteCode());
  form.submit.fire('click');
  await flush();
  invite.children[0].focus();
  const before = [log.sent.length, log.queries.length];
  tiles(page)[0].fire('click');
  page.intervals[1]();
  await flush();
  assert.ok(!invite.hidden && scrims(page)[0].hidden && document.activeElement === invite.children[0]);
  assert.deepEqual([log.sent.length, log.queries.length], before);
  gate.resolve({ node: 'n9' });
  await flush();
  assert.ok(form.card.textContent.includes('已成为好友'));
});

test('while the grant form is submitting, opening it again from a row (修改范围…) does not swap the in-flight draft for a new one', async t => {
  const gate = deferred();
  const { page, log, detail } = await openPerson(t, { share: { ...THREE_WAYS, 'grants.targets': () => TARGETS, 'grants.grant': () => gate.promise } });
  buttonIn(page, detail, '授予…').fire('click');
  await flush();
  const form = formOf(page);
  pickIn(page, form, '车库的 Linux').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  const exec = listRows(page, detail).find(one => one.textContent.includes('书房的 Mac mini'));
  kebabOf(page, exec).fire('click');
  menuItem(page, detail, '修改范围').fire('click');
  await flush();
  assert.ok(buttonIn(page, footOf(page, form), '正在提交…') && !buttonIn(page, footOf(page, form), '保存范围'), 'still the grant in flight');
  gate.resolve({ grant: 'g9' });
  await flush();
  assert.equal(form.hidden, true, 'the original grant settles and closes the form');
  assert.equal(sentOf(log, 'grants.grant').length, 1);
});

// ---- add:true 只在真正弹出时用掉：接受邀请在途时排着，不换电脑、不清掉进行中的接受与结果，也不重复弹 ----
test('{ add: true } arriving while accepting on B neither retargets the dialog to the first machine nor clears the accept; it is used once the accept settles, leaving the result in place, and never pops again', async t => {
  const gate = deferred();
  const { page, log } = await open(t, { machines: [A, B], call: backend(() => gate.promise) });
  addButtons(page)[1].fire('click');
  const invite = scrims(page)[1];
  buttonIn(page, invite, '接受邀请').fire('click');
  const form = acceptForm(page, invite);
  pasteInvite(form, inviteCode());
  form.submit.fire('click');
  await flush();
  const [, context] = log.handlers.find(([type]) => type === 'context');
  context({ args: { add: true } });
  await flush();
  assert.equal(invite.children[0].children[1].children[0].textContent, '添加好友 · B', 'still on B');
  assert.equal(form.paste.parentNode.hidden, false, 'still on 接受邀请');
  assert.ok(invite.textContent.includes('正在接受邀请'), invite.textContent);
  gate.resolve({ node: 'n9' });
  await flush();
  assert.ok(form.card.textContent.includes('已成为好友'), 'the result is kept');
  assert.equal(form.paste.parentNode.hidden, false, 'not switched away from the result');
  assert.deepEqual(callsOf(log, 'accept').map(([, machine]) => machine), ['b']);
  buttonIn(page, page.all(n => cls(n) === 'dlg-foot', invite)[0], '关闭').fire('click');
  await flush();
  feed(log, 'a', {});
  await flush();
  assert.equal(invite.hidden, true, 'the request was used: it does not pop again');
});

// ---- 接受这一页有结果时，排着的 add:true 不切走它 ----
for (const [label, call, said] of [
  ['refused', backend(() => { throw Object.assign(new Error('forbidden'), { effects: 'none' }); }), '没有接受邀请：forbidden'],
  ['unknown', backend(() => { throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' }); }), '接受邀请的结果不明：等不到回应'],
  ['partly done', input => { if (!input.control) throw new Error('对方不在线'); return { node: 'n9' }; }, '互认暂未完成']]) {
  test(`{ add: true } with the accept page showing a ${label} result keeps that page and its message; the user can still switch tabs`, async t => {
    const { page, log, invite, form } = await openAccept(t, { call });
    pasteInvite(form, inviteCode());
    form.submit.fire('click');
    await flush();
    assert.ok(invite.textContent.includes(said), invite.textContent);
    log.handlers.find(([type]) => type === 'context')[1]({ args: { add: true } });
    await flush();
    assert.equal(form.paste.parentNode.hidden, false, 'still on 接受邀请');
    assert.ok(invite.textContent.includes(said), 'the message stays');
    buttonIn(page, invite, '邀请对方').fire('click');
    assert.equal(form.paste.parentNode.hidden, true, 'the user can switch');
  });
}

// ---- 弹层叠放：下层的关闭、同层重开、换机器与外部入口都不动有写在途的那一层 ----
const pageRoot = page => page.all(n => cls(n) === 'page')[0];
const headingOf = (page, scrim) => page.all(n => n.tag === 'h3', scrim)[0].textContent;

test('with a grant in flight over the friend detail, the detail\'s 关闭, its backdrop, Escape and reopening the friend underneath leave the form alone; a refusal comes back to the same draft and leaving gives focus back', async t => {
  const gate = deferred();
  const { page, log, detail, form } = await openForm(t, { share: { 'grants.targets': () => TARGETS, 'grants.grant': () => gate.promise } });
  pickIn(page, form, '书房的 Mac mini').fire('click');
  buttonIn(page, footOf(page, form), '授予').fire('click');
  await flush();
  const reads = sentOf(log, 'grants.list').length;
  headCloseOf(page, detail).fire('click');
  detail.fire('click');
  page.dispatch('keydown', { key: 'Escape' });
  tiles(page)[0].fire('click');
  await flush();
  assert.equal(form.hidden, false, 'nothing under the form closes it while the grant is in flight');
  assert.equal(detail.hidden, false);
  assert.equal(sentOf(log, 'grants.list').length, reads, 'reopening the friend underneath does not reset the detail');
  assert.equal(headCloseOf(page, detail).disabled, true, 'the detail under it cannot be closed either');
  assert.deepEqual([pageRoot(page).inert, detail.inert, form.inert], [true, true, false], 'only the top layer can be reached');
  gate.reject(refusedWith('invalid_state', '目标已关闭'));
  await flush();
  assert.ok(form.textContent.includes('目标已关闭') && footOf(page, form).textContent.includes('书房的 Mac mini'), 'the refusal comes back to the same draft');
  assert.equal(sentOf(log, 'grants.grant').length, 1);
  assert.equal(headCloseOf(page, detail).disabled, false);
  buttonIn(page, footOf(page, form), '取消').fire('click');
  assert.deepEqual([form.hidden, detail.hidden, detail.inert], [true, false, false]);
  assert.equal(document.activeElement?.attrs['data-focus-id'], 'grant', 'focus goes back to 授予…');
  headCloseOf(page, detail).fire('click');
  assert.deepEqual([detail.hidden, pageRoot(page).inert], [true, false]);
  assert.ok(document.activeElement?.attrs['data-focus-id']?.startsWith('friend:'), 'and then to the friend');
});

for (const outcome of ['pending', 'failed']) {
  test(`after a successful grant the detail header closes while resource rereads are ${outcome}`, async t => {
    const grant = deferred();
    let reads;
    const share = { 'grants.targets': () => TARGETS, 'grants.grant': () => grant.promise };
    const { page, log, detail, form } = await openForm(t, { share, grants: async () => {
      await reads?.promise;
      return { grants: [] };
    } });
    pickIn(page, form, '书房的 Mac mini').fire('click');
    buttonIn(page, footOf(page, form), '授予').fire('click');
    await flush();
    const close = headCloseOf(page, detail);
    assert.equal(close.disabled, true);
    close.fire('click');
    assert.deepEqual([form.hidden, detail.hidden], [false, false]);

    reads = deferred();
    for (const type of ['grants.list', 'proxies.list', 'agents.list', 'borrowed.list', 'agents.targets', 'sessions.list'])
      share[type] = async () => { await reads.promise; return SHARE[type](); };
    const before = sentOf(log, 'proxies.list').length;
    grant.resolve({ grant: 'g9' });
    await flush();
    assert.ok(sentOf(log, 'proxies.list').length > before);
    assert.deepEqual([form.hidden, detail.hidden, detail.inert], [true, false, false]);
    if (outcome === 'failed') {
      reads.reject(new Error('暂时读不到'));
      await flush();
    }
    try {
      assert.equal(close.disabled, false);
      close.fire('click');
      assert.deepEqual([detail.hidden, pageRoot(page).inert], [true, false]);
    } finally {
      if (outcome === 'pending') reads.resolve();
      await flush();
    }
    assert.deepEqual([detail.hidden, form.hidden], [true, true]);
    assert.equal(sentOf(log, 'grants.grant').length, 1);
  });
}

test('with an accept in flight, 添加好友 on another machine or again on this one neither retargets nor resets it: the heading, the machine and the request stay; once settled it switches as usual', async t => {
  const gate = deferred();
  const { page, log } = await open(t, { machines: [A, B], call: input => (input.control ? gate.promise : {}) });
  addButtons(page)[0].fire('click');
  const invite = scrims(page)[1];
  buttonIn(page, invite, '接受邀请').fire('click');
  const form = acceptForm(page, invite);
  pasteInvite(form, inviteCode());
  form.submit.fire('click');
  await flush();
  addButtons(page)[1].fire('click');
  addButtons(page)[0].fire('click');
  await flush();
  assert.equal(headingOf(page, invite), '添加好友 · A');
  assert.ok(invite.textContent.includes('正在接受邀请'), 'the progress stays');
  gate.resolve({ node: 'n9' });
  await flush();
  assert.deepEqual(callsOf(log, 'accept').map(([, machine]) => machine), ['a']);
  assert.deepEqual(callsOf(log, 'handshake').map(([input, machine]) => [input.node, machine]), [['n9', 'a']]);
  assert.ok(form.card.textContent.includes('已成为好友'));
  addButtons(page)[1].fire('click');
  assert.equal(headingOf(page, invite), '添加好友 · B', 'settled: another machine opens as usual');
  assert.equal(form.card.hidden, true);
});

test('a session entry that arrives while an invite is being accepted is kept: no grant form over the accept or its result, and it opens once when the add-friend dialog is closed', async t => {
  const gate = deferred();
  const { page, log, invite, form } = await openAccept(t, { call: input => (input.control ? gate.promise : {}) });
  pasteInvite(form, inviteCode());
  form.submit.fire('click');
  await flush();
  log.handlers.find(([type]) => type === 'context')[1]({ args: { sessionShare: { kind: 'coda/thread@1', id: 'ta', title: 'A 上的会话', memberId: 'a' } } });
  await flush();
  assert.equal(formOf(page).hidden, true, 'no grant form over the accept in flight');
  gate.resolve({ node: 'n9' });
  await flush();
  assert.ok(form.card.textContent.includes('已成为好友'));
  feed(log, 'a', { friends: [] });
  await flush();
  assert.equal(formOf(page).hidden, true, 'nor over its result, also after a redraw');
  buttonIn(page, footOf(page, invite), '关闭').fire('click');
  await flush();
  assert.equal(invite.hidden, true);
  assert.equal(formOf(page).hidden, false, 'the kept entry opens now');
  assert.ok(formOf(page).textContent.includes('A 上的会话'));
  buttonIn(page, footOf(page, formOf(page)), '取消').fire('click');
  await flush();
  assert.equal(formOf(page).hidden, true, 'and only once');
  assert.equal(callsOf(log, 'accept').length, 1);
});

test('a session entry whose directory lookup was sent before an accept and comes back during it is kept, not laid over the accept, and opens once after the add-friend dialog is closed', async t => {
  const slow = deferred(), gate = deferred(), lists = [slow.promise];
  const directory = { 'coda/machine@1': [{ id: 'a', spec: { name: '书房 A' }, status: {} }] };
  Object.defineProperty(directory, 'coda/thread@1', { get: () => lists.shift() ?? [{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }] });
  const { page, log } = await open(t, { machines: [B], directory, call: input => (input.control ? gate.promise : {}),
    args: { sessionShare: { kind: 'coda/thread@1', id: 'ta', title: 'A 上的会话', owner: 'a' } } });
  assert.equal(lists.length, 0, 'the lookup is out');
  page.button('添加好友').fire('click');
  const invite = scrims(page)[1];
  buttonIn(page, invite, '接受邀请').fire('click');
  const form = acceptForm(page, invite);
  pasteInvite(form, inviteCode());
  form.submit.fire('click');
  await flush();
  slow.resolve([{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }]);
  await flush();
  assert.equal(formOf(page).hidden, true, 'the late lookup does not open the grant form over the accept');
  assert.equal(invite.hidden, false);
  gate.resolve({ node: 'n9' });
  await flush();
  assert.ok(form.card.textContent.includes('已成为好友'));
  assert.equal(formOf(page).hidden, true);
  buttonIn(page, footOf(page, invite), '关闭').fire('click');
  await flush();
  assert.equal(formOf(page).hidden, false);
  assert.ok(formOf(page).textContent.includes('A 上的会话'));
  buttonIn(page, footOf(page, formOf(page)), '取消').fire('click');
  await flush();
  assert.equal(formOf(page).hidden, true, 'and only once');
  assert.deepEqual(callsOf(log, 'accept').map(([, machine]) => machine), ['b']);
});

test('a session lookup that starts first and comes back only after an accept and its handshake have both finished does not cover the result: it stays usable, and the entry opens once after the add-friend dialog is closed', async t => {
  const slow = deferred(), lists = [slow.promise];
  const directory = { 'coda/machine@1': [{ id: 'a', spec: { name: '书房 A' }, status: {} }] };
  Object.defineProperty(directory, 'coda/thread@1', { get: () => lists.shift() ?? [{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }] });
  const { page, log } = await open(t, { machines: [B], directory, call: input => (input.control ? { node: 'n9' } : {}),
    args: { sessionShare: { kind: 'coda/thread@1', id: 'ta', title: 'A 上的会话', owner: 'a' } } });
  assert.equal(lists.length, 0, 'the lookup is out');
  page.button('添加好友').fire('click');
  const invite = scrims(page)[1];
  buttonIn(page, invite, '接受邀请').fire('click');
  const form = acceptForm(page, invite);
  pasteInvite(form, inviteCode());
  form.submit.fire('click');
  await flush();
  assert.ok(form.card.textContent.includes('已成为好友'), 'accept and handshake are both over before the lookup answers');
  slow.resolve([{ id: 'ta', owner: 'a', spec: { title: 'A 上的会话' } }]);
  await flush();
  assert.equal(formOf(page).hidden, true, 'the late lookup does not lay the grant form over the result');
  assert.deepEqual([invite.hidden, invite.inert], [false, false], 'the result stays on top and usable');
  form.again.fire('click');
  assert.equal(form.paste.hidden, false, '再加一位 still works');
  buttonIn(page, footOf(page, invite), '取消').fire('click');
  await flush();
  assert.equal(formOf(page).hidden, false, 'the entry opens once the dialog is closed');
  assert.ok(formOf(page).textContent.includes('A 上的会话'));
  buttonIn(page, footOf(page, formOf(page)), '取消').fire('click');
  await flush();
  assert.equal(formOf(page).hidden, true, 'and only once');
  assert.deepEqual(callsOf(log, 'accept').map(([, machine]) => machine), ['b']);
});

test('a grant form laid over an idle 发红包 or 网络节点 is painted above it, not under the inert layer below; closing it brings the lower layer back usable with focus', async t => {
  const { page, log } = await openNetPage(t, { friendNodes: () => netRead([]) });
  const onContext = log.handlers.find(([type]) => type === 'context')[1];
  const lower = { 发红包: scrims(page)[5], 网络节点: scrims(page)[3] };
  for (const [name, scrim] of Object.entries(lower)) {
    page.all(n => n.tag === 'button' && (n.textContent === name || n.attrs['aria-label'] === name))[0].fire('click');
    await flush();
    assert.equal(scrim.hidden, false, name);
    onContext({ args: { sessionShare: { kind: 'coda/thread@1', id: 'ta', title: 'A 上的会话', memberId: 'a' } } });
    await flush();
    const form = formOf(page);
    assert.deepEqual([form.hidden, form.inert, scrim.inert], [false, false, true], name);
    assert.ok(Number(form.style.zIndex) > Number(scrim.style.zIndex), `${name}: the form (z ${form.style.zIndex}) is painted above (z ${scrim.style.zIndex})`);
    buttonIn(page, footOf(page, form), '取消').fire('click');
    await flush();
    assert.deepEqual([form.hidden, scrim.hidden, scrim.inert], [true, false, false], `${name}: back on the lower layer, usable`);
    assert.ok(page.all(n => n === document.activeElement, scrim).length === 1, `${name}: focus is back inside it`);
    headCloseOf(page, scrim).fire('click');
    assert.equal(scrim.hidden, true);
  }
});

test('machine recognition survives a lapsed personal certificate without enabling personal grants', async t => {
  const { page, log } = await open(t);
  const egg = { node: 'egg', author: FRIEND, machine: OTHER, certified: true, bound: false };
  feed(log, 'a', { friends: [egg] });
  await flush();
  assert.match(heroes(page)[0].textContent, /1 位已互认/);
  const [tile] = tiles(page);
  for (const text of [tile.textContent, tile.attrs['aria-label']]) {
    assert.match(text, /已互认/);
    assert.match(text, /个人授权待续签/);
    assert.doesNotMatch(text, /待互认/);
  }
  tile.fire('click');
  await flush();
  const detail = scrims(page)[0];
  assert.match(detail.textContent, /个人授权待续签/);
  assert.doesNotMatch(detail.textContent, /待互认|个人好友 · 全空间/);
  assert.equal(buttonIn(page, detail, '授予…').attrs.disabled, '');
  feed(log, 'a', { friends: [{ ...egg, bound: true }] });
  await flush();
  assert.doesNotMatch(tiles(page)[0].textContent + detail.textContent, /待续签/);
  assert.match(detail.textContent, /个人好友 · 全空间/);
  assert.equal(buttonIn(page, detail, '授予…').attrs.disabled, undefined);
  assert.deepEqual(log.calls, []);
});

test('machine recognition keeps conflicts, pending channels and offline members distinct', async t => {
  const { page, log } = await open(t, { machines: [A, B], offline: ['b'] });
  const egg = { node: 'egg', author: FRIEND, machine: OTHER, certified: true, bound: false };
  feed(log, 'a', { friends: [{ ...egg, conflict: true }, { ...egg, author: THIRD, node: 'new', machine: null }] });
  feed(log, 'b', { friends: [egg, { ...egg, node: 'waiting', machine: null }] });
  await flush();
  const [conflict, pending, bound] = tiles(page);
  assert.match(conflict.textContent, /密钥冲突/);
  assert.match(pending.textContent, /待互认/);
  assert.doesNotMatch(conflict.textContent + pending.textContent, /待续签/);
  assert.match(bound.textContent, /2 条连接（1 待互认）/);
  for (const text of ['已互认', '个人授权待续签', '离线']) assert.ok(bound.textContent.includes(text), text);
  bound.fire('click');
  await flush();
  const channels = channelsIn(page, scrims(page)[0]);
  assert.equal(channels.filter(c => c.textContent.includes('待互认')).length, 1);
  assert.ok(channels.some(c => c.textContent.includes('个人授权待续签') && c.textContent.includes('已互认')));
});

test('machine recognition never promotes pending records with only a machine key or incomplete certification', async t => {
  const { page, log } = await open(t);
  const pending = { machine: OTHER, author: FRIEND, bound: false };
  const friends = [
    { ...pending, node: 'missing' },
    { ...pending, node: 'unknown', certified: null },
    { ...pending, node: 'bare', certified: false },
    { ...pending, node: 'anonymous', certified: true, author: null },
    { ...pending, node: 'invalid', certified: true, author: 'not-a-key' },
    { node: 'missing-bound', machine: OTHER, author: FRIEND, certified: true },
  ];
  feed(log, 'a', { friends });
  await flush();
  assert.match(heroes(page)[0].textContent, /0 位已互认/);
  assert.match(heroes(page)[0].textContent, /3 待互认/);
  for (const tile of tiles(page)) {
    assert.match(tile.textContent, /待互认/);
    assert.doesNotMatch(tile.textContent, /已互认|待续签/);
  }
  tiles(page).find(tile => tile.textContent.includes(identityTitle(FRIEND))).fire('click');
  await flush();
  const detail = scrims(page)[0];
  assert.doesNotMatch(detail.textContent, /已互认|待续签/);
  assert.equal(channelsIn(page, detail).filter(c => c.textContent.includes('待互认')).length, 4);
});

// ---- 分享模型：正本在服务所在持有机的 coda/resource-grant@1（能力 model-use）；发现通知、接收与网关都由宿主原生处理，页面不发、不撤、不读任何通知 ----
// model-router 的来源（model-router/source@1）不再是可分享的模型：放进目录也不列、不读。
const MODEL = 'model-router/source@1', SRC = '3b8e1c52-1f0a-4f6e-9d7c-2a5b8c9d0e1f';
const OLD_HOST = '这台机器的 Coda 版本太旧，不能签发';
// 页面发给模块的模型通知消息（旧链路）：一条都不该有。
const modelNotices = log => log.sent.filter(s => ['models.list', 'models.announce', 'models.unannounce'].includes(s.msg.type));
const modelSource = (id, owner, spec = {}) => ({ id, owner, spec: { id: `s-${id.slice(0, 4)}`, name: 'Claude 主力', protocol: 'anthropic-messages', enabled: true, ...spec } });
const MODEL_DIRECTORY = { [MODEL]: [modelSource(SRC, 'b'), modelSource('aaaaaaaa-0000-4000-8000-000000000001', 'b', { name: '停用的', enabled: false }),
  modelSource('aaaaaaaa-0000-4000-8000-000000000002', 'a', { name: 'OpenAI 的', protocol: 'openai-completions' })] };
const modelGrantOn = (grantId, over = {}) => ({ grantId, resource: { kind: 'openai-completions', id: NATIVE, holder: 'b' }, subject: { kind: 'rootAuthor', key: FRIEND }, capability: 'model-use',
  conditions: {}, state: 'active', createdAt: 1, updatedAt: 1, ...over });
// 模块 models.targets 列出 B 上的原生服务 Magpie。
const MODEL_SHARE_REPLIES = { 'models.targets': () => [nativeService()] };

test('分享模型：类型筛选有「模型」，只列模块 models.targets 列的三种接口的原生服务（不列 model-router 的来源，也不读 model-router/source@1），写名称、协议、持有机；在持有机上按 { kind: 接口名, id, holder } 带 conditions {} 签发，不发任何通知，表单写明好友怎么看到', async t => {
  const SVC = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f';
  const services = [{ kind: 'openai-completions', id: SVC, holder: 'b', name: 'models/s-5c6d', title: 'Magpie', ref: 'magpie/openai', location: 'B', local: false, offline: false },
    { kind: 'gemini-generate', id: 'g-1', holder: 'b', name: 'models/s-g', title: 'Gemini', ref: 'x', location: 'B', local: false, offline: false }];
  const { page, log, form } = await openForm(t, { directory: MODEL_DIRECTORY, share: { 'models.targets': () => services },
    grants: (target, op, input) => (op === 'issue' ? modelGrantOn('gm2', { resource: input.resource, conditions: input.conditions }) : op === 'get' ? modelGrantOn('gm2', { resource: { kind: 'openai-completions', id: SVC, holder: 'b' } })
      : op === 'list' ? { grants: [] } : { status: 'not-found' }) });
  await flush();
  tabIn(page, form, '模型').fire('click');
  const picks = page.all(n => n.tag === 'button' && cls(n) === 'pick', form).map(n => n.textContent);
  assert.equal(picks.length, 1, picks.join(' | '));
  assert.ok(picks[0].includes('Magpie') && picks[0].includes('OpenAI Chat'), picks.join(' | '));
  assert.ok(!form.textContent.includes('Gemini') && !form.textContent.includes('Claude 主力'), form.textContent);
  assert.ok(!log.lists.includes(MODEL), '不读 model-router/source@1');
  pickIn(page, form, 'Magpie').fire('click');
  const foot = footOf(page, form).textContent;
  for (const part of [identityTitle(FRIEND), '模型 · Magpie', 'B', '调用模型 · 全部型号']) assert.ok(foot.includes(part), part);
  buttonIn(page, footOf(page, form), '授权调用').fire('click');
  await flush();
  const issued = log.calls.filter(c => c.op === 'issue');
  assert.deepEqual(issued.map(c => [c.machine, c.input]), [['b', { resource: { kind: 'openai-completions', id: SVC, holder: 'b' }, subject: { kind: 'rootAuthor', key: FRIEND }, capability: 'model-use',
    conditions: {} }]], '默认全部型号，显式带 conditions {}');
  assert.ok(issued[0].id, 'the call id is the requestId');
  assert.deepEqual(modelNotices(log), [], '宿主自动发通知，页面不发');
  assert.ok(form.textContent.includes('好友的 Coda 升级后，会在模型服务列表里直接看到这项服务，勾上就能用'), form.textContent);
});

test('分享模型：持有机在提交前离线了——选择器与底栏都按此刻的机器状态改成不可签发，不发 issue；回来后照常可签', async t => {
  const SVC = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f', offline = [];
  const services = [{ kind: 'openai-completions', id: SVC, holder: 'b', name: 'models/s-5c6d', title: 'Magpie', ref: 'magpie/openai', location: 'B', local: false, offline: false }];
  const { page, log, form } = await openForm(t, { offline, share: { ...MODEL_SHARE_REPLIES, 'models.targets': () => services },
    grants: (target, op, input) => (op === 'issue' ? modelGrantOn('gm3', { resource: input.resource, ...input.conditions && { conditions: input.conditions } }) : op === 'list' ? { grants: [] } : { status: 'not-found' }) });
  await flush();
  tabIn(page, form, '模型').fire('click');
  assert.ok(!('disabled' in pickIn(page, form, 'Magpie').attrs));
  assert.deepEqual(log.queries.filter(q => q.target.kind === RG && q.params?.limit === 1 && q.params.resource).map(q => [q.target.id, q.params.resource]), [['b', { kind: 'openai-completions' }]], '按原生种类探');
  pickIn(page, form, 'Magpie').fire('click');
  offline.push('b');
  await page.intervals[0]();
  await flush();
  const submit = () => buttonIn(page, footOf(page, form), '授权调用');
  assert.ok(submit().disabled && footOf(page, form).textContent.includes('持有机离线，暂不能签发'), footOf(page, form).textContent);
  submit().fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'issue'), []);
  offline.length = 0;
  await page.intervals[0]();
  await flush();
  assert.equal(submit().disabled, false, footOf(page, form).textContent);
});

test('分享模型：页面只在网关 B 上打开、服务在 A 上（不是这一页的成员）——经空间机器目录找到 A，列在 A 下，在 A 上签发（Level 80 不发 v2 通知），详情读 A 的授权簿列出它', async t => {
  const SVC = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f';
  const services = [{ kind: 'openai-completions', id: SVC, holder: 'a', name: 'models/s-5c6d', title: 'Magpie', ref: 'magpie/openai', location: '书房 A', local: false, offline: false }];
  const issued = [];
  const grants = (target, op, input) => {
    if (op === 'issue') { const one = modelGrantOn('gm4', { resource: input.resource, ...input.conditions && { conditions: input.conditions } }); issued.push(one); return one; }
    if (op === 'list') return { grants: target.id === 'a' && input.resource?.kind === 'openai-completions' && input.limit !== 1 ? issued : [] };
    return { status: 'not-found' };
  };
  const { page, log } = await open(t, { machines: [B], directory: { 'coda/machine@1': [{ id: 'a', spec: { name: '书房 A' }, status: { offline: false } }] },
    share: { ...MODEL_SHARE_REPLIES, 'models.targets': () => services }, grants });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0];
  buttonIn(page, detail, '授予…').fire('click');
  await flush();
  const form = formOf(page);
  tabIn(page, form, '模型').fire('click');
  const group = page.all(n => cls(n) === 'pick-group', form).find(one => page.all(n => cls(n) === 'pick-head', one)[0].children[0] === '书房 A');
  assert.ok(group && group.textContent.includes('Magpie') && group.textContent.includes('OpenAI Chat'), form.textContent);
  pickIn(page, form, 'Magpie').fire('click');
  buttonIn(page, footOf(page, form), '授权调用').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'issue').map(c => [c.machine, c.input.resource]), [['a', { kind: 'openai-completions', id: SVC, holder: 'a' }]]);
  assert.deepEqual(sentOf(log, 'models.announce'), [], 'Level 80：不经网关 B 发 v2 通知');
  assert.deepEqual(log.sent.filter(s => s.machine === 'a'), [], 'A 没装好友插件，从不被问');
  await flush();
  const row = listRows(page, detail).find(one => one.textContent.includes('Magpie'));
  assert.ok(row && row.textContent.includes('书房 A'), detail.textContent);
});

test('分享模型：空间里没装 model-router、也没有原生模型服务时页面照常，筛到「模型」写明没有可分享的模型，别的资源照常可选，不报读取故障', async t => {
  const { page, form } = await openForm(t, { directory: { [MODEL]: Object.assign(new Error('没有这个协议'), { code: 'not_found' }) }, share: { 'grants.targets': () => TARGETS } });
  await flush();
  assert.ok(pickIn(page, form, '书房的 Mac mini'), 'remote exec still offered');
  assert.equal(page.all(n => cls(n) === 'warn-box', form).length, 0, 'not a read failure');
  tabIn(page, form, '模型').fire('click');
  assert.ok(form.textContent.includes('空间里还没有可分享的模型'), form.textContent);
});

test('分享模型：签发结果不明时「查回」按 lookup-request 查持有机：不可达仍待确认，明确查无是结果无法确认', async t => {
  stubTimers(t);
  const lookups = [() => { throw refusedWith('peer_offline', 'B 离线'); }, () => ({ status: 'not-found' })];
  const { page, log, form } = await openForm(t, { share: MODEL_SHARE_REPLIES,
    grants: (target, op) => (op === 'issue' ? (() => { throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' }); })()
      : op === 'lookup-request' ? lookups.shift()() : { grants: [] }) });
  await flush();
  tabIn(page, form, '模型').fire('click');
  pickIn(page, form, 'Magpie').fire('click');
  buttonIn(page, footOf(page, form), '授权调用').fire('click');
  await flush();
  assert.ok(footOf(page, form).textContent.includes('结果待确认'));
  buttonIn(page, footOf(page, form), '查回').fire('click');
  await flush();
  assert.ok(footOf(page, form).textContent.includes('结果待确认') && footOf(page, form).textContent.includes('B 离线'), footOf(page, form).textContent);
  buttonIn(page, footOf(page, form), '查回').fire('click');
  await flush();
  assert.ok(footOf(page, form).textContent.includes('结果无法确认'), footOf(page, form).textContent);
  const [issue] = log.calls.filter(c => c.op === 'issue');
  assert.deepEqual(log.queries.filter(q => q.op === 'lookup-request').map(q => [q.target, q.params]), [[{ kind: RG, id: 'b' }, { requestId: issue.id }], [{ kind: RG, id: 'b' }, { requestId: issue.id }]]);
});

test('分享模型：好友详情列出「分享给 TA 的模型」及状态，没有补发；撤销只发给持有机 B，不请任何一台撤回通知，行变已撤销', async t => {
  let grant = modelGrantOn('gm1');
  const { page, log, detail } = await openPerson(t, { share: MODEL_SHARE_REPLIES,
    grants: (target, op) => {
      if (op === 'revoke') { grant = modelGrantOn('gm1', { state: 'revoked', revokedAt: 5 }); return grant; }
      return op === 'list' ? { grants: target.id === 'b' ? [grant] : [] } : { status: 'not-found' };
    } });
  await flush();
  const row = () => listRows(page, detail).find(one => one.textContent.includes('Magpie'));
  assert.ok(groupHeads(page, detail).includes('分享给 TA 的模型'));
  assert.equal(badgeOf(page, row()), '可用');
  assert.ok(row().textContent.includes('调用模型') && row().textContent.includes('持有机 B') && !row().textContent.includes('发现'), row().textContent);
  kebabOf(page, row()).fire('click');
  assert.ok(!menuItem(page, detail, '补发发现通知'), '没有补发');
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'revoke').map(c => [c.machine, c.input]), [['b', { grantId: 'gm1' }]]);
  assert.deepEqual(modelNotices(log), []);
  assert.equal(badgeOf(page, row()), '已撤销');
});

test('分享模型：签发后持有机上这份授权已撤销——表单留着如实写出，只能关闭', async t => {
  let issued = false;
  const { page, log, form } = await openForm(t, { share: MODEL_SHARE_REPLIES,
    grants: (target, op, input) => {
      if (op === 'issue') { issued = true; return modelGrantOn('gm1', { resource: input.resource, conditions: input.conditions }); }
      return op === 'list' ? { grants: issued && target.id === 'b' ? [modelGrantOn('gm1', { state: 'revoked', revokedAt: 5 })] : [] } : { status: 'not-found' };
    } });
  await flush();
  tabIn(page, form, '模型').fire('click');
  pickIn(page, form, 'Magpie').fire('click');
  buttonIn(page, footOf(page, form), '授权调用').fire('click');
  await flush();
  assert.equal(form.hidden, false);
  assert.ok(form.textContent.includes('授权已签发，但它在持有机上此刻已撤销') && !form.textContent.includes('勾上就能用'), form.textContent);
  assert.deepEqual(log.queries.filter(q => q.op === 'get').map(q => [q.target.id, q.params]), [['b', { grantId: 'gm1' }]]);
  assert.deepEqual(modelNotices(log), []);
  assert.equal(buttonIn(page, footOf(page, form), '授权调用').disabled, true);
  buttonIn(page, footOf(page, form), '关闭').fire('click');
  assert.equal(form.hidden, true);
});

test('分享模型：持有机 B 掉线后重读读不到，详情留着上次已知的授权行，标「持有机离线 / 状态待核实」', async t => {
  const offline = [];
  const { page, detail } = await openPerson(t, { offline, share: MODEL_SHARE_REPLIES,
    grants: (target, op) => (op === 'list' ? { grants: target.id === 'b' ? [modelGrantOn('gm1')] : [] } : { status: 'not-found' }) });
  await flush();
  const row = () => listRows(page, detail).find(one => one.textContent.includes('Magpie'));
  assert.equal(badgeOf(page, row()), '可用');
  offline.push('b');
  await page.intervals[0]();
  await flush();
  assert.ok(row(), 'the last known row stays');
  assert.equal(badgeOf(page, row()), '持有机离线 / 状态待核实');
});

test('分享模型 · 好友详情里的模型授权都不看通知：带 conditions 的可用、能改范围；低于 Level 80 读出的旧授权（不带 conditions）当前不可用、写明持有机要升级、只能撤销；都没有「发现同步待补」与补发，撤销不请网关撤回', async t => {
  const holder = 'x80', magpie = nativeGrant('g80', { resource: { kind: 'openai-completions', id: NATIVE, holder }, conditions: { models: ['gpt-x'] } });
  const orca = onHolder(holder, { grantId: 'g79', conditions: undefined }), revoked = [];
  const { page, log, detail } = await openOnHolder(t, holder, (target, op, input) => {
    if (op === 'revoke') { revoked.push(input.grantId); return { ...[magpie, orca].find(one => one.grantId === input.grantId), state: 'revoked', revokedAt: 5 }; }
    return op === 'list' ? { grants: target.id === holder ? [magpie, orca] : [] } : { status: 'not-found' };
  });
  const rowOf = text => listRows(page, detail).find(one => one.textContent.includes(text));
  assert.equal(listRows(page, detail).length, 2);
  assert.equal(badgeOf(page, rowOf('Magpie')), '可用');
  assert.equal(badgeOf(page, rowOf('Orca')), '当前不可用');
  assert.ok(rowOf('Orca').textContent.includes('持有机的 Coda 需要升级，好友才能收到'), rowOf('Orca').textContent);
  for (const name of ['Magpie', 'Orca']) assert.ok(!rowOf(name).textContent.includes('发现'), rowOf(name).textContent);
  kebabOf(page, rowOf('Orca')).fire('click');
  assert.ok(!menuItem(page, detail, '补发发现通知') && !menuItem(page, detail, '修改范围…') && menuItem(page, detail, '撤销'), '旧授权只能撤销');
  kebabOf(page, rowOf('Orca')).fire('click');
  kebabOf(page, rowOf('Magpie')).fire('click');
  assert.ok(!menuItem(page, detail, '补发发现通知') && menuItem(page, detail, '修改范围…'));
  menuItem(page, detail, '撤销').fire('click');
  await flush();
  assert.deepEqual([revoked, modelNotices(log)], [['g80'], []], '发现通知由持有机的宿主撤回');
});

test('分享模型 · 签发回执丢失期间授权被撤销：查回拿到 active 回执，页面仍向持有机核对——已撤销就写原因，不写「好友的 Coda 升级后…勾上就能用」', async t => {
  stubTimers(t);
  const holder = 'x80r', native = over => nativeGrant('g80r', { resource: { kind: 'openai-completions', id: NATIVE, holder }, conditions: {}, ...over });
  const { page, log, grantForm } = await openOnHolder(t, holder, (target, op) => {
    if (op === 'issue') throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' });
    if (op === 'lookup-request') return { status: 'found', operation: 'issue', outcome: { result: native() } };
    return op === 'list' ? { grants: target.id === holder ? [native({ state: 'revoked', revokedAt: 5 })] : [] } : { status: 'not-found' };
  });
  const form = await grantForm();
  buttonIn(page, footOf(page, form), '授权调用').fire('click');
  await flush();
  buttonIn(page, footOf(page, form), '查回').fire('click');
  await flush();
  assert.ok(log.queries.some(q => q.op === 'get'), '查回后向持有机核对现态');
  assert.ok(form.textContent.includes('已撤销') && !form.textContent.includes('勾上就能用'), form.textContent);
  assert.deepEqual(sentOf(log, 'models.announce'), []);
});

test('收到的模型：两台收到同一服务只计一次，显示最新名字、接口和启用入口，不声称可用', async t => {
  const service = { api: 'openai-completions', holder: 'rig', id: NATIVE };
  const { page, log, detail } = await openPerson(t, { share: { 'models.received': (msg, machine) => {
    assert.equal(msg.author, FRIEND);
    return { services: [{ ...service, version: machine === 'a' ? 2 : 1, name: machine === 'a' ? 'Huihui' : '旧名' }], truncated: false };
  } } });
  tabIn(page, detail, 'TA 授给我').fire('click');
  assert.equal(tabIn(page, detail, 'TA 授给我').textContent, 'TA 授给我1');
  assert.match(detail.textContent, /好友 · Huihui/);
  tabIn(page, detail, '模型').fire('click');
  const rows = listRows(page, detail);
  assert.equal(rows.length, 1);
  assert.match(rows[0].textContent, /OpenAI Chat.*OpenCode.*已收到通知/);
  assert.doesNotMatch(rows[0].textContent, /可用|撤销|旧名/);
  assert.deepEqual(modelNotices(log), []);
});

test('收到的模型：读失败或截断时不把未知显示成零', async t => {
  const { page, detail } = await openPerson(t, { share: { 'models.received': byMachine({
    a: () => { throw new Error('不可达'); }, b: { services: [], truncated: true },
  }) } });
  tabIn(page, detail, 'TA 授给我').fire('click');
  assert.doesNotMatch(detail.textContent, /TA 授给我0|还没有授给你/);
  tabIn(page, detail, '模型').fire('click');
  assert.match(detail.textContent, /模型分享通知未读全/);
  assert.doesNotMatch(detail.textContent, /TA 分享给我的模型0/);
});

test('收到的模型：一台离线时保留另一台的通知，部分计数与完整计数有别', async t => {
  const { page, detail } = await openPerson(t, { offline: ['b'], share: {
    'models.received': () => ({ services: [{ api: 'openai-responses', holder: 'rig', id: NATIVE, name: '测试', version: 1 }], truncated: false }),
  } });
  tabIn(page, detail, 'TA 授给我').fire('click');
  assert.match(detail.textContent, /TA 授给我1[+]/);
  assert.match(detail.textContent, /OpenAI Responses.*Codex.*模型分享通知未读全/);
});

test('收到的模型：接收身份切换后，旧身份迟到的通知不能进入新详情', async t => {
  const gate = deferred();
  const { page, log } = await open(t, { share: { 'models.received': msg => msg.recipient === AUTHOR
    ? gate.promise : { services: [], truncated: false } } });
  feed(log, 'a', { friends: [PERSON('n1')] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0];
  tabIn(page, detail, 'TA 授给我').fire('click');
  tabIn(page, detail, '模型').fire('click');
  assert.match(detail.textContent, /正在读取模型分享通知/);
  assert.doesNotMatch(detail.textContent, /TA 授给我0|TA 分享给我的模型0/);
  feed(log, 'a', { friends: [PERSON('n1')] }, ME2);
  await flush();
  gate.resolve({ services: [{ api: 'anthropic-messages', id: NATIVE, holder: 'rig', version: 7, name: '旧身份服务' }], truncated: false });
  await flush();
  assert.match(detail.textContent, /暂未收到模型分享通知/);
  assert.doesNotMatch(detail.textContent, /旧身份服务/);
});

test('收到的模型：完整的空列表只表示没有收到通知', async t => {
  const { page, detail } = await openPerson(t);
  tabIn(page, detail, 'TA 授给我').fire('click');
  tabIn(page, detail, '模型').fire('click');
  assert.match(detail.textContent, /暂未收到模型分享通知/);
});

// ---- 按型号授权：原生服务的 model-use 带 conditions（{} 全部型号、{ models } 指定型号），改范围走 update-scope ----
const NATIVE = '5c6d7e8f-9a0b-4c1d-8e2f-3a4b5c6d7e8f', POLICY = 'model-router/policy@1';
const nativeService = (holder = 'b', location = 'B') => ({ kind: 'openai-completions', id: NATIVE, holder, name: 'models/s-5c6d', title: 'Magpie', ref: 'magpie/openai', location, local: false, offline: false });
const nativeGrant = (grantId, over = {}) => modelGrantOn(grantId, { resource: { kind: 'openai-completions', id: NATIVE, holder: 'b' }, ...over });
// 签发答回带上请求里的 conditions；list 只答空。
const issuing = grantId => (target, op, input) => (op === 'issue' ? modelGrantOn(grantId, { resource: input.resource, ...(input.conditions ? { conditions: input.conditions } : {}) })
  : op === 'list' ? { grants: [] } : { status: 'not-found' });
const scopeRadios = (page, form) => page.all(n => n.tag === 'input' && n.attrs.type === 'radio' && n.attrs.name === 'model-scope', form);
const modelBoxes = (page, form) => page.all(n => n.tag === 'input' && n.attrs.type === 'checkbox', form);
const modelText = (page, form) => page.all(n => n.tag === 'textarea' && n.attrs['aria-label'] === '型号 ID', form)[0];
const issuesOf = log => log.calls.filter(c => c.op === 'issue').map(c => [c.machine, c.input.conditions]);

test('按型号授权：选原生服务后有「全部型号」「指定型号」；型号列表经 model-router/policy@1 的 models 读（持有机那台的策略记录优先），全部型号签 conditions {}，指定型号签 { models }', async t => {
  const policies = [{ id: 'pa', owner: 'a', spec: {} }, { id: 'pb', owner: 'b', spec: {} }];
  const { page, log, form } = await openForm(t, { directory: { [POLICY]: policies }, modelIds: () => ({ ids: ['gpt-x', 'strata/qwen4'] }),
    share: { ...MODEL_SHARE_REPLIES, 'models.targets': () => [nativeService()] }, grants: issuing('gm5') });
  await flush();
  tabIn(page, form, '模型').fire('click');
  pickIn(page, form, 'Magpie').fire('click');
  await flush();
  assert.deepEqual(log.queries.filter(q => q.target.kind === POLICY).map(q => [q.target.id, q.op, q.params]), [['pb', 'models', { leafId: NATIVE }]], '持有机 B 的策略记录先问，问成就不问别台');
  const [all, some] = scopeRadios(page, form);
  assert.ok('checked' in all.attrs && !('disabled' in some.attrs), '默认全部型号，指定型号可选');
  assert.ok(footOf(page, form).textContent.includes('调用模型 · 全部型号'), footOf(page, form).textContent);
  some.fire('change');
  assert.deepEqual(modelBoxes(page, form).map(n => n.parentNode.textContent), ['gpt-x', 'strata/qwen4']);
  const submit = () => buttonIn(page, footOf(page, form), '授权调用');
  assert.ok(submit().disabled && form.textContent.includes('至少选一个型号'), '指定型号却一个没选不能提交');
  modelBoxes(page, form)[1].fire('change', { target: { checked: true } });
  assert.ok(footOf(page, form).textContent.includes('调用模型 · strata/qwen4'), footOf(page, form).textContent);
  submit().fire('click');
  await flush();
  assert.deepEqual(issuesOf(log), [['b', { models: ['strata/qwen4'] }]]);
  assert.deepEqual(log.calls.find(c => c.op === 'issue').input.resource, { kind: 'openai-completions', id: NATIVE, holder: 'b' });
  assert.deepEqual(sentOf(log, 'models.announce'), []);
  assert.ok(form.textContent.includes('好友的 Coda 升级后，会在模型服务列表里直接看到这项服务，勾上就能用'), form.textContent);
});

const pasteInto = (node, value) => { node.value = value; node.fire('input', { target: node, inputType: 'insertFromPaste' }); };
const ORCA = '9a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d';
const orcaService = { ...nativeService(), id: ORCA, title: 'Orca', name: 'models/s-9a0b' };

test('按型号授权：粘贴 coda://<接口名>/<UUID>?model=<型号>（型号里的 / 编码成 %2F）——选中这项服务、切到「指定型号」并预选解码后的型号，签发带上它', async t => {
  const { page, log, form } = await openForm(t, { directory: { [POLICY]: [{ id: 'pb', owner: 'b', spec: {} }] }, modelIds: () => ({ ids: ['gpt-x', 'strata/qwen4-35b-a3b-ud-iq4-xs'] }),
    share: { ...MODEL_SHARE_REPLIES, 'models.targets': () => [nativeService()] }, grants: issuing('gm7') });
  await flush();
  pasteInto(inputIn(page, form, '搜索资源'), `coda://openai-completions/${NATIVE.toUpperCase()}?model=strata%2Fqwen4-35b-a3b-ud-iq4-xs`);
  await flush();
  assert.ok(form.textContent.includes('Magpie') && !inputIn(page, form, '搜索资源'), '选中了这项服务（选择器收起）');
  assert.ok('checked' in scopeRadios(page, form)[1].attrs, '切到指定型号');
  assert.deepEqual(modelBoxes(page, form).filter(n => 'checked' in n.attrs).map(n => n.parentNode.textContent), ['strata/qwen4-35b-a3b-ud-iq4-xs']);
  buttonIn(page, footOf(page, form), '授权调用').fire('click');
  await flush();
  assert.deepEqual(issuesOf(log), [['b', { models: ['strata/qwen4-35b-a3b-ud-iq4-xs'] }]]);
});

test('按型号授权：逐字输入完整的引用（含 ?model=）只当搜索词——不选中、搜索框不收起；按回车确认才应用', async t => {
  const { page, form } = await openForm(t, { share: { ...MODEL_SHARE_REPLIES, 'models.targets': () => [nativeService()] }, grants: issuing('gm9') });
  await flush();
  const ref = `coda://openai-completions/${NATIVE}?model=gpt-x`, search = inputIn(page, form, '搜索资源');
  for (let n = 1; n <= ref.length; n++) {
    type(search, ref.slice(0, n));
    assert.equal(inputIn(page, form, '搜索资源'), search, `输入到第 ${n} 个字符，搜索框还在`);
  }
  await flush();
  assert.equal(search.value, ref);
  assert.ok(groupHeads(page, form).includes('选择资源'), '没有选中资源');
  assert.equal(scopeRadios(page, form).length, 0);
  let prevented = false;
  search.fire('keydown', { key: 'Enter', preventDefault: () => { prevented = true; } });
  await flush();
  assert.ok(prevented && !inputIn(page, form, '搜索资源') && form.textContent.includes('Magpie'), form.textContent);
  assert.ok('checked' in scopeRadios(page, form)[1].attrs);
  assert.equal(modelText(page, form).value, 'gpt-x', '型号列表拿不到时手动填写，预填回车确认的型号');
});

test('按型号授权：粘贴引用选中服务后点「更换」——搜索框已清空、不会被选回原来的服务，能换成另一个服务', async t => {
  const { page, log, form } = await openForm(t, { share: { ...MODEL_SHARE_REPLIES, 'models.targets': () => [nativeService(), orcaService] }, grants: issuing('gm10') });
  await flush();
  pasteInto(inputIn(page, form, '搜索资源'), `coda://openai-completions/${NATIVE}?model=gpt-x`);
  await flush();
  page.all(n => n.tag === 'button' && n.textContent === '更换', form).at(-1).fire('click'); // 资源一行的「更换」（第一个是授予对象的）
  await flush();
  const search = inputIn(page, form, '搜索资源');
  assert.equal(search.value, '', '引用输入已清空');
  assert.ok(pickIn(page, form, 'Magpie') && pickIn(page, form, 'Orca'), '选择器回来了，没被选回 Magpie');
  pickIn(page, form, 'Orca').fire('click');
  await flush();
  assert.ok('checked' in scopeRadios(page, form)[0].attrs, '新选的服务从全部型号起');
  buttonIn(page, footOf(page, form), '授权调用').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'issue').map(c => [c.input.resource.id, c.input.conditions]), [[ORCA, {}]]);
});

test('按型号授权：拿不到型号列表（空间里没装 model-router，或问不成）就退为手动填写型号 ID，粘贴预填的型号保留；每行一个，按填的签发', async t => {
  const { page, log, form } = await openForm(t, { share: { ...MODEL_SHARE_REPLIES, 'models.targets': () => [nativeService()] }, grants: issuing('gm8') });
  await flush();
  pasteInto(inputIn(page, form, '搜索资源'), `coda://openai-completions/${NATIVE}?model=gpt-x`);
  await flush();
  const text = modelText(page, form);
  assert.ok(text && form.textContent.includes('读不到这个服务的型号列表') && form.textContent.includes('请手动填写型号 ID'), form.textContent);
  assert.equal(text.value, 'gpt-x', '预填的型号保留');
  assert.deepEqual(modelBoxes(page, form), []);
  type(text, 'gpt-x\n  strata/qwen4 \n\n');
  buttonIn(page, footOf(page, form), '授权调用').fire('click');
  await flush();
  assert.deepEqual(issuesOf(log), [['b', { models: ['gpt-x', 'strata/qwen4'] }]]);
});

// 持有机 X 不在这一页（经空间机器目录补进来）：每测用自己的 X，页面模块按持有机记下的信号不串到别的测试。
// 已有的授权放在它的另一项服务 Orca 上（Magpie 才不是「已授给 TA」）。
async function openOnHolder(t, holder, grants) {
  const { page, log } = await open(t, { machines: [B], directory: { 'coda/machine@1': [{ id: holder, spec: { name: `持有机 ${holder}` }, status: { offline: false } }] },
    share: { ...MODEL_SHARE_REPLIES, 'models.targets': () => [nativeService(holder, `持有机 ${holder}`), { ...orcaService, holder, location: `持有机 ${holder}` }] }, grants });
  feed(log, 'b', { friends: [PERSON('n2')] });
  await flush();
  tiles(page)[0].fire('click');
  await flush();
  const detail = scrims(page)[0];
  const grantForm = async () => {
    buttonIn(page, detail, '授予…').fire('click');
    await flush();
    const form = formOf(page);
    tabIn(page, form, '模型').fire('click');
    pickIn(page, form, 'Magpie').fire('click');
    await flush();
    return form;
  };
  return { page, log, detail, grantForm };
}
const onHolder = (holder, over = {}) => modelGrantOn('gh', { resource: { kind: 'openai-completions', id: ORCA, holder }, ...over });

test('按型号授权 · 低于 Level 80 的只读信号：持有机的授权簿读出不带 conditions 的模型授权——这台的服务在选择器里写「这台机器的 Coda 版本太旧，不能签发」，选不了、不发 issue；这份旧授权显示全部型号、不能改范围', async t => {
  const { page, log, detail } = await openOnHolder(t, 'x79', (target, op, input) => (op === 'list'
    ? { grants: target.id === 'x79' && input.resource?.kind === 'openai-completions' ? [onHolder('x79', { conditions: undefined })] : [] } : { status: 'not-found' }));
  const row = listRows(page, detail).find(one => one.textContent.includes('Orca'));
  assert.ok(row.textContent.includes('全部型号'), detail.textContent);
  kebabOf(page, row).fire('click');
  assert.ok(!menuItem(page, detail, '修改范围…') && menuItem(page, detail, '撤销'), '旧授权改不了范围');
  kebabOf(page, row).fire('click');
  buttonIn(page, detail, '授予…').fire('click');
  await flush();
  const form = formOf(page);
  tabIn(page, form, '模型').fire('click');
  const pick = pickIn(page, form, 'Magpie');
  assert.ok('disabled' in pick.attrs && pick.textContent.includes(OLD_HOST), pick.textContent);
  assert.deepEqual(issuesOf(log), []);
});

test('按型号授权 · 授权簿还空着的旧持有机明确答「不能附 conditions」：指定型号、全部型号都写「这台机器的 Coda 版本太旧，不能签发」，不改成不带 conditions 重签', async t => {
  const { page, log, grantForm } = await openOnHolder(t, 'x79b', (target, op) => {
    if (op === 'issue') throw Object.assign(new Error('openai-completions 的能力 model-use 没有声明条件，不能附 conditions'), { code: 'invalid_input', effects: 'none' });
    return op === 'list' ? { grants: [] } : { status: 'not-found' };
  });
  const form = await grantForm();
  scopeRadios(page, form)[1].fire('change');
  type(modelText(page, form), 'gpt-x');
  buttonIn(page, footOf(page, form), '授权调用').fire('click');
  await flush();
  assert.deepEqual(issuesOf(log), [['x79b', { models: ['gpt-x'] }]], '指定型号被拒：不重签');
  assert.ok(form.hidden === false && form.textContent.includes(OLD_HOST), form.textContent);
  scopeRadios(page, form)[0].fire('change');
  buttonIn(page, footOf(page, form), '授权调用').fire('click');
  await flush();
  assert.deepEqual(issuesOf(log).slice(1), [['x79b', {}]], '全部型号被拒：只签这一次，不改成不带 conditions 重签');
  assert.ok(form.hidden === false && form.textContent.includes(OLD_HOST), form.textContent);
});

test('按型号授权 · Level 80 的持有机（授权簿读出带 conditions 的授权）遇到普通的 invalid_input：照实写出，不记成旧宿主、不重签；改选全部型号照常带 {}', async t => {
  const { page, log, grantForm } = await openOnHolder(t, 'x80', (target, op, input) => {
    if (op === 'issue' && input.conditions?.models) throw Object.assign(new Error('conditions 不合 openai-completions 的能力 model-use 声明的条件：/models/0 must NOT have more than 200 characters'), { code: 'invalid_input', effects: 'none' });
    if (op === 'issue') return onHolder('x80', { grantId: 'g2', conditions: input.conditions });
    return op === 'list' ? { grants: target.id === 'x80' && input.resource?.kind === 'openai-completions' ? [onHolder('x80', { conditions: {} })] : [] } : { status: 'not-found' };
  });
  const form = await grantForm();
  scopeRadios(page, form)[1].fire('change');
  type(modelText(page, form), 'gpt-x');
  buttonIn(page, footOf(page, form), '授权调用').fire('click');
  await flush();
  assert.deepEqual(issuesOf(log), [['x80', { models: ['gpt-x'] }]]);
  assert.ok(form.textContent.includes('must NOT have more than 200 characters') && !form.textContent.includes(OLD_HOST), form.textContent);
  assert.ok(!('disabled' in scopeRadios(page, form)[1].attrs));
  scopeRadios(page, form)[0].fire('change');
  buttonIn(page, footOf(page, form), '授权调用').fire('click');
  await flush();
  assert.deepEqual(issuesOf(log).slice(1), [['x80', {}]]);
});

test('按型号授权 · 列表与改范围：旧授权（Level 80 读作 conditions {}）显示「全部型号」，限定型号的列出型号、多了折叠成「N 个型号」；「修改范围…」经持有机的 update-scope 改，行以持有机的答复为准，紧接着的重读失败也显示新范围', async t => {
  const many = ['m1', 'm2', 'm3', 'm4', 'm5'];
  let legacy = nativeGrant('gl', { conditions: {} }), listFails = false;
  const scoped = nativeGrant('gs', { conditions: { models: many } });
  const { page, log, detail } = await openPerson(t, { directory: { [POLICY]: [{ id: 'pb', owner: 'b', spec: {} }] }, modelIds: () => ({ ids: ['m1', 'gpt-x'] }),
    share: { ...MODEL_SHARE_REPLIES, 'models.targets': () => [nativeService()] },
    grants: (target, op, input) => {
      // 持有机答的才算数：它把型号倒过来存，行上写的是它答的顺序。
      if (op === 'update-scope') return (legacy = { ...legacy, conditions: input.conditions.models ? { models: [...input.conditions.models].reverse() } : {}, updatedAt: 9 });
      if (op !== 'list') return { status: 'not-found' };
      if (listFails && input.resource?.kind && !input.resource.kind.includes('/')) throw Object.assign(new Error('持有机忙'), { code: 'service_unavailable' });
      return { grants: target.id === 'b' && input.resource?.kind === 'openai-completions' ? [legacy, scoped] : [] };
    } });
  await flush();
  const rowOf = grantId => listRows(page, detail).find(one => one.textContent.includes('Magpie') && (grantId === 'gs') === one.textContent.includes('5 个型号'));
  assert.ok(rowOf('gl').textContent.includes('全部型号'), detail.textContent);
  const folded = page.all(n => n.tag === 'details', rowOf('gs'))[0];
  assert.equal(page.all(n => n.tag === 'summary', folded)[0].textContent, '5 个型号');
  assert.deepEqual(page.all(n => n.tag === 'li', folded).map(n => n.textContent), many, '展开看全部');
  const edit = async () => { kebabOf(page, rowOf('gl')).fire('click'); menuItem(page, detail, '修改范围…').fire('click'); await flush(); return formOf(page); };
  let form = await edit();
  assert.ok('checked' in scopeRadios(page, form)[0].attrs, '旧授权按全部型号起');
  scopeRadios(page, form)[1].fire('change');
  modelBoxes(page, form)[1].fire('change', { target: { checked: true } });
  modelBoxes(page, form)[0].fire('change', { target: { checked: true } });
  listFails = true;
  buttonIn(page, footOf(page, form), '保存范围').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'update-scope').map(c => [c.machine, c.input, Boolean(c.id)]), [['b', { grantId: 'gl', conditions: { models: ['gpt-x', 'm1'] } }, true]],
    '只发给持有机 B，只写 conditions，调用 id 即 requestId');
  assert.equal(form.hidden, true);
  await flush();
  assert.ok(rowOf('gl').textContent.includes('型号：m1、gpt-x'), `重读失败也显示持有机答的新范围：${rowOf('gl').textContent}`);
  assert.equal(badgeOf(page, rowOf('gl')), '持有机离线 / 状态待核实');
  // 再改回全部型号（conditions 是 {}）；之后读成的再校准。
  listFails = false;
  form = await edit();
  assert.deepEqual(modelBoxes(page, form).filter(n => 'checked' in n.attrs).map(n => n.parentNode.textContent), ['m1', 'gpt-x'], '从持有机此刻的范围起');
  scopeRadios(page, form)[0].fire('change');
  buttonIn(page, footOf(page, form), '保存范围').fire('click');
  await flush();
  assert.deepEqual(log.calls.filter(c => c.op === 'update-scope').map(c => c.input).at(-1), { grantId: 'gl', conditions: {} });
  await flush();
  assert.ok(rowOf('gl').textContent.includes('全部型号') && badgeOf(page, rowOf('gl')) !== '持有机离线 / 状态待核实', '读成了：按持有机校准，不再待核实');
});

test('按型号授权 · 改范围查回的历史回执比详情里已读到的旧：不覆盖，详情仍显示更新的范围', async t => {
  stubTimers(t);
  // 详情读到的是更新的一份（updatedAt 20）；改范围首发结果不明，查回命中的是更早的那次回执（updatedAt 9）；之后的重读失败，只看快照。
  const newer = nativeGrant('gl', { conditions: { models: ['new-model'] }, updatedAt: 20 });
  const older = nativeGrant('gl', { conditions: { models: ['old-model'] }, updatedAt: 9 });
  let listFails = false;
  const { page, detail } = await openPerson(t, { share: { ...MODEL_SHARE_REPLIES, 'models.targets': () => [nativeService()] },
    grants: (target, op, input) => {
      if (op === 'update-scope') throw Object.assign(new Error('等不到回应'), { code: 'timeout', effects: 'unknown' });
      if (op === 'lookup-request') return { status: 'found', operation: 'update-scope', outcome: { result: older } };
      if (op !== 'list') return { status: 'not-found' };
      if (listFails && !input.resource?.kind?.includes('/')) throw Object.assign(new Error('持有机忙'), { code: 'service_unavailable' });
      return { grants: target.id === 'b' && input.resource?.kind === 'openai-completions' ? [newer] : [] };
    } });
  await flush();
  const row = () => listRows(page, detail).find(one => one.textContent.includes('Magpie'));
  assert.ok(row().textContent.includes('型号：new-model'), row().textContent);
  kebabOf(page, row()).fire('click');
  menuItem(page, detail, '修改范围…').fire('click');
  await flush();
  const form = formOf(page);
  scopeRadios(page, form)[0].fire('change');
  buttonIn(page, footOf(page, form), '保存范围').fire('click');
  await flush();
  assert.ok(footOf(page, form).textContent.includes('结果待确认'), footOf(page, form).textContent);
  listFails = true;
  buttonIn(page, footOf(page, form), '查回').fire('click');
  await flush();
  assert.equal(form.hidden, true, '查回命中即结案');
  assert.ok(row().textContent.includes('型号：new-model') && !row().textContent.includes('old-model'), row().textContent);
});

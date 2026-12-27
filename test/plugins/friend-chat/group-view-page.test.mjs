// 群管理页（plugins/friend-chat/view/app.mjs）在假 DOM 里跑：分区与提示、本人各台机器的合并与自动选机器、各写动作发出的消息、退群二次确认、
// 证书过期时的停用与提示、外来文字只当文字渲染（假 DOM 的 innerHTML 一律抛错）；群名就地编辑（×/✓、键盘、失焦、组字、重画）、
// 新建 / 邀请 / 按公钥拉黑 / 退群的「左取消右动作」、写在途的保护，以及明确拒绝与超时未决分开、未决按身份与行核对后才放开。
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { deferred, flush, openPage } from '../view-dom.mjs';

const key = digit => `ed25519:${digit.repeat(32)}`;
const [ME, BOB, CAROL, STRANGER, DAVE] = ['a1', 'b2', 'c3', 'd4', 'e5'].map(key);
const GROUP = `grp:${'1'.repeat(32)}`, LEFT = `grp:${'2'.repeat(32)}`, INVITED = `grp:${'3'.repeat(32)}`;
const A = { id: 'a', name: '工作 Mac' }, B = { id: 'b', name: '家里 Mac' };
const BAD = '<img src=x onerror=alert(1)>';

const snapshot = (extra = {}) => ({
  v: 2, root: ME, certActive: true, provideSessions: true,
  groups: [
    { group: GROUP, title: '小组', active: true,
      members: [{ author: ME, name: '我自己', self: true, link: null, blocked: false },
        { author: BOB, name: 'Bob', self: false, link: 'ready', blocked: false },
        { author: STRANGER, name: '路人', self: false, link: 'none', blocked: false }],
      neighbors: { [ME]: [{ author: BOB, name: 'Bob' }], [BOB]: [{ author: ME, name: '我自己' }, { author: STRANGER, name: '路人' }] }, incoming: [] },
    { group: LEFT, title: '旧群', active: false, members: [{ author: BOB, name: 'Bob', self: false, link: 'ready', blocked: false }], neighbors: {}, incoming: [] },
  ],
  pendingInvites: [{ group: INVITED, title: '新朋友群', inviter: { author: BOB, name: 'Bob' } }],
  friends: [{ author: BOB, name: 'Bob' }, { author: CAROL, name: 'Carol' }],
  blocked: [{ author: STRANGER, since: 1_800_000_000_000, name: '路人' }],
  ...extra,
});

// 严格多机的 window.coda：postMessage 必须指明 machine；`answer[type]` 给每台的回复（抛错是失败，带 effects 就原样转给页面，
// 没带就省略；永不返回是没有回应，过了页面的等待时限才返回是晚到的回复）。
// post[type] 单独控制发送，模块回执由用例通过 page.reply 投递。
// 缺省只有 `machine` 一台真的机器；给了几台而没写 `multi` 时，别的只是「另一个个人身份」的代号：`swapTo` 换过去，快照的 root 换成那个身份的，
// 记下的 machine 是代号（个人写入按它带的 expectedRoot 认，expectedRoot 还原成原来的）。`multi: true` 才是同一个人真有几台。
async function open(t, { machines = [A], machine = machines[0], multi = false, answer = {}, post = {}, data = snapshot(), seal } = {}) {
  const log = { sent: [] }, aliases = new Map();
  let virtual = machine.id;
  const aliasOf = (id, root) => {
    if (multi || id === machine.id || !root) return root;
    const alias = `ed25519:${id.charCodeAt(0).toString(16)}${root.slice(10)}`;
    aliases.set(alias, { id, root });
    return alias;
  };
  const holder = {};
  const handlers = { ...Object.fromEntries(['groupCreate', 'groupInvite', 'groupAcceptInvite', 'groupDeclineInvite', 'groupRename', 'groupLeave', 'groupBlock', 'groupUnblock', 'friend-request-dismiss'].map(name => [name, () => ({})])),
    groupSnapshot: () => data, ...answer };
  const coda = {
    machine, machines: multi ? machines : [machine], header: async () => {}, ...(seal ? { sealFriendInvite: seal } : {}),
    postMessage(msg, options) {
      if (!options?.machine) throw new Error('postMessage 须指明 machine');
      const owner = aliases.get(msg.payload?.expectedRoot), id = multi ? options.machine : owner?.id ?? (msg.payload ? machine.id : virtual);
      const seen = owner ? { ...msg, payload: { ...msg.payload, expectedRoot: owner.root } } : msg;
      log.sent.push({ msg: seen, machine: id });
      if (post[msg.type]) return post[msg.type](options.machine);
      const handler = handlers[msg.type];
      setImmediate(async () => {
        let reply;
        try {
          const value = await handler(seen.payload ?? seen, id);
          reply = { ok: true, value: msg.type === 'groupSnapshot' ? { ...value, root: aliasOf(id, value.root) } : value };
        } catch (e) { reply = { ok: false, error: e.message, code: e.code, ...('effects' in e ? { effects: e.effects } : {}) }; }
        holder.page.reply({ type: 'reply', rid: msg.rid, ...reply }, { id: options.machine });
      });
      return Promise.resolve();
    },
  };
  holder.page = await openPage(t, 'plugins/friend-chat/view/app.mjs', coda);
  await flush();
  holder.page.swap = id => { virtual = id; };
  return { page: holder.page, log };
}
const personal = new Set(['groupCreate', 'groupInvite', 'groupAcceptInvite', 'groupDeclineInvite', 'groupRename', 'groupLeave']);
const sentOf = (log, type) => log.sent.filter(one => one.msg.type === type).map(one => {
  const { type: _t, rid: _r, ...input } = one.msg;
  if (!personal.has(type)) return [input, one.machine];
  assert.deepEqual(Object.keys(input), ['payload'], '个人写入不留旧端可执行的顶层字段');
  const { expectedRoot, ...fields } = input.payload;
  assert.match(expectedRoot, /^ed25519:[a-f0-9]{64}$/);
  return [fields, one.machine];
});
const buttons = (page, label) => page.all(n => n.tag === 'button' && n.textContent === label);
const disabled = node => 'disabled' in node.attrs;
const inputOf = (page, placeholder) => page.all(n => n.tag === 'input' && n.attrs.placeholder === placeholder)[0];
const click = async (page, label, index = 0) => { buttons(page, label)[index].click(); await flush(); };
const groupHead = (page, title) => page.all(n => n.tag === 'button' && n.children.some(c => c.textContent === title))[0];
const openGroup = async (page, title) => { groupHead(page, title).click(); await flush(); };
const labeled = (page, label) => page.all(n => n.attrs['aria-label'] === label && n.isConnected)[0];
const titleInput = page => labeled(page, '群名');
// 像人在框里打字：先聚焦，改值，发 input 事件（页面不因输入重画）。
const type = (node, value) => { node.focus(); node.value = value; node.fire('input'); };
const press = async (node, key, extra = {}) => { const event = { key, prevented: false, preventDefault() { event.prevented = true; }, ...extra }; node.fire('keydown', event); await flush(); return event; };
// 焦点离开到 to（null 为页面别处）：浏览器发 blur 时 activeElement 是 body、去处只在 relatedTarget 里，之后才落到 to。
const blur = async (node, to = null) => { globalThis.document.activeElement = null; node.fire('blur', { relatedTarget: to }); globalThis.document.activeElement = to; await flush(); };
const order = (node, labels) => node.parentNode.children.filter(c => typeof c !== 'string' && c.tag === 'button').map(c => c.attrs['aria-label'] ?? c.textContent).filter(l => labels.includes(l));

test('分区：待处理邀请带「可见历史」提示与同意 / 拒绝，群列表标已退群只读，拉黑名单含非好友公钥与提示', async t => {
  const { page, log } = await open(t);
  assert.deepEqual(sentOf(log, 'groupSnapshot'), [[{}, 'a']]);
  const text = page.text();
  for (const expected of ['待处理的群邀请', '新朋友群', '邀请人：Bob', '接受加入后可见邻居保留的历史消息', '我的群聊', '小组', '旧群', '已退群（只读历史）', '拉黑名单', '路人', STRANGER,
    '拉黑将拦截该公钥的全部好友入口、隐藏其发言并不再转发，不代替移除好友', '个人证书有效']) assert.ok(text.includes(expected), `页面里要有：${expected}`);
  assert.equal(page.all(n => n.tag === 'select').length, 0, '只有一台机器时不显示机器切换');
  assert.equal(buttons(page, '同意加入（签 join）').length + buttons(page, '拒绝').length, 2);
  assert.ok(!text.includes('个人证书未生效或已过期'));
});

test('读取失败或没有回应：写出原因，不画空白页', async t => {
  const { page } = await open(t, { answer: { groupSnapshot: () => { throw new Error('这台电脑离线'); } } });
  assert.ok(page.text().includes('读取失败：这台电脑离线'));
});

test('写动作发往打开页面的那台：新建群、同意 / 拒绝邀请、邀请入群、改名、拉黑成员、按公钥拉黑、解除拉黑', async t => {
  const { page, log } = await open(t, { machine: B });
  inputOf(page, '群名').value = '  周末群  ';
  await click(page, '新建群聊');
  await click(page, '同意加入（签 join）');
  await click(page, '拒绝');
  await openGroup(page, '小组');
  assert.ok(page.text().includes('公布的群内邻居：Bob') && page.text().includes('直连可达') && page.text().includes('非直连') && page.text().includes('我'));
  // 邀请下拉里只有还不在群里的好友（Carol）。
  const invitee = page.all(n => n.tag === 'select' && n.attrs['aria-label'] === '邀请的好友')[0];
  assert.deepEqual(page.all(n => n.tag === 'option', invitee).map(o => o.textContent), ['Carol']);
  await click(page, '邀请入群');
  assert.ok(page.text().includes('邀请已签发，正在投递给对方'));
  type(titleInput(page), '新名字');
  labeled(page, '保存群名').click();
  await flush();
  await click(page, '拉黑', 0);
  inputOf(page, 'ed25519:… 公钥').value = ` ${CAROL} `;
  await click(page, '按公钥拉黑');
  await click(page, '解除拉黑');
  const writes = Object.entries({ groupCreate: 0, groupAcceptInvite: 0, groupDeclineInvite: 0, groupInvite: 0, groupRename: 0, groupBlock: 0, groupUnblock: 0 }).flatMap(([type]) => sentOf(log, type).map(([input, machine]) => [type, input, machine]));
  assert.deepEqual(log.sent.filter(one => one.msg.type !== 'groupSnapshot').map(one => one.msg.type), ['groupCreate', 'groupAcceptInvite', 'groupDeclineInvite', 'groupInvite', 'groupRename', 'groupBlock', 'groupBlock', 'groupUnblock'], '顺序');
  for (const { msg } of log.sent) if (personal.has(msg.type)) assert.equal(msg.payload.expectedRoot, ME);
  assert.deepEqual(writes.toSorted(), [
    ['groupCreate', { title: '周末群' }], ['groupAcceptInvite', { group: INVITED }], ['groupDeclineInvite', { group: INVITED }],
    ['groupInvite', { group: GROUP, author: CAROL }],
    ['groupRename', { group: GROUP, title: '新名字' }], ['groupBlock', { author: BOB }], ['groupBlock', { author: CAROL }], ['groupUnblock', { author: STRANGER }],
  ].map(([type, input]) => [type, input, 'b']).toSorted());
  assert.equal(inputOf(page, '群名').value, '', '新建成功后清空输入');
});

test('不合法的输入不发消息：空群名、不是公钥的拉黑输入给出提示', async t => {
  const { page, log } = await open(t);
  await click(page, '新建群聊');
  assert.ok(page.text().includes('请输入群名'));
  inputOf(page, 'ed25519:… 公钥').value = 'ed25519:abc';
  await click(page, '按公钥拉黑');
  assert.ok(page.text().includes('公钥须形如 ed25519:'));
  assert.deepEqual(log.sent.map(one => one.msg.type), ['groupSnapshot']);
});

test('退群要二次确认：先说明后果，取消不发消息，确认才发 groupLeave；已退群的群没有写入口', async t => {
  const data = snapshot();
  const { page, log } = await open(t, { data, answer: { groupLeave: () => { data.groups[0].active = false; } } });
  await openGroup(page, '小组');
  await click(page, '退出群聊');
  assert.ok(page.text().includes('退群不解散群、不影响已拉入的人；重新加入需要再被邀请一次。'));
  assert.deepEqual(sentOf(log, 'groupLeave'), []);
  labeled(page, '取消退群').click();
  await flush();
  assert.equal(buttons(page, '确认退群').length, 0);
  await click(page, '退出群聊');
  await click(page, '确认退群');
  assert.deepEqual(sentOf(log, 'groupLeave'), [[{ group: GROUP }, 'a']]);
  assert.ok(page.text().includes('已退出群聊'));
  assert.match(page.text(), /你已不在这个群里，只能查看历史消息/);
  assert.equal(buttons(page, '退出群聊').length, 0);
  await openGroup(page, '旧群');
  assert.equal(buttons(page, '退出群聊').length, 0);
  assert.equal(titleInput(page), undefined, '已退群的群没有群名编辑框');
  assert.ok(page.text().includes('你已不在这个群里，只能查看历史消息。'));
});

test('个人证书未生效或已过期：顶部提示，新建 / 同意 / 改名 / 邀请 / 退群全部停用，拉黑与拒绝仍可用', async t => {
  const { page } = await open(t, { data: snapshot({ certActive: false }) });
  assert.ok(page.text().includes('个人证书未生效或已过期，暂不可新建/邀请/改名/退群，同步搬运与查看历史不受影响'));
  await openGroup(page, '小组');
  for (const label of ['新建群聊', '同意加入（签 join）', '邀请入群', '退出群聊']) assert.ok(disabled(buttons(page, label)[0]), `${label} 应停用`);
  type(titleInput(page), '改不了');
  assert.ok(disabled(labeled(page, '保存群名')) && !disabled(labeled(page, '取消改名')), '改名 ✓ 停用、× 仍可取消');
  for (const label of ['拒绝', '解除拉黑', '按公钥拉黑']) assert.ok(!disabled(buttons(page, label)[0]), `${label} 应可用`);
});

test('没绑个人身份：提示去创建，没有群也没有邀请', async t => {
  const { page } = await open(t, { data: snapshot({ root: null, certActive: false, groups: [], pendingInvites: [], friends: [] }) });
  assert.ok(page.text().includes('还没有绑定个人身份'));
  assert.ok(page.text().includes('还没有群聊。'));
});

test('写失败：把宿主给的原因写出来，按钮恢复可点', async t => {
  const { page } = await open(t, { answer: { groupCreate: () => { throw Object.assign(new Error('本机签名证书已过期'), { effects: 'none' }); } } });
  inputOf(page, '群名').value = '甲';
  await click(page, '新建群聊');
  assert.ok(page.text().includes('本机签名证书已过期'));
  assert.ok(!disabled(buttons(page, '新建群聊')[0]));
  assert.equal(inputOf(page, '群名').value, '甲', '失败不清输入');
});

test('外来文字只当文字：群名、成员名、邀请人、错误信息里的 HTML 不成节点', async t => {
  const data = snapshot();
  data.groups[0].title = BAD;
  data.groups[0].members[1].name = BAD;
  data.pendingInvites[0].title = BAD;
  data.pendingInvites[0].inviter.name = BAD;
  data.blocked[0].name = BAD;
  const { page } = await open(t, { data, answer: { groupBlock: () => { throw Object.assign(new Error(BAD), { effects: 'none' }); } } });
  await openGroup(page, BAD);
  await click(page, '拉黑', 0);
  assert.ok(page.text().includes(BAD));
  assert.equal(page.all(n => n.tag === 'img').length, 0);
  assert.ok(page.text().split(BAD).length > 5, '各处都按字面显示');
});

test('邀请下拉框切到第二位好友后点邀请，发给的是第二位而不是第一位', async t => {
  const friends = [{ author: CAROL, name: 'Carol' },
    { author: DAVE, name: 'Dave' }];
  const { page, log } = await open(t, { data: snapshot({ friends }) });
  await openGroup(page, '小组');
  const select = page.all(n => n.tag === 'select' && n.attrs['aria-label'] === '邀请的好友')[0];
  const options = page.all(n => n.tag === 'option', select);
  assert.equal(options.length, 2);
  select.value = options[1].attrs.value;
  select.fire('change');
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [[{ group: GROUP, author: DAVE }, 'a']]);
});

test('旧快照晚到不覆盖新状态：先发出的读取在写后刷新之后才回来，页面保持新的', async t => {
  const old = deferred();
  let reads = 0;
  const { page } = await open(t, { answer: {
    groupSnapshot: () => {
      reads++;
      if (reads === 2) return old.promise;
      return snapshot({ groups: [{ group: GROUP, title: reads === 1 ? '初始群' : '新建后的群', active: true, members: [], neighbors: {}, incoming: [] }] });
    },
  } });
  assert.ok(page.text().includes('初始群'));
  await click(page, '刷新');
  inputOf(page, '群名').value = '甲';
  await click(page, '新建群聊');
  assert.ok(page.text().includes('新建后的群'));
  old.resolve(snapshot({ groups: [{ group: GROUP, title: '过期的群', active: true, members: [], neighbors: {}, incoming: [] }] }));
  await flush();
  assert.ok(page.text().includes('新建后的群') && !page.text().includes('过期的群'));
});

test('证书在改名或退群确认期间过期：刷新后保存、确认退群随之停用，编辑中的内容不丢', async t => {
  let data = snapshot();
  const { page, log } = await open(t, { answer: { groupSnapshot: () => data } });
  await openGroup(page, '小组');
  type(titleInput(page), '改到一半');
  await click(page, '退出群聊');
  assert.ok(!disabled(labeled(page, '保存群名')) && !disabled(buttons(page, '确认退群')[0]));
  data = snapshot({ certActive: false });
  await click(page, '刷新');
  assert.ok(disabled(labeled(page, '保存群名')) && disabled(buttons(page, '确认退群')[0]));
  assert.ok(page.text().includes('个人证书未生效或已过期'));
  assert.equal(titleInput(page).value, '改到一半');
  await press(titleInput(page), 'Enter');
  await blur(titleInput(page));
  assert.deepEqual(sentOf(log, 'groupRename'), [], '证书失效时回车、失焦都不写');
});

test('慢响应不被自动轮询作废：读取耗时超过 10 秒（未到 30 秒超时）时，轮询跳过在途请求，回包照常应用', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const slow = deferred();
  let reads = 0;
  const { page, log } = await open(t, { answer: { groupSnapshot: () => (++reads === 1 ? snapshot({ groups: [] }) : slow.promise) } });
  const [poll] = page.intervals;
  poll();
  await flush();
  assert.equal(reads, 2);
  t.mock.timers.tick(10_000);
  poll();
  await flush();
  assert.equal(reads, 2, '上一次读取还没回来，轮询不再发新的');
  slow.resolve(snapshot({ groups: [{ group: GROUP, title: '慢回来的群', active: true, members: [], neighbors: {}, incoming: [] }] }));
  await flush();
  assert.ok(page.text().includes('慢回来的群'));
  assert.equal(sentOf(log, 'groupSnapshot').length, 2);
  poll();
  await flush();
  assert.equal(reads, 3, '回来之后轮询照常');
});

// ---- 群内免扫码加好友 ----
const REQ = '11111111-1111-4111-8111-111111111111', REQ2 = '22222222-2222-4222-8222-222222222222';
const [P_NONE, P_NOKEY, P_OUT, P_CONN, P_INV, P_IN, P_EXP, P_CONF, P_BLOCKED] = ['71', '72', '73', '74', '75', '76', '77', '78', '79'].map(key);
const member = (author, name, friend, extra = {}) => ({ author, name, self: false, link: 'ready', blocked: false, friend, ...extra });
function friendData({ certActive = true, incoming = [], states } = {}) {
  const base = snapshot({ certActive });
  base.groups[0].members = [
    member(ME, '我自己', null, { self: true, link: null }),
    member(BOB, 'Bob', { status: 'friend' }),
    member(P_NONE, '路人甲', { status: 'none' }),
    member(P_NOKEY, '路人乙', { status: 'no_inbox_key' }),
    member(P_OUT, '路人丙', { status: 'outgoing', requestId: REQ2, expires: 1_800_000_000_000 }),
    member(P_CONN, '路人丁', { status: 'connecting', requestId: REQ2, expires: 1_800_000_000_000 }),
    member(P_INV, '路人戊', { status: 'invited', requestId: REQ2, expires: 1_800_000_000_000 }),
    member(P_IN, '路人己', { status: 'incoming', requestId: REQ, expires: 1_800_000_000_000 }),
    member(P_EXP, '路人庚', { status: 'expired', requestId: REQ2, expires: 1_700_000_000_000 }),
    member(P_CONF, '路人辛', { status: 'conflict', error: '同名通道没有认证对方' }),
    member(P_BLOCKED, '路人壬', { status: 'none' }, { blocked: true }),
  ];
  base.groups[0].incoming = incoming;
  base.groups[1].members[0].friend = null;
  return states ? Object.assign(base, states) : base;
}
const incomingOne = { requestId: REQ, requester: P_IN, name: '路人己', expires: 4_000_000_000_000, receivedAt: 1 };
const envelope = { v: 1, header: { requestId: REQ }, ciphertext: 'sealed' };
const sealed = { async seal({ machine, request }) { return { machine, request, envelope }; } };
const writesOf = log => log.sent.filter(one => !['groupSnapshot'].includes(one.msg.type));
const request = { id: REQ, author: P_IN, body: { recipientPublicKey: 'pk' } };

test('成员的加好友状态：每种状态给明确文案与对应操作，本人、已拉黑成员、已退群不显示', async t => {
  const { page, log } = await open(t, { data: friendData() });
  await openGroup(page, '小组');
  const text = page.text();
  for (const expected of ['已互为好友', '等待对方同步收件密钥', '已发送申请，等待对方同意', '正在建立直连…', '已同意，等待对方连接', '对方申请加你', '申请已过期', '直连通道冲突，没有建立好友', '同名通道没有认证对方'])
    assert.ok(text.includes(expected), `页面里要有：${expected}`);
  assert.deepEqual([buttons(page, '加好友').length, buttons(page, '重新发起').length, buttons(page, '同意加好友').length], [1, 2, 1], '各状态只有各自的入口（过期与冲突都可重新发起）');
  assert.ok(!text.includes('none'), '没有申请时只给按钮，不露状态码');
  assert.deepEqual(writesOf(log), []);
  // 已被拉黑的成员（路人壬 none）没有「加好友」：全页只有路人甲那一个。
  assert.ok(text.includes('路人壬') && text.includes('已拉黑'));
});

test('发起好友申请：加好友 / 重新发起发 friend-request-send，按返回状态提示（已发出、已是好友、对方先申请）', async t => {
  const results = [{ status: 'requested', requestId: REQ2, expires: 1 }, { status: 'already_friend' }, { status: 'incoming_pending', requestId: REQ, group: GROUP, expires: 1 }, { status: 'outgoing', requestId: REQ2, expires: 1 }];
  const { page, log } = await open(t, { data: friendData(), answer: { 'friend-request-send': () => ({ result: results.shift(), snapshot: friendData() }) } });
  await openGroup(page, '小组');
  await click(page, '加好友');
  assert.ok(page.text().includes('好友申请已发出，等待对方同意'));
  await click(page, '加好友');
  assert.ok(page.text().includes('你们已经是好友'));
  await click(page, '重新发起');
  assert.ok(page.text().includes('对方已先申请加你，请在「收到的好友申请」里同意'));
  await click(page, '加好友');
  assert.ok(page.text().includes('已有一条申请在等待对方同意'));
  assert.deepEqual(sentOf(log, 'friend-request-send'), [[{ group: GROUP, targetAuthor: P_NONE }, 'a'], [{ group: GROUP, targetAuthor: P_NONE }, 'a'],
    [{ group: GROUP, targetAuthor: P_EXP }, 'a'], [{ group: GROUP, targetAuthor: P_NONE }, 'a']]);
});

test('冲突的成员：保留冲突原因，同时给「重新发起」，点了发 friend-request-send', async t => {
  const data = friendData();
  data.groups[0].members = data.groups[0].members.filter(one => one.self || one.author === P_CONF);
  const { page, log } = await open(t, { data, answer: { 'friend-request-send': () => ({ result: { status: 'requested', requestId: REQ2, expires: 1 }, snapshot: data }) } });
  await openGroup(page, '小组');
  assert.ok(page.text().includes('直连通道冲突，没有建立好友') && page.text().includes('同名通道没有认证对方'));
  assert.equal(buttons(page, '重新发起').length, 1);
  await click(page, '重新发起');
  assert.deepEqual(sentOf(log, 'friend-request-send'), [[{ group: GROUP, targetAuthor: P_CONF }, 'a']]);
  assert.ok(page.text().includes('好友申请已发出，等待对方同意'));
});

test('发起申请被拒：把原因写出来，不静默', async t => {
  const { page } = await open(t, { data: friendData(), answer: { 'friend-request-send': () => { throw new Error('等待对方同步收件公钥，稍后再试'); } } });
  await openGroup(page, '小组');
  await click(page, '加好友');
  assert.ok(page.text().includes('等待对方同步收件公钥，稍后再试'));
});

test('收到的好友申请区：申请人、群、有效期与同意 / 忽略；忽略发 friend-request-dismiss，证书失效时同意停用', async t => {
  const { page, log } = await open(t, { data: friendData({ incoming: [incomingOne] }) });
  const text = page.text();
  for (const expected of ['收到的好友申请', '路人己', '来自群「小组」', '有效至']) assert.ok(text.includes(expected), `页面里要有：${expected}`);
  await click(page, '忽略');
  assert.deepEqual(sentOf(log, 'friend-request-dismiss'), [[{ group: GROUP, requestId: REQ }, 'a']]);
  assert.ok(page.text().includes('已忽略该好友申请'));
  const off = await open(t, { data: friendData({ certActive: false, incoming: [incomingOne] }), seal: sealed.seal });
  for (const node of buttons(off.page, '同意加好友').concat(buttons(off.page, '加好友'))) assert.ok(disabled(node));
});

test('同意好友申请：先 prepare 取回核验原件，交 sealFriendInvite({ machine, request })，再把封套提交给同一台，提示已发送并刷新为已同意', async t => {
  let status = 'incoming';
  const calls = [];
  const data = () => { const d = friendData({ incoming: status === 'incoming' ? [incomingOne] : [] }); d.groups[0].members.find(m => m.author === P_IN).friend = { status, requestId: REQ, expires: 4_000_000_000_000 }; return d; };
  const { page, log } = await open(t, { machines: [A, B], machine: B, data: data(), answer: {
    groupSnapshot: () => data(),
    'friend-request-prepare': msg => ({ request, group: msg.group, requestId: msg.requestId, requester: P_IN, expires: 1 }),
    'friend-request-approve': () => { status = 'invited'; return { result: { requestId: REQ, status: 'invited' }, snapshot: data() }; },
  }, seal: async input => { calls.push(input); return envelope; } });
  await click(page, '同意加好友', 0);
  assert.deepEqual(calls, [{ machine: 'b', request }]);
  await openGroup(page, '小组');
  assert.deepEqual(writesOf(log).map(one => [one.msg.type, one.machine]), [['friend-request-prepare', 'b'], ['friend-request-approve', 'b']]);
  assert.deepEqual(sentOf(log, 'friend-request-prepare'), [[{ group: GROUP, requestId: REQ }, 'b']]);
  assert.deepEqual(sentOf(log, 'friend-request-approve'), [[{ group: GROUP, requestId: REQ, envelope }, 'b']]);
  assert.ok(page.text().includes('已发送加密好友邀请，等待对方自动连接'));
  assert.ok(page.text().includes('已同意，等待对方连接'));
  assert.ok(!page.text().includes('收到的好友申请'), '已同意的申请不再待审');
});

test('无凭据设备（not_found）：申请保留在待审列表并显示客户端给的提示，不向后端写入；换到有凭据的客户端对同一申请同意成功', async t => {
  const data = () => friendData({ incoming: [incomingOne] });
  const backend = { 'friend-request-prepare': msg => ({ request, group: msg.group, requestId: msg.requestId, requester: P_IN, expires: 1 }),
    'friend-request-approve': () => ({ result: { requestId: REQ, status: 'invited' }, snapshot: data() }) };
  const first = await open(t, { data: data(), answer: backend, seal: async () => { throw Object.assign(new Error('这台设备没有该网络的管理凭据，请在 Mac 上操作'), { code: 'not_found' }); } });
  await click(first.page, '同意加好友', 0);
  assert.ok(first.page.text().includes('这台设备没有该网络的管理凭据，请在 Mac 上操作'));
  assert.ok(first.page.text().includes('收到的好友申请') && first.page.text().includes('路人己'), '申请仍待审');
  assert.deepEqual(sentOf(first.log, 'friend-request-approve'), []);
  assert.ok(!disabled(buttons(first.page, '同意加好友')[0]), '按钮恢复可点');
  // 没带提示文字时回退到固定提示。
  const bare = await open(t, { data: data(), answer: backend, seal: async () => { throw Object.assign(new Error(''), { code: 'not_found' }); } });
  await click(bare.page, '同意加好友', 0);
  assert.ok(bare.page.text().includes('请在保存该网络管理凭据的 Mac 或 iPhone 上打开同一申请并同意。'));
  // 第二台有凭据的客户端接手同一申请。
  const second = await open(t, { data: data(), answer: backend, seal: async () => envelope });
  await click(second.page, '同意加好友', 0);
  assert.deepEqual(sentOf(second.log, 'friend-request-approve'), [[{ group: GROUP, requestId: REQ, envelope }, 'a']]);
  assert.ok(second.page.text().includes('已发送加密好友邀请，等待对方自动连接'));
});

test('取消（canceled）：温和提示、申请保留、不向后端提交；其他错误码展示说明并重读快照', async t => {
  const data = () => friendData({ incoming: [incomingOne] });
  const answer = { 'friend-request-prepare': msg => ({ request, group: msg.group, requestId: msg.requestId, requester: P_IN, expires: 1 }) };
  const canceled = await open(t, { data: data(), answer, seal: async () => { throw Object.assign(new Error('用户取消'), { code: 'canceled' }); } });
  await click(canceled.page, '同意加好友', 0);
  assert.ok(canceled.page.text().includes('已取消，好友申请仍保留，可稍后再同意。'));
  assert.ok(canceled.page.text().includes('收到的好友申请'));
  assert.deepEqual(sentOf(canceled.log, 'friend-request-approve'), []);
  for (const code of ['forbidden', 'invalid_input', 'service_unavailable', 'unsupported']) {
    const failed = await open(t, { data: data(), answer, seal: async () => { throw Object.assign(new Error(`失败：${code}`), { code }); } });
    await click(failed.page, '同意加好友', 0);
    assert.ok(failed.page.text().includes(`失败：${code}`));
    assert.deepEqual(sentOf(failed.log, 'friend-request-approve'), []);
    assert.equal(sentOf(failed.log, 'groupSnapshot').length, 2, '失败后重读快照');
  }
});

test('旧客户端缺少 window.coda.sealFriendInvite：提示升级，不发任何写请求（也不 prepare）', async t => {
  const { page, log } = await open(t, { data: friendData({ incoming: [incomingOne] }) });
  await click(page, '同意加好友', 0);
  await openGroup(page, '小组');
  await click(page, '同意加好友', 1);
  assert.ok(page.text().includes('当前客户端版本不支持群内免扫码同意好友申请，请升级 Coda 客户端后再试。'));
  assert.deepEqual(writesOf(log), []);
  assert.ok(!disabled(buttons(page, '同意加好友')[0]));
});

test('加好友相关外来文字只当文字，页面源码不用 innerHTML 一类写法', async t => {
  const data = friendData({ incoming: [{ ...incomingOne, name: BAD }] });
  data.groups[0].members.find(m => m.author === P_CONF).friend.error = BAD;
  const { page } = await open(t, { data, answer: { 'friend-request-dismiss': () => { throw new Error(BAD); } } });
  await openGroup(page, '小组');
  await click(page, '忽略');
  assert.ok(page.text().split(BAD).length >= 4);
  assert.equal(page.all(n => n.tag === 'img').length, 0);
  const source = await readFile(new URL('../../../plugins/friend-chat/view/app.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test('写入已成功但回包的快照读失败（snapshotError）：页面照成功处理，给成功提示并重读快照核对', async t => {
  const results = { 'friend-request-send': { status: 'requested', requestId: REQ2, expires: 1 }, 'friend-request-approve': { requestId: REQ, status: 'invited' }, 'friend-request-dismiss': { requestId: REQ, status: 'dismissed' } };
  const answer = Object.fromEntries(Object.entries(results).map(([type, result]) => [type, () => ({ result, snapshotError: '读快照失败' })]));
  answer['friend-request-prepare'] = msg => ({ request, group: msg.group, requestId: msg.requestId, requester: P_IN, expires: 1 });
  const { page, log } = await open(t, { data: friendData({ incoming: [incomingOne] }), answer, seal: async () => envelope });
  await openGroup(page, '小组');
  const reads = () => sentOf(log, 'groupSnapshot').length;
  let before = reads();
  await click(page, '加好友');
  assert.ok(page.text().includes('好友申请已发出，等待对方同意') && !page.text().includes('读快照失败'));
  assert.equal(reads(), before + 1);
  before = reads();
  await click(page, '同意加好友', 0);
  assert.ok(page.text().includes('已发送加密好友邀请，等待对方自动连接'));
  assert.equal(reads(), before + 1);
  before = reads();
  await click(page, '忽略');
  assert.ok(page.text().includes('已忽略该好友申请'));
  assert.equal(reads(), before + 1);
});

// ---- 群名就地编辑（模式 B）----
const OTHER = `grp:${'4'.repeat(32)}`;
// 两个在籍的群；titles 给各群当前群名（可在测试里改，模拟改名落地或远端改名）。
const titled = (titles = {}) => {
  const data = snapshot();
  data.groups[0].title = titles[GROUP] ?? '小组';
  data.groups.push({ group: OTHER, title: titles[OTHER] ?? '另一组', active: true, members: [], neighbors: {}, incoming: [] });
  return data;
};

async function openSingleLineTitle(t, original) {
  const titles = { [OTHER]: original };
  const { page, log } = await open(t, { machines: [A, B], machine: B, answer: {
    groupSnapshot: () => titled(titles),
    groupRename: msg => { titles[msg.group] = msg.title; return {}; },
  } });
  await openGroup(page, '小组');
  const input = titleInput(page);
  // 只在这个复用的群名框上模拟浏览器给单行 input 赋值时清除 CR/LF。
  let value = input.value;
  Object.defineProperty(input, 'value', {
    get: () => value,
    set: next => { value = next.replace(/[\r\n]/g, ''); },
  });
  return { titles, page, log, input };
}

const paddedTitle = ' \r\n甲\r\n乙\n\t ';
for (const [scenario, original, how, remote, edit] of [
  ['两端加空格后', ' 甲乙\t ', '失焦'],
  ['含换行，两端加空格后', paddedTitle, '失焦'],
  ['含换行，两端加空格后', paddedTitle, '回车'],
  ['含换行，两端加空格后收到新快照再', paddedTitle, '失焦', '远\n端'],
  ['含换行，两端加空格后收到新快照再', paddedTitle, '回车', '远\n端'],
  ['含换行，两端加空格后收到新快照再', paddedTitle, '点 ✓', '远\n端'],
  ['含换行，修改正文后', paddedTitle, '回车', null, '新群名'],
]) {
  test('群名就地编辑：原名带首尾空白，' + scenario + how, async t => {
    const { titles, page, log, input } = await openSingleLineTitle(t, original);
    await openGroup(page, original);
    assert.equal(input.value, ' 甲乙\t ');
    type(input, edit ?? ` ${input.value} `);
    if (remote) {
      titles[OTHER] = remote;
      page.intervals[0]();
      await flush();
      assert.ok(groupHead(page, remote));
    }
    if (how === '回车') await press(input, 'Enter');
    else if (how === '失焦') await blur(input);
    else { labeled(page, '保存群名').click(); await flush(); }
    const writes = log.sent.filter(one => one.msg.type === 'groupRename').map(one => [one.msg.payload, one.machine]);
    assert.deepEqual(writes, edit ? [[{ expectedRoot: ME, group: OTHER, title: edit }, 'b']] : []);
    const expected = edit ?? remote ?? original;
    assert.equal(titles[OTHER], expected);
    assert.ok(groupHead(page, expected));
  });
}

test('群名就地编辑：单行框清除换行不算编辑，失焦、回车和取消都不写', async t => {
  const { titles, page, log, input } = await openSingleLineTitle(t, '甲\n乙');
  const no = labeled(page, '取消改名'), ok = labeled(page, '保存群名');
  const unchanged = async expected => {
    assert.equal(input.value, expected);
    input.focus();
    await blur(input);
    assert.deepEqual(sentOf(log, 'groupRename'), [], '只聚焦再失焦不写');
    assert.ok(no.hidden && ok.hidden);
    input.focus();
    await press(input, 'Enter');
    await press(input, 'Escape');
    await blur(input);
    assert.deepEqual(sentOf(log, 'groupRename'), []);
    assert.ok(no.hidden && ok.hidden);
  };
  await unchanged('小组');
  await openGroup(page, titles[OTHER]);
  await unchanged('甲乙');
  for (const how of ['失焦', '回车']) {
    const save = () => how === '失焦' ? blur(input) : press(input, 'Enter');
    type(input, '甲乙丙');
    type(input, '甲乙');
    await save();
    assert.deepEqual(sentOf(log, 'groupRename'), [], '退格还原后' + how + '不写');
    assert.ok(no.hidden && ok.hidden);
    type(input, '  甲乙  ');
    await save();
    assert.deepEqual(sentOf(log, 'groupRename'), [], '只改首尾空白后' + how + '不写');
    assert.equal(input.value, '甲乙');
    assert.ok(no.hidden && ok.hidden);
    assert.equal(titles[OTHER], '甲\n乙');
  }
  titles[OTHER] = '丙\r丁\r\n戊';
  page.intervals[0]();
  await flush();
  await unchanged('丙丁戊');

  type(input, '丙丁戊己');
  type(input, '丙丁戊');
  titles[OTHER] = '远端\n新名';
  page.intervals[0]();
  await flush();
  assert.equal(input.value, '丙丁戊');
  await blur(input);
  assert.deepEqual(sentOf(log, 'groupRename'), [], '退格还原后收到新快照，失焦不覆盖远端');
  type(input, '放弃的改名');
  assert.ok(!no.hidden && !ok.hidden);
  await press(input, 'Escape');
  await unchanged('远端新名');
  type(input, '  新群名  ');
  await blur(input);
  assert.deepEqual(sentOf(log, 'groupRename'), [[{ group: OTHER, title: '新群名' }, 'b']]);
});

test('群名就地编辑：改脏才在输入框右侧露出 ×、✓（有读屏名），回车同 ✓；在途时再回车、失焦、点 ✓ 都不重复提交', async t => {
  const titles = {}, reply = deferred();
  const { page, log } = await open(t, { machines: [A, B], machine: B, answer: {
    groupSnapshot: () => titled(titles),
    groupRename: async msg => { await reply.promise; titles[msg.group] = msg.title; return {}; },
  } });
  await openGroup(page, '小组');
  const input = titleInput(page), no = labeled(page, '取消改名'), ok = labeled(page, '保存群名');
  assert.equal(input.value, '小组');
  assert.ok(no.hidden && ok.hidden, '没改时不露 ×/✓');
  type(input, '新组名');
  assert.ok(!no.hidden && !ok.hidden, '改脏后露出');
  assert.deepEqual(input.parentNode.children.map(n => n.attrs['aria-label']), ['群名', '取消改名', '保存群名'], '输入框右侧依次是 ×、✓');
  assert.deepEqual([no.textContent, ok.textContent], ['×', '✓']);
  assert.ok((await press(input, 'Enter')).prevented);
  assert.ok(disabled(ok) && disabled(no), '在途时 ×/✓ 停用');
  await press(input, 'Enter');
  ok.click();
  await blur(input);
  reply.resolve();
  await flush();
  assert.deepEqual(sentOf(log, 'groupRename'), [[{ group: GROUP, title: '新组名' }, 'b']], '只发一次，发给打开这个群的那台');
  assert.ok(page.text().includes('群名已更新'));
  assert.equal(input.value, '新组名');
  assert.ok(ok.hidden && no.hidden, '保存后不再是脏稿');
  await blur(input);
  assert.equal(sentOf(log, 'groupRename').length, 1, '回车保存后的失焦不重交');
});

test('群名就地编辑：Esc、点 ×（鼠标、触屏、键盘）都还原且绝不保存，按住 × 时不让输入框先失焦提交', async t => {
  const { page, log } = await open(t);
  await openGroup(page, '小组');
  const input = titleInput(page), no = labeled(page, '取消改名');
  type(input, '不要了');
  assert.ok((await press(input, 'Escape')).prevented);
  assert.equal(input.value, '小组');
  assert.ok(no.hidden);
  await blur(input);
  // 鼠标：按下 × 时阻止默认（浏览器因此不让输入框失焦），然后才是 click。
  type(input, '鼠标取消');
  const down = { prevented: false, preventDefault() { down.prevented = true; } };
  no.fire('mousedown', down);
  assert.ok(down.prevented, '按下 × 不夺焦');
  no.click();
  await flush();
  assert.equal(input.value, '小组');
  // 触屏：有的浏览器按住 × 时输入框仍先失焦（去处为空），之后才 click。
  type(input, '触屏取消');
  no.fire('pointerdown', { pointerType: 'touch' });
  await blur(input);
  no.click();
  await flush();
  assert.equal(input.value, '小组');
  // 键盘：Tab 到 ×（失焦的去处是 ×）不算离开，在 × 上回车（浏览器转成 click）取消，之后焦点离开 × 也不写。
  type(input, '键盘取消');
  await blur(input, no);
  no.click();
  await flush();
  await blur(no);
  assert.equal(input.value, '小组');
  assert.deepEqual(sentOf(log, 'groupRename'), [], '取消、还原从不写');
});

for (const how of ['×', 'Esc', '✓', '回车', '新输入后失焦']) {
  test(`群名就地编辑：触屏按下 ×、失焦后 pointercancel 不写不丢稿，随后可用${how}`, async t => {
    const { page, log } = await open(t);
    await openGroup(page, '小组');
    const input = titleInput(page), no = labeled(page, '取消改名'), ok = labeled(page, '保存群名');
    const touch = { pointerType: 'touch', pointerId: 1 };
    type(input, '草稿');
    no.fire('pointerdown', touch);
    await blur(input, null);
    assert.deepEqual(sentOf(log, 'groupRename'), []);
    no.fire('pointercancel', touch);
    await flush();
    assert.deepEqual(sentOf(log, 'groupRename'), []);
    assert.ok(!page.text().includes('群名已更新'));
    assert.equal(input.value, '草稿');
    assert.ok(!disabled(input) && [no, ok].every(button => !button.hidden && !disabled(button)));

    if (how === '×') no.click();
    else if (how === '✓') ok.click();
    else if (how === '新输入后失焦') { type(input, '新稿'); await blur(input); }
    else { input.focus(); await press(input, how === 'Esc' ? 'Escape' : 'Enter'); }
    await flush();
    const cancel = how === '×' || how === 'Esc', title = how === '新输入后失焦' ? '新稿' : '草稿';
    assert.deepEqual(sentOf(log, 'groupRename'), cancel ? [] : [[{ group: GROUP, title }, 'a']]);
    if (cancel) assert.equal(input.value, '小组');
  });
}

test('群名就地编辑：按下 × 后没有失焦也没有点击，手势结束后普通失焦仍提交一次', async t => {
  const { page, log } = await open(t);
  await openGroup(page, '小组');
  const input = titleInput(page), no = labeled(page, '取消改名');
  const touch = { pointerType: 'touch', pointerId: 1 };
  type(input, '保留');
  no.fire('pointerdown', touch);
  no.fire('pointercancel', touch);
  await flush();
  assert.deepEqual(sentOf(log, 'groupRename'), []);
  await blur(input);
  assert.deepEqual(sentOf(log, 'groupRename'), [[{ group: GROUP, title: '保留' }, 'a']]);
});

test('群名就地编辑：触屏按住 ✓ 时只有对应的 pointercancel 才补交失焦保存', async t => {
  const { page, log } = await open(t);
  await openGroup(page, '小组');
  const input = titleInput(page), ok = labeled(page, '保存群名');
  type(input, '新名');
  ok.fire('pointerdown', { pointerType: 'touch', pointerId: 2 });
  await blur(input);
  ok.fire('pointercancel', { pointerId: 1 });
  await flush();
  assert.deepEqual(sentOf(log, 'groupRename'), []);
  ok.fire('pointercancel', { pointerId: 2 });
  await flush();
  assert.deepEqual(sentOf(log, 'groupRename'), [[{ group: GROUP, title: '新名' }, 'a']]);
});

test('群名就地编辑：真正失焦时有效脏稿提交一次；Tab 经过 ✓ 不算离开；未改、只差首尾空白不写，空名就地报错不写', async t => {
  const { page, log } = await open(t, { answer: { groupSnapshot: () => titled() } });
  await openGroup(page, '小组');
  const input = titleInput(page), ok = labeled(page, '保存群名');
  await blur(input);
  type(input, '  小组  ');
  await blur(input);
  assert.equal(input.value, '小组', '只差首尾空白：不写，还原');
  assert.ok(ok.hidden);
  type(input, '   ');
  await blur(input);
  assert.ok(page.text().includes('群名不能为空'));
  const error = page.all(n => n.tag === 'p' && n.textContent === '群名不能为空')[0];
  const siblings = error.parentNode.children;
  assert.equal(siblings[siblings.indexOf(error) - 1], input.parentNode, '错误紧跟在群名这一行下面');
  assert.equal(input.value, '   ', '非法输入原样留着可改');
  type(input, '经过勾');
  assert.ok(!page.text().includes('群名不能为空'), '输入其他有效群名时立即清掉必填提示');
  assert.equal(input.value, '经过勾');
  assert.ok(!ok.hidden && !labeled(page, '取消改名').hidden);
  assert.deepEqual(sentOf(log, 'groupRename'), [], '输入不提交');
  await blur(input, ok);
  assert.deepEqual(sentOf(log, 'groupRename'), [], 'Tab 到 ✓ 不算离开');
  await blur(ok);
  assert.deepEqual(sentOf(log, 'groupRename'), [[{ group: GROUP, title: '经过勾' }, 'a']], '离开 ×/✓ 这一组才提交，一次');
  assert.ok(!page.text().includes('群名不能为空'), '提交时清掉旧的就地错误');
});

test('群名必填：恢复原名立即清除本行警告，失焦、刷新、轮询和重开都不写', async t => {
  const { page, log } = await open(t, { data: titled() });
  await click(page, '新建群聊');
  await openGroup(page, '另一组');
  const input = titleInput(page);
  type(input, '');
  await blur(input);
  await openGroup(page, '小组');
  const alerts = () => page.all(n => n.attrs.role === 'alert' && n.textContent === '群名不能为空');
  for (const value of ['   ', '']) {
    type(input, value);
    if (value === '') assert.equal(alerts().length, 1, '仍为空时不撤提示');
    await blur(input);
    assert.equal(input.value, value);
    assert.equal(alerts().length, 1);
  }
  const restored = () => {
    assert.equal(titleInput(page).value, '小组');
    assert.ok(labeled(page, '保存群名').hidden && labeled(page, '取消改名').hidden);
    assert.ok(!page.text().includes('群名不能为空'));
    assert.ok(page.text().includes('请输入群名'), '新建行的提示保留');
    assert.deepEqual(sentOf(log, 'groupRename'), []);
  };
  const [alert] = alerts();
  type(input, '小组');
  assert.ok(!alert.isConnected || alert.attrs.role !== 'alert');
  assert.equal(globalThis.document.activeElement, input);
  restored();
  await blur(input);
  restored();
  await click(page, '刷新');
  page.intervals[0]();
  await flush();
  restored();
  await openGroup(page, '小组');
  await openGroup(page, '小组');
  restored();
  await openGroup(page, '另一组');
  assert.equal(input.value, '');
  assert.ok(page.text().includes('群名不能为空'), '另一群的必填提示保留');
  await press(input, 'Escape');
  assert.equal(input.value, '另一组');
  assert.ok(!page.text().includes('群名不能为空'));
  assert.deepEqual(sentOf(log, 'groupRename'), []);
});

test('群名必填：有效输入保留同文案的服务端拒绝和未决核对', async t => {
  const { page, log } = await open(t, { machines: [A, B], machine: B, answer: {
    groupRename: msg => {
      if (msg.title === '被拒稿') throw Object.assign(new Error('群名不能为空'), { effects: 'none' });
      throw new Error('回执不明');
    },
  } });
  await openGroup(page, '小组');
  const input = titleInput(page), ok = labeled(page, '保存群名'), no = labeled(page, '取消改名');
  type(input, '被拒稿');
  await press(input, 'Enter');
  await blur(input);
  assert.equal(input.value, '被拒稿');
  type(input, '重试稿');
  assert.ok(page.text().includes('群名不能为空'));
  assert.ok(!ok.hidden && !disabled(ok));
  assert.deepEqual(sentOf(log, 'groupRename'), [[{ group: GROUP, title: '被拒稿' }, 'b']]);
  ok.click();
  await flush();
  assert.equal(input.value, '重试稿');
  type(input, '未决时的新稿');
  await press(input, 'Enter');
  await blur(input);
  assert.equal(input.value, '未决时的新稿');
  assert.ok(disabled(ok) && disabled(no));
  assert.ok(page.text().includes('回执不明') && page.text().includes('结果待确认'));
  assert.ok(page.text().includes('现状：这个群现在叫「小组」。'));
  assert.ok(!disabled(labeled(page, '结束等待：改群名')));
  assert.deepEqual(sentOf(log, 'groupRename'), [[{ group: GROUP, title: '被拒稿' }, 'b'], [{ group: GROUP, title: '重试稿' }, 'b']]);
});

test('群名就地编辑：输入法组字中的回车、Esc 不提交也不还原', async t => {
  const { page, log } = await open(t);
  await openGroup(page, '小组');
  const input = titleInput(page);
  type(input, '组字中');
  await press(input, 'Enter', { isComposing: true });
  await press(input, 'Escape', { isComposing: true });
  await press(input, 'Enter', { keyCode: 229 });
  assert.equal(input.value, '组字中');
  assert.deepEqual(sentOf(log, 'groupRename'), []);
  await press(input, 'Enter');
  assert.deepEqual(sentOf(log, 'groupRename'), [[{ group: GROUP, title: '组字中' }, 'a']]);
});

test('群名就地编辑：轮询重画时（含重画途中、焦点放回后浏览器补发的失焦）不提交、不丢稿、不丢焦点；没改时跟着远端新群名走', async t => {
  const titles = {};
  const { page, log } = await open(t, { answer: { groupSnapshot: () => titled(titles) } });
  await openGroup(page, '小组');
  const input = titleInput(page), body = page.root.children[0], replace = body.replaceChildren.bind(body);
  // 模拟把聚焦的输入框暂时摘下时就发 blur 的浏览器。
  body.replaceChildren = (...nodes) => { if (globalThis.document.activeElement === input) { globalThis.document.activeElement = null; input.fire('blur', { relatedTarget: null }); } replace(...nodes); };
  type(input, '我的草稿');
  titles[GROUP] = '远端改名';
  page.intervals[0]();
  await flush();
  assert.equal(input.value, '我的草稿');
  assert.equal(globalThis.document.activeElement, input, '重画后焦点放回');
  assert.ok(!labeled(page, '保存群名').hidden);
  input.fire('blur', { relatedTarget: null });
  await flush();
  assert.deepEqual(sentOf(log, 'groupRename'), [], '重画引起的失焦不算');
  await press(input, 'Escape');
  assert.equal(input.value, '远端改名', '取消后跟着最新群名');
  titles[GROUP] = '又改了';
  page.intervals[0]();
  await flush();
  assert.equal(input.value, '又改了');
  assert.deepEqual(sentOf(log, 'groupRename'), []);
});

for (const [how, save] of [['回车', '小组'], ['✓', '小组'], ['×', null], ['Esc', null], ['新输入后失焦', '新稿 C']]) {
  test(`群名手动改回 A 后轮询读到 B：收起重开仍保留 A，${how}按新基线处理`, async t => {
    const titles = {};
    const { page, log } = await open(t, { machines: [A, B], machine: B, answer: {
      groupSnapshot: () => titled(titles),
      groupRename: msg => { titles[msg.group] = msg.title; return {}; },
    } });
    await openGroup(page, '小组');
    const input = titleInput(page), no = labeled(page, '取消改名'), ok = labeled(page, '保存群名');
    type(input, '临时名');
    type(input, '小组');
    assert.ok(no.hidden && ok.hidden);
    titles[GROUP] = '远端新名';
    page.intervals[0]();
    await flush();
    const checkDraft = () => {
      assert.deepEqual(sentOf(log, 'groupRename'), []);
      assert.equal(groupHead(page, '远端新名').attrs['aria-expanded'], 'true');
      assert.equal(titleInput(page).value, '小组');
      assert.ok(!no.hidden && !ok.hidden && !disabled(no) && !disabled(ok), '相对远端新名，× 和 ✓ 应显示且可用');
    };
    checkDraft();
    const head = groupHead(page, '远端新名');
    head.fire('pointerdown', { pointerType: 'mouse' });
    await blur(input, head);
    assert.deepEqual(sentOf(log, 'groupRename'), [], '点标题时先失焦，不应写回旧名');
    assert.ok(head.isConnected && !disabled(head));
    head.click();
    await flush();
    assert.equal(titleInput(page), undefined);
    await openGroup(page, '远端新名');
    checkDraft();
    input.focus();
    await blur(input);
    checkDraft();
    input.focus();
    if (how === '回车' || how === 'Esc') await press(input, how === '回车' ? 'Enter' : 'Escape');
    else if (how === '新输入后失焦') { type(input, '新稿 C'); await blur(input); }
    else { (how === '✓' ? ok : no).click(); await flush(); }
    assert.deepEqual(sentOf(log, 'groupRename'), save ? [[{ group: GROUP, title: save }, 'b']] : []);
    assert.equal(input.value, save ?? '远端新名');
    assert.ok(no.hidden && ok.hidden);
  });
}

test('群名就地编辑：明确拒绝就地写原因、保留原稿；没改过的原稿失焦不重交，回车 / ✓ 才重试', async t => {
  let calls = 0;
  const { page, log } = await open(t, { answer: { groupRename: () => { if (++calls === 1) throw Object.assign(new Error('群名含不允许的字符'), { effects: 'none' }); return {}; } } });
  await openGroup(page, '小组');
  const input = titleInput(page);
  type(input, '坏名字');
  await press(input, 'Enter');
  assert.ok(page.text().includes('群名含不允许的字符'));
  const error = page.all(n => n.tag === 'p' && n.textContent === '群名含不允许的字符')[0];
  assert.equal(error.parentNode.children[error.parentNode.children.indexOf(error) - 1], input.parentNode, '错误就地显示');
  assert.equal(input.value, '坏名字');
  assert.ok(!labeled(page, '保存群名').hidden && !disabled(labeled(page, '保存群名')), '可修可重试');
  await blur(input);
  assert.equal(sentOf(log, 'groupRename').length, 1, '被拒原稿失焦不自动重交');
  labeled(page, '保存群名').click();
  await flush();
  assert.equal(sentOf(log, 'groupRename').length, 2, '点 ✓ 显式重试');
  assert.ok(page.text().includes('群名已更新') && !page.text().includes('群名含不允许的字符'));
});

test('群名就地编辑按身份与群对准：失焦提交发给原身份原群，在途时收起不生效；草稿按身份与群暂存，换回来还在', async t => {
  const reply = deferred();
  const { page, log } = await open(t, { machines: [A, B], machine: B, answer: { groupSnapshot: () => titled(), groupRename: () => reply.promise } });
  await openGroup(page, '另一组');
  const input = titleInput(page), select = page.all(n => n.tag === 'select')[0];
  type(input, '只改另一组');
  await blur(input);
  select.value = 'a';
  select.fire('change');
  await openGroup(page, '另一组');
  await flush();
  assert.equal(titleInput(page), input, '在途时没收起');
  assert.ok(!log.sent.some(one => one.machine === 'a'), '在途时没切机器');
  reply.resolve({});
  await flush();
  assert.deepEqual(sentOf(log, 'groupRename'), [[{ group: OTHER, title: '只改另一组' }, 'b']]);
  // 没提交的脏稿（假 DOM 不发失焦）：换机器时暂存，另一台同一个群不带过去，换回来原样还在。
  await openGroup(page, '小组');
  type(titleInput(page), 'b 上小组的稿');
  await swapTo(page, 'a');
  await openGroup(page, '小组');
  assert.equal(titleInput(page).value, '小组', 'a 上的同一个群不带 b 的稿');
  await swapTo(page, 'b');
  await openGroup(page, '小组');
  assert.equal(titleInput(page).value, 'b 上小组的稿');
  assert.ok(!labeled(page, '保存群名').hidden);
  await press(titleInput(page), 'Enter');
  assert.deepEqual(sentOf(log, 'groupRename').at(-1), [{ group: GROUP, title: 'b 上小组的稿' }, 'b']);
});

// ---- 新建 / 邀请 / 按公钥拉黑 / 退群（模式 C）----
test('左取消右动作：新建、邀请、按公钥拉黑、退群确认的按钮顺序；取消清对应草稿与选择；文本框回车不触发', async t => {
  const friends = [{ author: CAROL, name: 'Carol' },
    { author: DAVE, name: 'Dave' }];
  const { page, log } = await open(t, { data: snapshot({ friends }) });
  assert.deepEqual(order(buttons(page, '新建群聊')[0], ['取消新建群聊', '新建群聊']), ['取消新建群聊', '新建群聊']);
  assert.deepEqual(order(buttons(page, '按公钥拉黑')[0], ['取消按公钥拉黑', '按公钥拉黑']), ['取消按公钥拉黑', '按公钥拉黑']);
  const create = inputOf(page, '群名'), block = inputOf(page, 'ed25519:… 公钥');
  type(create, '草稿群');
  await press(create, 'Enter');
  type(block, CAROL);
  await press(block, 'Enter');
  assert.deepEqual(writesOf(log), [], '回车不发');
  labeled(page, '取消新建群聊').click();
  labeled(page, '取消按公钥拉黑').click();
  await flush();
  assert.deepEqual([create.value, block.value], ['', '']);
  await openGroup(page, '小组');
  assert.deepEqual(order(buttons(page, '邀请入群')[0], ['取消邀请', '邀请入群']), ['取消邀请', '邀请入群']);
  const pick = page.all(n => n.tag === 'select' && n.attrs['aria-label'] === '邀请的好友')[0];
  pick.value = page.all(n => n.tag === 'option', pick)[1].attrs.value;
  pick.fire('change');
  labeled(page, '取消邀请').click();
  await flush();
  const again = page.all(n => n.tag === 'select' && n.attrs['aria-label'] === '邀请的好友')[0];
  assert.deepEqual(page.all(n => n.tag === 'option', again).map(o => 'selected' in o.attrs), [true, false], '取消回到默认选择');
  await click(page, '退出群聊');
  assert.deepEqual(order(buttons(page, '确认退群')[0], ['取消退群', '确认退群']), ['取消退群', '确认退群']);
  assert.deepEqual(writesOf(log), []);
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [[{ group: GROUP, author: CAROL }, 'a']]);
});

test('写在途：重复点只发一次、取消停用、不能收起群；回来后只清提交时那份输入，在途期间新打的字留着', async t => {
  const created = deferred(), left = deferred();
  const { page, log } = await open(t, { machines: [A, B], answer: { groupCreate: () => created.promise, groupLeave: () => left.promise } });
  const create = inputOf(page, '群名');
  type(create, '甲');
  await click(page, '新建群聊');
  await click(page, '新建群聊');
  assert.ok(disabled(labeled(page, '取消新建群聊')));
  type(create, '乙');
  created.resolve({ group: `grp:${'9'.repeat(32)}` });
  await flush();
  assert.deepEqual(sentOf(log, 'groupCreate'), [[{ title: '甲' }, 'a']]);
  assert.equal(create.value, '乙', '较新输入不被清');
  await openGroup(page, '小组');
  await click(page, '退出群聊');
  await click(page, '确认退群');
  await click(page, '确认退群');
  await openGroup(page, '小组');
  assert.ok(buttons(page, '确认退群').length === 1 && page.text().includes('退群不解散群'), '在途时确认留在原处，没收起');
  left.resolve({});
  await flush();
  assert.equal(sentOf(log, 'groupLeave').length, 1);
  assert.ok(page.text().includes('已退出群聊') && buttons(page, '确认退群').length === 0);
});

// 换到代号 `id` 的那个个人身份（见 open）。
const swapTo = async (page, id) => { page.swap(id); await click(page, '刷新'); };
const timeout = async t => { t.mock.timers.tick(30_000); await flush(); };

test('退群明确拒绝后取消：收起和重开都不留旧错误、不读写，只清本机本身份本群的退群提示', async t => {
  let root = ME;
  const deny = text => { throw Object.assign(new Error(text), { effects: 'none' }); };
  const { page, log } = await open(t, { machines: [A, B], answer: {
    groupSnapshot: () => ({ ...titled(), root }),
    groupInvite: () => deny('邀请被拒'),
    groupLeave: ({ group, expectedRoot }, machine) => deny(`退群被拒：${machine}/${expectedRoot}/${group}`),
  } });
  const confirm = async () => {
    await click(page, '退出群聊');
    await click(page, '确认退群');
  };
  await swapTo(page, 'b');
  await openGroup(page, '小组');
  await confirm();
  const cancelB = labeled(page, '取消退群');
  root = STRANGER;
  await swapTo(page, 'a');
  await openGroup(page, '小组');
  await confirm();
  root = ME;
  await click(page, '刷新');
  await openGroup(page, '另一组');
  await confirm();
  await openGroup(page, '小组');
  await click(page, '邀请入群');
  await confirm();
  cancelB.click();
  await flush();
  assert.ok(page.text().includes(`退群被拒：a/${ME}/${GROUP}`));
  const count = log.sent.length;
  labeled(page, '取消退群').click();
  await flush();
  assert.equal(buttons(page, '确认退群').length, 0);
  assert.doesNotMatch(page.text(), /退群被拒/);
  await click(page, '退出群聊');
  assert.equal(buttons(page, '确认退群').length, 1);
  assert.doesNotMatch(page.text(), /退群被拒/);
  assert.match(page.text(), /邀请被拒/);
  assert.equal(log.sent.length, count);
  assert.deepEqual(log.sent.filter(({ msg }) => msg.type === 'groupLeave').map(({ machine, msg }) => [machine, msg.payload]), [
    ['b', { expectedRoot: ME, group: GROUP }], ['a', { expectedRoot: STRANGER, group: GROUP }],
    ['a', { expectedRoot: ME, group: OTHER }], ['a', { expectedRoot: ME, group: GROUP }],
  ]);
  await openGroup(page, '另一组');
  assert.ok(page.text().includes(`退群被拒：a/${ME}/${OTHER}`));
  await swapTo(page, 'b');
  await openGroup(page, '小组');
  assert.ok(page.text().includes(`退群被拒：b/${ME}/${GROUP}`));
  root = STRANGER;
  await swapTo(page, 'a');
  await openGroup(page, '小组');
  assert.ok(page.text().includes(`退群被拒：a/${STRANGER}/${GROUP}`));
});

test('退群超时后取消：保留现状和行锁，迟到的明确拒绝仍显示并解锁', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const left = deferred();
  const { page, log } = await open(t, { answer: { groupLeave: () => left.promise } });
  await openGroup(page, '小组');
  await click(page, '退出群聊');
  await click(page, '确认退群');
  assert.ok(disabled(labeled(page, '取消退群')) && disabled(page.button('确认退群')));
  await timeout(t);
  const count = log.sent.length;
  labeled(page, '取消退群').click();
  await flush();
  assert.equal(buttons(page, '确认退群').length, 0);
  assert.match(page.text(), /现状：你现在仍在这个群里/);
  assert.ok(!disabled(page.button('结束等待')) && disabled(page.button('退出群聊')));
  assert.equal(log.sent.length, count);
  left.reject(Object.assign(new Error('迟到的退群拒绝'), { effects: 'none' }));
  await flush();
  assert.match(page.text(), /迟到的退群拒绝/);
  assert.equal(buttons(page, '确认退群').length + buttons(page, '结束等待').length, 0);
  assert.ok(!disabled(page.button('退出群聊')));
  assert.deepEqual(sentOf(log, 'groupLeave'), [[{ group: GROUP }, 'a']]);
});

test('写成功当场按发起身份与草稿版本结案，随后的刷新独立：刷新没回来就换到别的身份，别的身份同值的输入、同一群 ID 的退群确认都不受影响', async t => {
  let slow = null;
  const { page } = await open(t, { machines: [A, B], answer: { groupSnapshot: (_, machine) => (machine === 'a' && slow ? slow.promise : snapshot()) } });
  const create = inputOf(page, '群名'), release = () => { const d = slow; slow = null; d.resolve(snapshot()); };
  await swapTo(page, 'b');
  type(create, '甲');
  await swapTo(page, 'a');
  type(create, '甲');
  slow = deferred();
  await click(page, '新建群聊');
  assert.equal(create.value, '', '回复一到就清掉 a 上提交的那一版');
  assert.ok(page.text().includes('群聊已创建'));
  await swapTo(page, 'b');
  release();
  await flush();
  assert.equal(create.value, '甲', 'b 上同值的输入不被 a 的结案清掉');
  await swapTo(page, 'a');
  assert.equal(create.value, '');
  await openGroup(page, '小组');
  await click(page, '退出群聊');
  slow = deferred();
  await click(page, '确认退群');
  assert.equal(buttons(page, '确认退群').length, 0, 'a 的确认当场收起');
  await swapTo(page, 'b');
  await openGroup(page, '小组');
  await click(page, '退出群聊');
  release();
  await flush();
  assert.equal(buttons(page, '确认退群').length, 1, 'b 上同一群 ID 的退群确认留着');
});

test('超时只结束等待：晚到的成功照样结案并解锁，晚到的明确拒绝（effects: none）解锁保稿，可能有副作用的失败仍未决、不能重交', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const replies = [deferred(), deferred(), deferred()], NEW = `grp:${'9'.repeat(32)}`;
  const { page, log } = await open(t, { answer: { groupCreate: () => replies[sentOf(log, 'groupCreate').length - 1].promise } });
  const create = inputOf(page, '群名');
  type(create, '甲');
  await click(page, '新建群聊');
  await timeout(t);
  assert.ok(page.text().includes('没等到回复，结果待确认') && disabled(buttons(page, '新建群聊')[0]));
  replies[0].resolve({ group: NEW });
  await flush();
  assert.ok(page.text().includes('群聊已创建') && !page.text().includes('结果待确认'));
  assert.equal(create.value, '');
  assert.ok(!disabled(buttons(page, '新建群聊')[0]));
  type(create, '乙');
  await click(page, '新建群聊');
  await timeout(t);
  replies[1].reject(Object.assign(new Error('群名太长'), { effects: 'none' }));
  await flush();
  assert.ok(page.text().includes('群名太长') && !page.text().includes('结果待确认'));
  assert.equal(create.value, '乙');
  assert.ok(!disabled(buttons(page, '新建群聊')[0]));
  await click(page, '新建群聊');
  await timeout(t);
  replies[2].reject(Object.assign(new Error('写盘失败'), { effects: 'some' }));
  await flush();
  assert.ok(page.text().includes('写盘失败（没有标明无副作用，结果待确认'));
  assert.ok(disabled(buttons(page, '新建群聊')[0]), '可能有副作用：仍锁着');
  assert.equal(create.value, '乙');
  assert.equal(sentOf(log, 'groupCreate').length, 3);
});

for (const effects of ['some', 'unknown', undefined]) {
  test(`建群超时核对后迟到失败（${effects ?? '未标效果'}）：旧入口和旧读不能放行第二笔创建`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const before = deferred(), after = deferred();
    let read = snapshot();
    const { page, log } = await open(t, { machines: [A, B], answer: { groupSnapshot: () => read }, post: { groupCreate: () => Promise.resolve() } });
    const done = () => labeled(page, '结束等待：新建群聊');
    type(inputOf(page, '群名'), '甲');
    await click(page, '新建群聊');
    const { rid } = log.sent.at(-1).msg;
    await timeout(t);
    const old = done();
    assert.ok(!disabled(old));
    assert.match(page.text(), /现状：列表里现在没有名为「甲」的群/);
    read = before.promise;
    await click(page, '刷新');
    read = after.promise;
    page.reply({ type: 'reply', rid, ok: false, error: '建群失败', ...(effects ? { effects } : {}) }, A);
    await flush();
    assert.equal(sentOf(log, 'groupSnapshot').length, 4);
    const checkLocked = async () => {
      old.click();
      await click(page, '新建群聊');
      assert.equal(sentOf(log, 'groupCreate').length, 1, '旧结束入口不能放行重复建群');
      assert.ok(disabled(done()) && disabled(page.button('新建群聊')));
      assert.match(page.text(), /建群失败.*结果待确认/);
      assert.doesNotMatch(page.text(), /现状：|已结束等待/);
      assert.equal(inputOf(page, '群名').value, '甲');
    };
    await checkLocked();
    before.resolve(snapshot());
    await flush();
    await checkLocked();
    after.reject(new Error('离线'));
    await flush();
    assert.match(page.text(), /读取失败：离线/);
    await checkLocked();
    read = snapshot();
    await swapTo(page, 'b');
    assert.equal(done(), undefined);
    read = snapshot({ root: STRANGER });
    await swapTo(page, 'a');
    assert.equal(done(), undefined);
    read = snapshot();
    read.groups[0].title = '甲';
    await click(page, '刷新');
    old.click();
    assert.match(page.text(), /现状：列表里现有 1 个名为「甲」的群/);
    assert.ok(!disabled(done()) && disabled(page.button('新建群聊')));
    const count = log.sent.length;
    done().click();
    await flush();
    assert.equal(log.sent.length, count, '结束等待不读写');
    assert.match(page.text(), /已结束等待.*重复/);
    assert.equal(inputOf(page, '群名').value, '甲');
    await click(page, '新建群聊');
    assert.deepEqual(sentOf(log, 'groupCreate'), Array(2).fill([{ title: '甲' }, 'a']));
  });
}

test('未决时成功的读只写现状：不认领同名新群、不解锁；读失败与换了身份的读不给结束等待；结束等待零写入、保稿，重交须再点', async t => {
  let reads = 'ok', root = ME, created = false;
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => {
      if (reads === 'fail') throw new Error('这台电脑离线');
      const d = snapshot({ root });
      if (created) d.groups.push({ group: `grp:${'9'.repeat(32)}`, title: '甲', active: true, members: [], neighbors: {}, incoming: [] });
      return d;
    },
    groupCreate: () => { throw Object.assign(new Error('签名后落盘失败'), { effects: undefined }); },
  } });
  const create = inputOf(page, '群名'), done = () => labeled(page, '结束等待：新建群聊');
  type(create, '甲');
  reads = 'fail';
  await click(page, '新建群聊');
  assert.ok(page.text().includes('签名后落盘失败（没有标明无副作用'), '没标 effects 的失败不当明确拒绝');
  assert.ok(disabled(buttons(page, '新建群聊')[0]) && disabled(done()), '读失败：没有现状，不能结束等待');
  created = true;
  reads = 'ok';
  root = STRANGER;
  await click(page, '刷新');
  assert.ok(done() === undefined && !page.text().includes('现状：') && !page.text().includes('签名后落盘失败'), '换了身份：旧身份的未决不显示');
  assert.ok(!disabled(buttons(page, '新建群聊')[0]) && create.value === '', '也不锁新身份，输入按身份分开');
  root = ME;
  await click(page, '刷新');
  assert.equal(create.value, '甲', '切回原身份，草稿还在');
  assert.ok(page.text().includes('现状：列表里现有 1 个名为「甲」的群，看不出是不是这次建的。'));
  assert.ok(page.text().includes('如果那次其实已生效，再提交会重复'));
  assert.ok(disabled(buttons(page, '新建群聊')[0]) && !page.text().includes('群聊已创建'), '出现同名新群也不认领、不解锁');
  done().click();
  await flush();
  assert.equal(sentOf(log, 'groupCreate').length, 1, '结束等待零写入');
  assert.ok(page.text().includes('已结束等待（没有写任何东西）'));
  assert.equal(create.value, '甲', '草稿留着');
  page.intervals[0]();
  await flush();
  assert.equal(sentOf(log, 'groupCreate').length, 1, '不自动重发');
  await click(page, '新建群聊');
  assert.equal(sentOf(log, 'groupCreate').length, 2, '显式再点才重交');
});

test('未决按身份与请求隔离：别的身份的读、过时的读不给结束等待；结束等待后旧请求晚到的回复不影响新提交', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [deferred(), deferred()];
  let bReads = 'ok', late = null;
  const { page, log } = await open(t, { machines: [A, B], machine: B, answer: {
    groupSnapshot: (_, machine) => {
      if (machine === 'a') return snapshot();
      if (bReads === 'fail') throw new Error('这台电脑离线');
      return bReads === 'late' ? late.promise : snapshot();
    },
    groupCreate: () => calls[sentOf(log, 'groupCreate').length - 1].promise,
  } });
  const create = inputOf(page, '群名'), done = () => labeled(page, '结束等待：新建群聊');
  type(create, '甲');
  bReads = 'fail';
  await click(page, '新建群聊');
  await timeout(t);
  assert.ok(disabled(done()));
  await swapTo(page, 'a');
  assert.equal(done(), undefined, 'a 没有 b 的未决');
  assert.ok(!disabled(buttons(page, '新建群聊')[0]));
  bReads = 'late';
  late = deferred();
  await swapTo(page, 'b');
  await swapTo(page, 'a');
  late.resolve(snapshot());
  await flush();
  bReads = 'fail';
  await swapTo(page, 'b');
  assert.ok(page.text().includes('读取失败'));
  bReads = 'ok';
  await click(page, '刷新');
  assert.equal(create.value, '甲', '读到 b 的身份后换上 b 的草稿');
  assert.ok(!disabled(done()), 'b 自己的新读才给结束等待');
  done().click();
  await flush();
  await click(page, '新建群聊');
  calls[0].resolve({ group: `grp:${'9'.repeat(32)}` });
  await flush();
  assert.ok(!page.text().includes('群聊已创建') && create.value === '甲', '已结案请求的晚到成功不动新提交与草稿');
  assert.ok(disabled(buttons(page, '新建群聊')[0]), '新提交仍在途');
  calls[1].resolve({ group: `grp:${'8'.repeat(32)}` });
  await flush();
  assert.ok(page.text().includes('群聊已创建'));
  assert.equal(create.value, '');
});

const topStatus = page => page.all(n => n.tag === 'section')[0].textContent;
const accept = '同意加入（签 join）', decline = '拒绝';
const joined = () => snapshot({ pendingInvites: [], groups: [{ ...snapshot().groups[0], group: INVITED, title: '新朋友群' }] });
const inviteRow = page => page.button(accept).parentNode.parentNode;

const refusal = '没有这个群的待处理邀请';
const [bobInvite] = snapshot().pendingInvites;
const carolInvite = { ...bobInvite, inviter: { author: CAROL, name: 'Carol' } };
const signedInvite = { ...bobInvite, admitHash: '1'.repeat(64) };
function checkSingleAnswer(log) {
  assert.deepEqual(log.sent.filter(one => one.msg.type !== 'groupSnapshot'), [
    { machine: 'a', msg: { type: 'groupAcceptInvite', rid: 'g2', payload: { expectedRoot: ME, group: INVITED } } },
  ]);
}

for (const [label, original, next, keep] of [
  ['直接换成 Carol', bobInvite, carolInvite, false],
  ['先消失再换成 Carol', bobInvite, null, false],
  ['原邀请复读', signedInvite, { ...signedInvite }, true],
  ['同人同机重新签发', signedInvite, { ...signedInvite, admitHash: '2'.repeat(64) }, false],
  ['旧快照仅改名', bobInvite, { ...bobInvite, title: '新标题', inviter: { ...bobInvite.inviter, name: '新名字' } }, true],
  ['旧快照仅换公钥', bobInvite, { ...bobInvite, inviter: { ...bobInvite.inviter, author: CAROL } }, false],
]) {
  test(`群邀请：明确拒绝后${label}，只在原邀请保留原因`, async t => {
    let read = snapshot({ pendingInvites: [original] });
    const { page, log } = await open(t, { answer: {
      groupSnapshot: () => read,
      groupAcceptInvite: () => { throw Object.assign(new Error(refusal), { effects: 'none' }); },
    } });
    read = snapshot({ pendingInvites: next ? [next] : [] });
    await click(page, accept);
    if (!next) {
      assert.equal(page.button(accept), undefined);
      read = snapshot({ pendingInvites: [carolInvite] });
      await click(page, '刷新');
    }
    const check = () => {
      assert.ok(inviteRow(page).textContent.includes(`邀请人：${read.pendingInvites[0].inviter.name}`));
      assert.equal(inviteRow(page).textContent.includes(refusal), keep);
      assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
    };
    check();
    await click(page, '刷新');
    check();
    checkSingleAnswer(log);
  });
}

for (const [when, before, reject] of [
  ['换人后迟到拒绝', false, true],
  ['换人前结束等待', true, false],
  ['换人后结束等待', false, false],
]) {
  test(`群邀请：Bob 超时，${when}，Carol 不继承结案提示`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const late = deferred(), next = snapshot({ pendingInvites: [{ ...carolInvite, admitHash: '3'.repeat(64) }] });
    let read = snapshot({ pendingInvites: [signedInvite] });
    const { page, log } = await open(t, { answer: {
      groupSnapshot: () => read, groupAcceptInvite: () => late.promise,
    } });
    await click(page, accept);
    if (!before) read = next;
    await timeout(t);
    assert.match(inviteRow(page).textContent, read === next ? /邀请人：Carol/ : /邀请人：Bob/);
    assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
    if (reject) {
      const fresh = deferred();
      read = fresh.promise;
      late.reject(Object.assign(new Error(refusal), { effects: 'none' }));
      await flush();
      assert.ok(!inviteRow(page).textContent.includes(refusal));
      assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
      fresh.resolve(next);
      read = next;
      await flush();
    } else {
      const count = log.sent.length;
      await click(page, '结束等待');
      assert.equal(log.sent.length, count);
      if (before) {
        assert.match(inviteRow(page).textContent, /已结束等待/);
        read = next;
        await click(page, '刷新');
      }
    }
    const check = () => {
      assert.match(inviteRow(page).textContent, /邀请人：Carol/);
      assert.doesNotMatch(page.text(), /没有这个群的待处理邀请|结束等待|结果待确认/);
      assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
    };
    check();
    await click(page, '刷新');
    check();
    checkSingleAnswer(log);
  });
}

for (const same of [false, true]) {
  test(`群邀请：换身份后迟到拒绝后切回，同群${same ? '投影完全相同' : '改由 Carol 邀请'}不沿用旧结果`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const late = deferred(), back = deferred();
    let read = snapshot();
    const { page, log } = await open(t, { machines: [A, B], answer: {
      groupSnapshot: () => read, groupDeclineInvite: () => late.promise,
    } });
    await click(page, decline);
    await timeout(t);
    const old = [page.button(accept), page.button(decline)];
    assert.ok(old.every(disabled));
    await swapTo(page, 'b');
    late.resolve({});
    await flush();
    assert.doesNotMatch(page.text(), /已拒绝邀请|结果待确认/);
    assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
    read = back.promise;
    await swapTo(page, 'a');
    for (const button of old) button.click();
    if (same) {
      back.resolve(snapshot({ root: DAVE }));
      await flush();
      assert.doesNotMatch(page.text(), /已拒绝邀请|结果待确认/);
      assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
      read = snapshot();
      await click(page, '刷新');
    } else {
      read = snapshot();
      read.pendingInvites[0].inviter = { author: CAROL, name: 'Carol' };
      back.resolve(read);
      await flush();
    }
    const check = () => {
      assert.match(inviteRow(page).textContent, same ? /邀请人：Bob/ : /邀请人：Carol/);
      assert.doesNotMatch(inviteRow(page).textContent, /已拒绝邀请|结果待确认|尚未更新/);
      assert.doesNotMatch(topStatus(page), /已拒绝邀请|结果待确认/);
      assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
    };
    check();
    await click(page, '刷新');
    check();
    const reads = same ? ['a', 'a', 'b', 'b', 'a', 'a', 'a'] : ['a', 'a', 'b', 'b', 'a', 'a'];
    assert.deepEqual(sentOf(log, 'groupSnapshot').map(([, id]) => id), reads);
    assert.deepEqual(sentOf(log, 'groupDeclineInvite'), [[{ group: INVITED }, 'a']]);
    assert.equal(log.sent.length, reads.length + 1);
    read = joined();
    await click(page, accept);
    assert.deepEqual(sentOf(log, 'groupAcceptInvite'), [[{ group: INVITED }, 'a']]);
    assert.deepEqual(sentOf(log, 'groupSnapshot').at(-1), [{}, 'a']);
    assert.equal(log.sent.length, reads.length + 3);
    assert.equal(page.button(accept), undefined);
    assert.match(topStatus(page), /已加入群聊/);
    assert.doesNotMatch(topStatus(page), /上一笔|已拒绝邀请/);
  });
}

for (const [label, command] of [[accept, 'groupAcceptInvite'], [decline, 'groupDeclineInvite']]) {
  test(`群邀请：${label}发送兑现但回执丢失，同值新读只允许手动结束，旧回执不影响另一群或重试`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const data = snapshot();
    data.pendingInvites.push({ ...data.pendingInvites[0], group: LEFT, title: '旧群' });
    let read = data;
    const { page, log } = await open(t, { machines: [A, B], machine: B, answer: { groupSnapshot: () => read },
      post: { [command]: () => Promise.resolve() } });
    const opposite = label === accept ? decline : accept;
    const other = label === accept ? 'groupDeclineInvite' : 'groupAcceptInvite';
    await click(page, label);
    const { rid } = log.sent.at(-1).msg;
    await timeout(t);
    for (let i = 0; i < 3; i++) await click(page, '刷新');
    for (const action of [accept, decline]) {
      assert.deepEqual(buttons(page, action).map(disabled), [true, false]);
      await click(page, action);
    }
    assert.deepEqual(sentOf(log, 'groupSnapshot'), Array(5).fill([{}, 'b']));
    assert.deepEqual(sentOf(log, command), [[{ group: INVITED }, 'b']]);
    assert.equal(log.sent.length, 6);
    assert.ok(page.button('结束等待'), '五次读取后仍应能手动结束等待');
    assert.match(inviteRow(page).textContent, /结果待确认.*现状：.*不会撤销.*仍可能生效/);
    await swapTo(page, 'a');
    assert.equal(page.button('结束等待'), undefined);
    read = { ...data, root: BOB };
    await swapTo(page, 'b');
    assert.equal(page.button('结束等待'), undefined);
    read = data;
    await click(page, '刷新');
    assert.ok(!disabled(page.button('结束等待')));
    assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
    await click(page, opposite, 1);
    const notice = topStatus(page);
    assert.match(notice, label === accept ? /已拒绝邀请/ : /已加入群聊/);
    assert.deepEqual(sentOf(log, other), [[{ group: LEFT }, 'b']]);
    const close = page.button('结束等待');
    close.click();
    close.click();
    await flush();
    assert.equal(log.sent.length, 11);
    assert.equal(topStatus(page), notice);
    assert.match(inviteRow(page).textContent, /已结束等待.*结果仍无法确认/);
    assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
    const closed = page.text();
    page.reply({ type: 'reply', rid, ok: true }, B);
    await flush();
    assert.equal(page.text(), closed);
    assert.equal(log.sent.length, 11);
    await click(page, label);
    const retry = log.sent.at(-1).msg.rid;
    assert.notEqual(retry, rid);
    await timeout(t);
    close.click();
    page.reply({ type: 'reply', rid, ok: false, effects: 'none', error: '旧回执' }, B);
    await flush();
    assert.match(inviteRow(page).textContent, /结果待确认.*结束等待/);
    assert.doesNotMatch(page.text(), /旧回执|已结束等待/);
    assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
    assert.deepEqual(sentOf(log, command), Array(2).fill([{ group: INVITED }, 'b']));
    assert.deepEqual(sentOf(log, 'groupSnapshot').map(([, id]) => id), ['b', 'b', 'b', 'b', 'b', 'a', 'b', 'b', 'b', 'b']);
    assert.equal(log.sent.length, 13);
  });

  for (const late of [false, true]) {
    test(`群邀请：${label}${late ? '迟到' : '正常'}成功后旧行不再提交，回执后的新快照才恢复操作`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const reply = deferred(), stale = deferred(), fresh = deferred();
      let read = snapshot();
      const { page, log } = await open(t, { machines: [A, B], machine: B, answer: {
        groupSnapshot: () => read, [command]: () => reply.promise,
      } });
      const result = label === accept ? /已加入群聊/ : /已拒绝邀请/;
      const opposite = label === accept ? decline : accept;
      const old = [page.button(label), page.button(opposite)];
      const writes = () => log.sent.filter(x => x.msg.type !== 'groupSnapshot').map(({ machine, msg }) => [machine, msg.type, msg.payload.group]);
      const first = ['b', command, INVITED];
      const check = async () => {
        assert.match(topStatus(page), result);
        assert.doesNotMatch(page.text(), /结果待确认|结束等待|响应超时/);
        for (const button of old) button.click();
        await click(page, opposite);
        await click(page, label);
        assert.deepEqual(writes(), [first]);
        assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
      };
      await click(page, label);
      if (late) {
        read = stale.promise;
        await timeout(t);
      }
      read = fresh.promise;
      reply.resolve({});
      await flush();
      const held = page.button(opposite);
      await check();
      if (late) {
        stale.resolve(snapshot());
        await flush();
        await check();
        fresh.resolve(snapshot());
        await flush();
        assert.doesNotMatch(inviteRow(page).textContent, result);
        assert.match(topStatus(page), /上一笔邀请的处理结果/);
        assert.match(topStatus(page), result);
      } else {
        fresh.reject(new Error('离线'));
        await flush();
        assert.match(topStatus(page), /读取失败：离线/);
        await check();
        read = label === accept ? joined() : snapshot({ pendingInvites: [] });
        await click(page, '刷新');
        assert.equal(page.button(accept), undefined);
        assert.match(topStatus(page), result);
        read = snapshot();
        await click(page, '刷新');
        assert.doesNotMatch(page.text(), result);
      }
      assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
      held.click();
      await flush();
      assert.deepEqual(writes(), [first]);
      await click(page, opposite);
      assert.deepEqual(writes(), [first, ['b', opposite === accept ? 'groupAcceptInvite' : 'groupDeclineInvite', INVITED]]);
      assert.deepEqual(sentOf(log, 'groupSnapshot'), Array(late ? 4 : 5).fill([{}, 'b']));
    });
  }

  for (const [effects, late] of [[undefined, false], ['unknown', false], [undefined, true], ['unknown', true]]) {
    test(`群邀请：${label}${late ? '超时后' : ''}发送失败（${effects ?? '无 effects'}），只凭失败后新读结束等待`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const send = deferred(), stale = deferred(), fresh = deferred();
      let read = snapshot();
      const { page, log } = await open(t, { machines: [A, B], machine: B, answer: { groupSnapshot: () => read },
        post: { [command]: () => writes().length === 1 ? send.promise : Promise.resolve() } });
      const writes = () => log.sent.filter(x => x.msg.type !== 'groupSnapshot');
      const locked = () => assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
      await click(page, label);
      const { rid } = writes()[0].msg;
      if (late) {
        read = stale.promise;
        await timeout(t);
        assert.match(topStatus(page), /响应超时/);
        locked();
      }
      read = fresh.promise;
      const error = new Error('连接不可用');
      if (effects) error.effects = effects;
      send.reject(error);
      await flush();
      if (late) stale.resolve(snapshot());
      page.reply({ type: 'reply', rid, ok: true }, B);
      await flush();
      locked();
      assert.match(inviteRow(page).textContent, /发送失败：连接不可用.*结果待确认/);
      assert.equal(page.button('结束等待'), undefined);
      fresh.reject(new Error('离线'));
      await flush();
      assert.match(topStatus(page), /读取失败：离线/);
      assert.equal(page.button('结束等待'), undefined);
      locked();
      read = snapshot();
      await swapTo(page, 'a');
      assert.equal(page.button('结束等待'), undefined);
      read = snapshot({ root: BOB });
      await swapTo(page, 'b');
      assert.equal(page.button('结束等待'), undefined);
      read = snapshot();
      await click(page, '刷新');
      locked();
      assert.match(inviteRow(page).textContent, /现状：.*无法确认/);
      assert.ok(!disabled(page.button('结束等待')));
      await click(page, '结束等待');
      assert.match(inviteRow(page).textContent, /已结束等待.*结果仍无法确认/);
      assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
      assert.deepEqual(sentOf(log, 'groupSnapshot').map(([, id]) => id), late ? ['b', 'b', 'b', 'a', 'b', 'b'] : ['b', 'b', 'a', 'b', 'b']);
      assert.equal(writes().length, 1);
      await click(page, label);
      assert.equal(writes().length, 2);
      assert.deepEqual(sentOf(log, command), [[{ group: INVITED }, 'b'], [{ group: INVITED }, 'b']]);
      const retry = writes()[1].msg.rid;
      assert.notEqual(retry, rid);
      page.reply({ type: 'reply', rid, ok: false, effects: 'none', error: '过时回执' }, B);
      await flush();
      locked();
      assert.doesNotMatch(page.text(), /过时回执|已结束等待/);
      page.reply({ type: 'reply', rid: retry, ok: true }, B);
      await flush();
      assert.match(topStatus(page), label === accept ? /已加入群聊/ : /已拒绝邀请/);
    });
  }

  test(`群邀请：${label}发送失败明确 none 可重试，成功回执之后的发送拒绝不再结案`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = deferred(), second = deferred();
    const { page, log } = await open(t, { post: { [command]: () => sentOf(log, command).length === 1 ? first.promise : second.promise } });
    await click(page, label);
    if (label === decline) await timeout(t);
    first.reject(Object.assign(new Error('未发出'), { effects: 'none' }));
    await flush();
    assert.match(inviteRow(page).textContent, /发送失败：未发出/);
    assert.doesNotMatch(page.text(), /结果待确认|结束等待/);
    assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
    await click(page, label);
    assert.equal(sentOf(log, command).length, 2);
    const { rid } = log.sent.at(-1).msg;
    await timeout(t);
    page.reply({ type: 'reply', rid, ok: true }, A);
    await flush();
    const count = log.sent.length;
    second.reject(new Error('迟到的发送失败'));
    await flush();
    assert.equal(log.sent.length, count);
    assert.match(topStatus(page), label === accept ? /已加入群聊/ : /已拒绝邀请/);
    assert.doesNotMatch(page.text(), /发送失败|结果待确认|结束等待/);
  });

  test(`群邀请：${label}失败缺少 effects，原身份重读仍列同群才可结束等待，另点才重发`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const first = deferred(), second = deferred(), stale = deferred();
    let read = snapshot();
    const { page, log } = await open(t, { machines: [A, B], answer: {
      groupSnapshot: () => { if (read instanceof Error) throw read; return read; },
      [command]: () => sentOf(log, command).length === 1 ? first.promise : second.promise,
    } });
    const writes = () => log.sent.filter(x => x.msg.type !== 'groupSnapshot').map(({ machine, msg }) => [machine, msg.type, msg.payload.group]);
    const target = ['a', command, INVITED];
    const checkLocked = async () => {
      assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
      assert.match(inviteRow(page).textContent, /落盘失败.*结果待确认/);
      await click(page, accept);
      await click(page, decline);
      assert.deepEqual(writes(), [target]);
    };
    await click(page, label);
    read = new Error('离线');
    first.reject(new Error('落盘失败'));
    await flush();
    assert.match(topStatus(page), /读取失败：离线.*落盘失败/);
    await checkLocked();
    assert.equal(page.button('结束等待'), undefined);
    read = stale.promise;
    await click(page, '刷新');
    read = snapshot();
    await swapTo(page, 'b');
    assert.equal(page.button('结束等待'), undefined);
    read = snapshot({ root: BOB });
    await swapTo(page, 'a');
    assert.equal(page.button('结束等待'), undefined);
    assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
    read = snapshot();
    await click(page, '刷新');
    await click(page, '刷新');
    await checkLocked();
    assert.ok(!disabled(page.button('结束等待')), '同群待办仍在，可手动结束等待');
    assert.match(inviteRow(page).textContent, /现状：.*无法确认/);
    read = new Error('离线');
    await click(page, '刷新');
    stale.resolve(snapshot());
    await flush();
    assert.equal(page.button('结束等待'), undefined);
    await checkLocked();
    read = snapshot();
    await click(page, '刷新');
    assert.ok(!disabled(page.button('结束等待')));
    await click(page, '结束等待');
    assert.deepEqual(writes(), [target]);
    assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
    assert.match(inviteRow(page).textContent, /已结束等待.*结果仍无法确认/);
    assert.doesNotMatch(page.text(), /结果待确认|已加入群聊|已拒绝邀请/);
    await click(page, label);
    assert.deepEqual(writes(), [target, target]);
    assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
    assert.doesNotMatch(page.text(), /已结束等待|落盘失败/);
    second.resolve({});
    await flush();
    assert.match(topStatus(page), label === accept ? /已加入群聊/ : /已拒绝邀请/);
  });

  for (const result of ['成功', '明确无副作用', '副作用不明', '部分生效']) {
    test(`群邀请：${label}核对后迟到的${result}回执使旧结束入口失效`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      const before = deferred(), after = deferred();
      let read = snapshot();
      const { page, log } = await open(t, { answer: { groupSnapshot: () => read }, post: { [command]: () => Promise.resolve() } });
      await click(page, label);
      const { rid } = log.sent.at(-1).msg;
      await timeout(t);
      const old = page.button('结束等待');
      assert.ok(!disabled(old));
      read = before.promise;
      // 自动轮询保留上次快照，回执后的同内容新读仍须更新行锁与结束等待资格。
      page.intervals[0]();
      await flush();
      read = after.promise;
      const reply = result === '成功' ? { ok: true } : { ok: false, error: '处理失败' };
      if (result === '明确无副作用') reply.effects = 'none';
      if (result === '部分生效') reply.effects = 'some';
      page.reply({ type: 'reply', rid, ...reply }, A);
      await flush();
      assert.equal(page.button('结束等待'), undefined);
      before.resolve(snapshot());
      await flush();
      old.click();
      assert.equal(page.button('结束等待'), undefined);
      assert.doesNotMatch(page.text(), /已结束等待|响应超时/);
      assert.equal(disabled(page.button(accept)), result !== '明确无副作用');
      assert.equal(disabled(page.button(decline)), result !== '明确无副作用');
      if (result === '成功') assert.match(inviteRow(page).textContent, /尚未更新/);
      else assert.match(inviteRow(page).textContent, /处理失败/);
      after.resolve(snapshot());
      await flush();
      old.click();
      if (result === '副作用不明' || result === '部分生效') {
        assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
        assert.match(inviteRow(page).textContent, /处理失败.*现状：/);
        await click(page, '结束等待');
      } else {
        assert.equal(page.button('结束等待'), undefined);
        assert.doesNotMatch(page.text(), /已结束等待|结果待确认/);
      }
      assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
      assert.deepEqual(sentOf(log, 'groupSnapshot'), Array(4).fill([{}, 'a']));
      assert.deepEqual(sentOf(log, command), [[{ group: INVITED }, 'a']]);
      assert.equal(log.sent.length, 5);
    });
  }

  test(`群邀请：${label}在途和超时后锁住两个方向，仍列邀请、读失败与过时的已入群快照都不解锁`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const late = deferred(), stale = deferred(), early = deferred(), fresh = deferred();
    let read = snapshot();
    const { page, log } = await open(t, { answer: {
      groupSnapshot: () => { if (read instanceof Error) throw read; return read; },
      [command]: () => late.promise,
    } });
    const old = page.button(decline);
    await click(page, label);
    assert.match(inviteRow(page).textContent, /结果待确认/);
    const check = async () => {
      assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
      old.click();
      await click(page, accept);
      await click(page, decline);
      assert.deepEqual(log.sent.filter(x => x.msg.type !== 'groupSnapshot').map(x => x.msg.type), [command]);
    };
    await check();
    // 强制触发在途时已停用的刷新，让该读在超时后才返回。
    t.mock.timers.tick(29_000);
    read = early.promise;
    await click(page, '刷新');
    read = fresh.promise;
    t.mock.timers.tick(1_000);
    await flush();
    assert.equal(page.button('结束等待'), undefined);
    early.resolve(snapshot());
    await flush();
    assert.match(inviteRow(page).textContent, /结果待确认/);
    assert.equal(buttons(page, '结束等待').length, 0);
    await check();
    fresh.reject(new Error('离线'));
    await flush();
    assert.match(page.text(), /读取失败：离线/);
    assert.equal(page.button('结束等待'), undefined);
    await check();
    read = snapshot();
    await click(page, '刷新');
    assert.ok(!disabled(page.button('结束等待')));
    await check();
    read = stale.promise;
    await click(page, '刷新');
    read = snapshot();
    read.pendingInvites[0].title = '新标题';
    await click(page, '刷新');
    stale.resolve(joined());
    await flush();
    await check();
    read = new Error('离线');
    await click(page, '刷新');
    assert.match(page.text(), /读取失败：离线/);
    assert.match(inviteRow(page).textContent, /结果待确认/);
    assert.equal(page.button('结束等待'), undefined);
    await check();
    read = joined();
    await click(page, '刷新');
    assert.ok(groupHead(page, '新朋友群'));
    assert.equal(page.button(accept), undefined);
    assert.doesNotMatch(page.text(), /结果待确认|已拒绝邀请/);
    assert.match(topStatus(page), /当前已加入群聊/);
    late.reject(new Error('旧请求失败'));
    await flush();
    assert.doesNotMatch(page.text(), /旧请求失败/);
    assert.deepEqual(sentOf(log, 'groupSnapshot'), Array(8).fill([{}, 'a']));
    assert.equal(log.sent.length, 9);
  });
}

test('群邀请：拒绝成功后读取失败，恢复时保留另一群行内错误和更新的顶部提示', async t => {
  const data = snapshot(), failed = deferred();
  data.pendingInvites.push({ ...data.pendingInvites[0], group: LEFT, title: '旧群' });
  let read = data;
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => read,
    groupAcceptInvite: () => { throw Object.assign(new Error('旧群已关闭'), { effects: 'none' }); },
  } });
  read = failed.promise;
  await click(page, decline);
  failed.reject(new Error('离线'));
  await flush();
  assert.match(topStatus(page), /读取失败：离线.*已拒绝邀请/);
  await click(page, accept, 1);
  type(inputOf(page, '群名'), '新群');
  await click(page, '新建群聊');
  assert.match(inviteRow(page).textContent, /已拒绝邀请.*尚未更新/);
  assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
  await click(page, accept);
  await click(page, decline);
  read = data;
  await click(page, '刷新');
  assert.doesNotMatch(page.text(), /已拒绝邀请|尚未更新|离线/);
  assert.match(buttons(page, accept)[1].parentNode.parentNode.textContent, /旧群已关闭/);
  assert.match(topStatus(page), /群聊已创建/);
  assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
  assert.deepEqual(sentOf(log, 'groupDeclineInvite'), [[{ group: INVITED }, 'a']]);
  assert.deepEqual(sentOf(log, 'groupAcceptInvite'), [[{ group: LEFT }, 'a']]);
  assert.deepEqual(sentOf(log, 'groupCreate'), [[{ title: '新群' }, 'a']]);
  assert.deepEqual(sentOf(log, 'groupSnapshot'), Array(5).fill([{}, 'a']));
});

test('群邀请：成功后只锁原身份的原群，过时读取和旧按钮不影响另一群的结果', async t => {
  const data = snapshot(), first = deferred(), second = deferred();
  data.pendingInvites.push({ ...data.pendingInvites[0], group: LEFT, title: '旧群' });
  let read = data;
  const { page, log } = await open(t, { machines: [A, B], answer: { groupSnapshot: () => read } });
  read = first.promise;
  await click(page, accept);
  const old = page.button(decline);
  assert.deepEqual(buttons(page, decline).map(disabled), [true, false]);
  read = second.promise;
  await click(page, decline, 1);
  first.resolve(data);
  await flush();
  assert.deepEqual(buttons(page, accept).map(disabled), [true, true]);
  assert.match(inviteRow(page).textContent, /已加入群聊/);
  assert.match(topStatus(page), /已拒绝邀请/);
  assert.doesNotMatch(topStatus(page), /已加入群聊/);
  second.resolve({ ...data, root: BOB });
  await flush();
  const checkOther = async () => {
    old.click();
    await flush();
    assert.deepEqual(buttons(page, decline).map(disabled), [false, false]);
    assert.doesNotMatch(page.text(), /已加入群聊|已拒绝邀请|结果待确认/);
  };
  await checkOther();
  read = data;
  await swapTo(page, 'b');
  await checkOther();
  await swapTo(page, 'a');
  await checkOther();
  await click(page, decline);
  assert.deepEqual(sentOf(log, 'groupAcceptInvite'), [[{ group: INVITED }, 'a']]);
  assert.deepEqual(sentOf(log, 'groupDeclineInvite'), [[{ group: LEFT }, 'a'], [{ group: INVITED }, 'a']]);
  assert.deepEqual(sentOf(log, 'groupSnapshot').map(([, id]) => id), ['a', 'a', 'a', 'b', 'a', 'a']);
});

test('群邀请：发送同步抛错也要等新快照核对后由用户结束等待', async t => {
  const { page, log } = await open(t, { post: { groupAcceptInvite: () => { throw new Error('断线'); } } });
  await click(page, accept);
  assert.match(inviteRow(page).textContent, /发送失败：断线.*结果待确认/);
  assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
  assert.ok(!disabled(page.button('结束等待')));
  await click(page, '结束等待');
  assert.deepEqual(sentOf(log, 'groupAcceptInvite'), [[{ group: INVITED }, 'a']]);
});

test('群邀请：拒绝超时后待办消失只说明当前无邀请，再出现时旧回执不能结算新的同意', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = deferred(), second = deferred();
  let data = snapshot();
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => data, groupDeclineInvite: () => first.promise, groupAcceptInvite: () => second.promise,
  } });
  const old = page.button(decline);
  await click(page, decline);
  await timeout(t);
  data = snapshot({ pendingInvites: [] });
  await click(page, '刷新');
  assert.equal(page.button(decline), undefined);
  assert.match(topStatus(page), /暂无待处理邀请/);
  assert.doesNotMatch(page.text(), /结果待确认|已拒绝邀请|已加入群聊/);
  data = snapshot();
  await click(page, '刷新');
  assert.doesNotMatch(page.text(), /结果待确认|已拒绝邀请|已加入群聊|暂无待处理/);
  assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
  old.click();
  await click(page, accept);
  await timeout(t);
  first.resolve({});
  await flush();
  assert.equal(sentOf(log, 'groupDeclineInvite').length, 1);
  assert.equal(sentOf(log, 'groupAcceptInvite').length, 1);
  assert.doesNotMatch(page.text(), /已拒绝邀请/);
  assert.match(inviteRow(page).textContent, /结果待确认/);
  assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
  second.resolve({});
  await flush();
  assert.match(topStatus(page), /已加入群聊/);
  assert.doesNotMatch(page.text(), /结果待确认/);
  data = joined();
  await click(page, '刷新');
  data = snapshot();
  await click(page, '刷新');
  assert.doesNotMatch(page.text(), /已加入群聊|已拒绝邀请|结果待确认/);
});

test('群邀请：同意的迟到成功只记原行，不盖另一群拒绝的待确认提示，原行消失再出现不带旧结果', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = deferred(), [one] = snapshot().pendingInvites;
  const other = { ...one, group: LEFT, title: '旧群' };
  const fresh = deferred();
  let read = snapshot({ pendingInvites: [one, other] });
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => read,
    groupAcceptInvite: () => late.promise, groupDeclineInvite: () => new Promise(() => {}),
  } });
  await click(page, accept);
  await timeout(t);
  await click(page, decline, 1);
  await timeout(t);
  read = fresh.promise;
  late.resolve({});
  await flush();
  assert.match(inviteRow(page).textContent, /已加入群聊/);
  assert.match(topStatus(page), /结果待确认/);
  assert.deepEqual(buttons(page, accept).map(disabled), [true, true]);
  await click(page, decline);
  await click(page, accept);
  fresh.resolve(snapshot({ pendingInvites: [one, other] }));
  await flush();
  assert.doesNotMatch(inviteRow(page).textContent, /已加入群聊|结果待确认/);
  assert.match(buttons(page, accept)[1].parentNode.parentNode.textContent, /结果待确认/);
  assert.match(topStatus(page), /响应超时，结果待确认/);
  assert.deepEqual(sentOf(log, 'groupAcceptInvite'), [[{ group: INVITED }, 'a']]);
  assert.deepEqual(sentOf(log, 'groupDeclineInvite'), [[{ group: LEFT }, 'a']]);
  assert.ok(!disabled(page.button(accept)) && disabled(buttons(page, accept)[1]));
  read = snapshot({ pendingInvites: [other] });
  await click(page, '刷新');
  read = snapshot({ pendingInvites: [one, other] });
  await click(page, '刷新');
  assert.doesNotMatch(inviteRow(page).textContent, /已加入群聊|结果待确认/);
  assert.match(topStatus(page), /结果待确认/);
});

test('群邀请：超时后迟到的失败只采纳回执之后的读，结束等待不动另一行和后发提示', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = deferred(), stale = deferred(), fresh = deferred();
  const data = snapshot();
  data.pendingInvites.push({ ...data.pendingInvites[0], group: LEFT, title: '旧群' });
  let read = data;
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => read, groupAcceptInvite: () => late.promise, groupDeclineInvite: () => new Promise(() => {}),
  } });
  await click(page, accept);
  await timeout(t);
  await click(page, decline, 1);
  await timeout(t);
  const { rid } = log.sent.find(x => x.msg.type === 'groupAcceptInvite').msg;
  page.reply({ type: 'reply', rid, ok: false, error: '别机失败' }, B);
  await flush();
  assert.doesNotMatch(page.text(), /别机失败/);
  assert.equal(buttons(page, '结束等待').length, 2);
  read = stale.promise;
  await click(page, '刷新');
  read = fresh.promise;
  late.reject(new Error('迟到失败'));
  await flush();
  stale.resolve(data);
  await flush();
  assert.match(inviteRow(page).textContent, /迟到失败.*结果待确认/);
  assert.doesNotMatch(inviteRow(page).textContent, /结束等待/);
  assert.equal(buttons(page, '结束等待').length, 1);
  assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
  fresh.resolve(data);
  await flush();
  assert.equal(buttons(page, '结束等待').length, 2);
  await click(page, '结束等待');
  assert.match(topStatus(page), /响应超时，结果待确认/);
  assert.match(inviteRow(page).textContent, /结果仍无法确认/);
  for (const label of [accept, decline]) assert.deepEqual(buttons(page, label).map(disabled), [false, true]);
  assert.deepEqual(sentOf(log, 'groupAcceptInvite'), [[{ group: INVITED }, 'a']]);
  assert.deepEqual(sentOf(log, 'groupDeclineInvite'), [[{ group: LEFT }, 'a']]);
  await click(page, decline);
  await timeout(t);
  page.reply({ type: 'reply', rid, ok: false, error: '旧请求失败' }, A);
  await flush();
  assert.doesNotMatch(page.text(), /旧请求失败|已结束等待/);
  assert.equal(buttons(page, '结束等待').length, 2);
  assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
  assert.deepEqual(sentOf(log, 'groupDeclineInvite'), [[{ group: LEFT }, 'a'], [{ group: INVITED }, 'a']]);
});

test('群邀请：迟到的明确拒绝允许显式重试，可能已生效的失败继续锁行', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = deferred();
  const { page, log } = await open(t, { answer: { groupDeclineInvite: () => {
    if (sentOf(log, 'groupDeclineInvite').length === 1) return late.promise;
    throw Object.assign(new Error('落盘异常'), { effects: 'some' });
  } } });
  await click(page, decline);
  await timeout(t);
  late.reject(Object.assign(new Error('无法拒绝'), { effects: 'none' }));
  await flush();
  assert.match(inviteRow(page).textContent, /无法拒绝/);
  assert.doesNotMatch(page.text(), /结果待确认/);
  assert.ok(!disabled(page.button(accept)) && !disabled(page.button(decline)));
  assert.equal(sentOf(log, 'groupDeclineInvite').length, 1);
  await click(page, decline);
  assert.equal(sentOf(log, 'groupDeclineInvite').length, 2);
  assert.match(inviteRow(page).textContent, /落盘异常.*结果待确认/);
  assert.ok(disabled(page.button(accept)) && disabled(page.button(decline)));
  await click(page, '结束等待');
  assert.doesNotMatch(topStatus(page), /落盘异常|结果待确认/);
  assert.match(inviteRow(page).textContent, /结果仍无法确认/);
});

test('群邀请：别的身份的在籍快照不解锁，另一群可操作且其顶部结果不被原群核对覆盖', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const data = snapshot();
  data.pendingInvites.push({ ...data.pendingInvites[0], group: LEFT, title: '旧群' });
  let read = data;
  const { page, log } = await open(t, { machines: [A, B], answer: {
    groupSnapshot: () => read, groupAcceptInvite: () => new Promise(() => {}),
  } });
  await click(page, accept);
  await timeout(t);
  const old = page.button(decline);
  read = joined();
  await swapTo(page, 'b');
  read = data;
  await click(page, '刷新');
  assert.ok(!disabled(page.button(decline)));
  old.click();
  read = { ...joined(), root: BOB };
  await swapTo(page, 'a');
  read = { ...data, root: BOB };
  await click(page, '刷新');
  assert.ok(!disabled(page.button(accept)));
  assert.doesNotMatch(page.text(), /结果待确认/);
  read = data;
  await click(page, '刷新');
  assert.match(inviteRow(page).textContent, /结果待确认/);
  assert.ok(disabled(page.button(decline)) && !disabled(buttons(page, decline)[1]));
  await click(page, decline, 1);
  assert.deepEqual(sentOf(log, 'groupDeclineInvite'), [[{ group: LEFT }, 'a']]);
  read = joined();
  await click(page, '刷新');
  assert.match(topStatus(page), /已拒绝邀请/);
  assert.doesNotMatch(page.text(), /结果待确认/);
});

for (const delayed of [true, false]) {
  test(`改名超时后同意加入另一群：晚到的改名成功不盖加入的${delayed ? '待确认提示' : '成功结果'}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const rename = deferred(), titles = {};
    const { page, log } = await open(t, { answer: {
      groupSnapshot: () => titled(titles),
      groupRename: () => rename.promise,
      groupAcceptInvite: () => delayed ? new Promise(() => {}) : {},
    } });
    await openGroup(page, '小组');
    type(titleInput(page), '新群名');
    await press(titleInput(page), 'Enter');
    await timeout(t);
    assert.ok(labeled(page, '结束等待：改群名'));
    await click(page, '同意加入（签 join）');
    if (delayed) await timeout(t);
    const notice = delayed ? '响应超时，结果待确认，请刷新核对' : '已加入群聊';
    assert.ok(topStatus(page).includes(notice));
    titles[GROUP] = '新群名';
    rename.resolve({});
    await flush();
    assert.deepEqual(sentOf(log, 'groupRename'), [[{ group: GROUP, title: '新群名' }, 'a']]);
    assert.deepEqual(sentOf(log, 'groupAcceptInvite'), [[{ group: INVITED }, 'a']]);
    assert.equal(labeled(page, '结束等待：改群名'), undefined);
    assert.ok(labeled(page, '保存群名').hidden && groupHead(page, '新群名'));
    assert.ok(topStatus(page).includes(notice), '顶部仍显示加入邀请的结果');
    assert.ok(page.text().includes('群名已更新') && !topStatus(page).includes('群名已更新'));
  });
}

test('改名晚到成功不解锁后发的新建群聊，匹配快照只更新现状，新建回执才清稿', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rename = deferred(), create = deferred(), titles = {};
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => titled(titles), groupRename: () => rename.promise, groupCreate: () => create.promise,
  } });
  await openGroup(page, '小组');
  type(titleInput(page), '新群名');
  await press(titleInput(page), 'Enter');
  await timeout(t);
  const input = inputOf(page, '群名');
  type(input, '周末群');
  await click(page, '新建群聊');
  await timeout(t);
  assert.ok(page.text().includes('现在没有名为「周末群」的群'));
  titles[GROUP] = '新群名';
  titles[OTHER] = '周末群';
  rename.resolve({});
  await flush();
  assert.ok(page.text().includes('现有 1 个名为「周末群」的群'));
  assert.ok(disabled(buttons(page, '新建群聊')[0]) && !disabled(labeled(page, '结束等待：新建群聊')));
  assert.equal(input.value, '周末群');
  assert.ok(!topStatus(page).includes('群名已更新'));
  create.resolve({ group: OTHER });
  await flush();
  assert.ok(topStatus(page).includes('群聊已创建') && !disabled(buttons(page, '新建群聊')[0]));
  assert.equal(input.value, '');
  assert.deepEqual(sentOf(log, 'groupCreate'), [[{ title: '周末群' }, 'a']]);
});

test('改名未决：锁住 ×/✓、回车、失焦与 Esc，读到的群名只当现状；结束等待后失焦不重交，回车才重交；晚到的成功照样结案', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const titles = {}, calls = [deferred(), deferred()];
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => titled(titles),
    groupRename: async msg => { await calls[sentOf(log, 'groupRename').length - 1].promise; titles[msg.group] = msg.title; return {}; },
  } });
  await openGroup(page, '小组');
  const input = titleInput(page);
  type(input, '未决名');
  await press(input, 'Enter');
  await timeout(t);
  assert.ok(page.text().includes('结果待确认') && page.text().includes('现状：这个群现在叫「小组」。'));
  assert.ok(disabled(labeled(page, '保存群名')) && disabled(labeled(page, '取消改名')));
  await press(input, 'Enter');
  await press(input, 'Escape');
  await blur(input);
  assert.equal(input.value, '未决名');
  assert.equal(sentOf(log, 'groupRename').length, 1);
  labeled(page, '结束等待：改群名').click();
  await flush();
  assert.equal(input.value, '未决名');
  input.focus();
  await blur(input);
  assert.equal(sentOf(log, 'groupRename').length, 1, '结束等待后失焦不重交');
  await press(input, 'Enter');
  assert.equal(sentOf(log, 'groupRename').length, 2, '回车显式重交');
  await timeout(t);
  calls[1].resolve();
  await flush();
  assert.ok(topStatus(page).includes('群名已更新'));
  assert.equal(input.value, '未决名');
  assert.ok(labeled(page, '保存群名').hidden, '晚到的成功推进基线');
});

for (const when of ['no-edit', 'draft-before', 'draft-after']) {
  test(`改名 A→B 超时，晚到成功前后都读到相同的 C 快照（${when}）`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const reply = deferred(), reread = deferred(), current = () => titled({ [GROUP]: 'C' });
    const reads = [titled({ [GROUP]: 'A' }), current(), reread.promise, current(), titled({ [GROUP]: 'B' })];
    const { page, log } = await open(t, { answer: {
      groupSnapshot: () => reads.shift(),
      groupRename: () => reply.promise,
    } });
    await openGroup(page, 'A');
    const input = titleInput(page), no = labeled(page, '取消改名'), ok = labeled(page, '保存群名');
    const write = [{ group: GROUP, title: 'B' }, 'a'];
    type(input, 'B');
    await press(input, 'Enter');
    await timeout(t);
    assert.ok(page.text().includes('现状：这个群现在叫「C」。'));
    if (when === 'draft-before') type(input, 'D');
    reply.resolve({});
    await flush();
    assert.ok(page.text().includes('群名已更新'));
    assert.equal(input.value, when === 'draft-before' ? 'D' : 'B');
    assert.equal(sentOf(log, 'groupSnapshot').length, 3);
    if (when === 'draft-after') type(input, 'D');
    const clean = when === 'no-edit';
    const check = () => {
      assert.ok(groupHead(page, 'C'));
      assert.equal(titleInput(page).value, clean ? 'C' : 'D');
      assert.equal(no.hidden, clean);
      assert.equal(ok.hidden, clean);
      assert.ok(!disabled(no) && !disabled(ok));
      assert.deepEqual(sentOf(log, 'groupRename'), [write]);
    };
    reread.resolve(current());
    await flush();
    check();
    page.intervals[0]();
    await flush();
    assert.equal(sentOf(log, 'groupSnapshot').length, 4);
    check();
    if (clean) {
      type(input, 'B');
      assert.ok(!no.hidden && !ok.hidden);
      await press(input, 'Enter');
      assert.deepEqual(sentOf(log, 'groupRename'), [write, write]);
      assert.ok(groupHead(page, 'B'));
      assert.equal(input.value, 'B');
    } else {
      no.click();
      await flush();
      assert.equal(input.value, 'C');
      assert.deepEqual(sentOf(log, 'groupRename'), [write]);
    }
    assert.ok(no.hidden && ok.hidden);
  });
}

test('改名在途或未决时人又改回旧名：成功只推进基线、留着新稿，轮询读到新群名也不覆盖', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const titles = {}, calls = [deferred(), deferred()];
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => titled(titles),
    groupRename: async msg => { await calls[sentOf(log, 'groupRename').length - 1].promise; titles[msg.group] = msg.title; return {}; },
  } });
  await openGroup(page, '小组');
  const input = titleInput(page);
  type(input, '新名');
  await press(input, 'Enter');
  type(input, '小组');
  calls[0].resolve();
  await flush();
  assert.ok(page.text().includes('群名已更新'));
  assert.equal(input.value, '小组', '在途改回的旧名留着');
  assert.ok(!labeled(page, '保存群名').hidden, '相对新基线是脏稿');
  page.intervals[0]();
  await flush();
  assert.equal(input.value, '小组', '轮询不覆盖');
  // 未决时改回旧名：对方其实已改成功（列表里是新名），轮询也不覆盖人的稿。
  await press(input, 'Escape');
  assert.equal(input.value, '新名');
  type(input, '第三名');
  await press(input, 'Enter');
  await timeout(t);
  type(input, '新名');
  titles[GROUP] = '第三名';
  page.intervals[0]();
  await flush();
  assert.equal(input.value, '新名');
});

test('焦点在 ✓ 或 × 上时 Esc 同取消，焦点回到输入框，之后离开不误交；按钮上的回车留给原生激活，组字中的 Esc 不算', async t => {
  const { page, log } = await open(t);
  await openGroup(page, '小组');
  const input = titleInput(page), ok = labeled(page, '保存群名'), no = labeled(page, '取消改名');
  for (const button of [ok, no]) {
    type(input, '按钮上取消');
    await blur(input, button);
    assert.equal((await press(button, 'Escape', { isComposing: true })).prevented, false);
    assert.equal(input.value, '按钮上取消');
    assert.ok((await press(button, 'Escape')).prevented);
    assert.equal(input.value, '小组');
    assert.equal(globalThis.document.activeElement, input, '焦点回到输入框');
    await blur(input);
  }
  type(input, '回车');
  await blur(input, ok);
  assert.equal((await press(ok, 'Enter')).prevented, false, '不拦按钮上的回车');
  assert.deepEqual(sentOf(log, 'groupRename'), []);
  ok.click();
  await flush();
  assert.deepEqual(sentOf(log, 'groupRename'), [[{ group: GROUP, title: '回车' }, 'a']]);
});

for (const [command, label, effects] of [
  ['groupRename', '保存群名', 'unknown'],
  ['groupInvite', '邀请入群', 'unknown'],
  ['groupBlock', '按公钥拉黑', 'some'],
  ['groupLeave', '确认退群', undefined],
]) {
  test(`${label}超时核对后迟到失败：重新读取前不能结束等待或重交`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const late = deferred(), fresh = deferred();
    let read = snapshot();
    const { page, log } = await open(t, { answer: { groupSnapshot: () => read, [command]: () => late.promise } });
    await openGroup(page, '小组');
    if (command === 'groupRename') type(titleInput(page), '新名字');
    if (command === 'groupBlock') type(inputOf(page, 'ed25519:… 公钥'), CAROL);
    if (command === 'groupLeave') await click(page, '退出群聊');
    const submit = () => command === 'groupRename' ? labeled(page, label) : page.button(label);
    submit().click();
    await flush();
    await timeout(t);
    const old = page.button('结束等待');
    assert.ok(!disabled(old));
    read = fresh.promise;
    const error = new Error('迟到失败');
    if (effects) error.effects = effects;
    late.reject(error);
    await flush();
    old.click();
    submit().click();
    await flush();
    assert.equal(sentOf(log, command).length, 1);
    assert.match(page.text(), /迟到失败.*结果待确认/);
    assert.doesNotMatch(page.text(), /现状：|已结束等待/);
    assert.ok(disabled(page.button('结束等待')) && disabled(submit()));
    fresh.resolve(titled({ [GROUP]: '最新群名' }));
    await flush();
    old.click();
    assert.ok(!disabled(page.button('结束等待')) && disabled(submit()));
    const count = log.sent.length;
    await click(page, '结束等待');
    assert.equal(log.sent.length, count);
    assert.ok(!disabled(submit()));
    if (command === 'groupLeave') {
      labeled(page, '取消退群').click();
      await flush();
      assert.match(page.text(), /已结束等待.*再提交会重复/);
      assert.equal(log.sent.length, count);
    }
    if (command === 'groupRename') {
      assert.equal(titleInput(page).value, '新名字');
      await press(titleInput(page), 'Escape');
      assert.equal(titleInput(page).value, '最新群名');
    }
  });
}

test('邀请、按公钥拉黑、退群的未决各按行锁、只写各自现状；别的操作不受牵连，结束等待后可显式再试', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { page, log } = await open(t, { answer: { groupSnapshot: () => titled(),
    groupInvite: () => new Promise(() => {}), groupBlock: () => new Promise(() => {}), groupLeave: () => new Promise(() => {}) } });
  await openGroup(page, '小组');
  await click(page, '邀请入群');
  await timeout(t);
  assert.ok(page.text().includes('现状：对方现在不在群成员里'));
  assert.ok(disabled(buttons(page, '邀请入群')[0]) && !disabled(buttons(page, '新建群聊')[0]));
  type(inputOf(page, 'ed25519:… 公钥'), CAROL);
  await click(page, '按公钥拉黑');
  await timeout(t);
  assert.ok(page.text().includes('现状：拉黑名单里现在没有这把公钥。') && disabled(buttons(page, '按公钥拉黑')[0]));
  await click(page, '退出群聊');
  await click(page, '确认退群');
  await timeout(t);
  assert.ok(page.text().includes('现状：你现在仍在这个群里。') && disabled(buttons(page, '确认退群')[0]));
  assert.ok(!disabled(buttons(page, '新建群聊')[0]), '别的操作照常');
  for (const op of ['邀请入群', `按公钥拉黑 ${CAROL.slice(8, 16)}`, '退群']) labeled(page, `结束等待：${op}`).click();
  await flush();
  assert.ok(!disabled(buttons(page, '邀请入群')[0]) && !disabled(buttons(page, '按公钥拉黑')[0]) && !disabled(buttons(page, '确认退群')[0]));
  assert.equal(inputOf(page, 'ed25519:… 公钥').value, CAROL);
  assert.equal(sentOf(log, 'groupInvite').length + sentOf(log, 'groupBlock').length + sentOf(log, 'groupLeave').length, 3, '没有自动重发');
});

test('退群超时后换到别的身份：发起那台晚到的成功只收它自己的确认，不收别的身份同一群 ID 的退群确认', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const left = deferred();
  const { page } = await open(t, { machines: [A, B], answer: { groupLeave: () => left.promise } });
  await openGroup(page, '小组');
  await click(page, '退出群聊');
  await click(page, '确认退群');
  await timeout(t);
  await swapTo(page, 'b');
  await openGroup(page, '小组');
  await click(page, '退出群聊');
  left.resolve({});
  await flush();
  assert.equal(buttons(page, '确认退群').length, 1, 'b 的确认留着');
  assert.ok(!page.text().includes('结果待确认'));
  await swapTo(page, 'a');
  await openGroup(page, '小组');
  assert.ok(page.text().includes('已退出群聊') && !page.text().includes('结果待确认'), 'a 的未决由晚到的回复结案');
});

test('改名 A→B 在途又输入 A：B 成功、读回未到时点 ✓ 或回车都发出保存 A 的第二笔；旧快照重画不把基线拉回 A、不吞稿', async t => {
  const titles = {}, calls = [];
  let slow = null;
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => (slow ? slow.promise : titled(titles)),
    groupRename: msg => { const d = deferred(); calls.push(d); return d.promise.then(() => { titles[msg.group] = msg.title; return {}; }); },
  } });
  await openGroup(page, '小组');
  const input = titleInput(page), save = () => labeled(page, '保存群名');
  type(input, '乙');
  await press(input, 'Enter');
  type(input, '小组');
  slow = deferred();
  calls[0].resolve();
  await flush();
  assert.ok(page.text().includes('群名已更新') && !save().hidden, '相对回执推进的基线「乙」是脏稿');
  save().click();
  await flush();
  assert.deepEqual(sentOf(log, 'groupRename').map(([input]) => input.title), ['乙', '小组'], '点 ✓ 发出第二笔');
  calls[1].resolve();
  await flush();
  // 回车：再来一轮 A→B，在途改回 A，读回未到时回车。
  slow.resolve(titled(titles));
  slow = null;
  await click(page, '刷新');
  type(input, '丙');
  await press(input, 'Enter');
  type(input, '小组');
  slow = deferred();
  calls[2].resolve();
  await flush();
  await press(input, 'Enter');
  assert.deepEqual(sentOf(log, 'groupRename').map(([input]) => input.title), ['乙', '小组', '丙', '小组'], '回车发出第二笔');
  calls[3].resolve();
  await flush();
  // 没在途改稿：成功后读回未到，期间的重画（如点别处的取消）不把输入框和基线拉回旧快照的群名。
  slow.resolve(titled(titles));
  slow = null;
  await click(page, '刷新');
  type(input, '丁');
  await press(input, 'Enter');
  slow = deferred();
  calls[4].resolve();
  await flush();
  labeled(page, '取消新建群聊').click();
  await flush();
  assert.equal(input.value, '丁');
  assert.ok(save().hidden, '基线是回执的「丁」');
  slow.resolve(titled(titles));
  await flush();
  assert.equal(input.value, '丁');
});

test('改名未决期间又改了稿：结束等待护住此刻的稿，结案与随后失焦都零写，回车显式保存才重交；Esc 照常还原', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { page, log } = await open(t, { answer: { groupSnapshot: () => titled(), groupRename: msg => (msg.title === '未决名' ? new Promise(() => {}) : {}) } });
  await openGroup(page, '小组');
  const input = titleInput(page);
  type(input, '未决名');
  await press(input, 'Enter');
  await timeout(t);
  type(input, '又改了');
  labeled(page, '结束等待：改群名').click();
  await flush();
  assert.equal(input.value, '又改了');
  input.focus();
  await blur(input);
  assert.equal(sentOf(log, 'groupRename').length, 1, '结案与随后失焦零写');
  await press(input, 'Escape');
  assert.equal(input.value, '小组', 'Esc 照常还原');
  type(input, '又改了');
  await press(input, 'Enter');
  assert.deepEqual(sentOf(log, 'groupRename').map(([input]) => input.title), ['未决名', '又改了'], '显式保存才重交');
});

// A→B 实际已生效、回执未决，人又改回 A：结束等待把基线换成同身份最新快照里的 B，稿 A 保留；结束等待与失焦零写，
// ✓ / 回车只向原群显式补一笔 A，Esc / × 还原成 B 不写，与 B 相同不写；旧请求的晚到回执不干扰；收起重开（含收起时才结束等待）照旧。
for (const [how, expanded] of [['✓', true], ['回车', false]]) {
  test(`改名 A→B 已生效但回执未决、人改回 A 后结束等待（${expanded ? '展开时' : '收起时'}）：基线是快照里的 B，零写入，${how}只补发一次 A，取消还原 B`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const titles = {}, replies = [];
    const { page, log } = await open(t, { machines: [A, B], answer: {
      groupSnapshot: () => titled(titles),
      groupRename: msg => { titles[msg.group] = msg.title; const d = deferred(); replies.push(d); return d.promise.then(() => ({})); },
    } });
    const sent = () => sentOf(log, 'groupRename'), save = () => labeled(page, '保存群名'), undo = () => labeled(page, '取消改名');
    await openGroup(page, '小组');
    const input = titleInput(page);
    type(input, '新名');
    await press(input, 'Enter');
    await timeout(t);
    assert.ok(page.text().includes('结果待确认') && page.text().includes('现状：这个群现在叫「新名」。'), '实际已生效，回执未决');
    type(input, '小组');
    if (!expanded) { await openGroup(page, '新名'); assert.equal(titleInput(page), undefined); }
    labeled(page, '结束等待：改群名').click();
    await flush();
    if (!expanded) await openGroup(page, '新名');
    assert.equal(titleInput(page), input);
    assert.equal(input.value, '小组', '改回的旧名留着');
    assert.ok(!save().hidden && !disabled(save()) && !undo().hidden, '相对快照里的新名是脏稿，✓ 可用');
    input.focus();
    await blur(input);
    page.intervals[0]();
    await flush();
    assert.equal(sent().length, 1, '结束等待与随后失焦、轮询都零写');
    replies[0].resolve();
    await flush();
    assert.ok(!page.text().includes('群名已更新') && input.value === '小组' && !save().hidden, '旧请求的晚到回执不干扰');
    await openGroup(page, '新名');
    await openGroup(page, '新名');
    assert.equal(titleInput(page).value, '小组', '收起重开稿还在');
    assert.ok(!save().hidden);
    input.focus();
    await blur(input);
    assert.equal(sent().length, 1, '重开后失焦仍零写');
    await press(input, 'Escape');
    assert.equal(input.value, '新名', 'Esc 还原成所见的新名');
    assert.ok(save().hidden);
    type(input, '小组');
    undo().click();
    await flush();
    assert.equal(input.value, '新名', '× 同样还原');
    type(input, ' 新名 ');
    await press(input, 'Enter');
    assert.equal(sent().length, 1, '与最新群名相同不写');
    type(input, '小组');
    if (how === '✓') save().click(); else await press(input, 'Enter');
    await flush();
    await press(input, 'Enter');
    assert.deepEqual(sent(), [[{ group: GROUP, title: '新名' }, 'a'], [{ group: GROUP, title: '小组' }, 'a']], `${how}只向原群补发一次 A`);
    replies[1].resolve();
    await flush();
    assert.ok(page.text().includes('群名已更新') && input.value === '小组' && save().hidden);
    assert.equal(sent().length, 2);
  });
}

test('同身份的快照里群消失或已不在籍：该群的未决操作、现状与结束等待仍在且只显示一处；不因缺行判成功，别的身份、换身份都不显示', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let state = 'before', root = ME;
  const { page, log } = await open(t, { machines: [A, B], answer: {
    groupSnapshot: (_, machine) => {
      const d = titled();
      d.root = root;
      if (machine === 'a' && state === 'gone') { d.groups = d.groups.filter(one => one.group !== OTHER); d.groups[0].active = false; }
      return d;
    },
    groupRename: () => new Promise(() => {}), groupLeave: () => new Promise(() => {}),
  } });
  await openGroup(page, '另一组');
  type(titleInput(page), '新另一组');
  await press(titleInput(page), 'Enter');
  await timeout(t);
  await openGroup(page, '小组');
  await click(page, '退出群聊');
  await click(page, '确认退群');
  await timeout(t);
  state = 'gone';
  await click(page, '刷新');
  const count = label => page.all(n => n.attrs['aria-label'] === label).length;
  assert.ok(page.text().includes('改群名「另一组」'), '消失的群的未决仍标着群名');
  assert.ok(page.text().includes('现状：列表里现在没有这个群。') && page.text().includes('现状：你现在不在这个群里。'));
  assert.deepEqual([count('结束等待：改群名'), count('结束等待：退群')], [1, 1], '各只一处');
  assert.ok(!page.text().includes('群名已更新') && !page.text().includes('已退出群聊'), '缺行、已不在籍都不判成功');
  await openGroup(page, '小组');
  assert.deepEqual([count('结束等待：改群名'), count('结束等待：退群')], [1, 1], '收起后仍只一处');
  await swapTo(page, 'b');
  assert.deepEqual([count('结束等待：改群名'), count('结束等待：退群')], [0, 0], '别的身份不显示');
  assert.ok(!page.text().includes('改群名「另一组」') && !page.text().includes('退群「小组」'), '别的身份连标题都不列');
  await swapTo(page, 'a');
  root = STRANGER;
  await click(page, '刷新');
  assert.deepEqual([count('结束等待：改群名'), count('结束等待：退群')], [0, 0], '换了身份不显示');
  root = ME;
  await click(page, '刷新');
  labeled(page, '结束等待：改群名').click();
  labeled(page, '结束等待：退群').click();
  await flush();
  assert.deepEqual([count('结束等待：改群名'), count('结束等待：退群')], [0, 0]);
  assert.equal(sentOf(log, 'groupRename').length + sentOf(log, 'groupLeave').length, 2, '结束等待零写入');
});

test('改名 A→B 成功后读回未到：收起再重开（含收起时才晚到的成功）仍显示 B，再输入 A 点 ✓ 发出第二笔；回执前发出的旧读不干扰', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const titles = {}, reads = [], renames = [];
  let hold = false;
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => { if (!hold) return titled(titles); const d = deferred(); reads.push(d); return d.promise; },
    groupRename: msg => { const d = deferred(); renames.push(d); return d.promise.then(() => { titles[msg.group] = msg.title; return {}; }); },
  } });
  const sent = () => sentOf(log, 'groupRename').map(([input]) => input.title);
  await openGroup(page, '小组');
  hold = true;
  await click(page, '刷新');
  type(titleInput(page), '乙');
  await press(titleInput(page), 'Enter');
  renames[0].resolve();
  await flush();
  reads[0].resolve(titled());
  await flush();
  await openGroup(page, '小组');
  await openGroup(page, '小组');
  assert.equal(titleInput(page).value, '乙', '收起重开仍是回执的新名');
  assert.ok(labeled(page, '保存群名').hidden);
  type(titleInput(page), '小组');
  labeled(page, '保存群名').click();
  await flush();
  assert.deepEqual(sent(), ['乙', '小组'], '改回 A 发出第二笔');
  renames[1].resolve();
  await flush();
  // 收起时才晚到的成功：超时未决，收起后成功回来，读回未到时重开。
  hold = false;
  await click(page, '刷新');
  type(titleInput(page), '丙');
  await press(titleInput(page), 'Enter');
  await timeout(t);
  await openGroup(page, '小组');
  hold = true;
  renames[2].resolve();
  await flush();
  await openGroup(page, '小组');
  assert.equal(titleInput(page).value, '丙', '收起期间结案的成功不丢');
  assert.ok(labeled(page, '保存群名').hidden);
  type(titleInput(page), '小组');
  await press(titleInput(page), 'Enter');
  assert.deepEqual(sent(), ['乙', '小组', '丙', '小组']);
  renames[3].resolve();
  await flush();
  for (const d of reads.slice(1)) d.resolve(titled(titles));
  await flush();
  assert.equal(titleInput(page).value, '小组', '回执后的读落下才接管');
});

test('持有机先切身份，页面刷新前失焦仍带原稿身份，拒绝和草稿只在切回时恢复', async t => {
  let owner = ME;
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => snapshot({ root: owner }),
    groupRename: ({ expectedRoot }) => {
      if (expectedRoot !== owner) throw Object.assign(new Error('请刷新并重新核对身份'), { effects: 'none' });
    },
  } });
  await openGroup(page, '小组');
  type(titleInput(page), '原身份的草稿');
  owner = BOB;
  await blur(titleInput(page));
  const [write] = writesOf(log);
  assert.equal(write.machine, 'a');
  assert.deepEqual(write.msg, { type: 'groupRename', rid: 'g2', payload: { expectedRoot: ME, group: GROUP, title: '原身份的草稿' } });
  await openGroup(page, '小组');
  assert.equal(titleInput(page).value, '小组');
  assert.ok(!page.text().includes('核对身份'));
  owner = ME;
  await click(page, '刷新');
  await openGroup(page, '小组');
  assert.equal(titleInput(page).value, '原身份的草稿');
  assert.match(page.text(), /核对身份/);
  await blur(titleInput(page));
  assert.equal(writesOf(log).length, 1, '拒绝后原稿不自动重发');
});

test('快照后换到旧持有机：提示升级刷新，保留群名，不降级重投', async t => {
  const { page, log } = await open(t, { answer: {
    groupRename: () => { throw Object.assign(new Error('群 ID 不合法'), { effects: 'none', code: 'invalid_input' }); },
  } });
  await openGroup(page, '小组');
  type(titleInput(page), '待确认');
  await press(titleInput(page), 'Enter');
  assert.match(page.text(), /升级电脑上的.*刷新/);
  await blur(titleInput(page));
  assert.equal(titleInput(page).value, '待确认');
  assert.deepEqual(sentOf(log, 'groupRename'), [[{ group: GROUP, title: '待确认' }, 'a']]);
});

test('同一台换了个人身份：草稿、提示、退群确认、行锁与晚到结算都按身份分开；离开原身份不因失焦提交，切回仍能核对', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let root = ME;
  const leaving = deferred();
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => ({ ...titled(), root }),
    groupLeave: () => leaving.promise, groupBlock: () => new Promise(() => {}),
  } });
  const create = inputOf(page, '群名'), block = inputOf(page, 'ed25519:… 公钥');
  const done = label => labeled(page, `结束等待：${label}`);
  await openGroup(page, '小组');
  await click(page, '退出群聊');
  await click(page, '确认退群');
  await timeout(t);
  type(block, BOB);
  await click(page, '按公钥拉黑');
  await timeout(t);
  type(create, '甲');
  await openGroup(page, '另一组');
  const input = titleInput(page);
  type(input, '乙');
  root = STRANGER;
  await click(page, '刷新');
  await blur(input);
  assert.equal(sentOf(log, 'groupRename').length, 0, '离开原身份，失焦不提交');
  assert.ok(done('退群') === undefined && done(`按公钥拉黑 ${BOB.slice(8, 16)}`) === undefined && !page.text().includes('结果待确认'), '旧身份的未决不显示');
  assert.ok(!disabled(buttons(page, '按公钥拉黑')[0]) && create.value === '' && block.value === '', '不锁新身份，输入按身份分开');
  await openGroup(page, '小组');
  assert.ok(!disabled(buttons(page, '退出群聊')[0]), '同一群 ID 不被旧身份的未决锁住');
  await click(page, '退出群聊');
  leaving.resolve({});
  await flush();
  assert.equal(buttons(page, '确认退群').length, 1, '旧身份晚到的成功不收新身份同一群 ID 的确认');
  assert.ok(!page.text().includes('已退出群聊'), '也不在新身份下提示');
  root = ME;
  await click(page, '刷新');
  assert.equal(create.value, '甲');
  assert.ok(done(`按公钥拉黑 ${BOB.slice(8, 16)}`) && !disabled(done(`按公钥拉黑 ${BOB.slice(8, 16)}`)) && page.text().includes('现状：拉黑名单里现在没有这把公钥。'), '切回仍能核对');
  await openGroup(page, '小组');
  assert.ok(page.text().includes('已退出群聊') && buttons(page, '确认退群').length === 0, '晚到的成功结在原身份');
  await openGroup(page, '另一组');
  assert.equal(titleInput(page).value, '乙', '原身份的改名稿还在');
  assert.deepEqual([sentOf(log, 'groupLeave').length, sentOf(log, 'groupBlock').length, sentOf(log, 'groupRename').length], [1, 1, 0]);
});

// ---- 按公钥拉黑与成员行拉黑：同一目标公钥共用在途 / 未决 ----
// 三个群里都有 Bob（小组、已退群的旧群、另一组）；listed 时拉黑名单里也列着 Bob，但成员行没标已拉黑（只当现状）。
const crowd = (listed = false) => {
  const data = titled();
  data.groups[2].members = [{ author: BOB, name: 'Bob', self: false, link: 'ready', blocked: false }];
  if (listed) data.blocked.push({ author: BOB, since: 1_800_000_000_000, name: 'Bob' });
  return data;
};
// 当前展开的群里某成员那一行的「拉黑」按钮。
const memberBlock = (page, name) => page.all(n => n.attrs.class === 'member' && n.isConnected && n.children[0].children[0].textContent === name)
  .map(row => page.all(b => b.tag === 'button' && b.textContent === '拉黑', row)[0])[0];
const blocked = log => sentOf(log, 'groupBlock').map(([input]) => input.author);
const waitOf = (page, author) => labeled(page, `结束等待：按公钥拉黑 ${author.slice(8, 16)}`);

test('按公钥拉黑先发：在途与未决时各群里同一公钥的成员行（含旧按钮、重画、收起再展开）都停用且点了不发；无关成员照常；快照已列入也不自动解锁，结束等待零写后才可再发', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bobs = [];
  let listed = false;
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => crowd(listed),
    groupBlock: msg => { if (msg.author !== BOB) return {}; const d = deferred(); bobs.push(d); return d.promise; },
  } });
  const block = inputOf(page, 'ed25519:… 公钥');
  await openGroup(page, '小组');
  const stale = memberBlock(page, 'Bob');
  type(block, ` ${BOB} `);
  await click(page, '按公钥拉黑');
  assert.ok(disabled(memberBlock(page, 'Bob')) && disabled(memberBlock(page, '路人')), '在途时全页锁');
  stale.click();
  await flush();
  await timeout(t);
  assert.ok(page.text().includes('没等到回复，结果待确认'));
  assert.ok(disabled(memberBlock(page, 'Bob')), '未决：同一公钥的成员行停用');
  assert.ok(!disabled(memberBlock(page, '路人')), '无关成员不被误锁');
  stale.click();
  memberBlock(page, 'Bob').click();
  page.intervals[0]();
  await flush();
  memberBlock(page, 'Bob').click();
  await flush();
  for (const title of ['另一组', '旧群']) {
    await openGroup(page, title);
    assert.ok(disabled(memberBlock(page, 'Bob')), `${title} 里的 Bob 也停用`);
    memberBlock(page, 'Bob').click();
    await flush();
  }
  await openGroup(page, '小组');
  await openGroup(page, '小组');
  await openGroup(page, '小组');
  assert.ok(disabled(memberBlock(page, 'Bob')), '收起再展开仍停用');
  memberBlock(page, 'Bob').click();
  await flush();
  assert.deepEqual(blocked(log), [BOB], '同一目标只发过表单那一笔');
  memberBlock(page, '路人').click();
  await flush();
  assert.deepEqual(blocked(log), [BOB, STRANGER], '无关目标照常可发');
  listed = true;
  await click(page, '刷新');
  assert.ok(page.text().includes('现状：拉黑名单里现在有这把公钥。'));
  assert.ok(disabled(memberBlock(page, 'Bob')) && disabled(buttons(page, '按公钥拉黑')[0]) && !disabled(waitOf(page, BOB)), '已列入只当现状，不解锁');
  waitOf(page, BOB).click();
  await flush();
  assert.deepEqual(blocked(log), [BOB, STRANGER], '结束等待零写入');
  assert.ok(!disabled(memberBlock(page, 'Bob')) && !disabled(buttons(page, '按公钥拉黑')[0]));
  memberBlock(page, 'Bob').click();
  await flush();
  assert.deepEqual(blocked(log), [BOB, STRANGER, BOB], '显式再点才再发');
  bobs[0].resolve({});
  await flush();
  assert.ok(disabled(memberBlock(page, 'Bob')), '已结束等待的旧回执不结算新提交');
  bobs[1].resolve({});
  await flush();
  assert.ok(page.text().includes('已拉黑'));
  assert.equal(block.value, ` ${BOB} `, '成员行的结算不清公钥表单里的草稿');
});

test('成员行先拉黑：表单填同一公钥（含首尾空白）即停用，点了、重画后再点都不发；改填别的公钥可用；群收起、消失后仍按目标核对；晚到回执只结算原操作、不清表单草稿', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bobs = [];
  let gone = false;
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => { const d = crowd(); if (gone) d.groups = d.groups.filter(one => !one.members.some(m => m.author === BOB)); return d; },
    groupBlock: msg => { if (msg.author !== BOB) return {}; const d = deferred(); bobs.push(d); return d.promise; },
  } });
  const block = inputOf(page, 'ed25519:… 公钥');
  await openGroup(page, '另一组');
  memberBlock(page, 'Bob').click();
  await flush();
  await timeout(t);
  type(block, `  ${BOB}`);
  assert.ok(disabled(buttons(page, '按公钥拉黑')[0]) && disabled(labeled(page, '取消按公钥拉黑')), '表单填同一目标即停用');
  await click(page, '按公钥拉黑');
  page.intervals[0]();
  await flush();
  assert.ok(disabled(buttons(page, '按公钥拉黑')[0]), '重画后仍停用');
  await click(page, '按公钥拉黑');
  await openGroup(page, '小组');
  assert.ok(disabled(memberBlock(page, 'Bob')), '别的群里同一公钥也停用');
  memberBlock(page, 'Bob').click();
  await flush();
  assert.deepEqual(blocked(log), [BOB], '同一目标只发过成员行那一笔');
  type(block, CAROL);
  assert.ok(!disabled(buttons(page, '按公钥拉黑')[0]), '别的公钥不被误锁');
  await openGroup(page, '小组');
  assert.ok(page.text().includes(BOB) && !disabled(waitOf(page, BOB)), '群收起后仍能按目标核对');
  gone = true;
  await click(page, '刷新');
  assert.ok(!page.text().includes('小组') && page.text().includes('现状：拉黑名单里现在没有这把公钥。') && !disabled(waitOf(page, BOB)), '群消失后仍能核对');
  bobs[0].resolve({});
  await flush();
  assert.ok(page.text().includes('已拉黑') && waitOf(page, BOB) === undefined, '晚到的成功结算原操作');
  assert.equal(block.value, CAROL, '不清表单里的无关草稿');
  type(block, BOB);
  assert.ok(!disabled(buttons(page, '按公钥拉黑')[0]));
  assert.deepEqual(blocked(log), [BOB]);
});

test('成员行拉黑 Bob 超时、群消失且名单还没有 Bob、新建群成功后 Bob 的成功回执才到：只结算这笔拉黑，按目标（完整公钥）记在拉黑名单下，不盖「群聊已创建」', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bob = deferred();
  let gone = false;
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => { const d = crowd(); if (gone) d.groups = d.groups.filter(one => !one.members.some(m => m.author === BOB)); return d; },
    groupBlock: () => bob.promise,
  } });
  await openGroup(page, '小组');
  memberBlock(page, 'Bob').click();
  await flush();
  await timeout(t);
  gone = true;
  await click(page, '刷新');
  assert.ok(page.text().includes('现状：拉黑名单里现在没有这把公钥。'));
  type(inputOf(page, '群名'), '甲');
  await click(page, '新建群聊');
  assert.ok(page.text().includes('群聊已创建'));
  bob.resolve({});
  await flush();
  assert.ok(page.text().includes('群聊已创建'), '不盖别的操作的提示');
  const card = page.all(n => n.tag === 'li' && n.isConnected && n.textContent.includes(BOB))[0];
  assert.ok(card?.textContent.includes('拉黑「Bob」') && card.textContent.includes('已拉黑'), 'Bob 的成功结果按目标（完整公钥）找得到，名字从同一快照的 friends 取');
  assert.ok(waitOf(page, BOB) === undefined && !page.text().includes('结果待确认'), '待确认已解除');
  assert.deepEqual([blocked(log), sentOf(log, 'groupCreate').length], [[BOB], 1], '没有重复写入');
});

// 拉黑名单下按目标列的结果卡（不含名单本身的行）的文字，以及名单里某把公钥那一行的「解除拉黑」。
const resultOf = (page, author) => page.all(n => n.tag === 'li' && n.isConnected && n.children[0]?.attrs?.class === 'name' && n.textContent.includes(author))[0]?.textContent;
const unblockOf = (page, author) => page.all(n => n.tag === 'li' && n.isConnected && n.textContent.includes(author)).map(li => page.all(b => b.tag === 'button' && b.textContent === '解除拉黑', li)[0]).find(Boolean);
const listed = list => () => ({ ...crowd(), blocked: list().map(author => ({ author, since: 1_800_000_000_000, name: author === BOB ? 'Bob' : '' })) });

test('正常拉黑后解除：解除失败不算成功、旧结果留着；明确成功才清掉同一目标的「已拉黑」，别的目标留着，刷新为空后不再并列旧结果', async t => {
  let list = [], unblock = () => { throw new Error('后端忙'); };
  const { page, log } = await open(t, { answer: {
    groupSnapshot: listed(() => list),
    groupBlock: msg => { list = [...list, msg.author]; return {}; },
    groupUnblock: msg => unblock(msg),
  } });
  await openGroup(page, '小组');
  memberBlock(page, 'Bob').click();
  await flush();
  type(inputOf(page, 'ed25519:… 公钥'), CAROL);
  await click(page, '按公钥拉黑');
  assert.ok(resultOf(page, BOB)?.includes('已拉黑') && resultOf(page, CAROL)?.includes('已拉黑'));
  unblockOf(page, BOB).click();
  await flush();
  assert.ok(page.text().includes('后端忙') && resultOf(page, BOB)?.includes('已拉黑'), '解除失败不算成功');
  unblock = msg => { list = list.filter(one => one !== msg.author); return {}; };
  unblockOf(page, BOB).click();
  await flush();
  assert.ok(page.text().includes('已解除拉黑') && resultOf(page, BOB) === undefined, '解除成功清掉 Bob 旧的「已拉黑」');
  assert.ok(resultOf(page, CAROL)?.includes('已拉黑'), '别的目标的结果留着');
  unblockOf(page, CAROL).click();
  await flush();
  assert.ok(page.text().includes('没有被拉黑的公钥。') && !page.text().includes('已拉黑'), '名单为空时不再并列旧结果');
  assert.deepEqual([blocked(log), sentOf(log, 'groupUnblock').map(([input]) => input.author)], [[BOB, CAROL], [BOB, BOB, CAROL]]);
});

test('先解除拉黑成功、更早那笔拉黑的成功回执才到：不恢复「已拉黑」；未决期间核对与防重仍在，之后新拉黑照常记结果', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bobs = [];
  let list = [];
  const { page, log } = await open(t, { answer: {
    groupSnapshot: listed(() => list),
    groupBlock: () => { const d = deferred(); bobs.push(d); return d.promise; },
    groupUnblock: msg => { list = list.filter(one => one !== msg.author); return {}; },
  } });
  await openGroup(page, '小组');
  memberBlock(page, 'Bob').click();
  await flush();
  await timeout(t);
  list = [BOB];
  await click(page, '刷新');
  assert.ok(page.text().includes('现状：拉黑名单里现在有这把公钥。'));
  unblockOf(page, BOB).click();
  await flush();
  assert.ok(page.text().includes('已解除拉黑'));
  assert.ok(disabled(memberBlock(page, 'Bob')) && waitOf(page, BOB), '解除成功不动这笔拉黑的未决核对与防重');
  memberBlock(page, 'Bob').click();
  await flush();
  bobs[0].resolve({});
  await flush();
  assert.equal(resultOf(page, BOB), undefined, '旧拉黑的晚到成功不恢复「已拉黑」');
  assert.ok(waitOf(page, BOB) === undefined && page.text().includes('已解除拉黑') && !page.text().includes('已拉黑'));
  memberBlock(page, 'Bob').click();
  await flush();
  bobs[1].resolve({});
  await flush();
  assert.ok(resultOf(page, BOB)?.includes('已拉黑'), '之后的新拉黑照常记结果');
  assert.deepEqual([blocked(log), sentOf(log, 'groupUnblock').length], [[BOB, BOB], 1]);
});

test('机器拉黑：换身份解除只撤销 Bob 的成功，保留两边草稿和 Carol', async t => {
  let root = ME;
  const lists = { a: [] };
  const { page, log } = await open(t, { answer: {
    groupSnapshot: (_, machine) => ({ ...listed(() => lists[machine])(), root }),
    groupBlock: ({ author }, machine) => { lists[machine].push(author); },
    groupUnblock: ({ author }, machine) => { lists[machine] = lists[machine].filter(key => key !== author); },
  } });
  const input = inputOf(page, 'ed25519:… 公钥');
  for (const author of [CAROL, BOB]) {
    type(input, author);
    await click(page, '按公钥拉黑');
  }
  assert.ok(resultOf(page, BOB)?.includes('已拉黑') && unblockOf(page, BOB));
  type(input, DAVE);
  root = STRANGER;
  await click(page, '刷新');
  assert.equal(input.value, '');
  type(input, ME);
  unblockOf(page, BOB).click();
  await flush();
  assert.equal(input.value, ME);
  root = ME;
  await click(page, '刷新');
  assert.equal(input.value, DAVE);
  assert.equal(unblockOf(page, BOB), undefined);
  assert.equal(resultOf(page, BOB), undefined);
  assert.ok(resultOf(page, CAROL)?.includes('已拉黑'));
  assert.deepEqual(sentOf(log, 'groupBlock'), [[{ author: CAROL }, 'a'], [{ author: BOB }, 'a']]);
  assert.deepEqual(sentOf(log, 'groupUnblock'), [[{ author: BOB }, 'a']]);
});

for (const [outcome, lag] of [['成功', false], ['成功', true], ['拒绝', false], ['不明', false]]) {
  test(`机器拉黑：超时后换身份解除${lag ? '（名单仍滞后）' : ''}，切回时仍锁住原行，迟到${outcome}按原请求结算`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const late = deferred();
    let root = ME, list = [];
    const { page, log } = await open(t, { answer: {
      groupSnapshot: () => ({ ...listed(() => list)(), root }),
      groupBlock: () => late.promise,
      groupUnblock: () => { if (!lag) list = []; },
    } });
    const input = inputOf(page, 'ed25519:… 公钥');
    type(input, BOB);
    await click(page, '按公钥拉黑');
    root = STRANGER;
    list = [BOB];
    await timeout(t);
    unblockOf(page, BOB).click();
    await flush();
    assert.ok(page.text().includes('已解除拉黑'));
    assert.equal(!!unblockOf(page, BOB), lag);
    root = ME;
    await click(page, '刷新');
    assert.ok(waitOf(page, BOB) && disabled(buttons(page, '按公钥拉黑')[0]));
    if (outcome === '成功') late.resolve({});
    else late.reject(Object.assign(new Error('旧请求出错'), { effects: outcome === '拒绝' ? 'none' : 'some' }));
    await flush();
    if (outcome === '成功') {
      assert.equal(resultOf(page, BOB), undefined);
      assert.equal(input.value, '');
    } else {
      assert.ok(resultOf(page, BOB)?.includes('旧请求出错'));
      assert.equal(input.value, BOB);
      if (outcome === '不明') {
        assert.ok(disabled(buttons(page, '按公钥拉黑')[0]));
        waitOf(page, BOB).click();
        await flush();
        assert.ok(resultOf(page, BOB)?.includes('已结束等待'));
      }
    }
    assert.equal(waitOf(page, BOB), undefined);
    assert.equal(sentOf(log, 'groupSnapshot').length, 5);
    assert.deepEqual(sentOf(log, 'groupBlock'), [[{ author: BOB }, 'a']]);
    assert.deepEqual(sentOf(log, 'groupUnblock'), [[{ author: BOB }, 'a']]);
  });
}

test('机器拉黑：成功先于名单，采纳有再到无才撤销提示，失败和过期读取不算，后来新拉黑仍显示', async t => {
  let read = listed(() => []);
  const { page, log } = await open(t, { machines: [A, B], answer: { groupSnapshot: () => read() } });
  const block = async () => {
    type(inputOf(page, 'ed25519:… 公钥'), BOB);
    await click(page, '按公钥拉黑');
    assert.ok(resultOf(page, BOB)?.includes('已拉黑'));
  };
  await block();
  read = listed(() => [BOB]);
  await click(page, '刷新');
  assert.ok(unblockOf(page, BOB));
  const old = deferred();
  read = () => old.promise;
  await click(page, '刷新');
  read = () => { throw new Error('离线'); };
  await click(page, '刷新');
  old.resolve(listed(() => [])());
  await flush();
  assert.ok(resultOf(page, BOB)?.includes('已拉黑') && unblockOf(page, BOB));
  read = listed(() => []);
  await swapTo(page, 'b');
  await swapTo(page, 'a');
  assert.equal(resultOf(page, BOB), undefined);
  await block();
  assert.deepEqual(blocked(log), [BOB, BOB]);
});

// ---- 邀请结果按提交时的对象核对 ----
const CAROL_F = { author: CAROL, name: 'Carol' };
const DAVE_F = { author: DAVE, name: 'Dave' };
const CAROL_AT = 'Carol', DAVE_AT = 'Dave';
const TO_CAROL = [{ group: GROUP, author: CAROL }, 'a'];
const invitee = page => page.all(n => n.tag === 'select' && n.attrs['aria-label'] === '邀请的好友')[0];
const shown = page => page.all(n => n.tag === 'option' && 'selected' in n.attrs, invitee(page)).map(o => o.textContent);

test('邀请签发后按对象防重，旧读取和刷新失败不解锁，新快照名单相同也可再邀', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const data = { ...titled(), friends: [CAROL_F, DAVE_F] };
  const old = deferred(), first = deferred(), second = deferred();
  const reads = [data, old.promise, first.promise, second.promise];
  const { page, log } = await open(t, { answer: { groupSnapshot: () => reads.shift() ?? data } });
  const pick = name => {
    const select = invitee(page);
    assert.ok(!disabled(select));
    select.focus();
    select.value = page.all(n => n.tag === 'option' && n.textContent === name, select)[0].attrs.value;
    select.fire('change');
    assert.ok(document.activeElement === invitee(page));
    assert.deepEqual(shown(page), [name]);
  };
  await openGroup(page, '小组');
  await click(page, '刷新');
  await click(page, '邀请入群');
  assert.ok(page.text().includes('邀请已签发'));
  assert.equal(sentOf(log, 'groupSnapshot').length, 3);
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [TO_CAROL]);
  old.resolve(data);
  await flush();
  assert.ok(disabled(page.button('邀请入群')));
  await openGroup(page, '另一组');
  assert.ok(!disabled(page.button('邀请入群')) && !page.text().includes('邀请已签发'));
  await openGroup(page, '小组');
  pick(DAVE_AT);
  assert.ok(!disabled(page.button('邀请入群')));
  await click(page, '邀请入群');
  const both = [TO_CAROL, [{ group: GROUP, author: DAVE }, 'a']];
  assert.deepEqual(sentOf(log, 'groupInvite'), both);
  first.resolve(data);
  await flush();
  assert.ok(disabled(page.button('邀请入群')));
  pick(CAROL_AT);
  assert.ok(disabled(page.button('邀请入群')));
  await click(page, '邀请入群');
  second.reject(new Error('离线'));
  await flush();
  assert.ok(page.text().includes('读取失败：离线'));
  assert.ok(disabled(page.button('邀请入群')));
  pick(DAVE_AT);
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), both);
  await click(page, '刷新');
  assert.ok(!disabled(page.button('邀请入群')));
  pick(CAROL_AT);
  assert.ok(!disabled(page.button('邀请入群')));
  const joined = structuredClone(data);
  joined.groups[0].members.push(CAROL_F);
  reads.push(joined);
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [...both, TO_CAROL]);
  assert.deepEqual(shown(page), ['请重新选择要邀请的好友']);
  assert.ok(disabled(page.button('邀请入群')));
});

test('邀请超时后迟到成功：同一快照重新采纳才放开，切身份不沿用提示或限制', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reply = deferred(), fresh = deferred(), next = deferred();
  const data = snapshot();
  let read = data;
  const { page, log } = await open(t, { answer: { groupSnapshot: () => read, groupInvite: () => reply.promise } });
  await openGroup(page, '小组');
  await click(page, '邀请入群');
  await timeout(t);
  assert.ok(!disabled(page.button('结束等待')));
  read = fresh.promise;
  reply.resolve({});
  await flush();
  assert.ok(page.text().includes('邀请已签发') && !page.button('结束等待'));
  assert.ok(disabled(page.button('邀请入群')) && !disabled(invitee(page)));
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [TO_CAROL]);
  fresh.resolve(data);
  await flush();
  assert.ok(!disabled(page.button('邀请入群')));
  read = next.promise;
  await click(page, '邀请入群');
  assert.ok(disabled(page.button('邀请入群')));
  read = snapshot({ root: DAVE });
  await click(page, '刷新');
  await openGroup(page, '小组');
  next.resolve(data);
  await flush();
  assert.ok(!page.text().includes('邀请已签发') && !disabled(page.button('邀请入群')));
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [TO_CAROL, TO_CAROL, TO_CAROL]);
  assert.deepEqual(writesOf(log).map(({ msg }) => msg.payload.expectedRoot), [ME, ME, DAVE]);
});

for (const state of ['同身份未决', '另一身份未决', '无未决']) {
  for (const submit of ['点击', '回车']) {
    test(`相同轮询快照：${state}，保留另一群邀请焦点，${submit}只邀请 Dave 一次`, async t => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      let root = ME;
      const eve = { author: key('e6'), name: 'Eve' };
      const { page, log } = await open(t, { machines: [A, B], machine: B, answer: {
        groupSnapshot: () => snapshot({ root, friends: [CAROL_F, eve, DAVE_F] }),
      }, post: { groupAcceptInvite: () => Promise.resolve() } });
      const poll = async () => { page.intervals[0](); await flush(); };
      if (state !== '无未决') {
        await click(page, accept);
        await timeout(t);
        assert.ok(!disabled(page.button('结束等待')));
        if (state === '另一身份未决') {
          root = key('a2');
          await poll();
          assert.equal(page.button('结束等待'), undefined);
        }
      }
      await openGroup(page, '小组');
      const start = log.sent.length;
      const pollFocused = async node => {
        await poll();
        assert.ok(node.isConnected && document.activeElement === node && !disabled(node), `轮询后仍可操作 ${node.tag}`);
      };
      const draft = inputOf(page, '群名');
      type(draft, '虚拟草稿');
      draft.selectionStart = draft.selectionEnd = 2;
      await pollFocused(draft);
      assert.deepEqual([draft.value, draft.selectionStart, draft.selectionEnd], ['虚拟草稿', 2, 2]);
      const select = invitee(page);
      assert.deepEqual(shown(page), [CAROL_AT]);
      // 假 DOM 没有键盘默认动作。从当前焦点和选中项推算下一项，Tab 按行内控件顺序前进。
      select.focus();
      await pollFocused(select);
      const change = async (key, expected) => {
        const current = document.activeElement;
        assert.ok(current === invitee(page) && current.isConnected);
        assert.ok(!(await press(current, key)).prevented);
        const options = page.all(n => n.tag === 'option', current);
        const index = key === 'End' ? options.length - 1 : options.findIndex(o => 'selected' in o.attrs) + 1;
        current.value = options[index].attrs.value;
        current.fire('change');
        await flush();
        assert.deepEqual(shown(page), [expected]);
        const next = invitee(page);
        assert.ok(next.isConnected && document.activeElement === next && !disabled(next), `改选 ${expected} 后焦点仍在当前下拉框`);
      };
      if (submit === '点击') {
        await change('End', DAVE_AT);
      } else {
        await change('ArrowDown', 'Eve');
        await pollFocused(invitee(page));
        await change('ArrowDown', DAVE_AT);
      }
      const button = page.button('邀请入群');
      if (submit === '回车') {
        for (const expected of [labeled(page, '取消邀请'), button]) {
          const current = document.activeElement;
          assert.ok(!(await press(current, 'Tab')).prevented);
          const row = current.parentNode.children;
          const next = row[row.indexOf(current) + 1];
          assert.ok(next === expected && next.isConnected && !disabled(next));
          next.focus();
        }
        await pollFocused(button);
        assert.ok(!(await press(button, 'Enter')).prevented);
      }
      assert.deepEqual(shown(page), [DAVE_AT]);
      assert.deepEqual([draft.value, draft.selectionStart, draft.selectionEnd], ['虚拟草稿', 2, 2]);
      const reads = submit === '点击' ? 2 : 4;
      assert.deepEqual(log.sent.slice(start).map(x => x.msg.type), Array(reads).fill('groupSnapshot'));
      button.click();
      await flush();
      assert.deepEqual(log.sent.slice(start + reads).map(x => [x.machine, x.msg.type, x.msg.payload]), [
        ['b', 'groupInvite', { expectedRoot: root, group: GROUP, author: DAVE }],
        ['b', 'groupSnapshot', undefined],
      ]);
    });
  }
}

test('邀请改选不抢输入框焦点，切群后旧下拉框不干扰另一组的选择和焦点', async t => {
  const { page, log } = await open(t, { data: { ...titled(), friends: [CAROL_F, DAVE_F] } });
  await openGroup(page, '小组');
  const draft = inputOf(page, '群名');
  type(draft, '虚拟草稿');
  const select = invitee(page);
  select.value = page.all(n => n.tag === 'option', select)[1].attrs.value;
  select.fire('change');
  assert.ok(document.activeElement === draft && draft.isConnected);
  assert.deepEqual(shown(page), [DAVE_AT]);
  const old = invitee(page);
  old.focus();
  await openGroup(page, '另一组');
  const current = invitee(page);
  assert.ok(document.activeElement !== current);
  current.focus();
  old.value = page.all(n => n.tag === 'option', old)[0].attrs.value;
  old.fire('change');
  await flush();
  assert.ok(current.isConnected && document.activeElement === current);
  assert.deepEqual(shown(page), [CAROL_AT]);
  await openGroup(page, '小组');
  assert.deepEqual(shown(page), [DAVE_AT]);
  assert.deepEqual(writesOf(log), []);
});

for (const late of [false, true]) {
  test(`邀请 Carol ${late ? '超时后迟到' : '正常'}明确拒绝：改选 Dave 不沿用拒绝原因，另点邀请才写入`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const reply = deferred(), reason = '对方不是可邀请的直连好友';
    let friends = [CAROL_F, DAVE_F];
    const { page, log } = await open(t, { answer: {
      groupSnapshot: () => snapshot({ friends }),
      groupInvite: msg => msg.author === CAROL ? reply.promise : {},
    } });
    await openGroup(page, '小组');
    await click(page, '邀请入群');
    friends = [DAVE_F];
    if (late) {
      await timeout(t);
      assert.deepEqual(shown(page), [CAROL_AT]);
      assert.ok(disabled(invitee(page)) && disabled(page.button('邀请入群')));
    }
    reply.reject(Object.assign(new Error(reason), { effects: 'none' }));
    await flush();
    assert.ok(page.text().includes(reason));
    assert.deepEqual(shown(page), ['请重新选择要邀请的好友']);
    assert.ok(!disabled(invitee(page)) && disabled(page.button('邀请入群')));
    const select = invitee(page);
    select.focus();
    select.value = page.all(n => n.tag === 'option' && n.textContent === DAVE_AT, select)[0].attrs.value;
    select.fire('change');
    await flush();
    assert.ok(invitee(page).isConnected && document.activeElement === invitee(page));
    assert.deepEqual(shown(page), [DAVE_AT]);
    assert.ok(!disabled(page.button('邀请入群')));
    assert.equal(sentOf(log, 'groupSnapshot').length, late ? 3 : 2);
    assert.deepEqual(sentOf(log, 'groupInvite'), [TO_CAROL]);
    assert.ok(!page.text().includes(reason), 'Dave 行不显示 Carol 的拒绝原因');
    await click(page, '邀请入群');
    assert.deepEqual(sentOf(log, 'groupInvite'), [TO_CAROL, [{ group: GROUP, author: DAVE }, 'a']]);
    assert.ok(page.text().includes(`邀请对象：${DAVE_AT}`) && page.text().includes('邀请已签发'));
  });
}

test('邀请拒绝后刷新、名单重排和切群保留原对象的原因，同名好友不沿用，原对象可重试', async t => {
  const reason = '对方不是可邀请的直连好友';
  const namesake = { ...DAVE_F, name: 'Carol' };
  let friends = [CAROL_F, namesake];
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => ({ ...titled(), friends }),
    groupInvite: () => { throw Object.assign(new Error(reason), { effects: 'none' }); },
  } });
  await openGroup(page, '小组');
  await click(page, '邀请入群');
  await click(page, '刷新');
  assert.ok(page.text().includes(reason));
  friends = [namesake, CAROL_F];
  await click(page, '刷新');
  assert.deepEqual(shown(page), [CAROL_AT]);
  assert.ok(page.text().includes(reason));
  const choose = index => {
    const select = invitee(page);
    select.value = page.all(n => n.tag === 'option', select)[index].attrs.value;
    select.fire('change');
  };
  await openGroup(page, '另一组');
  choose(1);
  assert.ok(!page.text().includes(reason));
  await openGroup(page, '小组');
  assert.ok(page.text().includes(reason));
  choose(0);
  assert.ok(!page.text().includes(reason));
  friends = [CAROL_F];
  await click(page, '刷新');
  assert.deepEqual(shown(page), ['请重新选择要邀请的好友']);
  assert.ok(!page.text().includes(reason), '改选的好友不可选时也不恢复原对象的提示');
  choose(1);
  assert.ok(page.text().includes(reason));
  assert.deepEqual(sentOf(log, 'groupInvite'), [TO_CAROL]);
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [TO_CAROL, TO_CAROL]);
});

test('邀请 Carol 未决、她随后入群而 Dave 仍可选：展开、收起、换身份回来都指向 Carol；结束等待零写入、不落回 Dave，旧按钮与重画都不发；明确选 Dave 才向原群发一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let joined = false;
  const { page, log } = await open(t, { machines: [A, B], answer: {
    groupSnapshot: (_, machine) => {
      const d = snapshot({ friends: joined ? [DAVE_F, CAROL_F] : [CAROL_F, DAVE_F] });
      if (machine === 'a' && joined) d.groups[0].members.push({ author: CAROL, name: 'Carol', self: false, link: 'ready', blocked: false });
      return d;
    },
    groupInvite: () => (sentOf(log, 'groupInvite').length === 1 ? new Promise(() => {}) : {}),
  } });
  await openGroup(page, '小组');
  assert.deepEqual(shown(page), [CAROL_AT], '首次邀请默认首项');
  await click(page, '邀请入群');
  await timeout(t);
  joined = true;
  await click(page, '刷新');
  assert.ok(page.text().includes('现状：对方现在在群成员里'));
  assert.deepEqual(shown(page), [CAROL_AT], '展开：锁住的下拉框仍是 Carol，不是排除她后的首项 Dave');
  assert.ok(page.text().includes(`邀请对象：${CAROL_AT}`) && !page.text().includes(DAVE_AT));
  const stale = buttons(page, '邀请入群')[0];
  await openGroup(page, '小组');
  assert.equal(invitee(page), undefined);
  assert.ok(page.text().includes('邀请入群「小组」') && page.text().includes(`邀请对象：${CAROL_AT}`), '收起：集中提示认得原对象与机器');
  await swapTo(page, 'b');
  assert.ok(!page.text().includes('邀请对象：'), '别的身份不显示');
  await openGroup(page, '小组');
  assert.ok(!disabled(buttons(page, '邀请入群')[0]), '别的身份同一群 ID 不受行锁');
  await swapTo(page, 'a');
  assert.ok(page.text().includes(`邀请对象：${CAROL_AT}`));
  await openGroup(page, '小组');
  assert.deepEqual(shown(page), [CAROL_AT], '换身份回来仍指向 Carol');
  labeled(page, '结束等待：邀请入群').click();
  await flush();
  assert.equal(sentOf(log, 'groupInvite').length, 1, '结束等待零写入');
  assert.deepEqual(shown(page), ['请重新选择要邀请的好友'], '原对象已不可选：不落回 Dave');
  assert.ok(disabled(buttons(page, '邀请入群')[0]));
  stale.click();
  buttons(page, '邀请入群')[0].click();
  page.intervals[0]();
  await flush();
  buttons(page, '邀请入群')[0].click();
  await flush();
  assert.equal(sentOf(log, 'groupInvite').length, 1, '旧按钮、停用的按钮、重画后都不发');
  const select = invitee(page);
  select.value = page.all(n => n.tag === 'option' && n.textContent === DAVE_AT, select)[0].attrs.value;
  select.fire('change');
  await flush();
  assert.deepEqual(shown(page), [DAVE_AT]);
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [TO_CAROL, [{ group: GROUP, author: DAVE }, 'a']]);
  assert.ok(page.text().includes('邀请已签发'));
});

test('邀请 Carol 未决、名单重排而她仍可选：收起、换身份回来仍指向 Carol；结束等待零写入并保留原选择，显式重试向原群再发一次 Carol', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let reordered = false;
  const { page, log } = await open(t, { machines: [A, B], answer: {
    groupSnapshot: () => snapshot({ friends: reordered ? [DAVE_F, CAROL_F] : [CAROL_F, DAVE_F] }),
    groupInvite: () => (sentOf(log, 'groupInvite').length === 1 ? new Promise(() => {}) : {}),
  } });
  await openGroup(page, '小组');
  await click(page, '邀请入群');
  await timeout(t);
  reordered = true;
  await click(page, '刷新');
  assert.ok(page.text().includes('现状：对方现在不在群成员里'));
  assert.deepEqual(shown(page), [CAROL_AT], '重排后仍是 Carol');
  await openGroup(page, '小组');
  assert.ok(page.text().includes(`邀请对象：${CAROL_AT}`));
  await swapTo(page, 'b');
  await swapTo(page, 'a');
  await openGroup(page, '小组');
  assert.deepEqual(shown(page), [CAROL_AT]);
  labeled(page, '结束等待：邀请入群').click();
  await flush();
  assert.equal(sentOf(log, 'groupInvite').length, 1, '结束等待零写入');
  assert.deepEqual(shown(page), [CAROL_AT], '原选择仍有效：保留，不落回重排后的首项 Dave');
  assert.ok(!disabled(buttons(page, '邀请入群')[0]));
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [TO_CAROL, TO_CAROL]);
});

test('Carol 已入群、结束等待后要求重选：点「取消邀请」不让 Dave 成为默认项，再点邀请不发；明确选 Dave 才发一次', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let joined = false;
  const { page, log } = await open(t, { answer: {
    groupSnapshot: () => {
      const d = snapshot({ friends: joined ? [DAVE_F, CAROL_F] : [CAROL_F, DAVE_F] });
      if (joined) d.groups[0].members.push({ author: CAROL, name: 'Carol', self: false, link: 'ready', blocked: false });
      return d;
    },
    groupInvite: () => (sentOf(log, 'groupInvite').length === 1 ? new Promise(() => {}) : {}),
  } });
  await openGroup(page, '小组');
  await click(page, '邀请入群');
  await timeout(t);
  joined = true;
  await click(page, '刷新');
  labeled(page, '结束等待：邀请入群').click();
  await flush();
  assert.deepEqual(shown(page), ['请重新选择要邀请的好友']);
  labeled(page, '取消邀请').click();
  await flush();
  assert.deepEqual(shown(page), ['请重新选择要邀请的好友'], '取消后仍要重选，不落回 Dave');
  assert.ok(disabled(buttons(page, '邀请入群')[0]));
  buttons(page, '邀请入群')[0].click();
  await flush();
  assert.equal(sentOf(log, 'groupInvite').length, 1, '取消后再点邀请不发');
  const select = invitee(page);
  select.value = page.all(n => n.tag === 'option' && n.textContent === DAVE_AT, select)[0].attrs.value;
  select.fire('change');
  await flush();
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [TO_CAROL, [{ group: GROUP, author: DAVE }, 'a']]);
});

test('A 身份邀请未决时留下的邀请行回调，换到有同一群 ID 的 B 身份后触发：不改 B 的选择、都不发；回到 A 后重试与重选照常', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { page, log } = await open(t, { machines: [A, B], answer: {
    groupSnapshot: () => snapshot({ friends: [CAROL_F, DAVE_F] }),
    groupInvite: () => (sentOf(log, 'groupInvite').length === 1 ? new Promise(() => {}) : {}),
  } });
  await openGroup(page, '小组');
  await click(page, '邀请入群');
  await timeout(t);
  await click(page, '刷新');
  const old = { select: invitee(page), cancel: labeled(page, '取消邀请'), invite: buttons(page, '邀请入群')[0] };
  await swapTo(page, 'b');
  await openGroup(page, '小组');
  const pick = invitee(page);
  pick.value = page.all(n => n.tag === 'option' && n.textContent === DAVE_AT, pick)[0].attrs.value;
  pick.fire('change');
  await flush();
  assert.deepEqual(shown(page), [DAVE_AT]);
  old.select.value = page.all(n => n.tag === 'option' && n.textContent === CAROL_AT, pick)[0].attrs.value;
  old.select.fire('change');
  old.cancel.click();
  old.invite.click();
  await flush();
  assert.deepEqual(shown(page), [DAVE_AT], 'B 的选择不变');
  assert.ok(!disabled(buttons(page, '邀请入群')[0]));
  assert.equal(sentOf(log, 'groupInvite').length, 1, '都没有新增邀请');
  await swapTo(page, 'a');
  await openGroup(page, '小组');
  labeled(page, '结束等待：邀请入群').click();
  await flush();
  assert.deepEqual(shown(page), [CAROL_AT], 'A 的原选择没被旧回调改动');
  await click(page, '邀请入群');
  const select = invitee(page);
  select.value = page.all(n => n.tag === 'option' && n.textContent === DAVE_AT, select)[0].attrs.value;
  select.fire('change');
  await flush();
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [TO_CAROL, TO_CAROL, [{ group: GROUP, author: DAVE }, 'a']]);
});

// ---- 同一个人的几台机器：合成一份看，操作自动找办得了的那台 ----
const C = { id: 'c', name: '客厅 Mac' };
const several = (t, reads, options = {}) => open(t, { machines: [A, B, C].slice(0, Object.keys(reads).length), multi: true, ...options, answer: { groupSnapshot: (_, id) => { if (reads[id] instanceof Error) throw reads[id]; return reads[id]; }, ...options.answer } });
const info = (extra = {}) => ({ ...snapshot().groups[0], size: 5, ...extra });
const bare = (extra = {}) => snapshot({ groups: [], pendingInvites: [], friends: [], blocked: [], ...extra });

test('多机合并：不出现机器切换与机器字样；群取较新那台的说法，直连状态取最好的，好友、待办、拉黑各台的并在一起', async t => {
  const members = snapshot().groups[0].members, far = members.map(one => (one.self ? one : { ...one, link: 'none', friend: { status: 'none' } }));
  const { page } = await several(t, {
    a: bare({ groups: [info({ title: '旧名', size: 4, members: far })] }),
    b: bare({ groups: [info({ title: '新名', size: 6, members: members.map(one => (one.self ? one : { ...one, friend: { status: one.author === BOB ? 'friend' : 'no_inbox_key' } })),
      incoming: [{ requestId: REQ, requester: P_IN, name: '申请人', expires: 1, receivedAt: 1 }] })], friends: [{ author: CAROL, name: 'Carol' }], blocked: [{ author: DAVE, since: 1, name: 'Dave' }],
      pendingInvites: snapshot().pendingInvites }),
  });
  const text = page.text();
  assert.ok(text.includes('新名') && !text.includes('旧名') && text.includes('新朋友群') && text.includes('申请人') && text.includes(DAVE));
  await openGroup(page, '新名');
  assert.deepEqual(shown(page), ['Carol']);
  assert.ok(page.text().includes('直连可达') && page.text().includes('已互为好友'));
  assert.equal(buttons(page, '加好友').length, 1, '路人：有一台拿到了收件公钥就能申请');
  assert.doesNotMatch(page.text(), /工作 Mac|家里 Mac|机器/);
  assert.equal(page.all(n => n.attrs['aria-label'] === '选择机器').length, 0);
});

test('邀请自动发给联系得上对方、又有这个群的那台；群还没同步过去就说明稍后再试，对方是旧版就提示升级，都不发', async t => {
  const reads = { a: bare({ groups: [info()] }), b: bare({ groups: [info()], friends: [{ author: CAROL, name: 'Carol' }] }) };
  const { page, log } = await several(t, reads);
  await openGroup(page, '小组');
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [[{ group: GROUP, author: CAROL }, 'b']]);
  reads.b = bare({ friends: [{ author: CAROL, name: 'Carol' }] });
  await click(page, '刷新');
  assert.ok(page.text().includes('还没同步到能联系上对方的那台电脑') && disabled(page.button('邀请入群')));
  reads.b = bare({ groups: [info()], friends: [{ author: CAROL, name: 'Carol', outdated: true }] });
  await click(page, '刷新');
  assert.ok(page.text().includes('对方的「好友对话」要升级到 0.12.0') && disabled(page.button('邀请入群')));
  assert.equal(sentOf(log, 'groupInvite').length, 1);
});

test('没送出去的换下一台；对方模块明确拒绝、或可能已生效的不换', async t => {
  const friends = [{ author: CAROL, name: 'Carol' }], each = () => bare({ groups: [info()], friends }), reads = { a: each(), b: each(), c: each() };
  const unsent = effects => Object.assign(new Error('连不上'), effects ? { effects } : {});
  let fault = { a: unsent('none'), b: unsent('none') };
  const { page, log } = await several(t, reads, { answer: { groupLeave: () => { throw Object.assign(new Error('不行'), { effects: 'none' }); } },
    post: { groupInvite: id => { if (fault[id]) return Promise.reject(fault[id]); setImmediate(() => page.reply({ type: 'reply', rid: log.sent.findLast(one => one.msg.type === 'groupInvite').msg.rid, ok: true, value: {} }, { id })); return Promise.resolve(); } } });
  await openGroup(page, '小组');
  await click(page, '邀请入群');
  await flush();
  assert.deepEqual(sentOf(log, 'groupInvite').map(([, id]) => id), ['a', 'b', 'c']);
  assert.ok(page.text().includes('邀请已签发'));
  await click(page, '刷新');
  fault = { a: unsent() };
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite').map(([, id]) => id), ['a', 'b', 'c', 'a'], '结果不明：不换，免得重复');
  await click(page, '退出群聊');
  await click(page, '确认退群');
  assert.deepEqual(sentOf(log, 'groupLeave').map(([, id]) => id), ['a']);
});

test('拉黑发给连得上的每一台；没连上的说明尚未生效，它连上后可「补上」；解除发给拉黑了的每一台', async t => {
  const lists = { a: [], b: [] }, reads = {}, C_OFF = new Error('离线');
  const read = id => bare({ blocked: lists[id].map(author => ({ author, since: 5, name: '某人' })) });
  Object.defineProperties(reads, { a: { enumerable: true, get: () => read('a') }, b: { enumerable: true, get: () => (reads.off ? C_OFF : read('b')) } });
  Object.defineProperty(reads, 'off', { writable: true, value: true });
  const { page, log } = await several(t, reads, { answer: { groupBlock: ({ author }, id) => { lists[id] = [...new Set([...lists[id], author])]; }, groupUnblock: ({ author }, id) => { lists[id] = lists[id].filter(one => one !== author); } } });
  assert.ok(page.text().includes('有 1 台电脑没连上'));
  type(inputOf(page, 'ed25519:… 公钥'), BOB);
  await click(page, '按公钥拉黑');
  assert.deepEqual(sentOf(log, 'groupBlock'), [[{ author: BOB }, 'a']]);
  assert.ok(page.text().includes('有 1 台电脑没连上，尚未生效'));
  reads.off = false;
  await click(page, '刷新');
  assert.ok(page.text().includes('1 台电脑未生效'));
  await click(page, '补上');
  assert.deepEqual(sentOf(log, 'groupBlock').map(([, id]) => id), ['a', 'a', 'b']);
  assert.equal(buttons(page, '补上').length, 0);
  await click(page, '解除拉黑');
  assert.deepEqual(sentOf(log, 'groupUnblock').map(([, id]) => id), ['a', 'b']);
  assert.ok(page.text().includes('没有被拉黑的公钥'));
});

test('待处理邀请：同一群几台都收着只列一次；同意发给一台，拒绝发给每一台', async t => {
  const each = () => bare({ pendingInvites: snapshot().pendingInvites }), reads = { a: each(), b: each() };
  const { page, log } = await several(t, reads);
  assert.equal(buttons(page, accept).length, 1);
  await click(page, decline);
  assert.deepEqual(sentOf(log, 'groupDeclineInvite').map(([, id]) => id), ['a', 'b']);
  await click(page, '刷新');
  await click(page, accept);
  assert.deepEqual(sentOf(log, 'groupAcceptInvite').map(([, id]) => id), ['a']);
});

test('好友申请由收着它的那台审批；加好友先找拿到对方收件公钥的那台', async t => {
  const member = status => ({ author: DAVE, name: 'Dave', self: false, link: 'none', blocked: false, friend: { status } }), mine = snapshot().groups[0].members[0];
  const incoming = [{ requestId: REQ, requester: P_IN, name: '申请人', expires: 1, receivedAt: 1 }];
  const { page, log } = await several(t, { a: bare({ groups: [info({ members: [mine, member('no_inbox_key')] })] }), b: bare({ groups: [info({ members: [mine, member('none')], incoming })] }) }, {
    answer: { 'friend-request-prepare': () => ({ request }), 'friend-request-approve': () => ({ result: { status: 'invited' } }), 'friend-request-send': () => ({ result: { status: 'requested' } }) }, seal: async () => envelope });
  await click(page, '同意加好友');
  assert.deepEqual(['friend-request-prepare', 'friend-request-approve'].map(name => sentOf(log, name)[0][1]), ['b', 'b']);
  await openGroup(page, '小组');
  await click(page, '加好友');
  assert.deepEqual(sentOf(log, 'friend-request-send'), [[{ group: GROUP, targetAuthor: DAVE }, 'b']]);
});

test('别的身份、旧版插件的机器不并进来；旧版的说明要升级；打开页面的那台读不到时先显示别台的', async t => {
  const reads = { a: new Error('离线'), b: bare({ groups: [info({ title: '甲群' })] }), c: { ...bare({ groups: [info({ title: '旧版群' })] }), v: undefined } };
  const { page } = await several(t, reads);
  assert.ok(page.text().includes('甲群') && !page.text().includes('旧版群') && !page.text().includes('读取失败'));
  assert.ok(page.text().includes('有 1 台电脑没连上') && page.text().includes('有 1 台电脑上的「好友对话」要升级到 0.12.0'));
  reads.c = bare({ root: STRANGER, groups: [info({ title: '别人的群' })] });
  await click(page, '刷新');
  assert.ok(!page.text().includes('别人的群'));
  // 打开页面的那台是别的身份：以它为准。
  reads.a = bare({ root: STRANGER, groups: [info({ title: '那个身份的群' })] });
  await click(page, '刷新');
  assert.ok(page.text().includes('那个身份的群') && !page.text().includes('甲群'));
});

test('同身份的 v2 和旧版机器都参与拉黑、名单核对与解除', async t => {
  const blocked = { a: new Set(), b: new Set([BOB]) };
  const { page, log } = await open(t, { machines: [A, B], multi: true, answer: {
    groupSnapshot: (_, id) => bare({ v: id === 'a' ? 2 : 1, blocked: [...blocked[id]].map(author => ({ author, since: 1 })) }),
    groupBlock: ({ author }, id) => { blocked[id].add(author); },
    groupUnblock: ({ author }, id) => { blocked[id].delete(author); },
  } });
  assert.ok(page.text().includes(BOB));
  assert.ok(page.text().includes('1 台电脑未生效'));
  assert.ok(page.text().includes('有 1 台电脑上的「好友对话」要升级'));
  type(inputOf(page, 'ed25519:… 公钥'), BOB);
  await click(page, '按公钥拉黑');
  assert.deepEqual(sentOf(log, 'groupBlock'), [[{ author: BOB }, 'a'], [{ author: BOB }, 'b']]);
  assert.equal(buttons(page, '补上').length, 0);
  assert.equal(buttons(page, '解除拉黑').length, 1);
  await click(page, '解除拉黑');
  assert.deepEqual(sentOf(log, 'groupUnblock'), [[{ author: BOB }, 'a'], [{ author: BOB }, 'b']]);
  assert.ok(page.text().includes('没有被拉黑的公钥'));
});

test('单台写入未决时该台的旧版快照不能用于结束等待', async t => {
  const reads = { a: bare(), b: bare() };
  const { page } = await several(t, reads, { answer: { groupCreate: () => {
    reads.a = { ...bare(), v: 1 };
    throw new Error('结果不明');
  } } });
  type(inputOf(page, '群名'), '待核对的群');
  await click(page, '新建群聊');
  assert.ok(page.text().includes('结果待确认'));
  assert.ok(disabled(labeled(page, '结束等待：新建群聊')));
  reads.a = bare();
  await click(page, '刷新');
  assert.ok(!disabled(labeled(page, '结束等待：新建群聊')));
});

test('有一台一直没回音：别台的照常显示、照常轮询，不被它拖住', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { page, log } = await open(t, { machines: [A, B], multi: true, answer: { groupSnapshot: (_, id) => (id === 'a' ? new Promise(() => {}) : bare({ groups: [info({ title: '甲群' })] })) } });
  assert.ok(!page.text().includes('甲群'), '先等打开页面的那台');
  t.mock.timers.tick(1500);
  await flush();
  assert.ok(page.text().includes('甲群'));
  page.intervals[0]();
  await flush();
  assert.deepEqual(sentOf(log, 'groupSnapshot').map(([, id]) => id), ['a', 'b', 'b'], '还没回来的那台不重复问');
});

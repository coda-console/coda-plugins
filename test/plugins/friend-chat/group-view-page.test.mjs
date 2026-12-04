// 群管理页（plugins/friend-chat/view/app.mjs）在假 DOM 里跑：分区与提示、按目标机器打开与切换、各写动作发出的消息、退群二次确认、
// 证书过期时的停用与提示、外来文字只当文字渲染（假 DOM 的 innerHTML 一律抛错）。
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
  root: ME, machine: key('f1'), certActive: true, provideSessions: true,
  groups: [
    { group: GROUP, title: '小组', active: true,
      members: [{ author: ME, name: '我自己', machine: key('f1'), self: true, link: null, blocked: false },
        { author: BOB, name: 'Bob', machine: key('f2'), self: false, link: 'ready', blocked: false },
        { author: STRANGER, name: '路人', machine: key('f4'), self: false, link: 'none', blocked: false }],
      neighbors: { [ME]: [{ author: BOB, name: 'Bob' }], [BOB]: [{ author: ME, name: '我自己' }, { author: STRANGER, name: '路人' }] }, incoming: [] },
    { group: LEFT, title: '旧群', active: false, members: [{ author: BOB, name: 'Bob', machine: key('f2'), self: false, link: 'ready', blocked: false }], neighbors: {}, incoming: [] },
  ],
  pendingInvites: [{ group: INVITED, title: '新朋友群', inviter: { author: BOB, name: 'Bob', machine: key('f2') } }],
  friends: [{ author: BOB, machine: key('f2'), channel: 'link:bob', scope: 's', name: 'Bob' }, { author: CAROL, machine: key('f3'), channel: 'link:carol', scope: 's', name: 'Carol' }],
  blocked: [{ author: STRANGER, since: 1_800_000_000_000, name: '路人' }],
  ...extra,
});

// 严格多机的 window.coda：postMessage 必须指明 machine；`answer[type]` 给每台的回复（抛错是明确拒绝，永不返回是没有回应）。
async function open(t, { machines = [A], machine = machines[0], answer = {}, data = snapshot(), seal } = {}) {
  const log = { sent: [] };
  const holder = {};
  const handlers = { ...Object.fromEntries(['groupCreate', 'groupInvite', 'groupAcceptInvite', 'groupDeclineInvite', 'groupRename', 'groupLeave', 'groupBlock', 'groupUnblock', 'friend-request-dismiss'].map(name => [name, () => ({})])),
    groupSnapshot: () => data, ...answer };
  const coda = {
    machine, machines, header: async () => {}, ...(seal ? { sealFriendInvite: seal } : {}),
    async postMessage(msg, options) {
      if (!options?.machine) throw new Error('postMessage 须指明 machine');
      log.sent.push({ msg, machine: options.machine });
      const handler = handlers[msg.type];
      setImmediate(async () => {
        let reply;
        try { reply = { ok: true, value: await handler(msg, options.machine) }; } catch (e) { reply = { ok: false, error: e.message }; }
        holder.page.reply({ type: 'reply', rid: msg.rid, ...reply }, { id: options.machine });
      });
    },
  };
  holder.page = await openPage(t, 'plugins/friend-chat/view/app.mjs', coda);
  await flush();
  return { page: holder.page, log };
}
const sentOf = (log, type) => log.sent.filter(one => one.msg.type === type).map(one => { const { type: _t, rid: _r, ...input } = one.msg; return [input, one.machine]; });
const buttons = (page, label) => page.all(n => n.tag === 'button' && n.textContent === label);
const disabled = node => 'disabled' in node.attrs;
const inputOf = (page, placeholder) => page.all(n => n.tag === 'input' && n.attrs.placeholder === placeholder)[0];
const click = async (page, label, index = 0) => { buttons(page, label)[index].click(); await flush(); };
const openGroup = async (page, title) => { page.all(n => n.tag === 'button' && n.children.some(c => c.textContent === title))[0].click(); await flush(); };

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

test('从好友页带目标机器打开：自动选中它并只向它读；切换机器后改向另一台，旧数据先清掉', async t => {
  const { page, log } = await open(t, { machines: [A, B], machine: B, answer: { groupSnapshot: (_, machine) => snapshot({ groups: [{ group: GROUP, title: `群@${machine}`, active: true, members: [], neighbors: {}, incoming: [] }] }) } });
  assert.deepEqual(log.sent.map(one => [one.msg.type, one.machine]), [['groupSnapshot', 'b']]);
  const select = page.all(n => n.tag === 'select')[0];
  assert.deepEqual(page.all(n => n.tag === 'option', select).map(o => [o.attrs.value, 'selected' in o.attrs]), [['a', false], ['b', true]]);
  assert.ok(page.text().includes('群@b'));
  select.value = 'a';
  select.fire('change');
  await flush();
  assert.deepEqual(log.sent.map(one => [one.msg.type, one.machine]), [['groupSnapshot', 'b'], ['groupSnapshot', 'a']]);
  assert.ok(page.text().includes('群@a') && !page.text().includes('群@b'));
});

test('写动作发往当前机器：新建群、同意 / 拒绝邀请、邀请入群、改名、拉黑成员、按公钥拉黑、解除拉黑', async t => {
  const { page, log } = await open(t, { machines: [A, B], machine: B });
  inputOf(page, '群名').value = '  周末群  ';
  await click(page, '新建群聊');
  await click(page, '同意加入（签 join）');
  await click(page, '拒绝');
  await openGroup(page, '小组');
  assert.ok(page.text().includes('公布的群内邻居：Bob') && page.text().includes('直连可达') && page.text().includes('非直连') && page.text().includes('我'));
  // 邀请下拉里只有还不在群里的好友（Carol）。
  const invitee = page.all(n => n.tag === 'select' && n.attrs['aria-label'] === '邀请的好友')[0];
  assert.deepEqual(page.all(n => n.tag === 'option', invitee).map(o => o.textContent), [`Carol · 机器 …${key('f3').slice(-4)}`]);
  await click(page, '邀请入群');
  assert.ok(page.text().includes('邀请已签发，正在投递给对方'));
  await click(page, '改名');
  inputOf(page, '新群名').value = '新名字';
  await click(page, '保存');
  await click(page, '拉黑', 0);
  inputOf(page, 'ed25519:… 公钥').value = ` ${CAROL} `;
  await click(page, '按公钥拉黑');
  await click(page, '解除拉黑');
  const writes = Object.entries({ groupCreate: 0, groupAcceptInvite: 0, groupDeclineInvite: 0, groupInvite: 0, groupRename: 0, groupBlock: 0, groupUnblock: 0 }).flatMap(([type]) => sentOf(log, type).map(([input, machine]) => [type, input, machine]));
  assert.deepEqual(log.sent.filter(one => one.msg.type !== 'groupSnapshot').map(one => one.msg.type), ['groupCreate', 'groupAcceptInvite', 'groupDeclineInvite', 'groupInvite', 'groupRename', 'groupBlock', 'groupBlock', 'groupUnblock'], '顺序');
  assert.deepEqual(writes.toSorted(), [
    ['groupCreate', { title: '周末群' }], ['groupAcceptInvite', { group: INVITED }], ['groupDeclineInvite', { group: INVITED }],
    ['groupInvite', { group: GROUP, author: CAROL, machine: key('f3'), channel: 'link:carol', scope: 's' }],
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
  const { page, log } = await open(t);
  await openGroup(page, '小组');
  await click(page, '退出群聊');
  assert.ok(page.text().includes('退群不解散群、不影响已拉入的人；重新加入需要再被邀请一次。'));
  assert.deepEqual(sentOf(log, 'groupLeave'), []);
  await click(page, '取消');
  assert.equal(buttons(page, '确认退群').length, 0);
  await click(page, '退出群聊');
  await click(page, '确认退群');
  assert.deepEqual(sentOf(log, 'groupLeave'), [[{ group: GROUP }, 'a']]);
  assert.ok(page.text().includes('已退出群聊'));
  await openGroup(page, '旧群');
  assert.equal(buttons(page, '退出群聊').length + buttons(page, '改名').filter(b => !disabled(b)).length, 0);
  assert.ok(page.text().includes('你已不在这个群里，只能查看历史消息。'));
});

test('个人证书未生效或已过期：顶部提示，新建 / 同意 / 改名 / 邀请 / 退群全部停用，拉黑与拒绝仍可用', async t => {
  const { page } = await open(t, { data: snapshot({ certActive: false }) });
  assert.ok(page.text().includes('个人证书未生效或已过期，暂不可新建/邀请/改名/退群，同步搬运与查看历史不受影响'));
  await openGroup(page, '小组');
  for (const label of ['新建群聊', '同意加入（签 join）', '改名', '邀请入群', '退出群聊']) assert.ok(disabled(buttons(page, label)[0]), `${label} 应停用`);
  for (const label of ['拒绝', '解除拉黑', '按公钥拉黑']) assert.ok(!disabled(buttons(page, label)[0]), `${label} 应可用`);
});

test('没绑个人身份：提示去创建，没有群也没有邀请', async t => {
  const { page } = await open(t, { data: snapshot({ root: null, certActive: false, groups: [], pendingInvites: [], friends: [] }) });
  assert.ok(page.text().includes('这台机器还没有绑定个人身份'));
  assert.ok(page.text().includes('还没有群聊。'));
});

test('写失败：把宿主给的原因写出来，按钮恢复可点', async t => {
  const { page } = await open(t, { answer: { groupCreate: () => { throw new Error('本机签名证书已过期'); } } });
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
  const { page } = await open(t, { data, answer: { groupBlock: () => { throw new Error(BAD); } } });
  await openGroup(page, BAD);
  await click(page, '拉黑', 0);
  assert.ok(page.text().includes(BAD));
  assert.equal(page.all(n => n.tag === 'img').length, 0);
  assert.ok(page.text().split(BAD).length > 5, '各处都按字面显示');
});

test('邀请下拉框切到第二位好友后点邀请，发给的是第二位而不是第一位', async t => {
  const friends = [{ author: CAROL, machine: key('f3'), channel: 'link:carol', scope: 's', name: 'Carol' },
    { author: DAVE, machine: key('f5'), channel: 'link:dave', scope: 's2', name: 'Dave' }];
  const { page, log } = await open(t, { data: snapshot({ friends }) });
  await openGroup(page, '小组');
  const select = page.all(n => n.tag === 'select' && n.attrs['aria-label'] === '邀请的好友')[0];
  const options = page.all(n => n.tag === 'option', select);
  assert.equal(options.length, 2);
  select.value = options[1].attrs.value;
  select.fire('change');
  await click(page, '邀请入群');
  assert.deepEqual(sentOf(log, 'groupInvite'), [[{ group: GROUP, author: DAVE, machine: key('f5'), channel: 'link:dave', scope: 's2' }, 'a']]);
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
  const { page } = await open(t, { answer: { groupSnapshot: () => data } });
  await openGroup(page, '小组');
  await click(page, '改名');
  inputOf(page, '新群名').value = '改到一半';
  await click(page, '退出群聊');
  assert.ok(!disabled(buttons(page, '保存')[0]) && !disabled(buttons(page, '确认退群')[0]));
  data = snapshot({ certActive: false });
  await click(page, '刷新');
  assert.ok(disabled(buttons(page, '保存')[0]) && disabled(buttons(page, '确认退群')[0]));
  assert.ok(page.text().includes('个人证书未生效或已过期'));
  assert.equal(inputOf(page, '新群名').value, '改到一半');
});

test('写操作等不到回复：写明请求已发出、结果待确认，而不是普通失败，之后仍会重读核对', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { page, log } = await open(t, { answer: { groupCreate: () => new Promise(() => {}) } });
  inputOf(page, '群名').value = '甲';
  await click(page, '新建群聊');
  t.mock.timers.tick(30_000);
  await flush();
  assert.ok(page.text().includes('请求已发出但响应超时，结果待确认，请刷新核对'));
  assert.equal(sentOf(log, 'groupSnapshot').length, 2, '超时后立刻重读核对');
  assert.ok(!disabled(buttons(page, '新建群聊')[0]));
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
const member = (author, name, friend, extra = {}) => ({ author, name, machine: key('f9'), self: false, link: 'ready', blocked: false, friend, ...extra });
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

test('审批途中切了机器：封套仍只提交给原来那台，别台页面不显示这次的提示', async t => {
  const wait = deferred();
  const { page, log } = await open(t, { machines: [A, B], machine: B, data: friendData({ incoming: [incomingOne] }), answer: {
    'friend-request-prepare': msg => ({ request, group: msg.group, requestId: msg.requestId, requester: P_IN, expires: 1 }),
    'friend-request-approve': () => ({ result: { requestId: REQ, status: 'invited' }, snapshot: null }),
  }, seal: () => wait.promise });
  await click(page, '同意加好友', 0);
  const select = page.all(n => n.tag === 'select')[0];
  select.value = 'a';
  select.fire('change');
  await flush();
  wait.resolve(envelope);
  await flush();
  assert.deepEqual(sentOf(log, 'friend-request-approve'), [[{ group: GROUP, requestId: REQ, envelope }, 'b']]);
  assert.ok(!page.text().includes('已发送加密好友邀请'));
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

test('切到运行旧版好友对话的机器：旧快照的群没有 incoming、成员没有 friend，页面照常渲染，没有加好友入口', async t => {
  const old = snapshot();
  const { page } = await open(t, { machines: [A, B], machine: A, answer: { groupSnapshot: (_, machine) => (machine === 'b' ? old : friendData({ incoming: [incomingOne] })) } });
  for (const info of old.groups) { delete info.incoming; for (const one of info.members) delete one.friend; }
  assert.ok(page.text().includes('收到的好友申请'));
  const select = page.all(n => n.tag === 'select')[0];
  select.value = 'b';
  select.fire('change');
  await flush();
  assert.ok(page.text().includes('我的群聊') && page.text().includes('小组'), '旧版快照照常渲染');
  assert.ok(!page.text().includes('收到的好友申请'));
  await openGroup(page, '小组');
  assert.equal(buttons(page, '加好友').length + buttons(page, '同意加好友').length, 0);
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

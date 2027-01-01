import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferred, flush, openPage } from '../view-dom.mjs';

const [ME, BOB, CAROL, OTHER] = ['a1', 'b2', 'c3', 'd4'].map(hex => `ed25519:${hex.repeat(32)}`);
const GROUP = `grp:${'1'.repeat(32)}`, SECOND = `grp:${'2'.repeat(32)}`;
const A = { id: 'a', name: '工作 Mac' }, B = { id: 'b', name: '家里 Mac' };
const member = (author, name, extra = {}) => ({ author, name, self: false, link: 'none', blocked: false, ...extra });
const group = (title = '小组', extra = {}) => ({
  group: GROUP, title, name: title, size: 5, active: true, members: [member(ME, '我', { self: true })], invited: [], neighbors: {}, incoming: [], ...extra,
});
const snapshot = (extra = {}) => ({
  v: 4, root: ME, certActive: true, provideSessions: true,
  groups: [], friends: [], blocked: [], ...extra,
});

async function open(t, reads, actions = {}, { sealFriendInvite, args } = {}) {
  let page, context;
  const coda = {
    sealFriendInvite, args, on: (type, listener) => { assert.equal(type, 'context'); context = listener; }, machine: A, machines: reads.b ? [A, B] : [A], header: async () => {},
    async postMessage(msg, { machine }) {
      setImmediate(async () => {
        const reply = { type: 'reply', rid: msg.rid };
        try {
          const read = reads[machine];
          if (msg.type === 'groupSnapshot' && read instanceof Error) throw read;
          const value = msg.type === 'groupSnapshot' ? await read : await actions[msg.type](msg.payload ?? msg, machine);
          page.reply({ ...reply, ok: true, value }, { id: machine });
        } catch (error) {
          page.reply({ ...reply, ok: false, error: error.message, effects: error.effects }, { id: machine });
        }
      });
    },
  };
  page = await openPage(t, 'plugins/friend-chat/view/app.mjs', coda);
  await flush();
  return Object.assign(page, { context: async next => { context({ args: next }); await flush(); } });
}

const labeled = (page, label) => page.all(n => n.attrs['aria-label'] === label)[0];
const input = (page, placeholder) => page.all(n => n.tag === 'input' && n.attrs.placeholder === placeholder)[0];
const type = (node, value) => { node.value = value; node.fire('input'); };
const disabled = node => 'disabled' in node.attrs;
const click = async (page, label) => { page.button(label).click(); await flush(); };
async function openGroup(page, title) {
  page.all(n => n.tag === 'button' && n.children.some(child => child.textContent === title))[0].click();
  await flush();
}

test('合并本人各台的群与拉黑名单，群资料和连接状态可来自不同机器', async t => {
  const mine = member(ME, '我', { self: true });
  const page = await open(t, {
    a: snapshot({
      groups: [group('旧群名', { size: 4, members: [mine, member(BOB, 'Bob', { link: 'ready' })] })],
    }),
    b: snapshot({
      groups: [group('新群名', { members: [mine, member(BOB, 'Bob')] })],
      blocked: [{ author: OTHER, name: '已屏蔽的好友', since: 1 }],
    }),
  });
  assert.match(page.text(), /已屏蔽的好友/);
  assert.doesNotMatch(page.text(), /旧群名/);
  await openGroup(page, '新群名');
  assert.match(page.text(), /Bob.*直连可达/);
});

test('邀请自动交给有群且联系得上对方的机器', async t => {
  const reads = {
    a: snapshot({ groups: [group()] }),
    b: snapshot({ groups: [group()], friends: [{ author: CAROL, name: 'Carol' }, { author: BOB, name: 'Bob', outdated: true }] }),
  };
  const issued = [];
  const page = await open(t, reads, {
    groupInvite({ group, author, expectedRoot }, machine) {
      if (machine !== 'b' || expectedRoot !== ME) throw new Error('这台无法代签');
      issued.push({ group, author });
      return {};
    },
  });
  await openGroup(page, '小组');
  const choose = author => { const select = labeled(page, '邀请的好友'); select.value = author; select.fire('change'); };
  choose(BOB);
  assert.match(page.text(), /要升级到 0\.13\.0 或更新才能入群/);
  assert.ok(disabled(page.button('邀请入群')));
  choose(CAROL);
  await click(page, '邀请入群');
  assert.match(page.text(), /邀请已签发/);
  assert.deepEqual(issued, [{ group: GROUP, author: CAROL }]);
});

test('切到另一台的身份后，同一群 ID 的退群确认和旧机回执互不串用', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reads = {
    a: snapshot({ groups: [group('甲的群')] }),
    b: snapshot({ root: OTHER, groups: [group('乙的群')] }),
  };
  const first = deferred();
  const page = await open(t, reads, {
    async groupLeave({ expectedRoot }, machine) {
      assert.deepEqual([expectedRoot, machine], [ME, 'a']);
      await first.promise;
      return {};
    },
  });
  const draft = input(page, '群名（可以不填）');
  type(draft, '甲的草稿');
  await openGroup(page, '甲的群');
  await click(page, '退出群聊');
  await click(page, '确认退群');
  t.mock.timers.tick(30_000);
  await flush();
  reads.a = new Error('工作 Mac 离线');
  await click(page, '刷新');
  assert.equal(draft.value, '');
  assert.doesNotMatch(page.text(), /甲的群/);
  await openGroup(page, '乙的群');
  await click(page, '退出群聊');
  first.resolve();
  await flush();
  assert.ok(page.button('确认退群'), '旧机的晚回执不能清掉新身份的确认');
  assert.doesNotMatch(page.text(), /已退出群聊/);

  reads.a = snapshot({ groups: [group('甲的群')] });
  await click(page, '刷新');
  assert.equal(draft.value, '甲的草稿');
  assert.doesNotMatch(page.text(), /乙的群/);
});

test('改名回执未决时，刷新与失焦都不重发，迟到成功照样结案', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const first = deferred();
  const reads = { a: snapshot({ groups: [group()] }), b: snapshot({ groups: [group()] }) };
  const writes = [];
  const page = await open(t, reads, {
    async groupRename({ title }, machine) {
      writes.push([machine, title]);
      if (writes.length === 1) await first.promise;
      reads[machine] = snapshot({ groups: [group(title, { size: 6 })] });
      return {};
    },
  });
  await openGroup(page, '小组');
  const title = labeled(page, '群名');
  title.focus();
  type(title, '更名后');
  labeled(page, '保存群名').click();
  await flush();
  t.mock.timers.tick(30_000);
  await flush();
  assert.match(page.text(), /结果待确认/);
  await click(page, '刷新');
  globalThis.document.activeElement = null;
  title.fire('blur', { relatedTarget: null });
  await flush();
  assert.ok(disabled(labeled(page, '保存群名')));
  assert.deepEqual(writes, [['a', '更名后']]);

  first.resolve();
  await flush();
  assert.match(page.text(), /群名已更新/);
  assert.equal(labeled(page, '群名').value, '更名后');
  assert.equal(labeled(page, '结束等待：改群名'), undefined);
  assert.deepEqual(writes, [['a', '更名后']]);
});

test('退群取消不提交，确认后回执丢失也不向另一台重发', async t => {
  const reads = { a: snapshot({ groups: [group()] }), b: snapshot({ groups: [group()] }) };
  const writes = [];
  const page = await open(t, reads, {
    groupLeave(_, machine) {
      writes.push(machine);
      throw new Error('退群回执丢失');
    },
  });
  await openGroup(page, '小组');
  await click(page, '退出群聊');
  labeled(page, '取消退群').click();
  await flush();
  assert.deepEqual(writes, []);
  await click(page, '退出群聊');
  await click(page, '确认退群');
  assert.match(page.text(), /结果待确认/);
  await click(page, '刷新');
  assert.ok(disabled(page.button('确认退群')));
  await click(page, '确认退群');
  assert.deepEqual(writes, ['a']);
});

test('本人所有机器都要拉黑和解除，包括仍在用旧版的机器', async t => {
  const reads = { a: snapshot(), b: snapshot({ v: 1 }) };
  const page = await open(t, reads, {
    groupBlock({ author }, machine) { reads[machine].blocked = [{ author, name: 'Bob', since: 1 }]; return {}; },
    groupUnblock({ author }, machine) { reads[machine].blocked = reads[machine].blocked.filter(one => one.author !== author); return {}; },
  });
  type(input(page, 'ed25519:… 公钥'), BOB);
  await click(page, '按公钥拉黑');
  assert.deepEqual(Object.values(reads).map(one => one.blocked.map(entry => entry.author)), [[BOB], [BOB]]);
  assert.match(page.text(), /Bob/);
  await click(page, '解除拉黑');
  assert.deepEqual(Object.values(reads).map(one => one.blocked), [[], []]);
  assert.match(page.text(), /已解除拉黑/);
  assert.match(page.text(), /没有被拉黑的公钥/);
  assert.doesNotMatch(page.text(), /拉黑「Bob」/);
});

test('取消封装好友邀请不提交，重试仍由收到申请的机器办理', async t => {
  const requestId = '11111111-1111-4111-8111-111111111111', request = { id: requestId, author: BOB };
  const incoming = [{ requestId, requester: BOB, name: 'Bob', expires: 4_000_000_000_000, receivedAt: 1 }];
  const reads = { a: snapshot({ groups: [group()] }), b: snapshot({ groups: [group('小组', { incoming })] }) };
  const prepared = [], sealed = [], approved = [], envelope = { ciphertext: 'sealed' };
  const page = await open(t, reads, {
    'friend-request-prepare': ({ group, requestId }, machine) => { prepared.push([machine, group, requestId]); return { request }; },
    'friend-request-approve': ({ group, requestId, envelope }, machine) => { approved.push([machine, group, requestId, envelope]); return {}; },
  }, { sealFriendInvite: async input => {
    sealed.push(input);
    if (sealed.length === 1) throw Object.assign(new Error('取消'), { code: 'canceled' });
    return envelope;
  } });
  await click(page, '同意加好友');
  assert.deepEqual(sealed, [{ machine: 'b', request }]);
  assert.deepEqual(approved, []);
  await click(page, '同意加好友');
  assert.deepEqual(prepared, [['b', GROUP, requestId], ['b', GROUP, requestId]]);
  assert.deepEqual(approved, [['b', GROUP, requestId, envelope]]);
});

test('外来的群名和成员名按纯文本显示', async t => {
  const title = '<img src="group">', name = '<img src="member">';
  const page = await open(t, { a: snapshot({ groups: [group(title, { members: [member(BOB, name)] })] }) });
  await openGroup(page, title);
  assert.ok(page.text().includes(name));
  assert.equal(page.all(n => n.tag === 'img').length, 0);
});

test('留空建群：不拦、不带群名；回执未决时按没写群名的群核对；没有群名的群显示展示标题，改名框是空的', async t => {
  const reads = { a: snapshot({ groups: [group('Bob', { name: '' })] }) }, created = [];
  const page = await open(t, reads, {
    groupCreate({ title }) { created.push(title); throw new Error('建群回执丢失'); },
    groupRename({ title }) { reads.a = snapshot({ groups: [group(title)] }); return {}; },
  });
  type(input(page, '群名（可以不填）'), '  ');
  await click(page, '新建群聊');
  assert.deepEqual(created, ['']);
  await click(page, '刷新');
  assert.match(page.text(), /列表里现有 1 个没写群名的群，看不出是不是这次建的/);

  await openGroup(page, 'Bob');
  const title = labeled(page, '群名');
  assert.equal(title.value, '');
  // 只打了空白不算改。
  type(title, ' ');
  labeled(page, '保存群名').click();
  await flush();
  assert.deepEqual([title.value, /群名不能为空/.test(page.text())], ['', false]);
  type(title, '两家人');
  labeled(page, '保存群名').click();
  await flush();
  assert.match(page.text(), /群名已更新/);
  assert.equal(labeled(page, '群名').value, '两家人');
});

test('已邀请列在成员下面：按人合一行、状态取最好的，任一台已把他列为成员就不列，没有人就没有这一栏', async t => {
  const mine = member(ME, '我', { self: true }), invitee = (author, name, state) => ({ author, name, state });
  const reads = {
    a: snapshot({ groups: [group('小组', { invited: [invitee(BOB, 'Bob', 'outdated'), invitee(CAROL, 'Carol', 'delivered'), invitee(OTHER, 'Dave', 'waiting')] })] }),
    b: snapshot({ groups: [group('小组', { size: 4, members: [mine, member(OTHER, 'Dave')], invited: [invitee(BOB, 'Bob', 'waiting'), invitee(CAROL, 'Carol', 'waiting')] })] }),
  };
  const page = await open(t, reads);
  await openGroup(page, '小组');
  assert.match(page.text(), /已邀请2Bob等对方上线.*Carol已送达/);
  assert.doesNotMatch(page.text(), /Dave/);
  reads.b = new Error('离线');
  await click(page, '刷新');
  assert.match(page.text(), /已邀请3Bob对方要升级到 0\.13\.0/);
  reads.a = snapshot({ groups: [group()] });
  await click(page, '刷新');
  assert.doesNotMatch(page.text(), /已邀请/);
});

test('带会话 ID 打开只看那一个群：直接展开、没有整页的栏目；换机器发布仍是它，换了参数切过去，去掉参数回到整页', async t => {
  const incoming = name => [{ requestId: name, requester: BOB, name, expires: 4_000_000_000_000, receivedAt: 1 }];
  const first = extra => group('甲群', { incoming: incoming('甲群的申请'), invited: [{ author: CAROL, name: 'Carol', state: 'waiting' }], ...extra });
  const second = group('乙群', { group: SECOND, session: 's2', incoming: incoming('乙群的申请') });
  const reads = { a: snapshot({ groups: [first(), second] }), b: snapshot({ groups: [first({ session: 's1' })] }) };
  const page = await open(t, reads, {}, { args: { session: 's1' } });
  const shows = (title, others) => {
    for (const label of ['邀请好友入群', '成员', title, `${title}的申请`, '个人证书有效']) assert.ok(page.text().includes(label), label);
    for (const label of ['我的群聊', '拉黑名单', '新建群聊', others]) assert.ok(!page.text().includes(label), label);
    assert.ok(page.button('退出群聊') && labeled(page, '群名').isConnected);
    assert.equal(page.all(n => 'aria-expanded' in n.attrs).length, 0, '不能收起');
  };
  shows('甲群', '乙群');
  assert.match(page.text(), /已邀请1Carol/);
  reads.b = new Error('离线');
  await click(page, '刷新');
  shows('甲群', '乙群');
  reads.b = snapshot({ groups: [first()] });
  reads.a = snapshot({ groups: [first({ session: 's3' }), second] });
  await click(page, '刷新');
  shows('甲群', '乙群');
  await page.context({ session: 's2' });
  shows('乙群', '甲群');
  await page.context({});
  assert.match(page.text(), /我的群聊2.*拉黑名单/);
});

test('单群页：各台都读过仍对不上才说找不到，不退回整页；在成员行拉黑的结果看得到', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const late = deferred(), reads = { a: snapshot({ groups: [group('小组', { members: [member(BOB, 'Bob')] })] }), b: late.promise };
  const page = await open(t, reads, { groupBlock: () => ({}) }, { args: { session: 's1' } });
  assert.match(page.text(), /正在读取/);
  assert.doesNotMatch(page.text(), /找不到这个群/);
  late.resolve(snapshot());
  await flush();
  assert.match(page.text(), /找不到这个群，可能已退出或还没同步到这台电脑/);
  assert.doesNotMatch(page.text(), /我的群聊|小组/);
  reads.a.groups[0].session = 's1';
  await click(page, '刷新');
  await click(page, '拉黑');
  assert.match(page.text(), /拉黑「Bob」.*已拉黑/);
});

test('单群页换了个人身份：不沿用上一个身份认出的群，没有这个群的操作入口，也不向新身份的机器写；换回来照旧', async t => {
  const shared = (self, session) => [group('共同的群', { session, members: [member(self, '我', { self: true })] })], friends = [{ author: CAROL, name: 'Carol' }];
  const mine = snapshot({ groups: shared(ME, 's1'), friends });
  const reads = { a: mine, b: snapshot({ root: OTHER, groups: shared(OTHER, 's2'), friends }) }, writes = [];
  const wrote = type => (_, machine) => { writes.push([type, machine]); return {}; };
  const page = await open(t, reads, { groupInvite: wrote('invite'), groupRename: wrote('rename'), groupLeave: wrote('leave') }, { args: { session: 's1' } });
  const entries = () => [...['邀请入群', '退出群聊'].map(label => page.all(n => n.tag === 'button' && n.textContent === label).length), page.all(n => n.attrs['aria-label'] === '群名').length];
  assert.deepEqual(entries(), [1, 1, 1]);
  const title = labeled(page, '群名');
  title.focus();
  type(title, '改了一半');
  reads.a = new Error('工作 Mac 离线');
  await click(page, '刷新');
  assert.deepEqual(entries(), [0, 0, 0]);
  assert.match(page.text(), /找不到这个群/);
  assert.doesNotMatch(page.text(), /共同的群/);
  globalThis.document.activeElement = null;
  title.fire('blur', { relatedTarget: null });
  await flush();
  assert.deepEqual(writes, []);
  reads.a = mine;
  await click(page, '刷新');
  assert.deepEqual(entries(), [1, 1, 1]);
  assert.equal(title.value, '改了一半');
});

test('单群页切到还没读到的会话：立即再读一次，读完前显示正在读取，切换前发起的读不算数；参数没变不读', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let count = 0, answer = snapshot({ groups: [group('甲群', { session: 's1' })] });
  const old = deferred(), fresh = deferred(), before = answer, after = snapshot({ groups: [...before.groups, group('乙群', { group: SECOND, session: 's2' })] });
  const page = await open(t, { get a() { count++; return answer; } }, {}, { args: { session: 's1' } });
  await page.context({ session: 's1' });
  assert.equal(count, 1);
  answer = old.promise;
  await click(page, '刷新');
  answer = fresh.promise;
  await page.context({ session: 's2' });
  assert.equal(count, 3);
  const waits = () => { assert.match(page.text(), /正在读取…/); assert.doesNotMatch(page.text(), /找不到这个群|甲群/); };
  waits();
  old.resolve(before);
  await flush();
  waits();
  fresh.resolve(after);
  await flush();
  assert.match(page.text(), /乙群/);
  assert.doesNotMatch(page.text(), /正在读取|找不到这个群/);

  const same = deferred();
  answer = same.promise;
  await page.context({ session: 's3' });
  assert.equal(count, 4);
  waits();
  same.resolve(after);
  await flush();
  assert.match(page.text(), /找不到这个群/);
  assert.doesNotMatch(page.text(), /正在读取/);
  await page.context({ session: 's3' });
  await page.context({ session: 's1' });
  assert.match(page.text(), /甲群/);
  assert.equal(count, 4, '参数没变、手上已有的群都不另读');
});

test('共享两个群的人只在乙群申请过好友：单开甲群没有同意入口，单开乙群和整页都有', async t => {
  const request = { requestId: 'r', expires: 4_000_000_000_000 }, bob = friend => ({ members: [member(ME, '我', { self: true }), member(BOB, 'Bob', { friend: { status: 'incoming', ...request, ...friend } })] });
  const reads = { a: snapshot({ groups: [group('甲群', { session: 's1', ...bob({ group: SECOND }) }),
    group('乙群', { group: SECOND, session: 's2', ...bob(), incoming: [{ ...request, requester: BOB, name: 'Bob', receivedAt: 1 }] })] }) };
  const page = await open(t, reads, {}, { args: { session: 's1' } });
  const entries = () => [page.all(n => n.tag === 'button' && n.textContent === '同意加好友').length, page.text().includes('对方申请加你')];
  assert.match(page.text(), /甲群.*Bob/);
  assert.deepEqual(entries(), [0, false]);
  await page.context({ session: 's2' });
  assert.deepEqual(entries(), [2, true]);
  await page.context({});
  await openGroup(page, '甲群');
  assert.deepEqual(entries(), [2, true]);
});

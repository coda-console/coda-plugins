import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferred, flush, openPage } from '../view-dom.mjs';

const [ME, BOB, CAROL, OTHER] = ['a1', 'b2', 'c3', 'd4'].map(hex => `ed25519:${hex.repeat(32)}`);
const GROUP = `grp:${'1'.repeat(32)}`, INVITED = `grp:${'2'.repeat(32)}`;
const A = { id: 'a', name: '工作 Mac' }, B = { id: 'b', name: '家里 Mac' };
const member = (author, name, extra = {}) => ({ author, name, self: false, link: 'none', blocked: false, ...extra });
const group = (title = '小组', extra = {}) => ({
  group: GROUP, title, size: 5, active: true, members: [member(ME, '我', { self: true })], neighbors: {}, incoming: [], ...extra,
});
const snapshot = (extra = {}) => ({
  v: 2, root: ME, certActive: true, provideSessions: true,
  groups: [], pendingInvites: [], friends: [], blocked: [], ...extra,
});

async function open(t, reads, actions = {}, sealFriendInvite) {
  let page;
  const coda = {
    sealFriendInvite, machine: A, machines: reads.b ? [A, B] : [A], header: async () => {},
    async postMessage(msg, { machine }) {
      setImmediate(async () => {
        const reply = { type: 'reply', rid: msg.rid };
        try {
          const read = reads[machine];
          if (msg.type === 'groupSnapshot' && read instanceof Error) throw read;
          const value = msg.type === 'groupSnapshot' ? read : await actions[msg.type](msg.payload ?? msg, machine);
          page.reply({ ...reply, ok: true, value }, { id: machine });
        } catch (error) {
          page.reply({ ...reply, ok: false, error: error.message, effects: error.effects }, { id: machine });
        }
      });
    },
  };
  page = await openPage(t, 'plugins/friend-chat/view/app.mjs', coda);
  await flush();
  return page;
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

test('合并本人各台的群、待办与拉黑名单，群资料和连接状态可来自不同机器', async t => {
  const mine = member(ME, '我', { self: true });
  const page = await open(t, {
    a: snapshot({
      groups: [group('旧群名', { size: 4, members: [mine, member(BOB, 'Bob', { link: 'ready' })] })],
      pendingInvites: [{ group: INVITED, admitHash: '1'.repeat(64), title: '等我确认的群', inviter: { author: BOB, name: 'Bob' } }],
    }),
    b: snapshot({
      groups: [group('新群名', { members: [mine, member(BOB, 'Bob')] })],
      blocked: [{ author: OTHER, name: '已屏蔽的好友', since: 1 }],
    }),
  });
  assert.match(page.text(), /等我确认的群/);
  assert.match(page.text(), /已屏蔽的好友/);
  assert.doesNotMatch(page.text(), /旧群名/);
  await openGroup(page, '新群名');
  assert.match(page.text(), /Bob.*直连可达/);
});

test('邀请自动交给有群且联系得上对方的机器', async t => {
  const reads = {
    a: snapshot({ groups: [group()] }),
    b: snapshot({ groups: [group()], friends: [{ author: CAROL, name: 'Carol' }] }),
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
  const draft = input(page, '群名');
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
  }, async input => {
    sealed.push(input);
    if (sealed.length === 1) throw Object.assign(new Error('取消'), { code: 'canceled' });
    return envelope;
  });
  await click(page, '同意加好友');
  assert.deepEqual(sealed, [{ machine: 'b', request }]);
  assert.deepEqual(approved, []);
  await click(page, '同意加好友');
  assert.deepEqual(prepared, [['b', GROUP, requestId], ['b', GROUP, requestId]]);
  assert.deepEqual(approved, [['b', GROUP, requestId, envelope]]);
});

test('同群两台各持一封邀请：处理所见的那封只发给持有它的机器并带它的哈希，拒绝 X 后仍可同意 Y', async t => {
  const X = '1'.repeat(64), Y = '2'.repeat(64), invite = admitHash => ({ group: INVITED, admitHash, title: '等我确认的群', inviter: { author: BOB, name: 'Bob' } });
  const reads = { a: snapshot({ pendingInvites: [invite(X)] }), b: snapshot({ pendingInvites: [invite(Y)] }) };
  const writes = [];
  const respond = type => ({ admitHash }, machine) => {
    writes.push([type, machine, admitHash]);
    if (reads[machine].pendingInvites[0]?.admitHash !== admitHash) throw Object.assign(new Error('这封邀请已失效'), { effects: 'none' });
    reads[machine].pendingInvites = [];
    if (type === 'groupAcceptInvite') reads[machine].groups = [group('等我确认的群', { group: INVITED })];
    return {};
  };
  const page = await open(t, reads, { groupDeclineInvite: respond('groupDeclineInvite'), groupAcceptInvite: respond('groupAcceptInvite') });
  await click(page, '拒绝');
  assert.deepEqual(writes, [['groupDeclineInvite', 'a', X]]);
  await click(page, '刷新');
  assert.deepEqual(reads.b.pendingInvites.map(one => one.admitHash), [Y], '另一台的邀请没被一并拒绝');
  assert.ok(!disabled(page.button('同意加入（签 join）')));
  await click(page, '同意加入（签 join）');
  assert.deepEqual(writes, [['groupDeclineInvite', 'a', X], ['groupAcceptInvite', 'b', Y]]);
  assert.match(page.text(), /已加入群聊/);
});

test('拒绝邀请发给两台：一台已生效另一台明确未生效时逐台报告、保持待确认，刷新不重发', async t => {
  const X = '1'.repeat(64), invite = { group: INVITED, admitHash: X, title: '等我确认的群', inviter: { author: BOB, name: 'Bob' } };
  const reads = { a: snapshot({ pendingInvites: [invite] }), b: snapshot({ pendingInvites: [invite] }) };
  const writes = [];
  const page = await open(t, reads, {
    groupDeclineInvite({ admitHash }, machine) {
      writes.push([machine, admitHash]);
      if (machine === 'b') throw Object.assign(new Error('磁盘写不进'), { effects: 'none' });
      reads.a.pendingInvites = [];
      return {};
    },
  });
  await click(page, '拒绝');
  assert.match(page.text(), /工作 Mac 已生效，家里 Mac 未生效（磁盘写不进）/);
  assert.match(page.text(), /结果待确认/);
  assert.deepEqual(writes, [['a', X], ['b', X]]);
  for (let i = 0; i < 2; i++) {
    await click(page, '刷新');
    assert.ok(disabled(page.button('拒绝')) && disabled(page.button('同意加入（签 join）')), '部分生效不能当作可立即重试');
    await click(page, '拒绝');
  }
  assert.deepEqual(writes, [['a', X], ['b', X]], '刷新与再点都不重发');
});

test('外来的群名和成员名按纯文本显示', async t => {
  const title = '<img src="group">', name = '<img src="member">';
  const page = await open(t, { a: snapshot({ groups: [group(title, { members: [member(BOB, name)] })] }) });
  await openGroup(page, title);
  assert.ok(page.text().includes(name));
  assert.equal(page.all(n => n.tag === 'img').length, 0);
});

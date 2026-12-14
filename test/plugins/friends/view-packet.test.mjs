import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { deferred, flush, openPage } from '../view-dom.mjs';

// 好友页的红包：领取弹层只由 args.claimPacket（初次打开）或 context 事件触发；确认前只做验签预览；取消回 cancelled、领到回 claimed；
// 几台电脑时须明确选定领到哪一台；页内没有手动领红包的入口。发红包弹层按整美分对齐每份金额，出分享码与二维码。
const A = { id: 'a', name: 'Studio' }, B = { id: 'b', name: 'Laptop' };
const ME = `ed25519:${'ab'.repeat(32)}`, ISSUER = `ed25519:${'12'.repeat(32)}`, ISSUER_M = `ed25519:${'4a'.repeat(32)}`;
const CODE = 'coda-packet-v1:payload.signature', REQUEST = 'req-1', AGENT = '00000000-0000-4000-8000-010000000004';
const BORROWED = '00000000-0000-4000-8000-0000000000b1', LOOPED = '00000000-0000-4000-8000-0000000000b2';
const PREVIEW = { packetId: 'p1', issuerRoot: ISSUER, issuerMachine: ISSUER_M, agentName: 'Claude 主力', perShareMicroUsd: 330_000, shares: 3,
  issuedAt: Date.now(), expiresAt: Date.now() + 3 * 86_400_000, friend: true };

const cls = n => n.className || n.attrs.class || '';
const scrims = page => page.all(n => cls(n) === 'scrim');
const claimDialog = page => scrims(page).at(-1), packetsDialog = page => scrims(page).at(-2);
const buttonIn = (page, node, label) => page.all(n => n.tag === 'button' && n.textContent === label, node)[0];
const sentOf = (log, type) => log.sent.filter(s => s.msg.type === type);

// `complete`：替身客户端收回执（抛错就是没收下）；log.completed 记下每一次送达的尝试。
// `noReceipt`：客户端没挂 completePacketClaim。
async function open(t, { args, machines = [A], answers = {}, offline = [], authors = {}, complete = () => {}, noReceipt = false, copyFail = null } = {}) {
  const holder = {}, log = { sent: [], calls: [], completed: [], context: null };
  const replies = { 'packets.preview': () => PREVIEW, 'packets.claim': () => ({ packetId: 'p1', grant: 'g1', created: true, status: 'active' }), 'packets.sources': () => ({ sources: [{ kind: 'native', id: AGENT, title: 'Claude' },
      { kind: 'borrowed', id: BORROWED, title: '小王的 Claude', friendName: '小王' },
      { kind: 'borrowed', id: LOOPED, title: '绕回来的', friendName: '小李', problem: '会成环' }] }),
    'packets.list': () => ({ packets: [] }), 'packets.estimate': () => ({ estimatedRemainingMicroUsd: 42_000_000, ceilingUsd: 50, hint: '按近 2 周估算约 $42.00（仅供参考）' }),
    'packets.issue': msg => ({ packetId: 'p2', agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd, shares: msg.shares, remainingShares: msg.shares, status: 'active',
      expiresAt: Date.now() + msg.days * 86_400_000, code: 'coda-packet-v1:issued.sig' }), ...answers };
  const coda = {
    machine: machines[0], machines, args, getState: () => ({}), setState() {}, toolbar: async () => {}, header: async () => {},
    async list(kind) { return kind === 'coda/machine@1' ? offline.map(id => ({ id, status: { offline: true } })) : []; },
    on(type, fn) { if (type === 'context') log.context = fn; },
    async call(target, op) { log.calls.push(op); },
    async completePacketClaim(input) { log.completed.push(input); await complete(input); },
    async copy(text) { if (copyFail) throw new Error(copyFail); log.copied = text; },
    async postMessage(msg, options) {
      log.sent.push({ msg, machine: options.machine });
      setImmediate(async () => {
        let reply;
        try { reply = { ok: true, value: await replies[msg.type](msg, options.machine) }; } catch (e) { reply = { ok: false, error: e.message, effects: e.effects }; }
        holder.page.reply({ type: 'reply', rid: msg.rid, ...reply }, { id: options.machine });
      });
    },
    watch(kind, cb) {
      log.watch = cb;
      for (const m of machines) cb({ type: 'ADDED', entry: { owner: m.id, spec: { author: authors[m.id] ?? ME }, status: { friends: [] } } });
      return Promise.resolve({ dispose() {} });
    },
  };
  if (noReceipt) delete coda.completePacketClaim;
  holder.page = await openPage(t, 'plugins/friends/view/app.mjs', coda);
  await flush();
  return { page: holder.page, log };
}
const WRITES = ['packets.claim', 'packets.issue', 'packets.revoke'];
const writes = log => log.sent.filter(s => WRITES.includes(s.msg.type));

test('the page has no manual way to claim a packet: no claim button, no code box, and nothing opens without args', async t => {
  const { page, log } = await open(t);
  assert.equal(claimDialog(page).hidden, true);
  assert.equal(page.all(n => n.tag === 'button' && /领红包|领取/.test(n.textContent)).length, 0);
  assert.ok(!page.all(n => n.tag === 'textarea' || n.tag === 'input').some(n => /分享码|红包/.test(n.attrs.placeholder ?? n.attrs['aria-label'] ?? '')));
  assert.deepEqual(sentOf(log, 'packets.preview'), []);
});

test('args.claimPacket on open shows a verified preview with no write; closing it reports cancelled and never claims', async t => {
  const { page, log } = await open(t, { args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } } });
  const dialog = claimDialog(page);
  assert.equal(dialog.hidden, false);
  for (const part of ['Claude 主力', '$0.33', '共 3 份', '发来的红包']) assert.ok(dialog.textContent.includes(part), part);
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => [s.msg.code, s.machine]), [[CODE, 'a']]);
  assert.deepEqual(writes(log), [], '确认前零写入');
  assert.deepEqual(log.completed, []);
  buttonIn(page, dialog, '关闭').fire('click');
  await flush();
  assert.equal(dialog.hidden, true);
  assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'cancelled' }]);
  assert.deepEqual(writes(log), []);
});

test('a claim arriving through context is confirmed by the user, then reported claimed exactly once', async t => {
  const { page, log } = await open(t);
  log.context({ args: { claimPacket: { requestId: 'req-2', code: CODE, source: 'scan' } } });
  await flush();
  const dialog = claimDialog(page);
  assert.equal(dialog.hidden, false);
  assert.deepEqual(writes(log), []);
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => [s.msg.code, s.machine, s.msg.expectedRoot]), [[CODE, 'a', ME]]);
  assert.deepEqual(log.completed, [{ requestId: 'req-2', outcome: 'claimed' }]);
  assert.ok(dialog.textContent.includes('已领到'));
  buttonIn(page, dialog, '关闭').fire('click');
  await flush();
  assert.deepEqual(log.completed, [{ requestId: 'req-2', outcome: 'claimed' }], '领到之后关掉不再回 cancelled');
});

test('a failed claim keeps the dialog open with the reason and can still be cancelled', async t => {
  const { page, log } = await open(t, { args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
    answers: { 'packets.claim': () => { throw Object.assign(new Error('红包已被领完'), { effects: 'none' }); } } });
  const dialog = claimDialog(page);
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.ok(dialog.textContent.includes('红包已被领完'));
  assert.deepEqual(log.completed, []);
  buttonIn(page, dialog, '关闭').fire('click');
  assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'cancelled' }]);
});

const radiosIn = (page, dialog) => page.all(n => n.tag === 'input' && n.attrs.type === 'radio', dialog);
test('with several machines the first online one is chosen and previewed; switching re-previews on the newly chosen one, which then receives the packet', async t => {
  const { page, log } = await open(t, { machines: [A, B], args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } } });
  const dialog = claimDialog(page);
  const radios = radiosIn(page, dialog);
  assert.equal(radios.length, 2);
  assert.deepEqual(radios.map(n => 'checked' in n.attrs), [true, false], '默选第一台在线的');
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.machine), ['a']);
  radios[1].fire('change');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.machine), ['a', 'b'], '换一台就用它重读预览');
  assert.equal(buttonIn(page, dialog, '领取').attrs.disabled, undefined);
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['b']);
  assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'claimed' }]);
});

test('the claim carries the root identity chosen in the dialog as expectedRoot, so a machine that switched identity since can refuse it', async t => {
  const OTHER = `ed25519:${'cd'.repeat(32)}`;
  const { page, log } = await open(t, { machines: [A, B], authors: { b: OTHER }, args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } } });
  const dialog = claimDialog(page);
  assert.deepEqual(radiosIn(page, dialog).map(n => 'checked' in n.attrs), [false, false], '分属两个身份不预选');
  radiosIn(page, dialog)[1].fire('change');
  await flush();
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => [s.machine, s.msg.code, s.msg.expectedRoot]), [['b', CODE, OTHER]]);
});

test('with the first machine offline, the online second one is chosen; a failed preview on the offline one keeps the picker, and the friend hint follows the chosen machine', async t => {
  // a 离线、与发包人不是好友（预览也读不到）；b 在线且互认。
  const preview = msg => (msg.machine === 'a' ? Promise.reject(new Error('模块没有回应')) : PREVIEW);
  const { page, log } = await open(t, { machines: [A, B], offline: ['a'], args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
    answers: { 'packets.preview': msg => preview({ machine: sentOf(log, 'packets.preview').find(s => s.msg.rid === msg.rid).machine }) } });
  const dialog = claimDialog(page);
  assert.deepEqual(radiosIn(page, dialog).map(n => 'checked' in n.attrs), [false, true], '默选在线的第二台');
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.machine), ['b']);
  assert.ok(dialog.textContent.includes('离线'), '离线的那台标出离线');
  assert.ok(!dialog.textContent.includes('还不是你的好友'));
  // 换到离线的第一台：预览失败，选择器还在。
  radiosIn(page, dialog)[0].fire('change');
  await flush();
  assert.ok(dialog.textContent.includes('这个红包读不出来'));
  assert.equal(buttonIn(page, dialog, '领取'), undefined, '预览失败不能领');
  assert.equal(radiosIn(page, dialog).length, 2, '预览失败也留着选择器');
  // 换回在线的第二台：重读预览与好友关系，然后领到它。
  radiosIn(page, dialog)[1].fire('change');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.machine), ['b', 'a', 'b']);
  assert.ok(!dialog.textContent.includes('读不出来') && !dialog.textContent.includes('还不是你的好友'));
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['b']);
  assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'claimed' }]);
});

test('the friend hint comes from the machine actually chosen: switching to one that is not the issuer\'s friend says so', async t => {
  const { page, log } = await open(t, { machines: [A, B], args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
    answers: { 'packets.preview': msg => ({ ...PREVIEW, friend: sentOf(log, 'packets.preview').find(s => s.msg.rid === msg.rid).machine === 'a' }) } });
  const dialog = claimDialog(page);
  assert.ok(!dialog.textContent.includes('还不是你的好友'));
  radiosIn(page, dialog)[1].fire('change');
  await flush();
  assert.ok(dialog.textContent.includes('还不是你的好友'));
});

test('new contexts while a confirmed claim is in flight queue up in arrival order: every request is shown in turn and gets its receipt', async t => {
  const pending = [];
  const names = { [CODE]: 'Claude 主力', 'coda-packet-v1:second.sig': '第二个红包', 'coda-packet-v1:third.sig': '第三个红包' };
  const { page, log } = await open(t, { answers: { 'packets.claim': () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    'packets.preview': msg => ({ ...PREVIEW, agentName: names[msg.code] }) } });
  log.context({ args: { claimPacket: { requestId: 'first', code: CODE, source: 'scan' } } });
  await flush();
  const dialog = claimDialog(page);
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  log.context({ args: { claimPacket: { requestId: 'second', code: 'coda-packet-v1:second.sig', source: 'scan' } } });
  log.context({ args: { claimPacket: { requestId: 'third', code: 'coda-packet-v1:third.sig', source: 'scan' } } });
  await flush();
  assert.equal(dialog.hidden, false);
  assert.ok(dialog.textContent.includes('正在领取'), '在途的那张没被换掉');
  assert.deepEqual(log.completed, [], '没有对在途请求发 cancelled');
  pending[0].resolve({ packetId: 'p1', grant: 'g1', created: true });
  await flush();
  assert.deepEqual(log.completed, [{ requestId: 'first', outcome: 'claimed' }]);
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.msg.code), [CODE, 'coda-packet-v1:second.sig'], '先到的第二张先弹，第三张还排着');
  assert.ok(dialog.textContent.includes('第二个红包') && buttonIn(page, dialog, '领取'));
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  pending[1].resolve({ packetId: 'p1', grant: 'g2', created: true });
  await flush();
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.msg.code), [CODE, 'coda-packet-v1:second.sig', 'coda-packet-v1:third.sig']);
  assert.ok(dialog.textContent.includes('第三个红包'));
  buttonIn(page, dialog, '关闭').fire('click');
  await flush();
  assert.deepEqual(log.completed, [{ requestId: 'first', outcome: 'claimed' }, { requestId: 'second', outcome: 'claimed' }, { requestId: 'third', outcome: 'cancelled' }]);
  assert.equal(dialog.hidden, true);
});

test('a receipt the client fails to take is not marked done: retry resends only that receipt, never claims again, and the queue moves on once it lands', async t => {
  let refuse = 1;
  const { page, log } = await open(t, { complete: () => { if (refuse-- > 0) throw new Error('客户端没响应'); },
    answers: { 'packets.preview': msg => ({ ...PREVIEW, agentName: msg.code === CODE ? 'Claude 主力' : '第二个红包' }) } });
  log.context({ args: { claimPacket: { requestId: 'first', code: CODE, source: 'scan' } } });
  await flush();
  const dialog = claimDialog(page);
  buttonIn(page, dialog, '领取').fire('click');
  log.context({ args: { claimPacket: { requestId: 'second', code: 'coda-packet-v1:second.sig', source: 'scan' } } });
  await flush();
  assert.deepEqual(log.completed, [{ requestId: 'first', outcome: 'claimed' }]);
  assert.ok(dialog.textContent.includes('没能告诉客户端：客户端没响应'), dialog.textContent);
  assert.equal(sentOf(log, 'packets.preview').length, 1, '回执没送到，不换下一张');
  buttonIn(page, dialog, '重试').fire('click');
  await flush();
  assert.equal(sentOf(log, 'packets.claim').length, 1, '重试不再领');
  assert.deepEqual(log.completed, [{ requestId: 'first', outcome: 'claimed' }, { requestId: 'first', outcome: 'claimed' }], '只重送同一个回执');
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.msg.code), [CODE, 'coda-packet-v1:second.sig'], '送到了才弹下一张');
  assert.ok(dialog.textContent.includes('第二个红包'));
});

for (const [action, outcome, result, wrong] of [
  ['cancel', 'cancelled', /已取消领取/, /已领到|待核对/],
  ['claim', 'claimed', /已领到/, /已取消领取|没有领到|领取失败|待核对/],
  ['unresolved', 'cancelled', /领取结果待核对/, /已取消领取|已领到|没有领到/],
]) {
  for (const [exit, dismiss, error] of [
    ['header', (page, dialog) => headClose(page, dialog).click(), ''],
    ['footer', (page, dialog) => buttonIn(page, footActions(page, dialog), '关闭').click(), '拒收'],
    ['Escape', page => page.dispatch('keydown', { key: 'Escape' }), '拒收'],
    ['backdrop', (_, dialog) => dialog.click(), ''],
  ]) {
    test(`refused receipt: ${action} dismissed by ${exit} waits for explicit retry before the next packet`, async t => {
      const receipts = [deferred(), deferred(), deferred()];
      const { page, log } = await open(t, {
        args: { claimPacket: { requestId: REQUEST, code: CODE } },
        answers: action === 'unresolved' ? { 'packets.claim': () => { throw new Error('模块没有回应'); } } : {},
        complete: ({ requestId }) => requestId === REQUEST ? receipts[log.completed.length - 1].promise : undefined,
      });
      const dialog = claimDialog(page), main = page.root.children[0], invite = scrims(page)[1];
      const check = attempts => {
        assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.msg.code), [CODE]);
        assert.deepEqual(writes(log).map(s => [s.msg.code, s.msg.expectedRoot]), action === 'cancel' ? [] : [[CODE, ME]]);
        assert.deepEqual(log.completed, Array(attempts).fill({ requestId: REQUEST, outcome }));
      };
      const checkResult = node => {
        assert.match(node.textContent, result);
        assert.doesNotMatch(node.textContent, wrong);
      };
      if (action !== 'cancel') {
        buttonIn(page, dialog, '领取').click();
        await flush();
      }
      if (action !== 'claim') {
        check(0);
        buttonIn(page, dialog, '取消').click();
      }
      check(1);
      const enter = (requestId, code) => log.context({ args: { claimPacket: { requestId, code } } });
      enter('second', 'second.sig');
      receipts[0].reject(new Error(error));
      await flush();
      assert.deepEqual([dialog.hidden, main.inert], [false, true]);
      checkResult(dialog);
      assert.ok(dialog.textContent.includes(error || '回执发送失败'));
      assert.ok(buttonIn(page, dialog, '重试'));
      dismiss(page, dialog);
      await flush();
      enter(REQUEST, CODE);
      enter('second', 'second.sig');
      enter('third', 'third.sig');
      redrawPackets(log);
      await flush();
      check(1);
      assert.deepEqual([dialog.hidden, main.inert], [true, false]);
      checkResult(main);
      assert.match(main.textContent, /只补送客户端回执/);
      const retry = buttonIn(page, main, '重试');
      retry.click();
      retry.click();
      check(2);
      checkResult(main);
      assert.match(main.textContent, /正在补送/);
      receipts[1].reject(new Error('再次拒收'));
      await flush();
      check(2);
      assert.deepEqual([dialog.hidden, main.inert], [true, false]);
      checkResult(main);
      assert.match(main.textContent, /再次拒收/);

      buttonIn(page, main, '重试').click();
      log.context({ args: { add: true, tab: 'accept' } });
      const draft = page.all(n => n.tag === 'textarea', invite)[0];
      draft.value = '邀请草稿';
      draft.fire('input');
      receipts[2].resolve();
      await flush();
      check(3);
      assert.deepEqual([dialog.hidden, invite.hidden, draft.value], [true, false, '邀请草稿']);
      assert.doesNotMatch(main.textContent, result);
      assert.equal(buttonIn(page, main, '重试'), undefined);
      headClose(page, invite).click();
      await flush();
      for (const code of ['second.sig', 'third.sig']) {
        assert.deepEqual([dialog.hidden, invite.hidden], [false, true]);
        assert.equal(sentOf(log, 'packets.preview').at(-1).msg.code, code);
        headClose(page, dialog).click();
        await flush();
      }
      assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.msg.code), [CODE, 'second.sig', 'third.sig']);
      assert.deepEqual(log.completed, [...Array(3).fill({ requestId: REQUEST, outcome }), cancelled('second'), cancelled('third')]);
      assert.equal(writes(log).length, action === 'cancel' ? 0 : 1);
      assert.deepEqual([dialog.hidden, invite.hidden, main.inert], [true, true, false]);
    });
  }
}

test('closing during a manual retry keeps a late refusal on the page without covering add', async t => {
  const retry = deferred();
  const { page, log } = await open(t, { args: { claimPacket: { requestId: REQUEST, code: CODE } },
    complete: () => { if (log.completed.length === 1) throw new Error(); return retry.promise; } });
  const dialog = claimDialog(page), main = page.root.children[0];
  buttonIn(page, dialog, '领取').click();
  await flush();
  const resend = buttonIn(page, dialog, '重试');
  resend.click();
  resend.click();
  headClose(page, dialog).click();
  assert.match(main.textContent, /已领到.*正在补送/);
  log.context({ args: { add: true } });
  retry.reject(new Error('拒收'));
  await checkAddOnce(page, log);
  assert.match(main.textContent, /已领到.*拒收/);
  assert.ok(buttonIn(page, main, '重试'));
  assert.deepEqual(log.completed, Array(2).fill({ requestId: REQUEST, outcome: 'claimed' }));
  assert.equal(sentOf(log, 'packets.preview').length, 1);
  assert.equal(sentOf(log, 'packets.claim').length, 1);
});

test('a client without completePacketClaim never gets a claim marked done: the queue does not move on and a retry is offered', async t => {
  const { page, log } = await open(t, { noReceipt: true });
  log.context({ args: { claimPacket: { requestId: 'first', code: CODE, source: 'scan' } } });
  await flush();
  const dialog = claimDialog(page);
  buttonIn(page, dialog, '领取').fire('click');
  log.context({ args: { claimPacket: { requestId: 'second', code: 'coda-packet-v1:second.sig', source: 'scan' } } });
  await flush();
  assert.ok(dialog.textContent.includes('已领到，但没能告诉客户端'), dialog.textContent);
  assert.ok(buttonIn(page, dialog, '重试'));
  assert.equal(sentOf(log, 'packets.preview').length, 1, '没送到回执，不换下一张');
  buttonIn(page, dialog, '重试').fire('click');
  await flush();
  assert.equal(sentOf(log, 'packets.claim').length, 1, '重试不再领');
  assert.equal(sentOf(log, 'packets.preview').length, 1);
  assert.ok(buttonIn(page, dialog, '重试'));
  await dismissWithoutReceipt(page, log, /已领到.*请升级客户端/, 1);
});

async function dismissWithoutReceipt(page, log, result, claims) {
  const dialog = claimDialog(page), main = page.root.children[0];
  headClose(page, dialog).click();
  await flush();
  assert.deepEqual([dialog.hidden, main.inert], [true, false]);
  assert.match(main.textContent, result);
  buttonIn(page, main, '重试').click();
  redrawPackets(log);
  await flush();
  assert.deepEqual([dialog.hidden, main.inert], [true, false]);
  assert.match(main.textContent, result);
  assert.deepEqual(log.completed, []);
  assert.equal(sentOf(log, 'packets.preview').length, 1);
  assert.equal(writes(log).length, claims);
}

test('cancelling without a receipt API leaves a dismissible upgrade prompt', async t => {
  const { page, log } = await open(t, { noReceipt: true, args: { claimPacket: { requestId: REQUEST, code: CODE } } });
  buttonIn(page, claimDialog(page), '取消').click();
  await flush();
  assert.match(claimDialog(page).textContent, /已取消领取.*请升级客户端/);
  await dismissWithoutReceipt(page, log, /已取消领取.*请升级客户端/, 0);
});

test('a cancel receipt the client fails to take brings the dialog back with a retry that resends the same cancel', async t => {
  let refuse = 1;
  const { page, log } = await open(t, { complete: () => { if (refuse-- > 0) throw new Error('客户端没响应'); } });
  log.context({ args: { claimPacket: { requestId: 'first', code: CODE, source: 'scan' } } });
  await flush();
  const dialog = claimDialog(page);
  buttonIn(page, dialog, '关闭').fire('click');
  await flush();
  assert.equal(dialog.hidden, false, '回执没送到，弹回来给人重试');
  assert.ok(dialog.textContent.includes('已取消领取，但没能告诉客户端'));
  buttonIn(page, dialog, '重试').fire('click');
  await flush();
  assert.deepEqual(log.completed, [{ requestId: 'first', outcome: 'cancelled' }, { requestId: 'first', outcome: 'cancelled' }]);
  assert.deepEqual(writes(log), []);
  assert.equal(dialog.hidden, true, '送到了就收掉');
});

test('if the in-flight claim fails, the queued packet waits until the user closes the failed one, which reports cancelled', async t => {
  const pending = [];
  const { page, log } = await open(t, { answers: { 'packets.claim': () => new Promise((resolve, reject) => pending.push({ resolve, reject })) } });
  log.context({ args: { claimPacket: { requestId: 'first', code: CODE, source: 'scan' } } });
  await flush();
  const dialog = claimDialog(page);
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  log.context({ args: { claimPacket: { requestId: 'second', code: 'coda-packet-v1:second.sig', source: 'scan' } } });
  pending[0].reject(Object.assign(new Error('发放方离线'), { effects: 'none' }));
  await flush();
  assert.ok(dialog.textContent.includes('发放方离线'), '失败的那张留着原因');
  assert.deepEqual(log.completed, []);
  assert.equal(sentOf(log, 'packets.preview').length, 1, '排着的还没换上');
  buttonIn(page, dialog, '关闭').fire('click');
  await flush();
  assert.deepEqual(log.completed, [{ requestId: 'first', outcome: 'cancelled' }]);
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.msg.code), [CODE, 'coda-packet-v1:second.sig']);
  assert.equal(dialog.hidden, false);
});

// 只有 active 才说会出现在借入的 Agent 里：待核算暂停、过期、收回、用完各说各的；没给或不认识的状态只说查到了记录。
for (const [status, text] of [['expired', '这份之前领到的红包已过期'], ['revoked', '这份之前领到的红包已被收回'], ['exhausted', '这份之前领到的红包额度已用完'],
  ['paused_audit', '当前因待核算暂停使用'], [undefined, '暂时读不出它现在能不能用'], ['frozen', '暂时读不出它现在能不能用']]) {
  test(`a share claimed before that is now ${status ?? 'without a status'} says so after the lookup, never that it will show up among borrowed agents`, async t => {
    const { page } = await open(t, { args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
      answers: { 'packets.preview': () => ({ ...PREVIEW, expiresAt: Date.now() - 1000 }),
        'packets.claim': () => ({ packetId: 'p1', grant: 'g1', created: false, ...(status === undefined ? {} : { status }) }) } });
    const dialog = claimDialog(page);
    buttonIn(page, dialog, '领取').fire('click');
    await flush();
    assert.ok(dialog.textContent.includes(text), dialog.textContent);
    assert.ok(!dialog.textContent.includes('借入的 Agent'));
  });
}

// 预览序号：A→B→A 切机，先发的两次预览晚到都不算；已点了领取，旧预览晚到也不冲掉领取中与按钮禁用。
test('switching A→B→A drops late previews from earlier requests, even one that arrives while the claim is being submitted', async t => {
  const previews = [], claims = [];
  const { page, log } = await open(t, { machines: [A, B], args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
    answers: { 'packets.preview': () => new Promise(resolve => previews.push(resolve)), 'packets.claim': () => new Promise(resolve => claims.push(resolve)) } });
  await flush();
  const dialog = claimDialog(page);
  radiosIn(page, dialog)[1].fire('change');
  await flush();
  radiosIn(page, dialog)[0].fire('change');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.machine), ['a', 'b', 'a']);
  previews[2](PREVIEW);
  await flush();
  assert.equal(buttonIn(page, dialog, '领取').attrs.disabled, undefined, '最新一次（A）到了就能领');
  previews[1]({ ...PREVIEW, friend: false });
  await flush();
  assert.ok(!dialog.textContent.includes('还不是你的好友'), 'B 那次晚到不算');
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  previews[0]({ ...PREVIEW, friend: false });
  await flush();
  assert.equal(buttonIn(page, dialog, '正在领取…').attrs.disabled, '', '领取中不被第一次 A 的晚到答复冲掉');
  assert.ok(!dialog.textContent.includes('还不是你的好友'));
  claims[0]({ packetId: 'p1', grant: 'g1', created: true, status: 'active' });
  await flush();
  assert.ok(dialog.textContent.includes('稍后会出现在 TA 的「借入的 Agent」里'));
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a']);
  assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'claimed' }]);
});
test('a share looked up again that is still active says it will show up among borrowed agents', async t => {
  const { page } = await open(t, { args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
    answers: { 'packets.claim': () => ({ packetId: 'p1', grant: 'g1', created: false, status: 'active' }) } });
  const dialog = claimDialog(page);
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.ok(dialog.textContent.includes('稍后会出现在 TA 的「借入的 Agent」里'));
});

test('an expired packet still lets the user ask the issuer for a share already claimed', async t => {
  const { page, log } = await open(t, { args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
    answers: { 'packets.preview': () => ({ ...PREVIEW, expiresAt: Date.now() - 1000 }), 'packets.claim': () => ({ packetId: 'p1', grant: 'g1', created: false }) } });
  const dialog = claimDialog(page);
  assert.match(dialog.textContent, /本机显示已过期.*以发放方为准/);
  const claim = buttonIn(page, dialog, '领取');
  assert.equal(claim.attrs.disabled, undefined);
  claim.fire('click');
  await flush();
  assert.equal(sentOf(log, 'packets.claim').length, 1);
  assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'claimed' }]);
});

test('a revoke that did not finish keeps its reason on the row across the list refresh and offers to continue', async t => {
  const packet = { packetId: 'p9', agentName: 'Claude', perShareMicroUsd: 500_000, shares: 2, remainingShares: 0, status: 'active', expiresAt: Date.now() + 86_400_000 };
  const { page, log } = await open(t, { answers: {
    'packets.list': () => ({ packets: [packet] }),
    'packets.revoke': () => { packet.status = 'revoking'; throw Object.assign(new Error('还有 1 份已领的没收回'), { effects: 'some' }); },
  } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  const kebab = () => page.all(n => n.tag === 'button' && cls(n) === 'kebab', dialog)[0];
  const item = label => page.all(n => n.tag === 'button' && n.attrs.role === 'menuitem' && n.textContent.startsWith(label), dialog)[0];
  kebab().fire('click');
  item('收回').fire('click');
  await flush();
  assert.equal(sentOf(log, 'packets.list').length, 2, '收回后重读了列表');
  assert.ok(dialog.textContent.includes('收回未完成：还有 1 份已领的没收回'), '重读列表不刷掉失败原因');
  assert.ok(dialog.textContent.includes('收回未完成'));
  kebab().fire('click');
  assert.ok(item('继续收回'), '收回中的红包可以接着收');
  item('继续收回').fire('click');
  await flush();
  assert.equal(sentOf(log, 'packets.revoke').length, 2);
});

test('a packet with pending-audit rounds says so and offers a manual write-off per round, which is sent with that round and then the list is reread', async t => {
  const round = { packetId: 'p7', grantId: 'g7', providerId: 'rt', executionId: 'e7', updatedAt: Date.now() - 60_000 };
  const packet = { packetId: 'p7', agentName: 'Claude', perShareMicroUsd: 500_000, shares: 1, remainingShares: 0, status: 'exhausted', expiresAt: Date.now() + 86_400_000, unresolved: [round] };
  let fail = true;
  const { page, log } = await open(t, { answers: {
    'packets.list': () => ({ packets: [packet] }),
    'packets.writeOff': () => {
      if (fail) throw Object.assign(new Error('Core 暂时不在'), { effects: 'some' });
      packet.unresolved = [];
      return { grantId: 'g7', status: 'active', unresolvedCount: 0 };
    },
  } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  const kebab = () => page.all(n => n.tag === 'button' && cls(n) === 'kebab', dialog)[0];
  const item = label => page.all(n => n.tag === 'button' && n.attrs.role === 'menuitem' && n.textContent.startsWith(label), dialog)[0];
  assert.ok(dialog.textContent.includes('1 轮待核算'));
  assert.ok(dialog.textContent.includes('待核算'));
  kebab().fire('click');
  item('人工核销（按 $0 解除待核算）').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.writeOff').map(s => [s.msg.grant, s.msg.providerId, s.msg.executionId]), [['g7', 'rt', 'e7']]);
  assert.ok(dialog.textContent.includes('核销已记下、还没落账：Core 暂时不在'), '没落账的原因留在这一行');
  fail = false;
  kebab().fire('click');
  item('人工核销（按 $0 解除待核算）').fire('click');
  await flush();
  assert.equal(sentOf(log, 'packets.list').length, 3, '每次核销后都重读列表');
  assert.ok(!dialog.textContent.includes('待核算'), '核销后不再提示待核算');
  assert.ok(!dialog.textContent.includes('核销已记下'));
  assert.ok(dialog.textContent.includes('已领完'));
});

test('two pending-audit rounds entering in the same minute get distinguishable write-off items, each writing off its own round', async t => {
  const at = Date.now() - 60_000;
  const rounds = [{ packetId: 'p6', grantId: 'aaaa1111-0000', providerId: 'rt', executionId: 'exec0001-x', updatedAt: at },
    { packetId: 'p6', grantId: 'bbbb2222-0000', providerId: 'rt', executionId: 'exec0002-y', updatedAt: at }];
  const packet = { packetId: 'p6', agentName: 'Claude', perShareMicroUsd: 500_000, shares: 2, remainingShares: 0, status: 'exhausted', expiresAt: Date.now() + 86_400_000, unresolved: rounds };
  const { page, log } = await open(t, { answers: { 'packets.list': () => ({ packets: [packet] }), 'packets.writeOff': () => ({ status: 'active' }) } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  const kebab = () => page.all(n => n.tag === 'button' && cls(n) === 'kebab', dialog)[0];
  const items = () => page.all(n => n.tag === 'button' && n.attrs.role === 'menuitem' && n.textContent.startsWith('人工核销'), dialog);
  kebab().fire('click');
  const texts = items().map(n => n.textContent);
  assert.equal(texts.length, 2);
  assert.notEqual(texts[0], texts[1], '同一分钟的两轮文案分得开');
  assert.ok(texts[0].includes('aaaa1111') && texts[0].includes('exec0001'), texts[0]);
  assert.ok(texts[1].includes('bbbb2222') && texts[1].includes('exec0002'), texts[1]);
  items()[1].fire('click');
  await flush();
  kebab().fire('click');
  items()[0].fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.writeOff').map(s => [s.msg.grant, s.msg.executionId]), [['bbbb2222-0000', 'exec0002-y'], ['aaaa1111-0000', 'exec0001-x']]);
});

test('when the list confirms a packet revoked, the row drops the stale revoke failure left by a lost reply', async t => {
  const packet = { packetId: 'p8', agentName: 'Claude', perShareMicroUsd: 500_000, shares: 1, remainingShares: 0, status: 'active', expiresAt: Date.now() + 86_400_000 };
  const { page } = await open(t, { answers: {
    'packets.list': () => ({ packets: [packet] }),
    // Core 与正本都收回完了，回执却丢了。
    'packets.revoke': () => { packet.status = 'revoked'; throw new Error('模块没有回应'); },
  } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  page.all(n => n.tag === 'button' && cls(n) === 'kebab', dialog)[0].fire('click');
  page.all(n => n.tag === 'button' && n.attrs.role === 'menuitem' && n.textContent.startsWith('收回'), dialog)[0].fire('click');
  await flush();
  assert.ok(dialog.textContent.includes('已收回'));
  assert.ok(!dialog.textContent.includes('收回结果待确认'), '确认已收回后不再挂着待确认提示');
});

test('a queued packet never opens over the add-friend dialog that replaced a failed claim; it waits for that dialog to close', async t => {
  const { page, log } = await open(t, { answers: { 'packets.claim': () => { throw Object.assign(new Error('发放方离线'), { effects: 'none' }); } } });
  log.context({ args: { claimPacket: { requestId: 'first', code: CODE, source: 'scan' } } });
  await flush();
  const claim = claimDialog(page), invite = scrims(page)[1];
  buttonIn(page, claim, '领取').fire('click');
  await flush();
  assert.ok(claim.textContent.includes('发放方离线'));
  log.context({ args: { claimPacket: { requestId: 'second', code: 'coda-packet-v1:second.sig', source: 'scan' } } });
  log.context({ args: { add: true } });
  await flush();
  assert.deepEqual(scrims(page).filter(n => !n.hidden), [invite], '只有添加好友一层');
  assert.deepEqual(log.completed, [{ requestId: 'first', outcome: 'cancelled' }]);
  assert.equal(sentOf(log, 'packets.preview').length, 1, '排着的还没弹');
  buttonIn(page, invite, '关闭').fire('click');
  await flush();
  assert.deepEqual(scrims(page).filter(n => !n.hidden), [claim], '添加好友关了才换上排着的那张');
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.msg.code), [CODE, 'coda-packet-v1:second.sig']);
});

// 几个根身份：每个身份各限领一份，所以不预选、要用户自己选；第一次提交后锁定那个身份，没领到回到可重试时不能换身份再领。
const OTHER = `ed25519:${'cd'.repeat(32)}`;
test('machines of two different identities: nothing is preselected and claiming stays disabled until the user picks one', async t => {
  const { page, log } = await open(t, { machines: [A, B], authors: { b: OTHER }, args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } } });
  const dialog = claimDialog(page);
  assert.deepEqual(radiosIn(page, dialog).map(n => 'checked' in n.attrs), [false, false], '不预选');
  assert.ok(dialog.textContent.includes('属于不同的身份'), dialog.textContent);
  assert.ok(dialog.textContent.includes('Claude 主力'), '没选也先解码给人看');
  assert.equal(buttonIn(page, dialog, '领取').attrs.disabled, '', '没选不能领');
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim'), []);
  radiosIn(page, dialog)[1].fire('change');
  await flush();
  assert.deepEqual(radiosIn(page, dialog).map(n => 'checked' in n.attrs), [false, true]);
  assert.equal(buttonIn(page, dialog, '领取').attrs.disabled, undefined, '选好了才能领');
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['b']);
});

test('after a first claim submitted from one identity fails back to ready, the other identity cannot be picked to claim a second share; the same identity can retry', async t => {
  const C = { id: 'c', name: 'Mini' };
  let fail = true;
  const { page, log } = await open(t, { machines: [A, B, C], authors: { b: OTHER }, args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
    answers: { 'packets.claim': () => { if (fail) throw new Error('模块没有回应'); return { packetId: 'p1', grant: 'g1', created: false, status: 'active' }; } } });
  const dialog = claimDialog(page);
  radiosIn(page, dialog)[0].fire('change');
  await flush();
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.ok(dialog.textContent.includes('领取结果待核对') && !dialog.textContent.includes('没有领到'), '没有答复不说成没领到');
  assert.deepEqual(radiosIn(page, dialog).map(n => 'disabled' in n.attrs), [false, true, false], '另一个身份的那台锁住');
  assert.ok(dialog.textContent.includes('不能换身份再领'));
  radiosIn(page, dialog)[1].fire('change');
  await flush();
  assert.deepEqual(radiosIn(page, dialog).map(n => 'checked' in n.attrs), [true, false, false], '换不过去');
  buttonIn(page, dialog, '按原身份重试领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a', 'a'], '没有经另一个身份领第二份');
  // 同一身份的另一台可以重试领取。
  radiosIn(page, dialog)[2].fire('change');
  await flush();
  fail = false;
  assertClaimRetry(page, dialog);
  buttonIn(page, dialog, '按原身份重试领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a', 'a', 'c']);
  assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'claimed' }]);
});

test('a claim submitted from identity A whose receipt was lost stays locked to A after the dialog is closed and the same code is opened again', async t => {
  let fail = true;
  const { page, log } = await open(t, { machines: [A, B], authors: { b: OTHER }, args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
    answers: { 'packets.claim': () => { if (fail) throw new Error('模块没有回应'); return { packetId: 'p1', grant: 'g1', created: false, status: 'active' }; } } });
  const dialog = claimDialog(page);
  radiosIn(page, dialog)[0].fire('change');
  await flush();
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.ok(dialog.textContent.includes('领取结果待核对'));
  buttonIn(page, dialog, '关闭').fire('click');
  await flush();
  assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'cancelled' }]);
  // 同一个分享码再打开：预览完就恢复身份 A 的锁。
  log.context({ args: { claimPacket: { requestId: 'again', code: CODE, source: 'scan' } } });
  await flush();
  assert.equal(dialog.hidden, false);
  assert.deepEqual(radiosIn(page, dialog).map(n => 'disabled' in n.attrs), [false, true], '身份 B 的那台不能选');
  assert.ok(dialog.textContent.includes('不能换身份再领'));
  radiosIn(page, dialog)[1].fire('change');
  await flush();
  assert.equal(buttonIn(page, dialog, '按原身份重试领取').attrs.disabled, '', '换不到身份 B');
  buttonIn(page, dialog, '按原身份重试领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a'], '没有经身份 B 再领');
  radiosIn(page, dialog)[0].fire('change');
  await flush();
  fail = false;
  assertClaimRetry(page, dialog);
  buttonIn(page, dialog, '按原身份重试领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a', 'a']);
  assert.deepEqual(log.completed.at(-1), { requestId: 'again', outcome: 'claimed' });
});

test('a first claim from identity A that the module refuses with effects none leaves no identity lock: B can be picked at once and after reopening, and receives the share', async t => {
  const machineOf = msg => log.sent.find(s => s.msg.rid === msg.rid).machine;
  const { page, log } = await open(t, { machines: [A, B], authors: { b: OTHER }, args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
    answers: { 'packets.claim': msg => {
      if (machineOf(msg) === 'a') throw Object.assign(new Error('发红包的人还不是这台电脑的好友'), { effects: 'none' });
      return { packetId: 'p1', grant: 'g1', created: true, status: 'active' };
    } } });
  const dialog = claimDialog(page);
  radiosIn(page, dialog)[0].fire('change');
  await flush();
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.ok(dialog.textContent.includes('还不是这台电脑的好友'));
  assert.deepEqual(radiosIn(page, dialog).map(n => 'disabled' in n.attrs), [false, false], '当场就能改选身份 B');
  assert.ok(!dialog.textContent.includes('不能换身份再领'));
  buttonIn(page, dialog, '关闭').fire('click');
  await flush();
  log.context({ args: { claimPacket: { requestId: 'again', code: CODE, source: 'scan' } } });
  await flush();
  assert.deepEqual(radiosIn(page, dialog).map(n => 'disabled' in n.attrs), [false, false], '重开后身份 B 也能选');
  radiosIn(page, dialog)[1].fire('change');
  await flush();
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a', 'b']);
  assert.deepEqual(log.completed.at(-1), { requestId: 'again', outcome: 'claimed' });
});

test('a lock left by a claim whose outcome is unknown is kept when a later retry is refused with effects none', async t => {
  let answer = () => { throw new Error('模块没有回应'); };
  const { page, log } = await open(t, { machines: [A, B], authors: { b: OTHER }, args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
    answers: { 'packets.claim': () => answer() } });
  const dialog = claimDialog(page);
  radiosIn(page, dialog)[0].fire('change');
  await flush();
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  answer = () => { throw refused('这台电脑的个人身份已经换了'); };
  buttonIn(page, dialog, '按原身份重试领取').fire('click');
  await flush();
  assert.match(dialog.textContent, /本次未能领取.*这台电脑的个人身份已经换了/);
  assert.doesNotMatch(dialog.textContent, /发放方拒绝|没有领到/);
  assertClaimRetry(page, dialog);
  assert.deepEqual(radiosIn(page, dialog).map(n => 'disabled' in n.attrs), [false, true], '仍锁在身份 A');
  buttonIn(page, dialog, '关闭').fire('click');
  await flush();
  log.context({ args: { claimPacket: { requestId: 'again', code: CODE, source: 'scan' } } });
  await flush();
  assert.deepEqual(radiosIn(page, dialog).map(n => 'disabled' in n.attrs), [false, true], '重开后也锁在身份 A');
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a', 'a']);
});

test('a submitted claim whose outcome is unknown keeps the identity lock even though the last error was a clean refusal from another entry', async t => {
  // 首个入口 HTTP 500、下一个入口 403：模块（packets.claim）抛出的错误是 effects: 'unknown'，页面按结果不明处理，锁住身份 A。
  const { page, log } = await open(t, { machines: [A, B], authors: { b: OTHER }, args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
    answers: { 'packets.claim': () => { throw Object.assign(new Error('发放方没有认出你的身份'), { effects: 'unknown' }); } } });
  const dialog = claimDialog(page);
  radiosIn(page, dialog)[0].fire('change');
  await flush();
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.ok(dialog.textContent.includes('发放方没有认出你的身份'));
  assert.deepEqual(radiosIn(page, dialog).map(n => 'disabled' in n.attrs), [false, true], '身份 B 的那台不能选');
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a']);
});

// ---- 发红包：统一表单的红包分享码模式 ----
// 来源选择器（搜索、按来源分组、不能选的写原因）→ 份数（预设或自定义）→ 总额（输入框与滑杆）→ 有效期；底部固定的确认区与「发出」按钮。
const SOURCE_NAMES = { [`native:${AGENT}`]: 'Claude', [`borrowed:${BORROWED}`]: '小王的 Claude', [`borrowed:${LOOPED}`]: '绕回来的' };
const picks = (page, dialog) => page.all(n => n.tag === 'button' && cls(n) === 'pick', dialog);
const pickOf = (page, dialog, value) => picks(page, dialog).find(n => page.all(x => cls(x).startsWith('g-name'), n)[0]?.textContent === SOURCE_NAMES[value]);
const packetInput = (page, dialog, label) => page.all(n => n.tag === 'input' && n.attrs['aria-label'] === label, dialog)[0];
const issueButton = (page, dialog) => page.all(n => n.tag === 'button' && /发出|正在签发|结果待确认/.test(n.textContent), dialog)[0];
const refused = message => Object.assign(new Error(message), { effects: 'none' });
async function packetForm(t, answers, options = {}) {
  const { page, log } = await open(t, { answers, ...options });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  const input = label => packetInput(page, dialog, label);
  const set = (label, value) => { input(label).value = value; input(label).fire('input', { target: input(label) }); };
  return { page, log, dialog, input, set,
    choose: value => pickOf(page, dialog, value).fire('click'),
    shares: n => buttonIn(page, dialog, `${n} 份`).fire('click'),
    days: label => buttonIn(page, dialog, label).fire('click'),
    issue: async () => { issueButton(page, dialog).fire('click'); await flush(); },
    ids: () => sentOf(log, 'packets.issue').map(s => s.msg.packetId) };
}

test('issuing a packet: the source picker groups this machine\'s own and borrowed agents with search, says why one cannot be picked; shares come first, then the amount, and the code is delivered with a QR code', async t => {
  const { page, log, dialog, choose, shares, set, days, input } = await packetForm(t);
  assert.equal(dialog.hidden, false);
  assert.deepEqual(page.all(n => n.tag === 'button' && n.attrs.role === 'tab', dialog).map(n => n.textContent), ['发新红包', '已发记录'], '两个独立分栏');
  assert.deepEqual(page.all(n => cls(n) === 'pick-head', dialog).map(n => n.children[0]), ['本机 · Studio', '借自 小王', '借自 小李'], '按来源分组');
  const looped = pickOf(page, dialog, `borrowed:${LOOPED}`);
  assert.ok('disabled' in looped.attrs && looped.textContent.includes('会成环'), '不能转的写明原因、不可选');
  set('搜索Agent', '小王');
  assert.deepEqual(picks(page, dialog).map(n => page.all(x => cls(x).startsWith('g-name'), n)[0].textContent), ['小王的 Claude'], '关键词实时筛选');
  assert.equal(input('搜索Agent').value, '小王', '搜索框没有被重建');
  set('搜索Agent', '');
  choose(`borrowed:${BORROWED}`);
  await flush();
  choose(`native:${AGENT}`);
  await flush();
  assert.deepEqual(sentOf(log, 'packets.estimate').map(s => [s.msg.agent, s.msg.sourceKind]), [[BORROWED, 'borrowed'], [AGENT, 'native']]);
  assert.equal(input('总额滑杆').attrs.max, '50.00');
  assert.equal(input('总额（美元）').value, '42.00');
  shares(3);
  set('总额（美元）', '1');
  days('14 天');
  assert.ok(dialog.textContent.includes('每份 $0.33 × 3 份 = 实际总额 $0.99'));
  assert.ok(dialog.textContent.includes('实际总额比输入的 $1.00 下调了 $0.01'), '据实说下调');
  const foot = page.all(n => cls(n) === 'dlg-foot', dialog)[0];
  assert.ok(foot.textContent.includes('份数 × 每份 = 实际总额') && foot.textContent.includes('3 × $0.33 = $0.99') && foot.textContent.includes('14 天 · 预计'), '底部确认区复述实际总额与有效期');
  const issue = buttonIn(page, foot, '按 $0.99 发出');
  assert.ok(issue, '对齐后的合计写在按钮上，点了才发');
  assert.deepEqual(writes(log), []);
  issue.fire('click');
  await flush();
  const [sent] = sentOf(log, 'packets.issue');
  const { type, rid, packetId, requestId, ...rest } = sent.msg;
  assert.deepEqual(rest, { agent: AGENT, sourceKind: 'native', perShareMicroUsd: 330_000, shares: 3, days: 14 });
  assert.match(packetId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, '带一个幂等的 packetId');
  assert.ok(requestId, '走统一写管线，带 requestId');
  const result = page.all(n => cls(n) === 'stack result', dialog)[0];
  for (const part of ['正式到期', '每份', '$0.33', '3 份', '实际总额', '$0.99', 'coda-packet-v1:issued.sig']) assert.ok(result.textContent.includes(part), part);
  const qr = page.all(n => n.tag === 'svg' && n.attrs.role === 'img', dialog);
  assert.deepEqual(qr.map(n => n.attrs['aria-label']), ['红包分享二维码']);
  buttonIn(page, result, '复制分享码').fire('click');
  await flush();
  assert.equal(log.copied, 'coda-packet-v1:issued.sig');
  assert.ok(page.all(n => cls(n) === 'stack result', dialog)[0].textContent.includes('分享码已复制'), '复制结果原地可见');
});

// 分段选项点了（或键盘触发）就整组重画：焦点不能留在已脱离文档的旧按钮上，回到重画出的同一个选项。
test('focus stays on the same option across the redraw of 份数, the tabs and 有效期: after triggering 2 份, 已发记录, 发新红包 and 14 天 the focused button is in the document and is that option', async t => {
  const { page, dialog, choose } = await packetForm(t);
  choose(`native:${AGENT}`);
  await flush();
  const trigger = label => {
    const button = buttonIn(page, dialog, label);
    button.focus();
    button.fire('click');
    const now = document.activeElement;
    assert.ok(now.isConnected && now !== button && now.tag === 'button' && now.textContent === label, `${label}: focus is on the redrawn ${label}`);
  };
  trigger('2 份');
  assert.equal(buttonIn(page, dialog, '2 份').attrs['aria-checked'], 'true');
  trigger('14 天');
  trigger('已发记录');
  await flush();
  trigger('发新红包');
});

test('focus stays on the Agent source chosen from the keyboard: after the pick redraws the list, update runs and the estimate lands, the focused button is in the document and is that same source option', async t => {
  const pending = [];
  const { page, dialog } = await packetForm(t, { 'packets.estimate': () => new Promise(resolve => pending.push(resolve)) });
  const option = pickOf(page, dialog, `native:${AGENT}`);
  option.focus();
  option.fire('click');
  const same = () => {
    const now = document.activeElement;
    assert.ok(now.isConnected, 'focus is in the document');
    assert.equal(now, pickOf(page, dialog, `native:${AGENT}`), 'on the option as drawn now');
    assert.deepEqual([now.attrs['data-focus-id'], now.attrs['aria-selected']], [`pick:native:${AGENT}`, 'true']);
  };
  same();
  await flush();
  const drawn = document.activeElement;
  pending[0]({ estimatedRemainingMicroUsd: 20_000_000, ceilingUsd: 30, hint: '按近 2 周估算约 $20.00（仅供参考）' });
  await flush();
  assert.ok(dialog.textContent.includes('按近 2 周估算约 $20.00'), 'the estimate landed');
  same();
  assert.equal(document.activeElement, drawn, 'the list is not rebuilt when the frozen state did not change');
});

test('the actual total is told as raised or lowered against the typed amount: $2.00 for 3 is $2.01 (raised), $1.00 for 3 is $0.99 (lowered), an even split says nothing', async t => {
  const { dialog, choose, shares, set } = await packetForm(t);
  choose(`native:${AGENT}`);
  await flush();
  shares(3);
  set('总额（美元）', '2');
  assert.ok(dialog.textContent.includes('每份 $0.67 × 3 份 = 实际总额 $2.01') && dialog.textContent.includes('上调了 $0.01'));
  set('总额（美元）', '1');
  assert.ok(dialog.textContent.includes('每份 $0.33 × 3 份 = 实际总额 $0.99') && dialog.textContent.includes('下调了 $0.01'));
  set('总额（美元）', '3');
  assert.ok(dialog.textContent.includes('每份 $1.00 × 3 份 = 实际总额 $3.00') && !dialog.textContent.includes('调了'));
});

test('a total finer than a cent ($1.004) is refused inline before issuing, not told as lowered by $0.00', async t => {
  const { page, log, dialog, choose, shares, set } = await packetForm(t);
  choose(`native:${AGENT}`);
  await flush();
  shares(1);
  set('总额（美元）', '1.004');
  assert.ok(dialog.textContent.includes('总额最多精确到美分（两位小数）'), '内联说明精度');
  assert.ok(!dialog.textContent.includes('调了'), '不出现「下调了 $0.00」');
  assert.equal(issueButton(page, dialog).disabled, true, '发不出去');
  issueButton(page, dialog).fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.issue'), []);
});

test('the total is read as a decimal string in whole cents: $1.000000001 is refused, $150000000.02 is taken to the exact cent', async t => {
  const { page, dialog, choose, shares, set } = await packetForm(t);
  choose(`native:${AGENT}`);
  await flush();
  shares(1);
  set('总额（美元）', '1.000000001');
  assert.ok(dialog.textContent.includes('总额最多精确到美分（两位小数）'));
  assert.equal(issueButton(page, dialog).disabled, true);
  set('总额（美元）', '150000000.02');
  assert.ok(!dialog.textContent.includes('总额最多精确到美分'));
  assert.ok(dialog.textContent.includes('每份 $150000000.02 × 1 份 = 实际总额 $150000000.02') && !dialog.textContent.includes('调了'));
  assert.equal(issueButton(page, dialog).disabled, false);
});

test('a copy that fails says why inside the result area', async t => {
  const { page, dialog, choose, issue } = await packetForm(t, {}, { copyFail: '剪贴板不可用' });
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  const result = page.all(n => cls(n) === 'stack result', dialog)[0];
  buttonIn(page, result, '复制分享码').fire('click');
  await flush();
  assert.ok(page.all(n => cls(n) === 'stack result', dialog)[0].textContent.includes('复制失败：剪贴板不可用'));
});

test('while issuing every input of the form is frozen and the button says so; the answer releases them into the result', async t => {
  const gate = deferred();
  const { page, dialog, choose, input, issue } = await packetForm(t, { 'packets.issue': async msg => { await gate.promise; return { packetId: msg.packetId, agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd,
    shares: msg.shares, remainingShares: msg.shares, status: 'active', expiresAt: Date.now() + msg.days * 86_400_000, code: 'coda-packet-v1:issued.sig' }; } });
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  assert.equal(issueButton(page, dialog).textContent, '正在签发…');
  for (const label of ['总额（美元）', '总额滑杆', '自定义份数', '自定义天数', '搜索Agent']) assert.equal(input(label).disabled, true, label);
  for (const label of ['1 份', '3 份', '7 天', '14 天']) assert.equal(buttonIn(page, dialog, label).disabled, true, label);
  assert.ok(picks(page, dialog).every(n => 'disabled' in n.attrs), '来源也不能换');
  gate.resolve();
  await flush();
  assert.ok(dialog.textContent.includes('coda-packet-v1:issued.sig'));
});

test('an issue with no answer stays 结果待确认 with the form frozen, retries itself with the same requestId and packetId, and 查回 asks packets.lookup with that requestId', async t => {
  const timers = stubTimers(t);
  let lost = true;
  const { page, log, dialog, choose, input, issue } = await packetForm(t, {
    'packets.issue': msg => (lost ? new Promise(() => {}) : { packetId: msg.packetId, agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd, shares: msg.shares, remainingShares: msg.shares,
      status: 'active', expiresAt: Date.now() + msg.days * 86_400_000, code: 'coda-packet-v1:late.sig' }),
    'packets.lookup': () => ({ status: 'pending' }),
  });
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  timers.fire(60_000);
  await flush();
  assert.ok(dialog.textContent.includes('结果待确认'));
  assert.equal(input('总额（美元）').disabled, true, '结果不明时不许改表单');
  assert.equal(issueButton(page, dialog).disabled, true);
  buttonIn(page, dialog, '查回').fire('click');
  await flush();
  const [first] = sentOf(log, 'packets.issue');
  assert.deepEqual(sentOf(log, 'packets.lookup').map(s => s.msg.requestId), [first.msg.requestId]);
  lost = false;
  timers.fire(3000);
  await flush();
  const [, retry] = sentOf(log, 'packets.issue');
  assert.deepEqual([retry.msg.requestId, retry.msg.packetId], [first.msg.requestId, first.msg.packetId], '原路径、原 requestId、原 packetId');
  assert.ok(dialog.textContent.includes('coda-packet-v1:late.sig'));
});

test('an amount typed while the estimate is on its way is kept when the estimate lands; only the slider ceiling and the hint follow it', async t => {
  const pending = [];
  const { dialog, input, set, choose } = await packetForm(t, { 'packets.estimate': () => new Promise(resolve => pending.push(resolve)) });
  choose(`native:${AGENT}`);
  await flush();
  set('总额（美元）', '5');
  pending[0]({ estimatedRemainingMicroUsd: 20_000_000, ceilingUsd: 30, hint: '按近 2 周估算约 $20.00（仅供参考）' });
  await flush();
  assert.equal(input('总额（美元）').value, '5', '不覆盖手输的金额');
  assert.equal(input('总额滑杆').attrs.max, '30.00');
  assert.ok(dialog.textContent.includes('按近 2 周估算约 $20.00'));
});

test('switching A→B quickly: A\'s late estimate overwrites neither B\'s estimate nor its hint', async t => {
  const pending = {};
  const { dialog, input, choose } = await packetForm(t, { 'packets.estimate': msg => new Promise(resolve => { pending[msg.sourceKind] = resolve; }) });
  choose(`native:${AGENT}`);
  await flush();
  choose(`borrowed:${BORROWED}`);
  await flush();
  pending.borrowed({ estimatedRemainingMicroUsd: 3_000_000, ceilingUsd: 10, hint: 'B 的推算' });
  await flush();
  pending.native({ estimatedRemainingMicroUsd: 40_000_000, ceilingUsd: 50, hint: 'A 的推算' });
  await flush();
  assert.equal(input('总额（美元）').value, '3.00');
  assert.equal(input('总额滑杆').attrs.max, '10.00');
  assert.ok(dialog.textContent.includes('B 的推算') && !dialog.textContent.includes('A 的推算'));
});

test('the slider moves on a grid of N whole cents: with 3 shares it steps by $0.03 and lands on totals that split evenly; changing shares regrids it', async t => {
  const { dialog, input, set, choose, shares } = await packetForm(t);
  choose(`native:${AGENT}`);
  await flush();
  shares(3);
  const slider = input('总额滑杆');
  assert.deepEqual([slider.attrs.min, slider.attrs.step, slider.attrs.max], ['0.03', '0.03', '49.98']);
  slider.value = '10.00';
  slider.fire('input');
  assert.equal(input('总额（美元）').value, '9.99', '落在 $0.03 的整数倍上');
  assert.ok(dialog.textContent.includes('每份 $3.33 × 3 份 = 实际总额 $9.99'));
  assert.ok(!dialog.textContent.includes('调了'), '没有对齐差额');
  set('自定义份数', '7');
  assert.deepEqual([slider.attrs.min, slider.attrs.step, slider.attrs.max], ['0.07', '0.07', '49.98']);
  assert.equal(slider.value, '10.01', '滑杆停到就近的格上');
  assert.equal(input('总额（美元）').value, '9.99', '改份数不动输入框');
});

test('typing custom shares 8 and then clearing the box leaves no shares: the draft is invalid, 发出 is disabled with an inline hint, the footer restates nothing, and nothing is issued with the cleared 8; a preset or a valid number brings it back', async t => {
  const { page, log, dialog, input, set, choose, shares, issue } = await packetForm(t);
  choose(`native:${AGENT}`);
  await flush();
  set('总额（美元）', '8');
  set('自定义份数', '8');
  const foot = () => page.all(n => cls(n) === 'dlg-foot', dialog)[0];
  assert.ok(foot().textContent.includes('8 × $1.00 = $8.00'), foot().textContent);
  set('自定义份数', '');
  assert.equal(issueButton(page, dialog).disabled, true, 'nothing to issue without shares');
  assert.ok(foot().textContent.includes('先选份数，或填写自定义份数'), foot().textContent);
  assert.ok(!foot().textContent.includes('8 × $1.00') && !dialog.textContent.includes('× 8 份'), 'the footer and the amount line no longer say 8');
  await issue();
  assert.deepEqual(sentOf(log, 'packets.issue'), [], 'not issued with the cleared 8');
  shares(2);
  assert.equal(issueButton(page, dialog).disabled, false);
  assert.ok(foot().textContent.includes('2 × $4.00 = $8.00'), foot().textContent);
  set('自定义份数', '8');
  set('自定义份数', '');
  assert.equal(issueButton(page, dialog).disabled, true);
  set('自定义份数', '4');
  assert.equal(issueButton(page, dialog).disabled, false);
  await issue();
  assert.equal(sentOf(log, 'packets.issue')[0].msg.shares, 4);
  assert.equal(input('自定义份数').value, '4');
});

test('the slider is disabled while the estimate is pending and when the ceiling fits no whole-cent step for the shares, and its events never rewrite the total', async t => {
  const pending = [];
  const { input, set, choose } = await packetForm(t, { 'packets.estimate': () => new Promise(resolve => pending.push(resolve)) });
  assert.equal(input('总额滑杆').disabled, true, '没选来源时禁用');
  choose(`native:${AGENT}`);
  await flush();
  assert.equal(input('总额滑杆').disabled, true, '等推算时禁用');
  pending[0]({ estimatedRemainingMicroUsd: 8_000_000, ceilingUsd: 10, hint: '约 $8.00' });
  await flush();
  assert.deepEqual([input('总额滑杆').disabled, input('总额（美元）').value], [false, '8.00']);
  set('自定义份数', '1001');
  const slider = input('总额滑杆');
  assert.equal(slider.disabled, true, '$10 放不下 1001 份的一格');
  assert.equal(slider.attrs.max, undefined);
  slider.value = '5';
  slider.fire('input');
  assert.equal(input('总额（美元）').value, '8.00', '滑杆事件不把金额改成 0');
});

test('switching from an estimated source to one whose estimate fails drops the old ceiling and disables the slider, keeping the typed amount', async t => {
  const { input, set, choose, dialog } = await packetForm(t, { 'packets.estimate': msg => {
    if (msg.sourceKind === 'borrowed') throw new Error('推算暂时读不出来');
    return { estimatedRemainingMicroUsd: 42_000_000, ceilingUsd: 50, hint: 'A 的推算' };
  } });
  choose(`native:${AGENT}`);
  await flush();
  assert.equal(input('总额滑杆').attrs.max, '50.00');
  set('总额（美元）', '7');
  choose(`borrowed:${BORROWED}`);
  await flush();
  assert.ok(dialog.textContent.includes('推算暂时读不出来'));
  assert.deepEqual([input('总额滑杆').attrs.max, input('总额滑杆').disabled, input('总额（美元）').value], [undefined, true, '7']);
});

test('a refused issue retried with the same form reuses its packetId; a changed form or a success starts a new one', async t => {
  let fail = true;
  const { page, dialog, choose, shares, issue, ids } = await packetForm(t, { 'packets.issue': msg => {
    if (fail) throw refused('好友桥还在启动，稍后再发');
    return { packetId: msg.packetId, agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd, shares: msg.shares, remainingShares: msg.shares, status: 'active',
      expiresAt: Date.now() + msg.days * 86_400_000, code: 'coda-packet-v1:issued.sig' };
  } });
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  assert.ok(dialog.textContent.includes('好友桥还在启动'));
  assert.equal(issueButton(page, dialog).disabled, false, '明确没写成的可以重试');
  await issue();
  assert.equal(ids().length, 2);
  assert.equal(ids()[1], ids()[0], '同一份表单重试沿用同一个 packetId');
  shares(2);
  await issue();
  assert.notEqual(ids()[2], ids()[0], '表单变了换新号');
  fail = false;
  await issue();
  assert.equal(ids()[3], ids()[2], '变了之后的重试沿用新号');
  assert.ok(dialog.textContent.includes('coda-packet-v1:issued.sig'));
  buttonIn(page, dialog, '再发一个').fire('click');
  await flush();
  await issue();
  assert.notEqual(ids()[4], ids()[3], '发成功之后再发是新号');
});

test('any edit of the form drops the packetId left by a refused issue: shares 2→3→2 back to the same values still issues under a new packetId, and so does each other field', async t => {
  const { log, set, choose, shares, days, issue, ids, input } = await packetForm(t, { 'packets.issue': () => { throw refused('好友桥还在启动'); } });
  choose(`native:${AGENT}`);
  await flush();
  shares(2);
  await issue();
  await issue();
  assert.equal(ids()[1], ids()[0], '没动过表单的重试沿用同一个');
  shares(3);
  shares(2);
  await issue();
  assert.equal(new Set(ids()).size, 2, '份数改了又改回：同样的参数也是新号');
  const [before, after] = sentOf(log, 'packets.issue').slice(-2).map(({ msg: { rid, packetId, requestId, ...rest } }) => rest);
  assert.deepEqual(after, before, '参数与改之前完全一样');
  const edits = [
    () => set('总额（美元）', input('总额（美元）').value),
    () => set('自定义天数', ''),
    () => days('14 天'),
    () => { choose(`native:${AGENT}`); return flush(); },
  ];
  for (const edit of edits) {
    const count = new Set(ids()).size;
    await edit();
    await issue();
    assert.equal(new Set(ids()).size, count + 1, edit.toString());
  }
});

test('clicking the days already chosen is no edit: the retry keeps its packetId; moving to 14 days and back to 7 starts a new one', async t => {
  const { log, choose, days, issue, ids } = await packetForm(t, { 'packets.issue': () => { throw refused('好友桥还在启动'); } });
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  days('7 天');
  await issue();
  assert.deepEqual(sentOf(log, 'packets.issue').map(s => s.msg.days), [7, 7]);
  assert.equal(ids()[1], ids()[0], '再点已选的 7 天不算改动');
  days('14 天');
  days('7 天');
  await issue();
  assert.equal(sentOf(log, 'packets.issue')[2].msg.days, 7);
  assert.notEqual(ids()[2], ids()[0], '换到 14 天再回 7 天是新号');
});

test('the custom days say their 1–365 range on the spot, and a value outside it holds the button back', async t => {
  const { page, dialog, choose, set } = await packetForm(t);
  choose(`native:${AGENT}`);
  await flush();
  assert.ok(dialog.textContent.includes('自定义：1–365 天'));
  set('自定义天数', '400');
  assert.equal(issueButton(page, dialog).disabled, true);
  assert.ok(dialog.textContent.includes('有效天数须是 1 到 365 的整数'));
  set('自定义天数', '30');
  assert.equal(issueButton(page, dialog).disabled, false);
});

test('the sent packets live in their own tab: an issued packet still claimable offers to copy its share code again and to show its QR code from the history row', async t => {
  const packet = { packetId: 'p7', agentName: 'Claude', perShareMicroUsd: 500_000, shares: 2, remainingShares: 1, status: 'active', expiresAt: Date.now() + 86_400_000,
    code: 'coda-packet-v1:kept.sig', grants: [], unresolved: [] };
  const gone = { ...packet, packetId: 'p8', status: 'revoked', code: 'coda-packet-v1:gone.sig' };
  const { page, log, dialog } = await packetForm(t, { 'packets.list': () => ({ packets: [packet, gone] }) });
  const panes = page.all(n => n.attrs.role === 'tabpanel', dialog);
  assert.deepEqual(panes.map(n => n.hidden), [false, true], '先是发新红包');
  buttonIn(page, dialog, '已发记录').fire('click');
  await flush();
  assert.deepEqual(panes.map(n => n.hidden), [true, false], '已发记录单独一栏');
  const kebabs = () => page.all(n => n.tag === 'button' && cls(n) === 'kebab', panes[1]);
  const item = label => page.all(n => n.tag === 'button' && n.attrs.role === 'menuitem' && n.textContent.startsWith(label), dialog)[0];
  assert.equal(kebabs().length, 1, '已收回的没有菜单');
  kebabs()[0].fire('click');
  item('复制分享码').fire('click');
  await flush();
  assert.equal(log.copied, 'coda-packet-v1:kept.sig');
  assert.ok(panes[1].textContent.includes('coda-packet-v1:kept.sig') && buttonIn(page, panes[1], '已复制'));
  assert.equal(page.all(n => n.tag === 'svg' && n.attrs.role === 'img', panes[1]).length, 1, '二维码');
  buttonIn(page, panes[1], '收起').fire('click');
  await flush();
  assert.equal(page.all(n => n.tag === 'svg' && n.attrs.role === 'img', dialog).length, 0);
  kebabs()[0].fire('click');
  item('查看分享码与二维码').fire('click');
  await flush();
  assert.equal(page.all(n => n.tag === 'svg' && n.attrs.role === 'img', panes[1]).length, 1);
  assert.deepEqual(writes(log), [], '只是再拿出分享码，不发新红包');
});

// iOS WKWebView 里沙盒 iframe 不是安全上下文：crypto.randomUUID 是 undefined，getRandomValues 照常可用。
// 换掉页面看到的全局 crypto，测完还原。
function stubCrypto(t, value) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value, configurable: true, enumerable: true, writable: true });
  t.after(() => Object.defineProperty(globalThis, 'crypto', saved));
}
// 超过 1 秒的定时器（模块回应的期限、写管线的恢复间隔）交给测试手动拨。
function stubTimers(t) {
  const real = globalThis.setTimeout, timers = [];
  globalThis.setTimeout = (fn, ms, ...args) => (ms >= 1000 ? (timers.push({ fn, ms }), { unref() {} }) : real(fn, ms, ...args));
  t.after(() => { globalThis.setTimeout = real; });
  return { has: ms => timers.some(one => one.ms === ms), fire: ms => { const at = timers.findLastIndex(x => x.ms === ms); const [one] = timers.splice(at, 1); one.fn(); } };
}
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

test('without crypto.randomUUID (iOS sandbox frame) issuing still sends a v4 packetId the holder accepts; a refused retry reuses it and a success clears it', async t => {
  const { isUuid } = await import('../../../plugins/friends/lib/rpc-format.mjs');
  const real = globalThis.crypto;
  stubCrypto(t, { randomUUID: undefined, getRandomValues: array => real.getRandomValues(array) });
  let fail = true;
  const { page, dialog, choose, issue, ids } = await packetForm(t, { 'packets.issue': msg => {
    if (fail) throw refused('好友桥还在启动');
    return { packetId: msg.packetId, agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd, shares: msg.shares, remainingShares: msg.shares, status: 'active',
      expiresAt: Date.now() + msg.days * 86_400_000, code: 'coda-packet-v1:issued.sig' };
  } });
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  assert.equal(ids().length, 1, '发出了 packets.issue');
  assert.match(ids()[0], V4, '标准 v4 UUID（小写 8-4-4-4-12）');
  assert.ok(isUuid(ids()[0]), '符合正本对 packetId 的校验');
  assert.ok(dialog.textContent.includes('好友桥还在启动'));
  assert.equal(issueButton(page, dialog).textContent, '发出红包', '失败后不停在「正在签发…」');
  assert.equal(issueButton(page, dialog).disabled, false);
  await issue();
  assert.equal(ids()[1], ids()[0], '同一份表单重试沿用同一个 packetId');
  fail = false;
  await issue();
  assert.equal(ids()[2], ids()[0]);
  assert.ok(dialog.textContent.includes('coda-packet-v1:issued.sig'));
  buttonIn(page, dialog, '再发一个').fire('click');
  await flush();
  await issue();
  assert.match(ids()[3], V4);
  assert.notEqual(ids()[3], ids()[0], '发成功之后清掉幂等号，再发是新号');
});

test('an error after the button turns busy but before the request goes out releases the button and shows the reason; the next try goes through', async t => {
  const real = globalThis.crypto;
  let broken = true;
  stubCrypto(t, { getRandomValues: array => { if (broken) throw new TypeError('getRandomValues is not available'); return real.getRandomValues(array); } });
  const { page, log, dialog, choose, input, issue } = await packetForm(t, {});
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  assert.deepEqual(sentOf(log, 'packets.issue'), [], '没取到号就不发');
  assert.ok(page.all(n => n.attrs.role === 'alert' && n.textContent.includes('getRandomValues is not available'), dialog).length, '原因写在表单下');
  assert.equal(issueButton(page, dialog).textContent, '发出红包', '不停在「正在签发…」');
  assert.equal(issueButton(page, dialog).disabled, false, '解除忙碌，还能再点');
  assert.equal(input('搜索Agent').disabled, false);
  broken = false;
  await issue();
  assert.equal(sentOf(log, 'packets.issue').length, 1);
  assert.match(sentOf(log, 'packets.issue')[0].msg.packetId, V4);
  assert.ok(dialog.textContent.includes('coda-packet-v1:issued.sig'));
});

test('a share code the QR encoder cannot draw still shows the code and copy button, and the form comes back usable', async t => {
  const LONG = `coda-packet-v1:${'x'.repeat(4000)}`;
  const { page, log, dialog, choose, issue } = await packetForm(t, { 'packets.issue': msg => ({ packetId: msg.packetId, agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd,
    shares: msg.shares, remainingShares: msg.shares, status: 'active', expiresAt: Date.now() + msg.days * 86_400_000, code: LONG }) });
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  assert.equal(sentOf(log, 'packets.issue').length, 1);
  assert.ok(dialog.textContent.includes('二维码画不出来'), '二维码处写明原因');
  assert.equal(page.all(n => n.tag === 'svg' && n.attrs.role === 'img', dialog).length, 0);
  assert.ok(dialog.textContent.includes(LONG), '分享码照常给出');
  buttonIn(page, dialog, '复制分享码').fire('click');
  await flush();
  assert.equal(log.copied, LONG);
  buttonIn(page, dialog, '再发一个').fire('click');
  await flush();
  assert.equal(issueButton(page, dialog).textContent, '发出红包');
  assert.equal(issueButton(page, dialog).disabled, false);
});

// ---- 评审修正的回归 ----
test('an issue with no answer, closed and opened again, comes back locked on its requestId with 查回: no new packet can be issued until it is found or the user confirms it was checked', async t => {
  const timers = stubTimers(t);
  const lookups = [() => ({ status: 'not-found' })];
  const { page, log, dialog, choose, shares, issue } = await packetForm(t, { 'packets.issue': () => new Promise(() => {}), 'packets.lookup': () => lookups.shift()() });
  choose(`native:${AGENT}`);
  await flush();
  shares(3);
  await issue();
  timers.fire(60_000);
  await flush();
  const [first] = sentOf(log, 'packets.issue');
  buttonIn(page, dialog, '关闭').fire('click');
  assert.equal(dialog.hidden, true);
  page.button('发红包').fire('click');
  await flush();
  const foot = () => page.all(n => cls(n) === 'dlg-foot', dialog)[0];
  assert.ok(foot().textContent.includes(`请求号 ${first.msg.requestId}`) && foot().textContent.includes('结果待确认'), 'the open request is shown again');
  assert.ok(foot().textContent.includes('3 × $14.00 = $42.00'), 'with the parameters it locked');
  assert.equal(issueButton(page, dialog).disabled, true);
  await issue();
  assert.equal(sentOf(log, 'packets.issue').length, 1, 'no second packet');
  buttonIn(page, dialog, '查回').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.lookup').map(s => s.msg.requestId), [first.msg.requestId]);
  assert.ok(foot().textContent.includes('结果无法确认'));
  assert.equal(issueButton(page, dialog).disabled, true, 'still locked until the user confirms');
  buttonIn(page, dialog, '已核对，开始新签发').fire('click');
  assert.equal(issueButton(page, dialog).disabled, false);
  await issue();
  const [, next] = sentOf(log, 'packets.issue');
  assert.ok(next.msg.requestId !== first.msg.requestId && next.msg.packetId !== first.msg.packetId, 'a new packet only after the confirmation');
});

test('reopened while the unanswered issue is being retried in the background, the dialog shows that same request: reopening issues nothing new and the open form is still held', async t => {
  const timers = stubTimers(t);
  const { page, log, dialog, choose, issue } = await packetForm(t, { 'packets.issue': () => new Promise(() => {}) });
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  timers.fire(60_000);
  await flush();
  const [first] = sentOf(log, 'packets.issue');
  buttonIn(page, dialog, '关闭').fire('click');
  assert.equal(dialog.hidden, true);
  timers.fire(3000);
  await flush();
  assert.equal(sentOf(log, 'packets.issue').length, 2, 'the retry is in flight');
  page.button('发红包').fire('click');
  await flush();
  assert.equal(dialog.hidden, false, 'reopening shows it');
  const foot = page.all(n => cls(n) === 'dlg-foot', dialog)[0];
  assert.ok(foot.textContent.includes(`请求号 ${first.msg.requestId}`), foot.textContent);
  assert.equal(headClose(page, dialog).disabled, true, 'held while the retry is in flight');
  headClose(page, dialog).fire('click');
  page.dispatch('keydown', { key: 'Escape' });
  page.button('发红包').fire('click');
  await flush();
  assert.equal(dialog.hidden, false);
  assert.ok(foot.isConnected && foot.textContent.includes(`请求号 ${first.msg.requestId}`), 'not replaced');
  assert.deepEqual(sentOf(log, 'packets.issue').map(s => s.msg.requestId), [first.msg.requestId, first.msg.requestId], 'nothing new is issued');
});

test('reopened on an open issue, a 查回 that finds it shows the issued packet instead of a new form', async t => {
  const timers = stubTimers(t);
  const { page, log, dialog, choose, issue } = await packetForm(t, { 'packets.issue': () => new Promise(() => {}),
    'packets.lookup': msg => ({ status: 'found', outcome: { packetId: 'p5', agentName: 'Claude', perShareMicroUsd: 1_000_000, shares: 1, status: 'active', expiresAt: Date.now() + 86_400_000, code: 'coda-packet-v1:found.sig' } }) });
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  timers.fire(60_000);
  await flush();
  buttonIn(page, dialog, '关闭').fire('click');
  page.button('发红包').fire('click');
  await flush();
  buttonIn(page, dialog, '查回').fire('click');
  await flush();
  assert.equal(sentOf(log, 'packets.lookup')[0].msg.requestId, sentOf(log, 'packets.issue')[0].msg.requestId);
  assert.ok(dialog.textContent.includes('coda-packet-v1:found.sig'));
});

test('a retry that cannot be sent after a first issue went unanswered keeps it 结果待确认 with its requestId and 查回, never a failure', async t => {
  const timers = stubTimers(t);
  const answers = [() => new Promise(() => {}), () => { throw refused('发送失败：桥不可用'); }];
  const { page, log, dialog, choose, issue } = await packetForm(t, { 'packets.issue': () => answers.shift()() });
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  timers.fire(60_000);
  await flush();
  timers.fire(3000);
  await flush();
  const sent = sentOf(log, 'packets.issue');
  assert.equal(sent.length, 2);
  assert.equal(sent[1].msg.requestId, sent[0].msg.requestId);
  const foot = page.all(n => cls(n) === 'dlg-foot', dialog)[0];
  assert.ok(foot.textContent.includes('结果待确认') && foot.textContent.includes(`请求号 ${sent[0].msg.requestId}`) && buttonIn(page, foot, '查回'));
  assert.ok(!page.all(n => n.attrs.role === 'alert', dialog).some(n => n.textContent.includes('桥不可用') && cls(n) === 'error'), 'not shown as a failure');
});

test('the packet confirm bar is the shared one: distribution, the chosen Agent and its holder, the scope, shares × each = actual total and the validity, following every change', async t => {
  const { page, dialog, choose, shares, set, days } = await packetForm(t);
  const foot = () => page.all(n => cls(n) === 'dlg-foot', dialog)[0].textContent;
  for (const part of ['分发方式', '资源', '持有机', '权限', '份数 × 每份 = 实际总额', '有效期']) assert.ok(foot().includes(part), part);
  choose(`native:${AGENT}`);
  await flush();
  assert.ok(foot().includes('Agent · Claude') && foot().includes('持有机Studio'), foot());
  choose(`borrowed:${BORROWED}`);
  await flush();
  assert.ok(foot().includes('Agent · 小王的 Claude') && foot().includes('Studio（转发借自 小王）'));
  shares(3);
  set('总额（美元）', '1');
  days('14 天');
  assert.ok(foot().includes('3 × $0.33 = $0.99') && foot().includes('14 天 · 预计'));
  shares(2);
  assert.ok(foot().includes('2 × $0.50 = $1.00'));
});

// ---- 第二轮评审修正的回归 ----
test('reopened on an unanswered issue while the source list cannot be read, the confirm bar still names the Agent and holder as they were when it was submitted', async t => {
  const timers = stubTimers(t);
  let sourcesDown = false;
  const SOURCES = { sources: [{ kind: 'borrowed', id: BORROWED, title: '小王的 Claude', friendName: '小王' }] };
  const { page, dialog, choose, issue } = await packetForm(t, { 'packets.issue': () => new Promise(() => {}),
    'packets.sources': () => { if (sourcesDown) throw new Error('读不到'); return SOURCES; } });
  choose(`borrowed:${BORROWED}`);
  await flush();
  await issue();
  timers.fire(60_000);
  await flush();
  buttonIn(page, dialog, '关闭').fire('click');
  sourcesDown = true;
  page.button('发红包').fire('click');
  await flush();
  const foot = page.all(n => cls(n) === 'dlg-foot', dialog)[0].textContent;
  assert.ok(foot.includes('Agent · 小王的 Claude') && foot.includes('Studio（转发借自 小王）'), foot);
  assert.ok(!foot.includes('—'));
});

// ---- 统一填单收口：底栏左取消右主动作、在途锁住所有关闭路径、拒绝与结果不明分开说 ----
const footActions = (page, dialog) => page.all(n => cls(n) === 'dlg-foot', dialog)[0].children.at(-1);
const shownButtons = (page, node) => page.all(n => n.tag === 'button' && !n.hidden, node).map(n => n.textContent);
const headClose = (page, dialog) => page.all(n => n.tag === 'button', page.all(n => cls(n) === 'dlg-head', dialog)[0])[0];
const tryEveryClose = (page, dialog) => {
  headClose(page, dialog).fire('click');
  dialog.fire('click');
  page.dispatch('keydown', { key: 'Escape' });
  const cancel = buttonIn(page, footActions(page, dialog), '取消');
  cancel?.fire('click');
};

test('the claim footer has 取消 on the left and 领取 on the right; while claiming, the header 关闭, the backdrop, Escape and 取消 all keep it, a second click claims nothing more, and the result is left by 关闭', async t => {
  const gate = deferred();
  const { page, log } = await open(t, { args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } }, answers: { 'packets.claim': () => gate.promise } });
  const dialog = claimDialog(page);
  assert.deepEqual(shownButtons(page, footActions(page, dialog)), ['取消', '领取']);
  assert.equal(headClose(page, dialog).textContent, '关闭');
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(shownButtons(page, footActions(page, dialog)), ['取消', '正在领取…']);
  assert.equal(headClose(page, dialog).disabled, true, 'the header close is disabled while claiming');
  tryEveryClose(page, dialog);
  buttonIn(page, dialog, '正在领取…').fire('click');
  await flush();
  assert.equal(dialog.hidden, false, 'nothing closes it while the claim is in flight');
  assert.deepEqual(log.completed, [], 'and nothing reports cancelled');
  assert.equal(sentOf(log, 'packets.claim').length, 1);
  gate.resolve({ packetId: 'p1', grant: 'g1', created: true, status: 'active' });
  await flush();
  assert.deepEqual(shownButtons(page, footActions(page, dialog)), ['关闭'], 'the result page is left by 关闭');
  assert.equal(headClose(page, dialog).disabled, false);
  assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'claimed' }]);
});

test('a claim the issuer refuses says 没有领到 with the reason; one with no answer says the result is to be checked and is never told as 没有领到', async t => {
  let answer = () => { throw refused('这个红包已经领完了'); };
  const { page } = await open(t, { args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } }, answers: { 'packets.claim': () => answer() } });
  const dialog = claimDialog(page);
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.ok(dialog.textContent.includes('没有领到：这个红包已经领完了') && !dialog.textContent.includes('待核对'));
  answer = () => { throw new Error('模块没有回应'); };
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  const text = dialog.textContent;
  assert.ok(text.includes('领取结果待核对') && text.includes('模块没有回应'), text);
  assert.ok(!text.includes('没有领到'));
});

test('the new-packet footer has 取消 on the left and 发出红包 on the right; while issuing nothing closes the dialog and no second packet goes out; the delivered result is left by 关闭', async t => {
  const gate = deferred();
  const { page, log, dialog, choose, issue } = await packetForm(t, { 'packets.issue': msg => gate.promise.then(() => ({ packetId: 'p2', agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd, shares: msg.shares,
    remainingShares: msg.shares, status: 'active', expiresAt: Date.now() + msg.days * 86_400_000, code: 'coda-packet-v1:issued.sig' })) });
  choose(`native:${AGENT}`);
  await flush();
  assert.deepEqual(shownButtons(page, footActions(page, dialog)), ['取消', '发出红包']);
  assert.equal(headClose(page, dialog).textContent, '关闭', 'no longer 完成');
  await issue();
  assert.deepEqual(shownButtons(page, footActions(page, dialog)), ['取消', '正在签发…']);
  assert.equal(headClose(page, dialog).disabled, true);
  assert.equal(buttonIn(page, footActions(page, dialog), '取消').disabled, true);
  tryEveryClose(page, dialog);
  await issue();
  assert.equal(dialog.hidden, false, 'nothing closes it while issuing');
  assert.equal(sentOf(log, 'packets.issue').length, 1, 'no second packet');
  gate.resolve();
  await flush();
  assert.ok(dialog.textContent.includes('已发出'));
  assert.deepEqual(shownButtons(page, footActions(page, dialog)), [], 'the result has no form footer');
  headClose(page, dialog).fire('click');
  assert.equal(dialog.hidden, true);
});

test('a revoke in flight keeps the dialog open and is not sent twice; a refused revoke says 没有收回, one with no answer asks to check the reread list and is never told as not revoked', async t => {
  const packet = { packetId: 'p9', agentName: 'Claude', perShareMicroUsd: 500_000, shares: 2, remainingShares: 1, status: 'active', expiresAt: Date.now() + 86_400_000 };
  const gate = deferred();
  let answer = () => gate.promise;
  const { page, log } = await open(t, { answers: { 'packets.list': () => ({ packets: [packet] }), 'packets.revoke': () => answer() } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  const kebab = () => page.all(n => n.tag === 'button' && cls(n) === 'kebab', dialog)[0];
  const revoke = () => { kebab().fire('click'); page.all(n => n.tag === 'button' && n.attrs.role === 'menuitem' && n.textContent.startsWith('收回'), dialog)[0]?.fire('click'); };
  revoke();
  await flush();
  assert.equal(headClose(page, dialog).disabled, true);
  tryEveryClose(page, dialog);
  revoke();
  await flush();
  assert.equal(dialog.hidden, false, 'nothing closes it while revoking');
  assert.equal(sentOf(log, 'packets.revoke').length, 1, 'one revoke in flight per packet');
  gate.reject(refused('Core 不在'));
  await flush();
  assert.ok(dialog.textContent.includes('没有收回：Core 不在'));
  assert.equal(headClose(page, dialog).disabled, false);
  answer = () => { throw new Error('模块没有回应'); };
  revoke();
  await flush();
  const text = dialog.textContent;
  assert.ok(text.includes('收回结果待确认：没有收到明确答复，可能已经收回') && text.includes('模块没有回应'), text);
  assert.ok(!text.includes('没有收回：'), 'never told as not revoked');
  assert.deepEqual(sentOf(log, 'packets.revoke').map(s => s.msg.packet), ['p9', 'p9'], 'the same packet id every time');
});

test('a write-off with no answer is to be checked, not 没落账; it is dropped once the reread list has no pending round left', async t => {
  const round = { packetId: 'p7', grantId: 'g7', providerId: 'rt', executionId: 'e7', updatedAt: Date.now() - 60_000 };
  const packet = { packetId: 'p7', agentName: 'Claude', perShareMicroUsd: 500_000, shares: 1, remainingShares: 0, status: 'exhausted', expiresAt: Date.now() + 86_400_000, unresolved: [round] };
  const { page } = await open(t, { answers: { 'packets.list': () => ({ packets: [packet] }), 'packets.writeOff': () => { throw new Error('模块没有回应'); } } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  const writeOff = () => { page.all(n => n.tag === 'button' && cls(n) === 'kebab', dialog)[0].fire('click'); page.all(n => n.tag === 'button' && n.attrs.role === 'menuitem' && n.textContent.startsWith('人工核销'), dialog)[0].fire('click'); };
  writeOff();
  await flush();
  assert.ok(dialog.textContent.includes('核销结果待确认：没有收到明确答复，可能已经记下'));
  packet.unresolved = [];
  page.all(n => n.tag === 'button' && n.attrs.role === 'tab' && n.textContent === '已发记录', dialog)[0].fire('click');
  await flush();
  assert.ok(!dialog.textContent.includes('核销结果待确认'), 'the list says the round is settled');
});

// ---- 定向复现：收回、核销未决的锁与有效回读；领取未决后同身份重试被拒 ----
const menuItems = (page, dialog) => page.all(n => n.tag === 'button' && n.attrs.role === 'menuitem', dialog);
// 看完菜单就按 Escape 收起（只收菜单，不收弹层），下次点行尾按钮是重新打开。
const shutMenu = page => items => { page.dispatch('keydown', { key: 'Escape' }); return items; };
test('a revoke with no answer locks that packet until a list read issued after it lands: a menu redraw or a late older snapshot does not unlock it, a failed reread keeps the note and a read-only 核对结果, and other packets stay usable', async t => {
  const p9 = { packetId: 'p9', agentName: 'Claude', perShareMicroUsd: 500_000, shares: 2, remainingShares: 1, status: 'active', expiresAt: Date.now() + 86_400_000 };
  const p8 = { ...p9, packetId: 'p8', agentName: 'Codex' };
  const reads = [];
  let gated = false;
  const { page, log } = await open(t, { answers: {
    'packets.list': () => { if (!gated) return { packets: [p9, p8] }; const one = deferred(); reads.push(one); return one.promise; },
    'packets.revoke': () => { throw new Error('模块没有回应'); } } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page), shut = shutMenu(page);
  const rowOf = name => page.all(n => n.tag === 'li' && cls(n).startsWith('g-row') && n.textContent.includes(name), dialog)[0];
  const itemsOf = name => { page.all(n => n.tag === 'button' && cls(n) === 'kebab', rowOf(name))[0].fire('click'); return shut(menuItems(page, dialog).map(n => n.textContent)); };
  const pick = (name, label) => { page.all(n => n.tag === 'button' && cls(n) === 'kebab', rowOf(name))[0].fire('click'); menuItems(page, dialog).find(n => n.textContent.startsWith(label))?.fire('click'); };
  gated = true;
  page.all(n => n.tag === 'button' && n.attrs.role === 'tab' && n.textContent === '已发记录', dialog)[0].fire('click');
  await flush();
  pick('Claude', '收回');
  await flush();
  assert.equal(reads.length, 2, 'the older read and the read-back are both pending');
  assert.ok(dialog.textContent.includes('收回结果待确认'));
  assert.ok(!itemsOf('Claude').some(label => label.startsWith('收回')), 'locked: no 收回 on a menu redraw');
  reads[0].resolve({ packets: [p9, p8] });
  await flush();
  assert.ok(!itemsOf('Claude').some(label => label.startsWith('收回')), 'a late older snapshot does not unlock it');
  pick('Claude', '收回');
  await flush();
  assert.equal(sentOf(log, 'packets.revoke').length, 1, 'nothing sent again while locked');
  assert.ok(itemsOf('Codex').some(label => label.startsWith('收回')), 'the other packet is not locked');
  reads[1].reject(new Error('读超时'));
  await flush();
  assert.ok(dialog.textContent.includes('读不到发过的红包：读超时') && dialog.textContent.includes('收回结果待确认'), 'a failed reread keeps the note');
  assert.ok(itemsOf('Claude').some(label => label.startsWith('核对结果')) && !itemsOf('Claude').some(label => label.startsWith('收回')), 'and a read-only check');
  gated = false;
  pick('Claude', '核对结果');
  await flush();
  assert.equal(sentOf(log, 'packets.revoke').length, 1, 'checking writes nothing');
  assert.ok(itemsOf('Claude').some(label => label.startsWith('收回')), 'a read-back that landed unlocks it');
  pick('Claude', '收回');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.revoke').map(s => s.msg.packet), ['p9', 'p9'], 'and the retry is the same idempotent revoke');
});

test('a write-off with no answer locks its packet the same way until a later read lands', async t => {
  const round = { packetId: 'p7', grantId: 'g7', providerId: 'rt', executionId: 'e7', updatedAt: Date.now() - 60_000 };
  const packet = { packetId: 'p7', agentName: 'Claude', perShareMicroUsd: 500_000, shares: 1, remainingShares: 0, status: 'exhausted', expiresAt: Date.now() + 86_400_000, unresolved: [round] };
  const reads = [];
  let gated = false;
  const { page, log } = await open(t, { answers: {
    'packets.list': () => { if (!gated) return { packets: [packet] }; const one = deferred(); reads.push(one); return one.promise; },
    'packets.writeOff': () => { throw new Error('模块没有回应'); } } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page), shut = shutMenu(page);
  const items = () => { page.all(n => n.tag === 'button' && cls(n) === 'kebab', dialog)[0].fire('click'); return shut(menuItems(page, dialog).map(n => n.textContent)); };
  gated = true;
  page.all(n => n.tag === 'button' && cls(n) === 'kebab', dialog)[0].fire('click');
  menuItems(page, dialog).find(n => n.textContent.startsWith('人工核销')).fire('click');
  await flush();
  assert.ok(dialog.textContent.includes('核销结果待确认'));
  assert.ok(!items().some(label => label.startsWith('人工核销') || label.startsWith('收回')), 'no write-off nor revoke until the read-back lands');
  reads[0].resolve({ packets: [packet] });
  await flush();
  assert.ok(items().some(label => label.startsWith('人工核销')), 'unlocked by the read-back');
  assert.equal(sentOf(log, 'packets.writeOff').length, 1);
});

function assertClaimRetry(page, dialog) {
  assert.equal(dialog.hidden, false);
  const text = page.all(n => n.tag === 'p' && !n.hidden, dialog).map(n => n.textContent).join(' ');
  assert.match(text, /领取结果待核对.*上次是否领到仍不确定/);
  assert.match(text, /尚未领取且红包仍可领.*会领取并扣掉一份/);
  assert.match(text, /已领取.*取回原来那份.*不会重复扣份/);
  assert.doesNotMatch(text, /只按同一身份向发放方核对|重试或查询/);
  assert.deepEqual(shownButtons(page, footActions(page, dialog)), ['取消', '按原身份重试领取']);
}

for (const arrived of [false, true]) {
  test(`manual claim retry after ${arrived ? 'a lost receipt' : 'a lost request'} explains both outcomes and uses the original identity`, async t => {
    const { page, log } = await open(t, { args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
      answers: { 'packets.claim': () => {
        if (sentOf(log, 'packets.claim').length === 1) throw new Error('模块没有回应');
        return { packetId: 'p1', grant: 'g1', created: !arrived, status: 'active' };
      } } });
    const dialog = claimDialog(page);
    buttonIn(page, dialog, '领取').fire('click');
    await flush();
    const claims = () => sentOf(log, 'packets.claim').map(s => [s.machine, s.msg.code, s.msg.expectedRoot]);
    assert.deepEqual(claims(), [['a', CODE, ME]], '未点击前不重发');
    assert.deepEqual(log.completed, []);
    assertClaimRetry(page, dialog);
    buttonIn(page, dialog, '按原身份重试领取').fire('click');
    await flush();
    assert.deepEqual(claims(), [['a', CODE, ME], ['a', CODE, ME]]);
    assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'claimed' }]);
    assert.match(dialog.textContent, /已领到/);
    assert.doesNotMatch(dialog.textContent, /待核对|重试领取/);
  });
}

test('a local send failure on retry leaves the earlier claim uncertain and locked without blaming the issuer', async t => {
  const { page, log } = await open(t, { machines: [A, B], authors: { b: OTHER }, args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } },
    answers: { 'packets.claim': () => { throw new Error('模块没有回应'); } } });
  const dialog = claimDialog(page);
  radiosIn(page, dialog)[0].fire('change');
  await flush();
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  const send = t.mock.method(window.coda, 'postMessage', async () => { throw new Error('本机离线'); });
  buttonIn(page, dialog, '按原身份重试领取').fire('click');
  await flush();
  assert.equal(send.mock.callCount(), 1);
  assert.equal(send.mock.calls[0].arguments[0].expectedRoot, ME);
  assert.doesNotMatch(dialog.textContent, /发放方拒绝|没有领到/);
  assert.match(dialog.textContent, /本次未能领取.*发送失败：本机离线/);
  assertClaimRetry(page, dialog);
  assert.deepEqual(radiosIn(page, dialog).map(n => 'disabled' in n.attrs), [false, true], '仍锁在身份 A');
  assert.deepEqual(log.completed, []);
});

// ---- 未决收回、核销：读失败留着上次的列表、关开同一页仍锁、有效回读后提示与操作一致、核销按原轮次 ----
const sentPacket = (over = {}) => ({ packetId: 'p9', agentName: 'Claude', perShareMicroUsd: 500_000, shares: 2, remainingShares: 1, status: 'active', expiresAt: Date.now() + 86_400_000,
  code: 'coda-packet-v1:p9.sig', ...over });
function sentList(page, dialog) {
  const shut = shutMenu(page);
  const rowOf = name => page.all(n => n.tag === 'li' && cls(n).startsWith('g-row') && n.textContent.includes(name), dialog)[0];
  const open = name => page.all(n => n.tag === 'button' && cls(n) === 'kebab', rowOf(name))[0].fire('click');
  return {
    rowOf,
    items: name => { open(name); return shut(menuItems(page, dialog).map(n => n.textContent)); },
    pick: (name, label) => { open(name); menuItems(page, dialog).find(n => n.textContent.startsWith(label)).fire('click'); },
  };
}

test('a reread that fails after a revoke with no answer keeps the last list of that holder and says the read failed: only the pending packet is held, another packet can still be revoked', async t => {
  let fail = false;
  const { page, log } = await open(t, { answers: {
    'packets.list': () => { if (fail) throw new Error('读超时'); return { packets: [sentPacket(), sentPacket({ packetId: 'p8', agentName: 'Codex', code: 'coda-packet-v1:p8.sig' })] }; },
    'packets.revoke': msg => { if (msg.packet === 'p9') throw new Error('模块没有回应'); return {}; } } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page), list = sentList(page, dialog);
  fail = true;
  list.pick('Claude', '收回');
  await flush();
  assert.ok(dialog.textContent.includes('读不到发过的红包：读超时'), 'the failed read is said');
  assert.ok(list.rowOf('Codex'), 'the last list of this holder stays');
  assert.ok(list.rowOf('Claude').textContent.includes('收回结果待确认') && list.rowOf('Claude').textContent.includes('点「核对结果」重读'));
  assert.deepEqual(list.items('Claude'), ['核对结果只重读列表，不再收回或核销'], 'only the read-only check: no share code either');
  assert.ok(list.items('Codex').some(label => label.startsWith('收回')), 'the other packet is not held');
  list.pick('Codex', '收回');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.revoke').map(s => s.msg.packet), ['p9', 'p8']);
});

test('closed and opened again on the same page, a packet whose revoke had no answer is still held on that holder until a read lands: a failed read keeps 核对结果 with no share code kept; another holder is not held; the read that lands lets it be revoked again', async t => {
  let failA = false;
  const { page, log } = await open(t, { machines: [A, B], answers: {
    'packets.list': (msg, machine) => { if (machine === 'a' && failA) throw new Error('读超时'); return { packets: [sentPacket()] }; },
    'packets.revoke': () => { throw new Error('模块没有回应'); } } });
  const packetButton = index => page.all(n => n.tag === 'button' && n.textContent === '发红包')[index];
  packetButton(0).fire('click');
  await flush();
  const dialog = packetsDialog(page), list = sentList(page, dialog);
  failA = true;
  list.pick('Claude', '收回');
  await flush();
  headClose(page, dialog).fire('click');
  assert.equal(dialog.hidden, true);
  packetButton(0).fire('click');
  await flush();
  assert.ok(dialog.textContent.includes('读不到发过的红包：读超时'));
  const row = list.rowOf('Claude');
  assert.ok(row.textContent.includes('收回结果待确认') && row.textContent.includes('模块没有回应'), 'the pending note is kept after reopening');
  assert.deepEqual(list.items('Claude'), ['核对结果只重读列表，不再收回或核销'], 'only the read-only check; no share code was kept');
  headClose(page, dialog).fire('click');
  packetButton(1).fire('click');
  await flush();
  assert.ok(!dialog.textContent.includes('收回结果待确认'), 'the other holder is not mixed in');
  assert.ok(list.items('Claude').some(label => label.startsWith('收回')));
  headClose(page, dialog).fire('click');
  failA = false;
  packetButton(0).fire('click');
  await flush();
  const text = list.rowOf('Claude').textContent;
  assert.ok(!text.includes('正在重读') && !text.includes('不能再收回') && text.includes('还没收回完'), text);
  assert.ok(list.items('Claude').some(label => label.startsWith('收回')), 'the landed read lets it be revoked again');
  assert.equal(sentOf(log, 'packets.revoke').length, 1);
});

test('after the reread lands the note and the actions agree: a revoke still not done is said so with no 正在重读 nor a ban, and nothing says it was revoked', async t => {
  const { page } = await open(t, { answers: { 'packets.list': () => ({ packets: [sentPacket()] }), 'packets.revoke': () => { throw new Error('模块没有回应'); } } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page), list = sentList(page, dialog);
  list.pick('Claude', '收回');
  await flush();
  const text = list.rowOf('Claude').textContent;
  assert.ok(text.includes('收回结果待确认') && text.includes('还没收回完') && !text.includes('正在重读') && !text.includes('不能再收回') && !text.includes('已收回'), text);
  assert.ok(list.items('Claude').some(label => label.startsWith('收回')));
});

test('a write-off with no answer is judged by its own round: the reread with only another round pending drops the note and keeps that other round to write off; with its own round still pending it says so and lets it be written off again', async t => {
  const r1 = { packetId: 'p7', grantId: 'g7', providerId: 'rt', executionId: 'e1', updatedAt: Date.now() - 120_000 };
  const r2 = { ...r1, grantId: 'g8', executionId: 'e2', updatedAt: Date.now() - 60_000 };
  let unresolved = [r1, r2];
  const packet = () => sentPacket({ packetId: 'p7', status: 'exhausted', remainingShares: 0, unresolved });
  const { page, log } = await open(t, { answers: { 'packets.list': () => ({ packets: [packet()] }), 'packets.writeOff': () => { throw new Error('模块没有回应'); } } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page), list = sentList(page, dialog);
  const writeOff = executionId => { page.all(n => n.tag === 'button' && cls(n) === 'kebab', list.rowOf('Claude'))[0].fire('click');
    menuItems(page, dialog).find(n => n.textContent.includes(`轮次 ${executionId}`)).fire('click'); };
  unresolved = [r1, r2];
  writeOff('e1');
  await flush();
  let text = list.rowOf('Claude').textContent;
  assert.ok(text.includes('核销结果待确认') && text.includes('这一轮仍待核算') && !text.includes('正在重读') && !text.includes('不能再核销'), text);
  assert.equal(list.items('Claude').filter(label => label.startsWith('人工核销')).length, 2, 'both rounds can be written off again');
  unresolved = [r2];
  writeOff('e1');
  await flush();
  text = list.rowOf('Claude').textContent;
  assert.ok(!text.includes('核销结果待确认') && text.includes('1 轮待核算'), 'its own round left the pending list: the note goes, the other round still waits');
  assert.equal(list.items('Claude').filter(label => label.startsWith('人工核销')).length, 1);
  assert.deepEqual(sentOf(log, 'packets.writeOff').map(s => s.msg.executionId), ['e1', 'e1']);
});

// ---- add:true 遇上领红包在途：排着，领取结果不被盖掉，关了领红包才弹一次 ----
for (const [label, ending] of [['claimed', gate => gate.resolve({ packetId: 'p1', grant: 'g1', created: true, status: 'active' })],
  ['refused', gate => gate.reject(refused('这个红包已经领完了'))]]) {
  test(`{ add: true } arriving while a claim is in flight waits (${label}): a redraw does not cover the claim's result, and closing the claim opens the add-friend dialog once`, async t => {
    const gate = deferred();
    const { page, log } = await open(t, { args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } }, answers: { 'packets.claim': () => gate.promise } });
    const claim = claimDialog(page), invite = scrims(page)[1];
    buttonIn(page, claim, '领取').fire('click');
    await flush();
    log.context({ args: { add: true } });
    await flush();
    assert.equal(invite.hidden, true, 'queued while claiming');
    ending(gate);
    await flush();
    // 目录推来一次变化，整页重画。
    log.watch({ type: 'MODIFIED', entry: { owner: 'a', spec: { author: ME }, status: { friends: [{ node: 'n1', author: ISSUER, bound: true }] } } });
    await flush();
    assert.equal(claim.hidden, false, 'the claim result stays');
    assert.equal(invite.hidden, true);
    assert.ok(claim.textContent.includes(label === 'claimed' ? '已领到' : '没有领到'), claim.textContent);
    log.context({ args: { add: true, tab: 'accept' } });
    assert.deepEqual([claim.hidden, invite.hidden], [false, true], 'a repeated entry keeps the original wait');
    headClose(page, claim).fire('click');
    await flush();
    assert.equal(invite.hidden, false, 'opened once the claim is closed');
    assert.equal(cls(buttonIn(page, invite, '接受邀请')), 'on');
    headClose(page, invite).fire('click');
    await flush();
    assert.equal(invite.hidden, true, 'and not again');
  });
}

for (const { label, busyAdds, afterTimeout, failures = [] } of [
  { label: 'repeat after timeout', busyAdds: 1, afterTimeout: true },
  { label: 'first after timeout', busyAdds: 0, afterTimeout: true },
  { label: 'three while claiming', busyAdds: 3 },
  { label: 'pending close', busyAdds: 1, failures: [new Error('拒收')] },
  { label: 'first after rejected close', busyAdds: 0, failures: [new Error('拒收')] },
  { label: 'empty receipt errors', busyAdds: 0, afterTimeout: true, failures: [new Error(), new Error()] },
]) {
  test(`add:true waits for unresolved claim: ${label}`, async t => {
    const timers = stubTimers(t), receipts = Array.from({ length: failures.length + 1 }, () => deferred());
    const { page, log } = await open(t, {
      machines: [A, B], authors: { b: OTHER }, args: { claimPacket: { requestId: REQUEST, code: CODE } },
      answers: { 'packets.claim': () => deferred().promise },
      complete: () => receipts[log.completed.length - 1].promise,
    });
    const claim = claimDialog(page), invite = scrims(page)[1];
    const add = tab => log.context({ args: { add: true, tab } });
    radiosIn(page, claim)[0].fire('change');
    await flush();
    buttonIn(page, claim, '领取').click();
    await flush();
    const rid = sentOf(log, 'packets.claim')[0].msg.rid;
    const check = (visible, attempts) => {
      assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.machine), ['a', 'a']);
      assert.deepEqual(sentOf(log, 'packets.claim').map(({ machine, msg }) => [machine, msg.expectedRoot, msg.code, msg.rid]), [['a', ME, CODE, rid]]);
      assert.deepEqual(log.calls, [], 'no accept or handshake');
      assert.deepEqual(log.completed, Array(attempts).fill({ requestId: REQUEST, outcome: 'cancelled' }));
      assert.deepEqual([!claim.hidden, !invite.hidden], [visible === claim, visible === invite]);
    };
    for (let i = 0; i < busyAdds; i++) {
      add(i === busyAdds - 1 && !afterTimeout ? 'accept' : 'invite');
      check(claim, 0);
      assert.ok(headClose(page, claim).disabled);
    }
    timers.fire(30_000);
    await flush();
    check(claim, 0);
    if (afterTimeout) add('accept');
    redrawPackets(log);
    await flush();
    check(claim, 0);
    assert.match(claim.textContent, /模块没有回应.*领取结果待核对/);
    assert.deepEqual(radiosIn(page, claim).map(n => ['checked' in n.attrs, 'disabled' in n.attrs]), [[true, false], [false, true]]);
    assert.equal(buttonIn(page, claim, '按原身份重试领取').attrs.disabled, undefined);

    headClose(page, claim).click();
    await flush();
    check(null, 1);
    for (const [i, error] of failures.entries()) {
      if (busyAdds || afterTimeout) {
        add('invite');
        check(i ? claim : null, i + 1);
      }
      receipts[i].reject(error);
      await flush();
      check(claim, i + 1);
      const focus = buttonIn(page, claim, '重试');
      focus.focus();
      add('accept');
      redrawPackets(log);
      await flush();
      check(claim, i + 1);
      assert.ok(document.activeElement === focus && focus.isConnected);
      assert.match(claim.textContent, error.message ? /领取结果待核对.*尚未通知客户端.*拒收/ : /领取结果待核对.*尚未通知客户端.*回执发送失败/);
      assert.match(claim.textContent, /只补送客户端回执.*不会再次领取/);
      const main = page.root.children[0];
      if (i) {
        headClose(page, claim).click();
        await flush();
        check(invite, i + 1);
        assert.equal(cls(buttonIn(page, invite, '接受邀请')), 'on');
        await checkAddOnce(page, log);
        check(null, i + 1);
        assert.equal(main.inert, false);
        assert.match(main.textContent, /领取结果待核对.*尚未通知客户端.*回执发送失败/);
      }
      const retry = buttonIn(page, i ? main : claim, '重试');
      assert.ok(retry && !retry.disabled);
      retry.click();
      retry.click();
      add('accept');
      await flush();
      check(i ? invite : claim, i + 2);
    }
    receipts.at(-1).resolve();
    await flush();
    check(invite, receipts.length);
    assert.match(invite.textContent, /添加好友 · Studio/);
    assert.equal(cls(buttonIn(page, invite, '接受邀请')), 'on');
    await checkAddOnce(page, log);
    check(null, receipts.length);
    assert.doesNotMatch(page.root.children[0].textContent, /领取结果待核对/);
  });
}

test('dismissing a refused close leaves the receipt on the page and keeps the original claim lock', async t => {
  const timers = stubTimers(t), offline = [], receipts = [deferred(), deferred(), deferred()];
  const { page, log } = await open(t, {
    machines: [A, B], authors: { b: OTHER }, offline, args: { claimPacket: { requestId: REQUEST, code: CODE } },
    answers: { 'packets.claim': () => deferred().promise },
    complete: () => receipts[log.completed.length - 1].promise,
  });
  const main = page.root.children[0], claim = claimDialog(page), invite = scrims(page)[1];
  const check = attempts => {
    assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.machine), ['a', 'a']);
    assert.deepEqual(writes(log).map(s => [s.machine, s.msg.expectedRoot, s.msg.code]), [['a', ME, CODE]]);
    assert.deepEqual(log.completed, Array(attempts).fill(cancelled(REQUEST)));
  };
  radiosIn(page, claim)[0].fire('change');
  await flush();
  buttonIn(page, claim, '领取').click();
  await flush();
  timers.fire(30_000);
  await flush();
  headClose(page, claim).click();
  receipts[0].reject(new Error('拒收'));
  await flush();
  assert.equal(claim.hidden, false);
  assert.equal(main.inert, true);
  assert.match(claim.textContent, /领取结果待核对.*尚未通知客户端.*拒收/);
  const retry = buttonIn(page, claim, '重试');
  retry.focus();
  offline.push('b');
  await page.intervals[0]();
  assert.ok(document.activeElement === retry && retry.isConnected);
  check(1);

  page.dispatch('keydown', { key: 'Escape' });
  await flush();
  offline.pop();
  await page.intervals[0]();
  assert.deepEqual([claim.hidden, main.inert], [true, false]);
  assert.match(main.textContent, /领取结果待核对.*尚未通知客户端.*拒收.*只补送客户端回执/);
  check(1);
  buttonIn(page, main, '添加好友').click();
  await checkAddOnce(page, log);
  check(1);

  const resend = buttonIn(page, main, '重试');
  resend.click();
  resend.click();
  redrawPackets(log);
  assert.match(main.textContent, /正在补送/);
  check(2);
  receipts[1].reject(new Error('再次拒收'));
  await flush();
  assert.deepEqual([claim.hidden, main.inert], [true, false]);
  assert.match(main.textContent, /领取结果待核对.*尚未通知客户端.*再次拒收/);
  check(2);
  log.context({ args: { add: true, tab: 'accept' } });
  assert.equal(cls(buttonIn(page, invite, '接受邀请')), 'on');
  await checkAddOnce(page, log);
  check(2);

  buttonIn(page, main, '重试').click();
  receipts[2].resolve();
  await flush();
  assert.deepEqual([claim.hidden, main.inert], [true, false]);
  assert.doesNotMatch(main.textContent, /领取结果待核对|正在补送/);
  assert.equal(buttonIn(page, main, '重试'), undefined);
  check(3);
  log.context({ args: { claimPacket: { requestId: 'req-2', code: CODE } } });
  await flush();
  assertClaimRetry(page, claim);
  assert.deepEqual(radiosIn(page, claim).map(n => 'disabled' in n.attrs), [false, true]);
  assert.equal(writes(log).length, 1);
});

test('add:true waits for explicit exit without a claim receipt API and leaves retry available', async t => {
  const { page, log } = await open(t, { noReceipt: true, args: { claimPacket: { requestId: REQUEST, code: CODE } },
    answers: { 'packets.claim': () => { throw new Error('模块没有回应'); } } });
  const claim = claimDialog(page), invite = scrims(page)[1];
  buttonIn(page, claim, '领取').click();
  await flush();
  log.context({ args: { add: true } });
  assert.equal(invite.hidden, true);
  assert.match(claim.textContent, /领取结果待核对/);
  headClose(page, claim).click();
  await flush();
  assert.deepEqual([claim.hidden, invite.hidden], [true, false]);
  headClose(page, invite).click();
  await flush();
  assert.deepEqual([claim.hidden, invite.hidden], [false, true]);
  assert.match(claim.textContent, /尚未通知客户端.*请升级客户端/);
  buttonIn(page, claim, '重试').click();
  await flush();
  assert.deepEqual([claim.hidden, invite.hidden], [false, true]);
  assert.match(claim.textContent, /尚未通知客户端.*请升级客户端/);
  assert.ok(buttonIn(page, claim, '重试'));
  assert.deepEqual(log.completed, []);
  assert.deepEqual(writes(log).map(s => [s.machine, s.msg.expectedRoot]), [['a', ME]]);
  assert.deepEqual(log.calls, []);
  await dismissWithoutReceipt(page, log, /领取结果待核对.*请升级客户端/, 1);
});

const cancelled = requestId => ({ requestId, outcome: 'cancelled' });
async function reopenPending(t, { mixed = false, complete, code = CODE, timers } = {}) {
  const preview = deferred();
  let next = PREVIEW;
  const { page, log } = await open(t, {
    machines: mixed ? [A, B] : [A], authors: { b: OTHER }, complete,
    args: { claimPacket: { requestId: REQUEST, code: CODE } },
    answers: {
      'packets.claim': timers ? () => deferred().promise : () => { throw new Error('模块没有回应'); },
      'packets.preview': () => next,
    },
  });
  const claim = claimDialog(page), invite = scrims(page)[1];
  if (mixed) {
    radiosIn(page, claim)[0].fire('change');
    await flush();
  }
  buttonIn(page, claim, '领取').click();
  await flush();
  if (timers) {
    timers.fire(30_000);
    await flush();
  }
  assertClaimRetry(page, claim);
  headClose(page, claim).click();
  await flush();
  assert.deepEqual(log.completed, [cancelled(REQUEST)]);
  next = preview.promise;
  log.context({ args: { claimPacket: { requestId: 'req-2', code } } });
  await flush();
  assert.match(claim.textContent, /正在核对红包/);
  next = PREVIEW;
  return { page, log, claim, invite, preview };
}

for (const state of ['failed', 'in flight', 'missing receipt API']) {
  test(`reopened unverified packet: ${state} keeps the close receipt neutral`, async t => {
    const resend = deferred();
    const { page, log, claim, preview } = await reopenPending(t, {
      mixed: true, timers: stubTimers(t), complete({ requestId }) {
        if (requestId === REQUEST) return;
        if (log.completed.length === 2) throw new Error('拒收');
        return resend.promise;
      },
    });
    const main = page.root.children[0], missing = state === 'missing receipt API';
    const check = () => {
      assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.msg.code), [CODE, CODE, CODE]);
      assert.deepEqual(writes(log).map(s => [s.machine, s.msg.expectedRoot]), [['a', ME]]);
    };
    const neutral = (node, syncing = false) => {
      assert.match(node.textContent, /本次领取页面已关闭.*上次如有未确认的领取.*原身份核对/);
      assert.doesNotMatch(node.textContent, /已取消领取|已领到|没有领到|领取结果待核对|重试领取/);
      if (syncing) assert.match(node.textContent, /正在补送/);
      else assert.match(node.textContent, missing ? /请升级客户端.*只补送客户端回执/ : /拒收.*只补送客户端回执/);
    };
    if (missing) delete window.coda.completePacketClaim;
    if (state === 'failed') {
      preview.reject(new Error('预览失败'));
      await flush();
      assert.match(claim.textContent, /预览失败/);
    }
    headClose(page, claim).click();
    await flush();
    const receipts = missing ? [cancelled(REQUEST)] : [cancelled(REQUEST), cancelled('req-2')];
    check();
    assert.deepEqual(log.completed, receipts);
    assert.equal(claim.hidden, false);
    neutral(claim);
    headClose(page, claim).click();
    log.context({ args: { claimPacket: { requestId: 'req-3', code: CODE } } });
    if (state === 'in flight') preview.resolve(PREVIEW);
    redrawPackets(log);
    await flush();
    assert.deepEqual([claim.hidden, main.inert], [true, false]);
    neutral(main);
    check();
    assert.deepEqual(log.completed, receipts);
    const retry = buttonIn(page, main, '重试');
    retry.click();
    retry.click();
    neutral(main, !missing);
    check();
    if (missing) {
      preview.resolve(PREVIEW);
      await flush();
      neutral(main);
      check();
      assert.deepEqual(log.completed, receipts);
      return;
    }
    assert.deepEqual(log.completed, [...receipts, cancelled('req-2')]);
    resend.resolve();
    await flush();
    assertClaimRetry(page, claim);
    assert.deepEqual(radiosIn(page, claim).map(n => 'disabled' in n.attrs), [false, true]);
    assert.equal(sentOf(log, 'packets.preview').length, 4);
    assert.equal(writes(log).length, 1);
  });
}

for (const same of [true, false]) {
  test(`verified preview with a pending lock reports ${same ? 'the same packet as unresolved' : 'another packet as cancelled'}`, async t => {
    const { page, log, claim, preview } = await reopenPending(t, {
      code: same ? CODE : 'another.sig', complete({ requestId }) { if (requestId === 'req-2') throw new Error('拒收'); },
    });
    preview.resolve(same ? PREVIEW : { ...PREVIEW, packetId: 'p2' });
    await flush();
    headClose(page, claim).click();
    await flush();
    const checkResult = node => {
      assert.match(node.textContent, same ? /领取结果待核对.*拒收/ : /已取消领取.*拒收/);
      assert.doesNotMatch(node.textContent, same ? /上次如有|已取消领取/ : /上次如有|领取结果待核对/);
    };
    checkResult(claim);
    headClose(page, claim).click();
    await flush();
    checkResult(page.root.children[0]);
    assert.deepEqual(log.completed, [cancelled(REQUEST), cancelled('req-2')]);
    assert.equal(sentOf(log, 'packets.preview').length, 2);
    assert.equal(writes(log).length, 1);
  });
}

test('failed preview with no pending locks still reports cancellation', async t => {
  const { page, log } = await open(t, { noReceipt: true, args: { claimPacket: { requestId: REQUEST, code: CODE } },
    answers: { 'packets.preview': () => { throw new Error('预览失败'); } } });
  const claim = claimDialog(page);
  headClose(page, claim).click();
  await flush();
  assert.match(claim.textContent, /已取消领取.*请升级客户端/);
  await dismissWithoutReceipt(page, log, /已取消领取.*请升级客户端/, 0);
});

test('reopened preview waits through repeated add:true until explicit exit and receipt', async t => {
  const close = deferred();
  const { page, log, claim, invite, preview } = await reopenPending(t, {
    mixed: true, complete: ({ requestId }) => requestId === 'req-2' ? close.promise : undefined,
  });
  const focus = headClose(page, claim);
  focus.focus();
  for (const tab of ['invite', 'accept']) {
    log.context({ args: { add: true, tab } });
    redrawPackets(log);
    await flush();
    assert.deepEqual(log.completed, [cancelled(REQUEST)]);
    assert.deepEqual([claim.hidden, invite.hidden], [false, true]);
    assert.ok(document.activeElement === focus);
  }
  preview.resolve(PREVIEW);
  await flush();
  assert.deepEqual(radiosIn(page, claim).map(n => 'disabled' in n.attrs), [false, true]);
  radiosIn(page, claim)[0].fire('change');
  await flush();
  assertClaimRetry(page, claim);
  assert.equal(buttonIn(page, claim, '按原身份重试领取').attrs.disabled, undefined);
  assert.deepEqual(log.completed, [cancelled(REQUEST)]);
  headClose(page, claim).click();
  await flush();
  assert.deepEqual(log.completed, [cancelled(REQUEST), cancelled('req-2')]);
  assert.deepEqual([claim.hidden, invite.hidden], [true, true]);
  close.resolve();
  await flush();
  assert.equal(cls(buttonIn(page, invite, '接受邀请')), 'on');
  await checkAddOnce(page, log);
  assert.deepEqual(log.completed, [cancelled(REQUEST), cancelled('req-2')]);
  assert.deepEqual(writes(log).map(s => [s.machine, s.msg.expectedRoot]), [['a', ME]]);
});

for (const result of ['another packet', 'failure', 'timeout', 'invalid target']) {
  test(`reopened preview releases queued add:true on ${result} and keeps the old lock`, async t => {
    const timers = stubTimers(t);
    const { page, log, claim, invite, preview } = await reopenPending(t);
    log.context({ args: { add: true } });
    assert.equal(invite.hidden, true);
    if (result === 'another packet') preview.resolve({ ...PREVIEW, packetId: 'p2' });
    if (result === 'failure') preview.reject(new Error('预览失败'));
    if (result === 'timeout') timers.fire(15_000);
    if (result === 'invalid target') log.watch({ type: 'MODIFIED', entry: { owner: 'a', spec: { author: OTHER }, status: { friends: [] } } });
    await checkAddOnce(page, log);
    assert.deepEqual(log.completed, [cancelled(REQUEST), cancelled('req-2')]);
    log.context({ args: { claimPacket: { requestId: 'req-3', code: CODE } } });
    await flush();
    if (result === 'timeout' || result === 'invalid target') {
      preview.resolve({ ...PREVIEW, packetId: 'p2' });
      await flush();
    }
    assertClaimRetry(page, claim);
    assert.equal(writes(log).length, 1);
  });
}

test('reopened preview lets the user close before verification and waits for the receipt', async t => {
  stubTimers(t);
  const close = deferred();
  const { page, log, claim, invite, preview } = await reopenPending(t, {
    complete: ({ requestId }) => requestId === 'req-2' ? close.promise : undefined,
  });
  log.context({ args: { add: true } });
  assert.deepEqual(log.completed, [cancelled(REQUEST)]);
  headClose(page, claim).click();
  await flush();
  assert.deepEqual([claim.hidden, invite.hidden], [true, true]);
  assert.deepEqual(log.completed, [cancelled(REQUEST), cancelled('req-2')]);
  close.resolve();
  await checkAddOnce(page, log);
  log.context({ args: { claimPacket: { requestId: 'req-3', code: CODE } } });
  await flush();
  preview.resolve({ ...PREVIEW, packetId: 'p2' });
  await flush();
  assertClaimRetry(page, claim);
  assert.equal(writes(log).length, 1);
});

test('reopened preview releases queued add:true when no targets remain', async t => {
  stubTimers(t);
  const { page, log, invite } = await reopenPending(t, { mixed: true });
  log.context({ args: { add: true } });
  assert.equal(invite.hidden, true);
  for (const owner of ['a', 'b']) log.watch({ type: 'MODIFIED', entry: { owner, spec: {}, status: { friends: [] } } });
  await checkAddOnce(page, log);
  assert.deepEqual(log.completed, [cancelled(REQUEST), cancelled('req-2')]);
  assert.equal(writes(log).length, 1);
});

test('reopened preview failure without add:true allows read-only retry', async t => {
  const { page, log, claim, preview } = await reopenPending(t);
  preview.reject(new Error('预览失败'));
  await flush();
  buttonIn(page, claim, '重新预览').click();
  await flush();
  assertClaimRetry(page, claim);
  assert.deepEqual(log.completed, [cancelled(REQUEST)]);
  assert.equal(writes(log).length, 1);
});

test('first pending preview without locks yields immediately to add:true', async t => {
  const preview = deferred();
  const { page, log } = await open(t, { args: { claimPacket: { requestId: REQUEST, code: CODE } },
    answers: { 'packets.preview': () => preview.promise } });
  log.context({ args: { add: true } });
  assert.equal(claimDialog(page).hidden, true);
  preview.resolve(PREVIEW);
  await checkAddOnce(page, log);
  assert.deepEqual(log.completed, [cancelled(REQUEST)]);
  assert.deepEqual(writes(log), []);
});

test('add:true replaces an unsubmitted claim preview immediately', async t => {
  const { page, log } = await open(t, { args: { claimPacket: { requestId: REQUEST, code: CODE } } });
  log.context({ args: { add: true } });
  assert.equal(claimDialog(page).hidden, true);
  assert.equal(scrims(page)[1].hidden, false);
  await checkAddOnce(page, log);
  assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'cancelled' }]);
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.machine), ['a']);
  assert.deepEqual(writes(log), []);
});

// ---- 关掉的弹层的读晚到不了结核对；跨关闭只留白名单字段 ----
test('a reread from the closed dialog landing after reopening neither settles the check nor unlocks it: the reopened dialog\'s own read failing still offers 核对结果, and its own read that lands unlocks', async t => {
  const reads = [];
  let gated = false;
  const { page, log } = await open(t, { answers: {
    'packets.list': () => { if (!gated) return { packets: [sentPacket()] }; const one = deferred(); reads.push(one); return one.promise; },
    'packets.revoke': () => { throw new Error('模块没有回应'); } } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page), list = sentList(page, dialog);
  gated = true;
  list.pick('Claude', '收回');
  await flush();
  headClose(page, dialog).fire('click');
  page.button('发红包').fire('click');
  await flush();
  assert.equal(reads.length, 2, 'the old read-back and the reopened read are both pending');
  reads[0].resolve({ packets: [sentPacket()] });
  await flush();
  reads[1].reject(new Error('读超时'));
  await flush();
  assert.ok(dialog.textContent.includes('读不到发过的红包：读超时'));
  assert.ok(list.rowOf('Claude').textContent.includes('收回结果待确认'), 'still to be checked');
  assert.deepEqual(list.items('Claude'), ['核对结果只重读列表，不再收回或核销']);
  gated = false;
  list.pick('Claude', '核对结果');
  await flush();
  assert.ok(list.items('Claude').some(label => label.startsWith('收回')), 'its own read that landed unlocks it');
  assert.equal(sentOf(log, 'packets.revoke').length, 1);
});

test('across closing only what the pending row needs is kept: the packet is not copied whole (no claimers, usage or code) and the write-off round is kept by its keys, not the round itself', async t => {
  const touched = { packet: 0, round: 0 };
  let closed = false;
  const fields = { packetId: 'p7', grantId: 'g7', providerId: 'rt', executionId: 'e1', updatedAt: Date.now() - 60_000, usageMicroUsd: 123, claimer: 'ed25519:x' };
  const round = new Proxy({ ...fields }, { get: (target, key) => { if (closed) touched.round++; return target[key]; } });
  const packet = new Proxy(sentPacket({ packetId: 'p7', status: 'exhausted', remainingShares: 0, unresolved: [round], claims: [{ claimer: 'ed25519:x', usedMicroUsd: 1 }] }),
    { ownKeys: target => { touched.packet++; return Reflect.ownKeys(target); } });
  let fail = false;
  const { page } = await open(t, { answers: {
    'packets.list': () => { if (fail) throw new Error('读超时'); return { packets: [closed ? sentPacket({ packetId: 'p7', status: 'exhausted', remainingShares: 0, unresolved: [{ ...fields }] }) : packet] }; },
    'packets.writeOff': () => { throw new Error('模块没有回应'); } } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page), list = sentList(page, dialog);
  fail = true;
  list.pick('Claude', '人工核销');
  await flush();
  assert.equal(touched.packet, 0, 'the packet is never copied whole');
  headClose(page, dialog).fire('click');
  closed = true;
  page.button('发红包').fire('click');
  await flush();
  assert.ok(list.rowOf('Claude').textContent.includes('核销结果待确认'), 'the pending row is kept by its name');
  fail = false;
  list.pick('Claude', '核对结果');
  await flush();
  assert.ok(list.rowOf('Claude').textContent.includes('这一轮仍待核算'), 'the round is still told apart by its keys');
  assert.equal(touched.round, 0, 'the round object itself was not kept');
});

// ---- 回执即时生效：收回成功、已停止新领、核销成功盖在旧列表上；更早的读晚到、读失败、旧菜单都揭不掉，有效回读才按实际状态给操作 ----
const qrs = (page, node) => page.all(n => n.tag === 'svg' && n.attrs.role === 'img', node);
const kebabOf = (page, row) => page.all(n => n.tag === 'button' && cls(n) === 'kebab', row)[0];
const FULL = ['复制分享码', '查看分享码与二维码', '收回已领的也一并停用'];
// 列表读在 ctl.gated 时挂起（reads 里按发出顺序可控回包），否则按 ctl.packets() 现答。
async function gatedSent(t, packets, answers) {
  const reads = [], ctl = { gated: false };
  const { page, log } = await open(t, { answers: { 'packets.list': () => {
    if (!ctl.gated) return { packets: packets() };
    const one = deferred(); reads.push(one); return one.promise;
  }, ...answers } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page), list = sentList(page, dialog);
  return { page, log, dialog, list, reads, ctl,
    // 打开菜单取下一项的节点（留作旧菜单、旧回调），再按 Escape 收起菜单。
    grab: (name, match) => {
      kebabOf(page, list.rowOf(name)).fire('click');
      const node = menuItems(page, dialog).find(n => match(n.textContent));
      page.dispatch('keydown', { key: 'Escape' });
      return node;
    },
    reread: () => page.all(n => n.tag === 'button' && n.attrs.role === 'tab' && n.textContent === '已发记录', dialog)[0].fire('click') };
}

test('a revoke the module confirms shows 已收回 at once: a late older read, a failed reread and the stale menu offer neither sharing nor revoking again; the shown code and QR fold; another packet keeps its whole menu', async t => {
  const p9 = sentPacket(), p8 = sentPacket({ packetId: 'p8', agentName: 'Codex', code: 'coda-packet-v1:p8.sig' });
  let done = false;
  const { page, log, dialog, list, reads, ctl, grab, reread } = await gatedSent(t, () => [done ? { ...p9, status: 'revoked' } : p9, p8],
    { 'packets.revoke': () => { done = true; return { ...p9, status: 'revoked', grants: [] }; } });
  list.pick('Claude', '查看分享码与二维码');
  await flush();
  assert.ok(dialog.textContent.includes('coda-packet-v1:p9.sig') && qrs(page, dialog).length === 1, 'the code is shown');
  const stale = ['复制分享码', '查看分享码与二维码', '收回'].map(label => grab('Claude', text => text.startsWith(label)));
  ctl.gated = true;
  reread();
  await flush();
  list.pick('Claude', '收回');
  await flush();
  assert.equal(reads.length, 2, 'an older read and the read-back are pending');
  const revoked = when => {
    const row = list.rowOf('Claude');
    assert.ok(row.textContent.includes('已收回') && !row.textContent.includes('可领'), `${when}: ${row.textContent}`);
    assert.equal(kebabOf(page, row), undefined, `${when}: no menu at all`);
    assert.ok(!dialog.textContent.includes('coda-packet-v1:p9.sig') && qrs(page, dialog).length === 0, `${when}: the code and QR are folded`);
  };
  revoked('at once');
  reads[0].resolve({ packets: [p9, p8] });
  await flush();
  revoked('after a late older read');
  reads[1].reject(new Error('读超时'));
  await flush();
  assert.ok(dialog.textContent.includes('读不到发过的红包：读超时'));
  revoked('after a failed reread');
  for (const node of stale) node.fire('click');
  await flush();
  revoked('after the stale menu');
  assert.equal(log.copied, undefined, 'the stale menu copied nothing');
  assert.equal(sentOf(log, 'packets.revoke').length, 1, 'and revoked nothing again');
  assert.deepEqual(list.items('Codex'), FULL, 'the other packet is untouched');
  ctl.gated = false;
  reread();
  await flush();
  revoked('after the read-back lands');
  assert.equal(sentOf(log, 'packets.revoke').length, 1);
});

test('a revoke that stopped new claims but left grants says 收回未完成 and keeps only 继续收回 at once and through a late older read, a failed reread and the stale menu; the shown code folds; the landed read-back keeps it until it is revoked', async t => {
  const p9 = sentPacket(), p8 = sentPacket({ packetId: 'p8', agentName: 'Codex', code: 'coda-packet-v1:p8.sig' });
  let status = 'active';
  let answer = () => { status = 'revoking'; throw Object.assign(new Error('已停止新领，但还有 1 份已领的没收回（Core 不在），可重试收回'), { effects: 'some' }); };
  const { page, log, dialog, list, reads, ctl, grab, reread } = await gatedSent(t, () => [{ ...p9, status }, p8], { 'packets.revoke': () => answer() });
  list.pick('Claude', '查看分享码与二维码');
  await flush();
  const stale = ['复制分享码', '查看分享码与二维码'].map(label => grab('Claude', text => text.startsWith(label)));
  ctl.gated = true;
  reread();
  await flush();
  list.pick('Claude', '收回');
  await flush();
  const stopped = when => {
    const text = list.rowOf('Claude').textContent;
    assert.ok(text.includes('收回未完成：已停止新领') && !text.includes('可领'), `${when}: ${text}`);
    assert.deepEqual(list.items('Claude'), ['继续收回还有已领的没收回完'], `${when}: only 继续收回`);
    assert.ok(!dialog.textContent.includes('coda-packet-v1:p9.sig') && qrs(page, dialog).length === 0, `${when}: the code and QR are folded`);
  };
  stopped('at once');
  reads[0].resolve({ packets: [p9, p8] });
  await flush();
  stopped('after a late older read');
  reads[1].reject(new Error('读超时'));
  await flush();
  stopped('after a failed reread');
  for (const node of stale) node.fire('click');
  await flush();
  stopped('after the stale menu');
  assert.equal(log.copied, undefined);
  assert.deepEqual(list.items('Codex'), FULL, 'the other packet is untouched');
  ctl.gated = false;
  reread();
  await flush();
  stopped('after the read-back lands');
  answer = () => { status = 'revoked'; return { ...p9, status: 'revoked', grants: [] }; };
  list.pick('Claude', '继续收回');
  await flush();
  assert.ok(list.rowOf('Claude').textContent.includes('已收回') && !kebabOf(page, list.rowOf('Claude')));
  assert.deepEqual(sentOf(log, 'packets.revoke').map(s => s.msg.packet), ['p9', 'p9']);
});

test('a revoke with no answer keeps only the read-only 核对结果, folds the shown code and lets no stale share item copy, even after a late older read; the read-back that lands gives back what the packet really allows; another packet keeps its whole menu', async t => {
  const p9 = sentPacket(), p8 = sentPacket({ packetId: 'p8', agentName: 'Codex', code: 'coda-packet-v1:p8.sig' });
  const { page, log, dialog, list, reads, ctl, grab, reread } = await gatedSent(t, () => [p9, p8], { 'packets.revoke': () => { throw new Error('模块没有回应'); } });
  list.pick('Claude', '查看分享码与二维码');
  await flush();
  const stale = ['复制分享码', '查看分享码与二维码'].map(label => grab('Claude', text => text.startsWith(label)));
  ctl.gated = true;
  reread();
  await flush();
  list.pick('Claude', '收回');
  await flush();
  const held = when => {
    assert.ok(list.rowOf('Claude').textContent.includes('收回结果待确认'), when);
    assert.deepEqual(list.items('Claude'), ['核对结果只重读列表，不再收回或核销'], `${when}: only the read-only check`);
    assert.ok(!dialog.textContent.includes('coda-packet-v1:p9.sig') && qrs(page, dialog).length === 0, `${when}: the code and QR are folded`);
  };
  held('at once');
  reads[0].resolve({ packets: [p9, p8] });
  await flush();
  held('after a late older read');
  for (const node of stale) node.fire('click');
  await flush();
  held('after the stale menu');
  assert.equal(log.copied, undefined);
  assert.deepEqual(list.items('Codex'), FULL, 'the other packet is untouched');
  reads[1].resolve({ packets: [p9, p8] });
  await flush();
  assert.ok(list.rowOf('Claude').textContent.includes('还没收回完'));
  assert.deepEqual(list.items('Claude'), FULL, 'the landed read-back shows it still claimable and gives its actions back');
  assert.equal(sentOf(log, 'packets.revoke').length, 1);
});

test('a write-off the module confirms closes its own round at once: a late older read, a failed reread and the stale item do not reopen it, the other round stays open, and another packet keeps its whole menu', async t => {
  const r1 = { packetId: 'p7', grantId: 'g7', providerId: 'rt', executionId: 'e1', updatedAt: Date.now() - 120_000 };
  const r2 = { ...r1, grantId: 'g8', executionId: 'e2', updatedAt: Date.now() - 60_000 };
  let unresolved = [r1, r2];
  const p7 = () => sentPacket({ packetId: 'p7', status: 'exhausted', remainingShares: 0, unresolved }), p8 = sentPacket({ packetId: 'p8', agentName: 'Codex', code: 'coda-packet-v1:p8.sig' });
  const { log, dialog, list, reads, ctl, grab, reread } = await gatedSent(t, () => [p7(), p8],
    { 'packets.writeOff': () => { unresolved = [r2]; return { grantId: 'g7', status: 'active', unresolvedCount: 0 }; } });
  const staleR1 = grab('Claude', text => text.includes('轮次 e1'));
  ctl.gated = true;
  reread();
  await flush();
  staleR1.fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.writeOff').map(s => s.msg.executionId), ['e1']);
  const menu = () => list.items('Claude').map(label => (label.startsWith('人工核销') ? `人工核销 ${/轮次 (\S+)/.exec(label)[1]}` : label));
  const closed = when => {
    assert.deepEqual(menu(), ['人工核销 e2', '收回已领的也一并停用'], `${when}: only the other round is open`);
    assert.ok(list.rowOf('Claude').textContent.includes('1 轮待核算'), when);
  };
  closed('at once');
  reads[0].resolve({ packets: [sentPacket({ packetId: 'p7', status: 'exhausted', remainingShares: 0, unresolved: [r1, r2] }), p8] });
  await flush();
  closed('after a late older read');
  reads[1].reject(new Error('读超时'));
  await flush();
  assert.ok(dialog.textContent.includes('读不到发过的红包：读超时'));
  closed('after a failed reread');
  staleR1.fire('click');
  await flush();
  assert.equal(sentOf(log, 'packets.writeOff').length, 1, 'the stale item writes nothing off again');
  assert.deepEqual(list.items('Codex'), FULL, 'the other packet is untouched');
  ctl.gated = false;
  reread();
  await flush();
  closed('after the read-back lands');
  assert.equal(sentOf(log, 'packets.writeOff').length, 1);
});

// ---- 当前有效状态管住旧界面：收回未完成不给核销；查看、复制与菜单共用同一可分享条件 ----
test('a packet with pending-audit rounds whose revoke stopped new claims keeps only 继续收回 while the reread is pending and after it fails: a stale write-off item sends nothing; another packet still writes off its own round', async t => {
  const r1 = { packetId: 'p7', grantId: 'g7', providerId: 'rt', executionId: 'e1', updatedAt: Date.now() - 120_000 };
  const r2 = { ...r1, grantId: 'g8', executionId: 'e2', updatedAt: Date.now() - 60_000 };
  const r3 = { packetId: 'p8', grantId: 'g9', providerId: 'rt', executionId: 'e3', updatedAt: Date.now() - 60_000 };
  let status = 'active';
  const p7 = () => sentPacket({ packetId: 'p7', status, unresolved: [r1, r2] }), p8 = sentPacket({ packetId: 'p8', agentName: 'Codex', code: 'coda-packet-v1:p8.sig', unresolved: [r3] });
  const { log, list, reads, ctl, grab, reread } = await gatedSent(t, () => [p7(), p8], {
    'packets.revoke': () => { status = 'revoking'; throw Object.assign(new Error('已停止新领，但还有 1 份已领的没收回（Core 不在），可重试收回'), { effects: 'some' }); },
    'packets.writeOff': () => ({ grantId: 'g9', status: 'active', unresolvedCount: 0 }) });
  const stale = grab('Claude', text => text.includes('轮次 e1'));
  ctl.gated = true;
  reread();
  await flush();
  list.pick('Claude', '收回');
  await flush();
  const menu = name => list.items(name).map(label => (label.startsWith('人工核销') ? `人工核销 ${/轮次 (\S+)/.exec(label)[1]}` : label));
  const stopped = when => {
    assert.ok(list.rowOf('Claude').textContent.includes('收回未完成'), when);
    assert.deepEqual(menu('Claude'), ['继续收回还有已领的没收回完'], `${when}: only 继续收回`);
    stale.fire('click');
    assert.equal(sentOf(log, 'packets.writeOff').length, 0, `${when}: the stale write-off sends nothing`);
  };
  stopped('while the reread is pending');
  reads[0].resolve({ packets: [sentPacket({ packetId: 'p7', unresolved: [r1, r2] }), p8] });
  await flush();
  stopped('after a late older read');
  reads[1].reject(new Error('读超时'));
  await flush();
  stopped('after the reread failed');
  assert.deepEqual(menu('Codex'), ['人工核销 e3', ...FULL], 'the other packet keeps its round and its whole menu');
  list.pick('Codex', '人工核销');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.writeOff').map(s => s.msg.executionId), ['e3'], 'and writes it off');
  assert.equal(reads.length, 3, 'the write-off rereads the list');
  reads[2].resolve({ packets: [p7(), p8] });
  await flush();
});

test('after a revoke with no answer, a landed reread showing the packet exhausted lets no stale 查看 or 复制 (menu or shown result) expand the code, draw the QR or copy', async t => {
  let status = 'active';
  const { page, log, dialog, list, grab } = await gatedSent(t, () => [sentPacket({ status })],
    { 'packets.revoke': () => { status = 'exhausted'; throw new Error('模块没有回应'); } });
  const stale = ['复制分享码', '查看分享码与二维码'].map(label => grab('Claude', text => text.startsWith(label)));
  list.pick('Claude', '查看分享码与二维码');
  await flush();
  const shownCopy = buttonIn(page, page.all(n => cls(n) === 'stack result', dialog)[0], '复制分享码');
  list.pick('Claude', '收回');
  await flush();
  const text = list.rowOf('Claude').textContent;
  assert.ok(text.includes('已领完') && text.includes('还没收回完') && !text.includes('不能再收回'), `the landed reread settled the check: ${text}`);
  assert.deepEqual(list.items('Claude'), ['收回已领的也一并停用'], 'the menu offers no share code');
  for (const node of [...stale, shownCopy]) node.fire('click');
  await flush();
  assert.equal(log.copied, undefined, 'nothing copied');
  assert.ok(!dialog.textContent.includes('coda-packet-v1:p9.sig') && qrs(page, dialog).length === 0, 'no code nor QR shown');
});

test('a packet just issued and not yet in the list is still delivered: its code, QR and copy work', async t => {
  const { page, log, dialog, choose, issue } = await packetForm(t, {});
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  const result = () => page.all(n => cls(n) === 'stack result', dialog)[0];
  assert.ok(result().textContent.includes('coda-packet-v1:issued.sig') && qrs(page, result()).length === 1);
  buttonIn(page, result(), '复制分享码').fire('click');
  await flush();
  assert.equal(log.copied, 'coda-packet-v1:issued.sig');
  assert.ok(result().textContent.includes('分享码已复制'));
});

// ---- 已展开的分享区与签发结果区跟着可分享条件走：有效回读确认领完就收起码、二维码与复制，留结果说明与退出 ----
const resultAreas = (page, node) => page.all(n => cls(n) === 'stack result', node);
const copyButtons = (page, node) => page.all(n => n.tag === 'button' && /复制/.test(n.textContent), node);
test('a shown share code folds once a landed reread says the packet is exhausted: no code, QR or copy button, the stale copies copy nothing, the result facts and 收起 stay; a failed reread folds nothing; another packet is untouched', async t => {
  let status = 'active';
  const p8 = sentPacket({ packetId: 'p8', agentName: 'Codex', code: 'coda-packet-v1:p8.sig' });
  const { page, log, dialog, list, reads, ctl, grab, reread } = await gatedSent(t, () => [sentPacket({ status }), p8], {});
  const staleMenu = grab('Claude', text => text.startsWith('复制分享码'));
  list.pick('Claude', '查看分享码与二维码');
  await flush();
  const area = () => resultAreas(page, dialog)[0];
  const shownCopy = copyButtons(page, area())[0];
  const live = when => assert.ok(area().textContent.includes('coda-packet-v1:p9.sig') && qrs(page, area()).length === 1 && copyButtons(page, area()).length === 1, when);
  live('shown');
  ctl.gated = true;
  reread();
  await flush();
  reads[0].reject(new Error('读超时'));
  await flush();
  live('a failed reread folds nothing');
  status = 'exhausted';
  ctl.gated = false;
  reread();
  await flush();
  const text = area().textContent;
  assert.ok(!text.includes('coda-packet-v1:p9.sig') && qrs(page, area()).length === 0 && copyButtons(page, area()).length === 0, `code, QR and copy are gone: ${text}`);
  assert.ok(text.includes('已发出：Claude') && text.includes('已领完') && buttonIn(page, area(), '收起'), 'the facts, the reason and 收起 stay');
  staleMenu.fire('click');
  shownCopy.fire('click');
  await flush();
  assert.equal(log.copied, undefined, 'the stale copies copy nothing');
  assert.equal(copyButtons(page, area()).length, 0);
  assert.deepEqual(list.items('Codex'), FULL, 'the other packet is untouched');
  buttonIn(page, area(), '收起').fire('click');
  await flush();
  assert.equal(resultAreas(page, dialog).length, 0, '收起 still leaves');
});

test('a just-issued delivery survives an older read without it and a failed reread, and folds its code, QR and copy only when a landed reread lists it exhausted, keeping the facts and 再发一个', async t => {
  const reads = [];
  const { page, log, dialog, choose, issue } = await packetForm(t, { 'packets.list': () => { const one = deferred(); reads.push(one); return one.promise; } });
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  assert.equal(reads.length, 2, 'the opening read and the read after issuing are pending');
  const area = () => resultAreas(page, dialog)[0];
  const live = when => assert.ok(area().textContent.includes('coda-packet-v1:issued.sig') && qrs(page, area()).length === 1 && copyButtons(page, area()).length === 1, when);
  live('delivered');
  reads[0].resolve({ packets: [] });
  await flush();
  live('an older read without it folds nothing');
  reads[1].reject(new Error('读超时'));
  await flush();
  live('a failed reread folds nothing');
  const shownCopy = copyButtons(page, area())[0];
  shownCopy.fire('click');
  await flush();
  assert.equal(log.copied, 'coda-packet-v1:issued.sig', 'the valid delivery copies');
  delete log.copied;
  page.all(n => n.tag === 'button' && n.attrs.role === 'tab' && n.textContent === '已发记录', dialog)[0].fire('click');
  await flush();
  reads[2].resolve({ packets: [sentPacket({ packetId: 'p2', status: 'exhausted', remainingShares: 0, code: 'coda-packet-v1:issued.sig' })] });
  await flush();
  const text = area().textContent;
  assert.ok(!text.includes('coda-packet-v1:issued.sig') && qrs(page, area()).length === 0 && copyButtons(page, area()).length === 0, `code, QR and copy are gone: ${text}`);
  assert.ok(text.includes('已发出') && text.includes('已领完') && buttonIn(page, area(), '再发一个'), 'the facts, the reason and 再发一个 stay');
  shownCopy.fire('click');
  await flush();
  assert.equal(log.copied, undefined, 'the stale copy copies nothing');
  buttonIn(page, area(), '再发一个').fire('click');
  await flush();
  assert.equal(resultAreas(page, dialog).length, 0, '再发一个 still leaves');
});

test('while a packet is being issued, 发红包 on another machine or again on this one does not replace the form: the machine, the draft and the request stay', async t => {
  const gate = deferred();
  t.after(() => gate.resolve()); // 断言先失败时也放掉在途的签发，免得写管线的重试计时器挂住进程
  const { page, log } = await open(t, { machines: [A, B], answers: { 'packets.issue': msg => gate.promise.then(() => ({ packetId: 'p2', agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd,
    shares: msg.shares, remainingShares: msg.shares, status: 'active', expiresAt: Date.now() + msg.days * 86_400_000, code: 'coda-packet-v1:issued.sig' })) } });
  const packetButton = index => page.all(n => n.tag === 'button' && n.textContent === '发红包')[index];
  packetButton(0).fire('click');
  await flush();
  const dialog = packetsDialog(page);
  pickOf(page, dialog, `native:${AGENT}`).fire('click');
  await flush();
  issueButton(page, dialog).fire('click');
  await flush();
  packetButton(1).fire('click');
  packetButton(0).fire('click');
  await flush();
  assert.equal(page.all(n => n.tag === 'h3', dialog)[0].textContent, '发红包 · Studio');
  assert.equal(issueButton(page, dialog).textContent, '正在签发…');
  gate.resolve();
  await flush();
  assert.ok(dialog.textContent.includes('coda-packet-v1:issued.sig'), 'the result lands in the same form');
  assert.deepEqual(sentOf(log, 'packets.issue').map(s => s.machine), ['a']);
});

const redrawPackets = log => log.watch({ type: 'MODIFIED', entry: { owner: 'a', spec: { author: ME }, status: { friends: [] } } });
async function checkAddOnce(page, log, issuers = []) {
  await flush();
  const invite = scrims(page)[1];
  assert.deepEqual(scrims(page).filter(n => !n.hidden), [invite]);
  headClose(page, invite).fire('click');
  redrawPackets(log);
  await flush();
  assert.deepEqual(scrims(page).filter(n => !n.hidden), []);
  assert.deepEqual(sentOf(log, 'packets.issue').map(s => s.machine), issuers);
  assert.deepEqual(log.calls, [], 'no accept or handshake');
}

test('add:true keeps an edited packet draft and focus until cancel, then opens once', async t => {
  const { page, log, dialog, choose, set, shares, input } = await packetForm(t, {}, { machines: [A, B] });
  choose(`native:${AGENT}`);
  await flush();
  set('总额（美元）', '4.68');
  shares(3);
  set('自定义天数', '19');
  const amount = input('总额（美元）');
  amount.focus();
  log.context({ args: { add: true } });
  assert.equal(dialog.hidden, false);
  redrawPackets(log);
  await flush();
  assert.deepEqual(scrims(page).filter(n => !n.hidden), [dialog]);
  assert.ok(document.activeElement === amount && amount === input('总额（美元）'));
  assert.equal(amount.value, '4.68');
  assert.equal(buttonIn(page, dialog, '3 份').attrs['aria-checked'], 'true');
  assert.equal(input('自定义天数').value, '19');
  assert.equal(pickOf(page, dialog, `native:${AGENT}`).attrs['aria-selected'], 'true');
  buttonIn(page, dialog, '取消').fire('click');
  await checkAddOnce(page, log);
});

for (const [field, edit, close] of [
  ['Agent', f => f.choose(`native:${AGENT}`), f => headClose(f.page, f.dialog).fire('click')],
  ['amount', f => f.set('总额（美元）', '4.68'), f => f.dialog.fire('click')],
  ['shares', f => f.shares(3), f => f.page.dispatch('keydown', { key: 'Escape' })],
  ['days', f => f.days('14 天'), f => f.dialog.fire('click')],
  ['unfinished shares', f => f.set('自定义份数', ''), f => headClose(f.page, f.dialog).fire('click')],
  ['custom days', f => f.set('自定义天数', '19'), f => f.page.dispatch('keydown', { key: 'Escape' })],
]) {
  test(`add:true waits for a packet with only ${field} edited`, async t => {
    const form = await packetForm(t);
    edit(form);
    form.log.context({ args: { add: true } });
    await flush();
    assert.deepEqual(scrims(form.page).filter(n => !n.hidden), [form.dialog]);
    close(form);
    await checkAddOnce(form.page, form.log);
  });
}

test('add:true immediately replaces an untouched packet form', async t => {
  const { page, log } = await packetForm(t);
  log.context({ args: { add: true } });
  await checkAddOnce(page, log);
});

test('add:true waits through packet issue and refusal until cancel', async t => {
  const gate = deferred();
  const { page, log, dialog, choose, set, issue } = await packetForm(t, { 'packets.issue': () => gate.promise }, { machines: [A, B] });
  choose(`native:${AGENT}`);
  await flush();
  set('总额（美元）', '4.68');
  await issue();
  log.context({ args: { add: true } });
  tryEveryClose(page, dialog);
  assert.equal(dialog.hidden, false);
  gate.reject(refused('签发被拒'));
  await flush();
  assert.deepEqual(scrims(page).filter(n => !n.hidden), [dialog]);
  assert.match(dialog.textContent, /签发被拒/);
  buttonIn(page, dialog, '取消').fire('click');
  await checkAddOnce(page, log, ['a']);
});

// ---- add:true 遇上发红包写入：写结案后不再忙，被拒的草稿、待确认的请求与签发好的分享码仍留着；关了发红包才弹添加好友一次 ----
for (const [label, settle, check] of [
  ['refused', ({ gate }) => gate.reject(refused('好友桥还在启动，稍后再发')), ({ page, dialog, input }) => {
    assert.ok(dialog.textContent.includes('好友桥还在启动，稍后再发'), 'the reason stays');
    assert.equal(input('总额（美元）').value, '1', 'the draft stays');
    assert.equal(input('总额（美元）').disabled, false, 'and can be changed');
    assert.equal(issueButton(page, dialog).disabled, false, 'and sent again');
  }],
  ['unknown', ({ timers }) => timers.fire(60_000), ({ page, log, dialog }) => {
    const [first] = sentOf(log, 'packets.issue'), foot = page.all(n => cls(n) === 'dlg-foot', dialog)[0];
    assert.ok(foot.textContent.includes('结果待确认') && foot.textContent.includes(`请求号 ${first.msg.requestId}`), foot.textContent);
    buttonIn(page, dialog, '查回').fire('click');
  }],
  ['issued', ({ gate }) => gate.resolve(), ({ page, dialog }) => {
    const result = page.all(n => cls(n) === 'stack result', dialog)[0];
    assert.ok(result.textContent.includes('已发出') && result.textContent.includes('coda-packet-v1:issued.sig'), 'the delivered code stays');
    assert.ok(buttonIn(page, result, '复制分享码'), 'and can still be copied');
  }]]) {
  test(`{ add: true } arriving while issuing a packet waits (${label}): after the write settles a redraw does not cover the form, and closing it opens the add-friend dialog once`, async t => {
    const gate = deferred(), timers = label === 'unknown' ? stubTimers(t) : null;
    const { page, log, dialog, choose, set, input, issue } = await packetForm(t, {
      'packets.issue': msg => gate.promise.then(() => ({ packetId: msg.packetId, agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd, shares: msg.shares,
        remainingShares: msg.shares, status: 'active', expiresAt: Date.now() + msg.days * 86_400_000, code: 'coda-packet-v1:issued.sig' })),
      'packets.lookup': () => ({ status: 'pending' }) });
    const invite = scrims(page)[1];
    choose(`native:${AGENT}`);
    await flush();
    set('总额（美元）', '1');
    await issue();
    log.context({ args: { add: true } });
    await flush();
    assert.equal(invite.hidden, true, 'queued while issuing');
    settle({ gate, timers });
    await flush();
    log.watch({ type: 'MODIFIED', entry: { owner: 'a', spec: { author: ME }, status: { friends: [{ node: 'n1', author: ISSUER, bound: true }] } } });
    await flush();
    assert.deepEqual(scrims(page).filter(n => !n.hidden), [dialog], 'the packet form is still the only layer');
    check({ page, log, dialog, input });
    await flush();
    if (label === 'unknown') assert.deepEqual(sentOf(log, 'packets.lookup').map(s => s.msg.requestId), [sentOf(log, 'packets.issue')[0].msg.requestId], '查回 asks for the original request');
    assert.deepEqual(sentOf(log, 'packets.issue').map(s => s.machine), ['a'], 'the queued add sent nothing more');
    headClose(page, dialog).fire('click');
    await flush();
    assert.equal(dialog.hidden, true);
    assert.deepEqual(scrims(page).filter(n => !n.hidden), [invite], 'opened once the packet form is closed');
    headClose(page, invite).fire('click');
    log.watch({ type: 'MODIFIED', entry: { owner: 'a', spec: { author: ME }, status: { friends: [] } } });
    await flush();
    assert.deepEqual(scrims(page).filter(n => !n.hidden), [], 'and not again');
  });
}

// ---- 核销提示按轮次各留一条：一轮超时、重读仍待核算、关开同一台，另一轮随后成功、失败或收回的提示都不盖掉、不清掉它；有效重读只清已不待核算的那一轮 ----
const R1 = { packetId: 'p7', grantId: 'g1aaaaaa-0001', providerId: 'rt1', executionId: 'e1aaaaaa-0001', updatedAt: Date.now() - 120_000 };
const R2 = { packetId: 'p7', grantId: 'g2bbbbbb-0002', providerId: 'rt2', executionId: 'e2bbbbbb-0002', updatedAt: Date.now() - 60_000 };
const NOTE1 = '授权 g1aaaaaa · 轮次 e1aaaaaa：', NOTE2 = '授权 g2bbbbbb · 轮次 e2bbbbbb：';
const pickRound = (page, dialog, list, round) => {
  kebabOf(page, list.rowOf('Claude')).fire('click');
  menuItems(page, dialog).find(n => n.textContent.startsWith('人工核销') && n.textContent.includes(`轮次 ${round.executionId.slice(0, 8)}`)).fire('click');
};
// 窄屏读得全：每条提示自成一个元素，从它到这一行都不带单行省略（truncate），各层的样式也不设不换行、不省略；长串可断行。
const css = readFileSync(new URL('../../../plugins/friends/view/style.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const cssRules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(m => ({ selectors: m[1].split(',').map(one => one.trim()), body: m[2] }));
function assertNotes(page, row, notes) {
  const nodes = page.all(n => cls(n).split(' ').includes('error'), row);
  assert.deepEqual(notes.map(text => nodes.filter(n => n.textContent.includes(text)).length), notes.map(() => 1), 'one element per note');
  for (const text of notes) {
    const node = nodes.find(n => n.textContent.includes(text));
    for (const other of notes.filter(one => one !== text)) assert.ok(!node.textContent.includes(other), `${text} is not merged with ${other}`);
    for (let at = node; at && at !== row.parentNode; at = at.parentNode) {
      const classes = cls(at).split(' ').filter(Boolean);
      assert.ok(!classes.includes('truncate'), `${text}: no single-line ellipsis on ${cls(at)}`);
      for (const rule of cssRules) if (rule.selectors.some(sel => /^(\.[\w-]+)+$/.test(sel) && sel.slice(1).split('.').every(c => classes.includes(c))))
        assert.ok(!/white-space\s*:\s*nowrap|text-overflow/.test(rule.body), `${text}: ${rule.selectors} keeps it on one line`);
    }
    assert.match(cssRules.find(rule => rule.selectors.includes('.error')).body, /overflow-wrap:\s*anywhere/, 'long tokens break');
  }
}
const offsSent = log => sentOf(log, 'packets.writeOff').map(s => [s.machine, s.msg.grant, s.msg.providerId, s.msg.executionId]);
for (const [operation, action, note, claimed] of [
  ['packets.revoke', '收回', '收回结果待确认', 3],
  ['packets.writeOff', '人工核销', `${NOTE1}核销结果待确认`, 4],
]) test(`reopened after unanswered ${operation}: the pending row waits for a full record before showing details`, async t => {
  const writeOff = operation === 'packets.writeOff';
  const packet = sentPacket({ packetId: R1.packetId, perShareMicroUsd: 2_430_000, shares: 4, remainingShares: 4 - claimed,
    status: writeOff ? 'exhausted' : 'active', unresolved: writeOff ? [R1] : [] });
  const { page, log, dialog, list, reads, ctl, reread } = await gatedSent(t, () => [packet], {
    [operation]: () => { throw new Error('模块没有回应'); },
  });
  const subtitles = () => page.all(n => cls(n) === 'g-sub truncate', list.rowOf('Claude')).map(n => n.textContent);
  const pendingSubtitles = message => {
    const row = list.rowOf('Claude');
    assertNotes(page, row, [note]);
    assert.ok(row.textContent.includes(message), row.textContent);
    assert.deepEqual(list.items('Claude'), ['核对结果只重读列表，不再收回或核销']);
    return subtitles();
  };
  ctl.gated = true;
  list.pick('Claude', action);
  await flush();
  headClose(page, dialog).fire('click');
  reads[0].resolve({ packets: [packet] });
  page.button('发红包').fire('click');
  reread();
  await flush();
  const loading = pendingSubtitles('正在重读列表核对');
  for (const read of reads.slice(1)) read.reject(new Error('读超时'));
  await flush();
  assert.ok(dialog.textContent.includes('读不到发过的红包：读超时'));
  const failed = pendingSubtitles('点「核对结果」重读');
  assert.deepEqual({ loading, failed }, { loading: [], failed: [] });
  list.pick('Claude', '核对结果');
  await flush();
  reads.at(-1).resolve({ packets: [{ ...packet, status: writeOff ? 'exhausted' : 'revoked', unresolved: [] }] });
  await flush();
  const expiry = new Date(packet.expiresAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  assert.deepEqual(subtitles(), [`每份 $2.43 × 4 · 已领 ${claimed} 份 · ${expiry} 过期`]);
  assert.doesNotMatch(list.rowOf('Claude').textContent, /结果待确认/);
  if (writeOff) assert.deepEqual(list.items('Claude'), ['收回已领的也一并停用']);
  else assert.equal(kebabOf(page, list.rowOf('Claude')), undefined);
  assert.deepEqual(log.sent.map(s => s.msg.type).filter(type => ['packets.revoke', 'packets.writeOff'].includes(type)), [operation]);
});

for (const [label, second, note2] of [
  ['succeeds', ctl => { ctl.unresolved = ctl.unresolved.filter(r => r !== R2); return { grantId: R2.grantId, status: 'active', unresolvedCount: 1 }; }, null],
  ['is refused', () => { throw refused('这一轮正在结算'); }, `${NOTE2}没有核销：这一轮正在结算`],
]) test(`R1 timed out, still pending on the reread and after reopening, keeps its own note when R2 then ${label}; a valid reread drops only R1's note once R1 leaves the list`, async t => {
  const ctl = { unresolved: [R1, R2] };
  const { page, log } = await open(t, { answers: {
    'packets.list': () => ({ packets: [sentPacket({ packetId: 'p7', status: 'exhausted', remainingShares: 0, unresolved: ctl.unresolved })] }),
    'packets.writeOff': msg => (msg.executionId === R1.executionId ? deferred().promise : second(ctl)) } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page), list = sentList(page, dialog), row = () => list.rowOf('Claude').textContent;
  pickRound(page, dialog, list, R1);
  await flush();
  t.mock.timers.tick(30_000);
  await flush();
  const pending1 = `${NOTE1}核销结果待确认：没有收到明确答复，可能已经记下（模块没有回应）；重读的列表里这一轮仍待核算`;
  assert.ok(row().includes(pending1), row());
  headClose(page, dialog).fire('click');
  page.button('发红包').fire('click');
  await flush();
  assert.ok(row().includes(pending1), `kept after reopening: ${row()}`);
  pickRound(page, dialog, list, R2);
  await flush();
  assert.ok(row().includes(pending1), `R2 ${label} does not touch R1's note: ${row()}`);
  if (note2) { assert.ok(row().includes(note2), row()); assertNotes(page, list.rowOf('Claude'), [pending1, note2]); }
  else assert.ok(!row().includes(NOTE2), row());
  assert.deepEqual(offsSent(log), [['a', R1.grantId, R1.providerId, R1.executionId], ['a', R2.grantId, R2.providerId, R2.executionId]]);
  ctl.unresolved = ctl.unresolved.filter(r => r !== R1);
  page.all(n => n.tag === 'button' && n.attrs.role === 'tab' && n.textContent === '已发记录', dialog)[0].fire('click');
  await flush();
  assert.ok(!row().includes(NOTE1), `R1 left the list: its note goes: ${row()}`);
  if (note2) assert.ok(row().includes(note2), `R2 still pending keeps its note: ${row()}`);
  assert.equal(sentOf(log, 'packets.writeOff').length, 2, 'nothing is resent');
  assert.ok(sentOf(log, 'packets.list').every(s => s.machine === 'a'));
});

test('a partial R1 write-off, a refused revoke and a refused R2 write-off are all told on the row by round; an older read landing late and a failed read clear nothing; a valid reread clears only the round that left', async t => {
  let unresolved = [R1, R2];
  const p7 = () => sentPacket({ packetId: 'p7', status: 'exhausted', remainingShares: 0, unresolved });
  const { page, log, list, reads, ctl, reread } = await gatedSent(t, () => [p7()], {
    'packets.writeOff': msg => { throw msg.executionId === R1.executionId ? Object.assign(new Error('落账失败'), { effects: 'some' }) : refused('这一轮正在结算'); },
    'packets.revoke': () => { throw refused('持有机忙'); } });
  const dialog = packetsDialog(page), row = () => list.rowOf('Claude').textContent;
  const partial1 = `${NOTE1}核销已记下、还没落账：落账失败`, refused2 = `${NOTE2}没有核销：这一轮正在结算`, revokeNote = '没有收回：持有机忙';
  pickRound(page, dialog, list, R1);
  await flush();
  list.pick('Claude', '收回');
  await flush();
  assert.ok(row().includes(partial1) && row().includes(revokeNote), `the revoke note does not hide R1's: ${row()}`);
  ctl.gated = true;
  reread();
  await flush();
  pickRound(page, dialog, list, R2);
  await flush();
  assert.equal(reads.length, 2, 'an older read and the read-back of R2 are pending');
  for (const part of [partial1, revokeNote, refused2]) assert.ok(row().includes(part), `${part}: ${row()}`);
  assertNotes(page, list.rowOf('Claude'), [partial1, revokeNote, refused2]);
  unresolved = [R1];
  reads[0].resolve({ packets: [p7()] });
  await flush();
  assert.ok(row().includes(refused2), `a read issued before R2's refusal does not clear it: ${row()}`);
  reads[1].reject(new Error('读超时'));
  await flush();
  for (const part of [partial1, revokeNote, refused2]) assert.ok(row().includes(part), `a failed read clears nothing: ${part}`);
  ctl.gated = false;
  reread();
  await flush();
  assert.ok(!row().includes(NOTE2) && row().includes(partial1) && row().includes(revokeNote), `only R2, which left the list, is cleared: ${row()}`);
  unresolved = [];
  reread();
  await flush();
  assert.ok(!row().includes(NOTE1) && row().includes(revokeNote), row());
  assert.deepEqual(offsSent(log), [['a', R1.grantId, R1.providerId, R1.executionId], ['a', R2.grantId, R2.providerId, R2.executionId]]);
  assert.equal(sentOf(log, 'packets.revoke').length, 1);
});

// ---- 收回、核销在途时切回「发新红包」：底栏「取消／关闭」与标题栏关闭跟着在途写入一起放开 ----
const tabOf = (page, dialog, label) => page.all(n => n.tag === 'button' && n.attrs.role === 'tab' && n.textContent === label, dialog)[0];
const footExit = (page, dialog) => page.all(n => n.tag === 'button' && /^(取消|关闭)$/.test(n.textContent), footActions(page, dialog))[0];
const R7 = { packetId: 'p7', grantId: 'g7', providerId: 'rt', executionId: 'e7', updatedAt: Date.now() - 60_000 };
const P7 = () => sentPacket({ packetId: 'p7', status: 'exhausted', remainingShares: 0, unresolved: [R7] });

async function issuedHistory(t, answers, rows = packet => [packet]) {
  let packet, history = false;
  const form = await packetForm(t, {
    'packets.issue': msg => (packet = sentPacket({ packetId: msg.packetId, remainingShares: msg.shares })),
    'packets.list': () => ({ packets: history ? rows(packet) : [] }),
    ...answers,
  });
  const { page, dialog, choose, shares, set, issue } = form;
  choose(`native:${AGENT}`);
  await flush();
  shares(2);
  set('总额（美元）', '1');
  await issue();
  const staleCopy = buttonIn(page, dialog, '复制分享码');
  const tab = async label => { tabOf(page, dialog, label).fire('click'); await flush(); };
  const delivery = (live, note = '') => {
    const [area] = resultAreas(page, dialog);
    assert.ok(area?.textContent.includes('已发出：Claude') && area.textContent.includes('$1.00') && area.textContent.includes(note));
    assert.ok(buttonIn(page, area, '再发一个'));
    assert.deepEqual(shownButtons(page, footActions(page, dialog)), []);
    assert.equal(issueButton(page, dialog).disabled, true);
    assert.equal(area.textContent.includes(packet.code), live);
    assert.equal(qrs(page, area).length, Number(live));
    assert.equal(copyButtons(page, area).length, Number(live));
    assert.deepEqual(form.ids(), [packet.packetId]);
  };
  delivery(true);
  history = true;
  await tab('已发记录');
  return { ...form, packet, staleCopy, tab, delivery, list: sentList(page, dialog) };
}

test('a refused revoke of the just-issued packet keeps the delivery until 再发一个 and a second confirmation', async t => {
  const { page, dialog, log, packet, list, tab, delivery, issue, ids } = await issuedHistory(t, {
    'packets.revoke': () => { throw refused('Core 不在'); },
  });
  list.pick('Claude', '收回');
  await flush();
  assert.ok(list.rowOf('Claude').textContent.includes('没有收回'));
  await tab('发新红包');
  const submit = issueButton(page, dialog);
  delivery(true);
  await issue(); // 旧按钮回调也不能绕过「再发一个」。
  assert.deepEqual(ids(), [packet.packetId], '切回后原参数不能直接再签发');
  assert.deepEqual(sentOf(log, 'packets.revoke').map(s => [s.machine, s.msg.packet]), [[A.id, packet.packetId]]);
  buttonIn(page, dialog, '再发一个').fire('click');
  assert.deepEqual(shownButtons(page, footActions(page, dialog)), ['取消', '发出红包']);
  assert.equal(submit.disabled, false);
  assert.deepEqual(ids(), [packet.packetId]);
  await issue();
  assert.equal(ids().length, 2);
  assert.notEqual(ids()[1], packet.packetId);
  const [first, second] = sentOf(log, 'packets.issue');
  assert.notEqual(second.msg.requestId, first.msg.requestId);
});

for (const [op, item] of [['packets.revoke', '收回'], ['packets.writeOff', '人工核销']]) {
  test(`${item} with no answer on the just-issued packet keeps the result through failed reads and read-only 核对结果`, async t => {
    let fail = false, checked = false;
    const revoke = op === 'packets.revoke';
    const { page, dialog, log, packet, list, tab, delivery, staleCopy } = await issuedHistory(t, {
      [op]: () => { fail = true; throw new Error('没有回应'); },
    }, packet => {
      if (fail) throw new Error('读超时');
      if (checked) return [revoke ? { ...packet, status: 'revoked' } : { ...packet, remainingShares: 1 }];
      return [revoke ? packet : { ...packet, remainingShares: 1, unresolved: [{ ...R7, packetId: packet.packetId }] }];
    });
    list.pick('Claude', item);
    await flush();
    await tab('发新红包');
    delivery(false, '结果待确认');
    staleCopy.fire('click');
    await tab('已发记录');
    assert.ok(log.copied === undefined);
    assert.deepEqual(list.items('Claude'), ['核对结果只重读列表，不再收回或核销']);
    const before = log.sent.length;
    fail = false;
    checked = true;
    list.pick('Claude', '核对结果');
    await flush();
    assert.deepEqual(log.sent.slice(before).map(s => [s.machine, s.msg.type]), [[A.id, 'packets.list']]);
    await tab('发新红包');
    delivery(!revoke, revoke ? '已收回' : '把分享码');
    assert.deepEqual(sentOf(log, 'packets.revoke').map(s => [s.machine, s.msg.packet]), revoke ? [[A.id, packet.packetId]] : []);
    assert.deepEqual(offsSent(log), revoke ? [] : [[A.id, R7.grantId, R7.providerId, R7.executionId]]);
  });
}

test('revoking another packet leaves the delivery alone; revoking this one hides sharing in flight and after success even if the reread fails', async t => {
  const gate = deferred(), other = sentPacket({ agentName: 'Codex', code: CODE });
  let fail = false;
  const { page, dialog, log, packet, list, tab, delivery, staleCopy } = await issuedHistory(t, {
    'packets.revoke': msg => {
      if (msg.packet === other.packetId) throw new Error('没有回应');
      return gate.promise;
    },
  }, packet => {
    if (fail) throw new Error('读超时');
    return [packet, other];
  });
  fail = true;
  list.pick('Codex', '收回');
  await flush();
  await tab('发新红包');
  delivery(true);
  await tab('已发记录');
  list.pick('Claude', '收回');
  await tab('发新红包');
  delivery(false, '正在收回');
  assert.equal(headClose(page, dialog).disabled, true);
  gate.resolve({ status: 'revoked' });
  await flush();
  delivery(false, '已收回');
  assert.equal(headClose(page, dialog).disabled, false);
  staleCopy.fire('click');
  await flush();
  assert.ok(log.copied === undefined);
  assert.deepEqual(sentOf(log, 'packets.revoke').map(s => [s.machine, s.msg.packet]), [[A.id, other.packetId], [A.id, packet.packetId]]);
});

test('writing off a round of the just-issued exhausted packet never reopens sharing or the draft', async t => {
  const gate = deferred();
  let unresolved = true;
  const { page, dialog, log, list, tab, delivery, staleCopy } = await issuedHistory(t, {
    'packets.writeOff': () => gate.promise,
  }, packet => [{ ...packet, status: 'exhausted', remainingShares: 0, unresolved: unresolved ? [{ ...R7, packetId: packet.packetId }] : [] }]);
  list.pick('Claude', '人工核销');
  await tab('发新红包');
  delivery(false, '已领完');
  assert.equal(headClose(page, dialog).disabled, true);
  unresolved = false;
  gate.resolve({ grantId: R7.grantId, status: 'active', unresolvedCount: 0 });
  await flush();
  delivery(false, '已领完');
  staleCopy.fire('click');
  await flush();
  assert.ok(log.copied === undefined);
  assert.deepEqual(offsSent(log), [[A.id, R7.grantId, R7.providerId, R7.executionId]]);
});

const SETTLES = [
  ['成功', (gate, op) => gate.resolve(op === 'packets.revoke' ? { status: 'revoked' } : { grantId: 'g7', status: 'active', unresolvedCount: 0 })],
  ['明确拒绝', gate => gate.reject(refused('Core 不在'))],
  ['部分完成', gate => gate.reject(Object.assign(new Error('还有没落账的'), { effects: 'some' }))],
  ['结果不明', gate => gate.reject(new Error('模块没有回应'))],
];
for (const [op, item] of [['packets.revoke', '收回'], ['packets.writeOff', '人工核销']]) {
  for (const [outcome, settle] of SETTLES) {
    test(`${item} in flight, then 发新红包: 取消 and the header close keep the dialog until it ends (${outcome}); then 取消 leaves at once, with no edit, tab switch or landed reread, and nothing more is sent`, async t => {
      const gate = deferred();
      const { page, log, dialog, list, ctl } = await gatedSent(t, () => [P7()], { [op]: () => gate.promise });
      tabOf(page, dialog, '已发记录').fire('click');
      await flush();
      list.pick('Claude', item);
      await flush();
      tabOf(page, dialog, '发新红包').fire('click');
      await flush();
      assert.equal(footExit(page, dialog).textContent, '取消');
      assert.equal(footExit(page, dialog).disabled, true, 'the footer 取消 is shut while writing');
      assert.equal(headClose(page, dialog).disabled, true);
      tryEveryClose(page, dialog);
      assert.equal(dialog.hidden, false, 'nothing closes it while writing');
      const reads = sentOf(log, 'packets.list').length;
      ctl.gated = true;
      settle(gate, op);
      await flush();
      assert.equal(footExit(page, dialog).disabled, false, 'the footer 取消 opens as soon as the write ends, the reread still on its way');
      assert.equal(headClose(page, dialog).disabled, false);
      assert.equal(sentOf(log, 'packets.list').length, reads + 1, 'only the reread after the write');
      footExit(page, dialog).fire('click');
      assert.equal(dialog.hidden, true);
      await flush();
      assert.equal(sentOf(log, op).length, 1, 'sent once, never again');
      assert.equal(sentOf(log, 'packets.list').length, reads + 1);
    });
  }
}

test('with an unanswered issue held, a revoke in flight keeps the footer 关闭 shut on 发新红包; once it ends 关闭 leaves, the request number and 查回 kept and nothing reissued', async t => {
  const timers = stubTimers(t);
  const gate = deferred();
  const { page, log, dialog, choose, issue } = await packetForm(t, { 'packets.issue': () => new Promise(() => {}), 'packets.lookup': () => ({ status: 'pending' }),
    'packets.list': () => ({ packets: [sentPacket()] }), 'packets.revoke': () => gate.promise });
  choose(`native:${AGENT}`);
  await flush();
  await issue();
  timers.fire(60_000);
  await flush();
  const [first] = sentOf(log, 'packets.issue');
  tabOf(page, dialog, '已发记录').fire('click');
  await flush();
  sentList(page, dialog).pick('Claude', '收回');
  await flush();
  tabOf(page, dialog, '发新红包').fire('click');
  await flush();
  assert.equal(footExit(page, dialog).textContent, '关闭');
  assert.equal(footExit(page, dialog).disabled, true);
  assert.equal(headClose(page, dialog).disabled, true);
  tryEveryClose(page, dialog);
  assert.equal(dialog.hidden, false);
  gate.resolve({ status: 'revoked' });
  await flush();
  assert.equal(footExit(page, dialog).textContent, '关闭');
  assert.equal(footExit(page, dialog).disabled, false, '关闭 opens once the revoke ends');
  assert.ok(dialog.textContent.includes(`请求号 ${first.msg.requestId}`) && buttonIn(page, dialog, '查回'), 'the pending issue keeps its request and 查回');
  footExit(page, dialog).fire('click');
  assert.equal(dialog.hidden, true);
  assert.equal(sentOf(log, 'packets.issue').length, 1, 'nothing reissued');
  assert.equal(sentOf(log, 'packets.revoke').length, 1);
});

test('a revoke and a write-off in flight on two packets, then 发新红包: the first one ending keeps every close shut; only when the other ends does 取消 leave', async t => {
  const revoking = deferred(), writingOff = deferred();
  const { page, log, dialog, list } = await gatedSent(t, () => [P7(), sentPacket({ agentName: 'Codex' })],
    { 'packets.revoke': () => revoking.promise, 'packets.writeOff': () => writingOff.promise });
  tabOf(page, dialog, '已发记录').fire('click');
  await flush();
  list.pick('Codex', '收回');
  await flush();
  list.pick('Claude', '人工核销');
  await flush();
  tabOf(page, dialog, '发新红包').fire('click');
  await flush();
  revoking.resolve({ status: 'revoked' });
  await flush();
  assert.equal(footExit(page, dialog).disabled, true, 'the write-off is still in flight');
  assert.equal(headClose(page, dialog).disabled, true);
  tryEveryClose(page, dialog);
  assert.equal(dialog.hidden, false);
  writingOff.reject(refused('Core 不在'));
  await flush();
  assert.equal(footExit(page, dialog).disabled, false);
  assert.equal(headClose(page, dialog).disabled, false);
  footExit(page, dialog).fire('click');
  assert.equal(dialog.hidden, true);
  assert.deepEqual([sentOf(log, 'packets.revoke').length, sentOf(log, 'packets.writeOff').length], [1, 1]);
});

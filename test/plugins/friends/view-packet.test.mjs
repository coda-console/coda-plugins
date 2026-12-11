import assert from 'node:assert/strict';
import { test } from 'node:test';
import { flush, openPage } from '../view-dom.mjs';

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
async function open(t, { args, machines = [A], answers = {}, offline = [], authors = {}, complete = () => {}, noReceipt = false } = {}) {
  const holder = {}, log = { sent: [], completed: [], context: null };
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
    async completePacketClaim(input) { log.completed.push(input); await complete(input); },
    async copy(text) { log.copied = text; },
    async postMessage(msg, options) {
      log.sent.push({ msg, machine: options.machine });
      setImmediate(async () => {
        let reply;
        try { reply = { ok: true, value: await replies[msg.type](msg) }; } catch (e) { reply = { ok: false, error: e.message, effects: e.effects }; }
        holder.page.reply({ type: 'reply', rid: msg.rid, ...reply }, { id: options.machine });
      });
    },
    watch(kind, cb) {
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

test('issuing a packet: this machine\'s own and borrowed agents are offered, the total snaps to whole cents per share, and the code is shown with a QR code', async t => {
  const { page, log } = await open(t);
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  assert.equal(dialog.hidden, false);
  const select = page.all(n => n.tag === 'select' && n.attrs['aria-label'] === 'Agent', dialog)[0];
  const options = page.all(n => n.tag === 'option', select);
  assert.deepEqual(options.map(n => n.textContent), ['选择要发的 Agent', 'Claude', '小王的 Claude · 借自 小王', '绕回来的 · 借自 小李（会成环）'],
    '本机原生在前，借入的注明借自谁，不能转的写明原因');
  assert.deepEqual(options.map(n => 'disabled' in n.attrs), [false, false, false, true]);
  select.fire('change', { target: { value: `borrowed:${BORROWED}` } });
  await flush();
  select.fire('change', { target: { value: `native:${AGENT}` } });
  await flush();
  assert.deepEqual(sentOf(log, 'packets.estimate').map(s => [s.msg.agent, s.msg.sourceKind]), [[BORROWED, 'borrowed'], [AGENT, 'native']]);
  const input = label => page.all(n => n.tag === 'input' && n.attrs['aria-label'] === label, dialog)[0];
  assert.equal(input('总额滑杆').attrs.max, '50.00');
  assert.equal(input('总额（美元）').value, '42.00');
  input('总额（美元）').value = '1';
  input('总额（美元）').fire('input', { target: input('总额（美元）') });
  input('份数').value = '3';
  input('份数').fire('input');
  page.all(n => n.tag === 'button' && n.textContent === '14 天', dialog)[0].fire('click');
  assert.ok(dialog.textContent.includes('每份 $0.33，合计 $0.99（按整美分对齐，原 $1.00）'));
  const issue = buttonIn(page, dialog, '按 $0.99 发出');
  assert.ok(issue, '对齐后的合计写在按钮上，点了才发');
  assert.deepEqual(writes(log), []);
  issue.fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.issue').map(s => s.msg).map(({ type, rid, packetId, ...rest }) => rest), [{ agent: AGENT, sourceKind: 'native', perShareMicroUsd: 330_000, shares: 3, days: 14 }]);
  assert.match(sentOf(log, 'packets.issue')[0].msg.packetId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, '带一个幂等的 packetId');
  assert.ok(dialog.textContent.includes('coda-packet-v1:issued.sig'));
  assert.equal(page.all(n => n.tag === 'svg' && n.attrs.role === 'img', dialog).length, 1, '二维码');
  buttonIn(page, dialog, '复制分享码').fire('click');
  await flush();
  assert.equal(log.copied, 'coda-packet-v1:issued.sig');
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
    buttonIn(page, dialog, '查询已领结果').fire('click');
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
  assert.ok(dialog.textContent.includes('红包已过期'));
  const query = buttonIn(page, dialog, '查询已领结果');
  assert.equal(query.attrs.disabled, undefined);
  query.fire('click');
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
  assert.ok(dialog.textContent.includes('没有收回完：还有 1 份已领的没收回'), '重读列表不刷掉失败原因');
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
  assert.ok(dialog.textContent.includes('核销没落账：Core 暂时不在'), '没落账的原因留在这一行');
  fail = false;
  kebab().fire('click');
  item('人工核销（按 $0 解除待核算）').fire('click');
  await flush();
  assert.equal(sentOf(log, 'packets.list').length, 3, '每次核销后都重读列表');
  assert.ok(!dialog.textContent.includes('待核算'), '核销后不再提示待核算');
  assert.ok(!dialog.textContent.includes('核销没落账'));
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
  assert.ok(!dialog.textContent.includes('没有收回完'), '确认已收回后不再挂着失败提示');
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
  assert.ok(dialog.textContent.includes('没有领到'));
  assert.deepEqual(radiosIn(page, dialog).map(n => 'disabled' in n.attrs), [false, true, false], '另一个身份的那台锁住');
  assert.ok(dialog.textContent.includes('不能换身份再领'));
  radiosIn(page, dialog)[1].fire('change');
  await flush();
  assert.deepEqual(radiosIn(page, dialog).map(n => 'checked' in n.attrs), [true, false, false], '换不过去');
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a', 'a'], '没有经另一个身份领第二份');
  // 同一身份的另一台可以重试核对。
  radiosIn(page, dialog)[2].fire('change');
  await flush();
  fail = false;
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a', 'a', 'c']);
  assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'claimed' }]);
});

const packetInput = (page, dialog, label) => page.all(n => n.tag === 'input' && n.attrs['aria-label'] === label, dialog)[0];
async function packetForm(t, answers) {
  const { page, log } = await open(t, { answers });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  const select = page.all(n => n.tag === 'select' && n.attrs['aria-label'] === 'Agent', dialog)[0];
  return { page, log, dialog, input: label => packetInput(page, dialog, label), choose: value => select.fire('change', { target: { value } }) };
}

test('an amount typed while the estimate is on its way is kept when the estimate lands; only the slider ceiling and the hint follow it', async t => {
  const pending = [];
  const { dialog, input, choose } = await packetForm(t, { 'packets.estimate': () => new Promise(resolve => pending.push(resolve)) });
  choose(`native:${AGENT}`);
  await flush();
  input('总额（美元）').value = '5';
  input('总额（美元）').fire('input');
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

test('the slider moves on a grid of N whole cents: with 3 shares it steps by $0.03 and lands on totals that split evenly; changing shares regrids it; a typed $1.00 still shows the alignment', async t => {
  const { dialog, input, choose } = await packetForm(t);
  choose(`native:${AGENT}`);
  await flush();
  input('份数').value = '3';
  input('份数').fire('input');
  const slider = input('总额滑杆');
  assert.deepEqual([slider.attrs.min, slider.attrs.step, slider.attrs.max], ['0.03', '0.03', '49.98']);
  slider.value = '10.00';
  slider.fire('input');
  assert.equal(input('总额（美元）').value, '9.99', '落在 $0.03 的整数倍上');
  assert.ok(dialog.textContent.includes('共 3 份，每份 $3.33，合计 $9.99'));
  assert.ok(!dialog.textContent.includes('按整美分对齐'), '没有对齐差额');
  input('份数').value = '7';
  input('份数').fire('input');
  assert.deepEqual([slider.attrs.min, slider.attrs.step, slider.attrs.max], ['0.07', '0.07', '49.98']);
  assert.equal(slider.value, '10.01', '滑杆停到就近的格上');
  assert.equal(input('总额（美元）').value, '9.99', '改份数不动输入框');
  input('份数').value = '3';
  input('份数').fire('input');
  input('总额（美元）').value = '1';
  input('总额（美元）').fire('input');
  assert.ok(dialog.textContent.includes('每份 $0.33，合计 $0.99（按整美分对齐，原 $1.00）'));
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
  assert.ok(dialog.textContent.includes('没有领到'));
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
  assert.equal(buttonIn(page, dialog, '领取').attrs.disabled, '', '换不到身份 B');
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a'], '没有经身份 B 再领');
  radiosIn(page, dialog)[0].fire('change');
  await flush();
  fail = false;
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a', 'a']);
  assert.deepEqual(log.completed.at(-1), { requestId: 'again', outcome: 'claimed' });
});

test('the slider is disabled while the estimate is pending and when the ceiling fits no whole-cent step for the shares, and its events never rewrite the total', async t => {
  const pending = [];
  const { input, choose } = await packetForm(t, { 'packets.estimate': () => new Promise(resolve => pending.push(resolve)) });
  assert.equal(input('总额滑杆').disabled, true, '没选来源时禁用');
  choose(`native:${AGENT}`);
  await flush();
  assert.equal(input('总额滑杆').disabled, true, '等推算时禁用');
  pending[0]({ estimatedRemainingMicroUsd: 8_000_000, ceilingUsd: 10, hint: '约 $8.00' });
  await flush();
  assert.deepEqual([input('总额滑杆').disabled, input('总额（美元）').value], [false, '8.00']);
  input('份数').value = '1001';
  input('份数').fire('input');
  const slider = input('总额滑杆');
  assert.equal(slider.disabled, true, '$10 放不下 1001 份的一格');
  assert.equal(slider.attrs.max, undefined);
  slider.value = '5';
  slider.fire('input');
  assert.equal(input('总额（美元）').value, '8.00', '滑杆事件不把金额改成 0');
});

test('switching from an estimated source to one whose estimate fails drops the old ceiling and disables the slider, keeping the typed amount', async t => {
  const { input, choose, dialog } = await packetForm(t, { 'packets.estimate': msg => {
    if (msg.sourceKind === 'borrowed') throw new Error('推算暂时读不出来');
    return { estimatedRemainingMicroUsd: 42_000_000, ceilingUsd: 50, hint: 'A 的推算' };
  } });
  choose(`native:${AGENT}`);
  await flush();
  assert.equal(input('总额滑杆').attrs.max, '50.00');
  input('总额（美元）').value = '7';
  input('总额（美元）').fire('input');
  choose(`borrowed:${BORROWED}`);
  await flush();
  assert.ok(dialog.textContent.includes('推算暂时读不出来'));
  assert.deepEqual([input('总额滑杆').attrs.max, input('总额滑杆').disabled, input('总额（美元）').value], [undefined, true, '7']);
});

// 头一次提交模块明确没写（effects: none，比如身份 A 还不是发放方的好友）：不锁身份，当场和关掉重开都能改选身份 B 领到。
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
  answer = () => { throw Object.assign(new Error('发放方暂时答不上'), { effects: 'none' }); };
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.ok(dialog.textContent.includes('发放方暂时答不上'));
  assert.deepEqual(radiosIn(page, dialog).map(n => 'disabled' in n.attrs), [false, true], '仍锁在身份 A');
  buttonIn(page, dialog, '关闭').fire('click');
  await flush();
  log.context({ args: { claimPacket: { requestId: 'again', code: CODE, source: 'scan' } } });
  await flush();
  assert.deepEqual(radiosIn(page, dialog).map(n => 'disabled' in n.attrs), [false, true], '重开后也锁在身份 A');
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['a', 'a']);
});

test('a failed issue retried with the same form reuses its packetId; a changed form or a success starts a new one', async t => {
  let fail = true;
  const { page, log } = await open(t, { answers: { 'packets.issue': msg => {
    if (fail) throw new Error('模块没有回应');
    return { packetId: msg.packetId, agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd, shares: msg.shares, remainingShares: msg.shares, status: 'active',
      expiresAt: Date.now() + msg.days * 86_400_000, code: 'coda-packet-v1:issued.sig' };
  } } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  page.all(n => n.tag === 'select' && n.attrs['aria-label'] === 'Agent', dialog)[0].fire('change', { target: { value: `native:${AGENT}` } });
  await flush();
  const input = label => page.all(n => n.tag === 'input' && n.attrs['aria-label'] === label, dialog)[0];
  const issue = () => page.all(n => n.tag === 'button' && /发出/.test(n.textContent), dialog)[0].fire('click');
  const ids = () => sentOf(log, 'packets.issue').map(s => s.msg.packetId);
  issue();
  await flush();
  assert.ok(dialog.textContent.includes('模块没有回应'));
  issue();
  await flush();
  assert.equal(ids().length, 2);
  assert.equal(ids()[1], ids()[0], '同一份表单重试沿用同一个 packetId');
  input('份数').value = '2';
  input('份数').fire('input');
  issue();
  await flush();
  assert.notEqual(ids()[2], ids()[0], '表单变了换新号');
  fail = false;
  issue();
  await flush();
  assert.equal(ids()[3], ids()[2], '变了之后的重试沿用新号');
  assert.ok(dialog.textContent.includes('coda-packet-v1:issued.sig'));
  buttonIn(page, dialog, '再发一个').fire('click');
  await flush();
  issue();
  await flush();
  assert.notEqual(ids()[4], ids()[3], '发成功之后再发是新号');
});

test('any edit of the form drops the packetId left by a lost reply: shares 2→3→2 back to the same values still issues under a new packetId, and so does each other field', async t => {
  const { page, log } = await open(t, { answers: { 'packets.issue': () => { throw new Error('模块没有回应'); } } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  const select = page.all(n => n.tag === 'select' && n.attrs['aria-label'] === 'Agent', dialog)[0];
  select.fire('change', { target: { value: `native:${AGENT}` } });
  await flush();
  const input = label => page.all(n => n.tag === 'input' && n.attrs['aria-label'] === label, dialog)[0];
  const set = (label, value) => { input(label).value = value; input(label).fire('input', { target: input(label) }); };
  const issue = async () => { page.all(n => n.tag === 'button' && /发出/.test(n.textContent), dialog)[0].fire('click'); await flush(); };
  const ids = () => sentOf(log, 'packets.issue').map(s => s.msg.packetId);
  set('份数', '2');
  await issue();
  await issue();
  assert.equal(ids()[1], ids()[0], '没动过表单的重试沿用同一个');
  set('份数', '3');
  set('份数', '2');
  await issue();
  assert.equal(new Set(ids()).size, 2, '份数改了又改回：同样的参数也是新号');
  const [before, after] = sentOf(log, 'packets.issue').slice(-2).map(({ msg: { rid, packetId, ...rest } }) => rest);
  assert.deepEqual(after, before, '参数与改之前完全一样');
  assert.equal(after.shares, 2);
  const edits = [
    () => set('总额（美元）', input('总额（美元）').value),
    () => set('自定义天数', ''),
    () => page.all(n => n.tag === 'button' && n.textContent === '14 天', dialog)[0].fire('click'),
    () => { select.fire('change', { target: { value: `native:${AGENT}` } }); return flush(); },
  ];
  for (const edit of edits) {
    const before = new Set(ids()).size;
    await edit();
    await issue();
    assert.equal(new Set(ids()).size, before + 1, edit.toString());
  }
});

test('clicking the days already chosen is no edit: the retry keeps its packetId; moving to 14 days and back to 7 starts a new one', async t => {
  const { page, log } = await open(t, { answers: { 'packets.issue': () => { throw new Error('模块没有回应'); } } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  page.all(n => n.tag === 'select' && n.attrs['aria-label'] === 'Agent', dialog)[0].fire('change', { target: { value: `native:${AGENT}` } });
  await flush();
  const days = label => page.all(n => n.tag === 'button' && n.textContent === label, dialog)[0].fire('click');
  const issue = async () => { page.all(n => n.tag === 'button' && /发出/.test(n.textContent), dialog)[0].fire('click'); await flush(); };
  const ids = () => sentOf(log, 'packets.issue').map(s => s.msg.packetId);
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

test('an estimate landing after a failed submit leaves the submitted total alone, and the retry sends the same packetId and amount', async t => {
  const pending = {};
  const { page, log, input, choose } = await packetForm(t, {
    'packets.estimate': msg => new Promise(resolve => { pending[msg.sourceKind] = resolve; }),
    'packets.issue': () => { throw new Error('模块没有回应'); },
  });
  choose(`native:${AGENT}`);
  await flush();
  pending.native({ estimatedRemainingMicroUsd: 42_000_000, ceilingUsd: 50, hint: 'A 的推算' });
  await flush();
  assert.equal(input('总额（美元）').value, '42.00');
  // 换来源，新推算还没回来就点发出（失败，留下待重试的 packetId）。
  choose(`borrowed:${BORROWED}`);
  await flush();
  const issue = async () => { page.all(n => n.tag === 'button' && /发出/.test(n.textContent), packetsDialog(page))[0].fire('click'); await flush(); };
  await issue();
  pending.borrowed({ estimatedRemainingMicroUsd: 3_000_000, ceilingUsd: 10, hint: 'B 的推算' });
  await flush();
  assert.equal(input('总额（美元）').value, '42.00', '迟到的推算不改已提交的总额');
  assert.equal(input('总额滑杆').attrs.max, '10.00', '滑杆上限照常跟上');
  await issue();
  const [first, retry] = sentOf(log, 'packets.issue').map(({ msg: { rid, ...rest } }) => rest);
  assert.deepEqual(retry, first, '同一 packetId、同一金额');
  assert.equal(first.perShareMicroUsd, 42_000_000);
});

test('an issued packet still claimable offers to copy its share code again and to show its QR code from the history row', async t => {
  const packet = { packetId: 'p7', agentName: 'Claude', perShareMicroUsd: 500_000, shares: 2, remainingShares: 1, status: 'active', expiresAt: Date.now() + 86_400_000,
    code: 'coda-packet-v1:kept.sig', grants: [], unresolved: [] };
  const gone = { ...packet, packetId: 'p8', status: 'revoked', code: 'coda-packet-v1:gone.sig' };
  const { page, log } = await open(t, { answers: { 'packets.list': () => ({ packets: [packet, gone] }) } });
  page.button('发红包').fire('click');
  await flush();
  const dialog = packetsDialog(page);
  const kebabs = () => page.all(n => n.tag === 'button' && cls(n) === 'kebab', dialog);
  const item = label => page.all(n => n.tag === 'button' && n.attrs.role === 'menuitem' && n.textContent.startsWith(label), dialog)[0];
  assert.equal(kebabs().length, 1, '已收回的没有菜单');
  kebabs()[0].fire('click');
  item('复制分享码').fire('click');
  await flush();
  assert.equal(log.copied, 'coda-packet-v1:kept.sig');
  assert.ok(dialog.textContent.includes('coda-packet-v1:kept.sig') && buttonIn(page, dialog, '已复制'));
  assert.equal(page.all(n => n.tag === 'svg' && n.attrs.role === 'img', dialog).length, 1, '二维码');
  buttonIn(page, dialog, '再发一个').fire('click');
  await flush();
  assert.equal(page.all(n => n.tag === 'svg' && n.attrs.role === 'img', dialog).length, 0);
  kebabs()[0].fire('click');
  item('查看分享码与二维码').fire('click');
  await flush();
  assert.equal(page.all(n => n.tag === 'svg' && n.attrs.role === 'img', dialog).length, 1);
  assert.ok(buttonIn(page, dialog, '复制分享码'));
  assert.deepEqual(writes(log), [], '只是再拿出分享码，不发新红包');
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

// iOS WKWebView 里沙盒 iframe 不是安全上下文：crypto.randomUUID 是 undefined，getRandomValues 照常可用。
// 换掉页面看到的全局 crypto，测完还原。
function stubCrypto(t, value) {
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value, configurable: true, enumerable: true, writable: true });
  t.after(() => Object.defineProperty(globalThis, 'crypto', saved));
}
const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const issueButton = (page, dialog) => page.all(n => n.tag === 'button' && /发出|正在签发/.test(n.textContent), dialog)[0];

test('without crypto.randomUUID (iOS sandbox frame) issuing still sends a v4 packetId the holder accepts; a failed retry reuses it and a success clears it', async t => {
  const { isUuid } = await import('../../../plugins/friends/lib/rpc-format.mjs');
  const real = globalThis.crypto;
  stubCrypto(t, { randomUUID: undefined, getRandomValues: array => real.getRandomValues(array) });
  let fail = true;
  const { page, log, dialog, choose } = await packetForm(t, { 'packets.issue': msg => {
    if (fail) throw new Error('模块没有回应');
    return { packetId: msg.packetId, agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd, shares: msg.shares, remainingShares: msg.shares, status: 'active',
      expiresAt: Date.now() + msg.days * 86_400_000, code: 'coda-packet-v1:issued.sig' };
  } });
  choose(`native:${AGENT}`);
  await flush();
  const issue = async () => { issueButton(page, dialog).fire('click'); await flush(); };
  const ids = () => sentOf(log, 'packets.issue').map(s => s.msg.packetId);
  await issue();
  assert.equal(ids().length, 1, '发出了 packets.issue');
  assert.match(ids()[0], V4, '标准 v4 UUID（小写 8-4-4-4-12）');
  assert.ok(isUuid(ids()[0]), '符合正本对 packetId 的校验');
  assert.ok(dialog.textContent.includes('模块没有回应'));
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
  const { page, log, dialog, choose } = await packetForm(t, {});
  choose(`native:${AGENT}`);
  await flush();
  issueButton(page, dialog).fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.issue'), [], '没取到号就不发');
  assert.ok(page.all(n => n.attrs.role === 'alert' && n.textContent.includes('getRandomValues is not available'), dialog).length, '原因写在表单下');
  assert.equal(issueButton(page, dialog).textContent, '发出红包', '不停在「正在签发…」');
  assert.equal(issueButton(page, dialog).disabled, false, '解除忙碌，还能再点');
  assert.equal(page.all(n => n.tag === 'select' && n.attrs['aria-label'] === 'Agent', dialog)[0].disabled, false);
  broken = false;
  issueButton(page, dialog).fire('click');
  await flush();
  assert.equal(sentOf(log, 'packets.issue').length, 1);
  assert.match(sentOf(log, 'packets.issue')[0].msg.packetId, V4);
  assert.ok(dialog.textContent.includes('coda-packet-v1:issued.sig'));
});

test('a share code the QR encoder cannot draw still shows the code and copy button, and the form comes back usable', async t => {
  const LONG = `coda-packet-v1:${'x'.repeat(4000)}`;
  const { page, log, dialog, choose } = await packetForm(t, { 'packets.issue': msg => ({ packetId: msg.packetId, agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd,
    shares: msg.shares, remainingShares: msg.shares, status: 'active', expiresAt: Date.now() + msg.days * 86_400_000, code: LONG }) });
  choose(`native:${AGENT}`);
  await flush();
  issueButton(page, dialog).fire('click');
  await flush();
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

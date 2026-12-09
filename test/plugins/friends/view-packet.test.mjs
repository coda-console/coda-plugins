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

async function open(t, { args, machines = [A], answers = {} } = {}) {
  const holder = {}, log = { sent: [], completed: [], context: null };
  const replies = { 'packets.preview': () => PREVIEW, 'packets.claim': () => ({ packetId: 'p1', grant: 'g1', created: true }), 'packets.sources': () => ({ sources: [{ kind: 'native', id: AGENT, title: 'Claude' },
      { kind: 'borrowed', id: BORROWED, title: '小王的 Claude', friendName: '小王' },
      { kind: 'borrowed', id: LOOPED, title: '绕回来的', friendName: '小李', problem: '会成环' }] }),
    'packets.list': () => ({ packets: [] }), 'packets.estimate': () => ({ estimatedRemainingMicroUsd: 42_000_000, ceilingUsd: 50, hint: '按近 2 周估算约 $42.00（仅供参考）' }),
    'packets.issue': msg => ({ packetId: 'p2', agentName: 'Claude', perShareMicroUsd: msg.perShareMicroUsd, shares: msg.shares, remainingShares: msg.shares, status: 'active',
      expiresAt: Date.now() + msg.days * 86_400_000, code: 'coda-packet-v1:issued.sig' }), ...answers };
  const coda = {
    machine: machines[0], machines, args, getState: () => ({}), setState() {}, toolbar: async () => {}, header: async () => {}, async list() { return []; },
    on(type, fn) { if (type === 'context') log.context = fn; },
    async completePacketClaim(input) { log.completed.push(input); },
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
      for (const m of machines) cb({ type: 'ADDED', entry: { owner: m.id, spec: { author: ME }, status: { friends: [] } } });
      return Promise.resolve({ dispose() {} });
    },
  };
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
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => [s.msg.code, s.machine]), [[CODE, 'a']]);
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

test('with several machines the user must pick which one receives the packet: nothing is chosen by default', async t => {
  const { page, log } = await open(t, { machines: [A, B], args: { claimPacket: { requestId: REQUEST, code: CODE, source: 'clipboard' } } });
  const dialog = claimDialog(page);
  const radios = page.all(n => n.tag === 'input' && n.attrs.type === 'radio', dialog);
  assert.equal(radios.length, 2);
  assert.ok(radios.every(n => !('checked' in n.attrs)), '不默选');
  assert.equal(buttonIn(page, dialog, '领取').attrs.disabled, '', '没选之前不能领');
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(writes(log), []);
  page.all(n => n.tag === 'input' && n.attrs.type === 'radio', dialog)[1].fire('change');
  assert.equal(buttonIn(page, dialog, '领取').attrs.disabled, undefined);
  buttonIn(page, dialog, '领取').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'packets.claim').map(s => s.machine), ['b']);
  assert.deepEqual(log.completed, [{ requestId: REQUEST, outcome: 'claimed' }]);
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
  assert.equal(input('总额滑杆').attrs.max, '50');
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
  assert.deepEqual(sentOf(log, 'packets.issue').map(s => s.msg).map(({ type, rid, ...rest }) => rest), [{ agent: AGENT, sourceKind: 'native', perShareMicroUsd: 330_000, shares: 3, days: 14 }]);
  assert.ok(dialog.textContent.includes('coda-packet-v1:issued.sig'));
  assert.equal(page.all(n => n.tag === 'svg' && n.attrs.role === 'img', dialog).length, 1, '二维码');
  buttonIn(page, dialog, '复制分享码').fire('click');
  await flush();
  assert.equal(log.copied, 'coda-packet-v1:issued.sig');
});

test('a new context while a confirmed claim is in flight is queued: the first still reports claimed, then the queued one is shown', async t => {
  const pending = [];
  const { page, log } = await open(t, { answers: { 'packets.claim': () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    'packets.preview': msg => ({ ...PREVIEW, agentName: msg.code === CODE ? 'Claude 主力' : '第二个红包' }) } });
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
  assert.deepEqual(sentOf(log, 'packets.preview').map(s => s.msg.code), [CODE, 'coda-packet-v1:third.sig'], '只留最新排着的那张');
  assert.equal(dialog.hidden, false);
  assert.ok(dialog.textContent.includes('第二个红包') && buttonIn(page, dialog, '领取'));
  buttonIn(page, dialog, '关闭').fire('click');
  await flush();
  assert.deepEqual(log.completed, [{ requestId: 'first', outcome: 'claimed' }, { requestId: 'third', outcome: 'cancelled' }]);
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

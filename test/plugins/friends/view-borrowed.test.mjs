import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deferred, flush, openPage } from '../view-dom.mjs';

// 好友页的两处额度入口：出借表单里的「向好友分享剩余额度」开关与出借列表标记，好友详情里的「借入的 Agent」。
// 页面只经 postMessage 问详情所在那台的模块，这里按消息类型给答复；borrowed.* 的返回结构同 main.mjs。
const A = { id: 'a', name: 'A' };
const AUTHOR = `ed25519:${'ab'.repeat(32)}`, FRIEND = `ed25519:${'12'.repeat(32)}`, OTHER = `ed25519:${'34'.repeat(32)}`;
const FM = `ed25519:${'4a'.repeat(32)}`, FM2 = `ed25519:${'4b'.repeat(32)}`, CLAUDE = 'agent-claude';
const FRIENDS = [{ node: 'n1', author: FRIEND, bound: true, machine: FM, peerNode: 'studio', certified: true },
  { node: 'n2', author: OTHER, bound: true, machine: FM2, peerNode: 'laptop', certified: true }];

const cls = n => n.className || n.attrs.class || '';
const scrims = page => page.all(n => cls(n) === 'scrim');
const tiles = page => page.all(n => n.tag === 'button' && cls(n).startsWith('f-tile'));
const tileOf = (page, key) => tiles(page).find(n => n.textContent.includes(key.slice(8, 16)));
const buttonIn = (page, node, label) => page.all(n => n.tag === 'button' && n.textContent === label, node)[0];
const listRows = (page, node) => page.all(n => n.tag === 'li' && cls(n) === 'g-row', node);
const borrowRows = (page, node) => page.all(n => n.tag === 'li' && cls(n).startsWith('g-row borrow'), node);
const bars = (page, node) => page.all(n => n.attrs.role === 'progressbar', node);
const sentOf = (log, type) => log.sent.filter(s => s.msg.type === type);
const kebabOf = (page, row) => page.all(n => n.tag === 'button' && cls(n) === 'kebab', row)[0];
const stamp = value => new Date(value).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

// 借入目标按授权号成行（resource-model 的行键）：夹具里没写授权号的，答复时用 targetId 补上。
const withGrant = value => (Array.isArray(value?.targets) ? { ...value, targets: value.targets.map(one => ({ grant: one.targetId, ...one })) } : value);
async function open(t, share = {}) {
  const holder = {}, log = { sent: [] };
  const answers = { 'grants.list': () => ({ grants: [] }), 'proxies.list': () => [], 'ledger.list': () => [], 'grants.targets': () => [],
    'agents.list': () => ({ grants: [] }), 'agents.targets': () => [{ id: CLAUDE, title: 'Claude' }], 'borrowed.list': () => ({ targets: [] }),
    'sessions.list': () => ({ granted: [], received: [] }), ...share };
  const coda = {
    machine: A, machines: [A], getState: () => ({}), setState() {}, on() {}, toolbar: async () => {}, header: async () => {},
    async postMessage(msg, options) {
      log.sent.push({ msg, machine: options.machine });
      setImmediate(async () => {
        let reply;
        try { reply = { ok: true, value: withGrant(await answers[msg.type](msg)) }; } catch (e) { reply = { ok: false, error: e.message, effects: e.effects }; }
        holder.page.reply({ type: 'reply', rid: msg.rid, ...reply }, { id: options.machine });
      });
    },
    watch(kind, cb) {
      cb({ type: 'ADDED', entry: { owner: 'a', spec: { author: AUTHOR }, status: { friends: FRIENDS } } });
      return Promise.resolve({ dispose() {} });
    },
    async list() { return []; },
  };
  holder.page = await openPage(t, 'plugins/friends/view/app.mjs', coda);
  await flush();
  return { page: holder.page, log };
}
const detailOf = page => scrims(page)[0];
async function openFriend(page, author) {
  tileOf(page, author).fire('click');
  await flush();
  return detailOf(page);
}

const grantRow = (grant, over = {}) => ({ grant, agent: CLAUDE, createdAt: 1, status: 'available', subject: { kind: 'rootAuthor', key: FRIEND }, ...over });

// 统一表单（好友详情的「授予…」）：选 Agent 后只填展示名；提交按钮在底部固定的确认区。
const formOf = page => scrims(page)[2];
const footButton = (page, form, label) => page.all(n => n.tag === 'button' && n.textContent === label, page.all(n => cls(n) === 'dlg-foot', form)[0])[0];

test('the lend form only asks for the display name: no round limit, UTC window or share box; grant and rename send neither quota nor shareQuota, and the list no longer marks sharing', async t => {
  const lent = [];
  const { page, log } = await open(t, {
    'agents.list': () => ({ grants: lent }),
    'agents.grant': msg => { const made = grantRow('l1', { subject: msg.subject, label: msg.label, holder: 'a' }); lent.push(made); return made; },
    'agents.edit': msg => { Object.assign(lent[0], { label: msg.label }); return lent[0]; },
  });
  const detail = await openFriend(page, FRIEND), form = formOf(page);
  const label = () => page.all(n => n.attrs['aria-label'] === '展示名', form)[0];
  buttonIn(page, detail, '授予…').fire('click');
  await flush();
  buttonIn(page, form, 'Agent').fire('click');
  page.all(n => n.tag === 'button' && cls(n) === 'pick' && n.textContent.includes('出借机：A'), form)[0].fire('click');
  assert.equal(form.hidden, false, 'the new grant form is visible');
  assert.equal(page.all(n => n.tag === 'input' && n.attrs.type === 'checkbox', form).length, 0);
  assert.deepEqual(page.all(n => n.tag === 'input' && n.attrs.type !== 'search', form).map(n => n.attrs['aria-label']), ['展示名'], 'only the display name');
  assert.ok(!form.textContent.includes('向好友分享剩余额度') && !form.textContent.includes('轮次') && form.textContent.includes('剩余套餐额度'));
  label().value = 'Claude 主力';
  label().fire('input', { target: label() });
  footButton(page, form, '借出').fire('click');
  await flush();
  const [made] = sentOf(log, 'agents.grant');
  assert.deepEqual([made.msg.label, made.msg.holder, made.machine], ['Claude 主力', 'a', 'a']);
  assert.ok(!('shareQuota' in made.msg) && !('quota' in made.msg));
  assert.ok(!('requestId' in made.msg), 'the entrance did not declare requestId-idempotent grants: no requestId to pass on to an old holder bridge');
  assert.equal(form.hidden, true);
  const row = () => listRows(page, detail).find(one => one.textContent.includes('Claude 主力'));
  assert.ok(row() && !row().textContent.includes('已分享剩余额度'));

  kebabOf(page, row()).fire('click');
  page.all(n => n.tag === 'button' && n.attrs.role === 'menuitem' && n.textContent.startsWith('修改展示名'), detail)[0].fire('click');
  assert.equal(form.hidden, false, 'the edit form is visible');
  assert.equal(detail.hidden, false, 'the friend detail stays open under the edit form');
  assert.equal(label().value, 'Claude 主力');
  label().value = '写文档';
  label().fire('input', { target: label() });
  footButton(page, form, '保存').fire('click');
  await flush();
  const [edit] = sentOf(log, 'agents.edit');
  assert.deepEqual([edit.msg.grant, edit.msg.label, edit.machine], ['l1', '写文档', 'a']);
  assert.ok(!('shareQuota' in edit.msg) && !('quota' in edit.msg), 'a rename keeps the holder\'s historic quota as it is');
  assert.equal(form.hidden, true);
});

const SHARED = { targetId: 't2', friend: FRIEND, friendName: 'xs', label: 'Claude 主力', agent: 'claude-sdk', available: true, shareQuota: true };
const quotaOf = (over = {}) => ({ status: 'ok', observedAt: Date.UTC(2026, 11, 6, 3, 4), fetchedAt: 1, windows: [], ...over });
const borrowed = targets => ({ 'borrowed.list': () => ({ targets }) });

test('the borrowed block lists only this friend\'s targets: unshared ones say so with no bar or refresh, shared ones show each window with its percentage, bar and local reset time, and the last observation', async t => {
  const reset = '2099-12-07T10:00:00Z';
  const { page } = await open(t, borrowed([
    { targetId: 't1', friend: FRIEND, label: 'Claude 备用', agent: 'claude-sdk', available: true, shareQuota: false, quota: null },
    { ...SHARED, quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.42, resetsAt: reset }, { label: '每周', remainingFraction: null, resetsAt: '2026-12-01T00:00:00Z' }] }) },
    { targetId: 't3', friend: OTHER, label: '别人的', agent: 'claude-sdk', available: true, shareQuota: true, quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.1 }] }) },
  ]));
  const detail = await openFriend(page, FRIEND);
  assert.ok(detail.textContent.includes('借入的 Agent'));
  const [plain, shared, ...rest] = borrowRows(page, detail);
  assert.equal(rest.length, 0);
  assert.ok(!detail.textContent.includes('别人的'));
  assert.ok(plain.textContent.includes('Claude 备用') && plain.textContent.includes('claude-sdk') && plain.textContent.includes('可用') && plain.textContent.includes('对端未提供套餐额度'));
  assert.equal(bars(page, plain).length, 0);
  assert.equal(buttonIn(page, plain, '刷新'), undefined);
  for (const part of ['Claude 主力', 'claude-sdk', '5 小时', '剩余 42%', `重置于 ${stamp(reset)}`, '每周', '未知', `上次观测 ${stamp(Date.UTC(2026, 11, 6, 3, 4))}`]) assert.ok(shared.textContent.includes(part), part);
  // 只有有数值的窗口画条；过了重置点的是「未知」，没有 0% 的条。
  const [bar, ...others] = bars(page, shared);
  assert.equal(others.length, 0);
  assert.equal(bar.attrs['aria-valuenow'], '42');
  assert.equal(page.all(n => cls(n) === 'bar-fill', bar)[0].style.width, '42%');
  assert.ok(!shared.textContent.includes('剩余 0%'));
  assert.ok(buttonIn(page, shared, '刷新'));
});

test('an ordinary borrowed grant shows every window the lender reads (Antigravity) and states plainly when the agent has no quota reading (Codex)', async t => {
  const { page } = await open(t, borrowed([
    { ...SHARED, targetId: 'g', label: 'Antigravity · Studio', agent: 'antigravity', quota: quotaOf({ windows: [
      { label: 'Gemini 5 小时', remainingFraction: 0.4 }, { label: 'Claude 5 小时', remainingFraction: 0.7 }, { label: 'Gemini 每周', remainingFraction: 0.9 }] }) },
    { ...SHARED, targetId: 'c', label: 'Codex · Studio', agent: 'codex', quota: { status: 'unavailable', reason: 'unsupported', windows: [], fetchedAt: 2 } },
  ]));
  const [agy, codex] = borrowRows(page, await openFriend(page, FRIEND));
  for (const part of ['Gemini 5 小时', '剩余 40%', 'Claude 5 小时', '剩余 70%', 'Gemini 每周', '剩余 90%']) assert.ok(agy.textContent.includes(part), part);
  assert.equal(bars(page, agy).length, 3);
  assert.ok(codex.textContent.includes('这个 Agent 不提供额度'));
  assert.equal(bars(page, codex).length, 0);
});

test('a block with no borrowed target for this friend is not drawn; a failed read says so', async t => {
  const none = await open(t, borrowed([{ targetId: 't3', friend: OTHER, label: '别人的', agent: 'x', available: true, shareQuota: false, quota: null }]));
  assert.ok(!(await openFriend(none.page, FRIEND)).textContent.includes('借入的 Agent'));
});

test('a failed borrowed read is told on the detail', async t => {
  const { page } = await open(t, { 'borrowed.list': () => { throw new Error('模块没准备好'); } });
  assert.ok((await openFriend(page, FRIEND)).textContent.includes('读不到借入的 Agent：模块没准备好'));
});

test('the borrowed block states why there is no number: denied, offline, nothing to share, expired; an offline read keeps the last observation with a gentle failure note', async t => {
  const { page } = await open(t, borrowed([
    { ...SHARED, targetId: 'a', label: '甲', quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.5 }], error: { code: 'offline', at: 2 } }) },
    { ...SHARED, targetId: 'b', label: '乙', quota: { status: 'failed', windows: [], error: { code: 'timeout', at: 2 }, fetchedAt: 2 } },
    { ...SHARED, targetId: 'c', label: '丙', quota: { status: 'unavailable', reason: 'empty', windows: [], fetchedAt: 2 } },
    { ...SHARED, targetId: 'd', label: '丁', quota: { status: 'unavailable', reason: 'expired', windows: [], fetchedAt: 2 } },
    { ...SHARED, targetId: 'e', label: '戊', quota: { status: 'denied', reason: 'forbidden', windows: [], fetchedAt: 2 } },
  ]));
  const detail = await openFriend(page, FRIEND);
  const [kept, failed, empty, expired, denied] = borrowRows(page, detail);
  assert.ok(kept.textContent.includes('剩余 50%') && kept.textContent.includes('刷新失败') && kept.textContent.includes('上次观测'));
  assert.ok(failed.textContent.includes('暂时读不到') && bars(page, failed).length === 0 && !failed.textContent.includes('刷新失败'));
  assert.ok(empty.textContent.includes('暂无可分享额度'));
  assert.ok(expired.textContent.includes('已过期，刷新后更新'));
  assert.ok(denied.textContent.includes('出借方没有开放额度') && bars(page, denied).length === 0);
  for (const row of [failed, empty, expired, denied]) assert.ok(!row.textContent.includes('上次观测'), row.textContent);
});

test('refresh asks the module for that target with force, is disabled while it runs and sends once, then shows the new reading; a failure is shown on the row', async t => {
  const wait = deferred();
  let reading = SHARED;
  const { page, log } = await open(t, { ...borrowed([{ ...SHARED, quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.42 }] }) }]),
    'borrowed.refresh': async msg => { if (!msg.force) return { targets: [{ ...SHARED, quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.42 }] }) }], records: [] }; const next = await wait.promise; return { targets: [next], records: [] }; } });
  const detail = await openFriend(page, FRIEND);
  buttonIn(page, borrowRows(page, detail)[0], '刷新').fire('click');
  await flush();
  assert.deepEqual(sentOf(log, 'borrowed.refresh').map(s => [s.msg.targetId, s.msg.force, s.machine]), [['t2', false, 'a'], ['t2', true, 'a']]);
  const busy = buttonIn(page, borrowRows(page, detail)[0], '刷新中…');
  assert.ok(busy && 'disabled' in busy.attrs);
  busy.fire('click');
  await flush();
  assert.equal(sentOf(log, 'borrowed.refresh').length, 2);
  reading = { ...SHARED, quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.8 }] }) };
  wait.resolve(reading);
  await flush();
  assert.ok(borrowRows(page, detail)[0].textContent.includes('剩余 80%') && !borrowRows(page, detail)[0].textContent.includes('剩余 42%'));
  assert.ok(buttonIn(page, borrowRows(page, detail)[0], '刷新'));
});

test('a refresh the module refuses leaves the old reading and says why on the row', async t => {
  const { page } = await open(t, { ...borrowed([{ ...SHARED, quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.42 }] }) }]),
    'borrowed.refresh': () => { throw new Error('好友桥不可用'); } });
  const detail = await openFriend(page, FRIEND);
  buttonIn(page, borrowRows(page, detail)[0], '刷新').fire('click');
  await flush();
  const row = borrowRows(page, detail)[0];
  assert.ok(row.textContent.includes('剩余 42%') && row.textContent.includes('刷新没成功：好友桥不可用'));
});

test('opening the detail reads shared targets that were never observed in the background, without a forced refresh and without holding the first paint', async t => {
  const wait = deferred();
  const { page, log } = await open(t, { ...borrowed([{ ...SHARED, quota: null }, { ...SHARED, targetId: 't4', shareQuota: false, quota: null }]),
    'borrowed.refresh': async msg => { await wait.promise; return { targets: [{ ...SHARED, quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.3 }] }) }], records: [] }; } });
  const detail = await openFriend(page, FRIEND);
  assert.deepEqual(sentOf(log, 'borrowed.refresh').map(s => [s.msg.targetId, s.msg.force]), [['t2', false]]);
  assert.ok(detail.textContent.includes('借入的 Agent') && borrowRows(page, detail)[0].textContent.includes('正在读取'));
  wait.resolve();
  await flush();
  assert.ok(borrowRows(page, detail)[0].textContent.includes('剩余 30%'));
});

test('reopening the detail refreshes shared targets that already have an old reading or a failed one, without force, and shows the update', async t => {
  const old = quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.42 }] });
  const failed = quotaOf({ status: 'failed', windows: [], error: { code: 'offline', at: 1 } });
  const { page, log } = await open(t, { ...borrowed([{ ...SHARED, quota: old }, { ...SHARED, targetId: 't5', quota: failed }, { ...SHARED, targetId: 'o1', friend: OTHER, quota: old }]),
    'borrowed.refresh': msg => ({ targets: [{ ...SHARED, targetId: msg.targetId, quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: msg.targetId === 't2' ? 0.9 : 0.7 }] }) }], records: [] }) });
  const detail = await openFriend(page, FRIEND);
  assert.deepEqual(sentOf(log, 'borrowed.refresh').map(s => [s.msg.targetId, s.msg.force]), [['t2', false], ['t5', false]]);
  assert.ok(detail.textContent.includes('剩余 70%') || detail.textContent.includes('剩余 90%'));
});

test('answers that arrive after the detail was closed or switched to another friend are dropped: the new friend\'s block never shows the old one\'s targets, and a late failure writes nothing', async t => {
  const first = deferred(), second = deferred();
  const lists = [first, second];
  const mine = { ...SHARED, label: '我的甲', quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.5 }] }) };
  const theirs = { targetId: 'o1', friend: OTHER, friendName: 'yy', label: '乙的', agent: 'claude-sdk', available: true, shareQuota: false, quota: null };
  const { page } = await open(t, { 'borrowed.list': () => lists.shift().promise });
  tileOf(page, FRIEND).fire('click');
  await flush();
  const detail = detailOf(page);
  // 第一位好友的读取还没回来就关掉，打开第二位。
  buttonIn(page, detail, '完成').fire('click');
  tileOf(page, OTHER).fire('click');
  await flush();
  second.resolve({ targets: [theirs] });
  await flush();
  assert.deepEqual(borrowRows(page, detail).map(row => row.textContent.includes('乙的')), [true]);
  first.resolve({ targets: [mine, { ...theirs, label: '不该出现', quota: null }] });
  await flush();
  assert.deepEqual(borrowRows(page, detail).map(row => row.textContent.includes('乙的')), [true], 'the late answer changed nothing');
  assert.ok(!detail.textContent.includes('我的甲') && !detail.textContent.includes('不该出现'));
});

test('a refresh that fails after the detail was closed and reopened writes no failure on the new detail', async t => {
  const late = deferred();
  const { page, log } = await open(t, { ...borrowed([{ ...SHARED, quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.5 }] }) }]), 'borrowed.refresh': () => late.promise });
  const first = await openFriend(page, FRIEND);
  assert.equal(sentOf(log, 'borrowed.refresh').length, 1, 'the on-open refresh is the one in flight');
  buttonIn(page, first, '完成').fire('click');
  const again = await openFriend(page, FRIEND);
  late.reject(new Error('好友桥不可用'));
  await flush();
  assert.ok(!again.textContent.includes('刷新没成功'));
  assert.ok(buttonIn(page, borrowRows(page, again)[0], '刷新'), 'the button is usable again');
});

test('a window whose reset point has passed is shown as unknown with no bar, even from an older snapshot, and the open detail re-reads the local cache (never the remote) so it flips by itself', async t => {
  const reset = '2026-12-07T10:00:00Z';
  let now = Date.parse('2026-12-07T09:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const { page, log } = await open(t, borrowed([{ ...SHARED, quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.42, resetsAt: reset }] }) }]));
  const detail = await openFriend(page, FRIEND);
  assert.equal(bars(page, detail).length, 1);
  assert.ok(detail.textContent.includes('剩余 42%'));
  const reads = sentOf(log, 'borrowed.list').length;
  now = Date.parse('2026-12-07T10:00:00Z');
  for (const fn of page.intervals) await fn();
  await flush();
  assert.ok(sentOf(log, 'borrowed.list').length > reads, 'the cache was read again');
  assert.equal(sentOf(log, 'borrowed.refresh').length, 1, 'only the on-open refresh; the re-read sends none');
  assert.equal(bars(page, detail).length, 0);
  assert.ok(borrowRows(page, detail)[0].textContent.includes('未知') && !detail.textContent.includes('剩余 42%') && !detail.textContent.includes('剩余 0%'));
});

test('the background read never refreshes another friend\'s target: opening a friend with no borrowed target sends no refresh', async t => {
  const other = { ...SHARED, targetId: 'o1', friend: OTHER, quota: null };
  const none = await open(t, borrowed([other]));
  await openFriend(none.page, FRIEND);
  assert.equal(sentOf(none.log, 'borrowed.refresh').length, 0);
});

test('a friend with an unobserved shared target refreshes only their own, not another friend\'s', async t => {
  const other = { ...SHARED, targetId: 'o1', friend: OTHER, quota: null };
  const wait = deferred();
  const { page, log } = await open(t, { ...borrowed([other, { ...SHARED, quota: null }]), 'borrowed.refresh': async () => { await wait.promise; return { targets: [] }; } });
  await openFriend(page, FRIEND);
  assert.deepEqual(sentOf(log, 'borrowed.refresh').map(s => s.msg.targetId), ['t2']);
  wait.resolve();
  await flush();
});

test('the first refresh finishing after the detail was closed and reopened on the same friend still brings the new reading, by reading the cache again', async t => {
  const wait = deferred();
  let target = { ...SHARED, quota: null };
  const { page, log } = await open(t, { 'borrowed.list': () => ({ targets: [target] }), 'borrowed.refresh': async () => { await wait.promise; return { targets: [target] }; } });
  const first = await openFriend(page, FRIEND);
  assert.equal(sentOf(log, 'borrowed.refresh').length, 1);
  buttonIn(page, first, '完成').fire('click');
  const again = await openFriend(page, FRIEND);
  assert.ok(borrowRows(page, again)[0].textContent.includes('正在读取') || borrowRows(page, again)[0].textContent.includes('尚未读取'));
  target = { ...SHARED, quota: quotaOf({ windows: [{ label: '5 小时', remainingFraction: 0.64 }] }) };
  wait.resolve();
  await flush();
  assert.ok(borrowRows(page, again)[0].textContent.includes('剩余 64%'));
  assert.equal(sentOf(log, 'borrowed.refresh').length, 1, 'the re-read does not refresh again');
});

test('a relayed packet whose upstream is unavailable says so on the card, with this share\'s own remaining and nothing of the upstream', async t => {
  const { page } = await open(t, borrowed([{ targetId: 'p', friend: FRIEND, label: '转来的 Claude', agent: 'claude-sdk', available: true, shareQuota: false, grantKind: 'packet', quota: null,
    packet: { expiresAt: Date.now() + 3 * 86_400_000, budgetMicroUsd: 500_000, spentMicroUsd: 0, remainingMicroUsd: 500_000, status: 'upstream_unavailable', fetchedAt: 1 } }]));
  const [row] = borrowRows(page, await openFriend(page, FRIEND));
  assert.ok(row.textContent.includes('剩余 $0.50') && row.textContent.includes('上游不可用'), row.textContent);
});

test('a borrowed packet\'s badge follows the same live status as its body: used up, paused for audit, expired and upstream unavailable are never shown as available', async t => {
  const at = Date.now(), packetOf = (id, over) => ({ targetId: id, friend: FRIEND, label: `红包 ${id}`, agent: 'claude-sdk', available: true, shareQuota: false, grantKind: 'packet', quota: null,
    packet: { expiresAt: at + 3 * 86_400_000, budgetMicroUsd: 500_000, spentMicroUsd: 0, remainingMicroUsd: 500_000, status: 'active', fetchedAt: 1, ...over } });
  const { page } = await open(t, borrowed([
    packetOf('ok', {}),
    packetOf('used', { status: 'exhausted', spentMicroUsd: 500_000, remainingMicroUsd: 0 }),
    packetOf('audit', { status: 'paused_audit' }),
    packetOf('expired', { status: 'expired' }),
    packetOf('clock', { expiresAt: at - 1000 }),
    packetOf('upstream', { status: 'upstream_unavailable' }),
  ]));
  const rows = borrowRows(page, await openFriend(page, FRIEND));
  const badges = rows.map(row => page.all(n => n.tag === 'span' && cls(n).startsWith('badge '), row)[0]);
  assert.deepEqual(badges.map(n => [n.textContent, cls(n)]), [
    ['可用', 'badge bound'],
    ['已用完', 'badge pending'],
    ['待核算，已暂停', 'badge conflict'],
    ['已过期', 'badge pending'],
    ['已过期', 'badge pending'],
    ['上游不可用', 'badge conflict'],
  ]);
  assert.ok(rows[4].textContent.includes('已过期'), '正文同样按时钟说已过期');
});

test('a borrowed packet with no expiry read yet is not called expired', async t => {
  for (const expiresAt of [null, undefined]) {
    const { page } = await open(t, borrowed([{ targetId: 'p', friend: FRIEND, label: '红包 p', agent: 'claude-sdk', available: true, shareQuota: false, grantKind: 'packet', quota: null,
      packet: { expiresAt } }]));
    const [row] = borrowRows(page, await openFriend(page, FRIEND));
    const badge = page.all(n => n.tag === 'span' && cls(n).startsWith('badge '), row)[0];
    assert.deepEqual([badge.textContent, cls(badge)], ['可用', 'badge bound'], String(expiresAt));
    assert.ok(!row.textContent.includes('已过期'), row.textContent);
  }
});

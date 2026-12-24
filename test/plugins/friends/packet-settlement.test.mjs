// 红包结算（lib/packet-settlement.mjs）：对着替身 Core 的 coda/usage@1 结算操作跑。待结算按游标翻页、确认后从 Core 的待结算里拿掉；
// 迟到补账、人工核销、撤权先 advance-grant-revision 再落账，按授权串行。
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openPacketStore } from '../../../plugins/friends/lib/packet-store.mjs';
import { STOP_WAIT_MS, createPacketSettlement, priceUsage, settleKey } from '../../../plugins/friends/lib/packet-settlement.mjs';

const key = c => `ed25519:${c.repeat(64)}`;
const PACKET = '00000000-0000-4000-8000-0000000000a1', PROVIDER = 'runtime-1';
const PRICES = { version: 'test-v1', table: { 'claude-opus-5-5': [15, 75, 1.5, 18.75] } };
const prices = { current: async () => PRICES, refresh: async () => PRICES };
const usage = (input, model = 'claude-opus-5-5') => ({ input, output: 0, cacheRead: 0, cacheWrite: 0, served: model });

async function setup(t, { shares = 3, budget = 5_000_000 } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'friends-settle-'));
  const store = openPacketStore(dir, { now: () => 1_000 });
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.createPacket({ packetId: PACKET, issuerRoot: key('a'), issuerMachine: key('b'), sourceId: 'agent-1', agentName: 'Claude', perShareMicroUsd: budget,
    shares, issuedAt: 1_000, expiresAt: 10_000_000_000_000, code: 'x' });
  const grants = Array.from({ length: shares }, (_, at) => store.claim({ packetId: PACKET, rootAuthor: key(String(at + 1)), granteeMachine: key('9'), providerId: PROVIDER }).grant.grantId);
  return { dir, store, grants };
}

// 替身 Core：pending 是待结算（按 providerId、executionId 排序翻页），confirm 后拿掉（同一 changeKey 幂等给回同一版本）；
// executions 是复查时答的执行记录，execution 照 Core 的契约答 { fact }；log 按先后记下每个操作。
function core({ pending = [], executions = {}, advance } = {}) {
  const fake = { pending: [...pending], executions, log: [], revision: 0, listeners: new Set(), seq: 1, confirmed: new Map() };
  const order = item => `${item.providerId}\0${item.executionId}`;
  fake.coda = {
    get: async ref => (assert.equal(ref.kind, 'coda/usage@1'), { spec: { capabilities: { grantSettlement: true } }, status: { settlementSeq: fake.seq } }),
    async query(ref, operation, input) {
      fake.log.push([operation, structuredClone(input)]);
      if (operation === 'pending-settlements') {
        const sorted = fake.pending.sort((a, b) => (order(a) < order(b) ? -1 : 1)), from = input.after ? sorted.findIndex(item => order(item) > order(input.after)) : 0;
        const rest = from < 0 ? [] : sorted.slice(from), page = rest.slice(0, input.limit), last = page.at(-1);
        return { settlements: structuredClone(page), more: rest.length > page.length, nextCursor: rest.length > page.length ? { providerId: last.providerId, executionId: last.executionId } : null };
      }
      if (operation === 'execution') return { fact: fake.onExecution?.(input) ?? fake.executions[input.executionId] ?? null };
      throw new Error(`unexpected ${operation}`);
    },
    async call(ref, operation, input) {
      fake.log.push([operation, structuredClone(input)]);
      if (operation === 'confirm-settlement') {
        const alreadySettled = fake.confirmed.has(input.changeKey);
        if (!alreadySettled) fake.confirmed.set(input.changeKey, ++fake.revision);
        fake.pending = fake.pending.filter(item => !(item.providerId === input.providerId && item.executionId === input.executionId));
        if (fake.dropReceipt?.(input)) throw Object.assign(new Error('回执丢了'), { code: 'peer_offline' });
        return { revision: fake.confirmed.get(input.changeKey), alreadySettled };
      }
      if (operation === 'advance-grant-revision') return advance ? advance(input, fake) : { revision: ++fake.revision, applied: true };
      throw new Error(`unexpected ${operation}`);
    },
    async watch(kind, listener) { fake.listeners.add(listener); return { dispose: () => fake.listeners.delete(listener) }; },
  };
  fake.bump = () => { fake.seq++; for (const listener of fake.listeners) listener({ type: 'MODIFIED', entry: { status: { settlementSeq: fake.seq } } }); };
  return fake;
}
const item = (grant, executionId, more = {}) => ({ providerId: PROVIDER, executionId, authorizationId: grant, state: 'completed', startedAt: 1, endedAt: 2, usage: null, settledRevision: 0, ...more });
const ops = (fake, name) => fake.log.filter(([operation]) => operation === name).map(([, input]) => input);

test('priceUsage freezes per-model prices, sums a breakdown and counts fallback-priced tokens as unpriced', () => {
  assert.deepEqual(priceUsage(usage(1000), PRICES), { microUsd: 15_000, priceSource: 'exact', priceVersion: 'test-v1', rates: [{ model: 'claude-opus-5-5', rates: [15, 75, 1.5, 18.75] }], unpricedTokens: 0 });
  const mixed = priceUsage({ asked: 'claude-opus-5-5', breakdown: [usage(1000), { input: 10, output: 20, served: 'mystery-model' }] }, PRICES);
  assert.equal(mixed.priceSource, 'fallback');
  assert.equal(mixed.unpricedTokens, 30);
  assert.equal(mixed.microUsd, 15_000 + 10 * 15 + 20 * 75);
  assert.equal(mixed.priceVersion, 'fallback:v1,test-v1');
});

test('startup pages through every pending settlement with the cursor; a proven not_started round is a zero charge and is confirmed', async t => {
  const { store, grants: [grant] } = await setup(t);
  const fake = core({ pending: Array.from({ length: 450 }, (_, at) => item(grant, `e${String(at).padStart(3, '0')}`, { state: 'not_started' })) });
  const settlement = createPacketSettlement(fake.coda, { store, prices });
  t.after(() => settlement.stop());
  await settlement.start();
  const pages = ops(fake, 'pending-settlements');
  assert.deepEqual(pages.map(input => input.limit), [200, 200, 200]);
  assert.deepEqual(pages.map(input => input.after?.executionId ?? null), [null, 'e199', 'e399']);
  assert.equal(fake.pending.length, 0, '每一笔都确认了');
  assert.equal(store.charges(grant, 'zero_not_started').length, 450);
  assert.equal(store.grant(grant).spentMicroUsd, 0);
  assert.equal(store.grant(grant).settledRevision, 450);
  assert.deepEqual(ops(fake, 'confirm-settlement')[0], { providerId: PROVIDER, executionId: 'e000', authorizationId: grant, changeKey: settleKey(PROVIDER, 'e000') });
  // 不是红包授权的待结算不碰。
  fake.pending.push(item('00000000-0000-4000-8000-0000000000ff', 'x1', { usage: usage(1) }));
  fake.bump();
  await settlement.drain();
  assert.equal(fake.pending.length, 1);
});

test('usage is charged at once; a missing usage is recorded as pending_recheck first, then rechecked: usage or not_started settles it, neither leaves it unresolved', async t => {
  const { store, grants: [grant] } = await setup(t);
  const fake = core({ pending: [item(grant, 'a-usage', { usage: usage(1000) }), item(grant, 'b-late-usage'), item(grant, 'c-not-started'), item(grant, 'd-none'), item(grant, 'e-none')] });
  const settling = [];
  fake.onExecution = input => {
    assert.equal(input.refresh, true, '复查都带 refresh');
    // 已记成 unresolved 的是扫完之后对待核算轮次的迟到补账复查。
    if (store.charge(grant, PROVIDER, input.executionId).state === 'unresolved') return { state: 'unknown' };
    assert.equal(store.charge(grant, PROVIDER, input.executionId).state, 'pending_recheck', '复查前先落 pending_recheck');
    settling.push(input.executionId);
    return { 'b-late-usage': { state: 'completed', usage: usage(2000) }, 'c-not-started': { state: 'not_started' } }[input.executionId] ?? { state: 'unknown' };
  };
  const settlement = createPacketSettlement(fake.coda, { store, prices });
  t.after(() => settlement.stop());
  await settlement.start();
  const state = id => store.charge(grant, PROVIDER, id);
  assert.deepEqual([state('a-usage').state, state('a-usage').microUsd, state('a-usage').priceVersion], ['settled', 15_000, 'test-v1']);
  assert.deepEqual([state('b-late-usage').state, state('b-late-usage').microUsd], ['settled', 30_000]);
  assert.equal(state('c-not-started').state, 'zero_not_started');
  assert.deepEqual([state('d-none').state, state('e-none').state], ['unresolved', 'unresolved']);
  assert.deepEqual(settling, ['b-late-usage', 'c-not-started', 'd-none', 'e-none']);
  const after = store.grant(grant);
  assert.deepEqual([after.spentMicroUsd, after.unresolvedCount, after.status], [45_000, 2, 'paused_audit'], '两笔都查不到才暂停');
  assert.equal(fake.pending.length, 0, '待核算的照样确认，释放 Core 的占位');
});

test('one unresolved round lets the grant go on; a confirmed round is not charged twice when Core lists it again', async t => {
  const { store, grants: [grant] } = await setup(t);
  const fake = core({ pending: [item(grant, 'only-none')] });
  const settlement = createPacketSettlement(fake.coda, { store, prices });
  t.after(() => settlement.stop());
  await settlement.start();
  assert.deepEqual([store.grant(grant).unresolvedCount, store.grant(grant).status], [1, 'active']);
  // 落了账、没确认上就崩了：Core 还列着它，重来只补确认。
  store.recordCharge({ grantId: grant, providerId: PROVIDER, executionId: 'crash', state: 'settled', microUsd: 7_000 });
  fake.pending.push(item(grant, 'crash', { usage: usage(9999) }));
  fake.bump();
  await settlement.drain();
  assert.equal(store.grant(grant).spentMicroUsd, 7_000);
  assert.equal(store.charge(grant, PROVIDER, 'crash').confirmed, true);
});

test('an adjustment advances Core first and lands only after the new revision; revoke, late charge and write-off all go that way', async t => {
  const { store, grants: [grant] } = await setup(t);
  const adjusted = [];
  const fake = core({ advance: (input, f) => {
    // 先封旧版：调到这里时本地还没落账。
    assert.equal(store.adjustments(grant).some(one => one.changeKey === input.changeKey), true);
    assert.notEqual(store.grant(grant).status, 'revoked');
    return { revision: ++f.revision + 10, applied: true };
  } });
  const settlement = createPacketSettlement(fake.coda, { store, prices, onAdjusted: (id, kind) => adjusted.push([id, kind]) });
  t.after(() => settlement.stop());
  store.recordCharge({ grantId: grant, providerId: PROVIDER, executionId: 'u1', state: 'unresolved' });
  await settlement.adjust(grant, { kind: 'late_charge', changeKey: 'late:u1', payload: { providerId: PROVIDER, executionId: 'u1', microUsd: 40_000 } });
  assert.deepEqual([store.grant(grant).spentMicroUsd, store.grant(grant).unresolvedCount, store.grant(grant).settledRevision], [40_000, 0, 11]);
  await settlement.adjust(grant, { kind: 'revoke', changeKey: 'revoke:x' });
  assert.deepEqual([store.grant(grant).status, store.grant(grant).settledRevision], ['revoked', 12]);
  assert.deepEqual(ops(fake, 'advance-grant-revision'), [{ authorizationId: grant, changeKey: 'late:u1' }, { authorizationId: grant, changeKey: 'revoke:x' }]);
  assert.deepEqual(adjusted, [[grant, 'late_charge'], [grant, 'revoke']]);
  assert.deepEqual(store.adjustments(), []);
});

test('a crash before Core answers leaves the adjustment pending, and the next start resumes it', async t => {
  const { store, grants: [grant] } = await setup(t);
  const down = core({ advance: () => { throw Object.assign(new Error('Core 不在'), { code: 'peer_offline' }); } });
  const first = createPacketSettlement(down.coda, { store, prices, log: () => {} });
  await assert.rejects(first.adjust(grant, { kind: 'revoke', changeKey: 'revoke:p' }), { code: 'peer_offline' });
  first.stop();
  assert.equal(store.adjustments(grant).length, 1);
  assert.equal(store.grant(grant).status, 'active', '没拿到新版本就不落账');
  const up = core();
  const second = createPacketSettlement(up.coda, { store, prices });
  t.after(() => second.stop());
  await second.start();
  assert.deepEqual(ops(up, 'advance-grant-revision').map(input => input.changeKey), ['revoke:p']);
  assert.equal(store.grant(grant).status, 'revoked');
  assert.deepEqual(store.adjustments(), []);
});

test('revoke after the claimer\'s runtime is gone still lands: advance-grant-revision goes by authorizationId alone', async t => {
  const { store, grants: [grant] } = await setup(t);
  // 宿主契约：按（调用插件, authorizationId）推进；带上已不存在的运行时就拒。
  const fake = core({ advance: (input, f) => {
    if ('providerId' in input) throw Object.assign(new Error('没有这个运行时'), { code: 'forbidden' });
    return { revision: ++f.revision, applied: true };
  } });
  const settlement = createPacketSettlement(fake.coda, { store, prices });
  t.after(() => settlement.stop());
  await settlement.adjust(grant, { kind: 'revoke', changeKey: 'revoke:gone' });
  assert.equal(store.grant(grant).status, 'revoked');
  assert.deepEqual(ops(fake, 'advance-grant-revision'), [{ authorizationId: grant, changeKey: 'revoke:gone' }]);
  assert.deepEqual(store.adjustments(), []);
});

test('two change keys on one grant run one at a time, and a smaller revision answered later never rolls the local revision back', async t => {
  const { store, grants: [grant] } = await setup(t);
  let inflight = 0, most = 0;
  const answers = [9, 7];
  const fake = core({ advance: async () => {
    most = Math.max(most, ++inflight);
    await new Promise(resolve => setTimeout(resolve, 5));
    inflight--;
    return { revision: answers.shift(), applied: true };
  } });
  const settlement = createPacketSettlement(fake.coda, { store, prices });
  t.after(() => settlement.stop());
  store.recordCharge({ grantId: grant, providerId: PROVIDER, executionId: 'u1', state: 'unresolved' });
  store.recordCharge({ grantId: grant, providerId: PROVIDER, executionId: 'u2', state: 'unresolved' });
  await Promise.all([
    settlement.adjust(grant, { kind: 'write_off', changeKey: 'off:u1', payload: { providerId: PROVIDER, executionId: 'u1' } }),
    settlement.adjust(grant, { kind: 'write_off', changeKey: 'off:u2', payload: { providerId: PROVIDER, executionId: 'u2' } }),
  ]);
  assert.equal(most, 1, '同一授权同一时刻只有一笔调整在推进');
  assert.equal(store.grant(grant).settledRevision, 9);
  assert.deepEqual([store.grant(grant).unresolvedCount, store.adjustments().length], [0, 0]);
});

test('a later settlementSeq triggers another scan, the same one does not, and without grantSettlement nothing is scanned', async t => {
  const { store, grants: [grant] } = await setup(t);
  const fake = core();
  const settlement = createPacketSettlement(fake.coda, { store, prices });
  t.after(() => settlement.stop());
  await settlement.start();
  assert.equal(ops(fake, 'pending-settlements').length, 1);
  for (const listener of fake.listeners) listener({ type: 'MODIFIED', entry: { status: { settlementSeq: fake.seq } } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ops(fake, 'pending-settlements').length, 1, '序号没变不扫');
  fake.pending.push(item(grant, 'n1', { usage: usage(100) }));
  fake.bump();
  for (let i = 0; i < 50 && !store.charge(grant, PROVIDER, 'n1')?.confirmed; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(ops(fake, 'pending-settlements').length, 2, '序号变了由订阅触发再扫');
  assert.equal(store.charge(grant, PROVIDER, 'n1').state, 'settled');
  const old = core();
  old.coda.get = async () => ({ spec: {}, status: {} });
  const idle = createPacketSettlement(old.coda, { store, prices });
  await idle.start();
  assert.deepEqual(old.log, []);
  assert.equal(old.listeners.size, 0);
});

test('a confirm that Core committed but whose receipt was lost is replayed with the same change key after a restart, and the local revision catches up', async t => {
  const { store, grants: [grant] } = await setup(t);
  const fake = core({ pending: [item(grant, 'r1', { usage: usage(1000) }), item(grant, 'r2', { state: 'not_started' })] });
  fake.dropReceipt = input => input.executionId === 'r2';
  const first = createPacketSettlement(fake.coda, { store, prices, log: () => {} });
  await first.start();
  first.stop();
  const before = ops(fake, 'confirm-settlement').filter(input => input.executionId === 'r2').length;
  // Core 已经提交了 r2、它也离开了待结算，本地却没收到版本。
  assert.deepEqual([fake.pending.length, fake.revision], [0, 2]);
  assert.deepEqual([store.charge(grant, PROVIDER, 'r2').confirmed, store.grant(grant).settledRevision], [false, 1]);
  fake.dropReceipt = null;
  const restarted = createPacketSettlement(fake.coda, { store, prices });
  t.after(() => restarted.stop());
  await restarted.start();
  const replays = ops(fake, 'confirm-settlement').filter(input => input.executionId === 'r2');
  assert.equal(replays.length, before + 1, '重启后的扫描重放一次');
  assert.ok(replays.every(input => input.changeKey === settleKey(PROVIDER, 'r2')), '同一 changeKey 重放');
  assert.deepEqual([store.charge(grant, PROVIDER, 'r2').confirmed, store.grant(grant).settledRevision], [true, 2], '本地版本追平 Core');
  assert.equal(store.grant(grant).spentMicroUsd, 15_000, '重放不重扣');
});

test('an unresolved round whose usage shows up later in the execution fact gets a late charge through the adjustment path', async t => {
  const { store, grants: [grant] } = await setup(t);
  const fake = core({ pending: [item(grant, 'slow')] });
  const settlement = createPacketSettlement(fake.coda, { store, prices });
  t.after(() => settlement.stop());
  await settlement.start();
  assert.equal(store.charge(grant, PROVIDER, 'slow').state, 'unresolved');
  fake.executions.slow = { providerId: PROVIDER, executionId: 'slow', state: 'completed', usage: usage(2000) };
  await settlement.drain();
  assert.deepEqual(ops(fake, 'advance-grant-revision').map(input => input.changeKey), [`late:${PROVIDER}:slow`]);
  assert.deepEqual([store.charge(grant, PROVIDER, 'slow').state, store.charge(grant, PROVIDER, 'slow').microUsd, store.grant(grant).unresolvedCount], ['settled', 30_000, 0]);
});

// 可手动拨的调度：记下每次排的延迟，fire() 跑排着的那一个。
function manualTimers() {
  const timers = { delays: [], pending: null, cleared: 0 };
  timers.setTimeout = (fn, delay) => { timers.delays.push(delay); timers.pending = fn; return { delay }; };
  timers.clearTimeout = () => { timers.pending = null; timers.cleared++; };
  timers.fire = async () => { const fn = timers.pending; timers.pending = null; fn(); for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  return timers;
}

test('a failed refresh recheck on the only grant is retried with bounded backoff, with no new settlementSeq, until it settles and frees the slot', async t => {
  const { store, grants: [grant] } = await setup(t, { shares: 1 });
  const fake = core({ pending: [item(grant, 'only')] });
  let failures = 6;
  fake.onExecution = input => {
    if (input.refresh && failures-- > 0) throw Object.assign(new Error('Core 暂时答不上'), { code: 'service_unavailable' });
    return input.refresh ? { state: 'completed', usage: usage(1000) } : null;
  };
  const timers = manualTimers();
  const settlement = createPacketSettlement(fake.coda, { store, prices, timers, log: () => {} });
  t.after(() => settlement.stop());
  await settlement.start();
  assert.equal(store.charge(grant, PROVIDER, 'only').state, 'pending_recheck');
  assert.equal(fake.pending.length, 1, '占位还没释放');
  for (let i = 0; i < 5; i++) await timers.fire();
  assert.deepEqual(timers.delays, [2_000, 5_000, 15_000, 30_000, 60_000, 60_000], '2s → 5s → 15s → 30s → 60s 封顶');
  await timers.fire();
  assert.equal(fake.seq, 1, '没有新的 settlementSeq');
  assert.deepEqual([store.charge(grant, PROVIDER, 'only').state, store.charge(grant, PROVIDER, 'only').confirmed], ['settled', true]);
  assert.equal(fake.pending.length, 0, '名额释放了');
  assert.equal(timers.pending, null, '扫干净就不再排');
  assert.equal(timers.delays.length, 6);
});

test('a failed advance is retried by the backoff timer, and stop() clears a pending retry', async t => {
  const { store, grants: [grant] } = await setup(t);
  let down = true;
  const fake = core({ advance: (input, f) => { if (down) throw Object.assign(new Error('Core 不在'), { code: 'peer_offline' }); return { revision: ++f.revision, applied: true }; } });
  const timers = manualTimers();
  const settlement = createPacketSettlement(fake.coda, { store, prices, timers, log: () => {} });
  await assert.rejects(settlement.adjust(grant, { kind: 'revoke', changeKey: 'revoke:p' }), { code: 'peer_offline' });
  assert.deepEqual(timers.delays, [2_000]);
  down = false;
  await timers.fire();
  assert.deepEqual([store.grant(grant).status, store.adjustments().length], ['revoked', 0]);
  down = true;
  store.recordCharge({ grantId: grant, providerId: PROVIDER, executionId: 'x', state: 'unresolved' });
  assert.equal(store.addAdjustment({ grantId: grant, changeKey: 'late:x', kind: 'late_charge', payload: { providerId: PROVIDER, executionId: 'x', microUsd: 1 } }), true);
  await settlement.drain();
  assert.notEqual(timers.pending, null);
  settlement.stop();
  assert.equal(timers.pending, null);
});

test('an unresolved round that Core later proves not_started is written off at zero through the adjustment path and lifts paused_audit', async t => {
  const { store, grants: [grant] } = await setup(t);
  const fake = core({ pending: [item(grant, 'u1'), item(grant, 'u2')] });
  const settlement = createPacketSettlement(fake.coda, { store, prices });
  t.after(() => settlement.stop());
  await settlement.start();
  assert.deepEqual([store.grant(grant).status, store.grant(grant).unresolvedCount], ['paused_audit', 2]);
  fake.executions.u2 = { providerId: PROVIDER, executionId: 'u2', state: 'not_started' };
  await settlement.drain();
  assert.deepEqual(ops(fake, 'advance-grant-revision').map(input => input.changeKey), [`late:${PROVIDER}:u2`], '先升版、再落账');
  const charge = store.charge(grant, PROVIDER, 'u2');
  assert.deepEqual([charge.state, charge.microUsd, charge.priceSource], ['settled', 0, 'not_started']);
  assert.deepEqual([store.grant(grant).status, store.grant(grant).unresolvedCount, store.grant(grant).spentMicroUsd], ['active', 1, 0]);
  assert.deepEqual(store.adjustments(), []);
});

test('a manual write-off that lands while the automatic recheck waits on Core is not overwritten when the recheck comes back with usage', async t => {
  const { store, grants: [grant] } = await setup(t);
  store.recordCharge({ grantId: grant, providerId: PROVIDER, executionId: 'u1', state: 'unresolved' });
  const fake = core();
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { release = resolve; });
  const query = fake.coda.query;
  fake.coda.query = async (ref, operation, input) => {
    if (operation !== 'execution') return query(ref, operation, input);
    entered();
    await gate;
    return { fact: { providerId: PROVIDER, executionId: 'u1', state: 'completed', usage: usage(2000) } };
  };
  const settlement = createPacketSettlement(fake.coda, { store, prices });
  t.after(() => settlement.stop());
  const draining = settlement.drain();
  await waiting;
  // 复查还在等 Core：发放方这时按 $0 核销，先升版再落账。
  assert.equal(await settlement.adjust(grant, { kind: 'write_off', changeKey: `off:${PROVIDER}:u1`, payload: { providerId: PROVIDER, executionId: 'u1' } }), true);
  assert.deepEqual([store.charge(grant, PROVIDER, 'u1').state, store.charge(grant, PROVIDER, 'u1').microUsd], ['settled', 0]);
  release();
  await draining;
  const charge = store.charge(grant, PROVIDER, 'u1');
  assert.deepEqual([charge.state, charge.microUsd, charge.priceSource], ['settled', 0, 'write_off'], '迟到的回执不覆写已核销的这一轮');
  assert.deepEqual([store.grant(grant).spentMicroUsd, store.grant(grant).unresolvedCount], [0, 0]);
  assert.deepEqual(store.adjustments(), []);
  assert.deepEqual(ops(fake, 'advance-grant-revision').map(input => input.changeKey), [`off:${PROVIDER}:u1`], '复查没有再排迟到补账');
});

test('a first start whose read and watch of coda/usage@1 fail transiently recovers by backoff: once subscribed it drains at once and settles what piled up', async t => {
  const { store, grants: [grant] } = await setup(t, { shares: 1 });
  const fake = core();
  const get = fake.coda.get, watch = fake.coda.watch;
  let gets = 1, watches = 1;
  fake.coda.get = async ref => { if (gets-- > 0) throw Object.assign(new Error('Core 暂时不在'), { code: 'peer_offline' }); return get(ref); };
  fake.coda.watch = async (...args) => { if (watches-- > 0) throw Object.assign(new Error('订阅暂时失败'), { code: 'service_unavailable' }); return watch(...args); };
  const timers = manualTimers(), logs = [];
  const settlement = createPacketSettlement(fake.coda, { store, prices, timers, log: text => logs.push(text) });
  t.after(() => settlement.stop());
  await settlement.start();
  assert.deepEqual([fake.listeners.size, ops(fake, 'pending-settlements').length, timers.delays], [0, 0, [2_000]], '读失败：没订阅、没扫，排了退避');
  // 订阅没建起来期间 Core 留了一轮待结算；发包促发一次补订阅（这次订阅失败，退避已排着不再重排）。
  fake.pending.push(item(grant, 'missed', { usage: usage(1000) }));
  settlement.recover();
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([fake.listeners.size, ops(fake, 'pending-settlements').length, timers.delays], [0, 0, [2_000]]);
  assert.equal(logs.length, 2);
  await timers.fire();
  assert.equal(fake.listeners.size, 1, '订阅建起来了');
  assert.deepEqual([store.charge(grant, PROVIDER, 'missed').state, store.charge(grant, PROVIDER, 'missed').confirmed], ['settled', true], '订阅上马上补扫');
  assert.equal(fake.pending.length, 0);
  assert.equal(timers.pending, null, '扫干净不再排');
  // 之后照常由 settlementSeq 触发。
  fake.pending.push(item(grant, 'next', { usage: usage(100) }));
  fake.bump();
  for (let i = 0; i < 50 && !store.charge(grant, PROVIDER, 'next')?.confirmed; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.charge(grant, PROVIDER, 'next').confirmed, true);
  settlement.stop();
  assert.equal(fake.listeners.size, 0, 'stop 撤掉订阅');
});

test('stop() during a failed first start clears the retry and never subscribes later', async t => {
  const { store } = await setup(t, { shares: 1 });
  const fake = core();
  fake.coda.get = async () => { throw Object.assign(new Error('Core 暂时不在'), { code: 'peer_offline' }); };
  const timers = manualTimers();
  const settlement = createPacketSettlement(fake.coda, { store, prices, timers, log: () => {} });
  await settlement.start();
  assert.notEqual(timers.pending, null);
  settlement.stop();
  assert.equal(timers.pending, null);
  settlement.recover();
  await settlement.drain();
  assert.equal(fake.listeners.size, 0);
});

test('rounds paused for audit are rechecked with refresh on a bounded backoff with no new settlementSeq, until Core shows usage or not_started; then paused_audit lifts and the timer stops', async t => {
  const { store, grants: [grant] } = await setup(t, { shares: 1 });
  const fake = core({ pending: [item(grant, 'u1'), item(grant, 'u2')] });
  const timers = manualTimers();
  const settlement = createPacketSettlement(fake.coda, { store, prices, timers, log: () => {} });
  t.after(() => settlement.stop());
  await settlement.start();
  assert.deepEqual([store.grant(grant).status, store.grant(grant).unresolvedCount, fake.pending.length], ['paused_audit', 2, 0], '都确认了、没有待办调整');
  assert.deepEqual(store.adjustments(), []);
  const before = ops(fake, 'execution').length;
  await timers.fire();
  await timers.fire();
  assert.deepEqual(timers.delays, [2_000, 5_000, 15_000], '待核算还在就按退避接着复查');
  const later = ops(fake, 'execution').slice(before);
  assert.equal(later.length, 4, '两轮各复查了两次');
  assert.ok(later.every(input => input.refresh === true), '复查带 refresh');
  assert.equal(fake.seq, 1, '没有新的 settlementSeq');
  fake.executions.u1 = { providerId: PROVIDER, executionId: 'u1', state: 'completed', usage: usage(1000) };
  fake.executions.u2 = { providerId: PROVIDER, executionId: 'u2', state: 'not_started' };
  await timers.fire();
  assert.deepEqual([store.grant(grant).status, store.grant(grant).unresolvedCount, store.grant(grant).spentMicroUsd], ['active', 0, 15_000], '补账后解除暂停');
  assert.deepEqual(ops(fake, 'advance-grant-revision').map(input => input.changeKey), [`late:${PROVIDER}:u1`, `late:${PROVIDER}:u2`]);
  assert.equal(timers.pending, null, '清零后停表');
  assert.equal(timers.delays.length, 3);
});

test('stop() waits for the adjustment Core is answering and starts nothing else; the wait has a limit, after which a late answer lands nothing and complains to no one but its caller', async t => {
  for (const late of [false, true]) {
    const { store, grants: [grant, other] } = await setup(t);
    const receipts = [], timers = manualTimers(), logs = [];
    const fake = core({ advance: () => { const receipt = Promise.withResolvers(); receipts.push(receipt); return receipt.promise; } });
    const settlement = createPacketSettlement(fake.coda, { store, prices, timers, log: text => logs.push(text) });
    await settlement.start();
    const revoking = settlement.adjust(grant, { kind: 'revoke', changeKey: 'revoke:p' });
    revoking.catch(() => {});
    while (!receipts.length) await new Promise(resolve => setImmediate(resolve));
    let stopped = false;
    const stopping = settlement.stop().then(() => { stopped = true; });
    await assert.rejects(settlement.adjust(other, { kind: 'revoke', changeKey: 'revoke:q' }), { code: 'interrupted' });   // 记下了，没去推进。
    assert.deepEqual([receipts.length, stopped, timers.delays.at(-1)], [1, false, STOP_WAIT_MS]);
    if (late) {
      await timers.fire();
      await stopping;
      receipts[0].resolve({ revision: 9 });
      await assert.rejects(revoking, { code: 'interrupted' });
    } else {
      receipts[0].resolve({ revision: 9 });
      await stopping;
      assert.equal(await revoking, true);
    }
    assert.deepEqual([store.adjustments().length, store.grant(grant).status], late ? [2, 'active'] : [1, 'revoked']);
    assert.deepEqual([timers.pending, logs], [null, []]);
  }
});

test('a scan still reading Core when it stops leaves the store alone once the answer is in', async t => {
  const { store } = await setup(t);
  const fake = core(), reading = Promise.withResolvers(), logs = [], { query } = fake.coda;
  fake.coda.query = async (...args) => { await reading.promise; return query(...args); };
  const settlement = createPacketSettlement(fake.coda, { store, prices, timers: manualTimers(), log: text => logs.push(text) });
  const started = settlement.start();
  await new Promise(resolve => setImmediate(resolve));
  await settlement.stop();
  store.close();
  reading.resolve();
  await started;
  assert.deepEqual(logs, []);
});

test('stopping halfway through a grant\'s adjustments ends in interrupted with the rest still queued; the scan and resume cut short by it log nothing', async t => {
  const { store, grants: [grant, scanned] } = await setup(t);
  for (const changeKey of ['revoke:p', 'revoke:q']) store.addAdjustment({ grantId: grant, changeKey, kind: 'revoke' });
  const receipts = [], logs = [], fake = core();
  fake.coda.call = async () => { const receipt = Promise.withResolvers(); receipts.push(receipt); return receipt.promise; };
  const settlement = createPacketSettlement(fake.coda, { store, prices, timers: manualTimers(), log: text => logs.push(text) });
  const adjusting = settlement.runAdjustments(grant), resuming = settlement.resume(), first = settlement.settle(item(scanned, 's1', { state: 'not_started' }));
  adjusting.catch(() => {});
  fake.pending = [item(scanned, 's2', { state: 'not_started' })];
  const started = settlement.start();   // 扫到的 s2 排在 s1 后面。
  while (!ops(fake, 'pending-settlements').length || receipts.length < 2) await new Promise(resolve => setImmediate(resolve));
  const stopping = settlement.stop();
  for (const receipt of receipts) receipt.resolve({ revision: 5 });
  await Promise.all([stopping, first, resuming, started]);
  await assert.rejects(adjusting, { code: 'interrupted', effects: 'some' });
  assert.deepEqual(store.adjustments(grant).map(one => one.changeKey), ['revoke:q']);
  assert.equal(store.charge(scanned, PROVIDER, 's2'), undefined);
  assert.equal(receipts.length, 2, '停下后没有再问 Core');
  assert.deepEqual(logs, []);
});

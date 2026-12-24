// 红包正本（lib/packet-store.mjs）：建库与迁移、抢领（同一根身份幂等、最后一份只给一人、过期撤权领完拒领）、扣款与待核算暂停、调整落账。
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PACKET_DB, openPacketStore } from '../../../plugins/friends/lib/packet-store.mjs';

const key = c => `ed25519:${c.repeat(64)}`;
const ISSUER = key('a'), MACHINE = key('b'), PACKET = '00000000-0000-4000-8000-0000000000a1';
const ROOTS = [key('1'), key('2'), key('3')], DEVICES = [key('4'), key('5')];
const HOUR = 3_600_000;

async function open(t, { shares = 2, clock = { at: 1_000 } } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'friends-packets-'));
  const store = openPacketStore(dir, { now: () => clock.at });
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.createPacket({ packetId: PACKET, issuerRoot: ISSUER, issuerMachine: MACHINE, sourceId: 'agent-1', agentName: 'Claude', perShareMicroUsd: 500_000,
    shares, issuedAt: 1_000, expiresAt: 1_000 + HOUR, code: 'coda-packet-v1:x.y' });
  return { dir, store, clock };
}
const claim = (store, root, device = DEVICES[0]) => store.claim({ packetId: PACKET, rootAuthor: root, granteeMachine: device, providerId: 'runtime-1' });

test('the database is created with the eight tables in WAL and a user_version, and reopening keeps the data', async t => {
  const { dir, store } = await open(t);
  const tables = store.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  assert.deepEqual(tables, ['claims', 'node_tag', 'packet_charges', 'packet_grants', 'packet_outbox', 'packet_requests', 'packets', 'pending_adjustments']);
  assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(store.db.prepare('PRAGMA synchronous').get().synchronous, 2, 'synchronous = FULL：提交即落盘');
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 3);
  claim(store, ROOTS[0]);
  store.close();
  const again = openPacketStore(dir);
  t.after(() => again.close());
  assert.equal(again.packet(PACKET).remainingShares, 1);
  assert.equal(again.grants(PACKET).length, 1);
});

test('a database written by a newer version is refused, not migrated backwards', async t => {
  const { dir, store } = await open(t);
  store.db.exec('PRAGMA user_version = 99');
  store.close();
  assert.throws(() => openPacketStore(dir), { code: 'corrupt' });
});

test('a database that cannot be opened all the way (newer version, failed migration) leaves no connection, and its own error comes out even when closing fails too', async t => {
  for (const [prepare, expected] of [['PRAGMA user_version = 99', { code: 'corrupt' }], ['CREATE TABLE packets (x)', /table packets already exists/]]) {
    for (const closing of [false, true]) {
      const dir = await mkdtemp(join(tmpdir(), 'friends-packets-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const db = new DatabaseSync(join(dir, PACKET_DB));
      db.exec(prepare);
      db.close();
      const { close } = DatabaseSync.prototype, exec = t.mock.method(DatabaseSync.prototype, 'exec');
      const closed = t.mock.method(DatabaseSync.prototype, 'close', function () { close.call(this); if (closing) throw new Error('关不掉'); });
      assert.throws(() => openPacketStore(dir), expected);
      assert.equal(exec.mock.calls[0].this.isOpen, false);
      exec.mock.restore();
      closed.mock.restore();
    }
  }
});

test('one root identity gets one share however many devices claim, and the last share goes to exactly one of several roots', async t => {
  const { store } = await open(t, { shares: 2 });
  const first = claim(store, ROOTS[0], DEVICES[0]);
  assert.equal(first.created, true);
  const again = claim(store, ROOTS[0], DEVICES[1]);
  assert.deepEqual([again.created, again.grant.grantId], [false, first.grant.grantId], '跨设备重复领给回原来那份');
  assert.equal(store.packet(PACKET).remainingShares, 1, '没有扣第二份');
  assert.equal(first.grant.budgetMicroUsd, 500_000);
  assert.equal(first.grant.expiresAt, 1_000 + HOUR);
  // 两个根身份同时抢最后一份：各自走自己的事务，只有一个拿到。
  const results = await Promise.allSettled([ROOTS[1], ROOTS[2]].map(async root => claim(store, root)));
  assert.equal(results.filter(one => one.status === 'fulfilled').length, 1);
  assert.equal(results.find(one => one.status === 'rejected').reason.code, 'exhausted');
  assert.deepEqual([store.packet(PACKET).remainingShares, store.packet(PACKET).status], [0, 'exhausted']);
  assert.equal(store.claims(PACKET).length, 2);
  // 领完以后已领过的人再来照样给回原来那份。
  assert.equal(claim(store, ROOTS[0]).grant.grantId, first.grant.grantId);
  // 每份领取各排一条目录发布。
  assert.deepEqual(store.outbox().map(item => [item.kind, item.subjectRoot]), [['catalog', ROOTS[0]], ['catalog', results.find(one => one.status === 'fulfilled').value.grant.granteeRoot]]);
});

test('a packet that ran out shows exhausted until it expires, then expired like its shares; a revoked one stays revoked', async t => {
  const { store, clock } = await open(t, { shares: 1 });
  const { grant } = claim(store, ROOTS[0]);
  assert.equal(store.packet(PACKET).status, 'exhausted');
  clock.at = 1_000 + HOUR;
  assert.deepEqual([store.packet(PACKET).status, store.grant(grant.grantId).status], ['expired', 'expired'], '领完的到期也是已过期');
  assert.deepEqual(store.packets().map(one => one.status), ['expired'], '发包列表同样');
  store.revokePacket(PACKET);
  assert.notEqual(store.packet(PACKET).status, 'expired', '收回的不改成已过期');
});

test('a second connection on the same file (another process) sees the taken last share inside its own write transaction', async t => {
  const { dir, store, clock } = await open(t, { shares: 1 });
  const other = openPacketStore(dir, { now: () => clock.at });
  t.after(() => other.close());
  const outcomes = [];
  for (const [one, root] of [[store, ROOTS[0]], [other, ROOTS[1]]]) {
    try { outcomes.push(claim(one, root).created); } catch (e) { outcomes.push(e.code); }
  }
  assert.deepEqual(outcomes, [true, 'exhausted']);
  const raw = new DatabaseSync(join(dir, PACKET_DB));
  t.after(() => raw.close());
  assert.equal(raw.prepare('SELECT COUNT(*) AS n FROM packet_grants').get().n, 1);
});

test('an expired, revoked or unknown packet is not claimed and nothing is written', async t => {
  const { store, clock } = await open(t);
  assert.throws(() => store.claim({ packetId: '00000000-0000-4000-8000-0000000000ff', rootAuthor: ROOTS[0], granteeMachine: DEVICES[0], providerId: 'r' }), { code: 'not_found' });
  clock.at = 1_000 + HOUR;
  assert.throws(() => claim(store, ROOTS[0]), { code: 'expired' });
  assert.equal(store.packet(PACKET).status, 'expired');
  clock.at = 2_000;
  const { grant } = claim(store, ROOTS[0]);
  assert.deepEqual(store.revokePacket(PACKET), [grant.grantId]);
  assert.throws(() => claim(store, ROOTS[1]), { code: 'revoked' });
  assert.equal(store.claims(PACKET).length, 1);
  assert.deepEqual(store.adjustments().map(one => [one.grantId, one.kind, one.changeKey]), [[grant.grantId, 'revoke', `revoke:${PACKET}`]]);
  // 收回只排待办：授权要等 Core 推进版本后落账才算撤；这之前红包是 revoking（已停止新领）。
  assert.equal(store.grant(grant.grantId).status, 'active');
  assert.equal(store.packet(PACKET).status, 'revoking');
  assert.deepEqual(store.revokePacket(PACKET), [grant.grantId], '再收回就是重试还没撤完的');
  assert.equal(store.adjustments().length, 1, '同一笔撤权不重复排');
  const applied = store.applyAdjustment({ grantId: grant.grantId, changeKey: `revoke:${PACKET}`, revision: 3 });
  assert.deepEqual([applied.applied, applied.grant.status, applied.grant.settledRevision], [true, 'revoked', 3]);
  assert.equal(store.packet(PACKET).status, 'revoked', '全部落账才是 revoked');
  assert.deepEqual(store.revokePacket(PACKET), []);
  assert.equal(store.agentRow(grant.grantId).revokedAt, 2_000);
  assert.equal(store.outbox().at(-1).kind, 'revoke');
});

test('charges are frozen once: settled spends the budget, unresolved counts and the second one pauses, a late charge resolves it', async t => {
  const { store } = await open(t);
  const { grant: { grantId } } = claim(store, ROOTS[0]);
  const base = { grantId, providerId: 'runtime-1' };
  store.recordCharge({ ...base, executionId: 'e1', state: 'settled', microUsd: 200_000, priceSource: 'exact', priceVersion: 'builtin', rates: [], usage: { input: 1 } });
  store.recordCharge({ ...base, executionId: 'e1', state: 'settled', microUsd: 999_999 });
  assert.equal(store.grant(grantId).spentMicroUsd, 200_000, '同一轮只扣一次');
  store.recordCharge({ ...base, executionId: 'e2', state: 'pending_recheck' });
  store.recordCharge({ ...base, executionId: 'e2', state: 'unresolved' });
  assert.deepEqual([store.grant(grantId).unresolvedCount, store.grant(grantId).status], [1, 'active'], '第一笔待核算还能继续');
  store.recordCharge({ ...base, executionId: 'e3', state: 'unresolved' });
  assert.deepEqual([store.grant(grantId).unresolvedCount, store.grant(grantId).status], [2, 'paused_audit'], '第二笔暂停');
  store.addAdjustment({ grantId, changeKey: 'late:e2', kind: 'late_charge', payload: { providerId: 'runtime-1', executionId: 'e2', microUsd: 100_000 } });
  store.applyAdjustment({ grantId, changeKey: 'late:e2', revision: 5 });
  assert.deepEqual([store.grant(grantId).unresolvedCount, store.grant(grantId).status, store.grant(grantId).spentMicroUsd], [1, 'active', 300_000]);
  store.addAdjustment({ grantId, changeKey: 'off:e3', kind: 'write_off', payload: { providerId: 'runtime-1', executionId: 'e3' } });
  store.applyAdjustment({ grantId, changeKey: 'off:e3', revision: 4 });
  assert.deepEqual([store.grant(grantId).unresolvedCount, store.grant(grantId).settledRevision], [0, 5], '版本只取大');
  store.recordCharge({ ...base, executionId: 'e4', state: 'settled', microUsd: 250_000 });
  assert.deepEqual([store.grant(grantId).status, store.grant(grantId).remainingMicroUsd], ['exhausted', 0]);
});

test('a late charge or write-off is queued and applied only while the round is still unresolved, and never next to another pending one for that round', async t => {
  const { store } = await open(t);
  const { grant: { grantId } } = claim(store, ROOTS[0]);
  const base = { grantId, providerId: 'runtime-1' };
  const late = (executionId, microUsd = 100_000) => ({ grantId, changeKey: `late:${executionId}`, kind: 'late_charge', payload: { providerId: 'runtime-1', executionId, microUsd } });
  const off = executionId => ({ grantId, changeKey: `off:${executionId}`, kind: 'write_off', payload: { providerId: 'runtime-1', executionId } });
  store.recordCharge({ ...base, executionId: 'done', state: 'settled', microUsd: 10_000 });
  assert.equal(store.addAdjustment(late('done')), false, '已结清的不排');
  assert.equal(store.addAdjustment(late('missing')), false, '没有这一轮的不排');
  store.recordCharge({ ...base, executionId: 'e1', state: 'unresolved' });
  assert.equal(store.addAdjustment(late('e1')), true);
  assert.equal(store.addAdjustment(late('e1')), true, '同一 change_key 重复入队照样算排上');
  assert.equal(store.addAdjustment(off('e1')), false, '这一轮已有别的待办');
  assert.deepEqual(store.adjustments(grantId).map(one => one.changeKey), ['late:e1']);
  // 人工核销先落账，后到的迟到补账（例如旧版本留下的待办）落账时跳过并清掉，不覆写 $0。
  store.recordCharge({ ...base, executionId: 'e2', state: 'unresolved' });
  assert.equal(store.addAdjustment(off('e2')), true);
  store.applyAdjustment({ grantId, changeKey: 'off:e2', revision: 3 });
  assert.equal(store.addAdjustment(late('e2')), false, '核销过的不再排补账');
  store.db.prepare('INSERT INTO pending_adjustments (grant_id, change_key, kind, payload_json, created_at) VALUES (?, ?, \'late_charge\', ?, 1)')
    .run(grantId, 'late:e2', JSON.stringify({ providerId: 'runtime-1', executionId: 'e2', microUsd: 90_000 }));
  const skipped = store.applyAdjustment({ grantId, changeKey: 'late:e2', revision: 4 });
  assert.deepEqual([skipped.applied, skipped.grant.settledRevision, skipped.grant.spentMicroUsd], [false, 4, 10_000]);
  assert.deepEqual([store.charge(grantId, 'runtime-1', 'e2').microUsd, store.charge(grantId, 'runtime-1', 'e2').priceSource], [0, 'write_off']);
  assert.deepEqual(store.adjustments(grantId).map(one => one.changeKey), ['late:e1'], '跳过的待办也清掉');
  // 撤权不看轮次。
  assert.equal(store.addAdjustment({ grantId, changeKey: 'revoke:x', kind: 'revoke' }), true);
});

test('revoking a packet nobody claimed is final at once', async t => {
  const { store } = await open(t);
  assert.deepEqual(store.revokePacket(PACKET), []);
  assert.equal(store.packet(PACKET).status, 'revoked');
});

test('a packet forwarding a borrowed target keeps its upstream, transit runtime and lineage immutable; the node tag is random and stable', async t => {
  const clock = { at: 1_000 };
  const { dir, store } = await open(t, { clock });
  const tag = store.nodeTag();
  assert.match(tag, /^[0-9a-f]{32}$/);
  assert.equal(store.nodeTag(), tag);
  assert.throws(() => store.createPacket({ packetId: '00000000-0000-4000-8000-0000000000a2', issuerRoot: ISSUER, issuerMachine: MACHINE, sourceKind: 'borrowed',
    sourceId: 'up-1', agentName: 'Claude', perShareMicroUsd: 10_000, shares: 1, issuedAt: 1_000, expiresAt: 2_000, code: 'c' }), { code: 'invalid_input' }, '没有中转运行时不落盘');
  const forwarded = store.createPacket({ packetId: '00000000-0000-4000-8000-0000000000a2', issuerRoot: ISSUER, issuerMachine: MACHINE, sourceKind: 'borrowed',
    sourceId: 'up-1', transitRuntimeId: 'transit-1', upstreamLineage: ['ab'.repeat(16)], agentName: 'Claude', perShareMicroUsd: 10_000, shares: 1,
    issuedAt: 1_000, expiresAt: 2_000, code: 'c' });
  assert.deepEqual([forwarded.sourceKind, forwarded.sourceId, forwarded.transitRuntimeId, forwarded.upstreamLineage], ['borrowed', 'up-1', 'transit-1', ['ab'.repeat(16)]]);
  assert.equal(store.packet(PACKET).transitRuntimeId, undefined, '原生红包不带中转字段');
  const { grant } = store.claim({ packetId: forwarded.packetId, rootAuthor: ROOTS[0], granteeMachine: DEVICES[0], providerId: 'transit-1' });
  const row = store.agentRow(grant.grantId);
  assert.deepEqual([row.agent, row.sourceKind, row.transitRuntime], ['up-1', 'borrowed', 'transit-1']);
  assert.deepEqual(store.transitSources(), [{ sourceId: 'up-1', transitRuntimeId: 'transit-1', live: true }]);
  store.recordCharge({ grantId: grant.grantId, providerId: 'transit-1', executionId: 'e1', state: 'settled', microUsd: 1 });
  clock.at = 3_000;
  assert.equal(store.transitSources()[0].live, true, '过期但还有没确认的扣款，留着结算');
  store.confirmCharge({ grantId: grant.grantId, providerId: 'transit-1', executionId: 'e1', revision: 1 });
  assert.equal(store.transitSources()[0].live, true, '领取后的目录发布还在 outbox 里');
  for (const item of store.outbox()) store.outboxDone(item.id);
  assert.equal(store.transitSources()[0].live, false);
  // 撤权落账后排的清理待办没做完，中转运行时也要留着。
  store.revokePacket(forwarded.packetId);
  store.applyAdjustment({ grantId: grant.grantId, changeKey: `revoke:${forwarded.packetId}`, revision: 2 });
  const [cleanup] = store.outbox();
  assert.deepEqual([cleanup.kind, store.transitSources()[0].live], ['revoke', true]);
  store.outboxFailed(cleanup.id, new Error('stopIsolated 失败'));
  assert.equal(store.transitSources()[0].live, true);
  store.outboxDone(cleanup.id);
  assert.equal(store.transitSources()[0].live, false);
  store.close();
  const again = openPacketStore(dir);
  t.after(() => again.close());
  assert.equal(again.nodeTag(), tag, '重开不换标记');
});

test('a packet written again under the same packetId with the same core parameters gives back the first one with its share code; other parameters are a conflict', async t => {
  const { store } = await open(t);
  const write = more => store.createPacket({ packetId: PACKET, issuerRoot: ISSUER, issuerMachine: MACHINE, sourceId: 'agent-1', agentName: 'Claude', perShareMicroUsd: 500_000,
    shares: 2, issuedAt: 5_000, expiresAt: 5_000 + HOUR, code: 'coda-packet-v1:later.sig', ...more });
  const again = write();
  assert.deepEqual([again.code, again.issuedAt], ['coda-packet-v1:x.y', 1_000], '给回先落盘的那个与它的分享码');
  assert.equal(store.packets().length, 1);
  assert.deepEqual(store.issued({ packetId: PACKET, sourceId: 'agent-1', perShareMicroUsd: 500_000, shares: 2, durationMs: HOUR }).code, 'coda-packet-v1:x.y');
  assert.equal(store.issued({ packetId: '00000000-0000-4000-8000-0000000000ff', sourceId: 'agent-1', perShareMicroUsd: 500_000, shares: 2, durationMs: HOUR }), null);
  for (const more of [{ shares: 3 }, { perShareMicroUsd: 600_000 }, { sourceId: 'agent-2' }, { expiresAt: 5_000 + 2 * HOUR }]) {
    assert.throws(() => write(more), { code: 'conflict', effects: 'none' }, JSON.stringify(more));
  }
  assert.equal(store.packets().length, 1);
});

test('a request id is written in the same transaction as the packet with the full first answer: a failed insert leaves no record, a replay says so, old records past the keep time are dropped, and a reopened store still reads it', async t => {
  const { dir, store, clock } = await open(t);
  const fields = { issuerRoot: ISSUER, issuerMachine: MACHINE, sourceId: 'agent-1', agentName: 'Claude', perShareMicroUsd: 500_000, issuedAt: 1_000, expiresAt: 1_000 + HOUR, code: 'c' };
  const request = (requestId, fingerprint = 'f') => ({ requestId, operation: 'packets.issue', fingerprint });
  assert.throws(() => store.createPacket({ ...fields, packetId: '00000000-0000-4000-8000-0000000000b1', shares: 0, request: request('bad') }));
  assert.equal(store.requestRecord('bad'), null, 'rolled back with the packet');
  const made = store.createPacket({ ...fields, packetId: '00000000-0000-4000-8000-0000000000b2', shares: 3, request: request('ok') });
  assert.deepEqual([made.replayed, made.outcome.code, made.outcome.shares, made.outcome.totalMicroUsd, made.outcome.expiresAt], [false, 'c', 3, 1_500_000, 1_000 + HOUR]);
  assert.deepEqual(store.requestRecord('ok'), { requestId: 'ok', operation: 'packets.issue', fingerprint: 'f', outcome: made.outcome, createdAt: 1_000 });
  // 同号再写：给回记下的回答，不插第二个；同号不同指纹是 conflict。
  assert.deepEqual(store.createPacket({ ...fields, packetId: '00000000-0000-4000-8000-0000000000b3', shares: 1, request: request('ok') }), { replayed: true, outcome: made.outcome });
  assert.equal(store.packet('00000000-0000-4000-8000-0000000000b3'), undefined, 'no second packet');
  assert.throws(() => store.createPacket({ ...fields, packetId: '00000000-0000-4000-8000-0000000000b3', shares: 1, request: request('ok', 'g') }), { code: 'conflict' });
  const again = openPacketStore(dir, { now: () => clock.at });
  t.after(() => again.close());
  assert.deepEqual(again.requestRecord('ok').outcome, made.outcome);
  clock.at += 31 * 24 * HOUR;
  store.createPacket({ ...fields, packetId: '00000000-0000-4000-8000-0000000000b4', shares: 1, issuedAt: clock.at, expiresAt: clock.at + HOUR, request: request('later') });
  assert.equal(store.requestRecord('ok'), null, 'kept 30 days, then dropped: lookup says not found');
});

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

test('the database is created with the six tables in WAL and a user_version, and reopening keeps the data', async t => {
  const { dir, store } = await open(t);
  const tables = store.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
  assert.deepEqual(tables, ['claims', 'packet_charges', 'packet_grants', 'packet_outbox', 'packets', 'pending_adjustments']);
  assert.equal(store.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, 1);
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

test('revoking a packet nobody claimed is final at once', async t => {
  const { store } = await open(t);
  assert.deepEqual(store.revokePacket(PACKET), []);
  assert.equal(store.packet(PACKET).status, 'revoked');
});

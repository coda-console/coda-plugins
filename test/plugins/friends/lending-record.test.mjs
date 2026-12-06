// 借用对照 friends/agent-lending@1：出借授权对上好友与额度，借入目标对上好友，目标撤回后历史对照仍可读，没变不重写。
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LENDING_RECORD_KIND, createLendingRecord, lendingStatus, mergeBorrowed } from '../../../plugins/friends/lib/lending-record.mjs';

const PAL = `ed25519:${'1'.repeat(64)}`, KEY = `ed25519:${'c'.repeat(64)}`, OTHER = `ed25519:${'2'.repeat(64)}`;
const AGENT = '11111111-1111-4111-8111-111111111111', RUNTIME = '22222222-2222-4222-8222-222222222222', RUNTIME2 = '33333333-3333-4333-8333-333333333333';
const quota = { from: 100, to: 200, limit: 50, totalLimit: 500 };
const grant = (over = {}) => ({ id: 'g-1', type: 'agent', holder: { machine: KEY }, agent: AGENT, createdAt: 1, subject: { kind: 'rootAuthor', key: PAL }, label: '', ...over });

test('a grant to a friend maps its authorization to the friend, the agent name and the quota; a revoked one stays for the history', () => {
  const names = new Map([[AGENT, 'Claude Code']]);
  const status = lendingStatus({ grants: [grant({ quota }), grant({ id: 'g-2', label: '给小王', revokedAt: 9 })], names, borrowed: [] });
  assert.deepEqual(status.lent, [
    { authorizationId: 'g-1', friend: PAL, subject: 'rootAuthor', agent: AGENT, title: 'Claude Code', quota },
    { authorizationId: 'g-2', friend: PAL, subject: 'rootAuthor', agent: AGENT, title: '给小王', revokedAt: 9 },
  ]);
});

test('an old grant to a machine key reads as a machine subject', () => {
  const { subject: _, label: __, ...old } = grant();
  const status = lendingStatus({ grants: [{ ...old, grantee: OTHER }], names: new Map(), borrowed: [] });
  assert.deepEqual(status.lent, [{ authorizationId: 'g-1', friend: OTHER, subject: 'machine', agent: AGENT, title: '' }]);
});

test('a borrowed target maps the lender runtime to the friend; gone from the catalog it stays, unavailable', () => {
  const first = mergeBorrowed({}, [{ providerId: RUNTIME, friend: PAL, agent: 'claude-sdk', title: 'Claude · 小王的 Mac' }], 1);
  assert.deepEqual(first.borrowed, [{ providerId: RUNTIME, friend: PAL, agent: 'claude-sdk', title: 'Claude · 小王的 Mac', available: true }]);
  const later = mergeBorrowed(first.saved, [{ providerId: RUNTIME2, friend: OTHER, agent: 'codex', title: 'Codex' }], 2);
  assert.deepEqual(later.borrowed.map(one => [one.providerId, one.friend, one.available]), [[RUNTIME, PAL, false], [RUNTIME2, OTHER, true]]);
  // 没变的项留着原来的 seenAt：文件不跟着每次刷新重写。
  assert.equal(mergeBorrowed(first.saved, [{ providerId: RUNTIME, friend: PAL, agent: 'claude-sdk', title: 'Claude · 小王的 Mac' }], 5).saved[RUNTIME].seenAt, 1);
});

test('the record is written once per change, keeps what was seen across restarts, and lists nothing without a store', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'friends-lending-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const puts = [];
  const coda = { put: async (ref, record) => { puts.push([ref, record]); return { id: 'r', owner: 'm' }; },
    get: async ref => (ref.id === AGENT ? { spec: { agent: 'claude-sdk', title: 'Claude Code' } } : null) };
  let catalog = [{ providerId: RUNTIME, friend: PAL, agent: 'claude-sdk', title: 'Claude' }];
  const timers = { setTimeout: () => null, clearTimeout: () => {} };
  const record = createLendingRecord(coda, { dir, grants: async () => [grant({ quota })], borrowed: () => catalog, timers, now: () => 1 });
  await record.start();
  await record.refresh();
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0][0], { kind: LENDING_RECORD_KIND, key: 'local' });
  assert.equal(puts[0][1].status.lent[0].title, 'Claude Code');
  assert.deepEqual(puts[0][1].status.borrowed, [{ providerId: RUNTIME, friend: PAL, agent: 'claude-sdk', title: 'Claude', available: true }]);
  record.stop();
  // 重启之后目录里已经没有这个目标：从状态目录读回来，照样对得上，只是标不可用。
  catalog = [];
  const again = createLendingRecord(coda, { dir, grants: async () => [], borrowed: () => catalog, timers, now: () => 2 });
  await again.start();
  assert.deepEqual(puts.at(-1)[1].status.borrowed, [{ providerId: RUNTIME, friend: PAL, agent: 'claude-sdk', title: 'Claude', available: false }]);
  assert.ok(JSON.parse(await readFile(join(dir, 'agent-lending-borrowed.json'), 'utf8'))[RUNTIME]);
  again.stop();
  const bare = createLendingRecord(coda, { dir: null, grants: null, borrowed: () => [], timers });
  await bare.start();
  assert.deepEqual(puts.at(-1)[1].status, { lent: [], borrowed: [] });
});

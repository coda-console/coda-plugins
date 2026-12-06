// 借用对照 friends/agent-lending@1：出借授权对上好友根身份与额度，借入授权对上好友，撤回后历史对照仍可读，
// 按大小分片，历史读不出时这一轮不写、不顶掉原文件。
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LENDING_RECORD_KIND, createLendingRecord, lentOf, mergeBorrowed, partsOf, rootsOf } from '../../../plugins/friends/lib/lending-record.mjs';

const PAL = `ed25519:${'1'.repeat(64)}`, PAL_MACHINE = `ed25519:${'3'.repeat(64)}`, KEY = `ed25519:${'c'.repeat(64)}`, OTHER = `ed25519:${'2'.repeat(64)}`;
const AGENT = '11111111-1111-4111-8111-111111111111', RUNTIME = '22222222-2222-4222-8222-222222222222', RUNTIME2 = '33333333-3333-4333-8333-333333333333';
const quota = { from: 100, to: 200, limit: 50, totalLimit: 500 };
const grant = (over = {}) => ({ id: 'g-1', type: 'agent', holder: { machine: KEY }, agent: AGENT, createdAt: 1, subject: { kind: 'rootAuthor', key: PAL }, label: '', ...over });
const agents = new Map([[AGENT, { id: 'claude-sdk', name: 'Claude Code' }]]);
const accord = { status: { friends: [{ machine: PAL_MACHINE, author: PAL, bound: true, certified: true }] } };

test('a grant maps its authorization to the friend\'s root, the agent and the quota; one granted to the friend\'s machine maps to the same root; a revoked one stays', () => {
  const roots = rootsOf(accord);
  assert.deepEqual(roots, { [PAL_MACHINE]: PAL });
  const lent = lentOf([grant({ quota }), grant({ id: 'g-2', label: '给小王', revokedAt: 9 }), grant({ id: 'g-3', subject: { kind: 'machine', key: PAL_MACHINE } })], { agents, roots });
  assert.deepEqual(lent, [
    { authorizationId: 'g-1', friend: PAL, subject: 'rootAuthor', agent: AGENT, agentId: 'claude-sdk', title: 'Claude Code', quota },
    { authorizationId: 'g-2', friend: PAL, subject: 'rootAuthor', agent: AGENT, agentId: 'claude-sdk', title: '给小王', revokedAt: 9 },
    { authorizationId: 'g-3', friend: PAL, subject: 'machine', agent: AGENT, agentId: 'claude-sdk', title: 'Claude Code' },
  ]);
  // 好友表里归不上根身份的机器，照旧用机器钥匙。
  assert.equal(lentOf([grant({ subject: { kind: 'machine', key: OTHER } })], { agents, roots }).at(0).friend, OTHER);
});

test('borrowed grants keep their own authorization: two grants on one lender runtime stay apart; gone from the catalog they stay, unavailable', () => {
  const both = [{ providerId: RUNTIME, authorizationId: 'a', friend: PAL, agent: 'claude-sdk', title: '日常' }, { providerId: RUNTIME, authorizationId: 'b', friend: PAL, agent: 'claude-sdk', title: '加急' }];
  const first = mergeBorrowed({}, both, { now: 1 });
  assert.deepEqual(first.borrowed.map(one => [one.authorizationId, one.title, one.available]), [['a', '日常', true], ['b', '加急', true]]);
  const later = mergeBorrowed(first.saved, [{ providerId: RUNTIME2, authorizationId: 'c', friend: OTHER, agent: 'codex', title: 'Codex' }], { now: 2 });
  assert.deepEqual(later.borrowed.map(one => [one.authorizationId, one.title, one.available]), [['a', '日常', false], ['b', '加急', false], ['c', 'Codex', true]]);
  assert.equal(mergeBorrowed(first.saved, both, { now: 5 }).saved[`${RUNTIME}\0a`].seenAt, 1, '没变就不改 seenAt');
  // 目录里只认得机器钥匙的好友，有了根身份后归过去，撤回的也跟着归。
  const machineOnly = mergeBorrowed({}, [{ ...both[0], friend: PAL_MACHINE }], { now: 1 });
  assert.equal(mergeBorrowed(machineOnly.saved, [], { now: 2, roots: { [PAL_MACHINE]: PAL } }).borrowed[0].friend, PAL);
});

test('a big table is split into parts each within the limit, nothing dropped', () => {
  const lent = Array.from({ length: 400 }, (_, i) => ({ authorizationId: `g-${i}`, friend: PAL, subject: 'rootAuthor', agent: AGENT, agentId: 'claude-sdk', title: 'x'.repeat(150), revokedAt: i }));
  const borrowed = Array.from({ length: 400 }, (_, i) => ({ providerId: RUNTIME, authorizationId: `b-${i}`, friend: OTHER, agent: 'codex', title: 'y'.repeat(150), available: false }));
  const parts = partsOf({ lent, borrowed });
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(Buffer.byteLength(JSON.stringify(part)) <= 56 * 1024);
  assert.deepEqual([parts.flatMap(p => p.lent).length, parts.flatMap(p => p.borrowed).length], [400, 400]);
  assert.deepEqual(partsOf({ lent: [], borrowed: [] }), [{ lent: [], borrowed: [] }]);
});

const timers = { setTimeout: () => null, clearTimeout: () => {} };
const fakeCoda = writes => ({ replace: async (kind, items) => { writes.push([kind, structuredClone(items)]); return items; },
  get: async ref => (ref.id === AGENT ? { spec: { agent: 'claude-sdk', title: 'Claude Code' } } : ref.kind === 'coda/accord@1' ? accord : null) });

test('the records are written once per change, keep what was seen across restarts, and list nothing without a store', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'friends-lending-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const writes = [];
  let catalog = [{ providerId: RUNTIME, authorizationId: 'a', friend: PAL_MACHINE, agent: 'claude-sdk', title: 'Claude' }];
  const record = createLendingRecord(fakeCoda(writes), { dir, grants: async () => [grant({ quota })], borrowed: () => catalog, timers, now: () => 1 });
  await record.start();
  await record.refresh();
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], LENDING_RECORD_KIND);
  assert.deepEqual(writes[0][1].map(item => item.key), ['part/0']);
  assert.equal(writes[0][1][0].status.lent[0].agentId, 'claude-sdk');
  assert.deepEqual(writes[0][1][0].status.borrowed, [{ providerId: RUNTIME, authorizationId: 'a', friend: PAL, agent: 'claude-sdk', title: 'Claude', available: true }]);
  record.stop();
  catalog = [];
  const again = createLendingRecord(fakeCoda(writes), { dir, grants: async () => [], borrowed: () => catalog, timers, now: () => 2 });
  await again.start();
  assert.deepEqual(writes.at(-1)[1][0].status.borrowed.map(one => [one.friend, one.available]), [[PAL, false]]);
  assert.ok(JSON.parse(await readFile(join(dir, 'agent-lending-borrowed.json'), 'utf8')).borrowed[`${RUNTIME}\0a`]);
  again.stop();
  const bare = createLendingRecord(fakeCoda(writes), { dir: null, grants: null, borrowed: () => [], timers });
  await bare.start();
  assert.deepEqual(writes.at(-1)[1][0].status, { lent: [], borrowed: [] });
});

test('history that cannot be read stops the round: nothing written, the file kept, the next round reads it again', async t => {
  if (process.getuid?.() === 0) return t.skip('root 读得到没有权限的文件');
  const dir = await mkdtemp(join(tmpdir(), 'friends-lending-'));
  t.after(async () => { await chmod(join(dir, 'agent-lending-borrowed.json'), 0o600).catch(() => {}); await rm(dir, { recursive: true, force: true }); });
  const kept = { borrowed: { [`${RUNTIME}\0a`]: { providerId: RUNTIME, authorizationId: 'a', friend: PAL, agent: 'claude-sdk', title: '旧的', seenAt: 1 } }, roots: {} };
  await writeFile(join(dir, 'agent-lending-borrowed.json'), JSON.stringify(kept));
  await chmod(join(dir, 'agent-lending-borrowed.json'), 0o000);
  const writes = [], logs = [];
  const record = createLendingRecord(fakeCoda(writes), { dir, grants: async () => [], borrowed: () => [{ providerId: RUNTIME2, authorizationId: 'b', friend: OTHER, agent: 'codex', title: '新的' }], timers, now: () => 2, log: message => logs.push(message) });
  await record.start();
  assert.equal(writes.length, 0, '读不出历史就不写');
  assert.equal(logs.length, 1);
  await chmod(join(dir, 'agent-lending-borrowed.json'), 0o600);
  await record.refresh();
  assert.deepEqual(writes.at(-1)[1][0].status.borrowed.map(one => one.title), ['旧的', '新的'], '恢复后历史还在');
  record.stop();
});

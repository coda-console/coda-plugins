// 和好友之间的借用：执行记录对着借用对照认出好友、方向与授权，只算好友之间的；按大小分片；页面按时间窗合起来。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PART_BYTES, lendingBody, lendingMap, lendingParts, summarizeLending, usageItems } from '../../../plugins/token-board/lib/lending.mjs';

const PAL = `ed25519:${'1'.repeat(64)}`, LILY = `ed25519:${'2'.repeat(64)}`;
const BORROWED = 'b0000000-0000-4000-8000-000000000001', MINE = 'c0000000-0000-4000-8000-000000000002', SPACE = 'd0000000-0000-4000-8000-000000000003';
const HOUR = 3_600_000, NOW = Date.UTC(2026, 11, 6, 12);
const window = { from: NOW - 10 * HOUR, to: NOW + 10 * HOUR };
// 授权在本机的一台看到的对照；同空间另一台看到的是同一份，只是授权不在它那里。
// 借给 Lily 两条同名的 Codex 授权（额度不同）；借小王的运行时上有两条授权。
const entries = local => [
  { local, status: { lent: [
    { authorizationId: 'g-1', friend: LILY, subject: 'rootAuthor', agent: 'x', agentId: 'codex', title: 'Codex', quota: { ...window, limit: 20, totalLimit: 100 } },
    { authorizationId: 'g-2', friend: LILY, subject: 'machine', agent: 'x', agentId: 'codex', title: 'Codex', quota: { ...window, limit: 5 } },
  ], borrowed: [] } },
  { status: { lent: [], borrowed: [
    { providerId: BORROWED, authorizationId: 'a', friend: PAL, agent: 'claude-sdk', title: '日常', available: true },
    { providerId: BORROWED, authorizationId: 'b', friend: PAL, agent: 'claude-sdk', title: '加急', available: false },
  ] } },
];
const map = lendingMap(entries(true)), elsewhere = lendingMap(entries(false));
let n = 0;
const fact = (over = {}) => ({ providerId: BORROWED, executionId: `e-${++n}`, authorizationId: 'a', startedAt: NOW - HOUR, endedAt: NOW - HOUR + 1000, state: 'completed',
  usage: { asked: 'claude-opus-5-5', input: 100, output: 20, cacheRead: 300, cacheWrite: 5 }, ...over });
const lineup = body => body.rows.map(row => [row[1], body.friends[row[2]], body.grants[row[3]].key, body.models[row[4]], row.slice(5)]).sort();

test('borrowed runs go to the friend\'s grant they ran under, lent runs to my grant, runs between my own machines nowhere; two grants with one title stay apart', () => {
  const body = lendingBody([fact(), fact({ authorizationId: 'b' }), fact({ providerId: MINE, authorizationId: 'g-1', usage: { asked: 'gpt-6-sol', input: 10, output: 1 } }),
    fact({ providerId: MINE, authorizationId: 'g-2', usage: { asked: 'gpt-6-sol', input: 3 } }), fact({ providerId: SPACE, authorizationId: null })], map, { now: NOW });
  assert.deepEqual(lineup(body), [
    [0, PAL, `in:${BORROWED}:a`, 'claude-opus-5-5', [100, 20, 300, 5, 1]],
    [0, PAL, `in:${BORROWED}:b`, 'claude-opus-5-5', [100, 20, 300, 5, 1]],
    [1, LILY, 'out:g-1', 'gpt-6-sol', [10, 1, 0, 0, 1]],
    [1, LILY, 'out:g-2', 'gpt-6-sol', [3, 0, 0, 0, 1]],
  ]);
  assert.deepEqual(body.grants.find(grant => grant.key === `in:${BORROWED}:b`), { key: `in:${BORROWED}:b`, title: '加急', agent: 'claude-sdk' });
  assert.deepEqual(body.grants.find(grant => grant.key === 'out:g-1'), { key: 'out:g-1', title: 'Codex', agent: 'codex' });
  // 额度各算各的；累计上限按授权所在运行时跨授权数。
  assert.deepEqual(body.quotas, [
    { grant: 'out:g-1', friend: LILY, ...window, limit: 20, used: 1, totalLimit: 100, totalUsed: 2 },
    { grant: 'out:g-2', friend: LILY, ...window, limit: 5, used: 1 },
  ]);
  assert.equal(body.incomplete, false);
});

test('a borrowed run without its grant yet goes to the only grant of that runtime, or with several only to the friend; quotas are unknown when not read whole or never run', () => {
  const single = lendingMap([{ status: { lent: [], borrowed: [{ providerId: BORROWED, authorizationId: 'a', friend: PAL, agent: 'claude-sdk', title: '日常', available: true }] } }]);
  assert.deepEqual(lineup(lendingBody([fact({ authorizationId: null })], single, { now: NOW })).map(row => row[2]), [`in:${BORROWED}:a`]);
  assert.deepEqual(lineup(lendingBody([fact({ authorizationId: null })], map, { now: NOW })).map(row => [row[1], row[2]]), [[PAL, `in:${BORROWED}:?`]]);
  const partial = lendingBody([fact({ providerId: MINE, authorizationId: 'g-1' })], map, { now: NOW, complete: false });
  assert.deepEqual(partial.quotas.map(quota => [quota.used, quota.totalUsed]), [[null, null], [null, undefined]]);
  assert.equal(partial.incomplete, true);
  assert.equal(lendingBody([], map, { now: NOW }).quotas[0].totalUsed, null, '还没跑过、对不上运行时：累计读数未知');
  assert.deepEqual(lendingBody([fact({ providerId: MINE, authorizationId: 'g-1' })], elsewhere, { now: NOW }).quotas, [], '额度只由持有授权的那台算');
});

test('refused, old and unreported runs; a breakdown counts the turn once', () => {
  const body = lendingBody([
    fact({ state: 'not_started', startedAt: null }),
    fact({ endedAt: NOW - 40 * 86_400_000, startedAt: NOW - 40 * 86_400_000 }),
    fact({ usage: null }),
    fact({ usage: { breakdown: [{ served: 'claude-opus-5-5', input: 1, output: 1 }, { served: 'claude-haiku-5-5', input: 2, output: 2 }] } }),
  ], map, { now: NOW });
  assert.deepEqual(Object.fromEntries(body.rows.map(row => [body.models[row[4]], row.slice(5)])), { unknown: [0, 0, 0, 0, 1], 'claude-opus-5-5': [1, 1, 0, 0, 0], 'claude-haiku-5-5': [2, 2, 0, 0, 1] });
  assert.deepEqual(usageItems({ breakdown: [{ model: 'm', input: -1, output: 1.5 }] }), [{ model: 'm', input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }]);
});

// 一次执行的各型号：型号 → 四项 Token 与回合；整次执行的回合数。
const byModel = usage => {
  const body = lendingBody([fact({ usage })], map, { now: NOW });
  return [Object.fromEntries(body.rows.map(row => [body.models[row[4]], row.slice(5)])), body.rows.reduce((sum, row) => sum + row[9], 0)];
};

test('a breakdown puts its one turn on the asked model, like the usage buckets do: a helper model first and the asked one second still gives Opus the turn', () => {
  const [models, turns] = byModel({ breakdown: [{ served: 'claude-haiku-5-5', input: 20, output: 5 }, { asked: 'claude-opus-5-5', served: 'claude-opus-5-5', input: 100, output: 20 }] });
  assert.deepEqual(models, { 'claude-haiku-5-5': [20, 5, 0, 0, 0], 'claude-opus-5-5': [100, 20, 0, 0, 1] });
  assert.equal(turns, 1);
  const body = lendingBody([fact({ usage: { breakdown: [{ served: 'claude-haiku-5-5', input: 20 }, { asked: 'claude-opus-5-5', served: 'claude-opus-5-5', input: 100 }] } })], map, { now: NOW });
  assert.equal(summarizeLending([body], window).totals.in.turns, 1);
});

test('with a top-level asked, the turn goes to the heaviest breakdown item of that asked, else of that served or shown model; an asked nowhere in the breakdown adds a zero-token turn row', () => {
  const heavy = { asked: 'claude-opus-5-5', breakdown: [{ asked: 'claude-opus-5-5', served: 'a-light', input: 1 }, { asked: 'claude-opus-5-5', served: 'z-heavy', input: 9 }, { served: 'claude-haiku-5-5', input: 50 }] };
  assert.deepEqual(byModel(heavy), [{ 'a-light': [1, 0, 0, 0, 0], 'z-heavy': [9, 0, 0, 0, 1], 'claude-haiku-5-5': [50, 0, 0, 0, 0] }, 1]);
  const served = { asked: 'gpt-6-sol', breakdown: [{ served: 'claude-haiku-5-5', input: 50 }, { served: 'gpt-6-sol', input: 1 }] };
  assert.deepEqual(byModel(served), [{ 'claude-haiku-5-5': [50, 0, 0, 0, 0], 'gpt-6-sol': [1, 0, 0, 0, 1] }, 1]);
  const missing = { asked: 'claude-opus-5-5', breakdown: [{ served: 'claude-haiku-5-5', input: 50 }, { served: 'claude-sonnet-5-5', input: 5 }] };
  assert.deepEqual(byModel(missing), [{ 'claude-haiku-5-5': [50, 0, 0, 0, 0], 'claude-sonnet-5-5': [5, 0, 0, 0, 0], 'claude-opus-5-5': [0, 0, 0, 0, 1] }, 1]);
});

test('without any asked the heaviest item gets the turn, ties by model name, all-zero falls back to the first; items of one shown model add up and count the turn once', () => {
  assert.deepEqual(byModel({ breakdown: [{ served: 'light', input: 1 }, { served: 'heavy', input: 9 }] }), [{ light: [1, 0, 0, 0, 0], heavy: [9, 0, 0, 0, 1] }, 1]);
  assert.deepEqual(byModel({ breakdown: [{ served: 'b-model', input: 5 }, { served: 'a-model', output: 5 }] }), [{ 'b-model': [5, 0, 0, 0, 0], 'a-model': [0, 5, 0, 0, 1] }, 1]);
  assert.deepEqual(byModel({ breakdown: [{ served: 'second' }, { served: 'first' }] }), [{ second: [0, 0, 0, 0, 1], first: [0, 0, 0, 0, 0] }, 1]);
  assert.deepEqual(byModel({ breakdown: [{ asked: 'claude-opus-5-5', served: 'claude-opus-5-5', input: 3 }, { served: 'claude-opus-5-5', input: 4, cacheRead: 1 }, { served: 'claude-haiku-5-5', input: 1 }] }),
    [{ 'claude-opus-5-5': [7, 0, 1, 0, 1], 'claude-haiku-5-5': [1, 0, 0, 0, 0] }, 1]);
});

test('many grants and hours are split into parts each within the limit, nothing dropped, and read back to the same totals', () => {
  const many = lendingMap([{ status: { lent: [], borrowed: Array.from({ length: 100 }, (_, i) => ({ providerId: BORROWED, authorizationId: `g${i}`, friend: `ed25519:${String(i).padStart(64, '0')}`, agent: 'claude-sdk', title: `授权 ${'名'.repeat(60)} ${i}`, available: true })) } }]);
  const facts = Array.from({ length: 100 }, (_, i) => Array.from({ length: 10 }, (_, h) => fact({ authorizationId: `g${i}`, startedAt: NOW - h * HOUR, endedAt: NOW - h * HOUR }))).flat();
  const body = lendingBody(facts, many, { now: NOW });
  assert.equal(body.rows.length, 1000);
  assert.ok(Buffer.byteLength(JSON.stringify(body)) > PART_BYTES, '整份超过一条记录的上限');
  const parts = lendingParts(body);
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(Buffer.byteLength(JSON.stringify(part)) <= PART_BYTES);
  const whole = summarizeLending([body], { from: 0, to: NOW + HOUR }), split = summarizeLending(parts, { from: 0, to: NOW + HOUR });
  assert.deepEqual([split.totals.in.turns, split.totals.in.totalTokens, split.friends.size], [whole.totals.in.turns, whole.totals.in.totalTokens, 100]);
  assert.deepEqual(lendingParts(lendingBody([], map, { now: NOW })), [], '没有用量行：读全了没有份');
});

test('quotas count against each part\'s byte budget too; a body read only in part with no rows still gives one empty part saying so', () => {
  const lots = lendingMap([{ local: true, status: { lent: Array.from({ length: 450 }, (_, i) => ({ authorizationId: `g-${i}`, friend: LILY, subject: 'rootAuthor', agent: 'x', agentId: 'codex',
    title: `授权 ${'名'.repeat(40)} ${i}`, quota: { ...window, limit: 20, totalLimit: 100 } })), borrowed: [] } }]);
  const body = lendingBody([fact({ providerId: MINE, authorizationId: 'g-0' })], lots, { now: NOW });
  assert.equal(body.quotas.length, 450);
  const parts = lendingParts(body);
  assert.ok(parts.length > 1);
  for (const part of parts) assert.ok(Buffer.byteLength(JSON.stringify(part)) <= PART_BYTES);
  assert.equal(parts.flatMap(part => part.quotas).length, 450);
  assert.equal(summarizeLending(parts, { from: 0, to: NOW + HOUR }).friends.get(LILY).out[0].quota.grant, 'out:g-0', '额度在别的份里也挂得上');
  assert.deepEqual(lendingParts(lendingBody([], map, { now: NOW, complete: false })), [{ friends: [], grants: [], models: [], rows: [], quotas: [], incomplete: true }]);
  assert.equal(summarizeLending(lendingParts(lendingBody([], map, { now: NOW, complete: false })), { from: 0, to: NOW }).incomplete, true);
});

test('the page sums every machine\'s records inside the window, per grant, with quotas, totals, per-model cells, prices and the partial flag', () => {
  const one = lendingBody([fact(), fact({ endedAt: NOW - 30 * HOUR, startedAt: NOW - 30 * HOUR })], elsewhere, { now: NOW });
  const two = lendingBody([fact({ providerId: MINE, authorizationId: 'g-1', usage: { asked: 'gpt-6-sol', input: 1_000_000, output: 0 } })], map, { now: NOW, complete: false });
  const today = summarizeLending([one, two], { from: NOW - 12 * HOUR, to: NOW + HOUR, prices: { 'gpt-6-sol': [2, 8, 0.2, 0] } });
  assert.deepEqual(today.friends.get(PAL).in.map(line => [line.key, line.title, line.agent, line.models, line.totalTokens, line.turns, line.unpricedTokens]),
    [[`in:${BORROWED}:a`, '日常', 'claude-sdk', ['claude-opus-5-5'], 425, 1, 425]]);
  const lily = today.friends.get(LILY).out;
  assert.deepEqual(lily.map(line => [line.key, line.totalTokens, line.cost, line.quota?.limit]), [['out:g-1', 1_000_000, 2, 20]]);
  assert.deepEqual([today.totals.in.totalTokens, today.totals.in.friends, today.totals.out.totalTokens, today.totals.out.friends], [425, 1, 1_000_000, 1]);
  assert.deepEqual(today.byModel.get('claude-opus-5-5').map(cell => [cell.dir, cell.friend, cell.agent, cell.turns]), [['in', PAL, 'claude-sdk', 1]]);
  assert.equal(today.incomplete, true);
  assert.equal(summarizeLending([one], { from: NOW - 48 * HOUR, to: NOW + HOUR }).totals.in.turns, 2, '30 小时前那一轮只在更宽的窗里');
  const none = summarizeLending([], { from: 0, to: NOW });
  assert.deepEqual([none.friends.size, none.totals.in.totalTokens, none.incomplete], [0, 0, false]);
});

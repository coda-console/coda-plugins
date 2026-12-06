// 和好友之间的借用：执行记录对着借用对照认出好友与方向，只算好友之间的；页面按时间窗合起来。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_LENDING_ROWS, lendingBody, lendingMap, summarizeLending, usageItems } from '../../../plugins/token-board/lib/lending.mjs';

const PAL = `ed25519:${'1'.repeat(64)}`, LILY = `ed25519:${'2'.repeat(64)}`;
const BORROWED = 'b0000000-0000-4000-8000-000000000001', MINE = 'c0000000-0000-4000-8000-000000000002', SPACE = 'd0000000-0000-4000-8000-000000000003';
const HOUR = 3_600_000, NOW = Date.UTC(2026, 11, 6, 12);
// 授权在本机的一台看到的对照；同空间另一台看到的是同一份，只是授权不在它那里。
const entries = local => [
  { local, status: { lent: [{ authorizationId: 'g-1', friend: LILY, subject: 'rootAuthor', agent: 'x', title: 'Codex', quota: { from: NOW - 10 * HOUR, to: NOW + 10 * HOUR, limit: 20 } }], borrowed: [] } },
  { status: { lent: [], borrowed: [{ providerId: BORROWED, friend: PAL, agent: 'claude-sdk', title: 'Claude · 小王', available: true }] } },
];
const map = lendingMap(entries(true)), elsewhere = lendingMap(entries(false));
let n = 0;
const fact = (over = {}) => ({ providerId: BORROWED, executionId: `e-${++n}`, authorizationId: 'g-9', targetId: BORROWED, participantId: 'p', turnId: 't',
  startedAt: NOW - HOUR, endedAt: NOW - HOUR + 1000, state: 'completed', usage: { asked: 'claude-opus-5-5', input: 100, output: 20, cacheRead: 300, cacheWrite: 5 }, ...over });

test('a run on a friend\'s runtime is borrowed from that friend, one under my grant is lent to the grantee, one between my own machines is neither', () => {
  const body = lendingBody([fact(), fact({ providerId: MINE, authorizationId: 'g-1', usage: { asked: 'gpt-6-sol', input: 10, output: 1 } }), fact({ providerId: SPACE, authorizationId: null })], map, { now: NOW });
  assert.deepEqual(body.friends, [PAL, LILY]);
  assert.deepEqual(body.titles, ['Claude · 小王', 'Codex']);
  assert.deepEqual(body.rows.map(row => [row[1], body.friends[row[2]], body.titles[row[3]], body.models[row[4]], row.slice(5)]).sort(), [
    [0, PAL, 'Claude · 小王', 'claude-opus-5-5', [100, 20, 300, 5, 1]],
    [1, LILY, 'Codex', 'gpt-6-sol', [10, 1, 0, 0, 1]],
  ].sort());
  assert.deepEqual(body.quotas, [{ friend: LILY, title: 'Codex', from: NOW - 10 * HOUR, to: NOW + 10 * HOUR, limit: 20, used: 1 }]);
});

test('runs refused by the quota, and old ones, are not counted; a run with no usage still counts as a turn; a breakdown counts the turn once', () => {
  const body = lendingBody([
    fact({ state: 'not_started', startedAt: null }),
    fact({ endedAt: NOW - 40 * 86_400_000, startedAt: NOW - 40 * 86_400_000 }),
    fact({ usage: null }),
    fact({ usage: { breakdown: [{ served: 'claude-opus-5-5', input: 1, output: 1 }, { served: 'claude-haiku-5-5', input: 2, output: 2 }] } }),
  ], map, { now: NOW });
  const byModel = Object.fromEntries(body.rows.map(row => [body.models[row[4]], row.slice(5)]));
  assert.deepEqual(byModel, { unknown: [0, 0, 0, 0, 1], 'claude-opus-5-5': [1, 1, 0, 0, 1], 'claude-haiku-5-5': [2, 2, 0, 0, 0] });
  assert.deepEqual(usageItems({ breakdown: [{ model: 'm', input: -1, output: 1.5 }] }), [{ model: 'm', input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }]);
});

test('too many rows keep the newest and say so', () => {
  const facts = Array.from({ length: MAX_LENDING_ROWS + 5 }, (_, i) => fact({ endedAt: NOW - i * HOUR, startedAt: NOW - i * HOUR }));
  const body = lendingBody(facts, map, { now: NOW, since: 0 });
  assert.equal(body.rows.length, MAX_LENDING_ROWS);
  assert.equal(body.truncated, true);
  assert.equal(body.rows[0][0], NOW);
});

test('the page sums every machine\'s records inside the window, by friend and agent, with totals, per-model cells and prices', () => {
  const one = lendingBody([fact(), fact({ endedAt: NOW - 30 * HOUR, startedAt: NOW - 30 * HOUR })], elsewhere, { now: NOW });
  const two = lendingBody([fact({ providerId: MINE, authorizationId: 'g-1', usage: { asked: 'gpt-6-sol', input: 1_000_000, output: 0 } })], map, { now: NOW });
  const prices = { 'gpt-6-sol': [2, 8, 0.2, 0] };
  const today = summarizeLending([one, two], { from: NOW - 12 * HOUR, to: NOW + HOUR, prices });
  assert.deepEqual([...today.friends.keys()].sort(), [PAL, LILY].sort());
  const pal = today.friends.get(PAL);
  assert.deepEqual(pal.in.map(line => [line.title, line.models, line.totalTokens, line.turns, line.unpricedTokens]), [['Claude · 小王', ['claude-opus-5-5'], 425, 1, 425]]);
  assert.deepEqual(pal.out, []);
  const lily = today.friends.get(LILY);
  assert.deepEqual(lily.out.map(line => [line.title, line.totalTokens, line.cost]), [['Codex', 1_000_000, 2]]);
  assert.equal(lily.quotas.length, 1, '额度只由持有授权的那台写一份');
  assert.deepEqual(one.quotas, []);
  assert.deepEqual([today.totals.in.totalTokens, today.totals.in.friends, today.totals.out.totalTokens, today.totals.out.friends], [425, 1, 1_000_000, 1]);
  assert.deepEqual(today.byModel.get('claude-opus-5-5').map(cell => [cell.dir, cell.friend, cell.turns]), [['in', PAL, 1]]);
  // 30 小时前那一轮只在更宽的窗里。
  assert.equal(summarizeLending([one], { from: NOW - 48 * HOUR, to: NOW + HOUR }).totals.in.turns, 2);
  const none = summarizeLending([], { from: 0, to: NOW });
  assert.deepEqual([none.friends.size, none.totals.in.totalTokens, none.totals.out.totalTokens], [0, 0, 0]);
});

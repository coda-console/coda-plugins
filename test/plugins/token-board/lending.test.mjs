// 和好友之间的借用：执行记录对着借用对照认出好友、方向与授权，只算好友之间的；按大小分片；页面按时间窗合起来。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PART_BYTES, buildLendingSyncBodies, lendingBody, lendingMap, lendingParts, summarizeLending, usageItems } from '../../../plugins/token-board/lib/lending.mjs';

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

test('a lent grant synced from another machine (local: false) is not matched here as originOut, in the detail or the sync body; without `local` it still matches', () => {
  const run = fact({ providerId: MINE, authorizationId: 'g-1', usage: { asked: 'gpt-6-sol', input: 10 } });
  assert.deepEqual(lendingBody([run], elsewhere, { now: NOW }).rows, [], '出借只由持有授权的那台记');
  assert.deepEqual(buildLendingSyncBodies([run], elsewhere, { now: NOW })['2026-12'].rows, []);
  assert.deepEqual(lineup(lendingBody([run], lendingMap(entries(undefined)), { now: NOW })).map(row => [row[0], row[2]]), [[1, 'out:g-1']]);
  assert.deepEqual(lineup(lendingBody([run], map, { now: NOW })).map(row => [row[0], row[2]]), [[1, 'out:g-1']]);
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
  assert.deepEqual(lendingParts(lendingBody([], map, { now: NOW, complete: false })), [{ friends: [], grants: [], models: [], rows: [], quotas: [], incomplete: true, normalized: true }]);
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

// ——— 执行去重 ———

const turnsOf = body => body.rows.reduce((sum, row) => sum + row[9], 0);
const tokensOf = body => body.rows.reduce((sum, row) => sum + row[5] + row[6] + row[7] + row[8], 0);

test('the same execution reported twice counts once: a finished run beats a running one, then the one with usage, then the later end; runs without an execution id stay apart', () => {
  const run = (over = {}) => fact({ executionId: 'same', ...over });
  const running = run({ state: 'running', endedAt: undefined, usage: null }), done = run();
  for (const facts of [[running, done], [done, running]]) {
    const body = lendingBody(facts, map, { now: NOW });
    assert.deepEqual([turnsOf(body), tokensOf(body)], [1, 425]);
  }
  const bare = run({ usage: null, endedAt: NOW - HOUR + 9000 }), used = run({ endedAt: NOW - HOUR + 1000 });
  assert.equal(tokensOf(lendingBody([bare, used], map, { now: NOW })), 425, 'finished both: the one with usage');
  const early = run({ endedAt: NOW - 3 * HOUR, usage: { asked: 'claude-opus-5-5', input: 1 } }), late = run({ endedAt: NOW - HOUR, usage: { asked: 'claude-opus-5-5', input: 2 } });
  assert.equal(tokensOf(lendingBody([early, late], map, { now: NOW })), 2, 'both with usage: the later end, in the hour it ended');
  assert.equal(tokensOf(lendingBody([late, early], map, { now: NOW })), 2);
  const other = lendingBody([run(), run({ providerId: MINE, authorizationId: 'g-1' })], map, { now: NOW });
  assert.equal(turnsOf(other), 2, 'the same execution id under another provider is another run');
  const loose = lendingBody([fact({ executionId: undefined }), fact({ executionId: undefined }), fact({ executionId: '' }), fact({ executionId: '' })], map, { now: NOW });
  assert.equal(turnsOf(loose), 4, 'no execution id: kept apart');
  const quota = lendingBody([run({ providerId: MINE, authorizationId: 'g-1' }), run({ providerId: MINE, authorizationId: 'g-1', state: 'running', usage: null })], map, { now: NOW });
  assert.deepEqual(quota.quotas[0], { grant: 'out:g-1', friend: LILY, ...window, limit: 20, used: 1, totalLimit: 100, totalUsed: 1 });
  const sync = buildLendingSyncBodies([running, done, running, done], map, { now: NOW })['2026-12'];
  assert.deepEqual([sync.rows.length, sync.rows[0].slice(3)], [1, [100, 20, 300, 5, 1]]);
});

// ——— 中间经手转借与 chain ———

test('transit runs (by run role, link role or dir 2) are their own side and never in the in/out totals; a chain on the link comes through only when it is a non-empty list of strings', () => {
  const chain = ['hop-1', 'hop-2'];
  const linked = lendingMap([{ status: { lent: [{ authorizationId: 'g-1', friend: LILY, agentId: 'codex', title: 'Codex', dir: 2, chain }], borrowed: [
    { providerId: BORROWED, authorizationId: 'a', friend: PAL, agent: 'claude-sdk', title: '日常', chain },
    { providerId: BORROWED, authorizationId: 'b', friend: PAL, agent: 'claude-sdk', title: '加急', chain: [] },
    { providerId: SPACE, authorizationId: 't', friend: LILY, agent: 'x', title: '转', role: 'transit', chain: ['ok', 3] },
  ] } }]);
  const facts = [fact(), fact({ authorizationId: 'b' }), fact({ authorizationId: 'b', role: 'transit' }), fact({ providerId: SPACE, authorizationId: 't' }), fact({ providerId: MINE, authorizationId: 'g-1' })];
  const body = lendingBody(facts, linked, { now: NOW });
  assert.deepEqual(lineup(body).map(row => [row[0], row[2]]), [[0, `in:${BORROWED}:a`], [0, `in:${BORROWED}:b`], [2, `in:${BORROWED}:b`], [2, `in:${SPACE}:t`], [2, 'out:g-1']].sort());
  assert.deepEqual(body.grants.map(grant => [grant.key, grant.chain]), [[`in:${BORROWED}:a`, chain], [`in:${BORROWED}:b`, undefined], [`in:${SPACE}:t`, undefined], ['out:g-1', chain]]);
  assert.ok(!body.grants.some(grant => 'chain' in grant && grant.key !== `in:${BORROWED}:a` && grant.key !== 'out:g-1'), 'no empty or mixed chain is written');
  const [part] = lendingParts(body);
  const sum = summarizeLending([part], { from: 0, to: NOW + HOUR });
  assert.deepEqual([sum.totals.in.turns, sum.totals.out.turns, sum.totals.transit.turns, sum.totals.in.friends, sum.totals.transit.friends], [2, 0, 3, 1, 2]);
  assert.deepEqual(sum.friends.get(PAL).transit.map(line => [line.key, line.turns, line.chain]), [[`in:${BORROWED}:b`, 1, undefined]]);
  assert.deepEqual(sum.friends.get(LILY).transit.map(line => [line.key, line.chain]).sort(), [[`in:${SPACE}:t`, undefined], ['out:g-1', chain]]);
  assert.deepEqual(sum.friends.get(PAL).in.find(line => line.key === `in:${BORROWED}:a`).chain, chain);
  assert.deepEqual(sum.byModel.get('claude-opus-5-5').filter(cell => cell.dir === 'transit').map(cell => [cell.key, cell.chain]).sort(), [[`in:${BORROWED}:b`, undefined], [`in:${SPACE}:t`, undefined], ['out:g-1', chain]]);
  assert.deepEqual(sum.friends.get(LILY).out, [], 'a lent run marked transit is not charity');
  const sync = buildLendingSyncBodies(facts, linked, { now: NOW })['2026-12'];
  assert.deepEqual(Object.fromEntries([0, 1, 2].map(role => [role, sync.rows.filter(row => row[1] === role).reduce((n, row) => n + row[7], 0)])), { 0: 2, 1: 0, 2: 3 });
});

// ——— coda/token-lending v1 ———

const HOURS = [NOW - HOUR, NOW - 2 * HOUR];
const DAYMS = 86_400_000;

test('the sync record keeps the v1 rows (hour, role, model, counts: UTC hours, finalIn 0 / originOut 1 / transit 2, sorted) and adds only the direct peers, never grants, runs or quotas', () => {
  const facts = [fact(), fact({ startedAt: NOW - 2 * HOUR, endedAt: NOW - 2 * HOUR + 5 }), fact({ authorizationId: 'b', usage: { asked: 'gpt-6-sol', input: 7, output: 1 } }),
    fact({ providerId: MINE, authorizationId: 'g-1', usage: { asked: 'gpt-6-sol', input: 10, output: 1 } }), fact({ providerId: SPACE, authorizationId: null }), fact({ usage: null })];
  const bodies = buildLendingSyncBodies(facts, map, { now: NOW });
  assert.deepEqual(Object.keys(bodies), ['2026-12']);
  assert.deepEqual(bodies['2026-12'], { v: 1, models: ['claude-opus-5-5', 'gpt-6-sol', 'unknown'], incomplete: false, normalized: true, rows: [
    [HOURS[1], 0, 0, 100, 20, 300, 5, 1],
    [HOURS[0], 0, 0, 100, 20, 300, 5, 1],
    [HOURS[0], 0, 1, 7, 1, 0, 0, 1],
    [HOURS[0], 0, 2, 0, 0, 0, 0, 1],
    [HOURS[0], 1, 1, 10, 1, 0, 0, 1],
  ], peers: [PAL, LILY], peerRows: [[0, 0, 100, 20, 300, 5, 1], [1, 0, 100, 20, 300, 5, 1], [2, 0, 7, 1, 0, 0, 1], [3, 0, 0, 0, 0, 0, 1], [4, 1, 10, 1, 0, 0, 1]] });
  const text = JSON.stringify(bodies);
  for (const secret of [BORROWED, MINE, SPACE, 'g-1', 'quota', 'limit', '日常', 'Codex', 'authorization']) assert.ok(!text.includes(secret), secret);
  assert.ok(!/\be-\d/.test(text), '执行号');
  const whole = lendingBody(facts, map, { now: NOW });
  assert.equal(bodies['2026-12'].rows.reduce((n, row) => n + row[7], 0), turnsOf(whole));
  assert.equal(bodies['2026-12'].rows.reduce((n, row) => n + row[3] + row[4] + row[5] + row[6], 0), tokensOf(whole));
});

test('months are UTC chunks over the last 32 days; a readable host with no borrowing still gives the current month an empty real record, marked incomplete only when not read whole', () => {
  const old = NOW - 40 * DAYMS, nov = Date.UTC(2026, 10, 20, 23, 30);
  const bodies = buildLendingSyncBodies([fact({ startedAt: old, endedAt: old }), fact({ startedAt: nov, endedAt: nov }), fact()], map, { now: NOW });
  assert.deepEqual(Object.keys(bodies).sort(), ['2026-11', '2026-12']);
  assert.deepEqual(bodies['2026-11'].rows, [[Date.UTC(2026, 10, 20, 23), 0, 0, 100, 20, 300, 5, 1]], 'a 23:30 UTC run is in the 23:00 UTC hour whatever the local zone');
  const none = { v: 1, models: [], rows: [], incomplete: false, normalized: true, peers: [], peerRows: [] };
  assert.deepEqual(buildLendingSyncBodies([], map, { now: NOW }), { '2026-12': none }, '真实的零：rows 为空，也明确带着空的 peers 与 peerRows');
  assert.deepEqual(buildLendingSyncBodies([fact({ providerId: SPACE, authorizationId: null }), fact({ startedAt: old, endedAt: old })], map, { now: NOW }), { '2026-12': none }, 'nothing borrowed in the window');
  assert.deepEqual(buildLendingSyncBodies([], map, { now: NOW, complete: false }), { '2026-12': { ...none, incomplete: true } });
  assert.deepEqual(Object.keys(buildLendingSyncBodies([nov, nov + 1].map(at => fact({ startedAt: at, endedAt: at })), map, { now: NOW })).sort(), ['2026-11', '2026-12'], 'the current month is empty but there');
  assert.notEqual(JSON.stringify(none), '{}', 'distinct from the withdrawn {}');
});

// 十一月 4 日到 30 日每小时一条，轮流借入与借出、三个型号。
const busy = () => Array.from({ length: 27 * 24 }, (_, i) => {
  const at = Date.UTC(2026, 10, 4) + i * HOUR + 60_000, own = i % 2;
  return fact({ providerId: own ? MINE : BORROWED, authorizationId: own ? 'g-1' : 'a', startedAt: at, endedAt: at + 1000,
    usage: { asked: `model-${i % 3}`, input: 100 + i, output: 20, cacheRead: 300, cacheWrite: 5 } });
});
const byHour = bodies => {
  const sums = new Map();
  for (const body of Object.values(bodies)) for (const row of body.rows) {
    const key = `${row[0]}:${row[1]}`, at = sums.get(key) ?? [0, 0, 0, 0, 0];
    row.slice(3).forEach((value, j) => { at[j] += value; });
    sums.set(key, at);
  }
  return sums;
};

test('a month is split into halves, then weeks, each within the byte limit, with every hour and role summing to the same as the whole month', () => {
  const facts = busy(), whole = buildLendingSyncBodies(facts, map, { now: NOW });
  assert.deepEqual(Object.keys(whole), ['2026-11', '2026-12']);
  const size = Buffer.byteLength(JSON.stringify(whole['2026-11']));
  assert.ok(size > 20_000, String(size));
  for (const [limit, shape] of [[Math.floor(size * 0.7), /^2026-11-[12]$/], [Math.floor(size * 0.3), /^2026-11-w[1-5]$/]]) {
    const parts = buildLendingSyncBodies(facts, map, { now: NOW, maxBytes: limit });
    const november = Object.keys(parts).filter(part => part.startsWith('2026-11'));
    assert.ok(november.length > 1 && november.every(part => shape.test(part)), november.join());
    for (const part of november) assert.ok(Buffer.byteLength(JSON.stringify(parts[part])) <= limit, part);
    assert.deepEqual(byHour(parts), byHour(whole));
  }
});

test('when even one week is too big the long tail of models folds into other, keeping every hour and role exact', () => {
  const at = Date.UTC(2026, 11, 3);
  const facts = Array.from({ length: 24 * 30 }, (_, i) => fact({ startedAt: at + Math.floor(i / 30) * HOUR + 60_000, endedAt: at + Math.floor(i / 30) * HOUR + 61_000,
    usage: { asked: `model-${String(i % 30).padStart(2, '0')}`, input: 1000 - (i % 30) * 10, output: 3, cacheRead: i % 30, cacheWrite: 1 } }));
  const whole = buildLendingSyncBodies(facts, map, { now: NOW });
  const limit = 4000, parts = buildLendingSyncBodies(facts, map, { now: NOW, maxBytes: limit });
  assert.deepEqual(Object.keys(parts), ['2026-12-w1']);
  assert.ok(Buffer.byteLength(JSON.stringify(whole['2026-12'])) > limit);
  assert.ok(Buffer.byteLength(JSON.stringify(parts['2026-12-w1'])) <= limit);
  assert.ok(parts['2026-12-w1'].models.includes('other') && parts['2026-12-w1'].models.includes('model-00'));
  assert.deepEqual(byHour(parts), byHour(whole));
  assert.throws(() => buildLendingSyncBodies(facts, map, { now: NOW, maxBytes: 200 }), /预算/);
});

test('a run on my lent grant marked as transit still counts against that grant\'s quota (window and running total), while its tokens go to the transit side', () => {
  const body = lendingBody([fact({ providerId: MINE, authorizationId: 'g-1', role: 'transit' }), fact({ providerId: MINE, authorizationId: 'g-1' }), fact({ providerId: MINE, authorizationId: 'g-1', dir: 2 })], map, { now: NOW });
  assert.deepEqual(body.quotas[0], { grant: 'out:g-1', friend: LILY, ...window, limit: 20, used: 3, totalLimit: 100, totalUsed: 3 });
  assert.deepEqual(body.rows.map(row => [row[1], row[9]]).sort(), [[1, 1], [2, 2]]);
});

test('summarizeLending marks a byModel cell partialBoundary when any hour in it straddles the window edge (half-hour time zones); whole-hour cells stay unmarked', () => {
  const body = { friends: [PAL], grants: [{ key: 'in:p:a', title: '日常', agent: 'claude-sdk' }], models: ['opus'], quotas: [], incomplete: false,
    rows: [[NOW - 5 * HOUR, 0, 0, 0, 0, 10, 0, 0, 0, 1], [NOW - HOUR, 2, 0, 0, 0, 7, 0, 0, 0, 1]] };
  const half = summarizeLending([body], { from: NOW - 5 * HOUR + HOUR / 2, to: NOW + HOUR });
  const cells = half.byModel.get('opus');
  assert.equal(cells.find(cell => cell.dir === 'in').partialBoundary, true, '跨过起点的整点');
  assert.equal(cells.find(cell => cell.dir === 'transit').partialBoundary, undefined);
  const end = summarizeLending([body], { from: NOW - 6 * HOUR, to: NOW - HOUR / 2 });
  assert.equal(end.byModel.get('opus').find(cell => cell.dir === 'transit').partialBoundary, true, '跨过终点的整点');
  const whole = summarizeLending([body], { from: NOW - 6 * HOUR, to: NOW + HOUR });
  assert.ok(whole.byModel.get('opus').every(cell => cell.partialBoundary === undefined));
});

test('a relay node B that both uses A itself and relays A to C counts each relayed turn once as transit, never again as finalIn or originOut, and syncs only its direct peers', () => {
  // B 上：A 借给 B 的授权（借入）、B 经中转运行时转借给 C 的红包授权（friends/agent-lending@1 标 role transit、dir 2）。
  const A = `ed25519:${'5'.repeat(64)}`, C = `ed25519:${'6'.repeat(64)}`, UP = 'a0000000-0000-4000-8000-0000000000a1', TRANSIT = 'e0000000-0000-4000-8000-0000000000e1';
  const UP_TARGET = 'f0000000-0000-4000-8000-0000000000f1';
  const relay = lendingMap([{ local: true, status: {
    lent: [{ authorizationId: 'pkt-c', friend: C, subject: 'rootAuthor', agent: UP_TARGET, agentId: '', title: '转给 C', role: 'transit', dir: 2, upstreamTarget: UP_TARGET }],
    borrowed: [{ providerId: UP, authorizationId: 'a-to-b', friend: A, agent: 'claude-sdk', title: 'A 的 Claude', available: true }] } }]);
  // 自用 A 的一轮；C 经 B 转借的一轮：B 的中转运行时那段（下游）与 B 向 A 借的那段（上游）执行号相同。
  const own = fact({ providerId: UP, authorizationId: 'a-to-b' });
  const down = fact({ providerId: TRANSIT, authorizationId: 'pkt-c', usage: { asked: 'claude-opus-5-5', input: 40, output: 4 } });
  const up = { ...down, providerId: UP, authorizationId: 'a-to-b' };
  const body = lendingBody([own, down, up], relay, { now: NOW });
  assert.deepEqual(lineup(body), [
    [0, A, `in:${UP}:a-to-b`, 'claude-opus-5-5', [100, 20, 300, 5, 1]],
    [2, C, 'out:pkt-c', 'claude-opus-5-5', [40, 4, 0, 0, 1]],
  ], '自用照常算借入；经手那轮只记一次 transit，上游那段不再算借入');
  const sum = summarizeLending([body], { from: NOW - 10 * HOUR, to: NOW + HOUR });
  assert.deepEqual([sum.totals.in.turns, sum.totals.out.turns, sum.totals.transit.turns], [1, 0, 1], '主榜的借入、借出都不被经手污染');
  const bodies = buildLendingSyncBodies([own, down, up], relay, { now: NOW });
  assert.deepEqual(bodies['2026-12'].rows, [[HOURS[0], 0, 0, 100, 20, 300, 5, 1], [HOURS[0], 2, 0, 40, 4, 0, 0, 1]]);
  assert.deepEqual([bodies['2026-12'].peers, bodies['2026-12'].peerRows], [[A, C], [[0, 0, 100, 20, 300, 5, 1], [1, 1, 40, 4, 0, 0, 1]]], '经手那行的对端是直接下游 C，不是上游 A');
  const text = JSON.stringify(bodies);
  for (const secret of [UP, TRANSIT, UP_TARGET, 'pkt-c', 'a-to-b', down.executionId]) assert.ok(!text.includes(secret), secret);
});

// ——— coda/token-lending 的直接对端扩展 ———

const friendKey = i => `ed25519:${String(i).padStart(64, '0')}`;
const NOEL = `ed25519:${'7'.repeat(64)}`, KAI = `ed25519:${'8'.repeat(64)}`, TIM = `ed25519:${'9'.repeat(64)}`;
// 每一行下各对端的五项之和加上这一行的未归属项（unresolvedRows，没有就是 0）：必须等于基础行。
const peerSums = body => {
  const sums = body.rows.map(() => [0, 0, 0, 0, 0]);
  for (const [at, , ...counts] of body.peerRows) counts.forEach((value, j) => { sums[at][j] += value; });
  for (const [at, ...counts] of body.unresolvedRows ?? []) counts.forEach((value, j) => { sums[at][j] += value; });
  return sums;
};
const conserved = (body, label) => assert.deepEqual(peerSums(body), body.rows.map(row => row.slice(3)), label);
const sizeOf = body => Buffer.byteLength(JSON.stringify(body));

test('peers cover all three direct roles (borrowed from, lent to, handled for); several friends in one hour and model stay apart and add up to each row; a relay lists only its direct downstream, with no chain', () => {
  const many = lendingMap([{ local: true, status: {
    lent: [{ authorizationId: 'g-1', friend: LILY, agentId: 'codex', title: 'Codex' }, { authorizationId: 'g-3', friend: NOEL, agentId: 'codex', title: 'Codex' },
      { authorizationId: 'pkt', friend: TIM, agentId: '', title: '转', role: 'transit', dir: 2, chain: ['up-1', 'up-2'] }],
    borrowed: [{ providerId: BORROWED, authorizationId: 'a', friend: PAL, agent: 'claude-sdk', title: '日常' }, { providerId: SPACE, authorizationId: 'k', friend: KAI, agent: 'claude-sdk', title: 'K' }] } }]);
  const at = { startedAt: NOW - HOUR, endedAt: NOW - HOUR + 1 };
  const facts = [
    fact({ ...at, usage: { asked: 'm', input: 100, output: 1 } }), fact({ ...at, providerId: SPACE, authorizationId: 'k', usage: { asked: 'm', input: 10, output: 2, cacheRead: 3 } }),
    fact({ ...at, providerId: MINE, authorizationId: 'g-1', usage: { asked: 'm', input: 7 } }), fact({ ...at, providerId: MINE, authorizationId: 'g-3', usage: { asked: 'm', input: 3, cacheWrite: 1 } }),
    fact({ ...at, providerId: MINE, authorizationId: 'g-3', usage: { asked: 'm', input: 4 } }), fact({ ...at, providerId: MINE, authorizationId: 'pkt', usage: { asked: 'm', input: 9, output: 9 } }),
  ];
  const body = buildLendingSyncBodies(facts, many, { now: NOW })['2026-12'];
  assert.deepEqual(body.rows, [[HOURS[0], 0, 0, 110, 3, 3, 0, 2], [HOURS[0], 1, 0, 14, 0, 0, 1, 3], [HOURS[0], 2, 0, 9, 9, 0, 0, 1]], '一个角色一行，几位好友合在这一行里');
  assert.deepEqual(body.peers, [PAL, LILY, NOEL, KAI, TIM], '字典序、去重');
  assert.deepEqual(body.peerRows, [[0, 0, 100, 1, 0, 0, 1], [0, 3, 10, 2, 3, 0, 1], [1, 1, 7, 0, 0, 0, 1], [1, 2, 7, 0, 0, 1, 2], [2, 4, 9, 9, 0, 0, 1]]);
  conserved(body);
  assert.deepEqual(Object.keys(body), ['v', 'models', 'rows', 'incomplete', 'normalized', 'peers', 'peerRows'], 'v1 基础结构在前，旧版读端忽略后面的扩展');
  assert.ok(!JSON.stringify(body).includes('up-1'), '多跳上游不进对端');
  assert.deepEqual(buildLendingSyncBodies([...facts].reverse(), many, { now: NOW })['2026-12'], body, '事实顺序不影响内容：内容一样记录就一样');
});

test('the peer detail follows the same dedupe as the rows: a run reported twice, and a relayed run seen from both sides, count once for the one direct peer', () => {
  const A = `ed25519:${'5'.repeat(64)}`, C = `ed25519:${'6'.repeat(64)}`, UP = 'a0000000-0000-4000-8000-0000000000a1', TRANSIT = 'e0000000-0000-4000-8000-0000000000e1';
  const relay = lendingMap([{ local: true, status: {
    lent: [{ authorizationId: 'pkt-c', friend: C, agentId: '', title: '转给 C', role: 'transit', dir: 2 }],
    borrowed: [{ providerId: UP, authorizationId: 'a-to-b', friend: A, agent: 'claude-sdk', title: 'A 的 Claude' }] } }]);
  const down = fact({ providerId: TRANSIT, authorizationId: 'pkt-c', usage: { asked: 'm', input: 40, output: 4 } }), up = { ...down, providerId: UP, authorizationId: 'a-to-b' };
  const body = buildLendingSyncBodies([down, up, down], relay, { now: NOW })['2026-12'];
  assert.deepEqual([body.peers, body.peerRows], [[C], [[0, 0, 40, 4, 0, 0, 1]]], '上游那段不再算借自 A，下游只算一次');
  conserved(body);
});

test('folding small models into other folds their peer detail with them: every row still equals the sum of its peers, down to a budget that holds nothing but other; below that the block is the plain summary marked budget', () => {
  const trio = lendingMap([{ status: { lent: [], borrowed: [['a', PAL], ['b', LILY], ['c', NOEL]].map(([authorizationId, friend]) => ({ providerId: BORROWED, authorizationId, friend, agent: 'claude-sdk', title: authorizationId })) } }]);
  const at = Date.UTC(2026, 11, 3);
  const facts = Array.from({ length: 24 * 30 }, (_, i) => fact({ authorizationId: 'abc'[i % 3], startedAt: at + Math.floor(i / 30) * HOUR + 60_000, endedAt: at + Math.floor(i / 30) * HOUR + 61_000,
    usage: { asked: `model-${String(i % 30).padStart(2, '0')}`, input: 1000 - (i % 30) * 10, output: 3, cacheRead: i % 30, cacheWrite: 1 } }));
  const whole = buildLendingSyncBodies(facts, trio, { now: NOW });
  assert.deepEqual(whole['2026-12'].peers, [PAL, LILY, NOEL]);
  conserved(whole['2026-12']);
  const seen = new Set();
  for (const limit of [sizeOf(whole['2026-12']), 30_000, 20_000, 12_000, 8_000, 6_000, 4_000, 3_000, 2_500, 2_000, 1_700]) {
    const parts = buildLendingSyncBodies(facts, trio, { now: NOW, maxBytes: limit });
    assert.deepEqual(byHour(parts), byHour(whole), `${limit}：每个整点、角色的数不变`);
    for (const [part, body] of Object.entries(parts)) {
      assert.ok(sizeOf(body) <= limit, `${limit} ${part}`);
      if (body.peers) { conserved(body, `${limit} ${part}`); seen.add(body.models.includes('other') ? 'other+peers' : 'peers'); assert.equal(body.peerDetailOmitted, undefined); } else {
        assert.deepEqual([body.peerRows, body.peerDetailOmitted], [undefined, 'budget'], `${limit} ${part}`);
        seen.add('budget');
      }
    }
  }
  assert.deepEqual([...seen].sort(), ['budget', 'other+peers', 'peers']);
});

test('a block whose peers cannot fit even as one other-only week falls back to the plain v1 rows marked budget (when the marker fits), without throwing; only a plain summary over budget still throws', () => {
  const friends = Array.from({ length: 40 }, (_, i) => friendKey(i + 1));
  const crowd = lendingMap([{ status: { lent: [], borrowed: friends.map((friend, i) => ({ providerId: BORROWED, authorizationId: `g${i}`, friend, agent: 'claude-sdk', title: `授权 ${i}` })) } }]);
  const start = Date.UTC(2026, 11, 1);
  const facts = friends.flatMap((_, i) => Array.from({ length: 48 }, (_, h) => fact({ authorizationId: `g${i}`, startedAt: start + h * HOUR + 60_000, endedAt: start + h * HOUR + 61_000, usage: { asked: 'm', input: 1 + i, output: 1 } })));
  const whole = buildLendingSyncBodies(facts, crowd, { now: NOW })['2026-12'];
  assert.equal(whole.peers.length, 40);
  conserved(whole);
  const limit = 12_000, parts = buildLendingSyncBodies(facts, crowd, { now: NOW, maxBytes: limit });
  assert.deepEqual(Object.keys(parts), ['2026-12-w1'], '先拆月、半月，拆到周仍放不下');
  const body = parts['2026-12-w1'];
  assert.deepEqual([body.peers, body.peerRows, body.peerDetailOmitted], [undefined, undefined, 'budget']);
  assert.deepEqual([body.v, body.models, body.rows, body.incomplete, body.normalized], [1, whole.models, whole.rows, false, true], '基础 v1 汇总一行不少');
  assert.ok(sizeOf(body) <= limit);
  // 基础汇总刚好放得下、再写一个标记就超：不写标记，也不报错。
  const { peerDetailOmitted, ...plain } = body;
  assert.deepEqual(buildLendingSyncBodies(facts, crowd, { now: NOW, maxBytes: sizeOf(plain) })['2026-12-w1'], plain);
  assert.throws(() => buildLendingSyncBodies(facts, crowd, { now: NOW, maxBytes: sizeOf(plain) - 1 }), /预算/);
});

test('a borrowed run whose direct peer cannot be pinned down (several providers\' links disagreeing, or an invalid key) no longer drops the block\'s peers: it goes to unresolvedRows on its own row and every row still conserves; one friend behind several links, or a lone link, is confirmed', () => {
  const link = (authorizationId, friend) => ({ providerId: BORROWED, authorizationId, friend, agent: 'claude-sdk', title: authorizationId });
  const mapOf = (...borrowed) => lendingMap([{ status: { lent: [], borrowed } }]);
  const build = (facts, linked, over = {}) => buildLendingSyncBodies(facts, linked, { now: NOW, ...over });
  const stray = fact({ authorizationId: 'zzz' });   // 授权号对不上对照里的任何一条：只认到出借方运行时
  const conflict = build([stray, fact({ authorizationId: 'a' })], mapOf(link('a', PAL), link('b', LILY)))['2026-12'];
  assert.deepEqual(conflict.rows, [[HOURS[0], 0, 0, 200, 40, 600, 10, 2]], '基础汇总完整：好友认得 candidates[0] 的那条，行照旧');
  assert.deepEqual([conflict.peers, conflict.peerRows, conflict.unresolvedRows, conflict.peerDetailOmitted], [[PAL], [[0, 0, 100, 20, 300, 5, 1]], [[0, 100, 20, 300, 5, 1]], undefined], '确认的 PAL 照带，没确认的那一笔记在这一行的 unresolvedRows');
  conserved(conflict);
  assert.deepEqual(Object.keys(conflict), ['v', 'models', 'rows', 'incomplete', 'normalized', 'peers', 'peerRows', 'unresolvedRows']);
  const none = build([stray], mapOf(link('a', PAL), link('b', LILY)))['2026-12'];
  assert.deepEqual([none.peers, none.peerRows, none.unresolvedRows, none.peerDetailOmitted], [[], [], [[0, 100, 20, 300, 5, 1]], undefined], '一笔确认的都没有：peers 与 peerRows 是空的，整行都是未归属');
  conserved(none);
  const same = build([stray, fact({ authorizationId: 'a' })], mapOf(link('a', PAL), link('b', PAL)))['2026-12'];
  assert.deepEqual([same.peers, same.peerRows, same.unresolvedRows, same.peerDetailOmitted], [[PAL], [[0, 0, 200, 40, 600, 10, 2]], undefined, undefined], '几条授权指向同一位好友：确认，没有 unresolvedRows');
  const lone = build([stray], mapOf(link('a', PAL)))['2026-12'];
  assert.deepEqual([lone.peers, lone.peerRows, lone.unresolvedRows], [[PAL], [[0, 0, 100, 20, 300, 5, 1]], undefined], '只有一条候选也算确认');
  for (const friend of ['not-a-key', `ed25519:${'A'.repeat(64)}`, `ed25519:${'1'.repeat(63)}`]) {
    const bad = build([fact()], mapOf(link('a', friend)))['2026-12'];
    assert.deepEqual([bad.peers, bad.peerRows, bad.unresolvedRows, bad.peerDetailOmitted, bad.rows.length], [[], [], [[0, 100, 20, 300, 5, 1]], undefined, 1], friend);
  }
  // 逐行：同一块里没有未归属的行不带 unresolvedRows 项，行序号对的是 rows 的下标。
  const later = fact({ authorizationId: 'a', startedAt: NOW - 2 * HOUR, endedAt: NOW - 2 * HOUR + 1 });
  const rowwise = build([stray, fact({ authorizationId: 'a' }), later], mapOf(link('a', PAL), link('b', LILY)))['2026-12'];
  assert.deepEqual([rowwise.rows.map(row => row[0]), rowwise.unresolvedRows], [[HOURS[1], HOURS[0]], [[1, 100, 20, 300, 5, 1]]], '只有第二行（整点 HOURS[0]）含未归属');
  conserved(rowwise);
  // 「同一块」：十一月那块里有对不出对端的，十二月的块照常带对端、没有 unresolvedRows。
  const nov = Date.UTC(2026, 10, 20, 23, 30);
  const split = build([fact({ authorizationId: 'zzz', startedAt: nov, endedAt: nov }), fact({ authorizationId: 'a' })], mapOf(link('a', PAL), link('b', LILY)));
  assert.deepEqual([split['2026-11'].peers, split['2026-11'].unresolvedRows, split['2026-12'].peers, split['2026-12'].unresolvedRows], [[], [[0, 100, 20, 300, 5, 1]], [PAL], undefined]);
  // 预算：未归属明细算进字节预算；带明细放不下退回基础汇总，容纳得下才写 budget，不再写 unresolved。
  const { peers, peerRows, unresolvedRows, ...plain } = conflict;
  const tight = { maxBytes: sizeOf(plain) };
  assert.deepEqual(build([stray, fact({ authorizationId: 'a' })], mapOf(link('a', PAL), link('b', LILY)), tight)['2026-12-w1'], plain, '标记放不下就不写，也不报错');
  const marked = build([stray, fact({ authorizationId: 'a' })], mapOf(link('a', PAL), link('b', LILY)), { maxBytes: sizeOf(plain) + 40 })['2026-12-w1'];
  assert.deepEqual([marked.peers, marked.peerRows, marked.unresolvedRows, marked.peerDetailOmitted, marked.rows], [undefined, undefined, undefined, 'budget', plain.rows]);
});

test('a block mixing confirmed and unconfirmed peers: 200 from friend A and 300 unconfirmed on one model keeps A and records the 300 on that row only, the fully confirmed model next to it carries no unresolved part, the old 8-column rows total 500', () => {
  const link = (authorizationId, friend) => ({ providerId: BORROWED, authorizationId, friend, agent: 'claude-sdk', title: authorizationId });
  const linked = lendingMap([{ status: { lent: [], borrowed: [link('a', PAL), link('b', LILY)] } }]);
  const facts = [fact({ authorizationId: 'a', usage: { asked: 'claude-opus-5-5', input: 200 } }), fact({ authorizationId: null, usage: { asked: 'claude-opus-5-5', input: 300 } }),
    fact({ authorizationId: 'a', usage: { asked: 'gpt-6-sol', input: 7, output: 1 } })];
  const body = buildLendingSyncBodies(facts, linked, { now: NOW })['2026-12'];
  assert.deepEqual(body.models, ['claude-opus-5-5', 'gpt-6-sol']);
  assert.deepEqual(body.rows, [[HOURS[0], 0, 0, 500, 0, 0, 0, 2], [HOURS[0], 0, 1, 7, 1, 0, 0, 1]], '旧版读端看到的基础行：同型号 500');
  assert.deepEqual([body.peers, body.peerRows, body.unresolvedRows], [[PAL], [[0, 0, 200, 0, 0, 0, 1], [1, 0, 7, 1, 0, 0, 1]], [[0, 300, 0, 0, 0, 1]]]);
  conserved(body);
  assert.equal(body.peerDetailOmitted, undefined);
  assert.deepEqual(buildLendingSyncBodies([...facts].reverse(), linked, { now: NOW })['2026-12'], body, '事实顺序不影响内容');
});

test('folding small models into other folds their unresolved part with them: every row still equals its confirmed peers plus its unresolved row, at every budget; only a budget too small for any detail falls back to the plain summary marked budget', () => {
  const trio = lendingMap([{ status: { lent: [], borrowed: [['a', PAL], ['b', LILY], ['c', NOEL]].map(([authorizationId, friend]) => ({ providerId: BORROWED, authorizationId, friend, agent: 'claude-sdk', title: authorizationId })) } }]);
  const at = Date.UTC(2026, 11, 3);
  // 第四个出借授权号认不出（没有授权号、同一运行时三位不同好友的候选）：每四轮有一轮没确认出对端。
  const facts = Array.from({ length: 24 * 30 }, (_, i) => fact({ authorizationId: i % 4 === 3 ? null : 'abc'[i % 4], startedAt: at + Math.floor(i / 30) * HOUR + 60_000, endedAt: at + Math.floor(i / 30) * HOUR + 61_000,
    usage: { asked: `model-${String(i % 30).padStart(2, '0')}`, input: 1000 - (i % 30) * 10, output: 3, cacheRead: i % 30, cacheWrite: 1 } }));
  const whole = buildLendingSyncBodies(facts, trio, { now: NOW });
  assert.ok(whole['2026-12'].unresolvedRows.length > 0);
  conserved(whole['2026-12']);
  const seen = new Set();
  for (const limit of [sizeOf(whole['2026-12']), 30_000, 20_000, 12_000, 8_000, 6_000, 4_000, 3_000, 2_500, 2_000, 1_700]) {
    const parts = buildLendingSyncBodies(facts, trio, { now: NOW, maxBytes: limit });
    assert.deepEqual(byHour(parts), byHour(whole), `${limit}：每个整点、角色的数不变`);
    for (const [part, body] of Object.entries(parts)) {
      assert.ok(sizeOf(body) <= limit, `${limit} ${part}`);
      if (body.peers) { conserved(body, `${limit} ${part}`); seen.add(body.models.includes('other') ? 'other+unresolved' : 'unresolved'); assert.ok(body.unresolvedRows.length > 0); assert.equal(body.peerDetailOmitted, undefined); } else {
        assert.deepEqual([body.peerRows, body.unresolvedRows, body.peerDetailOmitted], [undefined, undefined, 'budget'], `${limit} ${part}`);
        seen.add('budget');
      }
    }
  }
  assert.deepEqual([...seen].sort(), ['budget', 'other+unresolved', 'unresolved']);
});

test('a run whose provider has candidate links pointing at different friends is not pinned to the first candidate: the body keeps the numbers under an empty friend, the page summary keeps it out of every friend and borrow cell but in the totals', () => {
  const link = (authorizationId, friend) => ({ providerId: BORROWED, authorizationId, friend, agent: 'claude-sdk', title: authorizationId });
  const mapOf = (...borrowed) => lendingMap([{ local: true, status: { lent: [], borrowed } }]);
  const stray = fact({ authorizationId: null, usage: { asked: 'claude-opus-5-5', input: 50 } });   // 没有授权号、同一运行时两位不同好友的候选：认不出是 PAL 还是 LILY
  const clear = fact({ authorizationId: 'a', usage: { asked: 'claude-opus-5-5', input: 7 } });
  const body = lendingBody([stray, clear], mapOf(link('a', PAL), link('b', LILY)), { now: NOW });
  assert.deepEqual(lineup(body).map(row => [row[0], row[1], row[2], row[4][0], row[4][4]]), [[0, '', `in:${BORROWED}:?`, 50, 1], [0, PAL, `in:${BORROWED}:a`, 7, 1]], '没确认的好友项是空串，不是候选里排第一的 PAL；数照留');
  assert.ok(!JSON.stringify(body.friends).includes(LILY));
  const summary = summarizeLending(lendingParts(body), window);
  assert.deepEqual([...summary.friends.keys()], [PAL], '没确认的不成为一位好友');
  assert.deepEqual([summary.totals.in.totalTokens, summary.totals.in.turns, summary.totals.in.friends], [57, 2, 1], '合计里数不丢，好友数只算确认出的');
  assert.deepEqual(summary.byModel.get('claude-opus-5-5').map(cell => [cell.dir, cell.friend, cell.key, cell.totalTokens]), [['in', '', `in:${BORROWED}:?`, 50], ['in', PAL, `in:${BORROWED}:a`, 7]], '没确认的借入格子也留在型号下（好友是空串），消耗榜才不会当成自用');
  assert.ok(![...summary.friends.values()].some(sides => sides.in.some(line => line.key === `in:${BORROWED}:?`)), '它不进任何好友的行');
  // 候选都指向同一位好友（几条授权）、只有一个候选，仍认得是那位；对照里的好友不是合法公钥的，也不当作好友。
  const same = lendingBody([stray], mapOf(link('a', PAL), link('b', PAL)), { now: NOW });
  assert.deepEqual(lineup(same).map(row => row[1]), [PAL]);
  assert.deepEqual(lineup(lendingBody([stray], mapOf(link('a', PAL)), { now: NOW })).map(row => row[1]), [PAL]);
  assert.deepEqual(lineup(lendingBody([clear], mapOf(link('a', 'not-a-key')), { now: NOW })).map(row => row[1]), ['']);
  assert.deepEqual(summarizeLending(lendingParts(lendingBody([clear], mapOf(link('a', 'not-a-key')), { now: NOW })), window).friends.size, 0);
  // 好友项既不是公钥也不是空串（手写的坏记录）：只进合计，不进型号下的格子。
  const junk = { friends: ['junk'], grants: [{ key: 'in:p:a', title: 't', agent: 'x' }], models: ['m'], quotas: [], incomplete: false, rows: [[NOW - HOUR, 0, 0, 0, 0, 9, 0, 0, 0, 1]] };
  const read = summarizeLending([junk], window);
  assert.deepEqual([read.totals.in.totalTokens, read.totals.in.friends, read.byModel.size, read.friends.size], [9, 0, 0, 0]);
});

test('-free／:free 的型号：借用记录按基础型号记；回合仍记在请求型号上；缓存的旧记录读回时也按基础型号归并', () => {
  const FLASH = 'deepseek-v4.1-flash';
  const [models, turns] = byModel({ asked: `${FLASH}-free`, breakdown: [{ served: 'claude-haiku-5-5', input: 50 }, { model: `${FLASH}-free`, input: 7 }, { served: `${FLASH}:free`, input: 3 }] });
  assert.deepEqual(models, { 'claude-haiku-5-5': [50, 0, 0, 0, 0], [FLASH]: [10, 0, 0, 0, 1] });
  assert.equal(turns, 1);
  assert.deepEqual(byModel({ asked: `opencode-zen/${FLASH}-free`, input: 4 })[0], { [`opencode-zen/${FLASH}`]: [4, 0, 0, 0, 1] });
  // 升级前已写下的 lending 记录里还是带后缀的名字：页面按基础型号合起来，与消耗榜同一个键。
  const old = { friends: [PAL], grants: [{ key: 'in:p:a', title: 't', agent: 'x' }], models: [`${FLASH}-free`, `${FLASH}:free`, FLASH], quotas: [], incomplete: false,
    rows: [0, 1, 2].map(model => [NOW - HOUR, 0, 0, 0, model, 1, 0, 0, 0, 1]) };
  const summary = summarizeLending([old], { ...window, prices: { [FLASH]: [10, 0, 0, 0] } });
  assert.deepEqual([...summary.byModel.keys()], [FLASH]);
  assert.deepEqual(summary.friends.get(PAL).in[0].models, [FLASH]);
  assert.equal(summary.totals.in.totalTokens, 3);
  assert.ok(Math.abs(summary.totals.in.cost - 30 / 1e6) < 1e-12, '三行都按基础型号的价计');
  assert.equal(summary.totals.in.unpricedTokens, 0);
});

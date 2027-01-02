import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DIMENSIONS, DRILL_ORDER, TOKEN_PARTS, curvePoints, nextGroupBy, queryCube, removeFilter } from '../../../plugins/token-board/lib/cube.mjs';
import { summarize } from '../../../plugins/token-board/lib/merge.mjs';
import { recoverBuckets } from '../../../plugins/token-board/lib/usage.mjs';
import { A, B, C, X, Y, DAY, NOW, bucket, meteredOf, stateOf, usageOf, mirrorDay, mirrorToday, resourceUsageOf, pluginsOf } from './boards.mjs';

process.env.TZ = 'UTC';
const slot = 1_800_000;
const options = { from: DAY, to: NOW, range: 'today', prices: { opus: [1, 2, 3, 4], mini: [2, 3, 4, 5] } };
const read = entries => summarize(entries, options);
const local = (buckets, machine = X, author = A) => usageOf(machine, { author, sourceId: machine.id, buckets });
const row = (input, extra) => ({ ...bucket(DAY, input), ...extra });
const by = (dim, value) => ({ dim, value });
const me = by('person', A), opus = by('model', 'opus');
const mixed = () => read([stateOf(X, { author: A, friends: [B] }),
  ...local([row(100, { output: 7, cacheRead: 3, cacheWrite: 2 }), row(10, { model: 'mini' })]),
  ...local([row(80, { agent: 'other' })], { ...Y, name: X.name }),
  mirrorToday(X, A, 'tablet', [row(13)]), mirrorToday(Y, B, 'friend-private', [row(50), row(3, { model: 'ghost' })])]);

function reconcile({ cube, board, mine }) {
  for (const [key, member] of cube.members) {
    const target = member.author ? board.entries.find(e => e.author === member.author) : mine;
    const { summary } = queryCube(cube, { filters: [by('person', key)] });
    for (const k of [...TOKEN_PARTS, 'totalTokens', 'turns', 'reportedTurns', 'cost', 'unpricedTokens']) assert.equal(summary[k], target[k], k);
  }
}
function conserve(cube, filters = []) {
  for (const groupBy of DRILL_ORDER) for (const metric of ['tokens', 'cost', 'turns']) {
    const q = queryCube(cube, { filters, groupBy, metric, topN: 1 });
    if (!q.availableDims[groupBy] || q.metricUnsupported) continue;
    const total = q.summary[metric === 'tokens' ? 'totalTokens' : metric];
    for (const actual of [q.rows.reduce((s, r) => s + r.val, 0), q.series.reduce((s, r) => s + r.cum.at(-1), 0)]) {
      if (metric === 'cost') assert.ok(Math.abs(actual - total) < 1e-9);
      else assert.equal(actual, total);
    }
  }
}

test('切片按五维正交组合，三种度量按行及按桶守恒，成员逐项对账', () => {
  const result = mixed(), { cube } = result;
  reconcile(result);
  assert.deepEqual(DRILL_ORDER, ['person', 'model', 'agent', 'machine', 'tokenPart']);
  const filters = [me, opus, by('agent', 'claude'), by('machine', X.id), by('tokenPart', 'output')];
  for (let n = 0; n < filters.length; n++) conserve(cube, filters.slice(0, n));
  assert.equal(queryCube(cube, { filters }).summary.totalTokens, 7);
  assert.equal(queryCube(cube, { filters: filters.toReversed() }).summary.totalTokens, 7);
  assert.deepEqual(queryCube(cube).summary.unpricedModels, ['ghost']);
  assert.equal(queryCube(cube).summary.unpricedTokens, 3);
  assert.equal(queryCube(cube).rows[0].label, result.titles.get(A));
});

test('构成顺序固定，成本按四档计价，回合不可拆', () => {
  const { cube } = mixed();
  const opts = { filters: [me, opus, by('machine', X.id)], groupBy: 'tokenPart', topN: 1 };
  const q = queryCube(cube, { ...opts, metric: 'cost' });
  assert.equal(DIMENSIONS.tokenPart.drillable, false);
  assert.equal(q.canDrill, false);
  assert.deepEqual(q.series.map(r => r.key), TOKEN_PARTS);
  assert.deepEqual(q.rows.map(r => r.val), [100, 14, 9, 8].map(v => v / 1e6));
  const turns = queryCube(cube, { ...opts, metric: 'turns' });
  assert.equal(turns.metricUnsupported, true);
  assert.equal(turns.summary.turns, 1);
  assert.ok(turns.rows.every(r => !r.turns && !r.val && !r.nextDim && r.inc.every(v => !v)));
});

test('同名设备分离，仅本人切片开放设备，镜像保量且不会反查好友来源', () => {
  const { cube } = mixed();
  for (const filters of [[], [opus], [by('person', B)]]) {
    const q = queryCube(cube, { filters, groupBy: 'machine' });
    assert.equal(q.availableDims.machine, false);
    assert.notEqual(q.effGroupBy, 'machine');
  }
  assert.ok(cube.facts.filter(f => f.person === B).every(f => f.machine === null));
  assert.ok(!JSON.stringify(cube.facts).includes('friend-private'));
  const q = queryCube(cube, { filters: [me], groupBy: 'machine' });
  assert.deepEqual(q.rows.map(r => r.key), ['x', 'y', '__mirrored__']);
  assert.notEqual(q.rows[0].label, q.rows[1].label);
  assert.equal(q.rows[2].label, '其他设备');
  assert.equal(queryCube(cube, { filters: [by('machine', '__mirrored__')] }).summary.totalTokens, 13);
});

test('归档与过期 48 小时曲线：按 Agent、型号、分项逐槽截断，差额落曲线结束桶', () => {
  const archive = [row(10, { output: 40, turns: 3 }), row(100, { agent: 'codex' }), row(60, { model: 'mini' })];
  const slots = [row(80, { output: 5 }), row(50, { start: DAY + slot, agent: 'codex', turns: 8 }),
    row(20, { start: DAY + slot, model: 'mini' }), row(200, { model: 'ghost' })];
  const result = read([stateOf(X, { author: A, friends: [B] }), mirrorDay(X, B, 'secret', archive),
    mirrorToday(X, B, 'secret', slots, 1, DAY + slot), ...local(archive)]);
  reconcile(result);
  const { cube } = result, filters = [by('person', B)];
  conserve(cube, filters);
  const query = metric => queryCube(cube, { filters, groupBy: 'agent', metric }).rows.find(r => r.key === 'claude').inc;
  assert.deepEqual(query('tokens').slice(0, 3), [15, 20, 75]);
  assert.deepEqual(query('turns').slice(0, 3), [1, 1, 2]);
  assert.deepEqual(queryCube(cube, { filters: [...filters, opus], groupBy: 'tokenPart' }).rows[0].inc.slice(0, 3), [10, 50, 50]);
  const fallback = read(local(archive, X, null));
  reconcile(fallback);
  assert.deepEqual(queryCube(fallback.cube).rows.map(r => [r.key, r.label, r.author, r.self]), [['me', '我', null, true]]);
});

test('回合只向同来源的实际型号归因，跨槽保留原请求时间，不跨设备', () => {
  const request = row(0, { model: null, asked: 'alias', turns: 4 });
  const served = row(100, { start: DAY + slot, model: null, asked: 'alias', served: 'opus', turns: 0 });
  const result = read([stateOf(X, { author: A }), ...local([request, served]), ...local([request], Y)]);
  reconcile(result);
  const { rows } = queryCube(result.cube, { groupBy: 'model', metric: 'turns' });
  assert.deepEqual(rows.map(r => [r.key, r.inc[0], r.inc[1]]), [['opus', 4, 0], ['alias', 4, 0]]);
});

test('长尾拉入与其他逐桶互斥，平局按键稳定排序', () => {
  const { cube } = read(local(['b', 'a', 'c', 'd'].map((model, i) => row(20, { model, start: DAY + i * slot })), X, null));
  const q = queryCube(cube, { groupBy: 'model', topN: 1, pinned: ['c'] });
  assert.deepEqual(q.series.map(r => r.key), ['a', 'c', '__other__']);
  const last = q.series.at(-1);
  assert.equal(last.otherCount, 2);
  assert.equal(last.dashed, true);
  assert.deepEqual(last.inc.slice(0, 4), [20, 0, 0, 20]);
  assert.equal(q.series.reduce((s, r) => s + r.cum.at(-1), 0), q.summary.totalTokens);
});

test('曲线从 0 起、终点等于榜上的总数：三种指标、含「其他」都一样；数据停得早的人画到 TA 最后更新的时刻，没有更早的点被丢掉', () => {
  const early = DAY + 3 * slot + 600_000;
  const { cube } = read([stateOf(X, { author: A, friends: [B, C] }), ...local([row(100), row(40, { start: DAY + 5 * slot })]),
    mirrorToday(Y, B, 'b', [row(50), row(9, { start: DAY + 3 * slot })], early), mirrorToday(Y, C, 'c', [row(7, { model: 'mini' })])]);
  for (const metric of ['tokens', 'cost', 'turns']) for (const topN of [1, 5]) {
    const q = queryCube(cube, { metric, topN });
    for (const line of q.series) {
      const points = curvePoints(q, line), target = line.otherCount ? q.rows.slice(topN).reduce((sum, one) => sum + one.val, 0) : q.rows.find(one => one.key === line.key).val;
      assert.deepEqual(points[0], [DAY, 0]);
      assert.equal(points.at(-1)[1], target, `${metric} ${line.label}`);
      assert.ok(points.every(([x, y], i) => !i || (x > points[i - 1][0] && y >= points[i - 1][1] - 1e-12)), '时刻递增、数不减');
    }
  }
  const q = queryCube(cube), lineOf = key => curvePoints(q, q.series.find(one => one.key === key));
  assert.equal(lineOf(A).at(-1)[0], NOW - 1, '本人画到此刻');
  assert.deepEqual(lineOf(B).slice(-2), [[DAY + 3 * slot, 50], [early, 59]]);
});

test('预编排跳过单值，删中间胶囊反转为跨成员比较', () => {
  const { cube } = mixed();
  assert.equal(nextGroupBy(cube, [], 'person', A), 'model');
  assert.equal(nextGroupBy(cube, [me], 'model', 'opus'), 'agent');
  assert.equal(nextGroupBy(cube, [me], 'model', 'mini'), 'tokenPart');
  const next = removeFilter(cube, [me, opus], 'person', 'tokenPart');
  assert.deepEqual(next, { filters: [opus], groupBy: 'person' });
  assert.deepEqual(queryCube(cube, next).rows.map(r => r.author), [A, B]);
  assert.equal(removeFilter(cube, [me, opus], 'person', 'machine').groupBy, 'person');
  assert.equal(removeFilter(cube, [me], 'person', 'agent').groupBy, 'person');
});

test('点开一个人总是先到型号，哪怕只有一个、或窗口里没有用量；型号再往下、先选别的再到人，单值的照旧跳过', () => {
  const { cube } = read([stateOf(X, { author: A, friends: [B, C] }), ...local([row(100)]), mirrorToday(Y, B, 'b', [row(50)]), mirrorToday(Y, C, 'c', [row(9, { start: DAY - 86_400_000 })])]);
  assert.deepEqual(queryCube(cube).rows.map(r => [r.key, r.nextDim]), [[A, 'model'], [B, 'model'], [C, 'model']]);
  for (const person of [A, B, C]) assert.equal(nextGroupBy(cube, [], 'person', person), 'model');
  const friend = queryCube(cube, { filters: [by('person', B)], groupBy: 'model' });
  assert.deepEqual(friend.rows.map(r => [r.key, r.totalTokens, r.nextDim]), [['opus', 50, 'tokenPart']]);
  assert.deepEqual(queryCube(cube, { filters: [by('person', C)], groupBy: 'model' }).rows, []);
  assert.equal(nextGroupBy(cube, [opus], 'person', B), 'tokenPart', '型号已经选了');
  assert.equal(nextGroupBy(cube, [by('agent', 'claude')], 'person', B), 'model');
  assert.equal(nextGroupBy(cube, [by('person', B)], 'agent', 'claude'), 'tokenPart', '只有一个型号，从应用往下照旧跳过');
  assert.equal(removeFilter(cube, [by('person', B), opus], 'model', 'tokenPart').groupBy, 'model');
});

test('多本机身份独立，签认回执按最新版融合、应用名映射，空应用归普通会话', () => {
  const receipt = (version, n) => resourceUsageOf(X, { author: A, kind: 'coda/resource-usage', id: 'prov/2026-11-20', version, sig: 'aa',
    body: { v: 1, provider: 'prov', day: '2026-11-20', unit: 'token', items: ['app', ''].map(app => ({ app, model: { a: 'opus' }, slots: [[DAY, n, 0, 0, 0]] })) } });
  const result = read([stateOf(X, { author: A }), stateOf(Y, { author: C }), ...local([row(7)]), ...local([row(20)], Y, C),
    receipt(2, 10), receipt(1, 30), pluginsOf(X, { app: '应用名' })]);
  reconcile(result);
  const { cube } = result;
  assert.deepEqual(queryCube(cube).rows.map(r => [r.key, r.self]), [[A, true], [C, true]]);
  const apps = queryCube(cube, { filters: [me], groupBy: 'agent' });
  assert.deepEqual(apps.rows.map(r => r.label), ['普通会话', '应用名', 'claude']);
  assert.equal(queryCube(cube, { filters: [by('agent', '应用名')] }).availableDims.machine, false);
  assert.equal(queryCube(cube, { filters: [me], groupBy: 'machine' }).rows[0].val, 20);
});

test('没有范围维持旧返回值，空态没有虚构的我，未知型号有 Token 才列', () => {
  assert.ok(!('cube' in summarize([], { from: DAY, to: NOW })));
  const q = queryCube(read([]).cube);
  assert.deepEqual(q.rows, []);
  assert.deepEqual(q.series, []);
  assert.equal(q.summary.totalTokens, 0);
  for (const n of [0, 3]) {
    const { cube } = read(local([row(n, { model: 'unknown' })], X, null));
    assert.deepEqual(queryCube(cube, { groupBy: 'model' }).rows.map(r => r.label), n ? ['未知型号'] : []);
  }
});

test('自定义历史窗口按 UTC 日中点对称取舍，本地和好友、各维度与趋势守恒', () => {
  const day = 24 * 3_600_000, start = DAY - 7 * day;
  const rows = [-1, 0, 1, 2].map((n, i) => ({ ...bucket(start + n * day, 10 ** i), output: 2, cacheRead: 3, cacheWrite: 4 }));
  const entries = [stateOf(X, { author: A, friends: [B] }), ...local(rows), mirrorDay(Y, B, 'other', rows)];
  for (const offset of [8, 0, -8, -12]) {
    const from = start - offset * 3_600_000;
    for (const length of [day, day * 2, day * 2 + 1]) {
      const result = summarize(entries, { ...options, range: 'custom', now: NOW, from, to: from + length });
      const expected = rows.filter(r => r.start + day / 2 >= from && r.start + day / 2 < from + length);
      const input = expected.reduce((sum, r) => sum + r.input, 0);
      assert.equal(result.mine.input, input);
      assert.equal(result.granularity, 'day');
      assert.equal(result.dayOnly, length <= day * 2);
      for (const e of result.board.entries) assert.equal(e.input, input);
      for (const line of result.trend.lines) assert.equal(line.cumulative.at(-1), result.mine.totalTokens);
      reconcile(result);
      conserve(result.cube);
      conserve(result.cube, [me]);
      for (const series of queryCube(result.cube).series) {
        assert.ok([...series.inc, ...series.cum].every(Number.isFinite));
        assert.equal(series.inc.reduce((a, b) => a + b, 0), series.cum.at(-1));
      }
    }
  }
});

test('没报用量的回合：换型号归因、归档配曲线、多台设备、离线补算与回执对账之后都守恒，不为负、不翻倍，按应用列出', () => {
  const silent = (turns, reportedTurns = 0, over = {}) => row(0, { turns, reportedTurns, ...over });
  const missing = ({ cube }, filters = []) => {
    assert.ok(cube.facts.every(f => f.reportedTurns >= 0 && f.reportedTurns <= f.turns), JSON.stringify(cube.facts));
    const { summary, unreported } = queryCube(cube, { filters });
    assert.equal(unreported.reduce((sum, [, n]) => sum + n, 0), summary.turns - summary.reportedTurns);
    return unreported;
  };
  const states = [stateOf(X, { author: A, friends: [B] })];
  // 请求行只有回合，Token 在另一行：回合连同没报的一起归过去；两台各算各的。
  const request = { model: null, asked: 'alias' }, served = row(100, { ...request, served: 'opus', turns: 0, reportedTurns: 0 });
  const devices = read([...states, ...local([silent(4, 3, request), served, silent(2, 0, { agent: 'pi' })]), ...local([silent(1, 0, { agent: 'pi' }), silent(1, 0, { agent: 'kimi' })], Y)]);
  reconcile(devices);
  assert.deepEqual(missing(devices), [['pi', 3], ['claude', 1], ['kimi', 1]]);
  assert.deepEqual(missing(devices, [me, opus]), [['pi', 3], ['claude', 1], ['kimi', 1]]);
  assert.deepEqual(missing(devices, [me, by('machine', Y.id)]), [['kimi', 1], ['pi', 1]]);
  assert.deepEqual(missing(devices, [me, by('tokenPart', 'input')]), [], '构成分不出回合');
  // 曲线停在归档之前，两份里报了的数不一样：逐槽配完仍等于归档。
  for (const [archive, curve, left] of [[[3, 1], [1, 0], 2], [[3, 3], [3, 1], 0], [[2, 1], [2, 2], 1], [[1, 0], [4, 4], 1]]) {
    const result = read([...states, mirrorDay(X, B, 'phone', [row(9, { turns: archive[0], reportedTurns: archive[1] })]),
      mirrorToday(X, B, 'phone', [row(5, { turns: curve[0], reportedTurns: curve[1] })], 1, DAY + slot)]);
    reconcile(result);
    assert.equal(missing(result).reduce((sum, [, n]) => sum + n, 0), left, JSON.stringify([archive, curve]));
  }
  // 补算回一个，就少一个。
  const before = { ...silent(3, 1, { model: null, asked: 'opus', agent: 'kimi', person: A }), service: null, served: null };
  const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 3, reportedTurns: 1 };
  const recovery = { sourceId: 'x', buckets: [{ start: DAY, person: A, agent: 'kimi', service: null, asked: 'opus', served: null, before: counts, recovered: 1, input: 50, output: 0, cacheRead: 0, cacheWrite: 0 }] };
  assert.deepEqual(missing(read([...states, ...local(recoverBuckets([before], 'x', recovery))])), [['kimi', 1]]);
  // 访客的轮次按本机记账算一次，同一笔的回执不带回合，不多出也不抵掉没报的。
  const guest = row(70, { person: C, agent: 'guide', model: null, asked: 'opus', turns: 2, reportedTurns: 1 });
  const receipt = resourceUsageOf(X, { author: C, kind: 'coda/resource-usage', id: 'x/2026-11-20', version: 1, sig: 'aa',
    body: { v: 1, provider: 'x', day: '2026-11-20', unit: 'token', items: [{ app: '', model: { a: 'opus' }, slots: [[DAY, 70, 0, 0, 0]] }] } });
  assert.deepEqual(missing(read([...states, ...meteredOf(X, { author: A, sourceId: 'x', buckets: [guest] }), receipt])), [['guide', 1]]);
  // 好友的记录写着报过的比回合还多：当作都报了，不去抵别的行。
  assert.deepEqual(missing(read([...states, mirrorToday(X, B, 'phone', [silent(1, 9, { agent: 'odd' }), silent(1, 0, { agent: 'pi' })])])), [['pi', 1]]);
  // 说不出型号、又没报用量的回合也是用了的：列出来；报了 0 的占位行照旧不列。
  const unnamed = read(local([silent(2, 0, { model: 'unknown' }), silent(1, 1, { model: 'unknown', agent: 'pi' })]));
  assert.deepEqual(queryCube(unnamed.cube, { groupBy: 'model' }).rows.map(r => [r.label, r.turns]), [['未知型号', 2]]);
});

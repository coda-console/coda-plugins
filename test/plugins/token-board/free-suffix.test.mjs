// -free／:free 后缀的归并边界：只对「原始未映射 ID」剥一次；同型号映射给出的名字、`normalized` 的借用记录、价格键都只套精确别名，不再剥。
// 这里走整条链路：Magpie 的映射与设置 → markSame → 签名记录（月块与 48 小时曲线）写出再读回 → 榜单；借用执行记录 → lendingBody／同步记录 → 读回 → 借用榜；
// 用到的型号名 → 价格记录 → mergePrices → 榜单与借用榜的计价。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sameNames, withWritten } from '../../../plugins/magpie/scripts/same.mjs';
import { buildLendingSyncBodies, lendingBody, lendingMap, lendingParts, summarizeLending } from '../../../plugins/token-board/lib/lending.mjs';
import { summarize } from '../../../plugins/token-board/lib/merge.mjs';
import { buildPriceRecord, mergePrices, usedModels } from '../../../plugins/token-board/lib/prices.mjs';
import { Tally, aliasModelName, lendingModels, buildArchiveBodies, buildTodayBody, canonicalModelName, markSame, modelName, readArchiveRecord, readLendingRecord, readTodayRecord } from '../../../plugins/token-board/lib/usage.mjs';
import { A, B, DAY, NOW, X, lendingOf, lendingUsageOf, mirrorLending, pricesOf, stateOf, usageOf } from './boards.mjs';

const SERVICE = 'coda://openai-responses/11111111-2222-3333-4444-555555555555';
const row = (asked, over = {}) => ({ start: DAY + 3_600_000, person: '', agent: 'codex', service: SERVICE, asked, served: null, input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0, turns: 1, reportedTurns: 1, ...over });
const keys = result => result.models.map(model => model.model).sort();
const tallyOf = rows => { const tally = new Tally(); for (const one of rows) tally.add(one); return tally.result(); };

// 一个请求 ID 经 Magpie 的规则（sameNames）与用户写下的设置（withWritten）、markSame、签名记录写出再读回、榜单，最终落在哪些型号键。
function finalKeys({ ids, same = {}, written = {}, asked }) {
  const names = withWritten(sameNames({ ids, same }), written);
  const buckets = markSame([row(asked)], names, [SERVICE]);
  const body = buildArchiveBodies(buckets)['2026-11'], today = buildTodayBody(buckets, { now: DAY + 4 * 3_600_000 });
  const fromArchive = keys(tallyOf(readArchiveRecord({ id: 'dev/2026-11', body }).days.flatMap(day => day.rows)));
  const fromToday = keys(tallyOf(readTodayRecord({ id: 'dev', body: today }).slots.flatMap(slot => slot.rows)));
  const summary = summarize([stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets })], { from: DAY, to: NOW + 1 });
  const board = summary.board.entries[0].models.map(model => model.model);
  assert.deepEqual([fromToday, board, summary.mine.models.map(model => model.model)], [fromArchive, fromArchive, fromArchive], '本机、写出再读回、榜单是同一个型号键');
  return fromArchive;
}

test('Magpie 的显式设置穿透到最终榜单：写成自身表示不归并，声明或写明的带后缀名字原样保留，没有声明才剥一次', () => {
  const ids = ['p/m-free'];
  assert.deepEqual(finalKeys({ ids, asked: 'p/m-free' }), ['m'], '没有设置：剥一次');
  assert.deepEqual(finalKeys({ ids, written: { 'p/m-free': 'p/m-free' }, asked: 'p/m-free' }), ['p/m-free'], 'magpie.modelNames 写成自身：不归并');
  assert.deepEqual(finalKeys({ ids, same: { 'p/m-free': 'p/m-free' }, asked: 'p/m-free' }), ['p/m-free'], 'modelSameAs 声明成自身：不归并');
  assert.deepEqual(finalKeys({ ids, same: { 'p/m-free': 'special:free' }, asked: 'p/m-free' }), ['special:free'], 'modelSameAs 声明成带后缀的名字');
  assert.deepEqual(finalKeys({ ids: ['p/m'], written: { 'p/m': 'special:free' }, asked: 'p/m' }), ['special:free'], 'magpie.modelNames 写明带后缀的名字');
  assert.deepEqual(finalKeys({ ids: ['p/m', 'p/m-free'], written: { 'p/m': 'special-free' }, asked: 'p/m' }), ['special-free']);
  // auto/<名字> 的名字是用户声明过的带后缀名字时，不再剥。
  assert.deepEqual(finalKeys({ ids: ['auto/special:free'], same: { 'a/x': 'special:free' }, asked: 'auto/special:free' }), ['special:free']);
  assert.deepEqual(finalKeys({ ids: ['auto/special:free'], asked: 'auto/special:free' }), ['special'], '没有声明过：剥一次');
  // 写成自身的普通 ID 照旧不在映射里。
  assert.deepEqual(withWritten({}, { 'group/a': 'group/a', 'group/free': 'group/free' }), {});
  assert.deepEqual(withWritten({}, { 'p/m-free': 'p/m-free' }), { 'p/m-free': 'p/m-free' });
  assert.deepEqual(sameNames({ ids: ['p/m-free', 'p/n'], same: { 'p/m-free': 'p/m-free' } }), { 'p/m-free': 'p/m-free', 'p/n': 'n' });
});

test('modelName：served 与原始 asked／旧标签／接口种类套精确别名并剥一次；同型号映射的 same 只套精确别名', () => {
  assert.equal(modelName({ asked: 'p/x-free-free', same: 'x-free' }), 'x-free', '映射已剥过一次，不剥第二次');
  assert.equal(modelName({ asked: 'x-free-free' }), 'x-free');
  assert.equal(modelName({ asked: 'p/m-free', same: 'p/m-free' }), 'p/m-free');
  assert.equal(modelName({ asked: 'p/m-free', same: 'special:free' }), 'special:free');
  assert.equal(modelName({ asked: 'g', same: 'kimi-code/k3.1-pro' }), 'moonshot/kimi-k3.1-pro', '精确别名仍套在 same 上');
  assert.equal(modelName({ asked: 'g', same: 'kimi-code/k3.1-pro:free' }), 'kimi-code/k3.1-pro:free', 'same 不剥后缀');
  assert.equal(modelName({ asked: 'a', served: 'x-free-free' }), 'x-free');
  assert.equal(aliasModelName('x-free'), 'x-free');
  assert.equal(aliasModelName(aliasModelName('opencode-go/kimi-k3.1-pro')), 'moonshot/kimi-k3.1-pro', '严格幂等');
  assert.equal(canonicalModelName('x-free-free'), 'x-free');
});

// ——— 双后缀 x-free-free 端到端：消耗榜、借用、同步记录、价格、计价全部是 'x-free' ———

const BORROWED = 'b0000000-0000-4000-8000-000000000001';
const HOUR = 3_600_000, NOW_L = Date.UTC(2026, 10, 20, 12), PAL = `ed25519:${'1'.repeat(64)}`;
const map = lendingMap([{ local: true, status: { lent: [], borrowed: [{ providerId: BORROWED, authorizationId: 'a', friend: PAL, agent: 'claude-sdk', title: '日常', available: true }] } }]);
const fact = asked => ({ providerId: BORROWED, executionId: `e-${asked}`, authorizationId: 'a', startedAt: NOW_L - HOUR, endedAt: NOW_L - HOUR + 1000, state: 'completed', usage: { asked, input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 } });
const PRICED = { 'x-free': [3, 0, 0, 0], x: [9, 0, 0, 0] }, ONLY_X = { x: [9, 0, 0, 0] };

test('双后缀 x-free-free：直连与经 Magpie 的消耗榜、本机借用与同步记录、用到的型号、价格记录、合并后的价格键与计价全部一致为 x-free', () => {
  // 消耗榜：直连与经 Magpie（p/x-free-free 的映射是剥一次的 x-free）。
  const mapped = markSame([row('p/x-free-free', { start: DAY + 3 * HOUR })], sameNames({ ids: ['p/x-free-free'] }), [SERVICE]);
  assert.equal(mapped[0].same, 'x-free');
  assert.deepEqual(keys(tallyOf([{ ...row('x-free-free'), service: null, api: null, same: null }])), ['x-free']);
  assert.deepEqual(finalKeys({ ids: ['p/x-free-free'], asked: 'p/x-free-free' }), ['x-free']);
  // 本机借用：lendingBody 的型号表已归并，带 normalized，分块保留，读回不再剥。
  const body = lendingBody([fact('x-free-free')], map, { now: NOW_L });
  assert.deepEqual([body.models, body.normalized], [['x-free'], true]);
  const parts = lendingParts(body);
  assert.deepEqual([parts[0].models, parts[0].normalized], [['x-free'], true]);
  const window = { from: NOW_L - 10 * HOUR, to: NOW_L + 10 * HOUR };
  for (const [prices, cost, unpriced] of [[PRICED, 3, 0], [ONLY_X, 0, 1_000_000]]) {
    const lending = summarizeLending(parts, { ...window, prices });
    assert.deepEqual([...lending.byModel.keys()], ['x-free']);
    assert.deepEqual([lending.totals.in.cost, lending.totals.in.unpricedTokens], [cost, unpriced], '价目表只有 x 时不二次剥成 x');
  }
  // 同步记录：发出去、读回。
  const sync = buildLendingSyncBodies([fact('x-free-free')], map, { now: NOW_L });
  assert.deepEqual([sync['2026-11'].models, sync['2026-11'].normalized], [['x-free'], true]);
  assert.deepEqual(readLendingRecord({ id: 'dev/2026-11', body: sync['2026-11'] }).rows.map(one => one.model), ['x-free']);
  // 用到的型号 → 价格记录 → 合并：键是 x-free，价目表有 x-free 就计价，只有 x 就不计价。
  const used = usedModels([{ record: 'lending', body: parts[0] }, { kind: 'coda/token-lending', id: 'dev/2026-11', body: sync['2026-11'] },
    { kind: 'coda/token-day', id: 'dev/2026-11', body: buildArchiveBodies(mapped)['2026-11'] }]);
  assert.deepEqual([...used.keys()], ['x-free']);
  assert.deepEqual(Object.keys(buildPriceRecord({ used, table: PRICED, source: 'litellm', fetchedAt: 1 }).models), ['x-free']);
  assert.deepEqual(buildPriceRecord({ used, table: ONLY_X, source: 'litellm', fetchedAt: 1 }).models, {}, '价目表只有 x：x-free 不借它的价');
  const merged = mergePrices([buildPriceRecord({ used, table: PRICED, source: 'litellm', fetchedAt: 1 })]);
  assert.deepEqual(merged, { 'x-free': [3, 0, 0, 0] });
  // 榜单与借用榜的实际计价（本机借用明细与好友同步记录两条路）。
  const entries = [stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: mapped }), lendingOf(X, parts[0]),
    mirrorLending(X, B, 'friend', [], { body: sync['2026-11'] })];
  const priced = summarize(entries, { from: window.from, to: window.to, prices: merged });
  assert.deepEqual(priced.mine.models.map(model => [model.model, model.cost, model.unpricedTokens]), [['x-free', 3, 0]]);
  assert.deepEqual(priced.lending.byModel.size, 1);
  assert.deepEqual([...priced.lending.byModel.keys()], ['x-free']);
  assert.equal(priced.lending.totals.in.cost, 3);
  const unpriced = summarize(entries, { from: window.from, to: window.to, prices: ONLY_X });
  assert.deepEqual(unpriced.mine.models.map(model => [model.model, model.cost, model.unpricedTokens]), [['x-free', 0, 1_000_000]]);
});

// ——— 旧记录兼容 ———

test('没有 normalized 的旧借用记录（coda/token-lending 与本机 lending）读回时各剥一次；带 normalized 的只套精确别名；normalized 不是布尔的整条丢掉', () => {
  const at = Date.UTC(2026, 10, 20);
  const body = extra => ({ v: 1, models: ['deepseek-v4.1-flash-free', 'x-free-free', 'x-free'], incomplete: false, rows: [0, 1, 2].map(model => [at, 0, model, 1, 0, 0, 0, 1]), ...extra });
  assert.deepEqual(readLendingRecord({ id: 'dev/2026-11', body: body() }).rows.map(one => one.model), ['deepseek-v4.1-flash', 'x-free', 'x'], '旧记录补做一次：每个名字各剥一次');
  assert.deepEqual(readLendingRecord({ id: 'dev/2026-11', body: body({ normalized: false }) }).rows.map(one => one.model), ['deepseek-v4.1-flash', 'x-free', 'x']);
  assert.deepEqual(readLendingRecord({ id: 'dev/2026-11', body: body({ normalized: true }) }).rows.map(one => one.model), ['deepseek-v4.1-flash-free', 'x-free-free', 'x-free'], '已归并过：不再剥');
  for (const bad of [1, 'true', null, {}]) assert.equal(readLendingRecord({ id: 'dev/2026-11', body: body({ normalized: bad }) }), null, String(bad));
  // 旧的本机 lending 记录：summarizeLending、usedModels、汇总里的借用榜。
  const old = { friends: [PAL], grants: [{ key: 'in:p:a', title: 't', agent: 'x' }], models: ['deepseek-v4.1-flash-free', 'x-free-free'], quotas: [], incomplete: false, rows: [0, 1].map(model => [at, 0, 0, 0, model, 1_000_000, 0, 0, 0, 1]) };
  const window = { from: at - HOUR, to: at + 2 * HOUR };
  assert.deepEqual([...summarizeLending([old], window).byModel.keys()].sort(), ['deepseek-v4.1-flash', 'x-free']);
  assert.deepEqual([...usedModels([{ record: 'lending', body: old }]).keys()].sort(), ['deepseek-v4.1-flash', 'x-free']);
  assert.deepEqual([...usedModels([{ record: 'lending', body: { ...old, normalized: true } }]).keys()].sort(), ['deepseek-v4.1-flash-free', 'x-free-free']);
  const summary = summarize([stateOf(X, { author: A }), lendingOf(X, old)], { ...window, prices: { 'deepseek-v4.1-flash': [1, 0, 0, 0] } });
  assert.deepEqual(summary.begging.mine.models.map(model => [model.model, model.cost]).sort(), [['deepseek-v4.1-flash', 1], ['x-free', 0]]);
});

test('价格记录：旧记录（没有 normalized）的 -free 非零价归并到基础型号继续计价，旧 :free 零价被跳过不覆盖也不造假 $0；新记录的最终键原样保留', () => {
  const record = (fetchedAt, models, normalized) => ({ record: 'prices', source: 'litellm', fetchedAt, ...(normalized === undefined ? {} : { normalized }), models });
  // 旧记录：other-free 的非零价归到 other，other 照常计价。
  const old = mergePrices([record(100, { 'other-free': [1, 2, 3, 4] })]);
  assert.deepEqual(old, { other: [1, 2, 3, 4] });
  const priced = summarize([stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [{ ...row('other'), service: null }] })], { from: DAY, to: NOW + 1, prices: old });
  assert.deepEqual(priced.mine.models.map(model => [model.model, model.cost, model.unpricedTokens]), [['other', 1, 0]]);
  // 旧零价：不覆盖基础型号的报价，基础型号没有报价时不造 $0。
  const r1 = [0.55, 2.19, 0.14, 0];
  assert.deepEqual(mergePrices([record(100, { 'deepseek-r1': r1 }, true), record(900, { 'deepseek-r1:free': [0, 0, 0, 0], 'deepseek-v4.1-flash-free': [0, 0, 0, 0] })]), { 'deepseek-r1': r1 });
  const bare = mergePrices([record(900, { 'deepseek-r1:free': [0, 0, 0, 0] })]);
  assert.deepEqual(bare, {});
  const unpriced = summarize([stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [{ ...row('deepseek-r1:free'), service: null }] }), pricesOf(X, { 'deepseek-r1:free': [0, 0, 0, 0] })], { from: DAY, to: NOW + 1, prices: bare });
  assert.deepEqual(unpriced.mine.models.map(model => [model.model, model.cost, model.unpricedTokens]), [['deepseek-r1', 0, 1_000_000]]);
  // 新记录：最终键（x-free、p/m-free、special:free）留在自己的键下，不被二次剥离。
  const fresh = mergePrices([record(100, { 'x-free': [1, 1, 1, 1], 'p/m-free': [2, 2, 2, 2], 'special:free': [3, 3, 3, 3], x: [9, 9, 9, 9] }, true)]);
  assert.deepEqual(fresh, { 'x-free': [1, 1, 1, 1], 'p/m-free': [2, 2, 2, 2], 'special:free': [3, 3, 3, 3], x: [9, 9, 9, 9] });
  // 旧 Kimi 键照旧归并；buildPriceRecord 写出 normalized: true。
  const kimi = mergePrices([record(100, { 'moonshot/kimi-k3.1-pro': [2, 10, 0.2, 2] }), record(50, { 'kimi-code/k3.1-pro': [1, 1, 1, 1] }), record(100, { 'opencode-go/kimi-k3.1-pro': [5, 5, 5, 5] })]);
  assert.deepEqual(kimi, { 'moonshot/kimi-k3.1-pro': [2, 10, 0.2, 2] });
  assert.equal(buildPriceRecord({ used: new Map(), table: {}, source: 'builtin', fetchedAt: null }).normalized, true);
});

// ——— 旧归档与旧 Magpie：u 的兼容归并与新版显式保留 ———

const AT = DAY + 3_600_000;
const line = (asked, u, over = {}) => ({ a: asked, i: 'openai-responses', ...(u === undefined ? {} : { u }), n: [10, 0, 0, 0, 1, 1], ...over });
const archive = (rows, extra = {}) => ({ id: 'dev/2026-11', body: { v: 3, ...extra, days: { '2026-11-20': { codex: rows } } } });
const todayOf = (rows, extra = {}) => ({ id: 'dev', body: { v: 3, ...extra, slotMs: 1_800_000, windowStart: AT - 1_800_000 * 4, windowEnd: AT + 1_800_000 * 4, slots: { [AT]: { codex: rows } } } });
const rowsFrom = read => tallyOf(read.flatMap(part => part.rows)).models.map(model => [model.model, model.totalTokens]).sort();

test('旧归档与曲线（没有 normalized）：只对旧版 Magpie 自动推导出的 u 补剥一次，模型路由与显式重命名的 u 保留；新版写出的原样；非法 normalized 整条丢弃', () => {
  // 自动推导：去掉第一段前缀（provider/、auto/）或手建组（group/...）；x-free-free 的旧 u 是 x-free-free（旧版没剥），只剥一次。
  const auto = [line('p/m-free', 'm-free'), line('p/m', 'm'), line('auto/m-free', 'm-free'), line('group/g', 'm-free'), line('p/x-free-free', 'x-free-free')];
  // 显式命名：模型路由 a=g → u=special:free，显式重命名 a=p/m → u=special:free。
  const explicit = [line('g', 'special:free'), line('p/n', 'special:free')];
  const expected = [['m', 40], ['special:free', 20], ['x-free', 10]];
  assert.deepEqual(rowsFrom(readArchiveRecord(archive([...auto, ...explicit])).days), expected);
  assert.deepEqual(rowsFrom(readTodayRecord(todayOf([...auto, ...explicit])).slots), expected);
  assert.deepEqual(rowsFrom(readArchiveRecord(archive([...auto, ...explicit], { normalized: false })).days), expected);
  // 同一个模型路由策略：旧归档（a=g, u=special:free）与新归档（normalized: true）合并后只有一行 special:free，不拆行。
  const router = [...readArchiveRecord(archive([line('g', 'special:free')])).days, ...readArchiveRecord(archive([line('g', 'special:free')], { normalized: true })).days];
  assert.deepEqual(rowsFrom(router), [['special:free', 20]]);
  const fresh = [line('p/m-free', 'p/m-free'), line('g', 'special:free'), line('p/x-free-free', 'x-free'), line('p/m', 'm')];
  assert.deepEqual(rowsFrom(readArchiveRecord(archive(fresh, { normalized: true })).days), [['m', 10], ['p/m-free', 10], ['special:free', 10], ['x-free', 10]]);
  assert.deepEqual(rowsFrom(readTodayRecord(todayOf(fresh, { normalized: true })).slots), [['m', 10], ['p/m-free', 10], ['special:free', 10], ['x-free', 10]]);
  for (const bad of ['true', 1, null, {}]) {
    assert.equal(readArchiveRecord(archive(fresh, { normalized: bad })), null, String(bad));
    assert.equal(readTodayRecord(todayOf(fresh, { normalized: bad })), null, String(bad));
  }
});

test('新版 token-board 对接旧版 Magpie（没有 normalized）：只对自动推导的名字补剥一次，用户显式配置的名字不改写；写出 normalized: true；新版 Magpie 的名字原样穿透归档与曲线', () => {
  const legacy = { 'p/m-free': 'm-free', 'auto/m-free': 'm-free', 'group/g': 'm-free', 'p/x-free-free': 'x-free-free', 'p/m': 'special:free', 'p/k-free': 'p/k-free' };
  const buckets = markSame(Object.keys(legacy).map(asked => row(asked)), legacy, [SERVICE], { final: false });
  assert.deepEqual(buckets.map(bucket => bucket.same), ['m', 'm', 'm', 'x-free', 'special:free', 'p/k-free'], '旧版 Magpie：自动推导的剥一次，显式配置的（p/m → special:free、p/k-free 写成自身）保留');
  const body = buildArchiveBodies(buckets)['2026-11'], today = buildTodayBody(buckets, { now: AT });
  assert.equal(body.normalized, true);
  assert.equal(today.normalized, true);
  const names = { 'p/m-free': 'p/m-free', 'p/m': 'm', 'p/x': 'x-free-free', 'g': 'special:free' };
  const kept = markSame(Object.keys(names).map(asked => row(asked)), names, [SERVICE]);
  assert.deepEqual(kept.map(bucket => bucket.same), ['p/m-free', 'm', 'x-free-free', 'special:free'], '新版 Magpie：原样');
  const keptBody = buildArchiveBodies(kept)['2026-11'], keptToday = buildTodayBody(kept, { now: AT });
  assert.deepEqual(rowsFrom(readArchiveRecord({ id: 'dev/2026-11', body: keptBody }).days), [['m', 1_000_000], ['p/m-free', 1_000_000], ['special:free', 1_000_000], ['x-free-free', 1_000_000]]);
  assert.deepEqual(rowsFrom(readTodayRecord({ id: 'dev', body: keptToday }).slots), [['m', 1_000_000], ['p/m-free', 1_000_000], ['special:free', 1_000_000], ['x-free-free', 1_000_000]]);
});

// ——— 借用记录 normalized 的唯一判断处 ———

test('normalized 不是布尔（\'true\'、1、null、{}）的借用记录在四个消费点一致整条丢弃：readLendingRecord、summarizeLending、summarize（rowsOfLending）、usedModels', () => {
  const at = Date.UTC(2026, 10, 20), window = { from: at - HOUR, to: at + 2 * HOUR };
  const local = extra => ({ friends: [PAL], grants: [{ key: 'in:p:a', title: 't', agent: 'x' }], models: ['m-free'], quotas: [{ grant: 'in:p:a', friend: PAL, from: 0, to: 1, limit: 1, used: 0 }], incomplete: true,
    rows: [[at, 0, 0, 0, 0, 1_000_000, 0, 0, 0, 1]], ...extra });
  const sync = extra => ({ v: 1, models: ['m-free'], incomplete: false, rows: [[at, 0, 0, 1, 0, 0, 0, 1]], ...extra });
  assert.deepEqual(lendingModels(local()), ['m'], '没有 normalized：旧记录补做一次');
  assert.deepEqual(lendingModels(local({ normalized: true })), ['m-free']);
  for (const bad of ['true', 1, null, {}]) {
    const label = String(bad);
    assert.equal(lendingModels(local({ normalized: bad })), null, label);
    assert.equal(readLendingRecord({ id: 'dev/2026-11', body: sync({ normalized: bad }) }), null, label);
    const lending = summarizeLending([local({ normalized: bad })], window);
    assert.deepEqual([lending.byModel.size, lending.friends.size, lending.incomplete, lending.totals.in.totalTokens], [0, 0, false, 0], `${label}：整条跳过，不计额度与 incomplete`);
    assert.equal(usedModels([{ record: 'lending', body: local({ normalized: bad }) }]).size, 0, label);
    const summary = summarize([stateOf(X, { author: A }), lendingOf(X, local({ normalized: bad }))], window);
    assert.deepEqual([summary.begging.mine.totalTokens, summary.begging.mine.models.length, summary.lending.byModel.size], [0, 0, 0], label);
  }
});

test('非法的本机 lending 记录不屏蔽同设备合法的 coda/token-lending 汇总，也不变成 0 Token 的空来源上榜', () => {
  const bad = { friends: [PAL], grants: [{ key: 'in:p:a', title: 't', agent: 'x' }], models: ['m'], quotas: [], incomplete: false, normalized: 'true', rows: [[DAY, 0, 0, 0, 0, 100, 0, 0, 0, 1]] };
  const window = { from: DAY, to: NOW + 1 };
  const valid = lendingUsageOf(X, { author: A, sourceId: 'x', rows: [[DAY, 0, 0, 100, 0, 0, 0, 1]], models: ['m'] });
  const withBoth = summarize([stateOf(X, { author: A }), valid, lendingOf(X, bad)], window);
  assert.equal(withBoth.begging.mine.totalTokens, 100, '合法的 100 Token 照常入榜，不被非法的本机记录变成 0');
  assert.deepEqual(withBoth.begging.entries.map(entry => [entry.author, entry.totalTokens]), [[A, 100]]);
  const onlyBad = summarize([stateOf(X, { author: A }), lendingOf(X, bad)], window);
  assert.deepEqual([onlyBad.begging.entries.length, onlyBad.charity.entries.length, onlyBad.begging.mine.available, onlyBad.lending.byModel.size], [0, 0, false, 0], '没有别的借用记录：不产生排名条目');
  const good = summarize([stateOf(X, { author: A }), lendingOf(X, { ...bad, normalized: true })], window);
  assert.deepEqual(good.begging.entries.map(entry => [entry.author, entry.totalTokens]), [[A, 100]], '同样的记录 normalized 合法就正常');
});

test('旧价格记录里只有缓存读价的 -free 报价（[0, 0, 2, 0]）不被当成零价丢掉：归并到基础型号，缓存 Token 正常计价；四项全零照旧跳过', () => {
  const record = (models, normalized) => ({ record: 'prices', source: 'litellm', fetchedAt: 100, ...(normalized === undefined ? {} : { normalized }), models });
  const merged = mergePrices([record({ 'm-free': [0, 0, 2, 0] })]);
  assert.deepEqual(merged, { m: [0, 0, 2, 0] });
  const summary = summarize([stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [{ ...row('m', { input: 0, cacheRead: 1_000_000 }), service: null }] })], { from: DAY, to: NOW + 1, prices: merged });
  assert.deepEqual(summary.mine.models.map(model => [model.model, model.cost, model.unpricedTokens]), [['m', 2, 0]]);
  assert.deepEqual(mergePrices([record({ 'm-free': [0, 0, 0, 0] })]), {});
  assert.deepEqual(mergePrices([record({ 'm-free': [0, 0, 2, 0] }, true)]), { 'm-free': [0, 0, 2, 0] }, '新记录的键是最终键，原样');
});

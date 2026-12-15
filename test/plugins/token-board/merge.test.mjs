// 目录里 token-board/usage@1 的记录合成页面要的两块：「我」是各台本机用量的合计，好友榜每个（作者, 来源）只算一次——本机的优先，否则取各台镜像里版本最大的。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarize } from '../../../plugins/token-board/lib/merge.mjs';
import { buildPriceRecord, mergePrices, usedModels } from '../../../plugins/token-board/lib/prices.mjs';
import { buildTodayBody, rangeWindow, SLOT_MS } from '../../../plugins/token-board/lib/usage.mjs';
import { DIGITS, NO_NAME, SAKURA, XS_A, XS_B } from '../../helpers/accord-keys.mjs';
import { A, B, C, DAY, NOW, X, Y, bucket, lendingBodyOf, lendingOf, lendingUsageOf, meteredOf, mirrorDay, mirrorLending, mirrorOf, mirrorToday, pluginsOf, pricesOf, resourceUsageOf, stateOf, usageOf } from './boards.mjs';

const WINDOW = { from: DAY, to: NOW + 1 };
const inputOf = (summary, author) => summary.board.entries.find(entry => entry.author === author)?.input;
const displayIds = summary => Object.fromEntries(summary.board.entries.map(entry => [entry.author, entry.displayId]));

test('「我」：各台本机用量的合计（不分作者、分模型也相加），机器名取条目的 location', () => {
  const summary = summarize([
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 100)] }),
    ...usageOf(Y, { author: null, sourceId: 'y', buckets: [bucket(DAY + 2000, 30)] }),
    ...usageOf({ id: 'z', name: 'NAS' }, { author: C, sourceId: 'z', buckets: [bucket(DAY + 3000, 7)] }),
  ], WINDOW);
  assert.deepEqual(summary.mine.machines, ['Mac', 'rig', 'NAS']);
  assert.equal(summary.mine.input, 137);
  assert.equal(summary.mine.turns, 3);
  assert.deepEqual(summary.mine.models.map(model => [model.model, model.totalTokens]), [['opus', 137]]);
  assert.deepEqual(summarize([], WINDOW).mine.machines, []);
});

test('同一来源只算一次，本机用量记录优先于镜像：别的设备读到的旧副本（版本再高）压不过本机的', () => {
  const mac = [bucket(DAY + 1000, 100)], rig = [bucket(DAY + 2000, 30)];
  const summary = summarize([
    stateOf(X, { author: A }), stateOf(Y, { author: A }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: mac }), ...usageOf(Y, { author: A, sourceId: 'y', buckets: rig }),
    // 各台镜像来的对方副本：落后的数（版本却更高），本机数据更新，以它为准。
    mirrorDay(X, A, 'y', [bucket(DAY + 2000, 20)], 9), mirrorToday(X, A, 'y', [bucket(DAY + 2000, 20)], 9),
    mirrorDay(Y, A, 'x', [bucket(DAY + 1000, 70)], 1), mirrorToday(Y, A, 'x', [bucket(DAY + 1000, 70)], 1),
  ], WINDOW);
  assert.equal(summary.board.entries.length, 1);
  assert.equal(inputOf(summary, A), 130);
  assert.equal(summary.board.entries[0].turns, 2);
  assert.equal(summary.board.entries[0].self, true);
  assert.equal(summary.mine.input, 130);
});

test('好友的记录被几台镜像到：只算一次，按（作者, kind, id）取版本最大的那条，不看哪台', () => {
  const summary = summarize([
    stateOf(X, { author: A, friends: [B] }), stateOf(Y, { author: A, friends: [B] }),
    mirrorDay(X, B, 'phone', [bucket(DAY + 1000, 50)], 3), mirrorDay(Y, B, 'phone', [bucket(DAY + 1000, 80)], 4),
    mirrorToday(X, B, 'phone', [bucket(DAY + 1000, 50)], 5), mirrorToday(Y, B, 'phone', [bucket(DAY + 1000, 80)], 2),
  ], WINDOW);
  assert.equal(inputOf(summary, B), 50, '今天窗口取曲线：曲线版本 5 的那份（50）；日归档被曲线盖住不取');
  const week = summarize([
    stateOf(X, { author: A, friends: [B] }),
    mirrorDay(X, B, 'phone', [bucket(DAY - 86_400_000, 50)], 3), mirrorDay(Y, B, 'phone', [bucket(DAY - 86_400_000, 80)], 4),
  ], { from: DAY - 6 * 86_400_000, to: NOW + 1 });
  assert.equal(inputOf(week, B), 80, '同一块日归档取版本 4 的');
});

test('旧来源（retired）一律不要：本机记录里的 legacy，在同一作者下，别台镜像的旧副本也不算', () => {
  const summary = summarize([
    stateOf(X, { author: A, friends: [B] }),
    ...usageOf(X, { author: A, sourceId: 'machine-1', legacy: ['old-uuid'], buckets: [bucket(DAY + 1000, 100)] }),
    mirrorDay(Y, A, 'old-uuid', [bucket(DAY + 1000, 100)]), mirrorToday(Y, A, 'old-uuid', [bucket(DAY + 1000, 100)]),
    mirrorToday(Y, A, 'tablet', [bucket(DAY + 1000, 7)]),
    mirrorToday(Y, B, 'old-uuid', [bucket(DAY + 1000, 5)]),
  ], WINDOW);
  assert.equal(inputOf(summary, A), 107, '本机 + 兄弟机器，不含旧 UUID');
  assert.equal(inputOf(summary, B), 5, '别人的同名来源 ID 不受影响');
});

test('时间窗：今天取曲线，近 7 天曲线盖不到的日子取日归档，不双计', () => {
  const old = bucket(DAY - 3 * 86_400_000 + 36_000_000, 100), recent = bucket(DAY + 3_600_000, 40);
  const records = [stateOf(X, { author: A, friends: [B] }), mirrorDay(Y, B, 'phone', [old, recent]), mirrorToday(Y, B, 'phone', [old, recent])];
  assert.equal(inputOf(summarize(records, WINDOW), B), 40, '今天：曲线里的 40，日归档里今天的那份被曲线盖住');
  assert.equal(inputOf(summarize(records, { from: DAY - 6 * 86_400_000, to: NOW + 1 }), B), 140, '近 7 天：3 天前的日归档 + 今天曲线');
  assert.equal(inputOf(summarize(records, { from: DAY, to: DAY + 1800_000 }), B), 0);
});

test('没分享的好友不进排名，另给个数：没有记录、记录被撤回（空记录体）的都算；自己总在榜上', () => {
  const summary = summarize([
    stateOf(X, { author: A, friends: [B, C, SAKURA] }),
    mirrorToday(Y, B, 'phone', [bucket(DAY + 1000, 50)]),
    mirrorOf(Y, { author: C, kind: 'coda/token-today', id: 'phone', version: 3, body: {} }),
  ], WINDOW);
  assert.deepEqual(summary.board.entries.map(entry => [entry.author, entry.self, entry.rank]), [[B, false, 1], [A, true, 2]]);
  assert.equal(summary.board.unshared, 2);
  assert.equal(summary.board.friends, 3);
});

test('撤回的记录版本更高：压过别台留着的旧副本，不算分享', () => {
  const summary = summarize([
    stateOf(X, { author: A, friends: [B] }),
    mirrorToday(X, B, 'phone', [bucket(DAY + 1000, 50)], 1), mirrorOf(Y, { author: B, kind: 'coda/token-today', id: 'phone', version: 2, body: {} }),
  ], WINDOW);
  assert.deepEqual(summary.board.entries.map(entry => entry.author), [A]);
  assert.equal(summary.board.unshared, 1);
});

test('没有好友（没装好友插件、没有身份）：friends 为 0，榜上只有自己', () => {
  assert.equal(summarize([stateOf(X, { author: A })], WINDOW).board.friends, 0);
  assert.equal(summarize([stateOf(X)], WINDOW).board.friends, 0);
  assert.deepEqual(summarize([stateOf(X)], WINDOW).board.entries, []);
});

test('榜按总 Token 降序、再按回合数，排名从 1 起；各台状态里的作者都是「我」', () => {
  const summary = summarize([
    stateOf(X, { author: A, friends: [B, C] }), stateOf(Y, { author: C, friends: [B] }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 10)] }),
    ...usageOf(Y, { author: C, sourceId: 'y', buckets: [bucket(DAY + 1000, 300)] }),
    mirrorToday(Y, B, 'phone', [bucket(DAY + 1000, 50)]),
  ], WINDOW);
  assert.deepEqual(summary.board.entries.map(entry => [entry.author, entry.rank, entry.self]), [[C, 1, true], [B, 2, false], [A, 3, true]]);
});

test('展示名：昵称 #4 位尾号，无昵称的公钥给 8 位短码；同昵称且末 4 位尾号相同时向左加位，包括只在别台状态里出现的作者', () => {
  const shown = (...friends) => displayIds(summarize([stateOf(X, { author: SAKURA, friends }), stateOf(Y, { author: XS_A }), ...friends.map(friend => mirrorToday(Y, friend, 'phone', [bucket(DAY + 1000, 1)]))], WINDOW));
  assert.deepEqual(shown(DIGITS, NO_NAME), { [SAKURA]: 'sakura #8283', [XS_A]: 'xs #4084', [DIGITS]: '07 #3120', [NO_NAME]: 'ffffffff' });
  assert.deepEqual(shown(XS_B), { [SAKURA]: 'sakura #8283', [XS_A]: 'xs #04084', [XS_B]: 'xs #14084' });
});

test('分层的型号行跨来源合并：同一型号名下的请求项相加，轮数只算一次，好友副本也按型号名并进来', () => {
  const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, reportedTurns: 0 };
  const row = (over, start = DAY + 1000) => ({ start, person: '', agent: 'codex', service: null, asked: 'gpt-5', served: null, ...zero, ...over });
  const mine = [row({ served: 'gpt-5-2025', input: 900 }), row({ turns: 2, reportedTurns: 2 })];
  const theirs = [row({ served: 'gpt-5-2025', input: 100 }), row({ turns: 1, reportedTurns: 1 })];
  const summary = summarize([stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: mine }), mirrorToday(Y, B, 'phone', theirs)], WINDOW);
  assert.deepEqual(summary.mine.models.map(model => [model.model, model.totalTokens, model.turns]), [['gpt-5-2025', 900, 2]]);
  assert.deepEqual(summary.board.entries.find(entry => entry.author === B).models.map(model => [model.model, model.totalTokens, model.turns]), [['gpt-5-2025', 100, 1]]);
});

test('状态记录原样交给页面：带机器名和记录 ID，页面用它写页脚提示', () => {
  const state = stateOf(Y, { author: A, share: false, syncState: 'disabled', lastSyncAt: 5, error: '出错' });
  const { states } = summarize([state], WINDOW);
  assert.deepEqual(states, [{ id: state.id, owner: 'y', machine: 'rig', record: 'state', share: false, syncState: 'disabled', lastSyncAt: 5, error: '出错', withdrawal: null, author: A, friends: [] }]);
});

test('「我」每个型号按机器拆分：同一台的日归档与曲线不双计，只列有用量的机器，按 Token、回合、机器名排序', () => {
  const other = (start, input, model) => ({ ...bucket(start, input), model });
  const mac = [bucket(DAY + 1000, 100), bucket(DAY + 4000, 20), other(DAY + 2000, 5, 'haiku')], rig = [bucket(DAY + 3000, 30)], nas = [bucket(DAY + 3000, 30)];
  const summary = summarize([
    ...usageOf(X, { author: A, sourceId: 'x', buckets: mac }), ...usageOf(Y, { author: A, sourceId: 'y', buckets: rig }), ...usageOf({ id: 'z', name: 'NAS' }, { author: A, sourceId: 'z', buckets: nas }),
  ], WINDOW);
  const view = model => summary.mine.models.find(m => m.model === model).machines.map(m => [m.machine, m.input, m.turns, m.totalTokens]);
  assert.deepEqual(view('opus'), [['Mac', 120, 2, 120], ['NAS', 30, 1, 30], ['rig', 30, 1, 30]]);
  assert.deepEqual(view('haiku'), [['Mac', 5, 1, 5]]);
  for (const model of summary.mine.models) for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'turns', 'reportedTurns', 'totalTokens']) assert.equal(model.machines.reduce((n, m) => n + m[field], 0), model[field], `${model.model} ${field}`);
  assert.ok(summary.board.entries.every(entry => entry.models.every(model => !('machines' in model))), '好友榜不带机器名');
});

// 「我」的型号总计与设备拆分出自同一份按机器各算的结果：两边的 Token 与回合逐项守恒。
const FIELD_NAMES = ['input', 'output', 'cacheRead', 'cacheWrite', 'turns', 'reportedTurns', 'totalTokens'];
function assertConserved(mine) {
  for (const model of mine.models) for (const field of FIELD_NAMES) assert.equal(model.machines.reduce((n, m) => n + m[field], 0), model[field], `${model.model} ${field}`);
  for (const field of FIELD_NAMES) assert.equal(mine.models.reduce((n, model) => n + model[field], 0), mine[field], field);
}
const zeros = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, reportedTurns: 0 };
const layer = over => ({ start: DAY + 1000, person: '', agent: 'codex', service: null, asked: 'gpt-5', served: null, ...zeros, ...over });

test('Kimi K3.1 Pro 在「我」与好友榜均跨 Agent 合并，保留原请求名与高速版，旧价格记录也可计价', () => {
  const code = 'kimi-code/k3.1-pro', go = 'opencode-go/kimi-k3.1-pro', canonical = 'moonshot/kimi-k3.1-pro';
  const highspeed = 'kimi-code/k3.1-pro-highspeed';
  const kimi = layer({ agent: 'kimi', asked: code, input: 1e6, output: 1e6, cacheWrite: 1e6, turns: 2, reportedTurns: 2 });
  const opencode = layer({ agent: 'opencode', asked: go, input: 2e6, cacheRead: 5e6, turns: 3, reportedTurns: 3 });
  const fast = layer({ agent: 'kimi', asked: highspeed, input: 1e6, turns: 1, reportedTurns: 1 });
  const entries = [
    stateOf(X, { author: A, friends: [B] }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [kimi, fast] }),
    ...usageOf(Y, { author: A, sourceId: 'y', buckets: [opencode] }),
    mirrorDay(X, B, 'laptop', [kimi, opencode, fast]),
  ];
  const standardPrice = [2, 10, 0.2, 2], fastPrice = [4, 20, 0.2, 4];
  const oldPrices = pricesOf(X, { [code]: standardPrice, [go]: standardPrice, [highspeed]: fastPrice }).spec;
  const freshPrices = buildPriceRecord({
    used: usedModels(entries.map(entry => entry.spec)),
    table: { [canonical]: standardPrice, 'moonshot/kimi-k3.1-pro-highspeed': fastPrice },
    source: 'litellm', fetchedAt: NOW,
  });
  assert.deepEqual(freshPrices.models, { [canonical]: standardPrice, [highspeed]: fastPrice });

  for (const record of [oldPrices, freshPrices]) {
    const { mine, board } = summarize(entries, { ...WINDOW, prices: mergePrices([record]) });
    assert.deepEqual(board.entries.map(entry => entry.author).sort(), [A, B]);
    for (const summary of [mine, ...board.entries]) {
      assert.deepEqual([summary.totalTokens, summary.turns, summary.cost, summary.unpricedTokens], [11e6, 6, 23, 0]);
      assert.deepEqual(summary.models.map(m => [m.model, m.totalTokens, m.turns, m.cost]),
        [[canonical, 10e6, 5, 19], [highspeed, 1e6, 1, 4]]);
      const [standard] = summary.models;
      assert.deepEqual(standard.agents.map(a => [a.agent, a.totalTokens, a.turns, a.cost]),
        [['opencode', 7e6, 3, 5], ['kimi', 3e6, 2, 14]]);
      assert.deepEqual(standard.items.map(i => [i.asked, i.totalTokens, i.turns, i.cost]),
        [[go, 7e6, 3, 5], [code, 3e6, 2, 14]]);
    }
  }
});

test('「我」两台设备同一请求名跑到不同实际型号：型号总计与设备拆分的回合一致，各台的回合记在各自的型号上', () => {
  const mac = [layer({ served: 'gpt-5-a', input: 100 }), layer({ turns: 2, reportedTurns: 2 })], rig = [layer({ served: 'gpt-5-b', input: 40 }), layer({ turns: 3, reportedTurns: 3 })];
  const { mine } = summarize([...usageOf(X, { author: A, sourceId: 'x', buckets: mac }), ...usageOf(Y, { author: A, sourceId: 'y', buckets: rig })], WINDOW);
  assert.deepEqual(mine.models.map(model => [model.model, model.totalTokens, model.turns, model.machines.map(m => [m.machine, m.totalTokens, m.turns])]),
    [['gpt-5-a', 100, 2, [['Mac', 100, 2]]], ['gpt-5-b', 40, 3, [['rig', 40, 3]]]]);
  assert.equal(mine.turns, 5);
  assertConserved(mine);
});

test('「我」一台只有纯回合请求行、另一台有实际型号 Token 行：不抛错，结果守恒；空用量也安全', () => {
  const mac = [layer({ turns: 2, reportedTurns: 2 })], rig = [layer({ served: 'gpt-5-a', input: 40 })];
  const { mine } = summarize([...usageOf(X, { author: A, sourceId: 'x', buckets: mac }), ...usageOf(Y, { author: A, sourceId: 'y', buckets: rig })], WINDOW);
  assert.deepEqual(mine.models.map(model => [model.model, model.totalTokens, model.turns, model.machines.map(m => [m.machine, m.totalTokens, m.turns])]),
    [['gpt-5-a', 40, 0, [['rig', 40, 0]]], ['gpt-5', 0, 2, [['Mac', 0, 2]]]]);
  assertConserved(mine);
  const empty = summarize([], WINDOW).mine;
  assert.deepEqual([empty.machines, empty.models, empty.totalTokens, empty.turns], [[], [], 0, 0]);
});

test('同一作者两台设备同一请求名跑到不同实际型号：「我」与好友榜里同一作者的各型号回合一致', () => {
  const mac = [layer({ served: 'gpt-5-a', input: 100 }), layer({ turns: 2, reportedTurns: 2 })], rig = [layer({ served: 'gpt-5-b', input: 40 }), layer({ turns: 3, reportedTurns: 3 })];
  const { mine, board } = summarize([stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: mac }), ...usageOf(Y, { author: A, sourceId: 'y', buckets: rig })], WINDOW);
  const turnsOf = models => models.map(model => [model.model, model.totalTokens, model.turns]);
  assert.deepEqual(turnsOf(mine.models), [['gpt-5-a', 100, 2], ['gpt-5-b', 40, 3]]);
  assert.deepEqual(turnsOf(board.entries.find(entry => entry.author === A).models), turnsOf(mine.models));
});

test('两台同名设备（owner、sourceId 不同）不合并：设备拆分保留两项、标签可区分、回合不互相串扰', () => {
  const same = { id: 'y-1234', name: 'Mac' }, first = { id: 'x-abcd', name: 'Mac' };
  const { mine } = summarize([...usageOf(first, { author: A, sourceId: 'x', buckets: [layer({ served: 'gpt-5', input: 100 }), layer({ turns: 2, reportedTurns: 2 })] }),
    ...usageOf(same, { author: A, sourceId: 'y', buckets: [layer({ served: 'gpt-5', input: 40 }), layer({ turns: 3, reportedTurns: 3 })] }),
    ...usageOf({ id: 'z', name: 'rig' }, { author: A, sourceId: 'z', buckets: [layer({ served: 'gpt-5', input: 1 })] })], WINDOW);
  assert.deepEqual(mine.machines, ['Mac · abcd', 'Mac · 1234', 'rig'], '只有重名的加后缀');
  assert.deepEqual(mine.models.map(model => [model.model, model.turns, model.machines.map(m => [m.machine, m.totalTokens, m.turns])]),
    [['gpt-5', 5, [['Mac · abcd', 100, 2], ['Mac · 1234', 40, 3], ['rig', 1, 0]]]]);
  assertConserved(mine);
});

test('同名设备的区分标签相撞：尾号相同向左加位，生成的标签撞上另一台的原名也避开，每台设备的用量都在', () => {
  const dev = (id, name, input) => usageOf({ id, name }, { author: A, sourceId: id, buckets: [layer({ served: 'gpt-5', input })] });
  const tail = summarize([...dev('aaaa1234', 'Mac', 1), ...dev('bbbb1234', 'Mac', 10), ...dev('c', 'rig', 100)], WINDOW).mine;
  assert.deepEqual(tail.machines, ['Mac · 1234', 'Mac · b1234', 'rig']);
  assert.deepEqual(tail.models[0].machines.map(m => [m.machine, m.totalTokens]), [['rig', 100], ['Mac · b1234', 10], ['Mac · 1234', 1]]);
  const name = summarize([...dev('x-abcd', 'Mac', 1), ...dev('y-1234', 'Mac', 10), ...dev('z', 'Mac · abcd', 100)], WINDOW).mine;
  assert.equal(new Set(name.machines).size, 3);
  assert.deepEqual(name.machines, ['Mac · -abcd', 'Mac · 1234', 'Mac · abcd'], '生成的标签不与原名「Mac · abcd」相同');
  assert.equal(name.totalTokens, 111);
  assertConserved(name);
});

// ——— 趋势：每个人一列累计 Token，和榜单、「我」的合计出自同一次聚合 ———

const HOUR = 3_600_000, DAYS = 86_400_000;
// 在某个时区里按当地时间取窗口再汇总；用完还原时区。
function trendIn(zone, range, now, entries) {
  const saved = process.env.TZ;
  process.env.TZ = zone;
  try { return summarize(entries, { ...rangeWindow(range, now), range }); } finally { if (saved === undefined) delete process.env.TZ; else process.env.TZ = saved; }
}
const lineOf = (summary, author) => summary.trend.lines.find(line => line.author === author).cumulative;
const monotone = list => list.every((value, i) => i === 0 || value >= list[i - 1]);

test('趋势·今天：桶从当地 0 点到当前槽结束，累计不减，终点是榜单上的 Token 总量；没有用量的槽沿用上一个值', () => {
  const summary = trendIn('UTC', 'today', NOW, [stateOf(X, { author: A, friends: [B] }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 100), bucket(DAY + 3 * HOUR + 10 * 60_000, 40)] }),
    mirrorToday(Y, B, 'phone', [bucket(DAY + 3 * HOUR, 7)])]);
  const { starts } = summary.trend;
  assert.equal(starts[0], DAY, '从当地 0 点开始');
  assert.deepEqual(starts.slice(0, 3), [DAY, DAY + SLOT_MS, DAY + 2 * SLOT_MS]);
  assert.ok(starts.at(-1) <= NOW && starts.at(-1) + SLOT_MS > NOW, '到当前槽（含 now 的那槽）为止');
  assert.equal(starts.length, 9);
  assert.deepEqual(lineOf(summary, A), [100, 100, 100, 100, 100, 100, 140, 140, 140]);
  assert.deepEqual(lineOf(summary, B), [0, 0, 0, 0, 0, 0, 7, 7, 7]);
  for (const line of summary.trend.lines) assert.ok(monotone(line.cumulative));
  assert.equal(lineOf(summary, A).at(-1), summary.mine.totalTokens);
  assert.equal(lineOf(summary, B).at(-1), summary.board.entries.find(entry => entry.author === B).totalTokens);
});

test('趋势·今天：超限的记录是 60 分钟一槽，按槽起点落进 30 分钟桶，终点仍是总量', () => {
  const big = Array.from({ length: 24 }, (_, i) => ({ ...bucket(DAY + i * 600_000, 1), model: `m${i}`, agent: `a${i}` }));
  const body = buildTodayBody(big, { now: NOW, maxBytes: 700 });
  assert.equal(body.slotMs, HOUR);
  const summary = trendIn('UTC', 'today', NOW, [stateOf(X, { author: A, friends: [B] }), mirrorOf(Y, { author: B, kind: 'coda/token-today', id: 'phone', version: 1, body })]);
  assert.equal(lineOf(summary, B).at(-1), 24);
  assert.deepEqual(lineOf(summary, B).slice(0, 4), [6, 6, 12, 12], '0:00、1:00 两个 60 分钟槽各 6 个十分钟桶');
});

test('趋势·近 7 天、近 30 天：按当地日期分桶，日归档与曲线拼接不双计，每条线的终点等于 summarize 给的总量', () => {
  const mine = [bucket(DAY - 3 * DAYS + HOUR, 100), bucket(DAY - DAYS + 2 * HOUR, 200), bucket(DAY + 1000, 300), bucket(DAY + 3 * HOUR, 40)];
  const phone = [bucket(DAY - 2 * DAYS + HOUR, 50), bucket(DAY - DAYS + HOUR, 5), bucket(DAY + 1000, 80)];
  const entries = [stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [...mine, bucket(DAY - 15 * DAYS, 9)] }),
    mirrorDay(Y, B, 'phone', phone), mirrorToday(Y, B, 'phone', phone)];
  const week = trendIn('UTC', '7d', NOW, entries);
  assert.deepEqual(week.trend.starts, Array.from({ length: 7 }, (_, i) => DAY + (i - 6) * DAYS));
  assert.deepEqual(lineOf(week, A), [0, 0, 0, 100, 100, 300, 640], '昨天的数据同时在日归档与曲线里，只算一次');
  assert.deepEqual(lineOf(week, B), [0, 0, 0, 0, 50, 55, 135]);
  for (const view of [week, trendIn('UTC', '30d', NOW, entries)]) {
    assert.equal(lineOf(view, A).at(-1), view.mine.totalTokens);
    assert.equal(lineOf(view, B).at(-1), view.board.entries.find(entry => entry.author === B).totalTokens);
    for (const line of view.trend.lines) assert.ok(monotone(line.cumulative));
  }
  const month = trendIn('UTC', '30d', NOW, entries);
  assert.equal(month.trend.starts.length, 30);
  assert.equal(lineOf(month, A)[14], 9, '15 天前的用量落在第 15 个桶');
  assert.equal(month.mine.totalTokens, 649);
});

test('趋势：日归档的行记在 UTC 零点，按它落在当地的哪一天归入；落在窗口之前的并进第一天，终点不丢', () => {
  const now = Date.UTC(2026, 10, 25, 12);
  const phone = [bucket(Date.UTC(2026, 10, 19, 1), 3), bucket(Date.UTC(2026, 10, 22, 1), 100)];
  const entries = [stateOf(X, { author: A, friends: [B] }), mirrorDay(Y, B, 'phone', phone)];
  const east = trendIn('Asia/Shanghai', '7d', now, entries);
  assert.deepEqual(lineOf(east, B), [3, 3, 3, 103, 103, 103, 103], 'UTC+8：UTC 日零点是当地 8 点，仍是同一天');
  const west = trendIn('America/New_York', '7d', now, entries);
  assert.deepEqual(west.trend.starts.slice(0, 2), [Date.UTC(2026, 10, 19, 5), Date.UTC(2026, 10, 20, 5)]);
  assert.deepEqual(lineOf(west, B), [3, 3, 103, 103, 103, 103, 103], 'UTC-5：UTC 日零点是前一天晚上，归入前一天；19 日那天早于窗口，并进第一天');
  assert.equal(lineOf(west, B).at(-1), west.board.entries.find(entry => entry.author === B).totalTokens);
});

test('趋势：同一作者几台设备合计成这一行的线；没分享的好友没有线；榜上的自己不重复画', () => {
  const summary = trendIn('UTC', 'today', NOW, [stateOf(X, { author: A, friends: [B, C] }), stateOf(Y, { author: A, friends: [B, C] }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 100)] }), ...usageOf(Y, { author: A, sourceId: 'y', buckets: [bucket(DAY + 2 * HOUR, 30)] }),
    mirrorToday(X, B, 'phone', [bucket(DAY + HOUR, 5)]), mirrorOf(Y, { author: C, kind: 'coda/token-today', id: 'old', version: 2, body: {} })]);
  assert.deepEqual(summary.trend.lines.map(line => [line.author, line.self]), [[A, true], [B, false]]);
  assert.deepEqual(lineOf(summary, A), [100, 100, 100, 100, 130, 130, 130, 130, 130]);
  assert.equal(lineOf(summary, A).at(-1), summary.mine.totalTokens);
});

test('趋势：「我」那一行含经镜像收到的同作者别的设备，线的终点等于榜单行，「我」卡片仍是本机合计', () => {
  const summary = trendIn('UTC', 'today', NOW, [stateOf(X, { author: A, friends: [B] }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 100)] }),
    mirrorToday(Y, A, 'tablet', [bucket(DAY + 2 * HOUR, 30)])]);
  const row = summary.board.entries.find(entry => entry.author === A);
  assert.equal(row.totalTokens, 130);
  assert.equal(lineOf(summary, A).at(-1), row.totalTokens);
  assert.deepEqual(lineOf(summary, A), [100, 100, 100, 100, 130, 130, 130, 130, 130]);
  assert.equal(summary.mine.totalTokens, 100);
});

test('趋势：两个本机身份各有自己的线，终点是各自的榜单行', () => {
  const summary = trendIn('UTC', 'today', NOW, [stateOf(X, { author: A, friends: [C] }), stateOf(Y, { author: B, friends: [C] }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 100)] }), ...usageOf(Y, { author: B, sourceId: 'y', buckets: [bucket(DAY + 2 * HOUR, 20)] })]);
  assert.deepEqual(summary.trend.lines.map(line => [line.author, line.self]), [[A, true], [B, true]]);
  for (const author of [A, B]) assert.equal(lineOf(summary, author).at(-1), summary.board.entries.find(entry => entry.author === author).totalTokens);
  assert.deepEqual([lineOf(summary, A).at(-1), lineOf(summary, B).at(-1), summary.mine.totalTokens], [100, 20, 120]);
});

test('趋势：没有榜单行（没有身份、没有状态记录）时只有本机合计一条线，终点等于「我」卡片', () => {
  const summary = trendIn('UTC', 'today', NOW, [...usageOf(X, { author: null, sourceId: 'x', buckets: [bucket(DAY + 1000, 100)] }), ...usageOf(Y, { author: null, sourceId: 'y', buckets: [bucket(DAY + 2 * HOUR, 20)] })]);
  assert.deepEqual(summary.board.entries, []);
  assert.deepEqual(summary.trend.lines.map(line => [line.author, line.self]), [[null, true]]);
  assert.equal(lineOf(summary, null).at(-1), 120);
  assert.equal(summary.mine.totalTokens, 120);
});

test('趋势：没有数据时每个窗口都有桶、没有榜单行时只有本机一条全 0 的线；没给 range 不带 trend', () => {
  for (const [range, size] of [['today', 9], ['7d', 7], ['30d', 30]]) {
    const { trend } = trendIn('UTC', range, NOW, []);
    assert.equal(trend.starts.length, size);
    assert.deepEqual(trend.lines, [{ author: null, self: true, cumulative: Array(size).fill(0) }]);
  }
  assert.equal(summarize([], WINDOW).trend, undefined);
});

// 好友的当天曲线每 10 分钟才同步一次（离线时更久）：曲线没盖到「现在」时榜单用日归档顶替这一天，趋势不能在 UTC 零点出现台阶。
const ramp = (size, points) => { const at = new Map(points); let sum = 0; return Array.from({ length: size }, (_, i) => (sum += at.get(i) ?? 0)); };
const LATE = DAY + 10 * HOUR + 35 * 60_000, CURVE_AT = DAY + 10 * HOUR + 29 * 60_000;   // 现在 10:35；曲线是 10:29 生成的，到 10:30 为止
const nightly = bucket(DAY + 2 * HOUR, 100), morning = bucket(DAY + 10 * HOUR + 5 * 60_000, 50), unsynced = bucket(DAY + 10 * HOUR + 32 * 60_000, 7);

test('趋势·近 6 小时跨整点时本人和好友都沿用曲线，不带入窗口前的日归档用量', () => {
  const end = DAY + 15 * HOUR;
  const rows = input => [bucket(DAY + HOUR, 100_000), bucket(end - HOUR, input)];
  const [day, curve] = usageOf(X, { author: A, sourceId: 'x', buckets: rows(30), now: end - 1 });
  const entries = [stateOf(X, { author: A, friends: [B] }), day, curve,
    mirrorDay(Y, B, 'phone', rows(70)), mirrorToday(Y, B, 'phone', rows(70), 1, end - 1)];
  for (const now of [end - 60_000, end + 60_000]) {
    const summary = trendIn('UTC', '6h', now, entries);
    assert.equal(summary.mine.totalTokens, 30);
    for (const [author, total] of [[A, 30], [B, 70]]) {
      assert.equal(summary.board.entries.find(entry => entry.author === author).totalTokens, total);
      assert.equal(lineOf(summary, author).at(-1), total);
    }
  }
  const now = end + 60_000;
  assert.equal(trendIn('UTC', '6h', now, [day]).mine.totalTokens, 0, '仅有当日归档，短窗跨过 UTC 正午也不足半日');
  assert.equal(summarize([day, curve], { from: DAY + 2 * HOUR, to: now + 1 }).mine.totalTokens, 30, '超过半日但曲线已覆盖起点，仍只取槽位');
});

test('趋势·曲线没盖到现在：曲线里的槽照槽起点记，归档多出的部分补在曲线结束（10:30）那一桶，终点等于合计', () => {
  const entries = [stateOf(X, { author: A, friends: [B] }), mirrorDay(Y, B, 'phone', [nightly, morning, unsynced]), mirrorToday(Y, B, 'phone', [nightly, morning], 1, CURVE_AT)];
  const summary = trendIn('UTC', 'today', LATE, entries);
  assert.equal(summary.board.entries.find(entry => entry.author === B).totalTokens, 157, '榜单仍取日归档');
  assert.deepEqual(lineOf(summary, B), ramp(22, [[4, 100], [20, 50], [21, 7]]), '02:00、10:00 按槽递增，10:30 补差额，UTC 零点没有台阶');
  assert.equal(lineOf(summary, B).at(-1), 157);
  const week = trendIn('UTC', '7d', LATE, [...entries, mirrorDay(Y, B, 'old', [bucket(DAY - 3 * DAYS + HOUR, 11)])]);
  assert.deepEqual(lineOf(week, B), ramp(7, [[3, 11], [6, 157]]));
  assert.equal(lineOf(week, B).at(-1), week.board.entries.find(entry => entry.author === B).totalTokens);
});

test('趋势·曲线没盖到现在：东八区，当地零点前的曲线槽照常记，归档日的槽和补差额都落在当地时刻', () => {
  const before = bucket(DAY - 4 * HOUR, 30);   // UTC 前一天 20:00 = 当地 04:00，不在这一天的归档里，走曲线
  const summary = trendIn('Asia/Shanghai', 'today', LATE, [stateOf(X, { author: A, friends: [B] }), mirrorDay(Y, B, 'phone', [before, nightly, morning, unsynced]), mirrorToday(Y, B, 'phone', [before, nightly, morning], 1, CURVE_AT)]);
  assert.deepEqual(lineOf(summary, B), ramp(38, [[8, 30], [20, 100], [36, 50], [37, 7]]));
  assert.equal(lineOf(summary, B).at(-1), summary.board.entries.find(entry => entry.author === B).totalTokens);
});

test('趋势·只有日归档没有曲线：归档量记在窗口内这一天的第一个桶；归档比曲线还少时终点仍是归档量', () => {
  const only = trendIn('UTC', 'today', LATE, [stateOf(X, { author: A, friends: [B] }), mirrorDay(Y, B, 'phone', [nightly, morning])]);
  assert.deepEqual(lineOf(only, B), ramp(22, [[0, 150]]));
  assert.equal(lineOf(only, B).at(-1), only.board.entries.find(entry => entry.author === B).totalTokens);
  const week = trendIn('UTC', '7d', LATE, [stateOf(X, { author: A, friends: [B] }), mirrorDay(Y, B, 'phone', [bucket(DAY - 8 * DAYS, 5), bucket(DAY - 6 * DAYS + HOUR, 9), nightly])]);
  assert.deepEqual(lineOf(week, B), ramp(7, [[0, 9], [6, 100]]), '近 7 天里第一天只有半天在窗口内也算，记在窗口第一个桶');
  const stale = trendIn('UTC', 'today', LATE, [stateOf(X, { author: A, friends: [B] }), mirrorDay(Y, B, 'phone', [nightly]), mirrorToday(Y, B, 'phone', [nightly, morning], 1, CURVE_AT)]);
  assert.deepEqual(lineOf(stale, B), ramp(22, [[4, 100]]));
  assert.equal(lineOf(stale, B).at(-1), stale.board.entries.find(entry => entry.author === B).totalTokens);
});

test('趋势·曲线停在昨天、归档是今天：今天的归档量记在今天，不堆到曲线结束那一桶；终点仍等于合计', () => {
  const entries = [stateOf(X, { author: A, friends: [B] }), mirrorDay(Y, B, 'phone', [bucket(DAY - DAYS + 5 * HOUR, 40), bucket(DAY + 2 * HOUR, 60)]),
    mirrorToday(Y, B, 'phone', [bucket(DAY - DAYS + 5 * HOUR, 40)], 1, DAY - HOUR)];
  const week = trendIn('UTC', '7d', LATE, entries);
  assert.deepEqual(lineOf(week, B).slice(-2), [40, 100]);
  assert.deepEqual(lineOf(week, B), ramp(7, [[5, 40], [6, 60]]));
  assert.equal(lineOf(week, B).at(-1), week.board.entries.find(entry => entry.author === B).totalTokens);
});

// ——— 借用三榜：消耗榜、慈善榜（originOut）、乞讨榜（finalIn） ———

const D = `ed25519:${'d'.repeat(64)}`, E = `ed25519:${'e'.repeat(64)}`, F = `ed25519:${'f'.repeat(64)}`, G = `ed25519:${'0'.repeat(64)}`;
// 一行：`[整点, 角色, 型号序号, input, output, cacheRead, cacheWrite, 回合]`；角色 0 finalIn、1 originOut、2 transit。
const row = (hour, role, input, turns = 1, model = 0) => [DAY + hour * HOUR, role, model, input, 0, 0, 0, turns];
const charity = (summary, author) => summary.charity.entries.find(entry => entry.author === author);
const begging = (summary, author) => summary.begging.entries.find(entry => entry.author === author);

test('三榜：好友三态——有借用汇总的进榜（0 也是真实的 0）、只分享了消耗的算 legacy、什么都没分享的算 unshared；撤回的 {} 不算分享；transit 不动名次也不进总数', () => {
  const summary = summarize([
    stateOf(X, { author: A, friends: [B, C, D, E, F, G] }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 10)] }),
    lendingUsageOf(X, { author: A, sourceId: 'x', rows: [row(1, 1, 100, 2), row(2, 0, 30, 1)] }),
    mirrorLending(X, B, 'phone', [row(1, 1, 150, 1), row(1, 0, 5), row(2, 2, 90_000, 9)]),
    mirrorLending(X, C, 'phone', [row(1, 1, 150, 2)]),
    mirrorDay(X, D, 'phone', [bucket(DAY + 1000, 5)]),
    mirrorLending(X, F, 'phone', [], { body: {} }),
    mirrorLending(X, G, 'phone', []),
  ], WINDOW);
  assert.deepEqual(summary.charity.entries.map(entry => [entry.rank, entry.author, entry.totalTokens, entry.turns, entry.self]),
    [[1, C, 150, 2, false], [2, B, 150, 1, false], [3, A, 100, 2, true], [4, G, 0, 0, false]], '名次：Token、回合、作者；transit 的 9 万不算');
  assert.deepEqual([summary.charity.friends, summary.charity.legacy, summary.charity.unshared], [6, 1, 2]);
  assert.equal(charity(summary, B).transit.totalTokens, 90_000);
  assert.equal(charity(summary, B).transit.turns, 9);
  assert.deepEqual(begging(summary, A).models.map(model => [model.model, model.input, model.totalTokens]), [['opus', 30, 30]]);
  assert.deepEqual(summary.begging.entries.map(entry => [entry.rank, entry.author, entry.totalTokens]), [[1, A, 30], [2, B, 5], [3, G, 0], [4, C, 0]], '同为 0 按作者排');
  assert.deepEqual([summary.begging.legacy, summary.begging.unshared], [1, 2]);
  assert.equal(summary.charity.mine.totalTokens, 100);
  assert.equal(summary.charity.mine.transit.totalTokens, 0);
  assert.equal(summary.begging.mine.totalTokens, 30);
  assert.equal(charity(summary, A).displayId.includes('#'), true);
  assert.ok(summary.board.entries.every(entry => entry.author !== G), '借用记录不让谁进消耗榜');
});

test('三榜：只算窗口里的整点、按型号计价（查不到价的记未计价）、incomplete 跟着来源走', () => {
  const rows = [row(1, 1, 1_000_000, 1), [DAY + 2 * HOUR, 1, 1, 1000, 0, 0, 0, 1], row(5, 1, 7), [DAY - HOUR, 1, 0, 9, 0, 0, 0, 1]];
  const summary = summarize([
    stateOf(X, { author: A, friends: [B] }),
    lendingUsageOf(X, { author: A, sourceId: 'x', rows, models: ['opus', 'mystery'] }),
    mirrorLending(Y, B, 'phone', [row(1, 1, 3)], { body: lendingBodyOf([row(1, 1, 3)], { incomplete: true }) }),
  ], { from: DAY, to: NOW + 1, prices: { opus: [2, 8, 0, 0] } });
  const self = charity(summary, A);
  assert.deepEqual([self.totalTokens, self.cost, self.unpricedTokens, self.incomplete], [1_001_000, 2, 1000, false]);
  assert.deepEqual(self.models.map(model => [model.model, model.totalTokens, model.cost, model.unpricedTokens]), [['opus', 1_000_000, 2, 0], ['mystery', 1000, 0, 1000]]);
  assert.deepEqual([charity(summary, B).incomplete, charity(summary, B).cost, charity(summary, B).unpricedTokens], [true, 0.000006, 0]);
  assert.deepEqual([summary.charity.mine.totalTokens, summary.charity.mine.cost, summary.charity.mine.incomplete], [1_001_000, 2, false]);
});

test('三榜·多设备：同（作者, sourceId）本机优先于镜像，退休来源与撤回的不算，同一块取版本最大的；我的几台合起来', () => {
  const summary = summarize([
    stateOf(X, { author: A, friends: [B] }), stateOf(Y, { author: A, friends: [B] }),
    lendingUsageOf(X, { author: A, sourceId: 'x', legacy: ['old'], rows: [row(1, 1, 100)] }),
    lendingUsageOf(Y, { author: A, sourceId: 'y', rows: [row(1, 1, 20)] }),
    mirrorLending(X, A, 'y', [row(1, 1, 5)], { version: 9 }), mirrorLending(Y, A, 'x', [row(1, 1, 70)], { version: 9 }),
    mirrorLending(Y, A, 'old', [row(1, 1, 400)]), mirrorLending(Y, A, 'tablet', [row(1, 1, 3)]), mirrorLending(Y, A, 'gone', [row(1, 1, 8)], { body: {} }),
    mirrorLending(X, B, 'phone', [row(1, 1, 50)], { version: 3 }), mirrorLending(Y, B, 'phone', [row(1, 1, 80)], { version: 4 }),
    mirrorLending(X, B, 'gone', [row(1, 1, 1000)], { body: {} }),
  ], WINDOW);
  assert.equal(charity(summary, A).totalTokens, 123, '本机 x + 本机 y + 兄弟机器 tablet');
  assert.equal(charity(summary, B).totalTokens, 80, '版本 4 的那份');
  assert.equal(summary.charity.mine.totalTokens, 120, '只算本机的两台');
  assert.equal(summary.charity.entries.length, 2);
});

test('三榜·本机没有借用汇总的机器退而用自己的 lending 记录，有借用汇总的机器就不用它，不双计', () => {
  const lending = rows => ({ friends: [B], grants: [{ key: 'in:p:a', title: '日常', agent: 'claude-sdk' }], models: ['opus'], quotas: [], incomplete: false, rows });
  // [整点, 方向, 好友, 授权, 型号, input, output, cacheRead, cacheWrite, 回合]
  const mine = (hour, dir, input) => [DAY + hour * HOUR, dir, 0, 0, 0, input, 0, 0, 0, 1];
  const summary = summarize([
    stateOf(X, { author: A, friends: [B] }), stateOf(Y, { author: A, friends: [B] }),
    lendingUsageOf(X, { author: A, sourceId: 'x', rows: [row(1, 1, 100), row(1, 0, 40)] }),
    lendingOf(X, lending([mine(1, 1, 100), mine(1, 0, 40)])),
    lendingOf(Y, lending([mine(1, 1, 7), mine(2, 0, 3), mine(3, 2, 11)])),
  ], WINDOW);
  assert.deepEqual([summary.charity.mine.totalTokens, summary.charity.mine.transit.totalTokens, summary.begging.mine.totalTokens], [107, 11, 43]);
  assert.deepEqual([charity(summary, A).totalTokens, charity(summary, A).transit.totalTokens, begging(summary, A).totalTokens], [107, 11, 43]);
  assert.equal(summary.lending.totals.out.turns, 2, '页面原有的借用汇总照旧');
  const alone = summarize([stateOf(X, { author: A }), lendingOf(X, lending([mine(1, 1, 7)]))], WINDOW);
  assert.deepEqual([alone.charity.mine.totalTokens, charity(alone, A).totalTokens], [7, 7]);
  const noIdentity = summarize([lendingOf(X, lending([mine(1, 1, 7)]))], WINDOW);
  assert.deepEqual([noIdentity.charity.mine.totalTokens, noIdentity.charity.entries], [7, []]);
});

test('三榜·旧版兼容：借用汇总不进消耗榜、不改「我」的设备与合计、不改趋势；本机没有任何借用来源时自己不以假的 0 上榜，mine.available 为 false', () => {
  const base = [stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 100)] }), mirrorDay(Y, B, 'phone', [bucket(DAY + 1000, 50)]), mirrorToday(Y, B, 'phone', [bucket(DAY + 1000, 50)])];
  const plain = summarize(base, { ...WINDOW, range: 'today' });
  const lent = summarize([...base, lendingUsageOf({ id: 'z', name: 'NAS' }, { author: A, sourceId: 'z', rows: [row(1, 1, 999)] }), mirrorLending(Y, B, 'phone', [row(1, 1, 999)])], { ...WINDOW, range: 'today' });
  assert.deepEqual([lent.mine, lent.board, lent.trend], [plain.mine, plain.board, plain.trend]);
  assert.deepEqual(lent.mine.machines, ['Mac']);
  assert.deepEqual([plain.charity.entries, plain.charity.legacy, plain.charity.unshared, plain.charity.friends], [[], 1, 0, 1]);
  assert.deepEqual([plain.charity.mine.totalTokens, plain.charity.mine.models, plain.begging.mine.transit.totalTokens], [0, [], 0]);
  assert.deepEqual([plain.charity.mine.available, plain.begging.mine.available, plain.begging.entries], [false, false, []]);
  assert.equal(summarize([], WINDOW).charity.entries.length, 0);
});

test('三榜·同来源新旧分片并存（整月块与半月块等）：同一天只取覆盖它的版本最大的那块，不把重叠的相加；同版本取覆盖更窄的；错峰镜像来的也一样', () => {
  const nov5 = [Date.UTC(2026, 10, 5), 1, 0, 7, 0, 0, 0, 1], wide = { from: DAY - 30 * 86_400_000, to: NOW + 1 };
  const total = (...entries) => charity(summarize([stateOf(X, { author: A, friends: [B] }), ...entries], wide), B).totalTokens;
  const whole = (version, rows, machine = X) => mirrorLending(machine, B, 'phone', rows, { version });
  const half = (version, rows, machine = X) => mirrorLending(machine, B, 'phone', rows, { version, part: '-2' });
  assert.equal(total(whole(1, [nov5, row(1, 1, 5)]), half(2, [row(1, 1, 6), row(2, 1, 4)])), 7 + 6 + 4, '新的后半月盖住旧整月里 16–31 日的，1–15 日仍用旧整月的');
  assert.equal(total(whole(3, [nov5, row(1, 1, 5)]), half(2, [row(1, 1, 6), row(2, 1, 4)])), 7 + 5, '整月更新：半月是旧的，不再加');
  assert.equal(total(whole(2, [nov5, row(1, 1, 5)]), half(2, [row(1, 1, 6), row(2, 1, 4)])), 7 + 6 + 4, '同版本：更细的半月取 16–31 日');
  assert.equal(total(whole(1, [nov5, row(1, 1, 5)], Y), half(2, [row(1, 1, 6), row(2, 1, 4)], X), half(1, [row(1, 1, 99)], Y)), 7 + 6 + 4, '各台镜像来的新旧不同版本，每一块取版本最大的，再按日择一');
  assert.equal(total(whole(1, [nov5, row(1, 1, 5)]), half(2, [])), 7, '新的半月是空的：16–31 日就是 0，不回头用旧整月的');
});

test('三榜·旧机器的本地明细与它先前发布过的汇总（镜像）不双计：来源 ID 取同一台的本机用量记录，作者取它或这台的状态', () => {
  const lending = rows => ({ friends: [B], grants: [{ key: 'in:p:a', title: '日常', agent: 'claude-sdk' }], models: ['opus'], quotas: [], incomplete: false, rows });
  const mine = (hour, dir, input) => [DAY + hour * HOUR, dir, 0, 0, 0, input, 0, 0, 0, 1];
  for (const author of [A, null]) {
    const summary = summarize([
      stateOf(Y, { author: A }), ...usageOf(Y, { author, sourceId: 'y', buckets: [bucket(DAY + 1000, 1)] }),
      lendingOf(Y, lending([mine(1, 1, 7)])), mirrorLending(X, A, 'y', [row(1, 1, 7)], { version: 3 }), mirrorLending(X, A, 'tablet', [row(1, 1, 2)]),
    ], WINDOW);
    assert.deepEqual([charity(summary, A).totalTokens, summary.charity.mine.totalTokens], [9, 7], `用量记录的作者 ${author === null ? '没有' : '有'}：本机明细 7 + 兄弟机器 2，不再加上自己先前发布的 7`);
  }
});

test('三榜·无效的借用记录（缺 incomplete、非法角色、行全不合格）不算分享：不进榜、不是零值；只有合法的空汇总才是已分享的零', () => {
  const bad = [[DAY + HOUR, 5, 0, 1, 0, 0, 0, 1]];
  const summary = summarize([
    stateOf(X, { author: A, friends: [B, C, D, E] }),
    mirrorLending(X, B, 'phone', bad),
    mirrorLending(X, C, 'phone', [], { body: { v: 1, models: [], rows: [] } }),
    mirrorDay(X, D, 'phone', [bucket(DAY + 1000, 5)]), mirrorLending(X, D, 'phone', [], { body: { v: 1, models: ['opus'], rows: [[DAY + HOUR, 1, 0, 1, 0, 0, 0, 1]], incomplete: 'x' } }),
    mirrorLending(X, E, 'phone', []),
  ], WINDOW);
  assert.deepEqual(summary.charity.entries.map(entry => [entry.author, entry.totalTokens]), [[E, 0]], '本人没有借用来源，不以假的 0 上榜');
  assert.deepEqual([summary.charity.legacy, summary.charity.unshared, summary.begging.legacy, summary.begging.unshared], [1, 2, 1, 2]);
});

test('三榜·换了身份而本机用量记录还署着旧作者：旧机器的本地明细仍归这台现在的状态里的作者，不消失、也不记到旧作者名下；只用署名一致或没署名的用量记录认来源', () => {
  const lending = rows => ({ friends: [B], grants: [{ key: 'in:p:a', title: '日常', agent: 'claude-sdk' }], models: ['opus'], quotas: [], incomplete: false, rows });
  const mine = (hour, dir, input) => [DAY + hour * HOUR, dir, 0, 0, 0, input, 0, 0, 0, 1];
  const summary = summarize([
    stateOf(Y, { author: A, friends: [C] }),
    ...usageOf(Y, { author: C, sourceId: 'y-old', buckets: [bucket(DAY + 1000, 1)] }),
    ...usageOf(Y, { author: A, sourceId: 'y', buckets: [bucket(DAY + 1000, 1)] }),
    lendingOf(Y, lending([mine(1, 1, 7)])),
    mirrorLending(X, A, 'y', [row(1, 1, 7)], { version: 3 }),
  ], WINDOW);
  assert.deepEqual([charity(summary, A).totalTokens, summary.charity.mine.totalTokens, charity(summary, C)], [7, 7, undefined], '归现在的作者 A，且不与 A 先前发布的 y 汇总双计，旧作者名下也没有');
});

test('三榜·本机借用数据有无：可读到的空汇总或 lending 记录是真实的 0（available、照常上榜）；一个来源都没有时 available 为 false、本人不上榜', () => {
  const base = [stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 10)] }), mirrorLending(X, B, 'phone', [row(1, 1, 5)])];
  const none = summarize(base, WINDOW);
  for (const side of [none.charity, none.begging]) {
    assert.equal(side.mine.available, false);
    assert.deepEqual(side.entries.map(entry => entry.author), [B]);
  }
  const lending = { friends: [], grants: [], models: [], rows: [], quotas: [], incomplete: true };
  for (const [what, extra] of [['空汇总', lendingUsageOf(X, { author: A, sourceId: 'x', rows: [] })], ['lending 记录', lendingOf(X, lending)]]) {
    const summary = summarize([...base, extra], WINDOW);
    for (const side of [summary.charity, summary.begging]) {
      assert.equal(side.mine.available, true, what);
      assert.deepEqual(side.entries.map(entry => [entry.author, entry.totalTokens, entry.self]).sort(), [[A, 0, true], [B, side === summary.charity ? 5 : 0, false]].sort(), what);
    }
  }
  // 只有自己别的设备镜像来的汇总：本机没有来源（available 为 false），但本人有来源，照常上榜。
  const brother = summarize([...base, mirrorLending(X, A, 'tablet', [row(1, 1, 3)])], WINDOW);
  assert.deepEqual([brother.charity.mine.available, charity(brother, A).totalTokens], [false, 3]);
});

test('三榜·本机长尾：借用汇总超 60 KiB 把长尾型号并成 other 时，本机有 lending 明细就用明细，保留原型号、按型号计价、能展开；汇总只屏蔽同源镜像，不双计', async () => {
  const { buildLendingSyncBodies, lendingBody, lendingMap, lendingParts } = await import('../../../plugins/token-board/lib/lending.mjs');
  const RUNTIME = 'b0000000-0000-4000-8000-000000000001', MINE = 'c0000000-0000-4000-8000-000000000002';
  const map = lendingMap([{ local: true, status: {
    lent: [{ authorizationId: 'g-1', friend: B, subject: 'rootAuthor', agent: 'x', agentId: 'codex', title: 'Codex' }],
    borrowed: [{ providerId: RUNTIME, authorizationId: 'a', friend: B, agent: 'claude-sdk', title: 'Claude', available: true }] } }]);
  const start = Date.UTC(2026, 10, 15), models = Array.from({ length: 12 }, (_, i) => `model-${String(i).padStart(2, '0')}`);
  let n = 0;
  const facts = [];
  for (let at = start; at < DAY + 3 * HOUR; at += HOUR) for (const [i, model] of models.entries()) for (const [providerId, authorizationId] of [[RUNTIME, 'a'], [MINE, 'g-1']]) {
    facts.push({ providerId, executionId: `e-${++n}`, authorizationId, startedAt: at + 60_000, endedAt: at + 61_000, state: 'completed', usage: { asked: model, input: 1000 - i * 10, output: 3 } });
  }
  const bodies = buildLendingSyncBodies(facts, map, { now: NOW }), parts = lendingParts(lendingBody(facts, map, { now: NOW }));
  const synced = Object.entries(bodies).map(([key, body]) => lendingUsageOf(X, { author: A, sourceId: 'x', month: key.slice(0, 7), part: key.slice(7), rows: body.rows, models: body.models, incomplete: body.incomplete }));
  assert.ok(synced.some(entry => entry.spec.body.models.includes('other')), '前提：借用汇总把长尾并成了 other');
  const folded = synced.find(entry => entry.spec.body.models.includes('other')).spec.body;
  const wide = { from: start, to: NOW + 1, prices: Object.fromEntries(models.map(model => [model, [1000, 1000, 0, 0]])) };
  const summary = summarize([stateOf(X, { author: A, friends: [B] }), ...synced, ...parts.map(part => lendingOf(X, part)),
    mirrorLending(Y, A, 'x', folded.rows, { version: 9, part: '-w3', body: folded })], wide);
  const tokens = models.reduce((sum, _, i) => sum + 1003 - i * 10, 0) * (facts.length / models.length / 2);
  for (const side of [summary.charity, summary.begging]) {
    const self = side.entries.find(entry => entry.self);
    for (const total of [side.mine, self]) {
      assert.deepEqual(total.models.map(model => model.model).sort(), models, '原型号都在，没有 other');
      assert.equal(total.totalTokens, tokens, '不和同源镜像双计');
      assert.equal(total.unpricedTokens, 0, '每个型号都按价计');
      assert.ok(Math.abs(total.cost - tokens / 1000) < 1e-9, String(total.cost));
    }
    assert.equal(side.mine.available, true);
  }
  assert.ok(summary.lending.byModel.get('model-11')?.length > 0, '长尾型号能展开到借用明细');
  const partial = summarize([stateOf(X, { author: A, friends: [B] }), ...synced.map((entry, i) => (i ? entry : { ...entry, spec: { ...entry.spec, body: { ...entry.spec.body, incomplete: true } } })), ...parts.map(part => lendingOf(X, part))], wide);
  assert.deepEqual([partial.charity.mine.incomplete, partial.begging.mine.incomplete], [true, true], '汇总没读全的标记并进明细');
});

test('三榜·同一台设备的缓存身份：借用汇总署 A、本地 lending 明细出自同一次快照，换身份成 B 后借用刷新失败时，这笔借用仍归 A，不进 B 的慈善榜与乞讨榜', () => {
  const lending = { friends: [C], grants: [{ key: 'in:p:a', title: '日常', agent: 'claude-sdk' }], models: ['opus'], quotas: [], incomplete: false,
    rows: [[DAY + HOUR, 1, 0, 0, 0, 100, 0, 0, 0, 1], [DAY + HOUR, 0, 0, 0, 0, 40, 0, 0, 0, 1]] };
  // A 仍是本人的另一个身份（别的设备还在用），所以 A 在榜上；这台现在的状态是 B。
  const summary = summarize([
    stateOf(X, { author: B, friends: [C] }), stateOf(Y, { author: A, friends: [C] }),
    ...usageOf(X, { author: B, sourceId: 'x', buckets: [bucket(DAY + 1000, 10)] }),
    lendingUsageOf(X, { author: A, sourceId: 'x', rows: [row(1, 1, 100), row(1, 0, 40)] }),
    lendingOf(X, lending),
  ], WINDOW);
  assert.deepEqual([charity(summary, A)?.totalTokens, begging(summary, A)?.totalTokens], [100, 40], '归署名的 A');
  assert.equal(charity(summary, B), undefined, 'B 的慈善榜行不出现');
  assert.equal(begging(summary, B), undefined, 'B 的乞讨榜行不出现');
  // 这台没有借用汇总（旧设备兜底）时仍按现在的状态归 B。
  const old = summarize([stateOf(X, { author: B, friends: [C] }), ...usageOf(X, { author: B, sourceId: 'x', buckets: [bucket(DAY + 1000, 10)] }), lendingOf(X, lending)], WINDOW);
  assert.deepEqual([charity(old, B)?.totalTokens, begging(old, B)?.totalTokens], [100, 40]);
});

test('三榜·同一台设备的借用汇总是匿名的（author: null）：本地明细保持匿名，不因这台现在的状态是 B 而归入 B 的榜行', () => {
  const lending = { friends: [C], grants: [{ key: 'in:p:a', title: '日常', agent: 'claude-sdk' }], models: ['opus'], quotas: [], incomplete: false, rows: [[DAY + HOUR, 1, 0, 0, 0, 100, 0, 0, 0, 1]] };
  const summary = summarize([
    stateOf(X, { author: B, friends: [C] }), ...usageOf(X, { author: B, sourceId: 'x', buckets: [bucket(DAY + 1000, 10)] }),
    lendingUsageOf(X, { author: null, sourceId: 'x', rows: [row(1, 1, 100)] }), lendingOf(X, lending),
  ], WINDOW);
  assert.equal(charity(summary, B)?.totalTokens ?? 0, 0, '不进 B 的慈善榜行');
  assert.equal(summary.charity.mine.totalTokens, 100, '本机合计照旧');
});

test('消耗榜：本人行带 allLocal——有仅镜像的远端设备时为 false，全来自本机时为 true；好友行不带', () => {
  const local = summarize([stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 10)] }), mirrorToday(X, B, 'phone', [bucket(DAY + 3000, 50)])], WINDOW);
  assert.deepEqual(local.board.entries.map(entry => [entry.self, entry.allLocal]).sort(), [[false, undefined], [true, true]]);
  const mirrored = summarize([stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 10)] }), mirrorToday(X, A, 'tablet', [bucket(DAY + 2000, 7)])], WINDOW);
  assert.equal(mirrored.board.entries.find(entry => entry.self).allLocal, false);
});

test('消耗榜：同作者另一台留下的 0.1.0 旧镜像（coda/token-usage）不再参与，allLocal 只按新版记录算', () => {
  const legacy = mirrorOf(X, { author: A, kind: 'coda/token-usage', id: '2026-11-20/old-phone', body: { blocks: { '01:00': { claude: { opus: { input: 11, output: 0, cacheRead: 0, cacheWrite: 0, turns: 1, reportedTurns: 1 } } } } } });
  const summary = summarize([stateOf(X, { author: A, friends: [B] }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 10)] }), legacy], WINDOW);
  const self = summary.board.entries.find(entry => entry.self);
  assert.deepEqual([self.allLocal, self.input], [true, 10]);
});

// ——— 直接对端 ———

// 带直接对端扩展的借用汇总记录体：`peerRows` 是 `[行序号, 对端序号, input, output, cacheRead, cacheWrite, 回合]`。
const peerBody = (rows, peers, peerRows, over = {}) => ({ ...lendingBodyOf(rows, over), peers, peerRows });
const modelOf = (entry, name = 'opus') => entry.models.find(model => model.model === name);
const peerLines = model => model.peers.map(one => [one.peer, one.totalTokens, one.turns]);
const wide = { from: DAY - 30 * 86_400_000, to: NOW + 1 };

test('三榜·直接对端：型号下按对端聚合（Token、回合、金额），慈善榜是借给谁、乞讨榜是借自谁、经手转借是经手谁；窗口外的整点不算', () => {
  const rows = [row(1, 1, 150, 3), row(2, 1, 50, 1), row(3, 0, 40, 2), row(1, 2, 90, 1), row(9, 1, 7, 1)];   // 最后一行在窗口之后
  const peerRows = [[0, 0, 100, 0, 0, 0, 2], [0, 1, 50, 0, 0, 0, 1], [1, 0, 50, 0, 0, 0, 1], [2, 1, 40, 0, 0, 0, 2], [3, 0, 90, 0, 0, 0, 1], [4, 0, 7, 0, 0, 0, 1]];
  const summary = summarize([stateOf(X, { author: A, friends: [B] }), mirrorLending(Y, B, 'phone', rows, { body: peerBody(rows, [A, C], peerRows) })], { ...WINDOW, prices: { opus: [2, 8, 0, 0] } });
  const gave = modelOf(charity(summary, B));
  assert.deepEqual([gave.totalTokens, gave.turns, gave.peerDetail], [200, 4, 'full']);
  assert.deepEqual(peerLines(gave), [[A, 150, 3], [C, 50, 1]], '按 Token、回合排序');
  assert.deepEqual(gave.peers.map(one => [one.input, one.output, one.cacheRead, one.cacheWrite, one.cost, one.unpricedTokens]), [[150, 0, 0, 0, 0.0003, 0], [50, 0, 0, 0, 0.0001, 0]]);
  assert.deepEqual(peerLines(modelOf(begging(summary, B))), [[C, 40, 2]], '乞讨榜：借自 C');
  assert.deepEqual(peerLines(modelOf(charity(summary, B).transit)), [[A, 90, 1]], '经手转借：经手给 A，不改名次与合计');
  assert.equal(charity(summary, B).totalTokens, 200);
  // 没有价格的型号：对端分项的金额记 0、Token 记未计价。
  const noPrice = summarize([stateOf(X, { author: A, friends: [B] }), mirrorLending(Y, B, 'phone', rows, { body: peerBody(rows, [A, C], peerRows) })], WINDOW);
  assert.deepEqual(modelOf(charity(noPrice, B)).peers.map(one => [one.cost, one.unpricedTokens]), [[0, 150], [0, 50]]);
});

test('三榜·直接对端：这台自己的 lending 明细折成的来源，每一行就是一位好友，明细状态是 full', () => {
  const lending = rows => ({ friends: [B, C], grants: [{ key: 'in:p:a', title: '日常', agent: 'claude-sdk' }], models: ['opus'], quotas: [], incomplete: false, rows });
  const mine = (hour, dir, friend, input, turns = 1) => [DAY + hour * HOUR, dir, friend, 0, 0, input, 0, 0, 0, turns];
  const summary = summarize([stateOf(X, { author: A, friends: [B, C] }), lendingOf(X, lending([mine(1, 1, 0, 100, 2), mine(2, 1, 0, 20), mine(1, 1, 1, 30), mine(1, 0, 1, 5), mine(2, 2, 0, 9)]))], WINDOW);
  const gave = modelOf(summary.charity.mine);
  assert.deepEqual([gave.peerDetail, peerLines(gave)], ['full', [[B, 120, 3], [C, 30, 1]]]);
  assert.deepEqual(peerLines(modelOf(summary.begging.mine)), [[C, 5, 1]]);
  assert.deepEqual(peerLines(modelOf(summary.charity.mine.transit)), [[B, 9, 1]]);
  assert.equal(charity(summary, A).models[0].peerDetail, 'full');
});

test('三榜·直接对端跟着它所在的块：换拆法时同一天只取胜出的那块，基础行与对端同出一块，绝不跨块拼接', () => {
  const old = [row(1, 1, 100, 1)], fresh = [row(1, 1, 30, 1)];
  const oldFull = peerBody(old, [A], [[0, 0, 100, 0, 0, 0, 1]]), freshFull = peerBody(fresh, [C], [[0, 0, 30, 0, 0, 0, 1]]);
  const read = (whole, half) => modelOf(charity(summarize([stateOf(X, { author: A, friends: [B] }), mirrorLending(X, B, 'phone', [], { version: 1, body: whole }), mirrorLending(X, B, 'phone', [], { version: 2, part: '-2', body: half })], wide), B));
  const newerLegacy = read(oldFull, lendingBodyOf(fresh));
  assert.deepEqual([newerLegacy.totalTokens, newerLegacy.peers, newerLegacy.peerDetail], [30, [], 'legacy'], '新的半月块（旧版没有对端）胜出：旧整月块里同一天的对端不借过来');
  const newerFull = read(lendingBodyOf(old), freshFull);
  assert.deepEqual([newerFull.totalTokens, peerLines(newerFull), newerFull.peerDetail], [30, [[C, 30, 1]], 'full'], '新的半月块带对端：数和对端都是它的');
  const olderWins = summarize([stateOf(X, { author: A, friends: [B] }), mirrorLending(X, B, 'phone', [], { version: 3, body: oldFull }), mirrorLending(X, B, 'phone', [], { version: 2, part: '-2', body: freshFull })], wide);
  assert.deepEqual([modelOf(charity(olderWins, B)).totalTokens, peerLines(modelOf(charity(olderWins, B)))], [100, [[A, 100, 1]]], '整月块版本更大：半月块的数与对端都不要');
});

test('三榜·直接对端覆盖状态：只看窗口里命中的行；新旧块混用保留已知对端标 partial；预算、未确认、无效按原因标出；别的角色与窗口外的块不影响', () => {
  const rows = [row(1, 1, 100, 1)], full = peerBody(rows, [A], [[0, 0, 100, 0, 0, 0, 1]]);
  const tablet = body => [stateOf(X, { author: A, friends: [B] }), mirrorLending(Y, B, 'phone', [], { body: full }), mirrorLending(Y, B, 'tablet', [], { body })];
  const slow = [row(1, 1, 40, 1)], status = (entries, role = charity) => { const model = modelOf(role(summarize(entries, WINDOW), B)); return [model.peerDetail, peerLines(model), model.totalTokens]; };
  assert.deepEqual(status(tablet(lendingBodyOf(slow))), ['partial', [[A, 100, 1]], 140], '新旧混用：保留已知对端，其余版本较旧');
  assert.deepEqual(status(tablet({ ...lendingBodyOf(slow), peerDetailOmitted: 'budget' })), ['budget', [[A, 100, 1]], 140]);
  assert.deepEqual(status(tablet({ ...lendingBodyOf(slow), peerDetailOmitted: 'unresolved' })), ['unresolved', [[A, 100, 1]], 140]);
  assert.deepEqual(status(tablet({ ...lendingBodyOf(slow), peers: 'x', peerRows: [] })), ['invalid', [[A, 100, 1]], 140], '坏扩展只降级，基础汇总照算');
  for (const [body, expected] of [[lendingBodyOf(slow), 'legacy'], [{ ...lendingBodyOf(slow), peerDetailOmitted: 'budget' }, 'budget'], [{ ...lendingBodyOf(slow), peerDetailOmitted: 'unresolved' }, 'unresolved'], [{ ...lendingBodyOf(slow), peerRows: [] }, 'invalid']]) {
    assert.deepEqual(status([stateOf(X, { author: A, friends: [B] }), mirrorLending(Y, B, 'tablet', [], { body })]), [expected, [], 40]);
  }
  // 别的角色的旧块不影响这个角色：旧块只有借入（角色 0），慈善榜（角色 1）仍是 full，乞讨榜是 legacy。
  const other = tablet(lendingBodyOf([row(2, 0, 7, 1)]));
  assert.equal(status(other)[0], 'full');
  assert.equal(status(other, begging)[0], 'legacy');
  // 窗口外的旧块不影响：旧块的行在窗口之前。
  const early = [Date.UTC(2026, 10, 5), 1, 0, 7, 0, 0, 0, 1];
  assert.deepEqual(status(tablet(lendingBodyOf([early]))), ['full', [[A, 100, 1]], 100]);
});

test('三榜·同一型号既有已确认对端又有未归属部分：已确认的对端照列、未归属计数另记（unresolved），同块别的型号与别的方向仍是 full；旧版整块省略不带未归属计数', () => {
  // 同一整点：opus 借入 500（A 200 + 没确认 300，共 2 回合），gpt 借入 7（全部确认），opus 借出 40（全部确认）。
  const rows = [row(1, 0, 500, 2, 0), row(1, 0, 7, 1, 1), row(1, 1, 40, 1, 0)];
  const peerRows = [[0, 0, 200, 0, 0, 0, 1], [1, 0, 7, 0, 0, 0, 1], [2, 1, 40, 0, 0, 0, 1]];
  const body = { ...peerBody(rows, [A, C], peerRows, { models: ['opus', 'gpt'] }), unresolvedRows: [[0, 300, 0, 0, 0, 1]] };
  const summary = summarize([stateOf(X, { author: A, friends: [B] }), mirrorLending(Y, B, 'phone', [], { body })], { ...WINDOW, prices: { opus: [2, 8, 0, 0] } });
  const opus = modelOf(begging(summary, B));
  assert.deepEqual([opus.totalTokens, opus.turns, opus.peerDetail], [500, 2, 'unresolved'], '基础总量不丢');
  assert.deepEqual(peerLines(opus), [[A, 200, 1]], '已确认的 A 照列，不被未归属波及');
  assert.deepEqual([opus.unresolved.input, opus.unresolved.totalTokens, opus.unresolved.turns, opus.unresolved.cost, opus.unresolved.unpricedTokens], [300, 300, 1, 0.0006, 0]);
  assert.deepEqual([modelOf(begging(summary, B), 'gpt').peerDetail, peerLines(modelOf(begging(summary, B), 'gpt')), 'unresolved' in modelOf(begging(summary, B), 'gpt')], ['full', [[A, 7, 1]], false], '同块完全确认的型号保持 full');
  assert.deepEqual([modelOf(charity(summary, B)).peerDetail, peerLines(modelOf(charity(summary, B))), 'unresolved' in modelOf(charity(summary, B))], ['full', [[C, 40, 1]], false], '别的方向也不受波及');
  // 同一型号窗口里的另一块是旧版整块省略（unresolved 无明细）：状态仍是 unresolved，计数只来自逐行记下的那一部分。
  const omitted = summarize([stateOf(X, { author: A, friends: [B] }), mirrorLending(Y, B, 'phone', [], { body }), mirrorLending(Y, B, 'tablet', [], { body: { ...lendingBodyOf([row(2, 0, 9, 1)]), peerDetailOmitted: 'unresolved' } })], WINDOW);
  const merged = modelOf(begging(omitted, B));
  assert.deepEqual([merged.totalTokens, merged.peerDetail, peerLines(merged), merged.unresolved.totalTokens], [509, 'unresolved', [[A, 200, 1]], 300]);
});

test('三榜·有效块的未归属计数与另一个块的降级状态并存：状态按降级原因（invalid、budget、legacy→partial）给出，未归属计数与已确认对端照留，不被降级状态盖住', () => {
  // phone 块有效：opus 借入 140（A 100 + 没确认 40）；tablet 块是另一个来源的同型号借入 30，各种降级。
  const valid = { ...peerBody([row(1, 0, 140, 2)], [A], [[0, 0, 100, 0, 0, 0, 1]]), unresolvedRows: [[0, 40, 0, 0, 0, 1]] }, slow = [row(2, 0, 30, 1)];
  const read = body => { const model = modelOf(begging(summarize([stateOf(X, { author: A, friends: [B] }), mirrorLending(Y, B, 'phone', [], { body: valid }), mirrorLending(Y, B, 'tablet', [], { body })], WINDOW), B)); return [model.peerDetail, peerLines(model), model.totalTokens, model.unresolved?.totalTokens]; };
  assert.deepEqual(read(lendingBodyOf(slow)), ['partial', [[A, 100, 1]], 170, 40], '旧版块：新旧混用，已知对端与未归属都在');
  assert.deepEqual(read({ ...lendingBodyOf(slow), peerDetailOmitted: 'budget' }), ['budget', [[A, 100, 1]], 170, 40]);
  assert.deepEqual(read({ ...lendingBodyOf(slow), peers: 'x', peerRows: [] }), ['invalid', [[A, 100, 1]], 170, 40], '坏块：状态是 invalid，另一块已校验的未归属计数仍在');
  assert.deepEqual(read(peerBody(slow, [C], [[0, 0, 30, 0, 0, 0, 1]])), ['unresolved', [[A, 100, 1], [C, 30, 1]], 170, 40], '另一块是完整的：只剩未归属这一个原因');
});

test('三榜·展示名统一消歧一次：榜上的作者、本机借用里的好友与三榜（含经手）的直接对端一起算；第三方对端有名字但不上榜；selves 是这台各机身份，对端命中它就是「我」', () => {
  const rows = [row(1, 1, 30, 1), row(1, 0, 20, 1), row(2, 2, 10, 1)];
  // XS_A 是好友，XS_B 是它的第三方对端（与 XS_A 昵称相同、末 4 位尾号相同）；SAKURA 是我自己。
  const body = peerBody(rows, [SAKURA, XS_B], [[0, 1, 30, 0, 0, 0, 1], [1, 0, 20, 0, 0, 0, 1], [2, 1, 10, 0, 0, 0, 1]]);
  const summary = summarize([stateOf(X, { author: SAKURA, friends: [XS_A] }), mirrorLending(Y, XS_A, 'phone', rows, { body })], WINDOW);
  assert.deepEqual(Object.fromEntries(summary.titles), { [SAKURA]: 'sakura #8283', [XS_A]: 'xs #04084', [XS_B]: 'xs #14084' }, '第三方对端撞了好友的昵称与尾号，两个都向左加位');
  assert.equal(charity(summary, XS_A).displayId, 'xs #04084');
  assert.deepEqual(new Set(summary.charity.entries.map(entry => entry.author)), new Set([XS_A]));
  assert.ok([summary.board, summary.charity, summary.begging].every(board => board.entries.every(entry => entry.author !== XS_B)), '第三方对端不进任何榜');
  assert.deepEqual([summary.board.friends, summary.charity.friends], [1, 1], '也不算好友');
  assert.deepEqual(summary.selves, new Set([SAKURA]));
  assert.deepEqual(peerLines(modelOf(begging(summary, XS_A))).map(([peer]) => summary.selves.has(peer)), [true], '借自我：对端命中 selves');
  assert.deepEqual(peerLines(modelOf(charity(summary, XS_A).transit)).map(([peer]) => peer), [XS_B], '经手转借的对端也进统一的展示名');
  // 本机 lending.friends（非好友）也一起消歧；没带对端的旧记录不加名字。
  const lending = { friends: [XS_B], grants: [{ key: 'in:p:a', title: '日常', agent: 'claude-sdk' }], models: ['opus'], quotas: [], incomplete: false, rows: [[DAY + HOUR, 0, 0, 0, 0, 5, 0, 0, 0, 1]] };
  const local = summarize([stateOf(X, { author: SAKURA, friends: [XS_A] }), lendingOf(X, lending), mirrorLending(Y, XS_A, 'phone', [], { body: lendingBodyOf([row(1, 1, 3)]) })], WINDOW);
  assert.deepEqual(Object.fromEntries(local.titles), { [SAKURA]: 'sakura #8283', [XS_A]: 'xs #04084', [XS_B]: 'xs #14084' });
  assert.deepEqual([...summarize([], WINDOW).titles], []);
});

test('三榜·本机 lending 明细里没确认出是哪位好友的行（好友项是空串或不是合法公钥）：基础行与总量留着，明细状态 unresolved、没有对端；不成为好友，也不进展示名', () => {
  const lending = rows => ({ friends: ['', B, 'friend-1'], grants: [{ key: 'in:p:?', title: '日常', agent: 'claude-sdk' }], models: ['opus'], quotas: [], incomplete: false, rows });
  // [整点, 方向, 好友序号, 授权, 型号, input, output, cacheRead, cacheWrite, 回合]：空串、B、不是公钥的 friend-1 各一行（都是借入）。
  const mine = (hour, friend, input) => [DAY + hour * HOUR, 0, friend, 0, 0, input, 0, 0, 0, 1];
  const summary = summarize([stateOf(X, { author: A, friends: [B] }), lendingOf(X, lending([mine(1, 0, 50), mine(2, 1, 30), mine(3, 2, 7)]))], WINDOW);
  const model = modelOf(summary.begging.mine);
  assert.deepEqual([summary.begging.mine.totalTokens, model.totalTokens, model.turns], [87, 87, 3], '基础总量不丢');
  assert.deepEqual([model.peerDetail, peerLines(model)], ['unresolved', [[B, 30, 1]]], '只有认出的 B 是对端，另外两行没确认');
  assert.deepEqual([model.unresolved.totalTokens, model.unresolved.turns], [57, 2], '没确认的两行记为未归属，和已确认的 B 合起来是总量');
  assert.deepEqual([begging(summary, A).totalTokens, modelOf(begging(summary, A)).peerDetail], [87, 'unresolved']);
  assert.deepEqual([...summary.lending.friends.keys()], [B], '没确认的不成为一位好友');
  assert.deepEqual([summary.lending.totals.in.totalTokens, summary.lending.totals.in.friends], [87, 1], '页面的借用合计也保留总量');
  assert.deepEqual(summary.lending.byModel.get('opus').map(cell => cell.friend), ['', B], '借用格子里是认出的好友，加上方向已确认、对端没确认的那一笔（好友为空串）；不是公钥的坏项不进格子');
  assert.deepEqual([...summary.titles.keys()].sort(), [A, B].sort());
  // 全是认得出的好友：仍是 full。
  assert.equal(modelOf(summarize([stateOf(X, { author: A, friends: [B] }), lendingOf(X, lending([mine(2, 1, 30)]))], WINDOW).begging.mine).peerDetail, 'full');
});

test('覆盖边界跨来源、跨窗口，撤回和已退休来源不计，48 小时以内与曲线相交才保留细桶', () => {
  const early = DAY - 10 * DAYS;
  const entries = [stateOf(X, { author: A, friends: [B] }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY, 5)], legacy: ['retired'] }),
    mirrorToday(X, A, 'retired', [], 1, early), mirrorDay(X, B, 'b', [bucket(early, 2)]),
    mirrorToday(X, B, 'b', [], 1, NOW - HOUR), mirrorToday(Y, B, 'gone', [], 1, early),
    mirrorOf(X, { author: B, kind: 'coda/token-today', id: 'gone', version: 2, body: {} })];
  const first = NOW - HOUR + SLOT_MS - 2 * DAYS;
  const read = (to, span, data = entries) => summarize(data, { from: to - span, to, range: 'custom', now: NOW });
  assert.deepEqual(read(NOW, HOUR).coverage, { earliestDayStart: early, earliestCurveStart: first, latestCurveEnd: NOW + SLOT_MS });
  assert.equal(read(first, HOUR).dayOnly, true);
  assert.equal(read(first + 1, HOUR).granularity, 'slot');
  assert.equal(read(NOW, 48 * HOUR).trend.starts.length, 96);
  assert.equal(read(NOW, 48 * HOUR + 1).granularity, 'day');
  assert.equal(read(NOW, 48 * HOUR + 1).dayOnly, false);
  const empty = read(first, HOUR, []);
  assert.deepEqual(empty.coverage, { earliestDayStart: null, earliestCurveStart: null, latestCurveEnd: null });
  assert.equal(empty.granularity, 'slot');
});

test('进行中的 UTC 日早晨仍计入当天归档，结束后右界未过中点则排除', () => {
  const entries = [stateOf(X, { author: A }), usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY, 99)] })[0]];
  for (const range of ['today', '6h', '24h']) {
    const result = summarize(entries, { ...WINDOW, range, now: NOW });
    assert.equal(result.mine.input, 99);
    assert.equal(result.granularity, 'slot');
  }
  assert.equal(summarize(entries, WINDOW).mine.input, 99);
  assert.equal(summarize(entries, { ...WINDOW, now: DAY + DAYS }).mine.input, 0);
});

// ——— 本机记账：提供方已记账的访客与插件自报用量，回执只对账 ———

const GUEST = `ed25519:${'e'.repeat(64)}`;
const guestBucket = (start, input, over = {}) => ({ start, person: GUEST, agent: 'label-guide', service: 'coda://openai-responses/11111111-2222-3333-4444-555555555555', asked: 'gpt-5', input, output: 0, cacheRead: 0, cacheWrite: 0, turns: 1, reportedTurns: 1, ...over });
const appBucket = (start, input, person = '', app = 'eggclaw-label') => ({ start, person, agent: '', app, service: 'coda://openai-responses/11111111-2222-3333-4444-555555555555', asked: 'gpt-5', input, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, reportedTurns: 0 });
const SLOT = DAY + 2 * SLOT_MS;
// 消费方签的回执：provider 是提供机来源 ID，一格 [槽起点, input, 0, 0, 0]。
const receiptOf = (author, provider, input, { app = '', slot = SLOT, version = 1, sig = 'aa' } = {}) => ({ author, kind: 'coda/resource-usage', id: `${provider}/2026-11-20`, version, sig, audience: ['public'],
  body: { v: 1, provider, day: '2026-11-20', unit: 'token', items: [{ app, model: { i: 'openai-responses', a: 'gpt-5' }, slots: [[slot, input, 0, 0, 0]] }] } });
const ledgerBoard = (...rest) => summarize([stateOf(X, { author: A, provider: 'x' }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 100)] }), pluginsOf(X, { 'eggclaw-label': '小蛋标注' }), ...rest], WINDOW);
const entryOf = (summary, author) => summary.board.entries.find(entry => entry.author === author);

test('本机记账：访客没签回的 Agent 轮次按本机记账以访客身份上榜（不在好友里也上榜）；机主自己的行与之前一致', () => {
  const before = ledgerBoard();
  const summary = ledgerBoard(...meteredOf(X, { author: A, sourceId: 'x', buckets: [guestBucket(SLOT, 700)] }));
  const guest = entryOf(summary, GUEST);
  assert.equal(guest.totalTokens, 700);
  assert.deepEqual(guest.models[0].agents.map(agent => [agent.agent, agent.totalTokens]), [['label-guide', 700]], '按 Agent 展示');
  assert.equal(guest.apps, undefined, 'Agent 轮次没有应用标签');
  assert.deepEqual(guest.ledger, { meteredTokens: 700, signedTokens: 0, unsignedTokens: 700, mismatch: 0, state: 'unsigned' });
  assert.equal(summary.board.friends, 0, '访客不改好友数');
  assert.deepEqual([entryOf(summary, A).totalTokens, summary.mine.totalTokens], [entryOf(before, A).totalTokens, before.mine.totalTokens], '机主自己的行不变');
});

test('本机记账：插件自报按插件 ID 归属——person 为空记作机主名下的插件后台用量（进「我」与本人行的应用），非空的归该访客', () => {
  const summary = ledgerBoard(...meteredOf(X, { author: A, sourceId: 'x', buckets: [appBucket(SLOT, 300), appBucket(SLOT, 40, GUEST)] }));
  const self = entryOf(summary, A), guest = entryOf(summary, GUEST);
  assert.equal(self.totalTokens, 100 + 300);
  assert.deepEqual(self.apps.map(app => [app.app, app.name, app.totalTokens]), [['eggclaw-label', '小蛋标注', 300]]);
  assert.equal(summary.mine.totalTokens, 100 + 300, '「我」也含机主名下的插件自报');
  assert.deepEqual(summary.mine.apps.map(app => [app.name, app.totalTokens]), [['小蛋标注', 300]]);
  assert.deepEqual(guest.apps.map(app => [app.name, app.totalTokens]), [['小蛋标注', 40]]);
  assert.equal(guest.ledger.state, 'unsigned');
  // 没有好友网关（本机没有作者）：机主名下的插件自报只进「我」，cube 里记在 me 下、应用维度是插件名。
  const anonymous = summarize([stateOf(X, { provider: 'x' }), ...usageOf(X, { author: null, sourceId: 'x', buckets: [bucket(DAY + 1000, 100)] }), pluginsOf(X, { 'eggclaw-label': '小蛋标注' }),
    ...meteredOf(X, { sourceId: 'x', buckets: [appBucket(SLOT, 300)] })], { ...WINDOW, range: 'today' });
  assert.equal(anonymous.mine.totalTokens, 400);
  assert.deepEqual(anonymous.cube.facts.filter(fact => fact.person === 'me').map(fact => [fact.agent, fact.input]).sort(), [['claude', 100], ['小蛋标注', 300]]);
});

test('本机记账：本机提供的用量与同键回执、好友镜像的同一笔不重复计——金额以记账为准，回执只标已签；数不同的标不一致；非本机提供的回执照旧计入', () => {
  const metered = meteredOf(X, { author: A, sourceId: 'x', buckets: [guestBucket(SLOT, 700)] });
  // 同一格的本地回执与好友镜像（同一笔，按作者、kind、id 去重）：已签，不再相加。
  const signed = ledgerBoard(...metered, resourceUsageOf(X, receiptOf(GUEST, 'x', 700)), mirrorOf(X, { ...receiptOf(GUEST, 'x', 700), version: 1 }));
  assert.equal(entryOf(signed, GUEST).totalTokens, 700);
  assert.deepEqual(entryOf(signed, GUEST).ledger, { meteredTokens: 700, signedTokens: 700, unsignedTokens: 0, mismatch: 0, state: 'signed' });
  // 回执数与记账数不同：以记账为准，标不一致。
  const odd = ledgerBoard(...metered, resourceUsageOf(X, receiptOf(GUEST, 'x', 650)));
  assert.equal(entryOf(odd, GUEST).totalTokens, 700);
  assert.deepEqual([entryOf(odd, GUEST).ledger.mismatch, entryOf(odd, GUEST).ledger.state], [1, 'mismatch']);
  // 别的机器（provider 不是本机记账的）的回执照旧计入，按应用列出。
  const elsewhere = ledgerBoard(...metered, mirrorOf(X, { ...receiptOf(GUEST, 'phone', 55, { app: 'eggclaw-label' }) }));
  assert.equal(entryOf(elsewhere, GUEST).totalTokens, 700 + 55);
  assert.deepEqual(entryOf(elsewhere, GUEST).apps.map(app => [app.name, app.totalTokens]), [['小蛋标注', 55]]);
  assert.equal(entryOf(elsewhere, GUEST).ledger.state, 'unsigned', '别处的回执不参与这台的对账');
});

test('本机记账：状态里声明了 provider 的设备，即使这个窗口里没有访客记账行，它的本机回执也只对账不相加；没升级的设备（状态没有 provider、没有记账）回执照旧计入', () => {
  const receipt = resourceUsageOf(X, receiptOf(GUEST, 'prov', 80, { app: 'eggclaw-label' }));
  assert.equal(entryOf(ledgerBoard(receipt), GUEST), undefined, '本机提供的回执不再单独上榜');
  const old = summarize([stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [bucket(DAY + 1000, 100)] }), receipt], WINDOW);
  assert.equal(entryOf(old, GUEST).totalTokens, 80);
});

test('本机记账：服务标识不是 coda:// 引用（decisions、model-router/source@1/…）时，本机记账与回执按同一服务键对账，全额签名的标已签', () => {
  const services = ['decisions', 'model-router/source@1/bec3d897-271d-4c59-a613-cbdf196cccc3'];
  const metered = meteredOf(X, { author: A, sourceId: 'x', buckets: services.map(service => guestBucket(SLOT, 700, { service })) });
  const receipt = { ...receiptOf(GUEST, 'x', 700) };
  receipt.body = { ...receipt.body, items: services.map(i => ({ app: '', model: { i, a: 'gpt-5' }, slots: [[SLOT, 700, 0, 0, 0]] })) };
  const guest = entryOf(ledgerBoard(...metered, resourceUsageOf(X, receipt)), GUEST);
  assert.equal(guest.totalTokens, 1400, '金额仍按本机记账');
  assert.deepEqual(guest.ledger, { meteredTokens: 1400, signedTokens: 1400, unsignedTokens: 0, mismatch: 0, state: 'signed' });
});

test('本机记账：同型号映射只在本机记账里，对账按模型身份（不含 u）比较，映射后的名字不造成不一致；价格与型号归并沿用 costOf 与 modelName', () => {
  const metered = meteredOf(X, { author: A, sourceId: 'x', buckets: [{ ...guestBucket(SLOT, 700), same: 'deepseek-v4.1-flash' }] });
  const summary = summarize([stateOf(X, { author: A, provider: 'x' }), ...metered, resourceUsageOf(X, receiptOf(GUEST, 'x', 700)), pricesOf(X, { 'deepseek-v4.1-flash': [1000, 0, 0, 0] })], { ...WINDOW, prices: mergePrices([{ source: 'litellm', fetchedAt: 1, models: { 'deepseek-v4.1-flash': [1000, 0, 0, 0] } }]) });
  const guest = entryOf(summary, GUEST);
  assert.equal(guest.ledger.state, 'signed');
  assert.deepEqual(guest.models.map(model => [model.model, model.totalTokens]), [['deepseek-v4.1-flash', 700]]);
  assert.ok(Math.abs(guest.cost - 0.7) < 1e-9);
  assert.ok(usedModels(metered.map(entry => entry.spec)).has('deepseek-v4.1-flash'), '价格记录也查本机记账里的型号');
});

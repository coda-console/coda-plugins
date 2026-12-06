// 页面把目录里 token-board/usage@1 的记录合成页面要的两块：纯函数，不碰 Coda 的 Node API；页面和单测都加载它
// （身份展示名取自 WebView 标准库 coda-view://lib/v1/accord.js）。
//
// 记录有三种（spec.record）：
// - usage：一台机器的本机用量（月块日归档的一块，或 48 小时曲线），带作者、sourceId 与弃用的旧来源 ID；
// - state：这台的分享状态、本机作者与好友网关给的好友作者；
// - mirror：好友与自己别的设备的签名记录（kind、id、version、body），各台镜像来的可能是同一条的不同版本；
// - lending：这台和好友之间的借用（lending.mjs），各台各算各的执行记录，页面合起来按时间窗取。
// 「我」是各台 usage 的合计（不分作者）。好友榜每个（作者, sourceId）只算一次：有那台本机用量记录的用本机的，否则取各台镜像里
// （作者, kind, id）版本最大的一条；同一作者下 retired 的旧来源一律不要；窗口的拼法、旧版 coda/token-usage 的取舍都在 aggregateLeaderboard 里。
// 已知边界：好友撤回记录后，还没同步到的那台会让旧数多显示一会儿，不处理。

import { identityTitles } from 'coda-view://lib/v1/accord.js';
import { costOf } from './prices.mjs';
import { summarizeLending } from './lending.mjs';
import { aggregateLeaderboard, DAY_ARCHIVE_KIND, FIELDS, isWithdrawn, sourceOf, Tally, TODAY_CURVE_KIND, trendBuckets, USAGE_RECORD_KIND } from './usage.mjs';

const ALL = 'all';   // 「我」的合计不分作者：聚合时把各台本机用量当同一个作者
const keyOf = (...parts) => JSON.stringify(parts);
// 签名记录的写法；本机用量记录没有版本（同一来源只取本机的，不比版本）。
const asRecord = (spec, author, version) => ({ author, kind: spec.kind, id: spec.id, version, body: spec.body });
// 撤回留下的空记录体：好友撤回了就是没分享。
const withdrawn = spec => !Object.keys(spec.body).length || isWithdrawn(spec.kind, spec.body);

// 金额：价格表 `prices`（mergePrices 的结果）按型号名查价；查不到价的型号金额记 0，它的 Token 记在 unpricedTokens 上，合计只加查得到价的部分。
// 每个型号行连同名下的请求来源、Agent、设备各行都带 `cost`（美元）与 `unpricedTokens`；一个人（或「我」）的合计是各型号行之和。
function withCost(model, prices) {
  const price = Object.hasOwn(prices, model.model) ? prices[model.model] : null;
  const row = one => ({ ...one, cost: price ? costOf(one, price) : 0, unpricedTokens: price ? 0 : one.totalTokens });
  return { ...row(model), items: model.items.map(row), agents: model.agents.map(row), ...(model.machines && { machines: model.machines.map(row) }) };
}
function withTotals(entry, prices) {
  const models = entry.models.map(model => withCost(model, prices));
  return { ...entry, models, cost: models.reduce((sum, model) => sum + model.cost, 0), unpricedTokens: models.reduce((sum, model) => sum + model.unpricedTokens, 0) };
}

function aggregate(records, authors, from, to, bucketOf) {
  return aggregateLeaderboard({
    friends: authors.map(author => ({ author })), from, to, bucketOf,
    dayRecords: records.filter(record => record.kind === DAY_ARCHIVE_KIND), todayRecords: records.filter(record => record.kind === TODAY_CURVE_KIND),
    legacyUsageRecords: records.filter(record => record.kind === USAGE_RECORD_KIND),
  });
}

/**
 * entries：目录里本协议的记录条目 `{ owner, location, local, version, id, spec }`；`[from, to)` 是时间窗。
 * 返回：
 * - `mine`：各台本机用量的合计与分模型（Tally 的结果），`machines` 是有本机用量记录的机器名（条目的 `location`）；
 *   每个型号另带 `machines`：按机器拆开的用量 `{ machine, ...计数, totalTokens }`，每台机器自己的记录单独走一遍聚合（日归档与曲线不双计），只列有用量或回合的机器；
 * - 金额：「我」的合计、榜单每一行、每个型号行，以及型号行名下的 `items`、`agents`、`machines` 各行，都带 `cost`（按 `prices` 折算的美元）与 `unpricedTokens`（查不到价的那部分 Token）；
 *   `prices` 是 `{ 型号名: [input, output, cacheRead, cacheWrite] }`（每百万 Token 美元，见 prices.mjs 的 mergePrices），没有价格时 cost 为 0、所有 Token 都算未计价；排名仍按 Token；
 * - `board`：好友榜 `{ friends, entries, unshared }`：`friends` 是好友（不含自己）的人数；`entries` 是分享了的人（含「我」），已按总 Token 排名，
 *   每项带 `author`、`displayId`（`昵称 #4位尾号`，同昵称且尾号相撞时向左加位）、`self`、`rank`、合计与分模型；`unshared` 是没分享的好友个数；
 * - `trend`：给了 `range`（today、7d、30d，见 usage.mjs 的 trendBuckets）才有，累计 Token 的走势 `{ starts, lines }`：`starts` 是各时间桶的起点，
 *   `lines` 每个榜单行一条 `{ author, self, cumulative }`（按榜单顺序，取这一行作者的 series，所以「我」那行含经镜像收到的同作者别的设备，两个本机身份各有一条）；
 *   榜单没有行时只有一条「我」`{ author: null, self: true, cumulative }`（各台本机用量的合计，和 `mine` 一致）；
 *   `cumulative` 与 `starts` 等长，没有用量的桶沿用上一个值，终点就是对应行的 `totalTokens`（行进榜单的聚合时顺手按桶记的，不另挑记录）；
 * - `states`：各台的状态记录 `{ id, owner, machine, ...spec }`，页面拿它画分享开关与页脚；
 * - `lending`：时间窗里和好友之间的借用（lending.mjs 的 summarizeLending），不改上面任何合计。
 */
export function summarize(entries, { from, to, prices = {}, range }) {
  const trend = range && trendBuckets(range, from, to);
  const states = [], usage = [], mirrors = [], lending = [];
  for (const entry of entries) {
    const record = entry.spec?.record;
    if (record === 'state') states.push(entry);
    else if (record === 'usage') usage.push(entry);
    else if (record === 'mirror') mirrors.push(entry.spec);
    else if (record === 'lending') lending.push(entry.spec.body);
  }

  // 「我」按机器各算一遍（各自的窗口去重与回合归因），再把各台的型号行并成总计：设备明细与型号总计出自同一份结果，Token 与回合完全守恒。
  // 按稳定的设备标识（owner、没有就取来源 ID，再没有取展示名）分组，展示名只是标签，不当分组键；重名的设备在展示名后加设备标识的尾部区分，
  // 标签避开所有不重名设备的原名和已生成的标签：尾号相撞就向左加位，加到整个标识仍相撞再加编号。
  const byDevice = Map.groupBy(usage, entry => entry.owner || entry.spec.sourceId || entry.location), tally = new Tally(trend?.indexOf), perModel = new Map();
  const devices = [...byDevice].map(([device, group]) => ({ id: String(device), group, name: group[0].location }));
  const nameCount = Map.groupBy(devices, device => device.name);
  const taken = new Set(devices.filter(device => nameCount.get(device.name).length === 1).map(device => device.name));
  const machines = devices.map(({ id, group, name }) => {
    if (!name || nameCount.get(name).length === 1) return { machine: name, group };
    const candidates = [...Array.from({ length: Math.max(id.length - 3, 1) }, (_, i) => `${name} · ${id.slice(-(4 + i))}`), ...Array.from({ length: devices.length }, (_, i) => `${name} · ${id} #${i + 2}`)];
    const machine = candidates.find(label => !taken.has(label));
    taken.add(machine);
    return { machine, group };
  });
  for (const { machine, group } of machines) {
    const own = aggregate(group.map(({ spec }) => asRecord(spec, ALL, 0)), [ALL], from, to, trend?.indexOf).entries[0];
    tally.addSeries(own.series);
    for (const model of own.models) {
      tally.addModel(model);
      if (!machine || !(model.totalTokens > 0 || model.turns > 0)) continue;
      if (!perModel.has(model.model)) perModel.set(model.model, []);
      perModel.get(model.model).push({ machine, ...Object.fromEntries(FIELDS.map(field => [field, model[field]])), totalTokens: model.totalTokens });
    }
  }
  const totals = tally.result();
  const byUse = (a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || (a.machine < b.machine ? -1 : a.machine > b.machine ? 1 : 0);
  const mine = withTotals({ machines: machines.map(({ machine }) => machine), ...totals, models: totals.models.map(model => ({ ...model, machines: (perModel.get(model.model) ?? []).sort(byUse) })) }, prices);

  const selves = new Set(states.map(({ spec }) => spec.author).filter(Boolean));
  const authors = [...new Set([...selves, ...states.flatMap(({ spec }) => spec.friends)])];
  const local = new Set(usage.filter(({ spec }) => spec.author).map(({ spec }) => keyOf(spec.author, spec.sourceId)));
  const retired = new Set(usage.filter(({ spec }) => spec.author).flatMap(({ spec }) => spec.legacy.map(id => keyOf(spec.author, id))));
  const latest = new Map();
  for (const spec of mirrors) {
    const key = keyOf(spec.author, spec.kind, spec.id);
    if (!latest.has(key) || spec.version > latest.get(key).version) latest.set(key, spec);
  }
  const records = [
    ...usage.filter(({ spec }) => spec.author).map(({ spec }) => asRecord(spec, spec.author, 0)),
    ...[...latest.values()].filter(spec => {
      const source = keyOf(spec.author, sourceOf(spec.kind, spec.id));
      return !local.has(source) && !retired.has(source) && !withdrawn(spec);
    }).map(spec => asRecord(spec, spec.author, spec.version)),
  ];
  // 展示名按这次榜单里的全部作者一起算：同昵称、末 4 位尾号相同的才向左加位。
  const titles = identityTitles(authors);
  const people = aggregate(records, authors, from, to, trend?.indexOf).entries
    .map(person => ({ ...withTotals(person, prices), self: selves.has(person.author), shared: selves.has(person.author) || person.shared, displayId: titles.get(person.author) ?? '未知' }));
  const ranked = people.filter(person => person.shared).map((person, index) => ({ ...person, rank: index + 1 }));
  const board = { friends: people.filter(person => !person.self).length, entries: ranked, unshared: people.filter(person => !person.shared).length };

  const cumulative = series => { let sum = 0; return trend.starts.map((_, bucket) => (sum += series.get(bucket) ?? 0)); };
  const lines = trend && (ranked.length ? ranked.map(person => ({ author: person.author, self: person.self, cumulative: cumulative(person.series) })) : [{ author: null, self: true, cumulative: cumulative(mine.series) }]);

  return { mine, board, lending: summarizeLending(lending, { from, to, prices }), ...(trend && { trend: { starts: trend.starts, lines } }), states: states.map(({ id, owner, location, spec }) => ({ id, owner, machine: location, ...spec })) };
}

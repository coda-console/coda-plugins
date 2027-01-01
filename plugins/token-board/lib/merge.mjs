// 页面把目录里 token-board/usage@1 的记录合成页面要的两块：纯函数，不碰 Coda 的 Node API；页面和单测都加载它
// （身份展示名取自 WebView 标准库 coda-view://lib/v1/accord.js）。
//
// 记录有三种（spec.record）：
// - usage：一台机器的本机用量（月块日归档的一块，或 48 小时曲线），带作者、sourceId 与弃用的旧来源 ID；
// - state：这台的同步状态、本机作者与好友网关给的好友作者；
// - mirror：好友与自己别的设备的签名记录（kind、id、version、body），各台镜像来的可能是同一条的不同版本；
// - lending：这台和好友之间的借用（lending.mjs），各台各算各的执行记录，页面合起来按时间窗取；
// - metered：一台提供机自己记账的、不在 usage 里的用量（访客的 Agent 轮次与插件自报），只在目录里，见 summarize 的说明；
// - friend-use：好友用了一台分享出去的模型服务，只在目录里，单列成 `friendUse`，不进别的任何数。
// 「我」是各台 usage 的合计（不分作者）。好友榜每个（作者, sourceId）只算一次：有那台本机用量记录的用本机的，否则取各台镜像里
// （作者, kind, id）版本最大的一条；同一作者下 retired 的旧来源一律不要；窗口的拼法在 aggregateLeaderboard 里。
// 已知边界：好友撤回记录后，还没同步到的那台会让旧数多显示一会儿，不处理。

import { identityTitles } from 'coda-view://lib/v1/accord.js';
import { HOUR_MS } from './time-window.mjs';
import { costOf } from './prices.mjs';
import { summarizeLending } from './lending.mjs';
import { sourceKey } from './live-source.mjs';
import { aggregateLeaderboard, compareEntries, DAY_ARCHIVE_KIND, FIELDS, isWithdrawn, LENDING_SYNC_KIND, lendingModels, liveReceipts, modelName, once, readArchiveRecord, readMeteredRecord, readTodayRecord, readLendingRecord, RESOURCE_USAGE_KIND, serviceKey, sourceOf, Tally, TODAY_CURVE_KIND, trendBuckets, unreported } from './usage.mjs';

/** 应用 ID `coda`（不是插件）的名字：走模型服务、没带 Coda 给的 Key 的调用，后端记在机主名下。 */
export const UNSIGNED = '未署名';
const ALL = 'all';   // 「我」的合计不分作者：聚合时把各台本机用量当同一个作者
const keyOf = (...parts) => JSON.stringify(parts);
// 签名记录的写法；本机用量记录没有版本（同一来源只取本机的，不比版本）。
const asRecord = (spec, author, version) => ({ author, kind: spec.kind, id: spec.id, version, body: spec.body });
// 撤回留下的空记录体：好友撤回了就是没分享。
const withdrawn = once(spec => !Object.keys(spec.body).length || isWithdrawn(spec.kind, spec.body));
// 一台设备的稳定标识：目录条目的持有方，没有取来源 ID，再没有取展示名。
const deviceOf = entry => entry.owner || entry.spec.sourceId || entry.location;
const tokensOf = row => row.input + row.output + row.cacheRead + row.cacheWrite;
// 页面「请求来源」按它和接口种类分行。
const askedOf = row => row.asked ?? row.model ?? row.served ?? null;
// 对账格：同一提供方、同一人、同一模型身份（不含本机的同型号映射，回执里没有它；服务键两边都过 serviceKey）、同一 30 分钟槽。
const cellOf = (provider, person, row) => keyOf(provider, person, serviceKey(row.api), row.asked ?? null, row.served ?? null, row.model ?? null, row.start);
// 每个按应用分的汇总并成一份（多台设备的同一应用相加）。
function mergeApps(lists) {
  const byApp = new Map();
  for (const app of lists.flat()) {
    if (!byApp.has(app.app)) byApp.set(app.app, new Tally());
    for (const model of app.models) byApp.get(app.app).addModel(model);
  }
  return [...byApp].map(([app, tally]) => ({ app, ...tally.result() })).sort((a, b) => b.totalTokens - a.totalTokens || (a.app < b.app ? -1 : a.app > b.app ? 1 : 0));
}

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

// 好友发来的借入：一位好友的 coda/token-lending 各行里的借入（角色 0，旧版还发的借出与经手转借行忽略），只算 [from, to) 里的整点，按型号合计；
// 一行 `{ start, role, model, input, output, cacheRead, cacheWrite, turns, detail, peers? }`：
// `detail` 是这一行的直接对端明细状态（full、legacy、budget、unresolved、invalid），`peers` 是有明细时这一行按已确认的直接对端拆开的计数；
// 新版发布方逐行记了没确认出对端的计数时，这一行是 unresolved：已确认的 `peers` 照留，另带 `unresolved`（这一行里没归属的计数），同块别的行不受波及。
const COUNTS = ['input', 'output', 'cacheRead', 'cacheWrite'];
// 一个型号窗口内命中的各行明细状态合成一个：都是 full 才是 full；有不是 full 的，取最要紧的降级原因（invalid > budget > legacy > unresolved），
// 只有 legacy 降级、又有 full 的行时叫 partial（新旧块混用：保留已知对端，其余版本较旧）。
// unresolved 排在最后：它只说有一部分没确认出对端（逐行记下的计数另走 `unresolved`），不能盖住别的块的降级原因；带着已确认对端的 unresolved 行也算已知对端（同 full）。
const DETAIL_RANK = { unresolved: 1, legacy: 2, budget: 3, invalid: 4 };
function peerDetailOf(details) {
  const worst = [...details].filter(detail => detail !== 'full').sort((a, b) => DETAIL_RANK[b] - DETAIL_RANK[a])[0];
  return !worst ? 'full' : worst === 'legacy' && details.has('full') ? 'partial' : worst;
}
const zeroCounts = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 });
// 金额与总 Token：查不到价的型号金额记 0，Token 记在 unpricedTokens 上。
const priced = (cell, price) => { const totalTokens = cell.input + cell.output + cell.cacheRead + cell.cacheWrite; return { totalTokens, cost: price ? costOf(cell, price) : 0, unpricedTokens: price ? 0 : totalTokens }; };
// 每个型号另带 `peers`（按总 Token、回合、公钥排序的直接对端分项 `{ peer, ...计数, totalTokens, cost, unpricedTokens }`）与 `peerDetail`（窗口内命中的行的明细覆盖状态）；
// 窗口内命中的行里有逐行记下的未归属计数时，再带 `unresolved`（`{ ...计数, totalTokens, cost, unpricedTokens }`，已确认的 `peers` 照列）。
function borrowedOf(blocks, { from, to, prices }) {
  const cells = new Map();
  for (const row of blocks.flatMap(block => block.rows)) {
    if (row.role !== 0 || row.start + HOUR_MS <= from || row.start >= to) continue;
    const cell = cells.get(row.model) ?? { model: row.model, ...zeroCounts(), peers: new Map(), unresolved: zeroCounts(), details: new Set() };
    for (const field of [...COUNTS, 'turns']) { cell[field] += row[field]; cell.unresolved[field] += row.unresolved?.[field] ?? 0; }
    cell.details.add(row.detail);
    if (row.detail === 'unresolved' && row.peers?.length) cell.details.add('full');
    for (const one of row.peers ?? []) {
      const target = cell.peers.get(one.peer) ?? zeroCounts();
      for (const field of [...COUNTS, 'turns']) target[field] += one[field];
      cell.peers.set(one.peer, target);
    }
    cells.set(row.model, cell);
  }
  const models = [...cells.values()].map(({ peers, unresolved, details, ...cell }) => {
    const price = Object.hasOwn(prices, cell.model) ? prices[cell.model] : null;
    return { ...cell, ...priced(cell, price), peerDetail: peerDetailOf(details), ...([...COUNTS, 'turns'].some(field => unresolved[field] > 0) && { unresolved: { ...unresolved, ...priced(unresolved, price) } }),
      peers: [...peers].map(([peer, one]) => ({ peer, ...one, ...priced(one, price) })).sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || (a.peer < b.peer ? -1 : 1)) };
  }).sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || (a.model < b.model ? -1 : 1));
  return { models, incomplete: blocks.some(block => block.incomplete) };
}

function directoryCoverage(records) {
  let earliestDayStart = null, earliestCurveStart = null, latestCurveEnd = null;
  for (const record of records) {
    if (record.kind === DAY_ARCHIVE_KIND) {
      for (const day of readArchiveRecord(record)?.days ?? []) {
        if (day.rows.length && (earliestDayStart === null || day.start < earliestDayStart)) earliestDayStart = day.start;
      }
    } else if (record.kind === TODAY_CURVE_KIND) {
      const curve = readTodayRecord(record);
      if (!curve) continue;
      if (earliestCurveStart === null || curve.windowStart < earliestCurveStart) earliestCurveStart = curve.windowStart;
      if (latestCurveEnd === null || curve.windowEnd > latestCurveEnd) latestCurveEnd = curve.windowEnd;
    }
  }
  return { earliestDayStart, earliestCurveStart, latestCurveEnd };
}

function aggregate(records, authors, { from, to, now, bucketOf }, receipts = [], onUsage) {
  return aggregateLeaderboard({
    friends: authors.map(author => ({ author })), from, to, now, bucketOf, receipts, onUsage,
    dayRecords: records.filter(record => record.kind === DAY_ARCHIVE_KIND), todayRecords: records.filter(record => record.kind === TODAY_CURVE_KIND),
  });
}

// 实时的记录体算到此刻为止：钟过了半点、新窗口的那一份还没到，也不当它没更新到现在。
const upTo = (body, now) => ({ ...body, windowEnd: Math.max(body.windowEnd, (Math.floor(now / body.slotMs) + 1) * body.slotMs) });
const LEFT_MS = 10 * 60_000;   // 断开这么久以后不再用实时的那份
// 目录里的这条（写于 `written`）追上断开后手里的记录体 `body` 没有：目录只记已入账的，写得不比 `seen` 早、手里的每一格它都不少才算；撤回立刻算数。
// 一格是一个槽、Agent、型号名、请求来源的一项计数：只比总数，别处多出来的会盖住还没入账的那点。两份里整份挑一份，不逐格拼：同一笔换了槽或写法会算两遍。
// 只比两边都有的时段：窗口滑过一格，目录里会少掉最老的那格。
function caughtUp(spec, written, body, seen) {
  if (written < seen) return false;
  if (withdrawn(spec)) return true;
  const listed = readTodayRecord(spec), kept = readTodayRecord({ id: spec.id, body });
  if (!listed || !kept) return false;
  const from = Math.max(listed.windowStart, kept.windowStart), over = new Map();   // 格 → 手里比目录多出的
  for (const [sign, { slots }] of [[1, kept], [-1, listed]]) for (const { start, rows } of slots) if (start >= from) for (const row of rows) for (const field of FIELDS) {
    const cell = keyOf(start, row.agent, modelName(row), row.api, askedOf(row), field);
    over.set(cell, (over.get(cell) ?? 0) + sign * row[field]);
  }
  return [...over.values()].every(extra => extra <= 0);
}
/**
 * 实时的来源（view/live.mjs 的 `sources`）换进目录条目：同一台的 48 小时曲线换成手里这份，算到此刻。目录里那条指写下时刻最晚的一份，页面用的就是它。
 * 版本：还接着的是此刻，另带 `running`（`{ 型号名: 几个在跑 }`）；断开了的是 `seen` 与目录那条写下时刻中较晚的。
 * 断开了的，目录那条追上了（caughtUp）就把它的记录体和写下时刻收进手里（改 `live`）；它撤回了，或断开（`at`）超过 10 分钟，从 `live` 删掉、用目录的。
 * 自己的机器按来源 ID 认，目录里没有记录就不算；好友的按（作者, 来源 ID）认，目录里没有就加上。
 */
export function withLive(entries, live, now) {
  if (!live.size) return entries;
  const idOf = ({ record, kind, sourceId, author, id }) => (kind !== TODAY_CURVE_KIND ? null : record === 'usage' ? sourceId : record === 'mirror' ? sourceKey({ author, sourceId: id }) : null);
  const listed = Map.groupBy(entries.filter(({ spec }) => spec && idOf(spec)), ({ spec }) => idOf(spec)), swapped = new Map(), added = [];
  for (const [key, one] of live) {
    const { source: { own, author, sourceId, running }, at } = one;
    const held = listed.get(own ? sourceId : key) ?? [], writtenAt = entry => Number(own ? entry.version : entry.spec.version);
    const latest = held.toSorted((a, b) => writtenAt(b) - writtenAt(a))[0];
    if (at !== null) {
      const caught = latest && latest.spec.body !== one.source.body && caughtUp(latest.spec, writtenAt(latest), one.source.body, one.seen);
      if (now - at > LEFT_MS || (caught && withdrawn(latest.spec))) { live.delete(key); continue; }
      if (caught) Object.assign(one, { source: { ...one.source, body: latest.spec.body }, seen: writtenAt(latest) });
    }
    if (own && !latest) continue;
    const version = at === null ? now : Math.max(one.seen, latest ? writtenAt(latest) : 0);
    const spec = own ? latest.spec : { record: 'mirror', author, kind: TODAY_CURVE_KIND, id: sourceId, version };
    const entry = { ...latest, version, spec: { ...spec, body: upTo(one.source.body, now) }, ...(at === null && { running }) };
    for (const other of held) swapped.set(other, null);
    if (latest) swapped.set(latest, entry); else added.push(entry);
  }
  return [...entries.flatMap(entry => { const swap = swapped.get(entry); return swap === undefined ? [entry] : swap ? [swap] : []; }), ...added];
}

/**
 * entries：目录里本协议的记录条目 `{ owner, location, local, version, id, spec }`；`[from, to)` 是时间窗。
 * 返回：
 * - `mine`：各台本机用量的合计与分模型（Tally 的结果），`machines` 是有本机用量记录的机器名（条目的 `location`）；
 *   每个型号另带 `machines`：按机器拆开的用量 `{ machine, ...计数, totalTokens }`，每台机器自己的记录单独走一遍聚合（日归档与曲线不双计），只列有用量或回合的机器；
 * - 金额：「我」的合计、榜单每一行、每个型号行，以及型号行名下的 `items`、`agents`、`machines` 各行，都带 `cost`（按 `prices` 折算的美元）与 `unpricedTokens`（查不到价的那部分 Token）；
 *   `prices` 是 `{ 型号名: [input, output, cacheRead, cacheWrite] }`（每百万 Token 美元，见 prices.mjs 的 mergePrices），没有价格时 cost 为 0、所有 Token 都算未计价；排名仍按 Token；
 * - `board`：好友榜 `{ friends, entries, unshared }`：`friends` 是好友（不含自己）的人数；`entries` 是分享了的人（含「我」），已按总 Token 排名，
 *   每项带 `author`、`displayId`（`昵称 #4位尾号`，同昵称且尾号相撞时向左加位）、`self`、`rank`、合计与分模型；`self` 项另带 `allLocal`（参与榜单的记录里没有仅镜像的远端设备时为 true）；`unshared` 是没分享的好友个数；
 * - `trend`：给了 `range`（预设或绝对窗单位）才有，累计 Token 的走势 `{ starts, lines }`：`starts` 是各时间桶的起点，
 *   `lines` 每个榜单行一条 `{ author, self, cumulative }`（按榜单顺序，取这一行作者的 series，所以「我」那行含经镜像收到的同作者别的设备，两个本机身份各有一条）；
 *   榜单没有行时只有一条「我」`{ author: null, self: true, cumulative }`（各台本机用量的合计，和 `mine` 一致）；没有好友网关、榜上没有本人的行（只有签认访客）而 `mine` 有用量时，
 *   这条「我」排在最前、再叠上榜单各行的线，访客上榜不会让机主自己的曲线消失；
 *   `cumulative` 与 `starts` 等长，没有用量的桶沿用上一个值，终点就是对应行的 `totalTokens`（行进榜单的聚合时顺手按桶记的，不另挑记录）；
 * - 消费方根签的通用资源消耗记录（`coda/resource-usage`，来自提供机本地回执与好友镜像，按 (作者, kind, id) 去重）：签名人进消耗榜候选（不在好友里也上榜，不改 `board.friends` 与 `board.unshared`；
 *   持有回执只让人上榜（`hasReceipts`），不算开了设备用量分享（`shared`）：关了分享、只签了访客回执的好友照样计在 `unshared` 里），
 *   槽位并入时间窗合计、金额与趋势；榜单每项另带 `apps`（有应用标签或回执时才有）：按 `app` 汇总 `{ app, name, ...合计与分模型 }`，`name` 取插件记录里的显示名、没有就是 `app` 本身，空串 `app` 是普通会话；
 * - `states`：各台的状态记录 `{ id, owner, machine, ...spec }`，页面拿它画页脚；
 * - `lending`：时间窗里和好友之间的借用（lending.mjs 的 summarizeLending），不改上面任何合计。
 * - 本机记账（`metered` 记录，readMeteredRecord）：各台提供机按自己的账本计入访客的 Agent 轮次与插件自报用量，**回不回签都算**。访客（`person`）按身份上榜（同回执作者，不改好友数），
 *   `person` 为 null 的是机主名下的插件自报：并进「我」（`mine`，另带 `apps`）与记录作者（写它时的本机作者）的榜单行，按插件 ID 列进 `apps`。
 *   **本机提供**的判定：回执的 `provider`（提供机来源 ID）等于目录里某条本机记账的 `provider` 或某台状态记录声明的 `provider`（本机记账已生效，没有访客也算），
 *   或这条回执是某台本机记账已生效的设备从自己的提供机（`coda/usage@1` 的 `receipts`）读来的；
 *   这样的回执（本地的与好友镜像来的同一笔）金额一律不再相加，只用来对账：每位访客带 `ledger` `{ meteredTokens, signedTokens, unsignedTokens, mismatch, state }`
 *   （已记账、已签、没有回执的格子的已记账 Token、回执数与记账数不同的格子数；`state` 是 signed、unsigned、partial 或 mismatch）。别的提供方的回执照旧计入。
 * - `friendUse`：时间窗里好友用了我分享的模型服务（`friend-use` 记录），各台合起来一位好友一项 `{ author, ...合计与分模型, cost, unpricedTokens }`，按 Token 从大到小；
 *   不在好友里的也在，不进上面、下面的任何合计、榜单、曲线与 cube。
 * - `titles`：榜上的作者、签认回执作者、用了我模型的好友、本机借用里的好友与好友借入的直接对端一起消歧一次的展示名 `Map<公钥, '昵称 #尾号'>`（第三方对端只在这里有名字，不进榜单）；`selves` 是这台各机身份（状态记录的作者）的集合，直接对端命中它就是「我」。
 * - `borrowed`：好友分享的借入 `Map<作者, { models, incomplete }>`，数据来自镜像的 `coda/token-lending` v1，给消耗榜点开好友的型号时用，不改上面任何合计。
 *   每个型号行带计数、`cost`、`unpricedTokens`、`peers`（直接对端分项 `{ peer, ...计数, totalTokens, cost, unpricedTokens }`，按 Token、回合、公钥排序）与 `peerDetail`（窗口内命中的行的对端明细覆盖：full、partial、legacy、budget、unresolved、invalid）；
 *   有逐行记下的没确认出对端的计数时再带 `unresolved`（`{ ...计数, totalTokens, cost, unpricedTokens }`），已确认的 `peers` 照列、不被它波及；
 *   基础行与它的对端明细出自同一块：换拆法时按（作者, 来源, UTC 日）择新块只取胜出的那块的行，绝不跨块拼接。
 * - `cube.running`：接着实时的各台 `{ person, machine, models: { 型号名: 几个在跑 } }`（条目的 `running`，见 withLive），没有实时的不在里面。
 * - 榜上每个人另有数据最后更新的时刻（`cube.members` 的 `updatedAt`，本机各台在 `cube.updatedAt`）：算进 TA 的用量记录（日归档、曲线、回执、本机记账）里版本最大的那条，版本就是写下它的毫秒时刻；不晚于 `now`。
 */
export function summarize(entries, { from, to, prices = {}, range, now = to - 1 }) {
  const states = [], usage = [], mirrors = [], lending = [], lendingMirrors = [], receiptRecords = [], localReceipts = [], meteredEntries = [], friendUses = new Map(), pluginNames = new Map();
  for (const entry of entries) {
    const record = entry.spec?.record;
    if (record === 'state') states.push(entry);
    else if (record === 'usage') { if (entry.spec.kind !== LENDING_SYNC_KIND) usage.push(entry); }   // 这台发给好友的借入汇总，自己的页面不看
    else if (record === 'mirror' && entry.spec.kind === LENDING_SYNC_KIND) lendingMirrors.push(entry.spec);
    else if (record === 'mirror' && [DAY_ARCHIVE_KIND, TODAY_CURVE_KIND].includes(entry.spec.kind)) mirrors.push(entry.spec);
    else if (record === 'resource-usage' || (record === 'mirror' && entry.spec.kind === RESOURCE_USAGE_KIND)) { receiptRecords.push(entry.spec); if (record === 'resource-usage') localReceipts.push(entry); }
    else if (record === 'metered') meteredEntries.push(entry);
    else if (record === 'friend-use') { const read = readMeteredRecord(entry.spec); if (read?.person) friendUses.set(keyOf(read.provider, read.day, read.person), read); }
    else if (record === 'plugins') { for (const [id, name] of Object.entries(entry.spec.names ?? {})) if (typeof name === 'string' && name) pluginNames.set(id, name); }
    else if (record === 'lending') lending.push(entry.spec.body);
  }
  const appName = app => (app === 'coda' ? UNSIGNED : pluginNames.get(app) ?? app);

  const local = new Set(usage.filter(({ spec }) => spec.author).map(({ spec }) => keyOf(spec.author, spec.sourceId)));
  const retired = new Set(usage.filter(({ spec }) => spec.author).flatMap(({ spec }) => spec.legacy.map(id => keyOf(spec.author, id))));
  const latest = new Map();
  for (const spec of mirrors) {
    const key = keyOf(spec.author, spec.kind, spec.id);
    if (!latest.has(key) || spec.version > latest.get(key).version) latest.set(key, spec);
  }
  const remote = [...latest.values()].filter(spec => {
    const source = keyOf(spec.author, sourceOf(spec.kind, spec.id));
    return !local.has(source) && !retired.has(source) && !withdrawn(spec);
  });

  // 本机记账：同一（提供方, 日, 人）只取一条。
  const ledgers = new Map();
  for (const entry of meteredEntries) { const read = readMeteredRecord(entry.spec); if (read) ledgers.set(keyOf(read.provider, read.day, read.person), { entry, read }); }
  // 本机记账生效的设备（有记账记录，或状态里声明了 provider：没有访客的那台也算），与它们作为提供方的来源 ID。
  const declared = states.filter(({ spec }) => typeof spec.provider === 'string' && spec.provider);
  const meteredDevices = new Set([...[...ledgers.values()].map(({ entry }) => deviceOf(entry)), ...declared.map(deviceOf)]);
  const ledgered = new Set([...[...ledgers.values()].map(({ read }) => read.provider), ...declared.map(({ spec }) => spec.provider),
    ...localReceipts.filter(entry => meteredDevices.has(deviceOf(entry)) && typeof entry.spec.body?.provider === 'string').map(entry => entry.spec.body.provider)]);
  const ownLedger = Map.groupBy([...ledgers.values()].filter(({ read }) => read.person === null), ({ entry }) => String(deviceOf(entry)));

  const coverage = directoryCoverage([...usage.map(entry => entry.spec), ...remote]);
  const { earliestDayStart, earliestCurveStart } = coverage;
  const short = to - from <= 48 * HOUR_MS;
  const dayOnly = short && !['today', '6h', '24h'].includes(range) && earliestDayStart !== null
    && (earliestCurveStart === null ? earliestDayStart < to : earliestDayStart < earliestCurveStart && to <= earliestCurveStart);
  const granularity = short && !dayOnly ? 'slot' : 'day';
  const trend = range && trendBuckets({ granularity }, from, to);
  const window = { from, to, now, bucketOf: trend?.indexOf };

  // 「我」按机器各算一遍（各自的窗口去重与回合归因），再把各台的型号行并成总计：设备明细与型号总计出自同一份结果，Token 与回合完全守恒。
  // 按稳定的设备标识（owner、没有就取来源 ID，再没有取展示名）分组，展示名只是标签，不当分组键；重名的设备在展示名后加设备标识的尾部区分，
  // 标签避开所有不重名设备的原名和已生成的标签：尾号相撞就向左加位，加到整个标识仍相撞再加编号。
  const byDevice = Map.groupBy(usage, deviceOf), tally = new Tally(trend?.indexOf), perModel = new Map(), mineApps = [];
  const devices = [...byDevice].map(([device, group]) => ({ id: String(device), group, name: group[0].location }));
  const nameCount = Map.groupBy(devices, device => device.name);
  const taken = new Set(devices.filter(device => nameCount.get(device.name).length === 1).map(device => device.name));
  const machines = devices.map(({ id, group, name }) => {
    if (!name || nameCount.get(name).length === 1) return { id, machine: name, group };
    const candidates = [...Array.from({ length: Math.max(id.length - 3, 1) }, (_, i) => `${name} · ${id.slice(-(4 + i))}`), ...Array.from({ length: devices.length }, (_, i) => `${name} · ${id} #${i + 2}`)];
    const machine = candidates.find(label => !taken.has(label));
    taken.add(machine);
    return { id, machine, group };
  });
  // 目录适配层。只有本机 usage 可以关联设备，镜像来源号和回执提供方不进入事实表。
  const selves = new Set(states.map(({ spec }) => spec.author).filter(Boolean));
  const devicesBySource = new Map(), facts = [];
  function collect(person, machine, row, app) {
    const { input, output, cacheRead, cacheWrite, turns, reportedTurns } = row;
    if (!(input || output || cacheRead || cacheWrite || turns)) return;
    const model = modelName(row);
    if (model === 'unknown' && !(input || output || cacheRead || cacheWrite || unreported(row))) return;
    facts.push({ person, model, machine, agent: app === undefined ? row.agent ?? '' : app && appName(app),
      bucket: trend.indexOf(row.start), input, output, cacheRead, cacheWrite, turns, reportedTurns,
      asked: askedOf(row), api: row.api ?? null });
  }
  for (const { id, machine, group } of machines) {
    for (const { spec } of group) if (selves.has(spec.author)) devicesBySource.set(keyOf(spec.author, spec.sourceId), id);
    const fallback = trend && !selves.size ? (_, source, row, app) => collect('me', id, row, app) : undefined;
    // 这台机主名下的插件自报（本机记账里 person 为 null 的）一起算进「我」。
    const own = aggregate(group.map(({ spec }) => asRecord(spec, ALL, 0)), [ALL], window, (ownLedger.get(id) ?? []).map(({ read }) => ({ author: ALL, read })), fallback).entries[0];
    tally.addSeries(own.series);
    if (own.apps) mineApps.push(own.apps);
    for (const model of own.models) {
      tally.addModel(model);
      if (!machine || !(model.totalTokens > 0 || model.turns > 0)) continue;
      if (!perModel.has(model.model)) perModel.set(model.model, []);
      perModel.get(model.model).push({ machine, ...Object.fromEntries(FIELDS.map(field => [field, model[field]])), totalTokens: model.totalTokens });
    }
  }
  const totals = tally.result();
  const byUse = (a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || (a.machine < b.machine ? -1 : a.machine > b.machine ? 1 : 0);
  const apps = mergeApps(mineApps).map(app => ({ ...withTotals(app, prices), name: appName(app.app) }));
  const mine = withTotals({ machines: machines.map(({ machine }) => machine), ...totals, models: totals.models.map(model => ({ ...model, machines: (perModel.get(model.model) ?? []).sort(byUse) })) }, prices);
  if (apps.length) mine.apps = apps;

  const authors = [...new Set([...selves, ...states.flatMap(({ spec }) => spec.friends)])];
  const records = [...usage.filter(({ spec }) => spec.author).map(({ spec }) => asRecord(spec, spec.author, 0)), ...remote.map(spec => asRecord(spec, spec.author, spec.version))];
  // 好友的借入：撤回的不要，同一（作者, kind, id）取版本最大的一条。
  const newest = new Map();
  for (const spec of lendingMirrors) {
    const key = keyOf(spec.author, spec.kind, spec.id);
    if (!newest.has(key) || spec.version > newest.get(key).version) newest.set(key, spec);
  }
  const blocks = [...newest.values()].filter(spec => !selves.has(spec.author) && !withdrawn(spec)).flatMap(spec => {
    const read = readLendingRecord(spec);
    return read ? [{ ...read, author: spec.author, version: spec.version, id: spec.id }] : [];
  });
  // 换拆法（整月 ↔ 半月 ↔ 周）时新旧块可能同时被读到：同一（作者, 来源, UTC 日）只采用覆盖它的版本最大的那块里的，同版本取覆盖更窄的（更细的）、再取 id 小的。
  const cover = (one, day) => keyOf(one.author, one.sourceId, one.month, day);
  const outranks = (a, b) => (a.version !== b.version ? a.version > b.version : a.last - a.first !== b.last - b.first ? a.last - a.first < b.last - b.first : a.id < b.id);
  const owner = new Map();
  for (const one of blocks) for (let day = one.first; day <= one.last; day++) if (!owner.has(cover(one, day)) || outranks(one, owner.get(cover(one, day)))) owner.set(cover(one, day), one);
  const owned = new Map(blocks.map(one => [one, new Set()]));
  for (const [key, one] of owner) owned.get(one).add(JSON.parse(key)[3]);
  const borrowed = new Map([...Map.groupBy(blocks, one => one.author)].map(([author, own]) => [author, borrowedOf(own.map(one => ({
    rows: one.rows.filter(row => owned.get(one).has(new Date(row.start).getUTCDate())),
    incomplete: one.incomplete && owned.get(one).size > 0,
  })), { from, to, prices })]));
  // 消费方签的资源消耗记录（提供机本地回执与好友镜像按 (作者, kind, id) 去重）：签名人上榜，即使不在好友里；不改好友数与未分享数。
  // 本机提供的回执（provider 有本机记账）金额以记账为准，不再相加，只对账；别的提供方的照旧计入。
  const signedReceipts = liveReceipts(receiptRecords), friendSet = new Set(authors);
  const receipts = signedReceipts.filter(receipt => !ledgered.has(receipt.read.sourceId));
  // 本机记账按回执的样子交给聚合：访客按身份；机主名下的插件自报归写它时的本机作者（没有作者的只进上面的「我」），带上来源 ID 认设备。
  const metered = [...ledgers.values()].flatMap(({ entry, read }) => {
    const author = read.person ?? entry.spec.author;
    return author ? [{ author, read, version: Number(entry.version), source: read.person === null ? entry.spec.sourceId : null }] : [];
  });
  const receiptAuthors = [...new Set([...receipts, ...metered].map(receipt => receipt.author))].filter(author => !friendSet.has(author));
  // 对账：时间窗里每位访客按格比本机记账与本机提供的回执。
  const cells = new Map(), cell = key => cells.get(key) ?? cells.set(key, { metered: 0, signed: 0 }).get(key);
  const inWindow = row => row.start >= from && row.start < to;
  for (const { read } of ledgers.values()) if (read.person !== null) for (const row of read.items.flatMap(item => item.rows)) if (inWindow(row)) cell(cellOf(read.provider, read.person, row)).metered += tokensOf(row);
  for (const { author, read } of signedReceipts) if (ledgered.has(read.sourceId)) for (const row of read.items.flatMap(item => item.rows)) if (inWindow(row)) cell(cellOf(read.sourceId, author, row)).signed += tokensOf(row);
  const ledgerOf = new Map();
  for (const [key, one] of cells) {
    const person = JSON.parse(key)[1], ledger = ledgerOf.get(person) ?? ledgerOf.set(person, { meteredTokens: 0, signedTokens: 0, unsignedTokens: 0, mismatch: 0 }).get(person);
    ledger.meteredTokens += one.metered; ledger.signedTokens += one.signed;
    if (!one.signed) ledger.unsignedTokens += one.metered;
    else if (one.signed !== one.metered) ledger.mismatch += 1;
  }
  for (const ledger of ledgerOf.values()) ledger.state = ledger.mismatch ? 'mismatch' : !ledger.signedTokens ? 'unsigned' : ledger.unsignedTokens ? 'partial' : 'signed';
  const usedBy = new Map();
  for (const { person, items } of friendUses.values()) for (const row of items.flatMap(item => item.rows)) if (inWindow(row)) (usedBy.get(person) ?? usedBy.set(person, new Tally()).get(person)).add(row);
  const friendUse = [...usedBy].map(([author, one]) => ({ author, ...withTotals(one.result(), prices) })).filter(one => one.totalTokens > 0).sort(compareEntries);
  // 展示名按这次的全部身份一起算一次：同昵称、末 4 位尾号相同的才向左加位。除了榜上的作者与签认回执的作者，
  // 还有用了我模型的好友、本机借用明细里的好友，以及好友借入的直接对端；非好友的第三方对端只在这里解析出「昵称 #尾号」，不进榜单。
  const lendingSummary = summarizeLending(lending, { from, to, prices });
  const lenders = [...lendingSummary.byModel.values()].flat().map(cell => cell.friend).filter(Boolean);
  const peerKeys = [...borrowed.values()].flatMap(({ models }) => models.flatMap(model => model.peers.map(one => one.peer)));
  const titles = identityTitles([...authors, ...receiptAuthors, ...friendUse.map(one => one.author), ...lenders, ...peerKeys]);
  // 每个人、每台机器的用量记录最后更新的时刻。目录条目的版本是字符串。
  const updatedAt = new Map(), note = (key, version) => { if (Number.isFinite(version)) updatedAt.set(key, Math.max(updatedAt.get(key) ?? 0, Math.min(version, now))); };
  for (const entry of usage) for (const key of [deviceOf(entry), entry.spec.author, 'me']) if (key) note(String(key), Number(entry.version));
  for (const one of [...remote, ...receipts, ...metered]) note(one.author, one.version);
  // 本人的消耗是不是全来自本机各台：参与榜单的记录里有仅镜像（本机没有那台的用量记录）的设备就不是，借用明细对不上那部分。
  const mirrored = new Set(remote.map(spec => spec.author));
  const onUsage = trend ? (author, source, row, app) => collect(author, devicesBySource.get(keyOf(author, source)) ?? null, row, app) : undefined;
  const people = aggregate(records, [...authors, ...receiptAuthors], window, [...receipts, ...metered], onUsage).entries
    .map(({ apps, ...person }) => ({ ...withTotals(person, prices), ...(apps && { apps: apps.map(({ series, ...app }) => ({ ...withTotals(app, prices), name: appName(app.app) })) }), self: selves.has(person.author), ...(selves.has(person.author) && { allLocal: !mirrored.has(person.author) }), shared: selves.has(person.author) || person.shared, displayId: titles.get(person.author) ?? '未知', ...(ledgerOf.has(person.author) && { ledger: ledgerOf.get(person.author) }) }));
  const ranked = people.filter(person => person.shared || person.hasReceipts).map((person, index) => ({ ...person, rank: index + 1 }));
  const board = { friends: people.filter(person => !person.self && friendSet.has(person.author)).length, entries: ranked, unshared: people.filter(person => !person.shared && friendSet.has(person.author)).length };

  const cumulative = series => { let sum = 0; return trend.starts.map((_, bucket) => (sum += series.get(bucket) ?? 0)); };
  const mineLine = trend && { author: null, self: true, cumulative: cumulative(mine.series) };
  // 没有本人的行（没有好友网关、只有签认的访客上榜）时，本机合计的线仍在：有用量才叠上，访客上榜不让机主自己的曲线消失。
  const lines = trend && (ranked.length
    ? [...(!ranked.some(person => person.self) && mineLine.cumulative.at(-1) > 0 ? [mineLine] : []), ...ranked.map(person => ({ author: person.author, self: person.self, cumulative: cumulative(person.series) }))]
    : [mineLine]);

  const running = entries.flatMap(entry => {
    if (!entry.running) return [];
    const { record, author } = entry.spec, person = record === 'mirror' || selves.has(author) ? author : selves.size ? null : 'me';
    return person ? [{ person, machine: record === 'mirror' ? null : String(deviceOf(entry)), models: entry.running }] : [];
  });
  const members = new Map(ranked.map(({ author, self, displayId }) => [author, { author, self, label: displayId, updatedAt: updatedAt.get(author) }]));
  if (!selves.size && (mine.totalTokens || mine.turns || running.some(one => one.person === 'me' && Object.keys(one.models).length))) members.set('me', { author: null, self: true, label: '我', updatedAt: updatedAt.get('me') });
  const cube = trend && { starts: trend.starts, end: Math.min(to, now), updatedAt, facts, members, running, prices, machines: new Map(machines.map(({ id, machine }) => [id, machine])) };
  return { coverage, granularity, dayOnly, mine, board, friendUse, borrowed, lending: lendingSummary, titles, selves, ...(trend && { cube, trend: { starts: trend.starts, lines } }), states: states.map(({ id, owner, location, spec }) => ({ id, owner, machine: location, ...spec })) };
}

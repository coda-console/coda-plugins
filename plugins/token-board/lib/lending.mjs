// 和好友之间互相借用 Agent 的用量：纯函数，模块与页面都加载它。
// - 模块（main.mjs）把本机的借用执行记录（coda/usage@1 的 executions）对着好友插件的借用对照（friends/agent-lending@1）
//   汇总成这台的 `lending` 记录（lendingBody）：只要对得上好友的，自己几台机器之间的直连借用对不上，不算；
// - 页面把各台的 `lending` 记录按时间窗合起来（summarizeLending）。
// 计数口径：Coda 的用量桶按会话所在机器记账，借来的轮次已算在借用方（用的人）名下、出借方的榜上不算；这里只是把其中借用的那部分标出来，
// 不改任何人的合计。
import { costOf } from './prices.mjs';
import { DAY_MS, modelName } from './usage.mjs';

export const LENDING_KIND = 'friends/agent-lending@1';
export const LENDING_DAYS = 32;          // 盖住「近 30 天」
export const MAX_LENDING_ROWS = 1000;    // 一条目录记录装得下（每行是一个短数组）
const HOUR_MS = 3_600_000;
const COUNTS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const RAN = new Set(['completed', 'failed', 'cancelled', 'unknown', 'running', 'pending']);
const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);

// 一次执行的用量按型号拆开：有 breakdown 的逐项，没有的整轮算一项；型号名同榜单（modelName），说不出型号的记 unknown。
export function usageItems(usage) {
  if (!usage || typeof usage !== 'object') return [];
  const items = Array.isArray(usage.breakdown) ? usage.breakdown : [usage];
  return items.filter(item => item && typeof item === 'object')
    .map(item => ({ model: modelName(item) ?? 'unknown', ...Object.fromEntries(COUNTS.map(field => [field, count(item[field])])) }));
}

// 借用对照：各台好友插件写的记录合起来。lent 按授权号，borrowed 按出借方运行时 ID；本机写的出借授权带 `here`（额度只由持有授权的这台算）。
export function lendingMap(entries) {
  const lent = new Map(), borrowed = new Map();
  for (const entry of entries ?? []) {
    for (const one of entry?.status?.lent ?? []) if (typeof one?.authorizationId === 'string' && typeof one.friend === 'string') lent.set(one.authorizationId, { ...one, here: entry.local === true });
    for (const one of entry?.status?.borrowed ?? []) if (typeof one?.providerId === 'string' && typeof one.friend === 'string') borrowed.set(one.providerId, one);
  }
  return { lent, borrowed };
}

/**
 * 这台的 `lending` 记录体：`facts` 是本机的借用执行记录，`map` 是 lendingMap 的结果，只算 `since` 之后结束（或开始）的。
 * 先看出借方运行时对得上借入目标的（好友借给我的，`in`），再看授权号对得上出借授权的（我借给好友的，`out`）；都对不上的不算。
 * 按（方向、好友、Agent、型号、整点）合成一行：`[整点, 方向 0 借入 / 1 借出, 好友序号, Agent 序号, 型号序号, input, output, cacheRead, cacheWrite, 回合]`，
 * 好友、Agent 展示名、型号各一张表；超过上限丢最早的，`truncated` 为 true。
 * `quotas`：本机持有的、还在用、定了时间窗额度的出借授权，各自时间窗里开过的轮次（被额度拒掉、没开轮的不算）。
 */
export function lendingBody(facts, map, { now, since = now - LENDING_DAYS * DAY_MS }) {
  const friends = [], titles = [], models = [], index = (list, value) => { let i = list.indexOf(value); if (i < 0) { i = list.length; list.push(value); } return i; };
  const rows = new Map(), used = new Map();
  for (const fact of facts ?? []) {
    if (!fact || !RAN.has(fact.state) || !Number.isFinite(fact.startedAt)) continue;
    const borrowed = map.borrowed.get(fact.providerId), lent = !borrowed && map.lent.get(fact.authorizationId);
    if (lent) used.set(lent.authorizationId, [...used.get(lent.authorizationId) ?? [], fact.startedAt]);
    const mapped = borrowed ?? lent;
    const at = Number.isFinite(fact.endedAt) ? fact.endedAt : fact.startedAt;
    if (!mapped || at < since) continue;
    const head = [Math.floor(at / HOUR_MS) * HOUR_MS, borrowed ? 0 : 1, index(friends, mapped.friend), index(titles, mapped.title || mapped.agent || '')];
    const items = usageItems(fact.usage);
    // 一轮只算一次回合：记在第一个型号上；没报用量的轮次也算回合，型号记 unknown。
    (items.length ? items : [{ model: 'unknown', input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }]).forEach((item, i) => {
      const key = [...head, index(models, item.model)].join('\0');
      const row = rows.get(key) ?? [...head, index(models, item.model), 0, 0, 0, 0, 0];
      COUNTS.forEach((field, j) => { row[5 + j] += item[field]; });
      if (i === 0) row[9] += 1;
      rows.set(key, row);
    });
  }
  const sorted = [...rows.values()].sort((a, b) => b[0] - a[0]);
  const quotas = [...map.lent.values()].filter(one => one.here && one.quota && one.revokedAt === undefined).map(one => ({
    friend: one.friend, title: one.title || one.agent || '', from: one.quota.from, to: one.quota.to, limit: one.quota.limit,
    used: (used.get(one.authorizationId) ?? []).filter(at => at >= one.quota.from && at < one.quota.to).length,
  }));
  return { friends, titles, models, rows: sorted.slice(0, MAX_LENDING_ROWS), quotas, truncated: sorted.length > MAX_LENDING_ROWS };
}

const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0, totalTokens: 0, cost: 0, unpricedTokens: 0 });
function add(target, row, price) {
  const counts = { input: row[5], output: row[6], cacheRead: row[7], cacheWrite: row[8] };
  for (const field of COUNTS) target[field] += counts[field];
  const tokens = row[5] + row[6] + row[7] + row[8];
  target.totalTokens += tokens;
  target.turns += row[9];
  if (price) target.cost += costOf(counts, price); else target.unpricedTokens += tokens;
}

/**
 * 页面用：各台 `lending` 记录体合起来，只算 `[from, to)` 里的整点（时间窗的边界按整点取齐）。返回：
 * - `friends`：好友 → `{ in, out, quotas }`，`in`、`out` 按 Agent 展示名一行 `{ title, models, ...计数, cost, unpricedTokens }`（`models` 是用到的型号名，按用量排）；
 * - `totals`：`{ in, out }` 合计（含好友数 `friends`）；
 * - `byModel`：型号名 → 这个型号下借用的行 `{ dir, friend, title, ...计数 }`，给型号明细的 Agent 一节用；
 * - `truncated`：有哪台的记录因为太多丢了最早的。
 * 没有任何借用时 `friends` 为空、合计为 0。
 */
export function summarizeLending(bodies, { from, to, prices = {} }) {
  const friends = new Map(), byModel = new Map(), totals = { in: { ...zero(), friends: new Set() }, out: { ...zero(), friends: new Set() } };
  let truncated = false;
  const of = friend => { if (!friends.has(friend)) friends.set(friend, { in: new Map(), out: new Map(), quotas: [] }); return friends.get(friend); };
  for (const body of bodies ?? []) {
    if (!body || !Array.isArray(body.rows)) continue;
    truncated ||= body.truncated === true;
    for (const row of body.rows) {
      if (!Array.isArray(row) || row[0] + HOUR_MS <= from || row[0] >= to) continue;
      const dir = row[1] === 0 ? 'in' : 'out', friend = body.friends?.[row[2]], title = body.titles?.[row[3]] ?? '', model = body.models?.[row[4]] ?? 'unknown';
      if (typeof friend !== 'string') continue;
      const price = Object.hasOwn(prices, model) ? prices[model] : null;
      const side = of(friend)[dir];
      if (!side.has(title)) side.set(title, { title, modelTokens: new Map(), ...zero() });
      const line = side.get(title);
      add(line, row, price);
      line.modelTokens.set(model, (line.modelTokens.get(model) ?? 0) + row[5] + row[6] + row[7] + row[8]);
      add(totals[dir], row, price);
      totals[dir].friends.add(friend);
      if (!byModel.has(model)) byModel.set(model, new Map());
      const key = `${dir}\0${friend}\0${title}`, cells = byModel.get(model);
      if (!cells.has(key)) cells.set(key, { dir, friend, title, ...zero() });
      add(cells.get(key), row, price);
    }
    for (const quota of body.quotas ?? []) if (typeof quota?.friend === 'string') of(quota.friend).quotas.push(quota);
  }
  const lines = side => [...side.values()].map(({ modelTokens, ...line }) => ({ ...line, models: [...modelTokens].sort((a, b) => b[1] - a[1]).map(([name]) => name) }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns);
  return {
    friends: new Map([...friends].map(([friend, { in: inn, out, quotas }]) => [friend, { in: lines(inn), out: lines(out), quotas }])),
    totals: { in: { ...totals.in, friends: totals.in.friends.size }, out: { ...totals.out, friends: totals.out.friends.size } },
    byModel: new Map([...byModel].map(([model, cells]) => [model, [...cells.values()].sort((a, b) => b.totalTokens - a.totalTokens)])),
    truncated,
  };
}

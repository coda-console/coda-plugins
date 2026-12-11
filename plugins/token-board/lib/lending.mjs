// 和好友之间互相借用 Agent 的用量：纯函数，模块与页面都加载它。
// - 模块（main.mjs）把本机的借用执行记录（coda/usage@1 的 executions）对着好友插件的借用对照（friends/agent-lending@1）
//   汇总成这台的 `lending` 记录（lendingBody，按大小切成几条 lendingParts）：只要对得上好友的，自己几台机器之间的直连借用对不上，不算；
// - 页面把各台的 `lending` 记录按时间窗合起来（summarizeLending）。
// 一律按授权分开：同一位好友、同一个 Agent 可以有几条授权（各自的展示名与额度），执行记录的 authorizationId 就是授权号。
// 去重边界：dedupe() 只在这台的一次读取里按（providerId, executionId）去重（同一轮被重复报上来只算一次；没有执行号的旧记录各自独立），不跨机器去重；
// 跨机靠唯一归属保证一轮只记一次：出借方只由持有这条出借授权的机器记 originOut（别台同步来的出借授权 `local: false` 不在本机匹配），借入方由会话所在的机器记 finalIn。
// 方向：0 借入（finalIn，乞讨榜）、1 借出（originOut，慈善榜）、2 经手转借（transit，只作明细、不参与主榜排序）；
// 本机当中转节点时同一轮的上下游两段只按经手转借记一次（sidesOf）；
// 另有 `buildLendingSyncBodies` 把同样的汇总去掉授权后按型号写成 `coda/token-lending` 记录（基础行之外附直接对端好友的明细，没确认出对端的部分逐行另记），随好友网关发给好友（拼成三榜在 merge.mjs）。
// 计数口径：Coda 的用量桶按会话所在机器记账，借来的轮次已算在借用方（用的人）名下、出借方的榜上不算；这里只是把其中借用的那部分标出来，
// 不改任何人的合计。
import { costOf } from './prices.mjs';
import { DAY_MS, MAX_BODY_BYTES, PEER_KEY, lendingModels, markSame, modelName } from './usage.mjs';

export const LENDING_KIND = 'friends/agent-lending@1';
export const LENDING_DAYS = 32;          // 盖住「近 30 天」
export const PART_BYTES = 56 * 1024;     // 一条 lending 记录的上限（目录记录 64 KiB，含外壳）
const HOUR_MS = 3_600_000;
const COUNTS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const RAN = new Set(['completed', 'failed', 'cancelled', 'unknown', 'running', 'pending']);
const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);
const ran = fact => fact && RAN.has(fact.state) && Number.isFinite(fact.startedAt);
const FINAL = new Set(['completed', 'failed', 'cancelled']);
const settled = fact => (FINAL.has(fact?.state) ? 2 : RAN.has(fact?.state) ? 1 : 0);
const endedAtOf = fact => (Number.isFinite(fact.endedAt) ? fact.endedAt : -Infinity);
// 同一轮执行留一条：终态优先，其次带用量的，再其次结束得晚的；平手留先到的。缺 providerId 或 executionId 的不去重。
const better = (next, prev) => (settled(next) - settled(prev) || Boolean(next.usage) - Boolean(prev.usage) || endedAtOf(next) - endedAtOf(prev)) > 0;
function dedupe(facts) {
  const list = [], at = new Map();
  for (const fact of facts ?? []) {
    const unique = typeof fact?.providerId === 'string' && fact.providerId && typeof fact.executionId === 'string' && fact.executionId;
    const key = unique && `${fact.providerId}\0${fact.executionId}`;
    if (!unique || !at.has(key)) { if (unique) at.set(key, list.length); list.push(fact); } else if (better(fact, list[at.get(key)])) list[at.get(key)] = fact;
  }
  return list;
}

// 借用执行的用量里，能拿去查同型号映射的行：顶层与 breakdown 各项 `{ service, asked, served }`（子项没写 service 的沿用顶层的）。
// 给 main.mjs 判断要不要读映射（needsSame）用。
export function lendingUsageItems(facts) {
  const items = [];
  for (const usage of (facts ?? []).map(fact => fact?.usage)) {
    if (!usage || typeof usage !== 'object') continue;
    items.push({ service: usage.service, asked: usage.asked, served: usage.served });
    for (const item of Array.isArray(usage.breakdown) ? usage.breakdown : []) if (item && typeof item === 'object') items.push({ service: item.service ?? usage.service, asked: item.asked, served: item.served });
  }
  return items;
}

// 把本机同型号映射（main.mjs 的 sameNames：每一路 `[names, services, final]`）套到借用执行的用量上，名字记在 `same`，和用量桶（markSame）同一套规则：
// 只套 service 属于本机该插件、没有 served、asked 在映射里的顶层与 breakdown 各项（子项没写 service 的沿用顶层的）；好友远端服务的执行项不会误套。返回新的 facts，不改原对象。
export function markFactsSame(facts, maps) {
  const sameOf = row => maps.reduce((rows, [names, services, final]) => markSame(rows, names, services, { final }), [row])[0].same;
  return (facts ?? []).map(fact => {
    const usage = fact?.usage;
    if (!usage || typeof usage !== 'object') return fact;
    const top = sameOf({ service: usage.service, asked: usage.asked, served: usage.served, same: usage.same });
    const breakdown = Array.isArray(usage.breakdown)
      ? usage.breakdown.map(item => {
        if (!item || typeof item !== 'object') return item;
        const same = sameOf({ service: item.service ?? usage.service, asked: item.asked, served: item.served, same: item.same });
        return same == null || item.same != null ? item : { ...item, same };
      }) : undefined;
    return { ...fact, usage: { ...usage, ...(top == null || usage.same != null ? {} : { same: top }), ...(breakdown ? { breakdown } : {}) } };
  });
}

// 一次执行的用量按型号拆开：有 breakdown 的逐项，没有的整轮算一项；型号名同榜单（modelName），说不出型号的记 unknown。
export function usageItems(usage) {
  if (!usage || typeof usage !== 'object') return [];
  const items = Array.isArray(usage.breakdown) ? usage.breakdown : [usage];
  return items.filter(item => item && typeof item === 'object')
    .map(item => ({ model: modelName(item) ?? 'unknown', ...Object.fromEntries(COUNTS.map(field => [field, count(item[field])])) }));
}

const sum = item => COUNTS.reduce((n, field) => n + item[field], 0);
// 总 Token 最多的一项，并列取型号名靠前的。
const heaviest = list => list.reduce((best, item) => (sum(item) > sum(best) || (sum(item) === sum(best) && item.model < best.model) ? item : best));

// 一次执行按型号拆成各项，`turns` 是这一项记几回合，整次执行合起来恰好 1。归属同用量桶（Tally 的 settleTurns）：回合记在请求型号上，
// 而不是 breakdown 的第一项（Claude SDK 的第一项可能是没有 asked 的辅助型号）：
// 顶层有 asked：breakdown 里 asked 相同的项，没有就找 served 或型号名等于它的项，其中取最重的；都没有，另记一项 0 Token 的请求型号。
// 顶层没有 asked：breakdown 里带 asked 的项取最重的；都不带 asked，所有项里取最重的（全是 0 Token 就第一项）。只有一项或没有用量的，回合就在它上面（没用量记 unknown）。
function turnItems(usage) {
  const items = usageItems(usage);
  if (!items.length) return [{ model: 'unknown', input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 1 }];
  let turn = items[0];
  const extra = [];
  if (items.length > 1) {
    const raw = usage.breakdown.filter(item => item && typeof item === 'object'), asked = typeof usage.asked === 'string' && usage.asked ? usage.asked : null;
    const pick = predicate => { const list = items.filter((_, i) => predicate(raw[i], items[i])); return list.length ? heaviest(list) : null; };
    if (asked) {
      const askedModel = modelName({ asked, same: usage.same, service: usage.service });
      turn = pick(one => one.asked === asked) ?? pick((one, item) => one.served === asked || item.model === asked || item.model === askedModel);
      if (!turn) {
        turn = { model: askedModel ?? asked, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        extra.push(turn);
      }
    } else turn = pick(one => typeof one.asked === 'string' && one.asked) ?? (items.some(item => sum(item) > 0) ? heaviest(items) : items[0]);
  }
  return [...items, ...extra].map(item => ({ ...item, turns: item === turn ? 1 : 0 }));
}

/**
 * 借用对照：各台好友插件写的记录合起来。`lent` 按授权号（本机写的带 `here`：额度只由持有授权的这台算；别台同步来的带 `remote`，不在本机当借出匹配）；
 * `borrowed` 按「出借方运行时 ID + 出借方授权号」，`byProvider` 按出借方运行时 ID（执行记录还没拿到授权号时用）。
 */
export function lendingMap(entries) {
  const lent = new Map(), borrowed = new Map(), byProvider = new Map();
  for (const entry of entries ?? []) {
    for (const one of entry?.status?.lent ?? []) if (typeof one?.authorizationId === 'string' && typeof one.friend === 'string') lent.set(one.authorizationId, { ...one, here: entry.local === true, remote: entry.local === false });
    for (const one of entry?.status?.borrowed ?? []) {
      if (typeof one?.providerId !== 'string' || typeof one.authorizationId !== 'string' || typeof one.friend !== 'string') continue;
      borrowed.set(`${one.providerId}\0${one.authorizationId}`, one);
      byProvider.set(one.providerId, [...byProvider.get(one.providerId) ?? [], one]);
    }
  }
  return { lent, borrowed, byProvider };
}

// 直接对端必须是合法的 Accord 公钥才算已确认；byProvider 多候选分支里，所有候选指向同一位好友才算（只有一个候选也一样）。
// 好友是哪位只认这个 `peer`：没确认的（几个候选指向不同好友、不是合法公钥）不拿候选里排第一的当作。
const peerOf = friends => (friends.length && friends.every(friend => friend === friends[0]) && PEER_KEY.test(friends[0]) ? friends[0] : null);
const chainOf = entry => (Array.isArray(entry?.chain) && entry.chain.length && entry.chain.every(hop => typeof hop === 'string' && hop) ? { chain: entry.chain } : {});
const transitOf = (fact, entry) => fact.role === 'transit' || fact.dir === 2 || entry?.role === 'transit' || entry?.dir === 2;

// 一次执行是哪个方向、哪位好友、哪条授权：出借方运行时对得上好友借给我的是借入，授权号对得上我借给好友的（且不是别台同步来的）是借出，都对不上（自己几台机器之间）不算。
// 借入的执行记录还没拿到授权号（或授权号不在对照里）时，同一个出借方运行时只有一条授权就是它，有几条只认到好友。
// 执行记录或对照项标明 role 为 transit（或 dir 为 2）的，是中间经手转借：方向记 2，好友与授权照常认。对照项可带 `chain`（经手的各跳），原样写进授权。
function match(fact, map) {
  const exact = map.borrowed.get(`${fact.providerId}\0${fact.authorizationId}`);
  if (exact) return { dir: 0, friend: exact.friend, peer: peerOf([exact.friend]), entry: exact, grant: { key: `in:${exact.providerId}:${exact.authorizationId}`, title: exact.title, agent: exact.agent } };
  const candidates = map.byProvider.get(fact.providerId);
  if (candidates?.length === 1 && !fact.authorizationId) return match({ ...fact, authorizationId: candidates[0].authorizationId }, map);
  if (candidates?.length) return { dir: 0, friend: candidates[0].friend, peer: peerOf(candidates.map(one => one.friend)), entry: candidates[0], grant: { key: `in:${fact.providerId}:?`, title: candidates[0].agent, agent: candidates[0].agent } };
  const lent = map.lent.get(fact.authorizationId);
  if (lent && !lent.remote) return { dir: 1, friend: lent.friend, peer: peerOf([lent.friend]), entry: lent, grant: { key: `out:${lent.authorizationId}`, title: lent.title || lent.agentId, agent: lent.agentId ?? '' } };
  return null;
}
function sideOf(fact, map) {
  const side = match(fact, map);
  // `lent`：命中的是我借给好友的授权（额度按它算），与统计在哪个角色（dir）无关，经手转借的执行也占这条授权的额度。
  return side && { dir: transitOf(fact, side.entry) ? 2 : side.dir, lent: side.dir === 1, friend: side.friend, peer: side.peer, grant: { ...side.grant, ...chainOf(side.entry) } };
}

// 去重后跑过的执行各自的归属（对不上好友的 side 为 null）。本机当中转节点时，同一轮在本机有两段：下游好友借本机中转运行时的那段（命中我借出的、
// 标了 transit 的授权）和本机向上游借的那段（命中好友借给我的授权），两段执行号相同。这一轮只按经手转借记一次：上游那段不再算本机的借入。
// 本机自己会话里直接用上游借来的额度，执行号不会撞上任何经手的轮次，照常记借入。
function sidesOf(facts, map) {
  const runs = dedupe(facts).filter(ran).map(fact => ({ fact, side: sideOf(fact, map) }));
  const relayed = new Set(runs.filter(({ fact, side }) => side?.lent && side.dir === 2 && fact.executionId).map(({ fact }) => fact.executionId));
  return runs.filter(({ fact, side }) => !(side && !side.lent && relayed.has(fact.executionId)));
}

/**
 * 这台的借用汇总：`facts` 是本机的借用执行记录，`map` 是 lendingMap 的结果，只算 `since` 之后结束（或开始）的；`complete` 为 false 表示执行记录没读全。
 * 按（整点、方向、好友、授权、型号）合成一行：`[整点, 方向 0 借入 / 1 借出, 好友序号, 授权序号, 型号序号, input, output, cacheRead, cacheWrite, 回合]`，
 * 好友、授权 `{ key, title, agent }`、型号各一张表，按整点从新到旧；好友是确认出的 Accord 公钥，没确认出来的（同一出借方运行时的几个候选指向不同好友）记空串。
 * `quotas`：本机持有的、还在用、定了额度的出借授权 `{ grant, friend, from, to, limit, used, totalLimit?, totalUsed? }`：时间窗里开过的轮次，
 * 和这条授权所在运行时跨授权累计开过的轮次（被额度拒掉、没开轮的不算）；执行记录没读全，或这条授权还没有执行、对不上运行时，读数是 null（未知）。
 */
export function lendingBody(facts, map, { now, since = now - LENDING_DAYS * DAY_MS, complete = true }) {
  const friends = [], grants = [], models = [];
  const index = (list, value, key = v => v) => { let i = list.findIndex(one => key(one) === key(value)); if (i < 0) { i = list.length; list.push(value); } return i; };
  const rows = new Map(), started = new Map(), providers = new Map(), byProvider = new Map();
  for (const { fact, side } of sidesOf(facts, map)) {
    byProvider.set(fact.providerId, (byProvider.get(fact.providerId) ?? 0) + 1);
    if (!side) continue;
    if (side.lent) {
      started.set(fact.authorizationId, [...started.get(fact.authorizationId) ?? [], fact.startedAt]);
      providers.set(fact.authorizationId, fact.providerId);
    }
    const at = Number.isFinite(fact.endedAt) ? fact.endedAt : fact.startedAt;
    if (at < since) continue;
    const head = [Math.floor(at / HOUR_MS) * HOUR_MS, side.dir, index(friends, side.peer ?? ''), index(grants, side.grant, one => one.key)];   // 没确认好友的借用，好友项记空串：数留着，不指到任何人
    // 一轮只算一次回合，记在哪个型号上见 turnItems；没报用量的轮次也算回合，型号记 unknown。
    for (const item of turnItems(fact.usage)) {
      const row = [...head, index(models, item.model), 0, 0, 0, 0, 0], key = row.slice(0, 5).join('\0');
      const target = rows.get(key) ?? row;
      COUNTS.forEach((field, j) => { target[5 + j] += item[field]; });
      target[9] += item.turns;
      rows.set(key, target);
    }
  }
  const quotas = [...map.lent.values()].filter(one => one.here && one.quota && one.revokedAt === undefined).map(one => {
    const provider = providers.get(one.authorizationId);
    return {
      grant: `out:${one.authorizationId}`, friend: one.friend, from: one.quota.from, to: one.quota.to, limit: one.quota.limit,
      used: complete ? (started.get(one.authorizationId) ?? []).filter(at => at >= one.quota.from && at < one.quota.to).length : null,
      ...(one.quota.totalLimit !== undefined ? { totalLimit: one.quota.totalLimit, totalUsed: complete && provider ? byProvider.get(provider) : null } : {}),
    };
  });
  // `normalized`：`models` 已由 modelName 归并过一次，读回时只套精确别名，不再剥 -free／:free。
  return { friends, grants, models, rows: [...rows.values()].sort((a, b) => b[0] - a[0]), quotas, incomplete: !complete, normalized: true };
}

/**
 * 一份汇总按序列化大小切成几份，每份自带三张表、不超过 `limit` 字节；用量行与额度一起逐项算进每份的字节预算。大小边加边累计，不反复整份序列化。
 * 没有用量行时额度也用不上（页面把额度挂在用量行上）：读全了没有份；没读全（`incomplete`）给一份空的，页面靠它说「没读全」。
 */
export function lendingParts(body, limit = PART_BYTES) {
  const parts = [], bytes = value => Buffer.byteLength(JSON.stringify(value)) + 1;
  let part = null, size = 0;
  const fresh = () => {
    part = { friends: [], grants: [], models: [], rows: [], quotas: [], incomplete: body.incomplete, ...(body.normalized === true ? { normalized: true } : {}) };
    size = bytes(part);
  };
  // 放进这一份要多出的字节：行本身，加上三张表里还没有的项。
  const rowCost = row => bytes(row) + [['friends', 2], ['grants', 3], ['models', 4]]
    .reduce((sum, [table, column]) => sum + (part[table].includes(body[table][row[column]]) ? 0 : bytes(body[table][row[column]])), 0);
  const place = (cost, put) => {
    if (!part) fresh();
    if ((part.rows.length || part.quotas.length) && size + cost() > limit) { parts.push(part); fresh(); }
    size += cost();
    put();
  };
  if (!body.rows.length) {
    if (!body.incomplete) return parts;
    fresh();
    return [part];
  }
  for (const row of body.rows) {
    place(() => rowCost(row), () => {
      const at = (table, column) => { const value = body[table][row[column]]; let i = part[table].indexOf(value); if (i < 0) { i = part[table].length; part[table].push(value); } return i; };
      part.rows.push([row[0], row[1], at('friends', 2), at('grants', 3), at('models', 4), ...row.slice(5)]);
    });
  }
  for (const quota of body.quotas) place(() => bytes(quota), () => part.quotas.push(quota));
  parts.push(part);
  return parts;
}

const SIDES = ['in', 'out', 'transit'];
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
 * 页面用：各台各份 `lending` 记录体合起来，只算 `[from, to)` 里的整点（时间窗的边界按整点取齐）。返回：
 * - `friends`：好友 → `{ in, out, transit }`，各是按授权的行 `{ key, title, agent, models, ...计数, cost, unpricedTokens, quota? }`（`models` 是用到的型号名，按用量排；
 *   `quota` 是这条出借授权的额度读数，见 lendingBody）；
 * - `totals`：`{ in, out, transit }` 合计（含好友数 `friends`）；
 * - `byModel`：型号名 → 这个型号下借用的格子 `{ dir（'in' | 'out' | 'transit'）, friend, key, title, agent, chain?, partialBoundary?, ...计数 }`，给型号明细的 Agent 一节用；
 *   对端没确认出来的借用（`friend` 为空串）也在里面：方向已确认，只是不属于任何一位好友，不进 `friends` 与合计里的好友数；
 *   汇入格子的任一整点跨过 `[from, to)` 的边界（如半小时时区的午夜）时带 `partialBoundary: true`：这一格的数一部分在窗外，不能当整数从消耗里扣；
 * - `incomplete`：有哪台的执行记录没读全，数字可能偏少。
 * 没有任何借用时 `friends` 为空、合计为 0。
 */
export function summarizeLending(bodies, { from, to, prices = {} }) {
  const friends = new Map(), byModel = new Map(), quotas = new Map(), totals = Object.fromEntries(SIDES.map(dir => [dir, { ...zero(), friends: new Set() }]));
  let incomplete = false;
  for (const body of bodies ?? []) {
    if (!body || !Array.isArray(body.rows)) continue;
    const models = lendingModels(body);
    if (!models) continue;
    incomplete ||= body.incomplete === true;
    for (const quota of body.quotas ?? []) if (typeof quota?.grant === 'string' && !quotas.has(quota.grant)) quotas.set(quota.grant, quota);
    for (const row of body.rows) {
      if (!Array.isArray(row) || row[0] + HOUR_MS <= from || row[0] >= to) continue;
      const dir = row[1] === 0 ? 'in' : row[1] === 2 ? 'transit' : 'out', friend = body.friends?.[row[2]], grant = body.grants?.[row[3]], model = models[row[4]] ?? 'unknown';
      if (typeof friend !== 'string' || typeof grant?.key !== 'string') continue;
      const price = Object.hasOwn(prices, model) ? prices[model] : null;
      // 好友项不是合法公钥：只进合计，不当成一位好友。lendingBody 给没确认的好友记空串：方向已确认、对端没确认，这样的借用不进好友表与好友数，
      // 但留在型号下的借用格子里（`friend: ''`），消耗榜才不会把它当作自用；别的不合法的好友项只进合计。
      const known = PEER_KEY.test(friend), chain = chainOf(grant);
      if (!known && friend !== '') { add(totals[dir], row, price); continue; }
      if (known) {
        if (!friends.has(friend)) friends.set(friend, Object.fromEntries(SIDES.map(side => [side, new Map()])));
        const side = friends.get(friend)[dir];
        if (!side.has(grant.key)) side.set(grant.key, { key: grant.key, title: grant.title ?? '', agent: grant.agent ?? '', ...chain, modelTokens: new Map(), ...zero() });
        const line = side.get(grant.key);
        add(line, row, price);
        line.modelTokens.set(model, (line.modelTokens.get(model) ?? 0) + row[5] + row[6] + row[7] + row[8]);
        totals[dir].friends.add(friend);
      }
      add(totals[dir], row, price);
      if (!byModel.has(model)) byModel.set(model, new Map());
      const cells = byModel.get(model), cell = `${dir}\0${friend}\0${grant.key}`;
      if (!cells.has(cell)) cells.set(cell, { dir, friend, key: grant.key, title: grant.title ?? '', agent: grant.agent ?? '', ...chain, ...zero() });
      add(cells.get(cell), row, price);
      if (row[0] < from || row[0] + HOUR_MS > to) cells.get(cell).partialBoundary = true;
    }
  }
  const lines = side => [...side.values()].map(({ modelTokens, ...line }) => ({ ...line, models: [...modelTokens].sort((a, b) => b[1] - a[1]).map(([name]) => name),
    ...(quotas.has(line.key) ? { quota: quotas.get(line.key) } : {}) })).sort((a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns);
  return {
    friends: new Map([...friends].map(([friend, sides]) => [friend, Object.fromEntries(SIDES.map(dir => [dir, lines(sides[dir])]))])),
    totals: Object.fromEntries(SIDES.map(dir => [dir, { ...totals[dir], friends: totals[dir].friends.size }])),
    byModel: new Map([...byModel].map(([model, cells]) => [model, [...cells.values()].sort((a, b) => b.totalTokens - a.totalTokens)])),
    incomplete,
  };
}

// ——— 跨好友同步：coda/token-lending v1 ———

// 一月的块：整月；放不下按半月（-1：1–15 日，-2：16–31 日）；再不行按周（-w1…-w5，每 7 日）。拆法同月块日归档。
const MONTH_PARTS = [() => '', day => (day <= 15 ? '-1' : '-2'), day => `-w${Math.ceil(day / 7)}`];
const KEEPS = [Infinity, 32, 8, 2, 1, 0];
const byteSize = body => Buffer.byteLength(JSON.stringify(body), 'utf8');
const utcMonth = at => new Date(at).toISOString().slice(0, 7);

const FIELDS = [...COUNTS, 'turns'];
const addCounts = (target, source) => { for (const field of FIELDS) target[field] += source[field]; };
const zeroCounts = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, turns: 0 });

// 一块的记录体：型号只留总量最大的 keep 个，其余并进 'other'（同一整点同一角色的各项相加，Token 与回合总量不变）。型号表与行都排好序，内容一样记录就一样。
// `detail` 为 'peers' 时再带上直接对端：`peers` 是字典序去重的对端公钥，`peerRows` 是 `[行序号, 对端序号, input, output, cacheRead, cacheWrite, 回合]`（按行序号、对端序号排序）；
// 没确认出对端的借用（`cell.unresolved`）逐行记在可选的 `unresolvedRows`（`[行序号, input, output, cacheRead, cacheWrite, 回合]`，按行序号排序，没有就不写这个字段）；
// 型号并进 'other' 时对端明细与未归属明细同样并进去，每行下各对端的五项之和加上这一行的未归属项恒等于这一行（空块给空的 peers 与 peerRows）。
// `detail` 是别的值（如 'budget'）时不带对端，只写 `peerDetailOmitted` 说明为什么没有。
function syncBody(cells, keep, incomplete, detail) {
  const totals = new Map();
  for (const cell of cells) totals.set(cell.model, (totals.get(cell.model) ?? 0) + sum(cell));
  const kept = new Set([...totals].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, keep).map(([model]) => model));
  const merged = new Map(), byPeer = new Map(), byUnresolved = new Map();
  for (const cell of cells) {
    const model = kept.has(cell.model) ? cell.model : 'other', key = [cell.hour, cell.role, model].join('\0');
    const target = merged.get(key) ?? { hour: cell.hour, role: cell.role, model, ...zeroCounts() };
    addCounts(target, cell);
    merged.set(key, target);
    if (detail !== 'peers') continue;
    for (const [peer, counts] of cell.peers) {
      const one = byPeer.get(`${key}\0${peer}`) ?? { row: target, peer, ...zeroCounts() };
      addCounts(one, counts);
      byPeer.set(`${key}\0${peer}`, one);
    }
    if (FIELDS.some(field => cell.unresolved[field] > 0)) {
      const one = byUnresolved.get(key) ?? { row: target, ...zeroCounts() };
      addCounts(one, cell.unresolved);
      byUnresolved.set(key, one);
    }
  }
  const models = [...new Set([...merged.values()].map(cell => cell.model))].sort();
  const list = [...merged.values()].sort((a, b) => a.hour - b.hour || a.role - b.role || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  const body = { v: 1, models, rows: list.map(cell => [cell.hour, cell.role, models.indexOf(cell.model), ...COUNTS.map(field => cell[field]), cell.turns]), incomplete, normalized: true };
  if (detail === 'peers') {
    const at = new Map(list.map((cell, i) => [cell, i])), peers = [...new Set([...byPeer.values()].map(one => one.peer))].sort();
    body.peers = peers;
    body.peerRows = [...byPeer.values()].map(one => [at.get(one.row), peers.indexOf(one.peer), ...COUNTS.map(field => one[field]), one.turns]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    if (byUnresolved.size) body.unresolvedRows = [...byUnresolved.values()].map(one => [at.get(one.row), ...COUNTS.map(field => one[field]), one.turns]).sort((a, b) => a[0] - b[0]);
  } else if (detail) body.peerDetailOmitted = detail;
  return body;
}

/**
 * 这台要发给好友的借用汇总：`{ 'YYYY-MM[-1|-2|-wN]': { v: 1, models, rows, incomplete, normalized: true, peers?, peerRows?, unresolvedRows?, peerDetailOmitted? } }`，记录 id 是 `<sourceId>/<键>`。
 * v1 的基础结构与 8 列行不变，旧版读端照常解析、不丢任何汇总（`normalized` 可选：`models` 已按 modelName 归并过一次，读回不再剥 -free／:free）；多出的字段旧版读端忽略。
 * 一行 `[整点（UTC 毫秒）, 角色 0 finalIn / 1 originOut / 2 transit, 型号序号, input, output, cacheRead, cacheWrite, 回合]`；
 * 不含授权、执行号与额度，只有按型号的数，外加直接对端：`peers` 是直接对端好友（0 借自谁、1 借给谁、2 本机直接经手给谁，不含多跳上游）的 Accord 公钥，
 * `peerRows` 是按对端拆开的同一份数（`[行序号, 对端序号, input, output, cacheRead, cacheWrite, 回合]`，行序号是 `rows` 的下标）。
 * 对端从同一次 sidesOf 与 turnItems 聚合出来：对不出唯一合法对端的借用（byProvider 多候选指向不同好友、公钥不合法）不阻断整块，已确认的直接对端照常进 `peers` 与 `peerRows`，
 * 这部分没确认的计数逐行记在可选的 `unresolvedRows`（`[行序号, input, output, cacheRead, cacheWrite, 回合]`，没有就不写）：每个行序号下各对端的五项之和加上这一行的未归属项恒等于 `rows` 里这一行。
 * 去重与型号、回合的归属同 lendingBody。每块序列化后不超过 maxBytes：先拆半月、再拆周，仍超就把小型号并成 'other'（对端与未归属明细跟着并）；
 * 拆到周、只留 'other' 带着对端与未归属明细仍超预算，这一块退回不带对端的基础汇总（型号照旧按预算留），写 `peerDetailOmitted: 'budget'`（容纳得下时）；基础汇总自己也超预算才报错。
 * 本机执行记录读到了（`facts` 是读到的全部）、近 32 天却没有借用时，当前 UTC 月照样给一条空记录 `rows: []`（带空的 peers 与 peerRows）：和撤回留下的 `{}`（没分享）区分开，是真实的零。
 */
export function buildLendingSyncBodies(facts, map, { now, since = now - LENDING_DAYS * DAY_MS, complete = true, maxBytes = MAX_BODY_BYTES }) {
  const cells = new Map();
  for (const { fact, side } of sidesOf(facts, map)) {
    const at = Number.isFinite(fact.endedAt) ? fact.endedAt : fact.startedAt;
    if (!side || at < since) continue;
    const hour = Math.floor(at / HOUR_MS) * HOUR_MS;
    for (const item of turnItems(fact.usage)) {
      const key = [hour, side.dir, item.model].join('\0'), target = cells.get(key) ?? { hour, role: side.dir, model: item.model, ...zeroCounts(), peers: new Map(), unresolved: zeroCounts() };
      addCounts(target, item);
      if (side.peer) {
        const one = target.peers.get(side.peer) ?? zeroCounts();
        addCounts(one, item);
        target.peers.set(side.peer, one);
      } else addCounts(target.unresolved, item);
      cells.set(key, target);
    }
  }
  // 一块定稿：能带对端明细就带，放不下（拆到周、型号并到只剩 other 也超）退回基础汇总，基础汇总自己也超预算才报错。
  const fit = chunk => {
    for (const keep of KEEPS) { const body = syncBody(chunk, keep, !complete, 'peers'); if (byteSize(body) <= maxBytes) return body; }
    let body;
    for (const keep of KEEPS) { body = syncBody(chunk, keep, !complete); if (byteSize(body) <= maxBytes) break; }
    if (byteSize(body) > maxBytes) throw new Error(`借用记录体即使合成 other 也有 ${byteSize(body)} 字节，超过 ${maxBytes} 字节的预算`);
    const marked = { ...body, peerDetailOmitted: 'budget' };
    return byteSize(marked) <= maxBytes ? marked : body;
  };
  const months = Map.groupBy(cells.values(), cell => utcMonth(cell.hour)), bodies = {};
  for (const [month, monthCells] of months) {
    for (let level = 0; level < MONTH_PARTS.length; level++) {
      const chunks = Map.groupBy(monthCells, cell => MONTH_PARTS[level](new Date(cell.hour).getUTCDate()));
      if (level < MONTH_PARTS.length - 1 && [...chunks.values()].some(chunk => byteSize(syncBody(chunk, Infinity, !complete, 'peers')) > maxBytes)) continue;
      for (const [suffix, chunk] of chunks) bodies[`${month}${suffix}`] = fit(chunk);
      break;
    }
  }
  const current = utcMonth(now);
  if (!Object.keys(bodies).some(part => part.startsWith(current))) bodies[current] = { v: 1, models: [], rows: [], incomplete: !complete, normalized: true, peers: [], peerRows: [] };
  return bodies;
}

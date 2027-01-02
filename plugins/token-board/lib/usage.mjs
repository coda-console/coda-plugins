// Token 消耗榜的纯逻辑：把 Coda 的用量桶（coda/usage@1 的 buckets）拉全、按 UTC 日打成可分享的汇总、再和好友发来的汇总
// 合成排行榜。不碰 coda 对象，也不读时钟，便于单测。
//
// 外来数据（好友的 Accord 记录）一律当不可信：数字夹到安全整数、字符串去控制字符并截断，只当展示数据用。

import { aliasModelName, canonicalModelName, modelName } from './price-core.mjs';
import { SLOT_MS } from './time-window.mjs';

export const BUCKET_MS = 600_000;           // 用量桶宽：UTC 十分钟
export const DAY_MS = 86_400_000;
export const MAX_USAGE_LIMIT = 500;          // coda/usage@1 一次最多给几个桶
export const MAX_BODY_BYTES = 60 * 1024;     // Accord 记录体上限 64 KiB，留出余量
export const DAY_ARCHIVE_KIND = 'coda/token-day';       // 月块日归档（UTC 日）
export const TODAY_CURVE_KIND = 'coda/token-today';     // 48 小时滚动曲线（30 分钟槽位）
export const LENDING_SYNC_KIND = 'coda/token-lending';  // 跨好友同步的借用汇总（按模型、不含好友身份与授权；id 同月块日归档）
export const RESOURCE_USAGE_KIND = 'coda/resource-usage';  // 消费方根签的通用资源消耗记录（只读：不进 SHARED_KINDS，不由本插件发布或撤回）
export const FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'turns', 'reportedTurns'];

// 插件自报桶（`scope: 'app'`）多一个 app：同一十分钟、同身份的不同插件各是一桶。Agent 轮次桶没有 app，键与以前一样。
const BUCKET_KEY = b => JSON.stringify([b.start, b.person, b.agent, b.service, b.asked, b.served, b.model, b.app]);
const pad = n => String(n).padStart(2, '0');

// ——— 拉取 ———

/**
 * 把 [from, to) 里的桶全拉出来。`queryBuckets(input)` 就是 `coda.query(usage, 'buckets', input)`。
 * 单次查询最多 500 桶（约 83 小时），所以按 24 小时分片；某片被截断（truncated）就把窗口对半分，一直分到单桶 10 分钟。
 * 同一 (start, person, agent, service, asked, served, model, app) 只留一条（同桶内不同身份的分层行互不覆盖）。返回按时间升序的桶；`truncated` 为真表示最小窗口仍被截断，数据可能不全。
 */
export async function fetchUsageBuckets(queryBuckets, { from, to }) {
  const found = new Map();
  let truncated = false;
  const window = async (start, end) => {
    const result = await queryBuckets({ from: start, to: end, limit: MAX_USAGE_LIMIT });
    const buckets = Array.isArray(result?.buckets) ? result.buckets : [];
    if (result?.truncated) {
      // 切在十分钟边界上，两半各自不含对方的桶。
      let middle = Math.floor((start + end) / 2 / BUCKET_MS) * BUCKET_MS;
      if (middle <= start) middle = start + BUCKET_MS;
      if (end - start > BUCKET_MS && middle < end) {
        await window(start, middle);
        await window(middle, end);
        return;
      }
      truncated = true;
    }
    for (const bucket of buckets) found.set(BUCKET_KEY(bucket), bucket);
  };
  for (let start = from; start < to; start += DAY_MS) await window(start, Math.min(start + DAY_MS, to));
  const order = b => [b.agent, b.model, b.person, b.service, b.asked, b.served].map(value => value ?? '');
  const compare = (a, b) => { const x = order(a), y = order(b); for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1; return 0; };
  return { buckets: [...found.values()].sort((a, b) => a.start - b.start || compare(a, b)), truncated };
}

// ——— 一行用量：型号名与请求项 ———

/** 接口种类：模型服务引用 `coda://<接口种类>/<UUID>` 里的种类名；没有服务返回 null。服务的 UUID 不出这台机器。 */
export const serviceKind = ref => (typeof ref === 'string' ? /^coda:\/\/([a-z][a-z0-9-]*)\//.exec(ref)?.[1] ?? null : null);
/** 本机记账与回执对账用的服务键，同宿主写回执的 `i`：`coda://` 引用取接口种类（说不出接口的是 null，服务的 UUID 不进记录），别的服务标识（如 `decisions`、`model-router/source@1/…`）原样；没有服务是 null。 */
export const serviceKey = ref => serviceKind(ref) ?? (typeof ref === 'string' && ref && !ref.startsWith('coda://') ? ref : null);
// 模型服务的对象地址 `coda://coda.model/source/<UUID>`（不带参数）只说是哪个服务，不说接口；`coda://<接口>/<UUID>` 两样都说。
const INTERFACES = ['openai-completions', 'openai-responses', 'anthropic-messages', 'openai-speech', 'gemini-generate'];
const sourceId = ref => (typeof ref === 'string' ? /^coda:\/\/coda\.model\/source\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(ref)?.[1] : undefined);
const sameService = (a, b) => a === b || [[a, b], [b, a]].some(([source, named]) => sourceId(source) && INTERFACES.some(api => named === `coda://${api}/${sourceId(source)}`));
/** 服务引用里说得出接口的（`coda://<接口>/<UUID>`），给成 `[UUID, 引用]`。 */
export const namedServices = refs => refs.flatMap(ref => {
  const id = INTERFACES.includes(serviceKind(ref)) ? ref.slice(`coda://${serviceKind(ref)}/`.length) : null;
  return id && sourceId(`coda://coda.model/source/${id}`) ? [[id, ref]] : [];
});
/** 有没有行的服务写成对象地址：有才需要去问接口（confirmServices 的 `refs`）。 */
export const needsInterface = buckets => buckets.some(bucket => sourceId(bucket.service));
/** 服务写成对象地址的行，换成可信的引用 `refs`（`coda://<接口>/<UUID>`）里同一个服务的那条；里面没有的不动，它的接口就说不出（serviceKey 是 null）。 */
export const confirmServices = (buckets, refs) => buckets.map(bucket => {
  const service = sourceId(bucket.service) && refs.find(ref => serviceKind(ref) && sameService(ref, bucket.service));
  return service ? { ...bucket, service } : bucket;
});

// 原始型号归并（精确别名、单次剥 `-free`／`:free`）在 lib/price-core.mjs，与好友插件的那份逐字节一致。
export { KIMI_K31_PRO, aliasModelName, canonicalModelName, modelName, stripFreeSuffix } from './price-core.mjs';
/**
 * 同型号映射（Magpie 插件的 `magpie/models@1` 或模型路由插件的 `model-router/models@1`，一路一次：`names` 是 `{ [asked]: 名字 }`，`services` 是本机这个插件提供的模型服务的资源引用）套到本机桶上：
 * 只套 `service` 在 `services` 里、没有实际型号（`served` 为空）、`asked` 在 `names` 里、还没有被别的映射套过（`same` 为空，两路的服务本不相交，真重叠时先套的生效）的行，名字记在桶的 `same` 上；
 * 有 `served` 的行、旧标签行、别台或别的插件提供的服务的行、映射里没有的 `asked` 都不动。映射只属于本机，别人记录里的行不走这里。
 */
const mappable = (bucket, services) => services.some(ref => sameService(ref, bucket.service)) && bucket.served == null && bucket.same == null && typeof bucket.asked === 'string';
export const needsSame = buckets => buckets.some(bucket => bucket.service && bucket.served == null && typeof bucket.asked === 'string');
// 旧版 Magpie（1.9.5 及之前）自动推导出的映射：去掉第一段前缀（`provider/m-free`、`auto/m-free`）或手建组（`group/...`）；
// 其余（模型路由 `a=g → u=special:free`、显式重命名 `a=p/m → u=special:free`）属于显式命名，兼容读取时保留原样。
// 旧格式中对 `group/...` 显式改名成带 `-free`／`:free` 的情形无法与旧组自动推导区分，按旧组归并处理。
const legacyAutoSame = (asked, same) => typeof asked === 'string'
  && (asked.startsWith('group/') || (asked.includes('/') && asked.slice(asked.indexOf('/') + 1) === same));
// `final`：这一路映射给出的名字已是最终名字（新版 Magpie 的 `normalized: true`、模型路由的显式 `canonicalModel`），原样写进 `same`；
// 不是（旧版 Magpie 没按 -free／:free 归并过）就对自动推导出的名字（legacyAutoSame）补做一次原始名的归并，用户显式配置的名字原样，所以写进记录的 `u` 总是最终名。
export const markSame = (buckets, names, services, { final = true } = {}) => buckets.map(bucket => (mappable(bucket, services) && Object.hasOwn(names, bucket.asked)
  ? { ...bucket, same: final || !legacyAutoSame(bucket.asked, names[bucket.asked]) ? names[bucket.asked] : canonicalModelName(names[bucket.asked]) } : bucket));
/** 本机桶（coda/usage@1 的 buckets 一行）→ 统一的一行：`api` 是服务的接口种类，计数夹成非负安全整数。 */
const rowOf = bucket => ({ start: bucket.start, agent: bucket.agent, api: serviceKind(bucket.service), asked: bucket.asked ?? null, served: bucket.served ?? null, same: bucket.same ?? null, model: bucket.model ?? null,
  ...Object.fromEntries(FIELDS.map(field => [field, counter(bucket[field])])) });
// 只在内存里当键，一次重画要算上万个，直接拼；名字里没有 NUL。
const identityKey = row => `${row.api ?? ''}\0${row.asked ?? ''}\0${row.served ?? ''}\0${row.same ?? ''}\0${row.model ?? ''}`;
const usageKey = row => `${row.agent ?? ''}\0${identityKey(row)}`;
/**
 * 本机桶里算作 identity（机主身份：好友网关给的本机作者，没有网关时取本机 `coda/accord@1` 的 `spec.author`；都没有是 null）名下的：
 * `person` 是它，或是空字符串的匿名行；别的身份的行（访客与他人的未签桶）不算。
 * 同桶不同身份的行本来就不相加，这里只决定谁的行算进当前作者的用量。
 */
export const ownBuckets = (buckets, identity) => buckets.filter(bucket => !bucket.person || (identity && bucket.person === identity));

// ——— 本机记账（提供方视角，只在本机目录里，不发布） ———

const identityOf = row => Object.fromEntries([['i', row.api], ['a', row.asked], ['s', row.served], ['u', row.same], ['m', row.model]].filter(([, value]) => value != null));
// 一项归哪个应用或 Agent；好友用本机模型服务的两样都没有。
const laneOf = ({ app, agent }) => (app ? { app } : agent ? { agent } : {});
const laneKey = item => JSON.stringify([item.app ?? null, item.agent ?? null]);
const itemKey = item => JSON.stringify([item.app ?? null, item.agent ?? null, item.model]);
const sumSlots = slots => [...slots.values()].reduce((sum, counts) => add(sum, counts), zero());
// 一个 (app 或 Agent) 下只留 Token 最多的 keep 个型号，其余并成一项 `{ m: 'other' }`；先已折成整日一槽，所以合并只是相加。
function foldItems(items, keep) {
  const out = [];
  for (const lane of Map.groupBy(items, laneKey).values()) {
    const ranked = [...lane].sort((a, b) => total(sumSlots(b.slots)) - total(sumSlots(a.slots)) || (itemKey(a) < itemKey(b) ? -1 : 1));
    out.push(...ranked.slice(0, keep));
    const rest = ranked.slice(keep);
    if (!rest.length) continue;
    const slots = new Map();
    for (const item of rest) for (const [at, counts] of item.slots) slots.set(at, add(slots.get(at) ?? zero(), counts));
    out.push({ ...laneOf(rest[0]), model: { m: 'other' }, slots });
  }
  return out;
}
const meteredBody = (provider, day, person, items) => ({ v: 1, provider, day, person,
  items: [...items].sort((a, b) => (itemKey(a) < itemKey(b) ? -1 : itemKey(a) > itemKey(b) ? 1 : 0)).map(({ slots, ...item }) => ({ ...item,
    slots: [...slots].sort(([a], [b]) => a - b).map(([start, counts]) => [start, ...FIELDS.map(field => counts[field])]) })) });

/**
 * 本机作为提供方已记账、却不在本机用量记录（只含机主自用的 Agent 轮次）里的那部分，按（UTC 日, 人）各打成一条记录体
 * `{ v: 1, provider, day, person, items: [{ app | agent, model: { i, a, s, u, m }, slots: [[槽起点, input, output, cacheRead, cacheWrite, turns, reportedTurns]] }] }`：
 * `buckets` 是 Agent 轮次桶里的访客行（person 非空、不是机主）与插件自报桶（带 `app`），`person` 为 null 是机主名下（插件自报桶的 person 为空或是机主）；
 * 插件自报的项带 `app`，Agent 轮次的项带 `agent`；型号身份的 `i` 是 serviceKey（同回执，好和回执对账）；槽是 30 分钟。超过 maxBytes 先把每项折成整日一槽（槽起点是 UTC 零点），再按（app 或 Agent）逐级只留 8、2、1、0 个型号、其余并成 `{ m: 'other' }`，总量不变；仍放不下就抛错。
 * 好友用本机模型服务的桶（`scope: 'friend'`，写成 `friend-use` 记录）也这样打包：`person` 是那位好友，项里没有 `app` 也没有 `agent`。
 * 返回按日、人排好的 `[{ day, person, body }]`。
 */
export function buildMeteredBodies(buckets, { provider, owner = null, maxBytes = MAX_BODY_BYTES } = {}) {
  const groups = new Map();
  for (const bucket of buckets ?? []) {
    if (!bucket || isEmpty(bucket) || !Number.isSafeInteger(bucket.start)) continue;
    const person = !bucket.person || bucket.person === owner ? null : bucket.person, day = utcDate(bucket.start), row = rowOf(bucket);
    const item = { ...laneOf(bucket), model: identityOf({ ...row, api: serviceKey(bucket.service) }) }, group = JSON.stringify([day, person]);
    if (!groups.has(group)) groups.set(group, { day, person, items: new Map() });
    const items = groups.get(group).items, key = itemKey(item);
    if (!items.has(key)) items.set(key, { ...item, slots: new Map() });
    const slots = items.get(key).slots, at = Math.floor(bucket.start / SLOT_MS) * SLOT_MS;
    slots.set(at, add(slots.get(at) ?? zero(), row));
  }
  return [...groups.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : String(a.person ?? '') < String(b.person ?? '') ? -1 : 1)).map(({ day, person, items }) => {
    const dayStart = Date.parse(`${day}T00:00:00Z`), raw = [...items.values()];
    const daily = raw.map(item => ({ ...item, slots: new Map([[dayStart, sumSlots(item.slots)]]) }));
    for (const shaped of [raw, daily, ...[8, 2, 1, 0].map(keep => foldItems(daily, keep))]) {
      const body = meteredBody(provider, day, person, shaped);
      if (size(body) <= maxBytes) return { day, person, body };
    }
    throw new Error(`${day} 的本机记账即使合并型号也超过 ${maxBytes} 字节的预算`);
  });
}
/**
 * 轮数记在请求行（`served` 为空）上，Token 可能在带 `served` 的行上。请求行只有轮数没有 Token 时，轮数记到同一请求项
 * （Agent、接口种类、`asked`）下 Token 最多的型号行上（并列取型号名靠前的），请求行随之清空；请求项下没有带 Token 的型号行，
 * 就找同一 Agent、接口种类下只有 `served`、且 `served` 等于这个 `asked` 的行（历史上直连官方的行没有 `asked`），都没有，轮数就留在请求行。
 * 同一轮因此只在一行上算。只在读取端的 Tally 里做一次，范围就是这次聚合的全部行（当次查询窗口）；写签名记录时各行原样保留。返回新的行，空行去掉。
 */
export function settleTurns(rows, onMove) {
  const copies = rows.map(row => ({ ...row })), groups = new Map();
  for (const row of copies) {
    if (row.asked == null) continue;
    const key = JSON.stringify([row.agent ?? null, row.api ?? null, row.asked]);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const heaviestOf = list => list.filter(row => total(row) > 0).sort((a, b) => total(b) - total(a) || (a.served < b.served ? -1 : a.served > b.served ? 1 : 0))[0];
  for (const group of groups.values()) {
    const [{ agent, api, asked }] = group;
    const heaviest = heaviestOf(group.filter(row => row.served != null))
      ?? heaviestOf(copies.filter(row => row.asked == null && row.served === asked && (row.agent ?? null) === (agent ?? null) && (row.api ?? null) === (api ?? null)));
    if (!heaviest) continue;
    for (const row of group) {
      if (row.served != null || total(row) > 0) continue;
      onMove?.(row, heaviest);
      heaviest.turns += row.turns; heaviest.reportedTurns += row.reportedTurns;
      row.turns = 0; row.reportedTurns = 0;
    }
  }
  return copies.filter(row => !isEmpty(row));
}

/** 没报用量的回合数：用了多少不知道，不是 0。不带 `reportedTurns` 的（借用、旧数据）看不出来，算没有。 */
export const unreported = ({ turns, reportedTurns = turns }) => turns - reportedTurns;
const isEmpty = b => FIELDS.every(field => !(b[field] > 0));
export const utcDate = at => { const d = new Date(at); return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`; };
const add = (to, from) => { for (const field of FIELDS) to[field] = (to[field] ?? 0) + (from[field] ?? 0); return to; };
const zero = () => Object.fromEntries(FIELDS.map(field => [field, 0]));
const size = body => Buffer.byteLength(JSON.stringify(body), 'utf8');

// ——— 紧凑格式：月块日归档与 48 小时曲线（要分享出去的） ———

// 一行的 `n` 就是 [input, output, cacheRead, cacheWrite, turns, reportedTurns]，6 个非负安全整数。
const KEEPS = [Infinity, 32, 8, 2, 1, 0, 'total'];
const sortedObject = (map, inner) => Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, value]) => [key, inner(value)]));

// 桶按 keyOf(start) 分组成 Map<key, Map<agent, 行[]>>：同一身份的行相加，空桶不要；各行原样保留（含只有轮数的请求行），轮数在读取端的 Tally 里记定。
function collect(buckets, keyOf) {
  const tree = new Map();
  for (const bucket of buckets ?? []) {
    if (!bucket || isEmpty(bucket) || !Number.isSafeInteger(bucket.start)) continue;
    const key = keyOf(bucket.start), row = rowOf(bucket);
    if (!tree.has(key)) tree.set(key, new Map());
    const agents = tree.get(key);
    if (!agents.has(row.agent)) agents.set(row.agent, new Map());
    const rows = agents.get(row.agent), id = identityKey(row);
    rows.set(id, add(rows.get(id) ?? { ...row, ...zero() }, row));
  }
  return new Map([...tree].map(([key, agents]) => [key, new Map([...agents].map(([agent, rows]) => [agent, [...rows.values()]]))]));
}
// 一行写成 `{ a: asked, s: served, u: 同型号映射归并后的名字, i: 接口种类, m: 未分层的旧标签, n: [6 个数] }`，没有的不写；不带服务的 UUID。
const wireKey = row => JSON.stringify([row.asked ?? '', row.served ?? '', row.same ?? '', row.api ?? '', row.model ?? '']);
const wireRow = row => ({ ...(row.asked == null ? {} : { a: row.asked }), ...(row.served == null ? {} : { s: row.served }), ...(row.same == null ? {} : { u: row.same }), ...(row.api == null ? {} : { i: row.api }),
  ...(row.model == null ? {} : { m: row.model }), n: FIELDS.map(field => row[field]) });
const treeObject = tree => sortedObject(tree, agents => sortedObject(agents, rows => [...rows].sort((a, b) => (wireKey(a) < wireKey(b) ? -1 : wireKey(a) > wireKey(b) ? 1 : 0)).map(wireRow)));
const labelRow = (model, rows) => ({ api: null, asked: null, served: null, same: null, model, ...rows.reduce(add, zero()) });
// 每个 Agent 只留总量（按型号名）最大的 keep 个型号，其余各行并成一行旧标签 'other'；总量不变。
function fold(tree, keep) {
  if (keep === Infinity) return tree;
  // 最终兜底：每格所有 Agent 和型号合成一条 { _: [{ m: '_' }] }。
  if (keep === 'total') return new Map([...tree].map(([key, agents]) => [key, new Map([['_', [labelRow('_', [...agents.values()].flat())]]])]));
  const totals = new Map();
  for (const agents of tree.values()) for (const [agent, rows] of agents) {
    if (!totals.has(agent)) totals.set(agent, new Map());
    for (const row of rows) totals.get(agent).set(modelName(row), (totals.get(agent).get(modelName(row)) ?? 0) + total(row));
  }
  const kept = new Map([...totals].map(([agent, names]) => [agent,
    new Set([...names].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, keep).map(([name]) => name))]));
  return new Map([...tree].map(([key, agents]) => [key, new Map([...agents].map(([agent, rows]) => {
    const rest = rows.filter(row => !kept.get(agent).has(modelName(row)));
    return [agent, [...rows.filter(row => kept.get(agent).has(modelName(row))), ...(rest.length ? [labelRow('other', rest)] : [])]];
  }))]));
}
// 先原样，放不下再逐步合并小模型、最后合成一条合计，直到 maxBytes 以内；合计也放不下（预算小得离谱）就抛错，不返回超限的记录体。
function fitted(build, maxBytes) {
  let body;
  for (const keep of KEEPS) { body = build(keep); if (size(body) <= maxBytes) return body; }
  throw new Error(`记录体即使合成合计也有 ${size(body)} 字节，超过 ${maxBytes} 字节的预算`);
}

// 签名记录的版本：3 起每行带 asked、served、接口种类（见 wireRow）；读取端也认 2（每个型号一个旧标签）。
const RECORD_VERSION = 3;
const READABLE_VERSIONS = [2, 3];

// 一月的块：整月；放不下按半月（-1：1–15 日，-2：16–31 日）；再不行按周（-w1…-w5，每 7 日）。同一个月只用一种拆法，id 不会互相覆盖。
const MONTH_PARTS = [() => '', day => (day <= 15 ? '-1' : '-2'), day => `-w${Math.ceil(day / 7)}`];

/**
 * 按 UTC 日打成月块日归档 `{ 'YYYY-MM[-1|-2|-wN]': { v: 3, days: { 'YYYY-MM-DD': { [agent]: [{ a, s, i, m, n }] } } } }`（一行的写法见 wireRow）。
 * 记录 id 是 `<sourceId>/<键>`。每块序列化后不超过 maxBytes：先拆半月、再拆周，仍超就合并小型号。
 */
export function buildArchiveBodies(buckets, { maxBytes = MAX_BODY_BYTES } = {}) {
  const days = collect(buckets, utcDate);
  const months = new Map();
  for (const date of [...days.keys()].sort()) {
    const month = date.slice(0, 7);
    if (!months.has(month)) months.set(month, new Map());
    months.get(month).set(date, days.get(date));
  }
  const bodies = {};
  for (const [month, monthDays] of months) {
    const build = chunk => keep => ({ v: RECORD_VERSION, normalized: true, days: treeObject(fold(chunk, keep)) });
    for (let level = 0; level < MONTH_PARTS.length; level++) {
      const chunks = new Map();
      for (const [date, tree] of monthDays) {
        const suffix = MONTH_PARTS[level](Number(date.slice(8)));
        if (!chunks.has(suffix)) chunks.set(suffix, new Map());
        chunks.get(suffix).set(date, tree);
      }
      if (level < MONTH_PARTS.length - 1 && [...chunks.values()].some(chunk => size(build(chunk)(Infinity)) > maxBytes)) continue;
      for (const [suffix, chunk] of chunks) bodies[`${month}${suffix}`] = fitted(build(chunk), maxBytes);
      break;
    }
  }
  return bodies;
}

/**
 * 最近 windowHours 小时的滚动曲线 `{ v: 3, slotMs, windowStart, windowEnd, slots: { '<槽起点毫秒>': { [agent]: [{ a, s, i, m, n }] } } }`，
 * 窗口 [windowStart, windowEnd) 对齐 slotMs 且包含 now 所在的槽。记录 id 就是 sourceId，每次覆盖。
 * 超过 maxBytes 先降成 60 分钟槽，再合并小型号。
 */
export function buildTodayBody(buckets, { now, slotMs = SLOT_MS, windowHours = 48, maxBytes = MAX_BODY_BYTES } = {}) {
  const build = (ms, keep) => {
    const windowEnd = (Math.floor(now / ms) + 1) * ms, windowStart = windowEnd - windowHours * 3_600_000;
    const inside = (buckets ?? []).filter(bucket => bucket?.start >= windowStart && bucket.start < windowEnd);
    return { v: RECORD_VERSION, normalized: true, slotMs: ms, windowStart, windowEnd, slots: treeObject(fold(collect(inside, at => Math.floor(at / ms) * ms), keep)) };
  };
  const coarse = slotMs < 3_600_000 ? 3_600_000 : slotMs;
  const first = build(slotMs, Infinity);
  if (size(first) <= maxBytes) return first;
  return fitted(keep => build(coarse, keep), maxBytes);
}

/** 只留 person 名下的桶（includeUntagged 为真时，没打标的历史桶也算）；不指定 person 就是全部。 */
export function filterBucketsByPerson(buckets, person, { includeUntagged = true } = {}) {
  if (!person) return buckets;
  return buckets.filter(bucket => bucket.person === person || (includeUntagged && !bucket.person));
}

// 撤回时重发的空记录体；和它一样的记录体就是上次撤回留下的。
const WITHDRAWN = {
  [DAY_ARCHIVE_KIND]: { v: 2, days: {} },
  [TODAY_CURVE_KIND]: { v: 2, slotMs: SLOT_MS, windowStart: 0, windowEnd: 0, slots: {} },
  [LENDING_SYNC_KIND]: {},
};
export const withdrawnBody = kind => structuredClone(WITHDRAWN[kind]);
export const isWithdrawn = (kind, body) => JSON.stringify(body) === JSON.stringify(WITHDRAWN[kind]);
/** 这条记录（kind、id）是哪台机器（sourceId）发布的。 */
export const sourceOf = (kind, id) => (kind === TODAY_CURVE_KIND ? id : id.split('/')[0]);
/** 这条记录（kind、id）是不是 sourceId 这台机器发布的。 */
export function ownedBySource(kind, id, sourceId) {
  if (typeof id !== 'string') return false;
  if (kind === DAY_ARCHIVE_KIND || kind === LENDING_SYNC_KIND) return id.startsWith(`${sourceId}/`);
  return id === sourceId;
}

// ——— 文本清洗 ———

const CONTROL = /[\p{Cc}\u{2028}\u{2029}\u{061C}\u{200E}\u{200F}\u{202A}-\u{202E}\u{2066}-\u{2069}]/gu;
export function cleanText(value, max) {
  if (typeof value !== 'string') return null;
  const text = value.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
  const chars = Array.from(text);
  return chars.length ? chars.slice(0, max).join('').trim() || null : null;
}

// ——— 外来用量记录 ———

/** 目录记录与实时来源里的对象从不就地改：同一个对象只读一遍，页面每次重画、模块每次重算都沿用读好的结果（读的人不许改它）。 */
export function once(read) {
  const done = new WeakMap();
  return (value, ...rest) => {
    if (!value || typeof value !== 'object') return read(value, ...rest);
    if (!done.has(value)) done.set(value, read(value, ...rest));
    return done.get(value);
  };
}

export const counter = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);

const ARCHIVE_ID = /^([^\s/]{1,100})\/(\d{4})-(\d{2})(?:-(1|2|w[1-5]))?$/;
export const SOURCE_ID = /^[^\s/]{1,100}$/;
const validRow = row => Array.isArray(row) && row.length === FIELDS.length && row.every(value => Number.isSafeInteger(value) && value >= 0);
const API_KIND = /^[a-z][a-z0-9-]{0,63}$/;
// 报过用量的不会比回合还多：外来记录写多了的按回合数算，不拿去抵别的行没报的。
const countsOf = row => { const counts = Object.fromEntries(FIELDS.map((field, i) => [field, row[i]])); return { ...counts, reportedTurns: Math.min(counts.reportedTurns, counts.turns) }; };
// asked、served、旧标签是身份：记录两端原样保存、按字符串完全相等比较，边界上只验类型与长度（同后端：1–200 字、不含 NUL）；清洗留给渲染层。
export const validName = value => typeof value === 'string' && value.length > 0 && Array.from(value).length <= 200 && !value.includes('\0');
// v3 的一行 `{ a, s, u, i, m, n }`：旧标签 m 单独成立，否则 a、s、i 至少有一个（只带服务的行也合法），`u` 是可选的归并名；任何一项不合格整行丢弃，返回 null。
// `any`（消费方签的资源消耗回执里的 model，接口名 i 按协议是任意 1–200 字非 NUL 字符串，设备归档的 i 仍须是 API_KIND；协议允许 i、a、s、u、m 的任意非空子集，只带 `u` 的也合法）：五项里有一项就成立，不要求 m 单独。
// `normalized`（记录体的 `normalized: true`）：`u` 已是最终名字，原样保留；没有的旧记录里的 `u` 若是旧版 Magpie 自动推导、没按 -free／:free 归并过的名字（legacyAutoSame），补做一次原始名的归并；显式命名的保留原样。
function wireRead(item, normalized, { any = false } = {}) {
  if (!item || typeof item !== 'object' || !validRow(item.n)) return null;
  const [asked, served, same, model] = [item.a, item.s, item.u, item.m].map(value => value ?? null), api = item.i ?? null;
  if ([asked, served, same, model].some(value => value !== null && !validName(value)) || (api !== null && !(any ? validName(api) : typeof api === 'string' && API_KIND.test(api)))) return null;
  if (any ? [asked, served, same, model, api].every(value => value === null) : model !== null ? asked !== null || served !== null || same !== null || api !== null : asked === null && served === null && api === null) return null;
  return { api, asked, served, same: normalized || same === null || !legacyAutoSame(asked, same) ? same : canonicalModelName(same), model, ...countsOf(item.n) };
}
// 一格里的 Agent → 行摊平成行；不合格的丢掉。v2 是 { [agent]: { [model]: [6 个数] } }（旧标签），v3 是 { [agent]: [{ a, s, i, m, n }] }。
const rowsOf = once((agents, version, normalized = false) => {
  const rows = [];
  if (!agents || typeof agents !== 'object') return rows;
  for (const [agent, list] of Object.entries(agents)) {
    const name = cleanText(agent, 100) ?? '?';
    if (version === 2) {
      if (!list || typeof list !== 'object') continue;
      for (const [model, row] of Object.entries(list)) if (validRow(row)) rows.push({ agent: name, api: null, asked: null, served: null, same: null, model: cleanText(model, 200) ?? '?', ...countsOf(row) });
    } else if (Array.isArray(list)) {
      for (const item of list) { const row = wireRead(item, normalized); if (row) rows.push({ agent: name, ...row }); }
    }
  }
  return rows;
});
const partRange = part => (part === '1' ? [1, 15] : part === '2' ? [16, 31] : part ? [Number(part[1]) * 7 - 6, Number(part[1]) * 7 + (part[1] === '5' ? 3 : 0)] : [1, 31]);

/** 一条 `coda/token-day` 记录（v2、v3）：`{ sourceId, days: [{ date, start（UTC 零点）, rows }] }`；id 或版本不对返回 null，日期不在 id 的月份与分块里的、计数不合格的丢掉。 */
export function readArchiveRecord(record) {
  const matched = ARCHIVE_ID.exec(String(record?.id ?? ''));
  if (!matched || !READABLE_VERSIONS.includes(record.body?.v) || !record.body.days || typeof record.body.days !== 'object') return null;
  if (record.body.normalized !== undefined && typeof record.body.normalized !== 'boolean') return null;
  const [, sourceId, year, month, part] = matched;
  const [first, last] = partRange(part);
  const days = [];
  for (const [date, agents] of Object.entries(record.body.days)) {
    const at = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
    if (!at || at[1] !== year || at[2] !== month) continue;
    const start = Date.UTC(Number(year), Number(month) - 1, Number(at[3]));
    if (utcDate(start) !== date || Number(at[3]) < first || Number(at[3]) > last) continue;
    days.push({ date, start, rows: rowsOf(agents, record.body.v, record.body.normalized === true) });
  }
  return { sourceId, days };
}

/**
 * 借用记录体（`coda/token-lending` 与这台的 `lending`）的型号表按归并规则读回，是 `normalized` 的唯一判断处：
 * `normalized: true`（0.14.2 起）表示 `models` 已按 modelName 归并过一次，只套精确别名；没有这个字段的旧记录补做一次原始名的归并（每个名字各剥一次）；
 * `normalized` 不是布尔，或 `models` 不是数组，返回 null（整条丢弃）。
 */
export function lendingModels(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.models)) return null;
  if (body.normalized !== undefined && typeof body.normalized !== 'boolean') return null;
  const normalize = body.normalized === true ? aliasModelName : canonicalModelName;
  return body.models.map(normalize);
}

export const PEER_KEY = /^ed25519:[0-9a-f]{64}$/;   // 借用汇总里的直接对端：合法的 Accord 公钥
const wholeCount = value => Number.isSafeInteger(value) && value >= 0;
const PEER_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'turns'];
/**
 * 借用记录的直接对端扩展（`peers`、`peerRows`、`unresolvedRows`、`peerDetailOmitted`）按这一块合格的基础行 `kept`（原 `rows` 下标 → 行）读回，返回这一块的明细状态与每行的对端、未归属：
 * 四项都没有是旧版的记录（`legacy`）；`peerDetailOmitted` 是 `budget`（60 KiB 放不下）或 `unresolved`（旧版：有借用对不出唯一的对端、整块省略）且不带 peers、peerRows、unresolvedRows，就是对应的降级状态；
 * 否则 `peers` 须是去重的合法公钥，`peerRows` 每项 7 个非负安全整数、行序号指向合格的基础行、对端序号不越界、（行序号, 对端序号）唯一；
 * 可选的 `unresolvedRows` 每项 6 个非负安全整数 `[行序号, input, output, cacheRead, cacheWrite, 回合]`、行序号指向合格的基础行且不重复（它记这一行里没确认出对端的计数，不能脱离 peers 与 peerRows 单独出现）；
 * 每个合格基础行下各对端的五项之和加上这一行的未归属项，与基础行逐项相等（空 `rows` 时 `peerRows` 也得是空的），才是 `full`；任何一条不合格整块降级为 `invalid`，基础汇总不受影响。
 * 返回的 `unresolved` 是行序号 → 这一行的未归属计数。
 */
function readPeerDetail(body, kept) {
  const { peers, peerRows, unresolvedRows, peerDetailOmitted } = body, invalid = { detail: 'invalid' };
  if (peers === undefined && peerRows === undefined && unresolvedRows === undefined && peerDetailOmitted === undefined) return { detail: 'legacy' };
  if (peerDetailOmitted !== undefined) return ['budget', 'unresolved'].includes(peerDetailOmitted) && peers === undefined && peerRows === undefined && unresolvedRows === undefined ? { detail: peerDetailOmitted } : invalid;
  if (!Array.isArray(peers) || !Array.isArray(peerRows) || !peers.every(peer => typeof peer === 'string' && PEER_KEY.test(peer)) || new Set(peers).size !== peers.length) return invalid;
  const byRow = new Map(), seen = new Set(), unresolved = new Map();
  for (const item of peerRows) {
    if (!Array.isArray(item) || item.length !== 7 || !item.every(wholeCount)) return invalid;
    const [at, peer, ...counts] = item, key = `${at}\0${peer}`;
    if (!kept.has(at) || peer >= peers.length || seen.has(key)) return invalid;
    seen.add(key);
    byRow.set(at, [...byRow.get(at) ?? [], { peer: peers[peer], ...Object.fromEntries(PEER_FIELDS.map((field, i) => [field, counts[i]])) }]);
  }
  if (unresolvedRows !== undefined) {
    if (!Array.isArray(unresolvedRows)) return invalid;
    for (const item of unresolvedRows) {
      if (!Array.isArray(item) || item.length !== 6 || !item.every(wholeCount)) return invalid;
      const [at, ...counts] = item;
      if (!kept.has(at) || unresolved.has(at)) return invalid;
      unresolved.set(at, Object.fromEntries(PEER_FIELDS.map((field, i) => [field, counts[i]])));
    }
  }
  for (const [at, row] of kept) if (PEER_FIELDS.some(field => (byRow.get(at) ?? []).reduce((total, one) => total + one[field], 0) + (unresolved.get(at)?.[field] ?? 0) !== row[field])) return invalid;
  return { detail: 'full', peers: byRow, unresolved };
}

/**
 * 一条 `coda/token-lending` 记录（v1）：`{ sourceId, month, first, last, models, rows: [{ start, role, model, input, output, cacheRead, cacheWrite, turns, detail, peers? }], detail, incomplete }`，
 * role 0 是 finalIn、1 是 originOut、2 是 transit；`month`、`first`、`last` 是这一块覆盖的 UTC 月与起止日（整月、半月或一周）。
 * 直接对端明细（见 readPeerDetail）挂在行上：`detail` 是 `full`（`peers` 是这一行的 `[{ peer, input, output, cacheRead, cacheWrite, turns }]`）、`legacy`（旧版没有）、
 * `budget`、`unresolved`（发布方说明省略的原因，或新版逐行记了没确认出对端的计数：这一行仍带已确认的 `peers`，另带 `unresolved` `{ input, output, cacheRead, cacheWrite, turns }`）
 * 或 `invalid`（扩展字段不合格，只丢明细、不丢基础汇总）；块的 `detail` 有未归属行时也是 `unresolved`；行与它的对端同出自这一块，按时间窗或按块择新时跟着走，不跨块拼。
 * id 不对、v 不是 1、`models`、`rows` 不是数组、`incomplete` 不是布尔，返回 null；
 * 整点不在月份与分块里的、型号序号越界的、角色或计数不合格的行丢掉，`rows` 非空却一行都不合格的整条丢掉（损坏或未知的新格式不当作空汇总）；只有合格的空汇总才是真实的零。
 */
export const readLendingRecord = once(record => {
  const matched = ARCHIVE_ID.exec(String(record?.id ?? '')), body = record?.body;
  if (!matched || body?.v !== 1 || !Array.isArray(body.models) || !body.models.every(validName) || !Array.isArray(body.rows) || typeof body.incomplete !== 'boolean') return null;
  const models = lendingModels(body);
  if (!models) return null;
  const [, sourceId, year, month, part] = matched, [first, last] = partRange(part);
  const kept = new Map();
  body.rows.forEach((row, at) => {
    if (!Array.isArray(row) || row.length !== 8 || !row.every(value => Number.isSafeInteger(value) && value >= 0)) return;
    const [start, role, model, input, output, cacheRead, cacheWrite, turns] = row, day = new Date(start);
    if (start % 3_600_000 || role > 2 || model >= body.models.length || utcDate(start).slice(0, 7) !== `${year}-${month}` || day.getUTCDate() < first || day.getUTCDate() > last) return;
    kept.set(at, { start, role, model: models[model], input, output, cacheRead, cacheWrite, turns });
  });
  if (body.rows.length && !kept.size) return null;
  const { detail, peers, unresolved } = readPeerDetail(body, kept);
  const rows = [...kept].map(([at, row]) => ({ ...row, detail: unresolved?.has(at) ? 'unresolved' : detail, ...(peers && { peers: peers.get(at) ?? [] }), ...(unresolved?.has(at) && { unresolved: unresolved.get(at) }) }));
  return { sourceId, month: `${year}-${month}`, first, last, rows, detail: unresolved?.size ? 'unresolved' : detail, incomplete: body.incomplete };
});

/** 一条 `coda/token-today` 记录（v2、v3）：`{ sourceId, slotMs, windowStart, windowEnd, slots: [{ start, rows }] }`；窗口、槽位对不齐或不在窗口内的丢掉。 */
export function readTodayRecord(record) {
  const id = String(record?.id ?? ''), body = record?.body;
  if (!SOURCE_ID.test(id) || !READABLE_VERSIONS.includes(body?.v) || ![SLOT_MS, 3_600_000].includes(body.slotMs)) return null;
  if (body.normalized !== undefined && typeof body.normalized !== 'boolean') return null;
  const { slotMs, windowStart, windowEnd } = body;
  if (!Number.isSafeInteger(windowStart) || !Number.isSafeInteger(windowEnd) || windowStart % slotMs || windowEnd % slotMs || windowEnd <= windowStart || !body.slots || typeof body.slots !== 'object') return null;
  const slots = [];
  for (const [key, agents] of Object.entries(body.slots)) {
    const start = /^\d{1,16}$/.test(key) ? Number(key) : NaN;
    if (!Number.isSafeInteger(start) || start % slotMs || start < windowStart || start >= windowEnd) continue;
    slots.push({ start, rows: rowsOf(agents, body.v, body.normalized === true) });
  }
  return { sourceId: id, slotMs, windowStart, windowEnd, slots };
}

// 回执的 provider（提供机的 providerSourceId）：1～128 个字符，不含 `/` 与 NUL；完整的 id `<provider>/<day>` 另按 UTF-8 至多 256 字节算（字符数只是粗筛）。
const RECEIPT_PROVIDER = /^[^/\0]+$/, RECEIPT_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RECEIPT_PROVIDER_CHARS = 128, MAX_RECEIPT_ID_BYTES = 256;
const UTF8 = new TextEncoder();   // 本文件也在 WebView 里跑，没有 Node 的 Buffer

/**
 * 一条 `coda/resource-usage` 记录（root-only 签名，v1）：`{ sourceId, day, provider, items: [{ app, rows }] }`，`rows` 是统一的一行（槽起点记在 `start`，没有 Agent 与回合）。
 * 带 `cert`、`v` 不是 1、`unit` 不是 token、`provider` 不合格（1～128 字、不含 `/` 与 NUL）、`day` 不是合法的 UTC 日历日期、id 不是 `<provider>/<day>` 或超过 256 字节、
 * 或一个合格的 item 也没有（每一项都被丢掉了），返回 null；
 * 一个 item 的 `app` 不是字符串（空串是普通会话）、型号没有身份（`model` 的 i、a、s、u、m 都没有或有不合格的）或 `slots` 不合格（空、同一槽起点出现两次、
 * 不是 [start, input, output, cacheRead, cacheWrite]、计数不是非负安全整数、槽起点不对齐 30 分钟或不在这一天里）的整条丢掉。
 */
export const readResourceUsageRecord = once(record => {
  const body = record?.body, provider = body?.provider, day = body?.day;
  if (!record || 'cert' in record || body?.v !== 1 || body.unit !== 'token' || !Array.isArray(body.items)) return null;
  if (typeof provider !== 'string' || !RECEIPT_PROVIDER.test(provider) || Array.from(provider).length > MAX_RECEIPT_PROVIDER_CHARS) return null;
  if (typeof day !== 'string' || !RECEIPT_DAY.test(day) || record.id !== `${provider}/${day}` || UTF8.encode(record.id).length > MAX_RECEIPT_ID_BYTES) return null;
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isSafeInteger(dayStart) || utcDate(dayStart) !== day) return null;
  const items = [];
  for (const item of body.items) {
    if (!validName(item?.app) && item?.app !== '') continue;
    const identity = item.model && typeof item.model === 'object' ? wireRead({ ...item.model, n: [0, 0, 0, 0, 0, 0] }, true, { any: true }) : null;
    const slots = item.slots;
    if (!identity || !Array.isArray(slots) || !slots.length) continue;
    if (!slots.every(slot => Array.isArray(slot) && slot.length === 5 && slot.every(value => Number.isSafeInteger(value) && value >= 0) && slot[0] % SLOT_MS === 0 && slot[0] >= dayStart && slot[0] < dayStart + DAY_MS)
      || new Set(slots.map(slot => slot[0])).size !== slots.length) continue;
    const { api, asked, served, same, model } = identity;
    items.push({ app: item.app, rows: slots.map(([start, input, output, cacheRead, cacheWrite]) => ({ start, agent: null, api, asked, served, same, model, input, output, cacheRead, cacheWrite, turns: 0, reportedTurns: 0 })) });
  }
  return items.length ? { sourceId: provider, day, provider: cleanText(provider, MAX_RECEIPT_PROVIDER_CHARS), items } : null;
});

/**
 * 一条本机记账记录（`record: 'metered'`，见 buildMeteredBodies）或好友用本机模型服务的记录（`record: 'friend-use'`，项没有 app 与 agent）读回成 `{ provider, day, person, items: [{ app, rows }] }`：Agent 轮次的项 `app` 为 undefined、行带 `agent`；
 * 插件自报的项带 `app`、行的 `agent` 为 null；行同 readResourceUsageRecord 的一行，另带回合。`v`、`provider`、`day`、`person` 不合格整条丢弃（null）；
 * 一项的 app／Agent、型号身份或槽位（空、重复、不是 7 个非负安全整数、没对齐 30 分钟或不在这一天）不合格的丢掉这一项。
 */
export const readMeteredRecord = once(spec => {
  const body = spec?.body, provider = body?.provider, day = body?.day;
  if (body?.v !== 1 || !Array.isArray(body.items) || (body.person !== null && !validName(body.person))) return null;
  if (typeof provider !== 'string' || !RECEIPT_PROVIDER.test(provider) || Array.from(provider).length > MAX_RECEIPT_PROVIDER_CHARS || typeof day !== 'string' || !RECEIPT_DAY.test(day)) return null;
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isSafeInteger(dayStart) || utcDate(dayStart) !== day) return null;
  const items = [];
  for (const item of body.items) {
    const lanes = ['app', 'agent'].filter(key => item && typeof item === 'object' && key in item);
    if (!item || lanes.length !== (spec.record === 'friend-use' ? 0 : 1) || !lanes.every(key => validName(item[key]))) continue;
    const identity = item.model && typeof item.model === 'object' ? wireRead({ ...item.model, n: [0, 0, 0, 0, 0, 0] }, true, { any: true }) : null;
    const slots = item.slots;
    if (!identity || !Array.isArray(slots) || !slots.length || new Set(slots.map(slot => slot?.[0])).size !== slots.length
      || !slots.every(slot => Array.isArray(slot) && slot.length === FIELDS.length + 1 && slot.every(wholeCount) && slot[0] % SLOT_MS === 0 && slot[0] >= dayStart && slot[0] < dayStart + DAY_MS)) continue;
    const { api, asked, served, same, model } = identity;
    items.push({ app: item.app, rows: slots.map(([start, ...counts]) => ({ start, agent: item.agent ?? null, api, asked, served, same, model, ...countsOf(counts) })) });
  }
  return { provider, day, person: body.person, items };
});

/**
 * 同一 (author, kind, id) 的 `coda/resource-usage` 只留一条：`version` 大的；同 version 按 AIP-01 取 `sig` 十六进制字典序大的；
 * 再读成 `[{ author, version, read }]`，不合格的记录丢掉。提供机本地回执与好友镜像（可能是同一条，也可能是不同版本）合在一起交进来。
 */
// AIP-01 的先后：version 大的胜；同 version 取 sig 十六进制字典序大的。提供机本地预去重、镜像合并与榜单读取共用这一处。
export const outranksReceipt = (a, b) => a.version > b.version || (a.version === b.version && String(a.sig ?? '') > String(b.sig ?? ''));
/** 消费方签的资源消耗记录只接公开受众：`audience` 恰为 `["public"]`。 */
export const isPublicAudience = audience => Array.isArray(audience) && audience.length === 1 && audience[0] === 'public';
export function liveReceipts(records) {
  const newest = new Map();
  for (const record of records) {
    if (record?.kind !== RESOURCE_USAGE_KIND || typeof record.author !== 'string' || !record.author || !Number.isFinite(record.version)) continue;
    const key = JSON.stringify([record.author, record.kind, record.id]), seen = newest.get(key);
    if (!seen || outranksReceipt(record, seen)) newest.set(key, record);
  }
  return [...newest.values()].flatMap(record => { const read = readResourceUsageRecord(record); return read ? [{ author: record.author, version: record.version, read }] : []; });
}

// ——— 排行榜 ———

const total = c => c.input + c.output + c.cacheRead + c.cacheWrite;
export const compareEntries = (a, b) => b.totalTokens - a.totalTokens || b.turns - a.turns || (a.author < b.author ? -1 : a.author > b.author ? 1 : 0);

// 汇总里一个型号名下的请求项（asked、接口种类）；请求名取 asked，没有取旧标签、再取 served，所以历史上只有 served 的行与同名请求行是同一项。
const itemOf = cell => ({ asked: cell.asked, api: cell.api, ...Object.fromEntries(FIELDS.map(field => [field, cell[field]])), totalTokens: total(cell) });
const text = value => value ?? '';
const byCount = (a, b) => total(b) - total(a) || b.turns - a.turns;
const byName = (a, b) => (text(a) < text(b) ? -1 : text(a) > text(b) ? 1 : 0);

/**
 * 按型号名（modelName）聚合：同名的行合成一行，名下按请求项（asked、接口种类）分开列出，按 Agent 分开列出；轮数按 settleTurns 记在请求项上，
 * 型号行的轮数是它名下请求项之和，同一轮只算一次。`add` 收一行（`{ agent, api, asked, served, model, ...计数 }`），
 * `addModel` 收另一份 `result().models` 里的一项，合并多台、多个来源时用。
 * 给了 `bucketOf`（行的 `start` → 时间桶序号，见 trendBuckets）就在累加每一行的同时按桶记四项 Token 的合计：`series` 是 `Map<桶序号, Token>`，
 * `addSeries` 并入另一份，`result()` 多带一个 `series`；不给就不记。曲线的终点因此就是 `totalTokens`。
 * 日归档顶替的行（`archived`）只有整天的量、没有时刻，不在这里记，由 archiveSeries 另摊。
 */
export class Tally {
  constructor(bucketOf) { this.bucketOf = bucketOf; this.series = new Map(); this.sum = zero(); this.rows = new Map(); this.cells = new Map(); this.agents = new Map(); }
  add(row) {
    add(this.sum, row);
    if (this.bucketOf && !row.archived) { const bucket = this.bucketOf(row.start); this.series.set(bucket, (this.series.get(bucket) ?? 0) + total(row)); }
    const key = usageKey(row);
    if (!this.rows.has(key)) this.rows.set(key, { agent: row.agent ?? null, api: row.api ?? null, asked: row.asked ?? null, served: row.served ?? null, same: row.same ?? null, model: row.model ?? null, ...zero() });
    add(this.rows.get(key), row);
  }
  addSeries(series) { for (const [bucket, tokens] of series ?? []) this.series.set(bucket, (this.series.get(bucket) ?? 0) + tokens); }
  addModel(model) {
    add(this.sum, model);
    for (const item of model.items ?? []) this.put(this.cells, model.model, item.api, item.asked, item);
    for (const agent of model.agents ?? []) this.putAgent(this.agents, model.model, agent.agent, agent);
  }
  put(cells, name, api, asked, counts) {
    const key = JSON.stringify([name, api, asked]);
    if (!cells.has(key)) cells.set(key, { model: name, api, asked, ...zero() });
    add(cells.get(key), counts);
  }
  putAgent(agents, name, agent, counts) {
    const key = JSON.stringify([name, agent]);
    if (!agents.has(key)) agents.set(key, { model: name, agent, ...zero() });
    add(agents.get(key), counts);
  }
  get empty() { return FIELDS.every(field => this.sum[field] === 0); }
  result(onMove) {
    const cells = new Map([...this.cells].map(([key, cell]) => [key, { ...cell }]));
    const agents = new Map([...this.agents].map(([key, cell]) => [key, { ...cell }]));
    for (const row of settleTurns([...this.rows.values()], onMove)) {
      const name = modelName(row);
      this.put(cells, name, row.api, row.asked ?? row.model ?? row.served ?? null, row);
      this.putAgent(agents, name, row.agent ?? null, row);
    }
    const models = new Map();
    const modelOf = name => { if (!models.has(name)) models.set(name, { model: name, ...zero(), items: [], agents: [] }); return models.get(name); };
    for (const cell of cells.values()) {
      const model = modelOf(cell.model);
      add(model, cell);
      model.items.push(itemOf(cell));
    }
    for (const { model: name, agent, ...counts } of agents.values()) modelOf(name).agents.push({ agent, ...Object.fromEntries(FIELDS.map(field => [field, counts[field]])), totalTokens: total(counts) });
    const list = [...models.values()].map(model => ({ ...model, totalTokens: total(model),
      items: model.items.sort((a, b) => byCount(a, b) || byName(a.asked, b.asked) || byName(a.api, b.api)),
      agents: model.agents.sort((a, b) => byCount(a, b) || byName(a.agent, b.agent)) }))
      .sort((a, b) => byCount(a, b) || (a.model < b.model ? -1 : 1));
    return { ...this.sum, totalTokens: total(this.sum), models: list, ...(this.bucketOf && { series: new Map(this.series) }) };
  }
}

/** 汇总一批桶（本机自己的）。 */
export function summarizeBuckets(buckets, { from, to }) {
  const tally = new Tally();
  for (const bucket of buckets ?? []) if (bucket.start >= from && bucket.start < to) tally.add(rowOf(bucket));
  return tally.result();
}

// 每个 (author, id) 只取版本最新的一条，且只要某个 kind、认识的作者。
function latestOf(records, kind, known) {
  const latest = new Map();
  for (const record of records) {
    if (!record || record.kind !== kind || !known.has(record.author)) continue;
    const key = JSON.stringify([record.author, record.id]);
    if (!latest.has(key) || record.version > latest.get(key).version) latest.set(key, record);
  }
  return [...latest.values()];
}
const localRows = (buckets, from, to) => buckets.filter(bucket => bucket.start >= from && bucket.start < to).map(rowOf);

// 一台远端机器（author + sourceId）在 [from, to) 里的行。逐个 UTC 日选来源：
// - 这一日在查询窗口内的那一段 [max(from, 日零点), min(to, 日末))，完整落在曲线的 [windowStart, windowEnd) 里：取曲线槽位（精确到窗口边界）；
// - 窗口从日中开始且曲线覆盖起点时，即使尾部未同步也只取槽位，避免带入窗口前的用量；
// - 否则取符合条件的日归档，并排除这一日的曲线槽位，免得双计；
//   日归档只有整日，按「这一日过半在窗口内」算进来（过半不在窗口内的，归档不算，当日曲线槽位照常取）；
// - 没有日归档的日子，取曲线里落在窗口内的槽位。
function remoteRows({ days, today }, from, to, now = to - 1) {
  const rows = [], archived = new Set();
  for (const day of days) {
    const dayEnd = day.start + DAY_MS;
    if (day.start >= to || dayEnd <= from) continue;
    if (from > day.start) {
      if (today && today.windowStart <= from && today.windowEnd > from) continue;
      if (dayEnd > now && Math.min(to, dayEnd) - from < DAY_MS / 2) continue;
    } else if (today && today.windowStart <= day.start && today.windowEnd >= Math.min(to, dayEnd)) continue;
    // 已结束的 UTC 日按中点归属。当天从零点起查询时，早间也能用归档兜底。
    const middle = day.start + DAY_MS / 2;
    if (middle < from || (dayEnd <= now && middle >= to)) continue;
    archived.add(day.start);
    rows.push(...day.rows.map(row => ({ ...row, start: day.start, archived: true })));
  }
  for (const slot of today?.slots ?? []) {
    if (slot.start >= from && slot.start < to && !archived.has(Math.floor(slot.start / DAY_MS) * DAY_MS)) rows.push(...slot.rows.map(row => ({ ...row, start: slot.start })));
  }
  return rows;
}

// 趋势里被日归档顶替的那一天：整天的量不能记在 UTC 零点（会在那一刻出现台阶）。这个来源有曲线的话，这一天的曲线槽照各自的槽起点记；
// 归档量比这些槽多出的部分：曲线结束（windowEnd）落在这一天之内（曲线还没同步到这一天的后半），记进曲线 windowEnd 所在的桶，夹在窗口之内；
// 否则（没有曲线，或曲线和这一天错开：这一天在 windowEnd 之前就过完、多的是曲线窗口之前的用量，或在它之后才开始）记进 max(日零点, from) 所在的桶。槽比归档还多时多出的不记，总量始终等于归档量。
function archiveSeries(target, rows, from, to, bucketOf) {
  const series = new Map(), put = (at, tokens) => { const bucket = bucketOf(at); series.set(bucket, (series.get(bucket) ?? 0) + tokens); };
  const curve = target.today;
  for (const [day, list] of Map.groupBy(rows.filter(row => row.archived), row => row.start)) {
    let left = list.reduce((sum, row) => sum + total(row), 0);
    for (const slot of (curve?.slots ?? []).filter(slot => Math.floor(slot.start / DAY_MS) * DAY_MS === day).sort((a, b) => a.start - b.start)) {
      const used = Math.min(left, slot.rows.reduce((sum, row) => sum + total(row), 0));
      put(slot.start, used); left -= used;
    }
    put(curve && day <= curve.windowEnd && curve.windowEnd < day + DAY_MS ? Math.min(curve.windowEnd, to - 1) : Math.max(day, from), left);
  }
  return series;
}

// 回合沿用 Tally 在整个来源窗口里选定的归属，时间仍取请求发生的桶。
// 归档是上限，曲线只提供时间分布，不能拿另一个型号、Agent 或 Token 分项补差。
function distribute(target, rows, moves, from, to, emit) {
  const curve = target.today;
  const settled = row => {
    const dest = moves.get(usageKey(row));
    return dest ? { ...row, served: dest.served, same: dest.same, model: dest.model, asked: dest.asked } : row;
  };
  const days = new Map();
  for (const raw of rows) {
    const row = settled(raw);
    if (!row.archived) { emit(row); continue; }
    if (!days.has(row.start)) days.set(row.start, new Map());
    const cells = days.get(row.start), key = usageKey(row);
    if (cells.has(key)) add(cells.get(key), row);
    else cells.set(key, { ...row });
  }
  for (const [day, cells] of days) {
    for (const slot of (curve?.slots ?? []).filter(s => day <= s.start && s.start < day + DAY_MS).sort((a, b) => a.start - b.start)) {
      for (const raw of slot.rows) {
        const row = settled(raw), left = cells.get(usageKey(row));
        if (!left) continue;
        const part = { ...left, start: slot.start };
        const silent = Math.min(unreported(row), unreported(left));
        for (const field of FIELDS) part[field] = Math.min(row[field], left[field]);
        part.reportedTurns = Math.min(part.turns - silent, left.reportedTurns);   // 分项各自截断会让报了的比回合多：先对没报的
        for (const field of FIELDS) left[field] -= part[field];
        emit(part);
      }
    }
    const start = curve && day <= curve.windowEnd && curve.windowEnd < day + DAY_MS ? Math.min(curve.windowEnd, to - 1) : Math.max(day, from);
    for (const left of cells.values()) emit({ ...left, start });
  }
}

/**
 * 熟人消耗榜。
 * - `selfAuthor` 用最新的 `localBuckets`（可按 `person` 切片），再并上同一作者名下其他 `sourceId`（别的设备）的记录；
 *   本机的 `selfSourceId` 和换成机器 ID 之前留下的 `excludedSourceIds` 在同作者记录里一律跳过，不重复计。
 * - 好友（和自己的其他设备）按 `author` + `sourceId` 汇总：`dayRecords`（coda/token-day）与 `todayRecords`（coda/token-today）按窗口拼接，
 *   同一 (author, id) 只取版本最新的一条。
 * - `person` 只切本机桶：远端记录里没有人的标签。
 * - 只认 `selfAuthor` 和 `friends` 里出现过的作者。
 * 按总 Token 降序，平局按回合数降序、再按 author 升序。
 * `sources` 是每个 (author, sourceId) 的合计 `{ author, sourceId, local, ...合计与分模型 }`：`local` 是这台自己的本机数据；`todayVersion` 是这个来源当天曲线记录（coda/token-today）的版本，没有这条记录就没有这个字段。
 * `localBuckets` 为 null 表示本机用量没读到：不交出本机来源。多台机器读到同一批记录时，页面按它去重（见 merge.mjs）。
 * 给了 `onUsage`，按来源结算后逐桶交出目录用量与回执 (author, sourceId, row, app)。
 * 给了 `bucketOf`，每个来源和每个作者的结果多带按时间桶的 Token（Tally 的 `series`），作者的是它名下各来源的合计。
 * 每个作者带 `shared`（本人，或有设备记录：开了设备用量分享）与 `hasReceipts`（持有消费方签的 `coda/resource-usage` 回执）：回执只让人上榜，不算「分享了设备用量」，两者分开记。
 */
export function aggregateLeaderboard({ selfAuthor, selfSourceId, excludedSourceIds = [], localBuckets = [], dayRecords = [], todayRecords = [], receipts = [], friends = [], from, to, now, person, bucketOf, onUsage }) {
  const known = new Set(friends.map(friend => friend?.author).filter(author => typeof author === 'string' && author));
  if (selfAuthor) known.add(selfAuthor);
  // 本机用量没读到（localBuckets 为 null）时，没有本机数据可以优先：自己发布过的副本照常算，也不交出本机来源。
  const excluded = new Set(localBuckets ? [selfSourceId, ...excludedSourceIds] : excludedSourceIds);

  const tallies = new Map([...known].map(author => [author, new Tally(bucketOf)]));
  const shared = new Set(), receiptAuthors = new Set();   // shared：开了设备用量分享（有设备记录）的作者；receiptAuthors：持有已签回执的作者，只管上榜，不算分享
  const localTally = new Tally(bucketOf);
  if (selfAuthor && localBuckets) for (const row of localRows(filterBucketsByPerson(localBuckets, person), from, to)) localTally.add(row);

  const sources = new Map();
  const source = (author, sourceId) => {
    if (author === selfAuthor && excluded.has(sourceId)) return null;
    const key = JSON.stringify([author, sourceId]);
    if (!sources.has(key)) sources.set(key, { author, sourceId, days: [], today: null, todayVersion: null });
    return sources.get(key);
  };
  // 换拆法（整月 ↔ 半月 ↔ 周）时，新旧块可能同时被读到：同一 (author, sourceId, UTC 日) 只采用版本最大的那条记录里的。
  const dayOwner = new Map();
  for (const record of latestOf(dayRecords, DAY_ARCHIVE_KIND, known)) {
    const read = readArchiveRecord(record), target = read && source(record.author, read.sourceId);
    if (!target) continue;
    for (const day of read.days) {
      const key = JSON.stringify([record.author, read.sourceId, day.date]);
      if (!dayOwner.has(key) || record.version > dayOwner.get(key).version) dayOwner.set(key, { version: record.version, target, day });
    }
  }
  for (const { target, day } of dayOwner.values()) target.days.push(day);
  for (const record of latestOf(todayRecords, TODAY_CURVE_KIND, known)) {
    const read = readTodayRecord(record), target = read && source(record.author, read.sourceId);
    if (target) { target.today = read; if (Number.isFinite(record.version)) target.todayVersion = record.version; }
  }
  // 每个 (作者, 来源) 的合计也交出去：多台机器各自读到同一批记录，页面按它去重后再按作者汇总。
  // 回合在每个来源（设备）内部先结算，再并入作者合计：同一作者的多台设备不混在一起结算回合。
  const breakdown = [];
  if (selfAuthor && localBuckets) {
    const result = localTally.result();
    for (const model of result.models) tallies.get(selfAuthor).addModel(model);
    tallies.get(selfAuthor).addSeries(localTally.series);
    breakdown.push({ author: selfAuthor, sourceId: selfSourceId, local: true, ...result });
  }
  for (const target of sources.values()) {
    shared.add(target.author);
    const tally = new Tally(bucketOf), rows = remoteRows(target, from, to, now);
    for (const row of rows) tally.add(row);
    if (bucketOf) tally.addSeries(archiveSeries(target, rows, from, to, bucketOf));
    const moves = onUsage && new Map();
    const result = tally.result(onUsage && ((row, dest) => moves.set(usageKey(row), dest)));
    if (onUsage) distribute(target, rows, moves, from, to, row => onUsage(target.author, target.sourceId, row));
    for (const model of result.models) tallies.get(target.author).addModel(model);
    tallies.get(target.author).addSeries(tally.series);
    breakdown.push({ author: target.author, sourceId: target.sourceId, local: false, ...(target.todayVersion === null ? {} : { todayVersion: target.todayVersion }), ...result });
  }

  // 消费方签的资源消耗记录（liveReceipts 的结果）与本机记账（readMeteredRecord 的结果，同样的 `{ author, read, source? }`）：槽位按槽起点并入时间窗，和作者自己设备的用量叠加（来源不同，不双计）；
  // 同时按应用（`app`，空串是普通会话；本机记账的 Agent 轮次没有 app，不分）分开汇总。`source` 是本机记账那台的来源 ID，交给 onUsage 认设备。
  const apps = new Map();
  for (const [author, group] of Map.groupBy(receipts.filter(receipt => known.has(receipt.author)), receipt => receipt.author)) {
    const tally = new Tally(bucketOf), byApp = new Map();
    for (const { read, source = null } of group) for (const item of read.items) for (const row of item.rows) {
      if (row.start < from || row.start >= to) continue;
      tally.add(row);
      onUsage?.(author, source, row, item.app);
      if (item.app === undefined) continue;   // 本机记账里的 Agent 轮次没有应用标签，不进 apps
      if (!byApp.has(item.app)) byApp.set(item.app, new Tally());
      byApp.get(item.app).add(row);
    }
    receiptAuthors.add(author);
    const result = tally.result();
    for (const model of result.models) tallies.get(author).addModel(model);
    tallies.get(author).addSeries(tally.series);
    apps.set(author, [...byApp].map(([app, one]) => ({ app, ...one.result() })).sort((a, b) => b.totalTokens - a.totalTokens || (a.app < b.app ? -1 : a.app > b.app ? 1 : 0)));
  }

  const entries = [...tallies].map(([author, tally]) => ({ author, self: author === selfAuthor, shared: author === selfAuthor || shared.has(author), hasReceipts: receiptAuthors.has(author), ...tally.result(), ...(apps.get(author)?.length && { apps: apps.get(author) }) })).sort(compareEntries);
  entries.forEach((entry, index) => { entry.rank = index + 1; });
  return { from, to, entries, sources: breakdown };
}

/**
 * 当天曲线：[range.from, range.to) 按 slotMs 切成有序槽位（没用量的槽也在，值全 0），每槽 `{ start, totalTokens, input, output, cacheRead, cacheWrite, turns, reportedTurns }`。
 * 本机用最新的 `localBuckets`（可按 `person` 切片），再并上同作者其他设备的 `todayRecords`（coda/token-today）；`selfSourceId` 与 `excludedSourceIds` 的一律跳过。
 * 返回 `{ curve, byAuthor }`：`curve` 是本机作者（本机加其他设备）的曲线，`byAuthor` 是 selfAuthor 与 `friends` 各自的曲线。
 * 外来槽位按槽起点落进包含它的输出槽；落在窗口外的丢掉。
 */
export function aggregateTodayCurve({ selfAuthor, selfSourceId, excludedSourceIds = [], localBuckets = [], todayRecords = [], friends = [], range, slotMs = SLOT_MS, person }) {
  const { from, to } = range;
  const authors = new Set([...friends.map(friend => friend?.author).filter(author => typeof author === 'string' && author), ...(selfAuthor ? [selfAuthor] : [])]);
  const grid = () => { const slots = []; for (let start = from; start < to; start += slotMs) slots.push({ start, ...zero() }); return slots; };
  const curves = new Map([...authors, null].map(author => [author, grid()]));
  const place = (author, start, row) => {
    if (start < from || start >= to) return;
    add(curves.get(author)[Math.floor((start - from) / slotMs)], row);
  };
  for (const bucket of filterBucketsByPerson(localBuckets, person)) place(selfAuthor ?? null, bucket.start, Object.fromEntries(FIELDS.map(field => [field, counter(bucket[field])])));
  const excluded = new Set([selfSourceId, ...excludedSourceIds]);
  for (const record of latestOf(todayRecords, TODAY_CURVE_KIND, authors)) {
    const read = readTodayRecord(record);
    if (!read || (record.author === selfAuthor && excluded.has(read.sourceId))) continue;
    for (const slot of read.slots) for (const row of slot.rows) place(record.author, slot.start, row);
  }
  const finish = slots => slots.map(slot => ({ start: slot.start, totalTokens: total(slot), ...Object.fromEntries(FIELDS.map(field => [field, slot[field]])) }));
  return { curve: finish(curves.get(selfAuthor ?? null)), byAuthor: Object.fromEntries([...authors].map(author => [author, finish(curves.get(author))])) };
}

// ——— 时间范围 ———

export { RANGES, SLOT_MS, rangeWindow } from './time-window.mjs';

/**
 * 趋势图的时间桶：`starts` 是各桶的起点（升序），`indexOf(start)` 把一行的 `start` 归入桶（取起点不晚于它的最后一个桶，早于窗口的归入第一个），给 Tally 的 `bucketOf`。
 * 今天：从 `from`（当地零点）起每 SLOT_MS 一桶，到包含 `to - 1` 的那一桶；超限的记录是 60 分钟一槽，按槽起点落进 30 分钟桶。
 * 近 7 天、近 30 天：每个当地日期一桶；日归档的行记在 UTC 零点上，落进它在当地的那一天。
 * 止于此刻的窗口 `to` 是此刻加 1 毫秒：刚好从此刻开始的桶还没有内容，不放；窗口至少有一个桶。
 */
export function trendBuckets(range, from, to) {
  const starts = [];
  if (range === 'today' || range.granularity === 'slot') for (let start = from; start < to - 1 || !starts.length; start += SLOT_MS) starts.push(start);
  else {
    const first = new Date(from);
    for (let day = 0, start = from; start < to - 1 || !starts.length; start = new Date(first.getFullYear(), first.getMonth(), first.getDate() + ++day).getTime()) starts.push(start);
  }
  const indexOf = start => { let low = 0, high = starts.length - 1; while (low < high) { const middle = (low + high + 1) >> 1; if (starts[middle] <= start) low = middle; else high = middle - 1; } return low; };
  return { starts, indexOf };
}

// Only apply a verified correction to the exact local snapshot it was made for.
// If even one native report arrives later, discard the correction for that bucket.
export function recoverBuckets(buckets, sourceId, recovery) {
  if (!sourceId || recovery?.sourceId !== sourceId || !Array.isArray(recovery.buckets)) return buckets;
  const byKey = new Map();
  for (const row of recovery.buckets) {
    // Reject a damaged snapshot as a whole, including rows outside today's curve.
    if (!wholeCount(row?.start) || row.start % BUCKET_MS || typeof row.agent !== 'string' ||
        typeof row.person !== 'string' || typeof row.asked !== 'string' ||
        !FIELDS.every(field => wholeCount(row.before?.[field])) ||
        !wholeCount(row.recovered) || !row.recovered || row.before.reportedTurns + row.recovered > row.before.turns ||
        ![row.input, row.output, row.cacheRead, row.cacheWrite].every(wholeCount) ||
        !total(row) || !wholeCount(total(row) + total(row.before)) || byKey.has(BUCKET_KEY(row)))
      throw new Error('用量补算记录无效或重复，取消补算并保留上次结果');
    byKey.set(BUCKET_KEY(row), row);
  }
  return buckets.map(bucket => {
    const row = byKey.get(BUCKET_KEY(bucket));
    if (!row || !FIELDS.every(field => row.before[field] === bucket[field])) return bucket;
    const { input, output, cacheRead, cacheWrite } = row;
    return { ...bucket, input: bucket.input + input, output: bucket.output + output,
      cacheRead: bucket.cacheRead + cacheRead, cacheWrite: bucket.cacheWrite + cacheWrite,
      reportedTurns: bucket.reportedTurns + row.recovered };
  });
}

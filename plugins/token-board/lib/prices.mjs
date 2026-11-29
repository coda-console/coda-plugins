// 型号价格：LiteLLM 公开价目表的筛选、型号匹配、各台价格记录的合并与金额计算。纯函数，不碰 Node 的 API，页面和模块、单测都加载它。
//
// 价格表 `{ "<键>": [input, output, cacheRead, cacheWrite] }`，单位是每百万 Token 的美元；键是 LiteLLM 的键（`claude-opus-5-5`、`gemini/gemini-4-neon`）。
// 价格记录（协议 token-board/usage@1 的 record: 'prices'）是各台按榜单上出现过的型号名查出来的一小份：`models` 的键是型号名（lib/usage.mjs 的 modelName）。

import { DAY_ARCHIVE_KIND, MAX_BODY_BYTES, TODAY_CURVE_KIND, USAGE_RECORD_KIND, modelName, readArchiveRecord, readTodayRecord, readUsageRecord } from './usage.mjs';

export const PRICE_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
// 官方厂商：同一型号有它们的条目就只用它们的价，azure、bedrock、vertex_ai、openrouter、perplexity 这类转售或代理的价只在没有官方价时兜底。
export const OFFICIAL_PROVIDERS = ['anthropic', 'openai', 'gemini', 'xai', 'deepseek', 'moonshot', 'zai', 'dashscope', 'mistral'];
// LiteLLM 价目表里说明各字段写法的占位条目，不是型号。
const PLACEHOLDER = 'sample_spec';
// 按型号名补厂商前缀试时的顺序（anthropic、openai 的键没有前缀）。
const KEY_PREFIXES = ['gemini/', 'xai/', 'deepseek/', 'moonshot/', 'zai/', 'dashscope/', 'mistral/'];
const DATE_SUFFIX = /(?:[-@]\d{8}|-\d{4}-\d{2}-\d{2})$/;

// 每 Token 美元 → 每百万 Token 美元（去掉浮点尾巴）；不是非负数就是 null。
const perMillion = value => (typeof value === 'number' && value >= 0 ? Number((value * 1e6).toPrecision(10)) : null);

/** LiteLLM 原始价目表 → 官方价格表：只留官方厂商的条目；input 或 output 缺价的丢掉，缓存读、缓存写缺价按 0。 */
export function officialTable(raw) {
  const table = {};
  for (const [key, entry] of Object.entries(raw ?? {})) {
    if (!OFFICIAL_PROVIDERS.includes(entry?.litellm_provider)) continue;
    const [input, output, cacheRead, cacheWrite] = [entry.input_cost_per_token, entry.output_cost_per_token, entry.cache_read_input_token_cost, entry.cache_creation_input_token_cost].map(perMillion);
    if (input !== null && output !== null) table[key] = [input, output, cacheRead ?? 0, cacheWrite ?? 0];
  }
  return table;
}

// 一组报价的中位数（偶数个取中间两个的平均）。
function median(values) {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return Number((sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2).toPrecision(10));
}

/**
 * 转售商兜底价：按官方表（officialTable 的结果）走完 resolvePrice 的四步仍查不到的型号名（键里最后一个 `/` 之后的部分），
 * 取各家转售商报价的中位数。input、output 都有价的条目才算数；同一家（litellm_provider）常按区域各报一条、多是在基础价上加价，
 * 所以同一型号同一家先合成一条，每项取这家的最低价；再跨家四项各取各的中位数，缓存价缺失的那家不参与那一项，全都缺就按 0。
 * 键是这个裸型号名，所以 resolvePrice 不用改：官方四步都没命中时，去前缀那一步正好落到这里。
 */
export function resaleTable(raw, official) {
  const quotes = new Map();
  for (const [key, entry] of Object.entries(raw ?? {})) {
    if (key === PLACEHOLDER || !entry || OFFICIAL_PROVIDERS.includes(entry.litellm_provider)) continue;
    const quote = [entry.input_cost_per_token, entry.output_cost_per_token, entry.cache_read_input_token_cost, entry.cache_creation_input_token_cost].map(perMillion);
    if (quote[0] === null || quote[1] === null) continue;
    const bare = key.slice(key.lastIndexOf('/') + 1);
    if (!quotes.has(bare)) quotes.set(bare, new Map());
    const byProvider = quotes.get(bare), seen = byProvider.get(entry.litellm_provider);
    byProvider.set(entry.litellm_provider, seen ? seen.map((value, field) => (value === null ? quote[field] : quote[field] === null ? value : Math.min(value, quote[field]))) : quote);
  }
  const table = {};
  for (const [bare, byProvider] of quotes) {
    if (resolvePrice(bare, official)) continue;
    table[bare] = [0, 1, 2, 3].map(field => { const values = [...byProvider.values()].map(quote => quote[field]).filter(value => value !== null); return values.length ? median(values) : 0; });
  }
  return table;
}

/** 拉到的价目表 → 模块用的价格表：官方条目，加上只有转售商报价的型号的兜底价（resaleTable）。 */
export function priceTable(raw) {
  const official = officialTable(raw);
  return { ...official, ...resaleTable(raw, official) };
}

function lookup(name, table) {
  const bare = name.slice(name.lastIndexOf('/') + 1);
  const key = [name, bare, ...KEY_PREFIXES.map(prefix => prefix + bare)].find(candidate => Object.hasOwn(table, candidate));
  return key === undefined ? null : table[key];
}

/**
 * 型号名 → `[input, output, cacheRead, cacheWrite]`（每百万 Token 美元）；查不到是 null，不猜。依次试，命中就停：
 * ① 精确匹配表里的键；② 去掉最后一个 `/` 之前的前缀再精确匹配；③ 对去掉前缀的名字依次加厂商前缀试；④ 去掉日期后缀后再来一遍 ①～③。
 */
export function resolvePrice(name, table) {
  return lookup(name, table) ?? (DATE_SUFFIX.test(name) ? lookup(name.replace(DATE_SUFFIX, ''), table) : null);
}

/** 一批记录（本机用量或镜像的记录：`{ kind, id, body }`）里出现过的型号名 → Token 用量。 */
export function usedModels(records) {
  const used = new Map();
  for (const record of records) {
    const rows = record.kind === DAY_ARCHIVE_KIND ? (readArchiveRecord(record)?.days ?? []).flatMap(day => day.rows)
      : record.kind === TODAY_CURVE_KIND ? (readTodayRecord(record)?.slots ?? []).flatMap(slot => slot.rows)
        : record.kind === USAGE_RECORD_KIND ? (readUsageRecord(record, { from: -Infinity, to: Infinity })?.rows ?? []) : [];
    for (const row of rows) used.set(modelName(row), (used.get(modelName(row)) ?? 0) + row.input + row.output + row.cacheRead + row.cacheWrite);
  }
  return used;
}

const bytesOf = text => new TextEncoder().encode(text).length;

/**
 * 这台的价格记录 `{ record: 'prices', source, fetchedAt, models }`：`models` 只放 used（型号名 → Token 用量）里查得到价的型号，按名字排序（内容一样记录就一样）。
 * 超过 maxBytes 时按 Token 用量从小到大丢掉型号。
 */
export function buildPriceRecord({ used, table, source, fetchedAt, maxBytes = MAX_BODY_BYTES }) {
  const priced = [...used].flatMap(([name, tokens]) => { const price = resolvePrice(name, table); return price ? [{ name, tokens, price }] : []; })
    .sort((a, b) => b.tokens - a.tokens || (a.name < b.name ? -1 : 1));
  let size = bytesOf(JSON.stringify({ record: 'prices', source, fetchedAt, models: {} }));
  const kept = [];
  for (const entry of priced) {
    size += bytesOf(`${JSON.stringify(entry.name)}:${JSON.stringify(entry.price)},`);
    if (size > maxBytes) break;
    kept.push(entry);
  }
  return { record: 'prices', source, fetchedAt, models: Object.fromEntries(kept.sort((a, b) => (a.name < b.name ? -1 : 1)).map(({ name, price }) => [name, price])) };
}

/** 各台的价格记录合成一张 `{ 型号名: 价格 }`：同名型号 litellm 的优先于内置的，同来源的取 fetchedAt 最新的。 */
export function mergePrices(records) {
  const best = new Map();
  for (const { source, fetchedAt, models } of records) {
    const rank = [source === 'litellm' ? 1 : 0, fetchedAt ?? 0];
    for (const [name, price] of Object.entries(models)) {
      const old = best.get(name)?.rank;
      if (!old || rank[0] > old[0] || (rank[0] === old[0] && rank[1] > old[1])) best.set(name, { rank, price });
    }
  }
  return Object.fromEntries([...best].map(([name, { price }]) => [name, price]));
}

/** 一组用量按价格折成美元；价格是 `[input, output, cacheRead, cacheWrite]`（每百万 Token）。 */
export const costOf = (counts, price) => (counts.input * price[0] + counts.output * price[1] + counts.cacheRead * price[2] + counts.cacheWrite * price[3]) / 1e6;

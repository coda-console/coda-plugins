// 红包计价用的型号价格：自带与 Token 消耗榜（plugins/token-board/lib/prices.mjs）同一套价表解析与查价规则和同一份内置快照（lib/prices-builtin.json），
// 不依赖本机装没装 Token 消耗榜。两边的规则与快照须一起改（test/plugins/friends/prices.test.mjs 核对一致）。
//
// 价格表 `{ "<键>": [input, output, cacheRead, cacheWrite] }`，单位是每百万 Token 的美元；键是 LiteLLM 的键（`claude-opus-5-5`、`gemini/gemini-4-neon`）。
// 计价的唯一整数单位是微美元（1 USD = 1_000_000）：每百万 Token 美元 × Token 数正好是微美元。
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const MODELS_DEV_URL = 'https://models.dev/api.json';
export const PRICE_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
export const OFFICIAL_PROVIDERS = ['anthropic', 'openai', 'gemini', 'xai', 'deepseek', 'moonshot', 'zai', 'dashscope', 'mistral'];
export const MICRO_USD = 1_000_000;
// 查不到价的型号不按 $0 计：按带版本号的保守兜底费率（每百万 Token 美元，取主流旗舰档的高位）计，账本记下版本与冻结的单价。
export const FALLBACK_PRICE_VERSION = 'v1';
export const FALLBACK_RATES = Object.freeze([15, 75, 1.5, 18.75]);
export const PRICE_REFRESH_MS = 24 * 60 * 60 * 1000;
const PRICE_TIMEOUT_MS = 60_000;
const BUILTIN = new URL('./prices-builtin.json', import.meta.url);

export const KIMI_K31_PRO = 'moonshot/kimi-k3.1-pro';
// ---- 原始型号归并：与 Token 消耗榜 plugins/token-board/lib/usage.mjs 的同名几项逐字同源（插件须自包含，不能跨插件 import；
// test/plugins/friends/prices.test.mjs 核对两份一致），两边须一起改。 ----
const MODEL_NAME_ALIASES = new Map([
  ['kimi-code/k3.1-pro', KIMI_K31_PRO],
  ['opencode-go/kimi-k3.1-pro', KIMI_K31_PRO],
]);
// 免费来源的后缀：`-free`、`:free`（大小写不敏感，只剥一次）与同名的付费型号是同一个模型，归并进基础型号一行；只认这一个白名单后缀，
// 不做通用前缀退化（`-mini`、`-pro`、`-flash`、`-highspeed`、`-thinking`、版本号都是别的型号）。剥完的名字必须还是个型号：最后一个 `/` 之后
// 那一段非空、末尾不是分隔符（`-`、`:`、`/`）或空白，所以 `-free`、`provider/:free`、`foo--free`、`foo:-free` 原样返回；裸词 `free`、`my-free-model` 本就不匹配。
const FREE_SUFFIX = /[-:]free$/i;
export function stripFreeSuffix(name) {
  if (typeof name !== 'string' || !name) return name;
  const matched = FREE_SUFFIX.exec(name);
  if (!matched) return name;
  const base = name.slice(0, matched.index);
  return base.slice(base.lastIndexOf('/') + 1) && !/[-:/\s]$/.test(base) ? base : name;
}
/** 只套精确的全局型号别名，不剥后缀：已经归并过的名字（同型号映射的 `same`、`normalized` 的借用记录、价格键）用它，严格幂等。 */
export const aliasModelName = name => MODEL_NAME_ALIASES.get(name) ?? name;
/**
 * 原始（未经映射、未归并）型号 ID 的归并名：精确别名最先；否则**只剥一次** `-free`／`:free` 后缀，剥完再查一次别名
 * （`kimi-code/k3.1-pro:free` → `kimi-code/k3.1-pro` → `moonshot/kimi-k3.1-pro`）。已归并的名字不能再过它，否则 `x-free-free` 会被剥第二次。
 */
export function canonicalModelName(name) {
  if (MODEL_NAME_ALIASES.has(name)) return MODEL_NAME_ALIASES.get(name);
  const base = stripFreeSuffix(name);
  return base === name ? name : MODEL_NAME_ALIASES.get(base) ?? base;
}

/**
 * 一行归并用的型号名：依次取 `served`、`same`、`asked`、旧标签 `model` 或服务接口种类。原始 ID（`served`、`asked`、`model`、接口种类）套精确别名并单次剥 `-free`／`:free`；
 * 同型号映射给出的 `same` 已是最终名字（含用户显式写下的、带后缀的名字，和写成自身表示不归并的名字），只套精确别名，不再剥后缀。
 * `same` 只在本机行取数时（markSame）或读到别人记录里的 `u` 时才有，
 * 展开的请求项仍是原始 `asked` 与接口种类（不改写，`-free`／`:free` 的原请求 ID 照旧作为子项）。
 */
export const modelName = row => {
  if (row.served != null) return canonicalModelName(row.served);
  if (row.same != null) return aliasModelName(row.same);
  return canonicalModelName(row.asked ?? row.model ?? row.api);
};
// ---- 原始型号归并到此为止 ----

const PLACEHOLDER = 'sample_spec';
const DATE_SUFFIX = /(?:[-@]\d{8}|-\d{4}-\d{2}-\d{2})$/;
const TIER_SUFFIX = /(?:-(?:xhigh|high|medium|low|minimal|thinking))+$/i;
// 只有已知用这套档位命名的供应方（官方前缀）与模型族才剥尾缀：别家独立的新型号（如 `other/custom-high`）即使表里有 `other/custom` 也不剥，按未计价处理。
const TIER_PROVIDERS = new Set(['anthropic', 'openai', 'google', 'gemini', 'antigravity']);
const TIER_FAMILY = /^(?:gemini|claude|gpt|o[134])-/i;
const tierBase = name => (TIER_PROVIDERS.has(fold(name.slice(0, Math.max(name.indexOf('/'), 0)))) || TIER_FAMILY.test(bareOf(name)) ? name.replace(TIER_SUFFIX, '') : name);
const fold = name => name.toLowerCase();
const bareOf = name => name.slice(name.lastIndexOf('/') + 1);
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

function median(values) {
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return Number((sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2).toPrecision(10));
}

/** 转售商兜底价：官方表查不到的裸型号名取各家转售商报价的中位数（同 token-board 的 resaleTable）。 */
export function resaleTable(raw, official) {
  const quotes = new Map();
  for (const [key, entry] of Object.entries(raw ?? {})) {
    if (key === PLACEHOLDER || !entry || OFFICIAL_PROVIDERS.includes(entry.litellm_provider)) continue;
    const quote = [entry.input_cost_per_token, entry.output_cost_per_token, entry.cache_read_input_token_cost, entry.cache_creation_input_token_cost].map(perMillion);
    if (quote[0] === null || quote[1] === null) continue;
    const bare = fold(bareOf(key));
    if (!bare || listed(bare, official)) continue;
    if (!quotes.has(bare)) quotes.set(bare, new Map());
    const byProvider = quotes.get(bare), seen = byProvider.get(entry.litellm_provider);
    byProvider.set(entry.litellm_provider, seen ? seen.map((value, field) => (value === null ? quote[field] : quote[field] === null ? value : Math.min(value, quote[field]))) : quote);
  }
  const table = {};
  for (const [bare, byProvider] of quotes) {
    if (listed(bare, official)) continue;
    table[bare] = [0, 1, 2, 3].map(field => { const values = [...byProvider.values()].map(quote => quote[field]).filter(value => value !== null); return values.length ? median(values) : 0; });
  }
  return table;
}

/** 拉到的 LiteLLM 价目表 → 价格表：官方条目加只有转售商报价的型号的兜底价。 */
export function priceTable(raw) {
  const official = officialTable(raw);
  return { ...official, ...resaleTable(raw, official) };
}

export const MODELS_DEV_PROVIDERS = ['anthropic', 'openai', 'google', 'xai', 'deepseek', 'moonshotai', 'zai', 'alibaba', 'mistral', 'minimax'];
const rate = value => Number.isFinite(value) && value >= 0 ? value : null;
/** Models.dev 价目表 → 价格表（订阅计划的零价占位不算）。 */
export function modelsDevTable(raw) {
  const entries = [];
  for (const [provider, entry] of Object.entries(raw ?? {})) {
    for (const [model, item] of Object.entries(entry?.models ?? {})) {
      const cost = item?.cost;
      const input = rate(cost?.input), output = rate(cost?.output);
      if (input === null || output === null || (input === 0 && output === 0)) continue;
      entries.push([`${provider}/${model}`, [input, output, rate(cost.cache_read) ?? 0, rate(cost.cache_write) ?? 0]]);
    }
  }
  return Object.fromEntries(entries);
}

const indexes = new WeakMap();
function indexOf(table) {
  let found = indexes.get(table);
  if (found) return found;
  const byTail = new Map(), byKey = new Map();
  for (const key of Object.keys(table)) {
    const foldedKey = fold(key), same = byKey.get(foldedKey);
    if (same) same.push(key);
    else byKey.set(foldedKey, [key]);
    const tail = fold(bareOf(key));
    if (!tail) continue;
    const list = byTail.get(tail);
    if (list) list.push(key);
    else byTail.set(tail, [key]);
  }
  found = { byTail, byKey };
  indexes.set(table, found);
  return found;
}

function rankOf(key, queryTail, providers) {
  const slash = key.indexOf('/'), provider = slash === -1 ? '' : key.slice(0, slash);
  const at = providers.indexOf(provider);
  const band = at !== -1 ? at : slash === -1 ? providers.length : providers.length + 1;
  return band * 2 + (bareOf(key) === queryTail ? 0 : 1);
}

// 命中的键；查不到是 null。
function lookupKey(name, table, providers) {
  if (Object.hasOwn(table, name)) return name;
  const index = indexOf(table);
  const sameKey = index.byKey.get(fold(name));
  if (sameKey) {
    const folded = fold(name);
    return sameKey.find(item => item === folded) ?? sameKey.slice().sort()[0];
  }
  const queryTail = bareOf(name);
  const keys = index.byTail.get(fold(queryTail));
  if (!keys) return null;
  let best = null, bestRank = Infinity;
  for (const key of keys) {
    const rank = rankOf(key, queryTail, providers);
    if (rank < bestRank || (rank === bestRank && (best === null || key < best))) { best = key; bestRank = rank; }
  }
  return best;
}

const MODEL_ALIASES = {
  'kimi-code/kimi-for-coding': 'kimi-k2.8-preview',
  'kimi-code/kimi-for-coding-highspeed': 'kimi-k2.7-code-highspeed',
  'kimi-code/k3': 'moonshot/kimi-k3',
  'kimi-code/k3-256k': 'moonshot/kimi-k3',
  'kimi-code/k3.1-pro-highspeed': 'moonshot/kimi-k3.1-pro-highspeed',
};

// ①～④（同 token-board）：名字本身、去日期后缀、精确别名。返回 { key, via }，查不到是 null。
function listed(name, table, providers = OFFICIAL_PROVIDERS) {
  if (name === KIMI_K31_PRO) return Object.hasOwn(table, name) ? { key: name, via: 'exact' } : null;
  const key = lookupKey(name, table, providers) ?? (DATE_SUFFIX.test(name) ? lookupKey(name.replace(DATE_SUFFIX, ''), table, providers) : null);
  if (key !== null) return { key, via: 'exact' };
  return Object.hasOwn(MODEL_ALIASES, name) && Object.hasOwn(table, MODEL_ALIASES[name]) ? { key: MODEL_ALIASES[name], via: 'alias' } : null;
}

/**
 * 跨几张价表两阶段查价（同 token-board 的 resolveAcross）：`sources` 按优先级排 `[{ table, providers }]`，先在各表查名字本身（①～④），
 * 都没命中才剥推理档位尾缀再按同一优先级查（剥尾缀命中的算别名）。命中给 `{ at, key, via, price }`，查不到是 null。
 */
export function resolveAcross(name, sources) {
  const base = tierBase(name);
  for (const candidate of base && base !== name ? [name, base] : [name]) {
    for (const [at, { table, providers }] of sources.entries()) {
      const found = listed(candidate, table, providers);
      if (found) return { at, key: found.key, via: candidate === name ? found.via : 'alias', price: table[found.key] };
    }
  }
  return null;
}

/** 型号名 → `[input, output, cacheRead, cacheWrite]`（每百万 Token 美元）；查不到是 null。规则同 token-board 的 resolvePrice。 */
export function resolvePrice(name, table, providers = OFFICIAL_PROVIDERS) {
  return resolveAcross(name, [{ table, providers }])?.price ?? null;
}

export const resolveModelsDevPrice = (name, table) => resolvePrice(name, table, MODELS_DEV_PROVIDERS);

/** 内置快照的价格来源：`{ version, table }`。 */
export async function builtinPrices() {
  return { version: 'builtin', table: JSON.parse(await readFile(BUILTIN, 'utf8')) };
}

async function fetchTable(fetch, url, parse) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(PRICE_TIMEOUT_MS) });
    if (!response.ok) return null;
    const table = parse(await response.json());
    return Object.keys(table).length ? table : null;
  } catch { return null; }
}

// 拉到的表的版本：来源名加表内容的摘要，两个来源各管各的，内容不变版本就不变。
const versionOf = (source, table) => `${source}:${createHash('sha256').update(JSON.stringify(table)).digest('hex').slice(0, 16)}`;

/**
 * 价格来源：内存里一份 `{ version, table, modelsDev: { version, table } | null }`，主价源（LiteLLM，没有时是内置快照）与副价源（Models.dev）
 * 各有自己的版本；`dir` 给了就把拉到的表缓存在 `dir/prices.json`。
 * `refresh()` 直接经 HTTPS 拉 LiteLLM 与 Models.dev（一天最多一次，`force` 不受限）；哪一路拉不到就留着那一路已有的表与版本，主价源没有缓存就是内置快照。
 */
// 非空、每项都是四个有限非负数的价格表。
const isTable = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0
  && Object.values(value).every(price => Array.isArray(price) && price.length === 4 && price.every(rate => Number.isFinite(rate) && rate >= 0));
// 缓存里的 Models.dev 副表：`{ version, table }`；旧缓存直接存的是价格表，读时补上按内容算的版本；别的形状当作没有。
function cachedModelsDev(saved) {
  if (typeof saved?.version === 'string' && isTable(saved.table)) return { version: saved.version, table: saved.table };
  return isTable(saved) ? { version: versionOf('models.dev', saved), table: saved } : null;
}

export function createPriceSource({ fetch = globalThis.fetch, dir = null, now = Date.now } = {}) {
  const file = dir && join(dir, 'prices.json');
  let current = null, attemptedAt = null;

  async function load() {
    if (current) return current;
    // 缓存缺失、JSON 损坏或主表不是合法价格表都当作没有缓存，回退内置快照；之后 refresh() 照常覆写。
    let saved = null;
    if (file) try { saved = JSON.parse(await readFile(file, 'utf8')); } catch {}
    if (typeof saved?.version === 'string' && isTable(saved.table)) {
      attemptedAt = Number.isFinite(saved.attemptedAt) ? saved.attemptedAt : null;
      current = { version: saved.version, table: saved.table, modelsDev: cachedModelsDev(saved.modelsDev) };
    } else current = { ...await builtinPrices(), modelsDev: null };
    return current;
  }

  async function refresh({ force = false } = {}) {
    await load();
    if (!force && attemptedAt !== null && now() - attemptedAt < PRICE_REFRESH_MS) return current;
    attemptedAt = now();
    const [table, modelsDev] = await Promise.all([fetchTable(fetch, PRICE_URL, priceTable), fetchTable(fetch, MODELS_DEV_URL, modelsDevTable)]);
    current = { ...current, ...(table ? { version: versionOf('litellm', table), table } : {}),
      ...(modelsDev ? { modelsDev: { version: versionOf('models.dev', modelsDev), table: modelsDev } } : {}) };
    if (file) {
      try {
        await mkdir(dir, { recursive: true });
        await writeFile(`${file}.tmp`, JSON.stringify({ attemptedAt, ...current }));
        await rename(`${file}.tmp`, file);
      } catch {}
    }
    return current;
  }

  return { current: load, refresh };
}

const COUNTS = ['input', 'output', 'cacheRead', 'cacheWrite'];

/**
 * 一轮用量按型号计价：`usage` 是 `{ input, output, cacheRead, cacheWrite }`（非负整数 Token），`modelIdentity` 是型号名或 `{ served, asked, model }`，
 * `priceTable` 是 `{ version, table, modelsDev?: { version, table } }`（createPriceSource 的结果）。主表与 Models.dev 一起两阶段查（resolveAcross），返回
 * `{ microUsd, priceSource: 'exact' | 'alias' | 'fallback', priceVersion, resolvedModel, rates }`：`priceVersion` 是命中的那张表的版本，
 * `microUsd` 向上取整，`rates` 是冻结的单价。
 * 查不到价的型号按 FALLBACK_RATES 计，不按 $0。
 */
export function estimateTurnMicroUsd(usage, modelIdentity, priceTable) {
  for (const field of COUNTS) {
    if (!Number.isSafeInteger(usage?.[field] ?? 0) || (usage?.[field] ?? 0) < 0) throw new TypeError(`usage.${field} 须是非负整数`);
  }
  // 与 Token 消耗榜一样先归并原始型号（精确别名、单次剥 `-free`／`:free`）再查价。
  const merged = typeof modelIdentity === 'string' ? canonicalModelName(modelIdentity) : modelName(modelIdentity ?? {});
  const name = typeof merged === 'string' ? merged : '';
  const sources = [{ version: priceTable.version, table: priceTable.table },
    ...(priceTable.modelsDev ? [{ ...priceTable.modelsDev, providers: MODELS_DEV_PROVIDERS }] : [])];
  const found = name ? resolveAcross(name, sources) : null;
  const rates = Object.freeze([...(found ? found.price : FALLBACK_RATES)]);
  const raw = COUNTS.reduce((sum, field, at) => sum + (usage[field] ?? 0) * rates[at], 0);
  return {
    microUsd: Math.ceil(Number(raw.toPrecision(12))),
    priceSource: found ? found.via : 'fallback',
    priceVersion: found ? sources[found.at].version : `fallback:${FALLBACK_PRICE_VERSION}`,
    resolvedModel: found ? found.key : null,
    rates,
  };
}

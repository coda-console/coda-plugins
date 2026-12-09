// 型号价格：LiteLLM 公开价目表的筛选、型号匹配、各台价格记录的合并与金额计算。纯函数，不碰 Node 的 API，页面和模块、单测都加载它。
//
// 价格表 `{ "<键>": [input, output, cacheRead, cacheWrite] }`，单位是每百万 Token 的美元；键是 LiteLLM 的键（`claude-opus-5-5`、`gemini/gemini-4-neon`）。
// 价格记录（协议 token-board/usage@1 的 record: 'prices'）是各台按榜单上出现过的型号名查出来的一小份：`models` 的键是型号名（lib/usage.mjs 的 modelName）。

import { DAY_ARCHIVE_KIND, KIMI_K31_PRO, LENDING_SYNC_KIND, MAX_BODY_BYTES, TODAY_CURVE_KIND, USAGE_RECORD_KIND, aliasModelName, canonicalModelName, modelName, readArchiveRecord, readLendingRecord, readTodayRecord, readUsageRecord, lendingModels } from './usage.mjs';

export const MODELS_DEV_URL = 'https://models.dev/api.json';
export const PRICE_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
// 官方厂商：同一型号有它们的条目就只用它们的价，azure、bedrock、vertex_ai、openrouter、perplexity 这类转售或代理的价只在没有官方价时兜底。
export const OFFICIAL_PROVIDERS = ['anthropic', 'openai', 'gemini', 'xai', 'deepseek', 'moonshot', 'zai', 'dashscope', 'mistral'];
// LiteLLM 价目表里说明各字段写法的占位条目，不是型号。
const PLACEHOLDER = 'sample_spec';
const DATE_SUFFIX = /(?:[-@]\d{8}|-\d{4}-\d{2}-\d{2})$/;
// 榜上的型号名跟供应商无关。对价时只看各家价目表键自己写下的最后一段，大小写折成同一种；不把厂商前缀拼到名字上试。
const fold = name => name.toLowerCase();
const bareOf = name => name.slice(name.lastIndexOf('/') + 1);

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
 * 转售商兜底价：按官方表（officialTable 的结果）走完 resolvePrice 的 ①～④ 仍查不到的型号名（键里最后一个 `/` 之后的部分），
 * 取各家转售商报价的中位数。input、output 都有价的条目才算数；同一家（litellm_provider）常按区域各报一条、多是在基础价上加价，
 * 所以同一型号同一家先合成一条，每项取这家的最低价；再跨家四项各取各的中位数，缓存价缺失的那家不参与那一项，全都缺就按 0。
 * 键是这个裸型号名的小写：resolvePrice 按各家公布的最后一段对上时，大小写不同的写法（`GLM-5.4` 与 `glm-5.4`）是同一个型号。
 * 官方已经公布了这个型号（含大小写不同）就不再兜底。别名是精确全名匹配，不会落到这里的裸名上。
 */
export function resaleTable(raw, official) {
  const quotes = new Map();
  for (const [key, entry] of Object.entries(raw ?? {})) {
    if (key === PLACEHOLDER || !entry || OFFICIAL_PROVIDERS.includes(entry.litellm_provider)) continue;
    const quote = [entry.input_cost_per_token, entry.output_cost_per_token, entry.cache_read_input_token_cost, entry.cache_creation_input_token_cost].map(perMillion);
    if (quote[0] === null || quote[1] === null) continue;
    const bare = fold(bareOf(key));
    if (!bare || resolveListed(bare, official)) continue;
    if (!quotes.has(bare)) quotes.set(bare, new Map());
    const byProvider = quotes.get(bare), seen = byProvider.get(entry.litellm_provider);
    byProvider.set(entry.litellm_provider, seen ? seen.map((value, field) => (value === null ? quote[field] : quote[field] === null ? value : Math.min(value, quote[field]))) : quote);
  }
  const table = {};
  for (const [bare, byProvider] of quotes) {
    if (resolveListed(bare, official)) continue;
    table[bare] = [0, 1, 2, 3].map(field => { const values = [...byProvider.values()].map(quote => quote[field]).filter(value => value !== null); return values.length ? median(values) : 0; });
  }
  return table;
}

/** 拉到的价目表 → 模块用的价格表：官方条目，加上只有转售商报价的型号的兜底价（resaleTable）。 */
export function priceTable(raw) {
  const official = officialTable(raw);
  return { ...official, ...resaleTable(raw, official) };
}

// Models.dev 已经以美元每百万 Token 报价。订阅计划的零价占位不能拿来估算 API 用量。
export const MODELS_DEV_PROVIDERS = ['anthropic', 'openai', 'google', 'xai', 'deepseek', 'moonshotai', 'zai', 'alibaba', 'mistral', 'minimax'];
const rate = value => Number.isFinite(value) && value >= 0 ? value : null;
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

// 同一张表反复查（一次计价要过全部用过的型号）。键是表对象本身，表换了自然失效。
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

// 多家用同一段型号名公布时：白名单厂商按 OFFICIAL_PROVIDERS 的顺序（zai 先于 dashscope），没有前缀的官方键次之，其余最后；同档优先大小写与查询一致的。
function rankOf(key, queryTail, providers) {
  const slash = key.indexOf('/'), provider = slash === -1 ? '' : key.slice(0, slash);
  const at = providers.indexOf(provider);
  const band = at !== -1 ? at : slash === -1 ? providers.length : providers.length + 1;
  return band * 2 + (bareOf(key) === queryTail ? 0 : 1);
}

function lookup(name, table, providers) {
  if (Object.hasOwn(table, name)) return table[name];
  const index = indexOf(table);
  // 完整键只差大小写时仍是这一条，不能落到别家同名的裸型号上（dashscope/GLM-5.2 不能改用 zai 的价）。
  const sameKey = index.byKey.get(fold(name));
  if (sameKey) {
    const folded = fold(name);
    const key = sameKey.find(item => item === folded) ?? sameKey.slice().sort()[0];
    return table[key];
  }
  const queryTail = bareOf(name);
  const keys = index.byTail.get(fold(queryTail));
  if (!keys) return null;
  let best = null, bestRank = Infinity;
  for (const key of keys) {
    const rank = rankOf(key, queryTail, providers);
    if (rank < bestRank || (rank === bestRank && (best === null || key < best))) { best = key; bestRank = rank; }
  }
  return best === null ? null : table[best];
}

// 型号别名：本机 Agent 上报的型号名 → LiteLLM 公开价目表里等价的公开型号名，只做精确全名匹配。
// Kimi Code 本机的模型 ID 与公开表不同名：k3、k3-256k（256K 内同模型结果）、k3.1-pro-highspeed 对应 moonshot 官方条目，
// 目标写全键锁定到 moonshot，别的白名单厂商若有同名条目不取；kimi-for-coding（K2.8 Preview）与 kimi-for-coding-highspeed
// （K2.7 Code HighSpeed）没有官方条目，目标是转售商报价的裸名（resaleTable 的键）。内置快照没有对应价时查不到、照旧未计价。
// 别名只在上面的原路径查不到时才试，目标键精确查表，缺失就是 null，不走裸型号名那一档。
const MODEL_ALIASES = {
  'kimi-code/kimi-for-coding': 'kimi-k2.8-preview',
  'kimi-code/kimi-for-coding-highspeed': 'kimi-k2.7-code-highspeed',
  'kimi-code/k3': 'moonshot/kimi-k3',
  'kimi-code/k3-256k': 'moonshot/kimi-k3',
  'kimi-code/k3.1-pro-highspeed': 'moonshot/kimi-k3.1-pro-highspeed',
};

// 供应方与推理档位的尾缀（Antigravity 的 `gemini-4-carbon-high`、`claude-opus-4-6-thinking`，可连写成 `-thinking-high`）：同一型号的不同档位按基础型号计价。
const TIER_SUFFIX = /(?:-(?:xhigh|high|medium|low|minimal|thinking))+$/i;
// 只有已知用这套档位命名的供应方（官方前缀）与模型族才剥尾缀：别家独立的新型号（如 `other/custom-high`）即使表里有 `other/custom` 也不剥，按未计价处理。
const TIER_PROVIDERS = new Set(['anthropic', 'openai', 'google', 'gemini', 'antigravity']);
const TIER_FAMILY = /^(?:gemini|claude|gpt|o[134])-/i;
const tierBase = name => (TIER_PROVIDERS.has(fold(name.slice(0, Math.max(name.indexOf('/'), 0)))) || TIER_FAMILY.test(bareOf(name)) ? name.replace(TIER_SUFFIX, '') : name);

// ①～④：名字本身（含去日期后缀与精确别名）在表里的价。
function resolveListed(name, table, providers = OFFICIAL_PROVIDERS) {
  // K3.1 Pro 的归并名也是 Moonshot 的报价键，缺价时不借用其他厂商的同名报价。
  if (name === KIMI_K31_PRO) return Object.hasOwn(table, name) ? table[name] : null;
  return lookup(name, table, providers)
    ?? (DATE_SUFFIX.test(name) ? lookup(name.replace(DATE_SUFFIX, ''), table, providers) : null)
    ?? (Object.hasOwn(MODEL_ALIASES, name) && Object.hasOwn(table, MODEL_ALIASES[name]) ? table[MODEL_ALIASES[name]] : null);
}

/**
 * 跨几张价表查价（`sources` 按优先级排：`[{ table, providers }]`，providers 省略为 OFFICIAL_PROVIDERS），分两阶段：
 * 先按优先级在各表里查名字本身（①～④，不剥档位尾缀），都没命中才剥掉推理档位尾缀（TIER_SUFFIX）再按同一优先级查一遍。
 * 这样副表里带尾缀的完整型号报价优先于主表剥尾缀后的基础型号价。命中给 `{ at, price }`（at 是 sources 里的下标），查不到是 null。
 */
export function resolveAcross(name, sources) {
  const base = tierBase(name);
  for (const candidate of base && base !== name ? [name, base] : [name]) {
    for (const [at, { table, providers }] of sources.entries()) {
      const price = resolveListed(candidate, table, providers);
      if (price) return { at, price };
    }
  }
  return null;
}

/**
 * 型号名 → `[input, output, cacheRead, cacheWrite]`（每百万 Token 美元）；查不到是 null，不猜。依次试，命中就停：
 * ① 精确匹配表里的键，大小写不同的同一条完整键也算命中；② 取最后一个 `/` 之后的型号名，对上各家键里已经写下的同一段（大小写不同算同一个；
 *    多家都写了时按 OFFICIAL_PROVIDERS 的顺序，没有前缀的官方键次之）；③ 去掉日期后缀后再来一遍 ①～②；
 * ④ 名字在 MODEL_ALIASES 里有精确别名时，取表里以别名目标为键的条目（精确查表，目标键缺失就是 null，不走 ①～②）；
 * ⑤ 以上都没命中时，已知用档位命名的供应方与模型族（tierBase）剥掉推理档位尾缀（TIER_SUFFIX）再来一遍 ①～④，别家型号不剥。表里写了带尾缀的完整型号（如独立定价的 `-thinking`）就在 ①～④ 命中，不会降成基础型号。
 * 榜上展示的名字不变，仍是用量里的型号名，不改写成哪一家的键。
 */
export function resolvePrice(name, table, providers = OFFICIAL_PROVIDERS) {
  return resolveAcross(name, [{ table, providers }])?.price ?? null;
}

export const resolveModelsDevPrice = (name, table) => resolvePrice(name, table, MODELS_DEV_PROVIDERS);

/**
 * 一批记录里出现过的型号名 → Token 用量：本机用量或镜像的记录（`{ kind, id, body }`，含 coda/token-lending），
 * 和这台自己的 `lending` 记录（`{ record: 'lending', body }`，见 lending.mjs 的 lendingBody）；只出现在借用里的型号也要能对价。
 */
export function usedModels(records) {
  const used = new Map();
  const note = (name, tokens) => used.set(name, (used.get(name) ?? 0) + tokens);
  for (const record of records) {
    if (record.record === 'lending') {
      const models = lendingModels(record.body);
      if (!models) continue;
      for (const row of record.body.rows ?? []) note(models[row[4]] ?? 'unknown', row[5] + row[6] + row[7] + row[8]);
      continue;
    }
    if (record.kind === LENDING_SYNC_KIND) {
      for (const row of readLendingRecord(record)?.rows ?? []) note(row.model, row.input + row.output + row.cacheRead + row.cacheWrite);
      continue;
    }
    const rows = record.kind === DAY_ARCHIVE_KIND ? (readArchiveRecord(record)?.days ?? []).flatMap(day => day.rows)
      : record.kind === TODAY_CURVE_KIND ? (readTodayRecord(record)?.slots ?? []).flatMap(slot => slot.rows)
        : record.kind === USAGE_RECORD_KIND ? (readUsageRecord(record, { from: -Infinity, to: Infinity })?.rows ?? []) : [];
    for (const row of rows) note(modelName(row), row.input + row.output + row.cacheRead + row.cacheWrite);
  }
  return used;
}

const bytesOf = text => new TextEncoder().encode(text).length;

/**
 * 这台的价格记录 `{ record: 'prices', source, fetchedAt, models }`：`models` 只放 used（型号名 → Token 用量）里查得到价的型号，按名字排序（内容一样记录就一样）。
 * 超过 maxBytes 时按 Token 用量从小到大丢掉型号。
 */
export function buildPriceRecord({ used, table, source, fetchedAt, resolve = resolvePrice, maxBytes = MAX_BODY_BYTES }) {
  const priced = [...used].flatMap(([name, tokens]) => { const price = resolve(name, table); return price ? [{ name, tokens, price }] : []; })
    .sort((a, b) => b.tokens - a.tokens || (a.name < b.name ? -1 : 1));
  let size = bytesOf(JSON.stringify({ record: 'prices', source, fetchedAt, normalized: true, models: {} }));
  const kept = [];
  for (const entry of priced) {
    size += bytesOf(`${JSON.stringify(entry.name)}:${JSON.stringify(entry.price)},`);
    if (size > maxBytes) break;
    kept.push(entry);
  }
  return { record: 'prices', source, fetchedAt, normalized: true, models: Object.fromEntries(kept.sort((a, b) => (a.name < b.name ? -1 : 1)).map(({ name, price }) => [name, price])) };
}

/** 各台的价格记录合成一张 `{ 型号名: 价格 }`：按 LiteLLM、内置、Models.dev 的顺序取，同来源取最新，同时间优先取归并名下的价格；旧记录（没有 `normalized`）的键先按原始名归并。 */
export function mergePrices(records) {
  const best = new Map();
  for (const { source, fetchedAt, models, normalized } of records) {
    // `normalized: true`（0.14.2 起）：键已是榜单上最终的型号名，只套精确别名；没有这个字段的旧记录补做一次原始名的归并（`other-free` 的非零价归到 `other`）。字段不是布尔的整条跳过。
    if (normalized !== undefined && typeof normalized !== 'boolean') continue;
    const keyOf = normalized === true ? aliasModelName : canonicalModelName;
    const priority = ['models.dev', 'builtin', 'litellm'].indexOf(source), at = fetchedAt ?? 0;
    for (const [name, price] of Object.entries(models)) {
      const key = keyOf(name), canonical = key === name, old = best.get(key);
      // 旧记录里 `x:free`／`x-free` 四项全零的价（升级前的机器发的转售商免费条目）不能凭较新的时间盖掉基础型号的正常报价，也不能给没有报价的基础型号造出假 $0；规范键本身为 0 的官方免费型号照旧保留。
      if (!canonical && price.every(rate => rate === 0)) continue;
      if (!old || priority > old.priority || (priority === old.priority && (at > old.at || (at === old.at && canonical && !old.canonical)))) {
        best.set(key, { priority, at, canonical, price });
      }
    }
  }
  return Object.fromEntries([...best].map(([name, { price }]) => [name, price]));
}

/** 一组用量按价格折成美元；价格是 `[input, output, cacheRead, cacheWrite]`（每百万 Token）。 */
export const costOf = (counts, price) => (counts.input * price[0] + counts.output * price[1] + counts.cacheRead * price[2] + counts.cacheWrite * price[3]) / 1e6;

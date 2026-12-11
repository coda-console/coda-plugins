// 查价与原始型号归并的纯核心：Token 消耗榜（plugins/token-board/lib/price-core.mjs）与好友插件（plugins/friends/lib/price-core.mjs）各放一份，
// 两份逐字节一致（插件须自包含、各自发布，不能跨插件 import；test/plugins/friends/prices.test.mjs 核对），只能一起改。
// 纯函数，不碰 Node 的 API：页面、模块与单测都加载它。
//
// 价格表 `{ "<键>": [input, output, cacheRead, cacheWrite] }`，单位是每百万 Token 的美元；键是 LiteLLM 的键（`claude-opus-5-5`、`gemini/gemini-4-neon`）。

// ——— 原始型号归并 ———

export const KIMI_K31_PRO = 'moonshot/kimi-k3.1-pro';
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

// ——— 价表 ———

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

/** 非空、每项都是四个有限非负数的价格表。 */
export const isTable = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0
  && Object.values(value).every(price => Array.isArray(price) && price.length === 4 && price.every(rate => Number.isFinite(rate) && rate >= 0));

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

/** 拉到的价目表 → 模块用的价格表：官方条目，加上只有转售商报价的型号的兜底价（resaleTable）。 */
export function priceTable(raw) {
  const official = officialTable(raw);
  return { ...official, ...resaleTable(raw, official) };
}

// Models.dev 已经以美元每百万 Token 报价。订阅计划的零价占位不能拿来估算 API 用量。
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

// ——— 查价 ———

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

// 多家用同一段型号名公布时：白名单厂商按 providers 的顺序（zai 先于 dashscope），没有前缀的官方键次之，其余最后；同档优先大小写与查询一致的。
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
  // 完整键只差大小写时仍是这一条，不能落到别家同名的裸型号上（dashscope/GLM-5.2 不能改用 zai 的价）。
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

// ①～④：名字本身（含去日期后缀与精确别名）在表里命中的键。给 `{ key, via }`（via 是 exact 或 alias），查不到是 null。
function listed(name, table, providers = OFFICIAL_PROVIDERS) {
  // K3.1 Pro 的归并名也是 Moonshot 的报价键，缺价时不借用其他厂商的同名报价。
  if (name === KIMI_K31_PRO) return Object.hasOwn(table, name) ? { key: name, via: 'exact' } : null;
  // 带日期后缀的型号（`typesafe/jev-1.14-20261014`）剥掉后缀再查；价目表常把它记成补丁版本键（`typesafe/jev-1.14.0`），所以再试一次加 `.0` 的。
  const dated = () => { const base = name.replace(DATE_SUFFIX, ''); return lookupKey(base, table, providers) ?? lookupKey(`${base}.0`, table, providers); };
  const key = lookupKey(name, table, providers) ?? (DATE_SUFFIX.test(name) ? dated() : null);
  if (key !== null) return { key, via: 'exact' };
  return Object.hasOwn(MODEL_ALIASES, name) && Object.hasOwn(table, MODEL_ALIASES[name]) ? { key: MODEL_ALIASES[name], via: 'alias' } : null;
}

/**
 * 跨几张价表查价（`sources` 按优先级排：`[{ table, providers }]`，providers 省略为 OFFICIAL_PROVIDERS），分两阶段：
 * 先按优先级在各表里查名字本身（①～④，不剥档位尾缀），都没命中才剥掉推理档位尾缀（TIER_SUFFIX）再按同一优先级查一遍（剥尾缀命中的算别名）。
 * 这样副表里带尾缀的完整型号报价优先于主表剥尾缀后的基础型号价。命中给 `{ at, key, via, price }`（at 是 sources 里的下标），查不到是 null。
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

/**
 * 型号名 → `[input, output, cacheRead, cacheWrite]`（每百万 Token 美元）；查不到是 null，不猜。依次试，命中就停：
 * ① 精确匹配表里的键，大小写不同的同一条完整键也算命中；② 取最后一个 `/` 之后的型号名，对上各家键里已经写下的同一段（大小写不同算同一个；
 *    多家都写了时按 OFFICIAL_PROVIDERS 的顺序，没有前缀的官方键次之）；③ 去掉日期后缀后再来一遍 ①～②（再试一次加 `.0` 的补丁版本键，如 `jev-1.14-20261014` 对 `jev-1.14.0`）；
 * ④ 名字在 MODEL_ALIASES 里有精确别名时，取表里以别名目标为键的条目（精确查表，目标键缺失就是 null，不走 ①～②）；
 * ⑤ 以上都没命中时，已知用档位命名的供应方与模型族（tierBase）剥掉推理档位尾缀（TIER_SUFFIX）再来一遍 ①～④，别家型号不剥。表里写了带尾缀的完整型号（如独立定价的 `-thinking`）就在 ①～④ 命中，不会降成基础型号。
 * 榜上展示的名字不变，仍是用量里的型号名，不改写成哪一家的键。
 */
export function resolvePrice(name, table, providers = OFFICIAL_PROVIDERS) {
  return resolveAcross(name, [{ table, providers }])?.price ?? null;
}

export const resolveModelsDevPrice = (name, table) => resolvePrice(name, table, MODELS_DEV_PROVIDERS);

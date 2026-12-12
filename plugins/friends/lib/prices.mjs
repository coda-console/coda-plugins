// 红包计价用的型号价格：价表解析、型号归并与查价都在 lib/price-core.mjs（与 Token 消耗榜的 plugins/token-board/lib/price-core.mjs 逐字节一致），
// 内置快照（lib/prices-builtin.json）也与它同一份，不依赖本机装没装 Token 消耗榜；这里只留红包专有的：价源拉取与缓存、冻结扣款与兜底费率。
//
// 计价的唯一整数单位是微美元（1 USD = 1_000_000）：每百万 Token 美元 × Token 数正好是微美元。
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { MODELS_DEV_PROVIDERS, canonicalModelName, isTable, modelName, modelsDevTable, priceTable, resolveAcross } from './price-core.mjs';

export * from './price-core.mjs';

export const MODELS_DEV_URL = 'https://models.dev/api.json';
export const PRICE_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';
export const MICRO_USD = 1_000_000;
// 查不到价的型号不按 $0 计：按带版本号的保守兜底费率（每百万 Token 美元，取主流旗舰档的高位）计，账本记下版本与冻结的单价。
export const FALLBACK_PRICE_VERSION = 'v1';
export const FALLBACK_RATES = Object.freeze([15, 75, 1.5, 18.75]);
export const PRICE_REFRESH_MS = 24 * 60 * 60 * 1000;
const PRICE_TIMEOUT_MS = 60_000;
const BUILTIN = new URL('./prices-builtin.json', import.meta.url);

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
    const builtin = await builtinPrices();
    if (typeof saved?.version === 'string' && isTable(saved.table)) {
      attemptedAt = Number.isFinite(saved.attemptedAt) ? saved.attemptedAt : null;
      // A previously cached builtin snapshot must not mask the newly shipped one.
      const primary = saved.version === 'builtin' ? builtin : { version: saved.version, table: saved.table };
      current = { ...primary, builtin, modelsDev: cachedModelsDev(saved.modelsDev) };
    } else current = { ...builtin, builtin, modelsDev: null };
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
        const { version, table, modelsDev } = current;
        await writeFile(`${file}.tmp`, JSON.stringify({ attemptedAt, version, table, modelsDev }));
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
 * `priceTable` 是 `{ version, table, builtin?, modelsDev? }`。主表、内置快照和 Models.dev 一起两阶段查（resolveAcross），返回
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
    ...(priceTable.builtin && priceTable.version !== 'builtin' ? [priceTable.builtin] : []),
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

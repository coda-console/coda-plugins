// 型号价格：价目表的筛选与型号匹配在 lib/price-core.mjs（与好友插件的 plugins/friends/lib/price-core.mjs 逐字节一致）；这里只留看板专有的：
// 各台价格记录的生成与合并、金额计算。纯函数，不碰 Node 的 API，页面和模块、单测都加载它。
//
// 价格记录（协议 token-board/usage@1 的 record: 'prices'）是各台按榜单上出现过的型号名查出来的一小份：`models` 的键是型号名（lib/usage.mjs 的 modelName）。

import { aliasModelName, canonicalModelName, modelName, resolvePrice } from './price-core.mjs';
import { DAY_ARCHIVE_KIND, LENDING_SYNC_KIND, MAX_BODY_BYTES, RESOURCE_USAGE_KIND, TODAY_CURVE_KIND, readArchiveRecord, readMeteredRecord, readResourceUsageRecord, readLendingRecord, readTodayRecord, lendingModels } from './usage.mjs';

export { MODELS_DEV_PROVIDERS, OFFICIAL_PROVIDERS, modelsDevTable, officialTable, priceTable, resaleTable, resolveAcross, resolveModelsDevPrice, resolvePrice } from './price-core.mjs';

export const MODELS_DEV_URL = 'https://models.dev/api.json';
export const PRICE_URL = 'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

/**
 * 一批记录里出现过的型号名 → Token 用量：本机用量或镜像的记录（`{ kind, id, body }`，含 coda/token-lending），
 * 和这台自己的 `lending` 记录（`{ record: 'lending', body }`，见 lending.mjs 的 lendingBody）、本机记账（`{ record: 'metered', body }`）、好友用本机模型服务的（`{ record: 'friend-use', body }`）；只出现在借用里的型号也要能对价。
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
    const metered = ['metered', 'friend-use'].includes(record.record);
    if (record.kind === RESOURCE_USAGE_KIND || metered) {
      for (const row of ((metered ? readMeteredRecord(record) : readResourceUsageRecord(record))?.items ?? []).flatMap(item => item.rows)) note(modelName(row), row.input + row.output + row.cacheRead + row.cacheWrite);
      continue;
    }
    const rows = record.kind === DAY_ARCHIVE_KIND ? (readArchiveRecord(record)?.days ?? []).flatMap(day => day.rows)
      : record.kind === TODAY_CURVE_KIND ? (readTodayRecord(record)?.slots ?? []).flatMap(slot => slot.rows) : [];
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

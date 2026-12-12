// 好友插件自带的价表（红包计价）：与 Token 消耗榜同一份内置快照、同一套查价规则；档位尾缀归并、完整键优先；微美元计价与保守兜底；HTTPS 拉取失败回退内置快照。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import * as friends from '../../../plugins/friends/lib/prices.mjs';
import * as board from '../../../plugins/token-board/lib/prices.mjs';
import * as boardUsage from '../../../plugins/token-board/lib/usage.mjs';
import { LITELLM } from '../token-board/litellm.mjs';

const { FALLBACK_PRICE_VERSION, FALLBACK_RATES, MODELS_DEV_URL, PRICE_URL, createPriceSource, estimateTurnMicroUsd, priceTable, resolvePrice } = friends;
const FRIENDS_SNAPSHOT = new URL('../../../plugins/friends/lib/prices-builtin.json', import.meta.url);
const BOARD_SNAPSHOT = new URL('../../../plugins/token-board/lib/prices-builtin.json', import.meta.url);
const builtin = JSON.parse(readFileSync(FRIENDS_SNAPSHOT, 'utf8'));

test('the built-in snapshot is byte for byte the one Token board ships', () => {
  assert.deepEqual(readFileSync(FRIENDS_SNAPSHOT), readFileSync(BOARD_SNAPSHOT));
});

test('the price core is byte for byte the one Token board ships', () => {
  assert.deepEqual(readFileSync(new URL('../../../plugins/friends/lib/price-core.mjs', import.meta.url)),
    readFileSync(new URL('../../../plugins/token-board/lib/price-core.mjs', import.meta.url)));
});

test('the module is self-contained: no import reaches outside the friends plugin', () => {
  for (const file of ['prices.mjs', 'price-core.mjs']) {
    const source = readFileSync(new URL(`../../../plugins/friends/lib/${file}`, import.meta.url), 'utf8');
    for (const [, from] of source.matchAll(/\bfrom\s+'([^']+)'/g)) assert.ok(from.startsWith('node:') || from.startsWith('./'), from);
  }
  // 价核心是纯模块：Token 消耗榜的页面也加载它，不能有任何 import。
  assert.doesNotMatch(readFileSync(new URL('../../../plugins/friends/lib/price-core.mjs', import.meta.url), 'utf8'), /^\s*(import|export\s+[^;]*\bfrom\b)/m);
});

test('the tables and the lookups agree with Token board on every snapshot key, tier variant and fixture name', () => {
  assert.deepEqual(friends.OFFICIAL_PROVIDERS, board.OFFICIAL_PROVIDERS);
  assert.deepEqual(priceTable(LITELLM), board.priceTable(LITELLM));
  assert.deepEqual(friends.officialTable(LITELLM), board.officialTable(LITELLM));
  const names = [...Object.keys(builtin), ...Object.keys(LITELLM),
    'gemini-4-carbon-high', 'claude-opus-4-6-thinking', 'claude-opus-4-6-thinking-high', 'gpt-6.2-sol-xhigh', 'kimi-code/k3', 'kimi-code/k3.1-pro-highspeed',
    'claude-opus-5-5-20261015', 'anthropic/claude-opus-5-5', 'unknown-x-high', 'moonshot/kimi-k3.1-pro'];
  for (const table of [builtin, priceTable(LITELLM)]) {
    for (const name of names) {
      for (const variant of [name, `${name}-high`, `${name}-thinking`]) assert.deepEqual(resolvePrice(variant, table), board.resolvePrice(variant, table), variant);
    }
  }
});

test('a full key priced on its own wins over the tier-stripped base; tier suffixes fall back to the base model only when nothing else matched', () => {
  const own = { 'claude-opus-4-6': [5, 25, 0.5, 6.25], 'claude-opus-4-6-thinking': [9, 45, 0.9, 11] };
  assert.deepEqual(resolvePrice('claude-opus-4-6-thinking', own), [9, 45, 0.9, 11]);
  assert.deepEqual(resolvePrice('claude-opus-4-6-thinking-high', own), [5, 25, 0.5, 6.25]);
  assert.deepEqual(resolvePrice('gemini-4-carbon-high', builtin), builtin['gemini/gemini-4-carbon']);
  assert.deepEqual(resolvePrice('claude-opus-4-6-thinking', builtin), builtin['claude-opus-4-6']);
  for (const suffix of ['-high', '-medium', '-low', '-xhigh', '-thinking']) assert.deepEqual(resolvePrice(`claude-opus-4-6${suffix}`, builtin), builtin['claude-opus-4-6'], suffix);
});

test('estimateTurnMicroUsd prices a turn in whole micro-dollars and says how the price was found', () => {
  const prices = { version: 'litellm:1', table: builtin };
  const usage = { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 100 };
  assert.deepEqual(builtin['claude-opus-4-6'], [5, 25, 0.5, 6.25]);
  // 1000×5 + 200×25 + 5000×0.5 + 100×6.25 = 13_125 微美元。
  assert.deepEqual({ ...estimateTurnMicroUsd(usage, 'claude-opus-4-6', prices) },
    { microUsd: 13_125, priceSource: 'exact', priceVersion: 'litellm:1', resolvedModel: 'claude-opus-4-6', rates: [5, 25, 0.5, 6.25] });
  assert.equal(estimateTurnMicroUsd(usage, { served: 'anthropic/claude-opus-4-6-20260205', asked: 'opus' }, prices).priceSource, 'exact');
  const tier = estimateTurnMicroUsd(usage, 'claude-opus-4-6-thinking', prices);
  assert.deepEqual([tier.microUsd, tier.priceSource, tier.resolvedModel], [13_125, 'alias', 'claude-opus-4-6']);
  const alias = estimateTurnMicroUsd({ input: 1_000_000 }, { asked: 'kimi-code/k3' }, prices);
  assert.deepEqual([alias.priceSource, alias.resolvedModel, alias.microUsd], ['alias', 'moonshot/kimi-k3', builtin['moonshot/kimi-k3'][0] * 1_000_000]);
  // 分数微美元向上取整，不少计。
  assert.equal(estimateTurnMicroUsd({ input: 1 }, 'claude-opus-4-6', { version: 'x', table: { 'claude-opus-4-6': [0.1, 0, 0, 0] } }).microUsd, 1);
  assert.equal(estimateTurnMicroUsd({}, 'claude-opus-4-6', prices).microUsd, 0);
  for (const bad of [{ input: -1 }, { output: 1.5 }, { cacheRead: '3' }]) assert.throws(() => estimateTurnMicroUsd(bad, 'claude-opus-4-6', prices), TypeError);
});

test('an unknown model is never free: it is priced at the versioned conservative fallback rates, frozen into the result', () => {
  const prices = { version: 'builtin', table: builtin };
  assert.equal(FALLBACK_PRICE_VERSION, 'v1');
  for (const model of ['totally-unknown-model', '', null, { asked: 'group/ds-flash' }]) {
    const priced = estimateTurnMicroUsd({ input: 1000, output: 1000 }, model, prices);
    assert.deepEqual([priced.priceSource, priced.priceVersion, priced.resolvedModel, [...priced.rates]], ['fallback', 'fallback:v1', null, [...FALLBACK_RATES]]);
    assert.equal(priced.microUsd, 1000 * FALLBACK_RATES[0] + 1000 * FALLBACK_RATES[1]);
    assert.ok(priced.microUsd > 0);
    assert.ok(Object.isFrozen(priced.rates));
  }
  // 兜底费率不低于快照里的主流旗舰价。
  for (const key of ['claude-opus-4-6', 'claude-sonnet-4-6', 'gpt-6.2-sol']) if (builtin[key]) assert.ok(FALLBACK_RATES[0] >= builtin[key][0] && FALLBACK_RATES[1] >= builtin[key][1], key);
});

test('Models.dev prices a model LiteLLM does not list before the fallback kicks in, with its own version', () => {
  const prices = { version: 'litellm:1', table: {}, modelsDev: { version: 'models.dev:1', table: { 'anthropic/claude-x': [1, 2, 0, 0] } } };
  const priced = estimateTurnMicroUsd({ input: 10, output: 10 }, 'claude-x', prices);
  assert.deepEqual([priced.priceSource, priced.priceVersion, priced.resolvedModel, priced.microUsd], ['exact', 'models.dev:1', 'anthropic/claude-x', 30]);
});

test('across sources the lookup is two-phase: a full -thinking price in Models.dev wins over the LiteLLM base model found by stripping the tier', () => {
  const prices = { version: 'litellm:1', table: { 'claude-opus-4-6': [5, 25, 0.5, 6.25] },
    modelsDev: { version: 'models.dev:1', table: { 'anthropic/claude-opus-4-6-thinking': [9, 45, 0.9, 11] } } };
  const thinking = estimateTurnMicroUsd({ input: 1000 }, 'claude-opus-4-6-thinking', prices);
  assert.deepEqual([thinking.priceSource, thinking.priceVersion, thinking.resolvedModel, thinking.microUsd], ['exact', 'models.dev:1', 'anthropic/claude-opus-4-6-thinking', 9000]);
  // 两边都没有完整型号才剥尾缀，按价源优先级先主表。
  const high = estimateTurnMicroUsd({ input: 1000 }, 'claude-opus-4-6-high', prices);
  assert.deepEqual([high.priceSource, high.priceVersion, high.resolvedModel, high.microUsd], ['alias', 'litellm:1', 'claude-opus-4-6', 5000]);
  const sources = [{ table: prices.table }, { table: prices.modelsDev.table, providers: friends.MODELS_DEV_PROVIDERS }];
  for (const name of ['claude-opus-4-6-thinking', 'claude-opus-4-6-high', 'claude-opus-4-6', 'unknown-high']) {
    const mine = friends.resolveAcross(name, sources), theirs = board.resolveAcross(name, [sources[0], { ...sources[1], providers: board.MODELS_DEV_PROVIDERS }]);
    assert.deepEqual(mine && [mine.at, mine.price], theirs && [theirs.at, theirs.price], name);
  }
});

function response(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test('the price source falls back to the built-in snapshot offline, fetches LiteLLM and Models.dev over HTTPS at most once a day, and caches what it got', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friends-prices-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let now = 1_000, online = false;
  const fetched = [];
  const fetch = async url => {
    fetched.push(url);
    if (!online) throw new Error('offline');
    return url === PRICE_URL ? response(LITELLM) : response({ anthropic: { models: { 'claude-x': { cost: { input: 1, output: 2 } } } } });
  };
  const source = createPriceSource({ fetch, dir, now: () => now });
  const offline = await source.refresh();
  assert.equal(offline.version, 'builtin');
  assert.deepEqual(offline.table, builtin);
  assert.deepEqual(fetched.sort(), [MODELS_DEV_URL, PRICE_URL].sort());
  online = true;
  now += 1000;
  assert.equal((await source.refresh()).version, 'builtin', '一天之内不再拉');
  assert.equal(fetched.length, 2);
  const fresh = await source.refresh({ force: true });
  assert.match(fresh.version, /^litellm:[0-9a-f]{16}$/);
  assert.deepEqual(fresh.table, priceTable(LITELLM));
  assert.match(fresh.modelsDev.version, /^models\.dev:[0-9a-f]{16}$/);
  assert.deepEqual(fresh.modelsDev.table, { 'anthropic/claude-x': [1, 2, 0, 0] });
  // 重启后读本地缓存，拉取失败也留着它。
  online = false;
  const again = createPriceSource({ fetch, dir, now: () => now });
  assert.equal((await again.current()).version, fresh.version);
  now += 2 * 24 * 60 * 60 * 1000;
  const kept = await again.refresh();
  assert.equal(kept.version, fresh.version);
  assert.deepEqual(kept.table, fresh.table);
  assert.deepEqual(kept.modelsDev, fresh.modelsDev);
  // HTTP 失败、空表都不换掉已有的。
  const bad = createPriceSource({ fetch: async () => response({}, 503) });
  assert.equal((await bad.refresh()).version, 'builtin');
});

test('each source keeps its own priceVersion: Models.dev quotes changing under a failing LiteLLM give different versions, and a LiteLLM update leaves the Models.dev version alone', async () => {
  let now = 0, litellm = null, modelsDev = null;
  const fetch = async url => {
    const body = url === PRICE_URL ? litellm : modelsDev;
    return body ? response(body) : response({}, 503);
  };
  const source = createPriceSource({ fetch, now: () => now });
  const usage = { input: 1000 };
  const dev = input => ({ anthropic: { models: { 'claude-x': { cost: { input, output: 2 } } } } });
  // (a) LiteLLM 一直失败，Models.dev 两次报价不同：两次计价的版本不同，主价源仍是内置快照。
  modelsDev = dev(1);
  const first = estimateTurnMicroUsd(usage, 'claude-x', await source.refresh({ force: true }));
  modelsDev = dev(3);
  const second = estimateTurnMicroUsd(usage, 'claude-x', await source.refresh({ force: true }));
  assert.deepEqual([first.microUsd, second.microUsd], [1000, 3000]);
  assert.notEqual(first.priceVersion, second.priceVersion);
  assert.match(second.priceVersion, /^models\.dev:/);
  assert.equal((await source.current()).version, 'builtin');
  // 内容相同的表版本也相同。
  assert.equal(estimateTurnMicroUsd(usage, 'claude-x', await source.refresh({ force: true })).priceVersion, second.priceVersion);
  // (b) LiteLLM 拉到新表、Models.dev 这次失败沿用旧表：命中 Models.dev 的仍是原来的 Models.dev 版本，命中 LiteLLM 的是新 LiteLLM 版本。
  litellm = LITELLM;
  modelsDev = null;
  const updated = await source.refresh({ force: true });
  assert.match(updated.version, /^litellm:/);
  assert.equal(estimateTurnMicroUsd(usage, 'claude-x', updated).priceVersion, second.priceVersion);
  assert.equal(estimateTurnMicroUsd(usage, 'claude-opus-5-5', updated).priceVersion, updated.version);
  assert.notEqual(updated.version, second.priceVersion);
});

test('an old cache that stored the Models.dev prices as a bare table still prices from them with a content version, during the cooldown and when the refresh fails', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friends-prices-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const flat = { 'anthropic/claude-x': [1, 2, 0, 0] };
  const write = modelsDev => writeFileSync(join(dir, 'prices.json'), JSON.stringify({ attemptedAt: 0, version: 'builtin', table: builtin, modelsDev }));
  const offline = async () => { throw new Error('offline'); };
  const usage = { input: 10, output: 10 };
  write(flat);
  // 冷却期内：不拉，直接用缓存。
  const cooling = await createPriceSource({ fetch: offline, dir, now: () => 1 }).refresh();
  const first = estimateTurnMicroUsd(usage, 'claude-x', cooling);
  assert.deepEqual([first.priceSource, first.resolvedModel, first.microUsd], ['exact', 'anthropic/claude-x', 30]);
  assert.match(first.priceVersion, /^models\.dev:[0-9a-f]{16}$/);
  // 过了冷却、拉取失败：沿用缓存的副表与同一个版本。
  write(flat);
  const failed = await createPriceSource({ fetch: offline, dir, now: () => 2 * 24 * 60 * 60 * 1000 }).refresh();
  assert.deepEqual(estimateTurnMicroUsd(usage, 'claude-x', failed), first);
  // 形状不对的副表当作没有，回退到兜底价，不抛错。
  for (const bad of [{ version: 'models.dev:x' }, { 'anthropic/claude-x': 'oops' }, [1, 2], 'x', {}]) {
    write(bad);
    const prices = await createPriceSource({ fetch: offline, dir, now: () => 1 }).current();
    assert.equal(prices.modelsDev, null, JSON.stringify(bad));
    assert.equal(estimateTurnMicroUsd(usage, 'claude-x', prices).priceSource, 'fallback');
  }
});

test('tier suffixes are only stripped for providers and families known to use them: other/custom-high is charged at the fallback rate and counted unpriced, same as Token board', () => {
  const table = { 'other/custom': [1, 2, 0, 0], 'claude-opus-4-6': [5, 25, 0.5, 6.25], 'gemini/gemini-4-carbon': [2, 12, 0.2, 0] };
  assert.equal(resolvePrice('other/custom-high', table), null);
  assert.equal(resolvePrice('custom-thinking', { custom: [1, 2, 0, 0] }), null);
  for (const [name, key] of [['claude-opus-4-6-high', 'claude-opus-4-6'], ['anthropic/claude-opus-4-6-thinking', 'claude-opus-4-6'], ['opencode-go/claude-opus-4-6-low', 'claude-opus-4-6'],
    ['antigravity/gemini-4-carbon-medium', 'gemini/gemini-4-carbon'], ['google/gemini-4-carbon-xhigh', 'gemini/gemini-4-carbon']]) assert.deepEqual(resolvePrice(name, table), table[key], name);
  const quote = estimateTurnMicroUsd({ input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 }, 'other/custom-high', { version: 'v', table });
  assert.deepEqual([quote.priceSource, quote.priceVersion, quote.microUsd], ['fallback', `fallback:${FALLBACK_PRICE_VERSION}`, 1000 * FALLBACK_RATES[0]]);
  // 两个插件同一套归并：已知的、未知的、无前缀的。
  const names = ['other/custom-high', 'other/custom-thinking-high', 'custom-high', 'openai/gpt-6.2-sol-xhigh', 'o3-high', 'o4-mini-low', 'gemini-4-carbon-high', 'antigravity/claude-opus-4-6-thinking',
    'google/custom-high', 'deepseek/deepseek-v4-high', 'claude-opus-4-6-high', 'gpt-6.2-sol-medium'];
  const wide = { ...table, ...priceTable(LITELLM), 'other/custom': [1, 2, 0, 0], custom: [3, 4, 0, 0], 'google/custom': [5, 6, 0, 0], 'deepseek/deepseek-v4': [7, 8, 0, 0], 'o3': [2, 8, 0, 0], 'o4-mini': [1, 4, 0, 0] };
  for (const name of names) assert.deepEqual(resolvePrice(name, wide), board.resolvePrice(name, wide), name);
  for (const name of names) {
    const sources = [{ table: wide }, { table: { 'other/custom': [9, 9, 0, 0] }, providers: friends.MODELS_DEV_PROVIDERS }];
    assert.deepEqual(friends.resolveAcross(name, sources)?.price ?? null, board.resolveAcross(name, sources)?.price ?? null, name);
  }
  assert.equal(resolvePrice('deepseek/deepseek-v4-high', wide), null, '不在已知模型族里的不剥');
  assert.deepEqual(resolvePrice('o3-high', wide), [2, 8, 0, 0]);
});

test('raw model names merge from the same source as Token board, and Friends charges what Token board prices for the same raw names', () => {
  for (const name of ['stripFreeSuffix', 'aliasModelName', 'canonicalModelName', 'modelName']) assert.equal(friends[name].toString(), boardUsage[name].toString(), name);
  const rawNames = ['kimi-code/k3.1-pro:free', 'opencode-go/kimi-k3.1-pro-free', 'kimi-code/k3.1-pro', 'opencode-go/kimi-k3.1-pro', 'claude-opus-4-6-high', 'x-free-free', 'foo:-free', 'free', 'Model:FREE'];
  for (const raw of rawNames) {
    assert.equal(friends.canonicalModelName(raw), boardUsage.canonicalModelName(raw), raw);
    assert.equal(friends.aliasModelName(raw), boardUsage.aliasModelName(raw), raw);
    for (const row of [{ served: raw }, { asked: raw }, { model: raw }, { same: raw }]) assert.equal(friends.modelName(row), boardUsage.modelName(row), JSON.stringify(row));
  }
  const usage = { input: 1_000_000, output: 100_000, cacheRead: 20_000, cacheWrite: 3_000 };
  for (const [raw, key] of [['kimi-code/k3.1-pro:free', 'moonshot/kimi-k3.1-pro'], ['opencode-go/kimi-k3.1-pro-free', 'moonshot/kimi-k3.1-pro'], ['claude-opus-4-6-high', 'claude-opus-4-6']]) {
    // Token 消耗榜的实际计价：行的型号名（modelName）→ 价格记录（buildPriceRecord + resolveAcross）→ 合并（mergePrices）→ costOf。
    const name = boardUsage.modelName({ asked: raw });
    const record = board.buildPriceRecord({ used: new Map([[name, 1]]), table: builtin, source: 'builtin', fetchedAt: 1,
      resolve: one => board.resolveAcross(one, [{ table: builtin }])?.price ?? null });
    const price = board.mergePrices([record])[name];
    const ours = estimateTurnMicroUsd(usage, { asked: raw }, { version: 'builtin', table: builtin });
    assert.deepEqual([ours.priceSource === 'fallback', ours.resolvedModel], [false, key], raw);
    assert.deepEqual(price, builtin[key], raw);
    assert.deepEqual([...ours.rates], price, raw);
    assert.equal(ours.microUsd, Math.ceil(Number((board.costOf(usage, price) * 1e6).toPrecision(12))), raw);
  }
  // 归并前 Friends 把 :free 按兜底价 $15/百万计，Token 消耗榜按 $2：现在都是 $2。
  assert.equal(estimateTurnMicroUsd({ input: 1_000_000 }, 'kimi-code/k3.1-pro:free', { version: 'builtin', table: builtin }).microUsd, 2_000_000);
});

test('a corrupt or malformed price cache falls back to the built-in snapshot, still prices turns, and a refresh overwrites it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friends-prices-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'prices.json');
  for (const bad of ['{"version": "litellm:x", "table": {', JSON.stringify({ version: 'litellm:x', table: { 'claude-opus-4-6': 'oops' } }), JSON.stringify({ version: 'litellm:x', table: [] })]) {
    writeFileSync(file, bad);
    const source = createPriceSource({ fetch: async url => (url === PRICE_URL ? response(LITELLM) : response({}, 503)), dir, now: () => 1 });
    const current = await source.current();
    assert.equal(current.version, 'builtin', bad);
    assert.deepEqual(current.table, builtin);
    assert.equal(estimateTurnMicroUsd({ input: 1000 }, 'claude-opus-4-6', current).microUsd, 5000);
    const fresh = await source.refresh();
    assert.match(fresh.version, /^litellm:/);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.deepEqual([saved.version, saved.table], [fresh.version, priceTable(LITELLM)], '坏缓存被覆写');
  }
});

test('an empty table or a negative rate in the price cache is not trusted: the main table falls back to the built-in snapshot and the Models.dev table to none', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friends-prices-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const offline = async () => { throw new Error('offline'); };
  const write = cache => writeFileSync(join(dir, 'prices.json'), JSON.stringify({ attemptedAt: 0, ...cache }));
  for (const table of [{}, { 'claude-opus-4-6': [-5, 25, 0.5, 6.25] }, { 'claude-opus-4-6': [5, 25, 0.5, -1] }]) {
    write({ version: 'litellm:x', table });
    const prices = await createPriceSource({ fetch: offline, dir, now: () => 1 }).current();
    assert.deepEqual([prices.version, prices.table], ['builtin', builtin], JSON.stringify(table));
    assert.equal(estimateTurnMicroUsd({ input: 1000 }, 'claude-opus-4-6', prices).microUsd, 5000);
    for (const modelsDev of [table, { version: 'models.dev:x', table }]) {
      write({ version: 'builtin', table: builtin, modelsDev });
      assert.equal((await createPriceSource({ fetch: offline, dir, now: () => 1 }).current()).modelsDev, null, JSON.stringify(modelsDev));
    }
  }
});

test('Astra missing from a cached price list uses the shipped rate until the main source adds it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'friends-astra-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const model = 'gpt-6.3-astra', old = { 'gpt-6.2-astra': [1, 2, 3, 4] };
  const quote = prices => estimateTurnMicroUsd({ input: 1_000_000 }, model, prices);
  for (const version of ['litellm:old', 'builtin']) {
    writeFileSync(join(dir, 'prices.json'), JSON.stringify({ version, attemptedAt: 1, table: old }));
    const source = createPriceSource({ dir, now: () => 2, fetch: async url => {
      if (url !== PRICE_URL) throw new Error('offline');
      return response({ [model]: { mode: 'chat', litellm_provider: 'openai', input_cost_per_token: 7e-6, output_cost_per_token: 35e-6 } });
    } });
    const first = quote(await source.refresh());
    assert.deepEqual([first.priceVersion, first.priceSource, first.microUsd], ['builtin', 'exact', 8_000_000]);
    const next = quote(await source.refresh({ force: true }));
    assert.match(next.priceVersion, /^litellm:/);
    assert.equal(next.microUsd, 7_000_000);
    assert.deepEqual(first.rates, [8, 40, 0.4, 10]);
    const restarted = await createPriceSource({ dir }).current();
    assert.deepEqual(quote(restarted), next);
    assert.equal(estimateTurnMicroUsd({ input: 1 }, 'gpt-6.2-astra', restarted).priceVersion, 'builtin');
  }
});

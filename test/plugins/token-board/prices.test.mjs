// 型号价格的纯逻辑：LiteLLM 价目表筛成官方厂商的价格表、按各家公布的型号名计价、价格记录（只含用到的型号、超限裁剪）、各台价格记录的合并、金额与 summarize 上的 cost。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { pointProblem } from '@coda-console/protocol/validate';
import { MODELS_DEV_PROVIDERS, OFFICIAL_PROVIDERS, buildPriceRecord, costOf, mergePrices, officialTable, priceTable, resaleTable, resolveAcross, resolveModelsDevPrice, resolvePrice, usedModels } from '../../../plugins/token-board/lib/prices.mjs';
import { summarize } from '../../../plugins/token-board/lib/merge.mjs';
import { buildArchiveBodies, buildTodayBody, modelName } from '../../../plugins/token-board/lib/usage.mjs';
import { A, B, DAY, NOW, X, Y, bucket, mirrorToday, stateOf, usageOf } from './boards.mjs';
import { LITELLM } from './litellm.mjs';

const PROTOCOL = JSON.parse(readFileSync(new URL('../../../plugins/token-board/package.json', import.meta.url), 'utf8')).contributes.protocols[0];
const table = officialTable(LITELLM);

test('officialTable：只留白名单厂商的条目，单位换成每百万 Token 美元；缺 input 或 output 价的丢掉，缓存价缺失按 0', () => {
  assert.deepEqual(OFFICIAL_PROVIDERS, ['anthropic', 'openai', 'gemini', 'xai', 'deepseek', 'moonshot', 'zai', 'dashscope', 'mistral']);
  assert.deepEqual(table, {
    'claude-opus-5-5': [4, 20, 0.2, 5],
    'gpt-6.2-sol': [2, 10, 0.1, 2.5],
    'gemini/gemini-4-neon': [3, 15, 0.15, 0],
    'xai/grok-4.7': [2, 6, 0.5, 0],
    'deepseek/deepseek-v4-flash': [0.14, 0.28, 0.028, 0],
    'moonshot/kimi-k3': [0.6, 2.5, 0.15, 0],
    'moonshot/kimi-k3.1-pro': [2, 10, 0.2, 2],
    'moonshot/kimi-k3.1-pro-highspeed': [4, 20, 0.2, 4],
    'zai/glm-5': [0.6, 2.2, 0.11, 0],
    'dashscope/qwen4-max': [1.2, 6, 0, 0],
    'mistral/mistral-large-3': [2, 6, 0, 0],
  });
  assert.deepEqual(officialTable(undefined), {});
});

test('内置快照：同样格式的小表，只含白名单厂商的型号，不超过 100 KB', () => {
  const file = new URL('../../../plugins/token-board/lib/prices-builtin.json', import.meta.url);
  const builtin = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(readFileSync(file).length < 100 * 1024);
  assert.ok(Object.keys(builtin).length > 100);
  for (const price of Object.values(builtin)) assert.ok(price.length === 4 && price.every(value => Number.isFinite(value) && value >= 0));
  assert.deepEqual(builtin['claude-haiku-4-5'], [1, 5, 0.1, 1.25]);
  assert.equal(Object.keys(builtin).some(key => /^(azure|bedrock|vertex_ai|openrouter|fireworks_ai|perplexity)/.test(key)), false);
});

test('resolvePrice ①：精确匹配表里的键；转售商同名的条目不在表里，取的是官方的', () => {
  assert.deepEqual(resolvePrice('claude-opus-5-5', table), [4, 20, 0.2, 5]);
  assert.deepEqual(resolvePrice('gpt-6.2-sol', table), [2, 10, 0.1, 2.5]);
  assert.deepEqual(resolvePrice('gemini/gemini-4-neon', table), [3, 15, 0.15, 0]);
});

test('resolvePrice ②：去掉前缀取最后一个 / 之后的部分再精确匹配', () => {
  assert.deepEqual(resolvePrice('anthropic/claude-opus-5-5', table), [4, 20, 0.2, 5]);
  assert.deepEqual(resolvePrice('opencode-go/gpt-6.2-sol', table), [2, 10, 0.1, 2.5]);
  assert.deepEqual(resolvePrice('coda-models.s-magpie-openai-4795cd5415/group/gpt-6.2-sol', table), [2, 10, 0.1, 2.5]);
});

test('resolvePrice ②：裸型号名对上各家键里已经写下的同一段，不再拼厂商前缀', () => {
  assert.deepEqual(resolvePrice('gemini-4-neon', table), [3, 15, 0.15, 0]);
  assert.deepEqual(resolvePrice('grok-4.7', table), [2, 6, 0.5, 0]);
  assert.deepEqual(resolvePrice('opencode-go/grok-4.7', table), [2, 6, 0.5, 0]);
  assert.deepEqual(resolvePrice('deepseek-v4-flash', table), [0.14, 0.28, 0.028, 0]);
  for (const name of ['kimi-k3', 'glm-5', 'qwen4-max', 'mistral-large-3']) assert.ok(resolvePrice(name, table), name);
});

test('resolvePrice ④：去掉日期后缀（-20261015、-2026-10-15、@20261015）后再试 ①～③', () => {
  for (const name of ['claude-opus-5-5-20261015', 'claude-opus-5-5@20261015', 'anthropic/claude-opus-5-5-2026-10-15']) assert.deepEqual(resolvePrice(name, table), [4, 20, 0.2, 5], name);
  assert.deepEqual(resolvePrice('gemini-4-neon-20261015', table), [3, 15, 0.15, 0]);
  assert.deepEqual(resolvePrice('xai/grok-4.7-2026-10-15', table), [2, 6, 0.5, 0]);
  assert.equal(resolvePrice('gpt-6.2-sol-2026', table), null, '不是日期的数字尾巴不剥');
});

test('resolvePrice：只有转售商有的、组名、没见过的型号、缺价的条目都是 null，不猜', () => {
  for (const name of ['deepseek-v4.1-flash', 'group/ds-flash', 'coda-models.s-magpie-openai-4795cd5415/group/ds-flash', 'unknown-x', 'gpt-no-output', 'gpt-no-input', 'gpt-6.2-image', 'sample_spec', '', '__proto__', 'constructor']) {
    assert.equal(resolvePrice(name, table), null, name);
  }
});

test('resaleTable：只给官方查不到的型号名兜底，键是裸型号名的小写；同名下有官方价的（含对上公布的型号名、去日期后缀才对上的）不兜底', () => {
  assert.deepEqual(resaleTable(LITELLM, table), { 'deepseek-v4.1-flash': [0.1, 0.2, 0, 0], 'claude-opus-5-5-bedrock': [8, 80, 0, 0],
    'kimi-k2.8-preview': [1, 4, 0.25, 0], 'kimi-k2.7-code-highspeed': [1.9, 8, 0.38, 0] });
  assert.deepEqual(priceTable(LITELLM), { ...table, ...resaleTable(LITELLM, table) });
  const official = { 'xai/grok-4.7': [2, 6, 0.5, 0], 'claude-opus-5-5': [4, 20, 0.2, 5] };
  const raw = { 'azure_ai/grok-4.7': { litellm_provider: 'azure_ai', input_cost_per_token: 9e-6, output_cost_per_token: 9e-5 },
    'bedrock/claude-opus-5-5-20261015': { litellm_provider: 'bedrock', input_cost_per_token: 9e-6, output_cost_per_token: 9e-5 } };
  assert.deepEqual(resaleTable(raw, official), {});
  assert.deepEqual(resaleTable(undefined, {}), {});
});

test('resaleTable：四项各取转售商报价的中位数（奇数个取中间、偶数个取中间两个的平均），离谱的报价带不偏；缺 input 或 output 的不算一家；缓存价缺失的不参与那一项，全缺按 0', () => {
  const quote = (provider, input, output, cacheRead, cacheWrite) => ({ litellm_provider: provider, input_cost_per_token: input, output_cost_per_token: output,
    ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead }), ...(cacheWrite === undefined ? {} : { cache_creation_input_token_cost: cacheWrite }) });
  const raw = {
    // 奇数个，其中一家输入报 $0.01（如 coralbricks）
    'coralbricks/m-odd': quote('coralbricks', 1e-8, 1.2e-6, 0, 9e-8),
    'tencent/m-odd': quote('tencent', 3e-7, 1.2e-6, 6e-9),
    'inferenceapis/m-odd': quote('inferenceapis', 4e-7, 1.6e-6, 1e-8),
    'broken/m-odd': { litellm_provider: 'broken', input_cost_per_token: 9e-5 },
    // 偶数个
    'a/m-even': quote('a', 1e-6, 4e-6), 'b/m-even': quote('b', 2e-6, 4e-6), 'c/m-even': quote('c', 3e-6, 8e-6), 'd/m-even': quote('d', 1e-5, 8e-6),
    // LiteLLM 的说明占位条目不是型号
    sample_spec: { litellm_provider: 'one of https://docs.litellm.ai/docs/providers', input_cost_per_token: 0, output_cost_per_token: 0 },
  };
  assert.deepEqual(resaleTable(raw, {}), { 'm-odd': [0.3, 1.2, 0.006, 0.09], 'm-even': [2.5, 6, 0, 0] });
});

test('resaleTable：同一家转售商按区域报的多条先合成一家（每项取这家的最低价），再跨家取中位数，区域条目多寡不改变估价', () => {
  const quote = (input, output, cacheRead) => ({ litellm_provider: 'bedrock', input_cost_per_token: input, output_cost_per_token: output, ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead }) });
  const bedrock = {
    'bedrock/amazon.titan-text-lite-v1': quote(1.5e-7, 2e-7),
    'bedrock/us-gov-east-1/amazon.titan-text-lite-v1': quote(3e-7, 4e-7, 3e-8),
    'bedrock/us-gov-west-1/amazon.titan-text-lite-v1': quote(3e-7, 4e-7, 3e-8),
  };
  assert.deepEqual(resaleTable(bedrock, {}), { 'amazon.titan-text-lite-v1': [0.15, 0.2, 0.03, 0] }, '只有一家：取它的基础价；缓存价只有区域条目报，也算这家的');
  const two = { ...bedrock, 'other/amazon.titan-text-lite-v1': { litellm_provider: 'other', input_cost_per_token: 2.5e-7, output_cost_per_token: 3e-7 } };
  assert.deepEqual(resaleTable(two, {}), { 'amazon.titan-text-lite-v1': [0.2, 0.25, 0.03, 0] }, '两家：各取一条再取中位数');
});

test('resolvePrice：只改完整键的大小写仍是这一条，不落到别家的同名型号', () => {
  const builtin = JSON.parse(readFileSync(new URL('../../../plugins/token-board/lib/prices-builtin.json', import.meta.url), 'utf8'));
  assert.deepEqual(resolvePrice('dashscope/glm-5.2', builtin), [1.4, 4.4, 0.28, 0]);
  assert.deepEqual(resolvePrice('dashscope/GLM-5.2', builtin), [1.4, 4.4, 0.28, 0]);
  assert.deepEqual(resolvePrice('zai/GLM-5.2', builtin), [1.4, 4.4, 0.26, 0]);
  assert.deepEqual(resolvePrice('gemini-exp-1206', builtin), [0.3, 2.5, 0.03, 0]);
  assert.deepEqual(resolvePrice('GEMINI-EXP-1206', builtin), [0.3, 2.5, 0.03, 0]);
  assert.deepEqual(resolvePrice('gemini/GEMINI-EXP-1206', builtin), [0, 0, 0, 0]);
});

test('resolvePrice：大小写不同的裸型号名是同一个；官方写了就用官方的，只有转售商写了才用兜底；写法不同的不算同一个型号', () => {
  const quote = (provider, input, output, cacheRead) => ({ litellm_provider: provider, mode: 'chat', input_cost_per_token: input, output_cost_per_token: output, cache_read_input_token_cost: cacheRead });
  const raw = {
    'zai/glm-5.2': quote('zai', 1.4e-6, 4.4e-6, 2.6e-7),
    'dashscope/glm-5.2': quote('dashscope', 1.4e-6, 4.4e-6, 2.8e-7),
    'baseten/zai-org/GLM-5.4': quote('baseten', 1.4e-6, 4.4e-6, 1.4e-7),
    'nebius/zai-org/GLM-5.4': quote('nebius', 1.4e-6, 4.4e-6, 2.6e-7),
    'scx-ai/GLM-5.4': quote('scx-ai', 1.4e-6, 4.4e-6, 2.6e-7),
    'mistral/zai-glm-5-4': quote('mistral', 1.4e-6, 4.4e-6, 1.4e-7),
  };
  const full = priceTable(raw);
  assert.deepEqual(resolvePrice('glm-5.2', full), [1.4, 4.4, 0.26, 0], '两家官方都写了 glm-5.2，取白名单里更靠前的 zai');
  assert.deepEqual(resolvePrice('GLM-5.2', full), [1.4, 4.4, 0.26, 0]);
  assert.deepEqual(full['glm-5.4'], [1.4, 4.4, 0.26, 0], '三家转售的 GLM-5.4 折成小写裸名，缓存读取中位数');
  for (const name of ['glm-5.4', 'GLM-5.4', 'opencode-go/glm-5.4']) assert.deepEqual(resolvePrice(name, full), [1.4, 4.4, 0.26, 0], name);
  assert.deepEqual(resolvePrice('zai-glm-5-4', full), [1.4, 4.4, 0.14, 0], 'Mistral 公布的是另一段名字');
  assert.equal(resolvePrice('glm-5.4', priceTable({ 'mistral/zai-glm-5-4': quote('mistral', 1.4e-6, 4.4e-6, 1.4e-7) })), null);
  const withOfficial = priceTable({ ...raw, 'zai/glm-5.4': quote('zai', 1.4e-6, 4.4e-6, 2.6e-7) });
  assert.equal(withOfficial['glm-5.4'], undefined, '官方公布了就不再做转售兜底');
  assert.deepEqual(resolvePrice('glm-5.4', withOfficial), [1.4, 4.4, 0.26, 0]);
});

test('resolvePrice（官方价加兜底价）：官方价优先，转售商同名的报价不取；只有转售商报价的按兜底价，去前缀、去日期后缀照样对得上；都没有仍是 null', () => {
  const full = priceTable(LITELLM);
  assert.deepEqual(resolvePrice('gpt-6.2-sol', full), [2, 10, 0.1, 2.5]);
  assert.deepEqual(resolvePrice('azure_ai/grok-4.7', full), [2, 6, 0.5, 0]);
  assert.deepEqual(resolvePrice('claude-opus-5-5', full), [4, 20, 0.2, 5]);
  for (const name of ['deepseek-v4.1-flash', 'openrouter/deepseek/deepseek-v4.1-flash', 'coda-models.s-magpie-openai-4795cd5415/group/deepseek-v4.1-flash', 'deepseek-v4.1-flash-20261015']) {
    assert.deepEqual(resolvePrice(name, full), [0.1, 0.2, 0, 0], name);
  }
  for (const name of ['group/ds-flash', 'unknown-x', 'gpt-no-output', 'sample_spec']) assert.equal(resolvePrice(name, full), null, name);
});

test('resolvePrice（实时表）：Kimi K3.1 Pro 用归并名查价，其余 Kimi Code ID 用精确计价别名', () => {
  const full = priceTable(LITELLM);
  assert.deepEqual(resolvePrice('moonshot/kimi-k3.1-pro', full), [2, 10, 0.2, 2], 'moonshot 官方条目');
  assert.deepEqual(resolvePrice('kimi-code/k3.1-pro-highspeed', full), [4, 20, 0.2, 4]);
  assert.deepEqual(resolvePrice('kimi-code/k3', full), [0.6, 2.5, 0.15, 0]);
  assert.deepEqual(resolvePrice('kimi-code/k3-256k', full), [0.6, 2.5, 0.15, 0]);
  assert.deepEqual(resolvePrice('kimi-code/kimi-for-coding', full), [1, 4, 0.25, 0], '只有转售商报价的取兜底价');
  assert.deepEqual(resolvePrice('kimi-code/kimi-for-coding-highspeed', full), [1.9, 8, 0.38, 0]);
  const used = new Map([['moonshot/kimi-k3.1-pro', 10], ['kimi-code/kimi-for-coding', 5], ['kimi-code/kimi-for-coding-highspeed', 1]]);
  assert.deepEqual(buildPriceRecord({ used, table: full, source: 'litellm', fetchedAt: 1 }).models,
    { 'moonshot/kimi-k3.1-pro': [2, 10, 0.2, 2], 'kimi-code/kimi-for-coding': [1, 4, 0.25, 0], 'kimi-code/kimi-for-coding-highspeed': [1.9, 8, 0.38, 0] });
});

test('resolvePrice ⑤（内置快照）：有官方条目的照常命中，只有转售报价的 K2.8 Preview 与 K2.7 Code HighSpeed 保持未计价', () => {
  const builtin = JSON.parse(readFileSync(new URL('../../../plugins/token-board/lib/prices-builtin.json', import.meta.url), 'utf8'));
  assert.deepEqual(resolvePrice('moonshot/kimi-k3.1-pro', builtin), [2, 10, 0.2, 2]);
  assert.deepEqual(resolvePrice('kimi-code/k3.1-pro-highspeed', builtin), [4, 20, 0.2, 4]);
  assert.deepEqual(resolvePrice('kimi-code/k3', builtin), [3, 15, 0.3, 3]);
  assert.deepEqual(resolvePrice('kimi-code/k3-256k', builtin), [3, 15, 0.3, 3]);
  assert.equal(resolvePrice('kimi-code/kimi-for-coding', builtin), null);
  assert.equal(resolvePrice('kimi-code/kimi-for-coding-highspeed', builtin), null);
});

test('resolvePrice ⑤：原名各步命中就不用别名；别名只认精确全名，不做前缀、大小写、substring 或日期尾巴的猜测', () => {
  // 表里直接有这个键（或去前缀就命中）时取表里的价，不看别名
  assert.deepEqual(resolvePrice('kimi-code/k3', { 'kimi-code/k3': [9, 9, 9, 9], 'moonshot/kimi-k3': [3, 15, 0.3, 3] }), [9, 9, 9, 9]);
  assert.deepEqual(resolvePrice('kimi-code/k3-256k', { 'k3-256k': [7, 7, 7, 7] }), [7, 7, 7, 7]);
  const full = priceTable(LITELLM);
  for (const name of ['kimi-code/K3', 'kimi-code/k3.1', 'kimi-code/k4', 'kimi-code/k3.2-pro-highspeed', 'kimi-code/kimi-for-coding-turbo',
    'x/kimi-code/k3.1-pro', 'kimi-code/k3.1-pro-20261015', 'kimi-coder/k3']) {
    assert.equal(resolvePrice(name, full), null, name);
  }
});

test('resolvePrice：K3 系列优先命中 Moonshot 的完整型号键', () => {
  // K3.1 Pro 直接查完整键，其余型号通过计价别名查完整键
  const clash = {
    'deepseek/kimi-k3': [8, 8, 8, 8],
    'deepseek/kimi-k3.1-pro': [9, 9, 9, 9],
    'deepseek/kimi-k3.1-pro-highspeed': [7, 7, 7, 7],
    'moonshot/kimi-k3': [3, 15, 0.3, 3],
    'moonshot/kimi-k3.1-pro': [2, 10, 0.2, 2],
    'moonshot/kimi-k3.1-pro-highspeed': [4, 20, 0.2, 4],
  };
  assert.deepEqual(resolvePrice('kimi-code/k3', clash), [3, 15, 0.3, 3]);
  assert.deepEqual(resolvePrice('kimi-code/k3-256k', clash), [3, 15, 0.3, 3]);
  assert.deepEqual(resolvePrice('moonshot/kimi-k3.1-pro', clash), [2, 10, 0.2, 2]);
  assert.deepEqual(resolvePrice('kimi-code/k3.1-pro-highspeed', clash), [4, 20, 0.2, 4]);
  // 两个 K2 系列的目标仍是转售裸名，表里没有它们要的价就保持未计价
  assert.equal(resolvePrice('kimi-code/kimi-for-coding', clash), null);
  assert.equal(resolvePrice('kimi-code/kimi-for-coding-highspeed', clash), null);
});

test('resolvePrice ⑤：计价别名指向的 Moonshot 键缺失时，不落到其他厂商的同名报价', () => {
  const others = { 'deepseek/kimi-k3': [8, 8, 8, 8], 'deepseek/kimi-k3.1-pro-highspeed': [7, 7, 7, 7] };
  for (const name of ['kimi-code/k3', 'kimi-code/k3-256k', 'kimi-code/k3.1-pro-highspeed']) {
    assert.equal(resolvePrice(name, others), null, name);
  }
});

test('Kimi K3.1 Pro 在缺 Moonshot 报价时保持未计价', () => {
  const table = { 'deepseek/kimi-k3.1-pro': [9, 9, 9, 9] };
  assert.equal(resolvePrice('moonshot/kimi-k3.1-pro', table), null);
  for (const asked of ['kimi-code/k3.1-pro', 'opencode-go/kimi-k3.1-pro']) {
    const name = modelName({ asked });
    assert.equal(resolvePrice(name, table), null, asked);
    assert.equal(resolveModelsDevPrice(name, table), null, asked);
  }
});

test('resolvePrice 档位尾缀：前面都没命中时剥掉推理档位尾缀（-high、-medium、-low、-xhigh、-thinking，可连写）按基础型号查；表里写了带尾缀的完整型号就用它，不降级', () => {
  const builtin = JSON.parse(readFileSync(new URL('../../../plugins/token-board/lib/prices-builtin.json', import.meta.url), 'utf8'));
  assert.deepEqual(resolvePrice('gemini-4-carbon-high', builtin), builtin['gemini/gemini-4-carbon']);
  assert.deepEqual(resolvePrice('antigravity/gemini-4-carbon-low', builtin), builtin['gemini/gemini-4-carbon']);
  assert.deepEqual(resolvePrice('claude-opus-4-6-thinking', builtin), builtin['claude-opus-4-6']);
  assert.deepEqual(resolvePrice('claude-opus-4-6-thinking-high', builtin), builtin['claude-opus-4-6']);
  assert.deepEqual(resolvePrice('claude-opus-4-6-20260205-thinking', builtin), builtin['claude-opus-4-6']);
  for (const name of ['gpt-6.2-sol-medium', 'gpt-6.2-sol-xhigh']) assert.deepEqual(resolvePrice(name, table), [2, 10, 0.1, 2.5], name);
  // 带尾缀的完整键自己有价：精确命中，不剥成基础型号。
  assert.deepEqual(resolvePrice('dashscope/qwen3-vl-32b-thinking', builtin), builtin['dashscope/qwen3-vl-32b-thinking']);
  const own = { 'claude-opus-4-6': [5, 25, 0.5, 6.25], 'claude-opus-4-6-thinking': [9, 45, 0.9, 11] };
  assert.deepEqual(resolvePrice('claude-opus-4-6-thinking', own), [9, 45, 0.9, 11]);
  assert.deepEqual(resolvePrice('anthropic/claude-opus-4-6-thinking', own), [9, 45, 0.9, 11]);
  // 不是档位尾缀的不剥；基础型号也查不到的仍是 null。
  assert.equal(resolvePrice('moonshot/kimi-k3.1-pro-highspeed', { 'moonshot/kimi-k3.1-pro': [2, 10, 0.2, 2] }), null);
  for (const name of ['unknown-x-high', '-thinking', 'high']) assert.equal(resolvePrice(name, table), null, name);
  // 转售商单独报了带尾缀型号的价：兜底表留着它，不因基础型号有官方价就丢掉。
  const raw = { 'claude-opus-4-6': { litellm_provider: 'anthropic', input_cost_per_token: 5e-6, output_cost_per_token: 2.5e-5 },
    'bedrock/claude-opus-4-6-thinking': { litellm_provider: 'bedrock', input_cost_per_token: 9e-6, output_cost_per_token: 4.5e-5 } };
  assert.deepEqual(resolvePrice('claude-opus-4-6-thinking', priceTable(raw)), [9, 45, 0, 0]);
});

test('resolveAcross：先按价源优先级查不剥尾缀的完整型号，都没命中才剥推理档位尾缀再按同一优先级查', () => {
  const litellm = { table: { 'claude-opus-4-6': [5, 25, 0.5, 6.25] } };
  const modelsDev = { table: { 'anthropic/claude-opus-4-6-thinking': [9, 45, 0.9, 11], 'anthropic/claude-x': [1, 2, 0, 0] }, providers: MODELS_DEV_PROVIDERS };
  const sources = [litellm, modelsDev];
  assert.deepEqual(resolveAcross('claude-opus-4-6-thinking', sources), { at: 1, key: 'anthropic/claude-opus-4-6-thinking', via: 'exact', price: [9, 45, 0.9, 11] }, '副表的完整型号价优先于主表剥尾缀');
  assert.deepEqual(resolveAcross('claude-opus-4-6', sources), { at: 0, key: 'claude-opus-4-6', via: 'exact', price: [5, 25, 0.5, 6.25] });
  assert.deepEqual(resolveAcross('claude-opus-4-6-high', sources), { at: 0, key: 'claude-opus-4-6', via: 'alias', price: [5, 25, 0.5, 6.25] }, '都没有完整型号才剥尾缀，主表优先');
  assert.deepEqual(resolveAcross('claude-x-thinking', sources), { at: 1, key: 'anthropic/claude-x', via: 'alias', price: [1, 2, 0, 0] });
  assert.equal(resolveAcross('unknown-high', sources), null);
  // 同一张表里完整型号也优先于剥尾缀。
  assert.deepEqual(resolveAcross('claude-opus-4-6-thinking', [{ table: { ...litellm.table, 'claude-opus-4-6-thinking': [7, 7, 7, 7] } }, modelsDev]), { at: 0, key: 'claude-opus-4-6-thinking', via: 'exact', price: [7, 7, 7, 7] });
});

const rowsOf = names => Object.fromEntries(names.map(name => [name, [1, 2, 3, 4]]));

test('usedModels：本机用量记录与镜像记录里各行的型号名（lib/usage.mjs 的 modelName）→ Token 用量，带 u、s、a、m 的各按优先级取名', () => {
  const rows = [{ ...bucket(DAY + 1000, 100), model: 'legacy-label' }, { ...bucket(DAY + 2000, 7), model: undefined, served: 'claude-opus-5-5', asked: 'opus' }, { ...bucket(DAY + 3000, 5), model: undefined, asked: 'group/ds-flash' }];
  const used = usedModels([
    { kind: 'coda/token-day', id: 'x/2026-11', body: buildArchiveBodies(rows)['2026-11'] },
    { kind: 'coda/token-today', id: 'y', body: buildTodayBody(rows, { now: NOW }) },
    { kind: 'coda/token-day', id: 'bad-id', body: {} },
  ]);
  assert.deepEqual(Object.fromEntries(used), { 'legacy-label': 200, 'claude-opus-5-5': 14, 'group/ds-flash': 10 });
});

test('usedModels：借用也算：coda/token-lending 记录与这台自己的 lending 记录里的型号（只出现在慈善榜或乞讨榜的型号）也能对上价', () => {
  const body = { v: 1, models: ['claude-opus-5-5', 'grok-4.7'], incomplete: false, rows: [[Date.UTC(2026, 10, 20), 1, 0, 1, 2, 3, 4, 1], [Date.UTC(2026, 10, 20, 1), 0, 1, 10, 0, 0, 0, 1]] };
  const local = { record: 'lending', body: { friends: [A], grants: [{ key: 'in:p:a', title: 't', agent: 'x' }], models: ['gemini-4-neon', 'unknown'], rows: [[DAY, 0, 0, 0, 0, 5, 6, 7, 8, 1], [DAY, 1, 0, 0, 1, 1, 0, 0, 0, 1]], quotas: [], incomplete: false } };
  const used = usedModels([{ kind: 'coda/token-lending', id: 'x/2026-11', body }, { kind: 'coda/token-lending', id: 'x/2026-12', body: {} }, { kind: 'coda/token-lending', id: 'bad', body }, local]);
  assert.deepEqual(Object.fromEntries(used), { 'claude-opus-5-5': 10, 'grok-4.7': 10, 'gemini-4-neon': 26, unknown: 1 });
  const record = buildPriceRecord({ used, table, source: 'litellm', fetchedAt: 1 });
  assert.deepEqual(Object.keys(record.models), ['claude-opus-5-5', 'gemini-4-neon', 'grok-4.7']);
});

test('buildPriceRecord：models 只放用到且查得到价的型号，按名字排序；来源与拉取时刻原样写入；合协议', () => {
  const used = new Map([['grok-4.7', 5], ['claude-opus-5-5', 9], ['group/ds-flash', 100], ['gpt-6.2-sol-20261015', 1]]);
  const record = buildPriceRecord({ used, table, source: 'litellm', fetchedAt: 1_700_000_000_000 });
  assert.deepEqual(record, { record: 'prices', source: 'litellm', fetchedAt: 1_700_000_000_000, normalized: true,
    models: { 'claude-opus-5-5': [4, 20, 0.2, 5], 'gpt-6.2-sol-20261015': [2, 10, 0.1, 2.5], 'grok-4.7': [2, 6, 0.5, 0] } });
  assert.deepEqual(Object.keys(record.models), ['claude-opus-5-5', 'gpt-6.2-sol-20261015', 'grok-4.7']);
  assert.equal(pointProblem(PROTOCOL.spec, record, 'spec'), null);
  assert.equal(pointProblem(PROTOCOL.spec, buildPriceRecord({ used, table, source: 'builtin', fetchedAt: null }), 'spec'), null);
  assert.deepEqual(buildPriceRecord({ used: new Map(), table, source: 'builtin', fetchedAt: null }), { record: 'prices', source: 'builtin', fetchedAt: null, normalized: true, models: {} });
  for (const bad of [{ ...record, source: 'other' }, { ...record, models: { x: [1, 2, 3] } }, { ...record, models: { x: [1, 2, 3, -1] } }, { ...record, extra: 1 }, { ...record, fetchedAt: undefined }]) {
    assert.notEqual(pointProblem(PROTOCOL.spec, bad, 'spec'), null);
  }
});

test('buildPriceRecord：超出预算时按 Token 用量从小到大丢掉型号（并列丢名字靠后的），留下的合预算', () => {
  const small = rowsOf(['a', 'b', 'c']);
  const entryBytes = JSON.stringify({ a: [1, 2, 3, 4] }).length - 2 + 1;   // 一个型号在 models 里占的字节（含逗号）
  const base = JSON.stringify({ record: 'prices', source: 'litellm', fetchedAt: 1, normalized: true, models: {} }).length;
  const used = new Map([['a', 5], ['b', 50], ['c', 5]]);
  const one = buildPriceRecord({ used, table: small, source: 'litellm', fetchedAt: 1, maxBytes: base + entryBytes });
  assert.deepEqual(Object.keys(one.models), ['b']);
  const two = buildPriceRecord({ used, table: small, source: 'litellm', fetchedAt: 1, maxBytes: base + 2 * entryBytes });
  assert.deepEqual(Object.keys(two.models), ['a', 'b'], '并列的 a、c 丢 c');
  assert.deepEqual(Object.keys(buildPriceRecord({ used, table: small, source: 'litellm', fetchedAt: 1, maxBytes: base }).models), []);

  // 默认预算（60 KiB）：几千个型号放不下，留下用量最大的那些，整条记录不超过 64 KiB。
  const names = Array.from({ length: 4000 }, (_, i) => `vendor-model-${String(i).padStart(5, '0')}`);
  const big = buildPriceRecord({ used: new Map(names.map((name, i) => [name, i + 1])), table: rowsOf(names), source: 'litellm', fetchedAt: 1 });
  const kept = Object.keys(big.models);
  assert.ok(Buffer.byteLength(JSON.stringify(big)) <= 60 * 1024);
  assert.ok(kept.length > 1000 && kept.length < names.length);
  assert.deepEqual(kept, names.slice(names.length - kept.length), '留下的是 Token 最多的那些');
  assert.equal(pointProblem(PROTOCOL.spec, big, 'spec'), null);
});

test('mergePrices：各台的价格记录合成一张表；同名型号按 LiteLLM、内置、Models.dev 的顺序取，同来源取最新', () => {
  const record = (source, fetchedAt, models) => ({ record: 'prices', source, fetchedAt, models });
  const merged = mergePrices([
    record('builtin', null, { a: [1, 1, 1, 1], b: [1, 1, 1, 1], only: [9, 9, 9, 9] }),
    record('litellm', 100, { a: [2, 2, 2, 2], c: [2, 2, 2, 2] }),
    record('litellm', 300, { a: [3, 3, 3, 3] }),
    record('litellm', 200, { a: [4, 4, 4, 4], b: [4, 4, 4, 4] }),
    record('models.dev', 500, { a: [5, 5, 5, 5], only: [5, 5, 5, 5], m4: [5, 5, 5, 5] }),
    record('models.dev', 400, { m4: [4, 4, 4, 4] }),
  ]);
  assert.deepEqual(merged, { a: [3, 3, 3, 3], b: [4, 4, 4, 4], only: [9, 9, 9, 9], c: [2, 2, 2, 2], m4: [5, 5, 5, 5] });
  assert.deepEqual(mergePrices([]), {});
});

test('costOf：(input×in + output×out + cacheRead×cr + cacheWrite×cw) / 1e6', () => {
  const counts = { input: 1_000_000, output: 500_000, cacheRead: 2_000_000, cacheWrite: 100_000 };
  assert.equal(costOf(counts, [4, 20, 0.2, 5]), 4 + 10 + 0.4 + 0.5);
  assert.equal(costOf({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, [4, 20, 0.2, 5]), 0);
});

const heavy = (start, model, extra = {}) => ({ ...bucket(start, 1_000_000), model, output: 500_000, cacheRead: 2_000_000, cacheWrite: 100_000, ...extra });
const PRICES = { 'claude-opus-5-5': [4, 20, 0.2, 5] };
const OPUS_COST = 4 + 10 + 0.4 + 0.5, OPUS_TOKENS = 3_600_000;

test('summarize：「我」的合计、型号行、请求来源、Agent、设备各行带 cost 与 unpricedTokens；合计只加查得到价的部分，排名仍按 Token', () => {
  const summary = summarize([
    stateOf(X, { author: A, friends: [B] }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [heavy(DAY + 1000, 'claude-opus-5-5'), heavy(DAY + 2000, 'group/ds-flash', { input: 5_000_000 })] }),
    ...usageOf(Y, { author: A, sourceId: 'y', buckets: [heavy(DAY + 3000, 'claude-opus-5-5')] }),
  ], { from: DAY, to: NOW + 1, prices: PRICES });
  const [flash, opus] = summary.mine.models;   // 按 Token：ds-flash 7.6M，opus 7.2M
  assert.equal(opus.model, 'claude-opus-5-5');
  assert.equal(opus.cost, 2 * OPUS_COST);
  assert.equal(opus.unpricedTokens, 0);
  assert.equal(flash.model, 'group/ds-flash');
  assert.equal(flash.cost, 0);
  assert.equal(flash.unpricedTokens, 5_000_000 + 2_600_000);
  assert.equal(summary.mine.cost, 2 * OPUS_COST, '合计只加查得到价的');
  assert.equal(summary.mine.unpricedTokens, flash.totalTokens);
  // 型号行名下的各行：价格就是这个型号的，守恒。
  assert.deepEqual(opus.machines.map(row => [row.machine, row.cost, row.unpricedTokens]), [['Mac', OPUS_COST, 0], ['rig', OPUS_COST, 0]]);
  for (const key of ['items', 'agents']) {
    assert.equal(opus[key].reduce((sum, row) => sum + row.cost, 0), opus.cost, key);
    assert.deepEqual(flash[key].map(row => [row.cost, row.unpricedTokens]), [[0, flash.totalTokens]], key);
  }
  assert.deepEqual(flash.machines.map(row => [row.cost, row.unpricedTokens]), [[0, flash.totalTokens]]);
  // 榜单行同口径；排名规则不变。
  const [me] = summary.board.entries;
  assert.deepEqual([me.author, me.rank, me.cost, me.unpricedTokens], [A, 1, 2 * OPUS_COST, flash.totalTokens]);
  assert.deepEqual(me.models.map(model => [model.model, model.cost, model.unpricedTokens]), [['group/ds-flash', 0, flash.totalTokens], ['claude-opus-5-5', 2 * OPUS_COST, 0]]);
  assert.equal(me.models[1].agents[0].cost, 2 * OPUS_COST);
  assert.equal(me.models[1].items[0].cost, 2 * OPUS_COST);
});

test('summarize：好友的行也按型号名查价；价贵但 Token 少的不改排名（按 Token，平局按回合）', () => {
  const summary = summarize([
    stateOf(X, { author: A, friends: [B] }),
    ...usageOf(X, { author: A, sourceId: 'x', buckets: [heavy(DAY + 1000, 'cheap', { input: 9_000_000 })] }),
    mirrorToday(X, B, 'phone', [heavy(DAY + 1000, 'claude-opus-5-5')]),
  ], { from: DAY, to: NOW + 1, prices: { ...PRICES, cheap: [0.1, 0.1, 0.1, 0.1] } });
  assert.deepEqual(summary.board.entries.map(entry => [entry.author, entry.rank]), [[A, 1], [B, 2]]);
  const friend = summary.board.entries[1];
  assert.equal(friend.cost, OPUS_COST);
  assert.equal(friend.unpricedTokens, 0);
  assert.ok(friend.cost > summary.board.entries[0].cost);
});

test('summarize：没有价格表时 cost 为 0，所有 Token 都算未计价', () => {
  const entries = [stateOf(X, { author: A }), ...usageOf(X, { author: A, sourceId: 'x', buckets: [heavy(DAY + 1000, 'claude-opus-5-5')] })];
  for (const options of [{}, { prices: {} }]) {
    const summary = summarize(entries, { from: DAY, to: NOW + 1, ...options });
    assert.deepEqual([summary.mine.cost, summary.mine.unpricedTokens], [0, OPUS_TOKENS]);
    assert.deepEqual([summary.board.entries[0].cost, summary.board.entries[0].unpricedTokens], [0, OPUS_TOKENS]);
    assert.deepEqual(summary.mine.models.map(model => [model.cost, model.unpricedTokens]), [[0, OPUS_TOKENS]]);
  }
  assert.deepEqual(summarize([], { from: DAY, to: NOW + 1 }).mine.cost, 0);
});

// ——— 内置快照的生成脚本：下载出问题就失败，旧快照不动 ———

const response = (status, body) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => { if (body instanceof Error) throw body; return body; } });

test('update-prices：响应不是 2xx、正文解析不了、筛完为空，都抛错且旧快照原样不动；成功才写入', async t => {
  const { updatePrices } = await import('../../../plugins/token-board/scripts/update-prices.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'token-board-prices-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'prices-builtin.json');
  writeFileSync(file, '{"old":[1,2,3,4]}\n');
  for (const fetch of [response(503, LITELLM), response(200, new SyntaxError('坏 JSON')), response(200, {}), response(200, { 'azure/gpt-6.2-sol': { ...LITELLM['azure/gpt-6.2-sol'] } }), response(200, { 'gpt-6.2-image': LITELLM['gpt-6.2-image'] })]) {
    await assert.rejects(updatePrices({ fetch, file }));
    assert.equal(readFileSync(file, 'utf8'), '{"old":[1,2,3,4]}\n');
  }
  await updatePrices({ fetch: response(200, LITELLM), file });
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(file, 'utf8'))).sort(), Object.keys(table).sort());
});

test('update-prices：命令行遇到 HTTP 503 以非零退出，真正的内置快照不被改动', () => {
  const snapshot = new URL('../../../plugins/token-board/lib/prices-builtin.json', import.meta.url);
  const before = readFileSync(snapshot, 'utf8');
  const stub = 'data:text/javascript,globalThis.fetch=async()=>({ok:false,status:503})';
  const result = spawnSync(process.execPath, ['--import', stub, fileURLToPath(new URL('../../../plugins/token-board/scripts/update-prices.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /503/);
  assert.equal(readFileSync(snapshot, 'utf8'), before);
});

test('resolvePrice：按榜单上已归并的型号名直接查价，不再剥 -free／:free：已归并的 x-free 查 x-free，不借 x 的价', () => {
  const flash = [0.1, 0.4, 0.01, 0], priced = { 'deepseek/deepseek-v4.1-flash': flash, 'moonshot/kimi-k3.1-pro': [2, 10, 0.2, 2], 'x-free': [1, 1, 1, 1], x: [9, 9, 9, 9] };
  assert.deepEqual(resolvePrice(modelName({ asked: 'opencode-zen/deepseek-v4.1-flash-free' }), { 'opencode-zen/deepseek-v4.1-flash': flash }), flash, '归并后的名字直接命中');
  assert.deepEqual(resolvePrice(modelName({ asked: 'deepseek-v4.1-flash:free' }), priced), flash);
  assert.deepEqual(resolvePrice(modelName({ asked: 'kimi-code/k3.1-pro:free' }), priced), [2, 10, 0.2, 2]);
  assert.equal(resolvePrice('deepseek-v4.1-flash-free', { 'deepseek/deepseek-v4.1-flash': flash }), null, '没经归并的带后缀名字不借基础型号的价');
  assert.deepEqual(resolvePrice(modelName({ asked: 'x-free-free' }), priced), [1, 1, 1, 1], 'x-free-free 归并成 x-free，不二次剥成 x');
  assert.equal(resolvePrice(modelName({ asked: 'x-free-free' }), { x: [9, 9, 9, 9] }), null);
});

test('usedModels：本机与镜像的 lending 记录里 -free／:free 的型号按基础型号累计', () => {
  const body = { v: 1, models: ['deepseek-v4.1-flash-free', 'deepseek-v4.1-flash'], incomplete: false, rows: [[Date.UTC(2026, 10, 20), 1, 0, 1, 0, 0, 0, 1], [Date.UTC(2026, 10, 20, 1), 0, 1, 10, 0, 0, 0, 1]] };
  const local = { record: 'lending', body: { friends: [A], grants: [{ key: 'in:p:a', title: 't', agent: 'x' }], models: ['deepseek-v4.1-flash:free'], rows: [[DAY, 0, 0, 0, 0, 5, 0, 0, 0, 1]], quotas: [], incomplete: false } };
  assert.deepEqual(Object.fromEntries(usedModels([{ kind: 'coda/token-lending', id: 'x/2026-11', body }, local])), { 'deepseek-v4.1-flash': 16 });
});

test('mergePrices：新记录（normalized）的键就是最终型号键，只套精确别名；旧记录（没有 normalized）的键先按原始名归并，旧的非规范零价跳过', () => {
  const record = (source, fetchedAt, models, normalized) => ({ record: 'prices', source, fetchedAt, ...(normalized === undefined ? {} : { normalized }), models });
  const flash = [0.1, 0.4, 0.01, 0];
  const merged = mergePrices([
    record('litellm', 100, { 'deepseek-v4.1-flash': flash }, true),
    record('litellm', 900, { 'deepseek-v4.1-flash:free': [0, 0, 0, 0], 'zai/glm-4.5-flash': [0, 0, 0, 0], 'x-free': [1, 1, 1, 1], 'p/m-free': [2, 2, 2, 2], 'special:free': [3, 3, 3, 3] }, true),
    record('litellm', 50, { 'opencode-go/kimi-k3.1-pro': [1, 2, 3, 4] }),
    record('litellm', 40, { 'other-free': [1, 2, 3, 4], 'deepseek-r1:free': [0, 0, 0, 0] }),
  ]);
  assert.deepEqual(merged, { 'deepseek-v4.1-flash': flash, 'deepseek-v4.1-flash:free': [0, 0, 0, 0], 'zai/glm-4.5-flash': [0, 0, 0, 0], 'x-free': [1, 1, 1, 1], 'p/m-free': [2, 2, 2, 2], 'special:free': [3, 3, 3, 3],
    'moonshot/kimi-k3.1-pro': [1, 2, 3, 4], other: [1, 2, 3, 4] });
  assert.deepEqual(mergePrices([record('litellm', 1, { a: [1, 1, 1, 1] }, 'true'), record('litellm', 1, { b: [1, 1, 1, 1] }, 1)]), {}, 'normalized 不是布尔的整条跳过');
});

test('resolvePrice 档位尾缀只对已知用这套命名的供应方与模型族剥：other/custom-high 即使表里有 other/custom 也是未计价', () => {
  const own = { 'other/custom': [1, 2, 0, 0], 'claude-opus-4-6': [5, 25, 0.5, 6.25], 'gemini/gemini-4-carbon': [2, 12, 0.2, 0] };
  assert.equal(resolvePrice('other/custom-high', own), null);
  assert.equal(resolveAcross('other/custom-high', [{ table: own }]), null);
  assert.deepEqual(resolvePrice('other/custom', own), [1, 2, 0, 0], '完整键照常精确命中');
  assert.deepEqual(resolvePrice('anthropic/claude-opus-4-6-high', own), own['claude-opus-4-6']);
  assert.deepEqual(resolvePrice('antigravity/gemini-4-carbon-low', own), own['gemini/gemini-4-carbon']);
  assert.deepEqual(resolvePrice('opencode-go/claude-opus-4-6-thinking', own), own['claude-opus-4-6'], '已知模型族换了转售前缀也剥');
  const record = buildPriceRecord({ used: new Map([['other/custom-high', 1000], ['claude-opus-4-6-high', 10]]), table: own, source: 'litellm', fetchedAt: 1 });
  assert.deepEqual(Object.keys(record.models), ['claude-opus-4-6-high'], '榜上 other/custom-high 记为未定价');
});

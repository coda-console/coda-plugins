// 型号行的短名：Claude 系列写官方短名，去掉厂商前缀和日期后缀；别的型号原样。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { shortModel } from '../../../plugins/token-board/view/model-name.mjs';

test('Claude 系列写成官方短名，日期后缀、厂商前缀和旧写法都认', () => {
  const cases = {
    'claude-opus-5-5': 'Opus 5.5', 'claude-sonnet-5-5': 'Sonnet 5.5', 'claude-fable-5-2': 'Fable 5.2', 'claude-haiku-5-5': 'Haiku 5.5',
    'claude-opus-5-5-20261015': 'Opus 5.5', 'claude-opus-5-5@20261015': 'Opus 5.5', 'anthropic/claude-opus-5-5-2026-10-15': 'Opus 5.5',
    'claude-sonnet-4': 'Sonnet 4', 'claude-3-5-sonnet-20241022': 'Sonnet 3.5', 'claude-3-opus': 'Opus 3',
  };
  for (const [model, short] of Object.entries(cases)) assert.equal(shortModel(model), short, model);
});

test('别的型号没有通行短名：只去前缀和日期，其余原样；服务地址和怪名字不动', () => {
  const cases = {
    'gpt-6.2-sol': 'gpt-6.2-sol', 'deepseek-v4.1-flash': 'deepseek-v4.1-flash', 'gemini/gemini-4-neon': 'gemini-4-neon', 'grok-4.7': 'grok-4.7',
    'gpt-5-2025-08-07': 'gpt-5', 'claude-opus-5-5-bedrock': 'claude-opus-5-5-bedrock', 'coda://openai-responses/1': 'coda://openai-responses/1', 'a/': 'a/', '?': '?',
  };
  for (const [model, short] of Object.entries(cases)) assert.equal(shortModel(model), short, model);
});

test('Kimi K3.1 Pro 的短名保留 Kimi 品牌', () => {
  assert.equal(shortModel('moonshot/kimi-k3.1-pro'), 'Kimi K3.1 Pro');
  assert.equal(shortModel('moonshot/kimi-k3.1-pro-highspeed'), 'kimi-k3.1-pro-highspeed');
});

// 仿 LiteLLM 价目表（model_prices_and_context_window.json）结构的小 fixture：键是型号名，值带 litellm_provider 与每 Token 美元价；官方厂商与转售商并存。
const entry = (litellm_provider, input, output, cacheRead, cacheWrite, mode = 'chat') => ({
  litellm_provider, mode, input_cost_per_token: input, output_cost_per_token: output,
  ...(cacheRead === undefined ? {} : { cache_read_input_token_cost: cacheRead }), ...(cacheWrite === undefined ? {} : { cache_creation_input_token_cost: cacheWrite }),
});

export const LITELLM = {
  sample_spec: { litellm_provider: 'one of https://docs.litellm.ai/docs/providers', mode: 'one of chat', input_cost_per_token: 0, output_cost_per_token: 0 },
  // 官方厂商
  'claude-opus-5-5': entry('anthropic', 4e-6, 2e-5, 2e-7, 5e-6),
  'gpt-6.2-sol': entry('openai', 2e-6, 1e-5, 1e-7, 2.5e-6),
  'gemini/gemini-4-neon': entry('gemini', 3e-6, 1.5e-5, 1.5e-7),
  'xai/grok-4.7': entry('xai', 2e-6, 6e-6, 5e-7),
  'deepseek/deepseek-v4-flash': entry('deepseek', 1.4e-7, 2.8e-7, 2.8e-8),
  'moonshot/kimi-k3': entry('moonshot', 6e-7, 2.5e-6, 1.5e-7),
  'moonshot/kimi-k3.1-pro': entry('moonshot', 2e-6, 1e-5, 2e-7, 2e-6),
  'moonshot/kimi-k3.1-pro-highspeed': entry('moonshot', 4e-6, 2e-5, 2e-7, 4e-6),
  'zai/glm-5': entry('zai', 6e-7, 2.2e-6, 1.1e-7),
  'dashscope/qwen4-max': entry('dashscope', 1.2e-6, 6e-6),
  'mistral/mistral-large-3': entry('mistral', 2e-6, 6e-6),
  // 转售或代理：同名下的价格不能取，独有的型号查不到
  'azure/gpt-6.2-sol': entry('azure', 9e-6, 9e-5, 9e-7, 9e-6),
  'azure_ai/grok-4.7': entry('azure_ai', 9e-6, 9e-5),
  'perplexity/gemini-4-neon': entry('perplexity', 9e-6, 9e-5),
  'bedrock/claude-opus-5-5': entry('bedrock', 9e-6, 9e-5, 9e-7, 9e-6),
  'claude-opus-5-5-bedrock': entry('bedrock', 8e-6, 8e-5),
  'openrouter/deepseek/deepseek-v4.1-flash': entry('openrouter', 1e-7, 2e-7),
  'fireworks_ai/deepseek-v4.1-flash': entry('fireworks_ai', 1e-7, 2e-7),
  'deepseek-v4.1-flash': entry('fireworks_ai', 1e-7, 2e-7),
  'opencode-go/grok-4.7': entry('opencode_go', 9e-6, 9e-5),
  // 只有转售商报价的 Kimi 型号（Kimi Code 本机 ID 的别名目标，见 prices.mjs 的 MODEL_ALIASES）
  'tencent/kimi-k2.8-preview': entry('tencent', 1e-6, 4e-6, 2.5e-7, 0),
  'tencent/kimi-k2.7-code-highspeed': entry('tencent', 1.9e-6, 8e-6, 3.8e-7, 0),
  // 缺价：input 或 output 没有的丢掉；缓存价没有的按 0
  'gpt-no-output': { litellm_provider: 'openai', mode: 'chat', input_cost_per_token: 1e-6 },
  'gpt-no-input': { litellm_provider: 'openai', mode: 'chat', output_cost_per_token: 1e-6 },
  'gpt-6.2-image': { litellm_provider: 'openai', mode: 'image_generation', output_cost_per_image: 0.04 },
};

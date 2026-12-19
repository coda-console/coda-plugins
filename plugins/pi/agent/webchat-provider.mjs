// Loaded only as a Pi extension. Static imports use Pi's embedded SDK even
// when the Coda plugin has no node_modules of its own.
import { openAICompletionsApi, lazyStream, isRetryableAssistantError, isContextOverflow } from '@earendil-works/pi-ai/compat';
import { WEB_CHAT, WEB_IDS } from './config-options.mjs';
import { listModels, webChatService } from './providers.mjs';

// Pi can retry both before HTTP headers and after a failed assistant stream.
// Stop both here, before an RPC abort can race a zero-delay retry. Only the
// owner's WebChat provider uses this wrapper, never the other OpenAI rows.
const api = openAICompletionsApi();
function streamSimple(model, context, options) {
  async function* once() {
    for await (const event of api.streamSimple(model, context, { ...options, maxRetries: 0 })) {
      // Pi also treats overflow as a request to summarize and try again.
      if (event.type === 'error' && event.reason === 'error') {
        const overflow = isContextOverflow(event.error, model.contextWindow);
        if (overflow || isRetryableAssistantError(event.error)) {
          const errorMessage = overflow
            ? '本机网页 Chat 输入过长，未自动压缩或重发。请缩短输入或减少工具返回的内容。'
            : '本机网页 Chat 请求中断，未自动重发。自动重连只恢复连接，结果不明时请勿重发消息或工具调用。';
          yield { ...event, error: { ...event.error, errorMessage } };
          return;
        }
      }
      yield event;
    }
  }
  return lazyStream(model, async () => once(), undefined, options?.signal);
}

export default async function webChatProvider(pi) {
  // Never read or cache the owner's catalog in ordinary provider rows.
  const service = webChatService();
  if (!service) return;
  try {
    const models = (await listModels({ ...service, reasoning: false, vision: false }, undefined,
      (url, init) => fetch(url, { ...init, redirect: 'error' }))).filter(m => WEB_IDS.includes(m.id));
    for (const model of models) {
      if (model.id === 'gemini-web') continue;
      model.reasoning = true;
      model.thinkingLevelMap = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null };
      model.compat = { thinkingFormat: 'openai', supportsReasoningEffort: true };
    }
    if (models.some(m => m.id === 'gemini-web') && new Set(models.map(m => m.id)).size === models.length) pi.registerProvider(WEB_CHAT, {
      name: '模型路由 · 本机网页 Chat', baseUrl: service.url, apiKey: 'none', api: service.api, models,
      streamSimple,
    });
  } catch {
    process.stderr.write('[pi-agent] 本机网页 Chat 未就绪，请检查 Gemini Bridge 后重新读取模型。\n');
  }
}

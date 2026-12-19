// Loaded only as a Pi extension. Static imports use Pi's embedded SDK even
// when the Coda plugin has no node_modules of its own.
import { createHash } from 'node:crypto';
import { openAICompletionsApi, lazyStream, isRetryableAssistantError, isContextOverflow } from '@earendil-works/pi-ai/compat';
import { webReadThread, unsent } from './webchat-read-thread.mjs';
import { WEB_CHAT, WEB_IDS } from './config-options.mjs';
import { listModels, webChatService } from './providers.mjs';

const localFetch = (url, init) => fetch(url, { ...init, redirect: 'error' });
const piSessionId = /^[\da-f]{8}-[\da-f]{4}-[47][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

function withoutSession(headers) {
  return Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() !== 'x-session-id'));
}

// Pi can retry both before HTTP headers and after a failed assistant stream.
// Stop both here, before an RPC abort can race a zero-delay retry. Only the
// owner's WebChat provider uses this wrapper, never the other OpenAI rows.
const api = openAICompletionsApi();
function streamSimple(service, prepare, model, context, options) {
  async function* once() {
    // Keep the raw ID out of SDK affinity headers and prompt_cache_key.
    const { sessionId, ...request } = options ?? {};
    const target = { ...model, headers: withoutSession(model.headers) };
    // A null SDK header also removes any OpenAI client default.
    request.headers = { ...withoutSession(request.headers), 'x-session-id': null };
    const local = target.provider === WEB_CHAT && target.api === service.api && target.baseUrl === service.url && WEB_IDS.includes(target.id);
    const valid = local && typeof sessionId === 'string' && piSessionId.test(sessionId);
    const thread = prepare(target, context, valid ? sessionId : undefined, request.reasoning);
    let blocked = false;
    if (local) {
      request.fetch = localFetch;
      if (valid)
        request.headers['x-session-id'] = createHash('sha256').update('coda/pi/webchat/v1\0' + sessionId.toLowerCase()).digest('hex');
    }
    if (thread) request.fetch = (url, init) => {
      let body;
      try {
        if (String(url) !== service.url + '/chat/completions' ||
            new Headers(init.headers).get('x-session-id') !== request.headers['x-session-id']) throw Error(unsent);
        body = thread.body(JSON.parse(init.body));
      } catch {
        blocked = true;
        throw Error(unsent);
      }
      return localFetch(url, { ...init, body });
    };
    for await (const event of api.streamSimple(target, context, { ...request, maxRetries: 0 })) {
      if (event.type === 'done') thread?.done(event.message);
      if (event.type === 'error') thread?.clear();
      if (blocked) throw Error(unsent);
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
    const models = (await listModels({ ...service, reasoning: false, vision: false }, undefined, localFetch)).filter(m => WEB_IDS.includes(m.id));
    for (const model of models) {
      if (model.id === 'gemini-web') continue;
      model.reasoning = true;
      model.thinkingLevelMap = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null };
      model.compat = { thinkingFormat: 'openai', supportsReasoningEffort: true };
    }
    if (models.some(m => m.id === 'gemini-web') && new Set(models.map(m => m.id)).size === models.length) pi.registerProvider(WEB_CHAT, {
      name: '模型路由 · 本机网页 Chat', baseUrl: service.url, apiKey: 'none', api: service.api, models,
      streamSimple: streamSimple.bind(null, service, webReadThread(pi, service)),
    });
  } catch {
    process.stderr.write('[pi-agent] 本机网页 Chat 未就绪，请检查 Gemini Bridge 后重新读取模型。\n');
  }
}

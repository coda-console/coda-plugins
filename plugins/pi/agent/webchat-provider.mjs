// Loaded only as a Pi extension. Static imports use Pi's embedded SDK even
// when the Coda plugin has no node_modules of its own.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openAICompletionsApi, lazyStream, isRetryableAssistantError, isContextOverflow } from '@earendil-works/pi-ai/compat';
import { webReadThread, unsent } from './webchat-read-thread.mjs';
import { WEB_CHAT, WEB_IDS, WEB_ENTRY_FILE, webResource } from './config-options.mjs';
import { listModels, webChatService } from './providers.mjs';

const localFetch = (url, init) => fetch(url, { ...init, redirect: 'error' });
const piSessionId = /^[\da-f]{8}-[\da-f]{4}-[47][\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

function withoutSession(headers) {
  return Object.fromEntries(Object.entries(headers ?? {}).filter(([name]) => name.toLowerCase() !== 'x-session-id'));
}

// 模型路由在转发给网关之前就回的两种 404。别的任何答复都可能来自网关。
async function expired(reply) {
  if (reply.status !== 404) return false;
  const message = (await reply.clone().json().catch(() => null))?.error?.message;
  return message === '没有这个本机入口' || message === '本机入口已失效';
}

// 经插件模块向 Coda 取当前入口；本进程环境里的地址停在启动那一刻。
async function currentEntry(signal) {
  const address = readFileSync(join(process.env.CODA_PLUGIN_STATE, WEB_ENTRY_FILE), 'utf8');
  const timeout = AbortSignal.timeout(5000);
  const reply = await localFetch(address, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  return reply.ok ? reply.text() : '';
}

// 只在确认请求没进网关（上面的 404、连接被拒）时换新入口重发，每个请求最多一次。绑定没变才换：同一台
// 持有机的同一本机网页服务、同一来源绑定、仍列出同一模型；请求体原样重发，强度随之不变。
function webEntry(service) {
  let base = service.url, binding;
  async function move(used, model, signal) {
    try {
      const next = await currentEntry(signal);
      if (!next || next === used || webResource(next) !== webResource(service.url)) return false;
      const listed = await listModels({ ...service, url: next }, undefined, localFetch);
      // 启动读模型时还没有绑定可比，接受当前这个，机主的选档指纹由插件入口核对。
      if (binding ? !listed.some(m => m.id === model && m.webBinding === binding)
        : model || !listed.every(m => m.webBinding)) return false;
      base = next;
      return true;
    } catch { return false; }
  }
  return {
    bind(models) { binding = models[0]?.webBinding; },
    async fetch(url, init) {
      const used = base;
      const send = () => localFetch(String(url).replace(service.url, base), init);
      const model = () => init.body && JSON.parse(init.body).model;
      let reply;
      try { reply = await send(); }
      catch (error) {
        if (error.cause?.code !== 'ECONNREFUSED' || !await move(used, model(), init.signal)) throw error;
        return send();
      }
      return await expired(reply) && await move(used, model(), init.signal) ? send() : reply;
    },
  };
}

// Pi can retry both before HTTP headers and after a failed assistant stream.
// Stop both here, before an RPC abort can race a zero-delay retry. Only the
// owner's WebChat provider uses this wrapper, never the other OpenAI rows.
const api = openAICompletionsApi();
function streamSimple(service, entry, prepare, model, context, options) {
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
      request.fetch = entry.fetch;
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
      return entry.fetch(url, { ...init, body });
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
    const entry = webEntry(service);
    const models = (await listModels({ ...service, reasoning: false, vision: false }, undefined, entry.fetch)).filter(m => WEB_IDS.includes(m.id));
    entry.bind(models);
    for (const model of models) {
      if (model.id === 'gemini-web') continue;
      model.reasoning = true;
      model.thinkingLevelMap = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null };
      model.compat = { thinkingFormat: 'openai', supportsReasoningEffort: true };
    }
    if (models.some(m => m.id === 'gemini-web') && new Set(models.map(m => m.id)).size === models.length) pi.registerProvider(WEB_CHAT, {
      name: '模型路由 · 本机网页 Chat', baseUrl: service.url, apiKey: 'none', api: service.api, models,
      streamSimple: streamSimple.bind(null, service, entry, webReadThread(pi, service)),
    });
  } catch {
    process.stderr.write('[pi-agent] 本机网页 Chat 未就绪，请检查 Gemini Bridge 后重新读取模型。\n');
  }
}

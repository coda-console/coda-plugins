// 6 种协议的统一上游调用：Source 直连（direct 流）、连通测试与日常路由共用。
// 只放行协议自己的路径与方法，鉴权头只由本机按 Source 配置注入；不跟随重定向，响应体逐块透传，只旁路嗅探型号。
import { authOf, requestHeaders } from './protocols.mjs';
import { stripHeaders } from './router.mjs';

export const LIMITS = { jsonSniff: 256 * 1024, sseSniff: 8 * 1024 };
const MODEL = /^[A-Za-z0-9._-]+$/;
const GEMINI = /^\/models\/([^/:]+):(generateContent|streamGenerateContent)$/;
// 路径 → 允许的方法；decisions、system-one 只有一个固定端点，另见 ENDPOINTS。
const ROUTES = {
  'openai-completions': { '/chat/completions': ['POST'], '/models': ['GET'] },
  'openai-responses': { '/responses': ['POST'], '/models': ['GET'] },
  'anthropic-messages': { '/messages': ['POST'], '/messages/count_tokens': ['POST'], '/models': ['GET'] },
  'google-gemini': { '/models': ['GET'] },
};
const ENDPOINTS = { decisions: '/decisions', 'system-one': '/systemone' };
// 调用方不能带的头：凭据归本机按 Source 注入，其余是本机重算的传输头。
const DROPPED = ['host', 'content-length', 'accept-encoding', 'authorization', 'x-api-key', 'x-goog-api-key', 'cookie', 'set-cookie'];
const NOT_RELAYED = ['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-encoding', 'content-length'];

export const failure = (status, text) => new Response(JSON.stringify({ error: { message: text } }), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
const scrub = (text, key) => (key ? text.replaceAll(key, '***') : text).slice(0, 200);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Source 的上游根地址：Anthropic 的 baseUrl 规范化后（如 /v1/. 即 /v1）不以 /v1 结尾时补 /v1，直连、连通测试、型号探测与日常路由共用；其余协议原样。
export function baseOf(source) {
  if (source.protocol !== 'anthropic-messages') return source.baseUrl;
  const { origin, pathname } = new URL(source.baseUrl), path = pathname.replace(/\/+$/, '');
  return origin + (path.endsWith('/v1') ? path : `${path}/v1`);
}

// 路径与方法合规则返回 { endpoint, model? }，否则 { status, text }。
export function resolve(source, method, path) {
  const { protocol } = source, fixed = ENDPOINTS[protocol];
  if (fixed) {
    if (![fixed, `${fixed}/`, '/', ''].includes(path)) return { status: 400, text: `${protocol} 只有 POST ${fixed}` };
    return method === 'POST' ? { endpoint: source.baseUrl.endsWith(fixed) ? '' : fixed } : { status: 405, text: `${protocol} 的 ${fixed} 只收 POST` };
  }
  const gemini = protocol === 'google-gemini' ? GEMINI.exec(path) : null;
  if (gemini) {
    const model = gemini[1];
    if (!MODEL.test(model) || /^\.+$/.test(model)) return { status: 400, text: 'Gemini 的型号名只许字母、数字、. _ -' };
    return method === 'POST' ? { endpoint: path, model } : { status: 405, text: 'Gemini 的生成端点只收 POST' };
  }
  const methods = ROUTES[protocol][path];
  if (!methods) return { status: 400, text: `${protocol} 不支持路径 ${path}` };
  return methods.includes(method) ? { endpoint: path } : { status: 405, text: `${protocol} 的 ${path} 只收 ${methods.join(' 或 ')}` };
}

// 返回要发的字节与请求的型号。Source 的 extraBody 作顶层默认值，调用方已写的字段优先；overrideModel（日常路由选定的型号）盖过 model。
// 无须改写，或请求不是 JSON 对象时，原样返回字节。
function merged(source, body, headers, overrideModel) {
  if (!body?.length || !/json/i.test(headers['content-type'] ?? '')) return { body };
  let parsed;
  try { parsed = JSON.parse(body.toString('utf8')); } catch { return { body }; }
  if (!isObject(parsed)) return { body };
  if (!Object.keys(source.extraBody).length && overrideModel === undefined) return { body, model: parsed.model };
  const next = { ...source.extraBody, ...parsed, ...(overrideModel === undefined ? {} : { model: overrideModel }) };
  return { body: Buffer.from(JSON.stringify(next)), model: next.model };
}

// 作为空间模型服务提供的 Responses 来源（stateless）：合并 extraBody 之后、转发之前再查一遍正文，持有机上不留可续接的状态。
// 不论内容类型都按 JSON 读：不能带 previous_response_id、conversation，不能 background: true、store: true；store 没写补 false。返回 { body } 或 { problem }。
function stateless(body) {
  let parsed;
  try { parsed = JSON.parse(body?.toString('utf8') ?? ''); } catch {}
  if (!isObject(parsed)) return { problem: '请求体须为 JSON 对象' };
  if (parsed.previous_response_id != null) return { problem: '不支持有状态的 previous_response_id，请带完整的上下文重试' };
  if (parsed.conversation != null) return { problem: '不支持有状态的 conversation，请带完整的上下文重试' };
  if (parsed.background === true) return { problem: '不支持 background: true' };
  if (parsed.store === true) return { problem: '不支持 store: true' };
  return { body: parsed.store === undefined ? Buffer.from(JSON.stringify({ ...parsed, store: false })) : body };
}

const modelOf = json => {
  const one = Array.isArray(json) ? json.map(modelOf).find(Boolean) : json?.model ?? json?.modelVersion ?? json?.message?.model ?? json?.response?.model;
  return typeof one === 'string' && one ? one.slice(0, 200) : null;
};
// SSE 只看开头几 KiB 里的 data: 行（逐行容错）；非流式 JSON 看整份。
function sniff(sse, bytes) {
  const text = Buffer.concat(bytes).toString('utf8');
  if (!sse) { try { return modelOf(JSON.parse(text)); } catch { return null; } }
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try { const model = modelOf(JSON.parse(line.slice(5))); if (model) return model; } catch {}
  }
  return null;
}

// 把上游响应体逐块转给调用方，同时收集型号嗅探用的开头；读完、出错或被中止时 settle 一次。
function relay(response, type, signal, key, settle) {
  const reader = response.body.getReader(), sse = /event-stream/i.test(type), limit = sse ? LIMITS.sseSniff : LIMITS.jsonSniff, head = [];
  let size = 0, ended = false, out;
  const end = (error, clean = false) => {
    if (ended) return;
    ended = true;
    signal?.removeEventListener('abort', aborted);
    settle({ actualModel: sse || (clean && size <= limit) ? sniff(sse, head) : null, error });
  };
  // 中止要让消费端读到错误，不能当成正常结束。
  const aborted = () => { end('已取消'); out?.error(signal.reason ?? new Error('已取消')); reader.cancel().catch(() => {}); };
  signal?.addEventListener('abort', aborted, { once: true });
  return new ReadableStream({
    start(controller) { out = controller; },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (ended) return;
        if (done) { end(null, true); controller.close(); return; }
        if (size < limit) head.push(value);
        size += value.length;
        controller.enqueue(value);
      } catch (error) { end(signal?.aborted ? '已取消' : scrub(String(error?.cause?.code ?? error?.message ?? error), key)); controller.error(error); }
    },
    cancel(reason) { end('已取消'); return reader.cancel(reason); },
  }, { highWaterMark: 0 });
}

// request：{ method, path, search?, headers?, body? }（path 是协议的路径后缀，body 是 Buffer）。
// 返回 { response, requestedModel, finished }：response 是（含本机拒绝与失败的）完整 Response；
// finished 在响应体读完、出错或被中止后落定为 { actualModel, error }，从不 reject。`stateless`：Responses 推理请求的正文二次校验（见 stateless），不合规则回 400、不转发。
export async function invokeSource(source, apiKey, request, { signal, fetch = globalThis.fetch, overrideModel, stateless: checked = false } = {}) {
  const local = (status, text, requestedModel = null) => ({ response: failure(status, text), requestedModel, finished: Promise.resolve({ actualModel: null, error: text }) });
  const route = resolve(source, request.method, request.path);
  if (route.status) return local(route.status, route.text);
  if (authOf(source).kind !== 'none' && !apiKey) return local(503, '这个 Source 还没有设置 API Key');
  const caller = stripHeaders(request.headers ?? {}, [...DROPPED, authOf(source).header].filter(Boolean));
  let { body, model } = merged(source, request.body, caller, overrideModel);
  if (checked && source.protocol === 'openai-responses' && route.endpoint === '/responses') {
    const sealed = stateless(body);
    if (sealed.problem) return local(400, sealed.problem);
    ({ body } = sealed);
    caller['content-type'] = 'application/json';
  }
  const requestedModel = typeof model === 'string' ? model : route.model ?? null;
  const params = new URLSearchParams(request.search ?? '');
  params.delete('key');   // 凭据只由本机注入，任何协议都不转发调用方的 key 查询参数
  const url = `${baseOf(source)}${route.endpoint}${params.size ? `?${params}` : ''}`;
  let upstream;
  try {
    upstream = await fetch(url, {
      method: request.method, headers: { ...caller, ...requestHeaders(source, apiKey) }, redirect: 'manual', signal,
      ...(request.method === 'GET' || !body ? {} : { body }),
    });
  } catch (error) {
    const text = signal?.aborted ? '已取消' : `上游没有回应：${scrub(String(error?.cause?.code ?? error?.message ?? error), apiKey)}`;
    return local(signal?.aborted ? 499 : 502, text, requestedModel);
  }
  const headers = new Headers();
  for (const [name, value] of upstream.headers) if (!NOT_RELAYED.includes(name) && !name.startsWith('proxy-')) headers.append(name, value);
  if (!upstream.body) return { response: new Response(null, { status: upstream.status, headers }), requestedModel, finished: Promise.resolve({ actualModel: null, error: null }) };
  let settle;
  const finished = new Promise(resolve => { settle = resolve; });
  const stream = relay(upstream, upstream.headers.get('content-type') ?? '', signal, apiKey, settle);
  return { response: new Response(stream, { status: upstream.status, headers }), requestedModel, finished };
}

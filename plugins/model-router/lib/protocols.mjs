// Sources（上游连接）的协议定义与配置校验。纯函数，不碰 Coda 与文件系统，也不用 Node 专属全局（管理页核对保存结果时在浏览器里用同一套规整）。
//   { id, name, protocol, baseUrl, authMode, authHeader?, models, headers, extraBody, capabilities, enabled, spaceService }
// API Key 不在其中：它只存在本机的密文文件里（source-store.mjs），请求头里由持有机在发上游请求时才拼上（requestHeaders）。

export const SOURCE = 'model-router/source@1';
export const CAPABILITIES = ['text', 'structured', 'vision', 'decision'];
// auth：协议默认的鉴权 { kind: 'bearer' } 或 { kind: 'header', header }；standard：有统一的 GET /models，能探测上游型号，也只有这三种能作为空间模型服务提供（spaceService）；headers：协议自带的固定请求头。
export const PROTOCOLS = {
  'openai-responses': { auth: { kind: 'bearer' }, standard: true, capabilities: ['text', 'structured', 'vision'], headers: {} },
  'openai-completions': { auth: { kind: 'bearer' }, standard: true, capabilities: ['text', 'structured', 'vision'], headers: {} },
  'anthropic-messages': { auth: { kind: 'header', header: 'x-api-key' }, standard: true, capabilities: ['text', 'structured', 'vision'], headers: { 'anthropic-version': '2023-06-01' } },
  'google-gemini': { auth: { kind: 'header', header: 'x-goog-api-key' }, standard: false, capabilities: ['text', 'structured', 'vision'], headers: {} },
  decisions: { auth: { kind: 'bearer' }, standard: false, capabilities: ['decision'], headers: {} },
  'system-one': { auth: { kind: 'bearer' }, standard: false, capabilities: ['decision'], headers: {} },
};
// 输入模态（`/models` 条目的 input_modalities）：来源的 capabilities 含 vision 是 ['text','image']，否则 ['text']；capabilities 不是数组（读不到）为 undefined，即未知。
export const modalitiesOf = capabilities => Array.isArray(capabilities) ? (capabilities.includes('vision') ? ['text', 'image'] : ['text']) : undefined;
// 上游条目自带的 input_modalities：只认 ['text'] 与 ['text','image'] 两种，其余一律当没有（未知）。
export const validModalities = value => Array.isArray(value) && (value.length === 1 ? value[0] === 'text' : value.length === 2 && value[0] === 'text' && value[1] === 'image') ? [...value] : undefined;
export const AUTH_MODES = ['default', 'bearer', 'header', 'none'];
export const LIMITS = { name: 100, models: 200, text: 200, modelsBytes: 24 * 1024, headers: 32, headerValue: 1024, extraBytes: 16 * 1024, depth: 16, key: 4096, host: 300 };

export const ID = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
// 不许覆盖的传输头：路由与上游连接自己管。
const RESERVED = ['host', 'content-length', 'content-type', 'content-encoding', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer', 'expect', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection'];
// 凭据只走密文通道：headers 里不许放这些头。
const CREDENTIALS = ['authorization', 'x-api-key', 'x-goog-api-key', 'cookie', 'set-cookie'];
// 非密配置的全部字段：normalizeSource 只收这些（别的一律拒绝），规整结果也只含这些。
// spaceService：作为本机的空间模型服务提供（默认关闭）；打开后与其他空间物理服务一样，本人空间各台机器、访客与借出的 Agent 都能看到、能用。
export const CONFIG_FIELDS = ['id', 'name', 'protocol', 'baseUrl', 'authMode', 'authHeader', 'models', 'headers', 'extraBody', 'capabilities', 'enabled', 'spaceService'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPlain = value => isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const encoder = new TextEncoder();
const byteLength = text => encoder.encode(text).length;   // UTF-8 字节数；JSON.stringify 的结果总是合规的 UTF-16，与 Buffer.byteLength 相同

export const NON_FINITE = '含非有限数字';

// 根为 0，成员和元素（含标量）各加一层。逆序入栈，让持有机按原顺序深度优先报首错。
// 页面只预检已解析 JSON 的序列化风险：超深也要继续找会被写成 null 的非有限数字。
export function extraBodyProblem(value, { preflight = false } = {}) {
  let depthProblem = null;
  for (const stack = [[value, 0]]; stack.length;) {
    const [item, depth] = stack.pop();
    if (depth > LIMITS.depth) {
      depthProblem ??= `嵌套超过 ${LIMITS.depth} 层`;
      if (!preflight) return depthProblem;
    }
    if (item === null || typeof item === 'boolean') continue;
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) return NON_FINITE;
      continue;
    }
    if (typeof item === 'string') {
      if (!preflight && !item.isWellFormed()) return '含不合法的字符串';
      continue;
    }
    const array = Array.isArray(item);
    if (!preflight && !array && !isPlain(item)) return '须为纯 JSON';
    const children = array ? item : Object.values(item);
    for (let i = children.length - 1; i >= 0; i--) {
      if (i in children) stack.push([children[i], depth + 1]);
    }
  }
  return depthProblem;
}

function baseUrlProblem(value) {
  if (typeof value !== 'string' || !value.trim()) return 'baseUrl 须为非空字符串';
  const text = value.trim();
  let url;
  try { url = new URL(text); } catch { return 'baseUrl 不是合法的 URL'; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'baseUrl 只支持 http: 或 https:';
  if (url.username || url.password || /^[a-z]+:\/\/[^/?#]*@/i.test(text)) return 'baseUrl 不许内嵌用户名密码';
  if (url.host.length > LIMITS.host) return `baseUrl 的主机（含端口）至多 ${LIMITS.host} 个字符`;
  if (url.search || url.hash || text.includes('?') || text.includes('#')) return 'baseUrl 不许带查询串或片段';
  return null;
}

function headerName(value, where) {
  if (typeof value !== 'string' || !TOKEN.test(value)) return `${where} 须为合法的头名称（至多 64 个字符）`;
  if (RESERVED.includes(value.toLowerCase())) return `${where} 不许使用保留的头 ${value.toLowerCase()}`;
  return null;
}

// 返回 `{ source }`（规整后的配置）或 `{ problem }`（第一处错误，不含任何密文）。
export function normalizeSource(input) {
  const fail = problem => ({ problem });
  if (!isPlain(input)) return fail('Source 须为对象');
  const stray = Object.keys(input).find(key => !CONFIG_FIELDS.includes(key));
  if (stray) return fail(`不认识 ${stray}`);
  const { id, name, protocol, baseUrl, authMode = 'default', authHeader, models = [], headers = {}, extraBody = {}, enabled = true, spaceService = false } = input;
  if (typeof id !== 'string' || !ID.test(id)) return fail('id 须为 1–64 个字母、数字、- 或 _');
  if (typeof name !== 'string' || !name.trim() || name.trim().length > LIMITS.name || !name.isWellFormed()) return fail(`name 须为 1–${LIMITS.name} 个字符的非空字符串`);
  if (typeof protocol !== 'string' || !Object.hasOwn(PROTOCOLS, protocol)) return fail(`protocol 须为 ${Object.keys(PROTOCOLS).join('、')} 之一`);
  const url = baseUrlProblem(baseUrl);
  if (url) return fail(url);
  if (!AUTH_MODES.includes(authMode)) return fail(`authMode 须为 ${AUTH_MODES.join('、')} 之一`);
  if (authMode === 'header') {
    const problem = headerName(authHeader, 'authHeader');
    if (problem) return fail(problem);
  } else if (authHeader !== undefined) return fail('authHeader 只能与 authMode 为 header 同用');
  if (!Array.isArray(models)) return fail('models 须为字符串数组');
  if (models.some(model => typeof model !== 'string' || model.length > LIMITS.text || !model.isWellFormed())) return fail(`models 的每项须为至多 ${LIMITS.text} 个字符的字符串`);
  const modelList = [...new Set(models.map(model => model.trim()).filter(Boolean))];
  if (modelList.length > LIMITS.models) return fail(`models 至多 ${LIMITS.models} 项`);
  if (byteLength(JSON.stringify(modelList)) > LIMITS.modelsBytes) return fail(`models 序列化后至多 ${LIMITS.modelsBytes} 字节`);
  if (!isPlain(headers)) return fail('headers 须为对象');
  const entries = Object.entries(headers);
  if (entries.length > LIMITS.headers) return fail(`headers 至多 ${LIMITS.headers} 项`);
  const lowered = new Set();
  for (const [key, value] of entries) {
    const lower = key.toLowerCase();
    const problem = headerName(key, `headers 的头名 ${JSON.stringify(key)}`);
    if (problem) return fail(problem);
    if (CREDENTIALS.includes(lower) || lower === authHeader?.toLowerCase()) return fail(`headers 不是密文通道：不许放凭据头 ${lower}，API Key 请用 apiKey`);
    if (lowered.has(lower)) return fail(`headers 的头 ${lower} 重复`);
    lowered.add(lower);
    if (typeof value !== 'string' || value.length > LIMITS.headerValue || CONTROL.test(value) || !value.isWellFormed()) return fail(`headers.${lower} 须为至多 ${LIMITS.headerValue} 个字符、不含换行与控制字符的字符串`);
  }
  if (!isPlain(extraBody)) return fail('extraBody 须为纯 JSON 对象');
  const body = extraBodyProblem(extraBody);
  if (body) return fail(`extraBody ${body}`);
  if (byteLength(JSON.stringify(extraBody)) > LIMITS.extraBytes) return fail(`extraBody 序列化后至多 ${LIMITS.extraBytes} 字节`);
  const capabilities = input.capabilities === undefined ? [...PROTOCOLS[protocol].capabilities] : input.capabilities;
  if (!Array.isArray(capabilities) || capabilities.some(item => !CAPABILITIES.includes(item))) return fail(`capabilities 须为 ${CAPABILITIES.join('、')} 中的字符串数组`);
  if (typeof enabled !== 'boolean') return fail('enabled 须为布尔');
  if (typeof spaceService !== 'boolean') return fail('spaceService 须为布尔');
  if (spaceService && !PROTOCOLS[protocol].standard) return fail('只有 OpenAI Chat / Responses、Anthropic Messages 来源能作为空间模型服务提供');
  return {
    source: {
      id, name: name.trim(), protocol, baseUrl: trimUrl(baseUrl), authMode, ...(authMode === 'header' ? { authHeader: authHeader.toLowerCase() } : {}),
      models: modelList, headers: Object.fromEntries(entries.map(([key, value]) => [key.toLowerCase(), value])), extraBody: structuredClone(extraBody),
      capabilities: [...new Set(capabilities)], enabled, spaceService,
    },
  };
}

// 条目的非密配置：按 CONFIG_FIELDS 取有的字段，读回条目里的 keySet、configRevision、recordId 与运行信息都不算。
export const publicConfig = entry => Object.fromEntries(CONFIG_FIELDS.filter(key => Object.hasOwn(entry, key)).map(key => [key, entry[key]]));

// 去掉首尾空白与结尾的斜杠：拼路径时不会出现 //。
const trimUrl = value => value.trim().replace(/\/+$/, '');

// 返回规整后的 Key（去首尾空白）或抛 TypeError；消息里没有 Key 本身。
export function normalizeApiKey(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('apiKey 须为非空字符串');
  const key = value.trim();
  if (key.length > LIMITS.key || CONTROL.test(key) || !key.isWellFormed()) throw new TypeError(`apiKey 至多 ${LIMITS.key} 个字符，不许含换行与控制字符`);
  return key;
}

// 生效的鉴权方式：default 取协议默认。返回 { kind: 'none' | 'bearer' | 'header', header? }，头名只在 header 时有，与模式分开，所以头名叫 none、bearer 也不会被误判。
export function authOf(source) {
  if (source.authMode === 'default') return PROTOCOLS[source.protocol].auth;
  return source.authMode === 'header' ? { kind: 'header', header: source.authHeader } : { kind: source.authMode };
}

// 持有机发上游请求的头：协议固定头、Source 的普通头，最后是鉴权（Key 为 null 时不带鉴权头）。
export function requestHeaders(source, key) {
  const auth = authOf(source), headers = { ...PROTOCOLS[source.protocol].headers, ...source.headers };
  if (auth.kind === 'none' || key === null) return headers;
  return { ...headers, ...(auth.kind === 'bearer' ? { authorization: `Bearer ${key}` } : { [auth.header]: key }) };
}

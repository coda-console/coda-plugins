// 本地纯透传 HTTP 路由器：监听 127.0.0.1，按请求体里的 model（逻辑组名）选一个物理叶子，原样转发。
// 例外是 Gemini 格式服务：请求经 gemini.mjs 翻成 OpenAI Chat 走 openai-completions 的同一套路由，回复翻回 Gemini；
// 以及 /sources/<来源 ID>：作为空间模型服务提供的本机来源的薄别名，原样交给 serveSource（来源直连的同一套转发），不选叶子。
// 响应头提交之前按状态码换下一个叶子；一旦开始往客户端写，就不再重试、不拼接别的模型的输出。
// 不记录请求与响应的正文，不记录任何认证头。
import http from 'node:http';
import https from 'node:https';
import { randomBytes } from 'node:crypto';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GEMINI_API, eligibleTiers, geminiGroup, geminiNames, groupNames, hasApi, isGeminiName } from './policy.mjs';
import { GeminiReply, RequestError, modelEntry, parsePath, sendError as sendGeminiError, toChat } from './gemini.mjs';
import { TraceLog } from './trace-log.mjs';

// `base` 是登记给 Coda 的地址的路径；`infer` 是推理端点（在 base 之后），`list` 是模型列表端点。
export const SERVICES = [
  { id: 'openai', api: 'openai-completions', base: '/openai/v1', infer: '/chat/completions', list: ['/models'] },
  { id: 'responses', api: 'openai-responses', base: '/responses/v1', infer: '/responses', list: ['/models'] },
  // Anthropic 基址不含 /v1：客户端请求 /anthropic/v1/messages；有的客户端把基址直接接 /models，也认。
  { id: 'anthropic', api: 'anthropic-messages', base: '/anthropic', infer: '/v1/messages', list: ['/v1/models', '/models'] },
  // Gemini 基址不含版本：客户端请求 /gemini/v1beta/models/<型号>:streamGenerateContent 等，翻成 OpenAI Chat 后经组的 openai-completions 路由（见 gemini.mjs）。
  { id: 'gemini', api: GEMINI_API, base: '/gemini' },
];
export const LIMITS = {
  body: 32 * 1024 * 1024, attempts: 24, connectMs: 10_000, headersMs: 600_000, totalMs: 15 * 60_000,
  failureBody: 256 * 1024, failureBodyMs: 10_000, recent: 50, steps: 64,
};
export const COOLDOWN = {
  fail: 15_000, auth: 5 * 60_000, retryDefault: 60_000, retryMin: 5_000, retryMax: 300_000,
  quotaDefault: 15 * 60_000, quotaMin: 5 * 60_000, quotaMax: 6 * 60 * 60_000,
};
// 作为空间模型服务提供的来源的入口：/sources/<来源 ID> 之后是协议路径（OpenAI 两种的基址带 /v1，Anthropic 的客户端同样请求 /v1/…，开头的 /v1 一律去掉）。
const SOURCE_PATH = /^\/sources\/([A-Za-z0-9_-]{1,64})(\/.*)?$/;
const HOP = new Set(['connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const message = error => String(error?.message ?? error).slice(0, 200);

// 叶子地址 + 剩余路径（含查询串，原样保留）；转发与查本叶子型号共用。
// Anthropic 叶子地址已以 /v1 结尾（OpenCode 适配也支持这类地址）而剩余路径以 /v1/ 开头时，去掉剩余路径开头的 /v1，免得拼成 /v1/v1。
export function upstreamUrl(leaf, rest) {
  const base = leaf.url.replace(/\/+$/, '');
  return base + (leaf.kind === 'anthropic-messages' && base.endsWith('/v1') && rest.startsWith('/v1/') ? rest.slice(3) : rest);
}

// 去掉逐跳头（Connection 列出的头也算）与 `extra` 里的头。
export function stripHeaders(headers, extra = []) {
  const listed = String(headers.connection ?? '').split(',').map(name => name.trim().toLowerCase());
  const out = {};
  for (const [name, value] of Object.entries(headers)) {
    if (HOP.has(name) || name.startsWith('proxy-') || listed.includes(name) || extra.includes(name)) continue;
    out[name] = value;
  }
  return out;
}

// HTTP 日期的三种格式（IMF-fixdate、RFC 850、asctime）：只认这些，别的字符串（如 `-1`）Date.parse 也可能解出过去的日期；asctime 没有时区，补 GMT。
const HTTP_DATES = [
  [/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/, ''],
  [/^[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT$/, ''],
  [/^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/, ' GMT'],
];
// Retry-After：秒数或 HTTP 日期，毫秒数；缺失或不合法为 null。
function parseRetryAfter(value, now) {
  const text = String(value ?? '').trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text) * 1000;
  const date = HTTP_DATES.find(([pattern]) => pattern.test(text));
  const at = date ? Date.parse(text + date[1]) : NaN;
  return Number.isFinite(at) ? at - now : null;
}

// 普通限流的冷却：缺省 60 秒，钳在 5–300 秒。
export function retryAfterMs(value, now = Date.now()) {
  return Math.min(COOLDOWN.retryMax, Math.max(COOLDOWN.retryMin, parseRetryAfter(value, now) ?? COOLDOWN.retryDefault));
}

const QUOTA_CODES = new Set(['insufficient_quota', 'quota_exceeded', 'billing_hard_limit_reached', 'account_deactivated']);
const RATE_CODES = new Set(['rate_limit_exceeded', 'rate_limited', 'too_many_requests', 'requests_per_minute', 'tokens_per_minute', 'rpm_limit_exceeded', 'tpm_limit_exceeded', 'concurrency_limit_exceeded']);
// 明确的长期账单、月度或额度池耗尽；通用的 quota exceeded、usage limit reached 要排除短窗速率限制才算。
const LONG_TEXTS = ['out of its allowance', 'credits exhausted', 'billing hard limit', 'free usage limit reached', '额度已用尽', '余额不足'];
const GENERIC_TEXTS = ['usage limit reached', 'quota exceeded', 'insufficient_quota'];
const SHORT_WINDOW = ['per second', 'per minute', 'rpm', 'tpm', 'requests per', 'tokens per'];
const DECODERS = { gzip: gunzipSync, 'x-gzip': gunzipSync, deflate: inflateSync, br: brotliDecompressSync };

// 429 的响应体是否表示长期配额耗尽（而不是短暂限流）：JSON 的 error.code / code / error.type，或文案（JSON 只看错误消息字段）。
export function isQuotaExhausted(body) {
  if (body === null || body === undefined) return false;
  let text = typeof body === 'string' ? body : Buffer.from(body).toString('utf8'), rate = false;
  try {
    // 先按 JSON 解码（\uXXXX 转义还原），再小写归一化匹配。
    const parsed = JSON.parse(text);
    if (isObject(parsed)) {
      const codes = [parsed.error?.code, parsed.code, parsed.error?.type].filter(value => typeof value === 'string').map(value => value.toLowerCase());
      if (codes.some(code => QUOTA_CODES.has(code))) return true;
      rate = codes.some(code => RATE_CODES.has(code));
      text = [parsed.error, parsed.error?.message, parsed.message, parsed.msg, parsed.detail].filter(value => typeof value === 'string').join('\n');
    }
  } catch { /* 纯文本 */ }
  text = text.toLowerCase();
  if (LONG_TEXTS.some(phrase => text.includes(phrase)) || (text.includes('usage limit reached') && text.includes('monthly'))) return true;
  return !rate && GENERIC_TEXTS.some(phrase => text.includes(phrase)) && !SHORT_WINDOW.some(phrase => text.includes(phrase));
}

// 失败响应体按 content-encoding（可多层，逆序解）解开再分类；未知、畸形或超限的编码回退原文。回放仍用原始字节与头。
function decodeBody(body, encoding, limit) {
  if (!body) return body;
  try {
    let out = body;
    for (const name of String(encoding ?? '').split(',').map(one => one.trim().toLowerCase()).filter(one => one && one !== 'identity').reverse()) {
      if (!DECODERS[name]) return body;
      out = DECODERS[name](out, { maxOutputLength: limit });
    }
    return out;
  } catch { return body; }
}

// 响应头提交前的故障分类：{ forward: true } 原样回客户端（成功，以及换叶子也没用的 4xx），否则换下一个并冷却：
// scope 为冷却范围（leaf 整片叶子、pool 额度池、member 单叶子单型号），ms 冷却时长，kind 为 quota（长期配额耗尽）、transient（可重试：5xx 与普通限流）、other（鉴权、404）。
// 429 要读完响应体才分得出配额耗尽，body 缺省（还没读）按普通限流；转发与否只看状态码。
export function classify(status, headers, now, origin = 'service', body = null) {
  if (status >= 200 && status < 300) return { forward: true };
  const reason = `HTTP ${status}`;
  if (status === 429) {
    if (!isQuotaExhausted(body)) return { scope: 'pool', ms: retryAfterMs(headers['retry-after'], now), kind: 'transient', reason };
    const after = parseRetryAfter(headers['retry-after'], now);
    return { scope: 'pool', ms: after === null ? COOLDOWN.quotaDefault : Math.min(COOLDOWN.quotaMax, Math.max(COOLDOWN.quotaMin, after)), kind: 'quota', reason: `${reason} (quota)` };
  }
  if (status === 401 || status === 403) return { scope: 'pool', ms: COOLDOWN.auth, kind: 'other', reason };
  if (status === 502 || status === 503 || status === 504) return { scope: 'leaf', ms: COOLDOWN.fail, kind: 'transient', reason };
  if (status === 404) return { scope: 'member', ms: COOLDOWN.fail, kind: 'other', reason };
  if (status >= 500) return { scope: 'member', ms: COOLDOWN.fail, kind: 'transient', reason };
  return { forward: true };
}

export class Cooldowns {
  constructor(now = Date.now) { this.now = now; this.map = new Map(); this.generation = 0; }
  // `generation`：写入方冻结的代次；clear() 之后旧代次的写入忽略（清冷却前就开始的请求不能把冷却写回来）。同刻到期时配额耗尽升级覆盖普通冷却。
  set(key, ms, reason, kind, generation = this.generation) {
    if (generation !== this.generation) return;
    const until = this.now() + ms, old = this.map.get(key);
    if (!old || old.until < until || (old.until === until && kind === 'quota' && old.kind !== 'quota')) this.map.set(key, { until, reason, kind });
  }
  clear() { this.map.clear(); this.generation++; }
  active(key) {
    const found = this.map.get(key);
    if (found && found.until <= this.now()) this.map.delete(key);
    return Boolean(found) && this.map.has(key);
  }
  sweep() { for (const key of [...this.map.keys()]) this.active(key); }
  get size() { this.sweep(); return this.map.size; }
  entries() { this.sweep(); return [...this.map].map(([key, { until, reason }]) => ({ scope: key.startsWith('member:') ? 'pool' : key.slice(0, key.indexOf(':')), key: key.slice(key.indexOf(':') + 1), until, reason })); }
}
export const leafKey = leaf => `leaf:${leaf.id}`;
export const poolKey = member => `pool:${member.pool || `${member.leafId}:${member.model}`}`;
export const memberKey = member => `member:${member.leafId}:${member.model}`;
// 轨迹里一次 HTTP 失败的安全摘要：状态码与写下的冷却（member 归 pool），不带响应体。
// 冷却原因与日志只写固定文案：异常、解析器或上游的原文可能带地址、查询串里的凭据。
const REASONS = { transport_error: '连接失败', connect_timeout: '连接超时', headers_timeout: '等响应头超时' };
const LEAF_TRANSIENT = { cooldownScope: 'leaf', cooldownKind: 'transient' };
const failedOf = (status, { scope, kind }) => ({ outcome: kind === 'quota' ? 'quota_exhausted' : 'http_error', status, cooldownScope: scope === 'leaf' ? 'leaf' : 'pool', cooldownKind: kind });
const cooldownKey = (scope, leaf, member) => scope === 'leaf' ? leafKey(leaf) : scope === 'pool' ? poolKey(member) : memberKey(member);

// 正挡着这个候选的冷却：[{ scope: 'leaf' | 'pool', kind: 'quota' | 'transient' | 'other' }]（单叶子单型号的冷却也归 pool）。
function blockers(cooldowns, leaf, member) {
  return [['leaf', leafKey(leaf)], ['pool', poolKey(member)], ['pool', memberKey(member)]]
    .filter(([, key]) => cooldowns.active(key)).map(([scope, key]) => ({ scope, kind: cooldowns.map.get(key).kind ?? 'transient' }));
}
// 挡住这个候选的冷却：没有为 null；挡着的全是长期配额耗尽为 'quota'，否则 'other'。
const blockedBy = list => list.length === 0 ? null : list.every(({ kind }) => kind === 'quota') ? 'quota' : 'other';
// 轨迹里记的冷却：优先报非配额的那条。
const cooldownOf = list => { const { scope, kind } = list.find(one => one.kind !== 'quota') ?? list[0]; return { cooldownScope: scope, cooldownKind: kind }; };

// 本次请求的候选队列：按 tier 顺序；付费 tier 只在 paidFallback 时进；tier 内本机叶子优先（preferLocal !== false），其余保持显式顺序；
// 按 (leafId, model) 去重；跳过停用的、宿主标离线的、冷却中的叶子与额度池、叶子表里没有或接口不符的。
// `skipped` 可选：因非配额冷却跳过过候选时置 `skipped.transient = true`（全失败时用来区分「只是暂时不可用」与「确属配额耗尽」）；
// 给了 `skipped.items` 就把被跳过的候选（离线或冷却，含冷却的范围与类别）按遇到的顺序记进去。
export function candidates(snapshot, name, api, leaves, cooldowns, skipped = {}) {
  const byId = new Map(leaves.map(leaf => [leaf.id, leaf]));
  const seen = new Set(), queue = [];
  for (const { tier, members } of eligibleTiers(snapshot, name, api, byId)) {
    const local = [], rest = [];
    for (const { member, leaf } of members) {
      const same = `${member.leafId}\0${member.model}`;
      if (seen.has(same)) continue;
      seen.add(same);
      if (leaf.offline === true) { skipped.items?.push({ leaf, member, tier, reason: 'offline' }); continue; }
      const list = blockers(cooldowns, leaf, member), blocked = blockedBy(list);
      if (blocked) { if (blocked === 'other') skipped.transient = true; skipped.items?.push({ leaf, member, tier, reason: 'cooldown', ...cooldownOf(list) }); continue; }
      (tier.preferLocal !== false && leaf.local ? local : rest).push({ leaf, member, tier });
    }
    queue.push(...local, ...rest);
  }
  return queue;
}

const ERROR_TYPES = { 400: 'invalid_request_error', 404: 'not_found_error', 405: 'invalid_request_error', 413: 'request_too_large' };
// 按该 api 的 JSON 错误格式回一个错误。
function sendError(res, api, status, text, headers = {}) {
  if (res.headersSent) { res.destroy(); return; }
  const type = ERROR_TYPES[status] ?? 'api_error';
  const body = Buffer.from(JSON.stringify(api === 'anthropic-messages' ? { type: 'error', error: { type, message: text } } : { error: { message: text, type, code: null } }));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length, ...headers });
  res.end(body);
}

// 诊断头的值：可见 ASCII 原样，其余（如中文 tier 名）encodeURIComponent。
export const headerValue = text => /^[\x20-\x7e]*$/.test(text) ? text : encodeURIComponent(text.toWellFormed());

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length']) > limit) { reject({ tooLarge: true }); return; }
    const chunks = [];
    let size = 0, done = false;
    const end = (settle, value) => { if (!done) { done = true; settle(value); } };
    const onData = chunk => {
      size += chunk.length;
      if (size > limit) { req.off('data', onData); req.pause(); end(reject, { tooLarge: true }); } else chunks.push(chunk);
    };
    req.on('data', onData);
    req.once('end', () => end(resolve, Buffer.concat(chunks)));
    req.once('error', () => end(reject, { aborted: true }));
    req.once('close', () => { if (!req.complete) end(reject, { aborted: true }); });
  });
}

// 把响应体读进内存（失败响应：留给「全部失败」时回客户端）；超过上限、超时、中断为 null。读完前一直占着连接，所以总会读到底或销毁。
function collect(response, limit, ms, timers) {
  return new Promise(resolve => {
    const chunks = [];
    let size = 0, over = false, done = false;
    const timer = timers.set(() => response.destroy(), ms);
    const end = value => { if (!done) { done = true; timers.clear(timer); resolve(value); } };
    response.on('data', chunk => { size += chunk.length; if (size > limit) { over = true; chunks.length = 0; } else if (!over) chunks.push(chunk); });
    response.once('end', () => end(over ? null : Buffer.concat(chunks)));
    response.once('error', () => end(null));
    response.once('close', () => end(null));
  });
}

export class RouterServer {
  // `getPolicy()`：本机已应用的快照（没有为 null）；`getLeaves()`：物理叶子表；`getLimits(组名, api)`：该组已知的 { context_length?, max_output_tokens?, input_modalities? }。
  // `callSource(leaf, { method, path, search, headers, body }, { signal, overrideModel })`：叶子是 Source（origin 为 source）时的调用，回 Response；叶子表里没有 Source 叶子时可以不给。
  // `serveSource(来源 ID, request, signal)`：/sources/<来源 ID> 入口的一次调用（request 是 Web Request，路径已是协议后缀），回 Response；不给时这个入口一律 404。
  // `stateDir`：给了就把每条完成态的脱敏路由记录落盘到它下面的 route-trace.jsonl（`maxBytes` 为单文件上限）；不给不落盘。
  // `timers`、`transports`、`nextRequestId` 只为测试注入：定时器的 set/clear，按协议发请求的 http/https，与请求关联号的生成。
  constructor({ getPolicy, getLeaves, getLimits = () => ({}), callSource, serveSource, cooldowns, now = Date.now, log = () => {}, limits = {}, timers = { set: setTimeout, clear: clearTimeout }, transports = { 'http:': http, 'https:': https }, stateDir, maxBytes, maxQueue, nextRequestId = () => randomBytes(6).toString('hex') }) {
    Object.assign(this, { getPolicy, getLeaves, getLimits, callSource, serveSource, cooldowns, now, log, timers, transports, nextRequestId });
    this.limits = { ...LIMITS, ...limits };
    this.server = null; this.closing = false; this.active = new Set(); this.activeGone = new Set(); this.inflight = new Set(); this.records = [];
    this.trace = stateDir ? new TraceLog({ dir: stateDir, maxBytes, maxQueue, log }) : null;
  }

  async listen() {
    this.server = http.createServer((req, res) => {
      const run = this.dispatch(req, res).catch(error => {
        this.log(`请求处理出错：${message(error)}`);
        sendError(res, 'openai-completions', 500, '路由器内部错误');
      }).finally(() => this.inflight.delete(run));
      this.inflight.add(run);
    });
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', resolve); });
    return this.server.address().port;
  }

  async close() {
    const { server } = this;
    if (!server) return;
    this.server = null;
    this.closing = true;   // 先同步标记在途请求已取消：销毁上游后的拒绝比 res 的 close 事件先到，不能被当成上游故障去试下一个候选
    for (const gone of this.activeGone) gone.value = true;
    for (const request of this.active) request.destroy();
    this.active.clear();
    await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await Promise.allSettled([...this.inflight]);   // 被取消的请求在这里收尾、记下 499，之后才排空日志
    await this.trace?.close();
  }

  recent() { return structuredClone(this.records); }
  record(record) {
    this.records.push(record);
    if (this.records.length > this.limits.recent) this.records.shift();
  }

  async dispatch(req, res) {
    const url = req.url ?? '/', query = url.indexOf('?'), pathname = query < 0 ? url : url.slice(0, query);
    if (pathname.startsWith('/webchat/') && this.webChat) return this.webChat.serve(req, res, readBody, this.limits.body);
    const source = SOURCE_PATH.exec(pathname);
    if (source && this.serveSource) { await this.source(req, res, source[1], (source[2] ?? '').replace(/^\/v1(?=\/|$)/, ''), url.slice(pathname.length)); return; }
    const service = SERVICES.find(one => pathname === one.base || pathname.startsWith(`${one.base}/`));
    if (!service) { sendError(res, 'openai-completions', 404, `没有这个路径：${pathname}`); return; }
    const path = pathname.slice(service.base.length), rest = url.slice(service.base.length);
    if (service.api === GEMINI_API) { await this.gemini(req, res, path, url.slice(pathname.length)); return; }
    const known = service.list.includes(path) ? 'GET' : path === service.infer ? 'POST' : null;
    if (!known) { sendError(res, service.api, 404, `没有这个路径：${pathname}`); return; }
    if (req.method !== known) { sendError(res, service.api, 405, `${pathname} 只收 ${known}`, { allow: known }); return; }
    if (known === 'GET') this.models(res, service);
    else await this.infer(req, res, service, rest);
  }

  // /sources/<来源 ID> 的一次调用：请求原样（方法、头、流式请求体、查询串）交给 serveSource，响应原样回；客户端走了或路由器关闭时取消。
  async source(req, res, id, path, search) {
    const stop = new AbortController(), handle = { destroy: () => stop.abort() };
    this.active.add(handle);
    res.on('close', () => { if (!res.writableFinished) stop.abort(); });
    try {
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
      const body = req.method === 'GET' || req.method === 'HEAD' ? null : Readable.toWeb(req);
      const request = new Request(`http://127.0.0.1${path || '/'}${search}`, { method: req.method, headers, body, duplex: 'half' });
      const response = await this.serveSource(id, request, stop.signal);
      if (stop.signal.aborted) { response.body?.cancel().catch(() => {}); return; }
      res.writeHead(response.status, stripHeaders(Object.fromEntries(response.headers)));
      if (response.body) await pipeline(Readable.fromWeb(response.body), res).catch(() => {});
      else res.end();
    } finally { this.active.delete(handle); }
  }

  // 策略里该 api 下的全部组名（叶子离线也留着），同时合 OpenAI 与 Anthropic 的列表口径；已知的窗口上限随组透出，未知的省略。
  models(res, { api }) {
    const created = Math.floor(this.now() / 1000), createdAt = new Date(created * 1000).toISOString();
    const names = groupNames(this.getPolicy(), api);
    const body = Buffer.from(JSON.stringify({
      object: 'list',
      data: names.map(id => {
        const { context_length: context, max_output_tokens: output, input_modalities: input } = this.getLimits(id, api);
        return { id, object: 'model', type: 'model', display_name: id, created, created_at: createdAt, owned_by: 'model-router', ...(context !== undefined && { context_length: context }), ...(output !== undefined && { max_output_tokens: output }), ...(input && { input_modalities: input }) };
      }),
      has_more: false, first_id: names[0] ?? null, last_id: names.at(-1) ?? null,
    }));
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length });
    res.end(body);
  }

  // Gemini 格式：列表与单个型号就地回答；generateContent / streamGenerateContent 翻成 OpenAI Chat 交给 openai-completions 的路由，回复经 GeminiReply 翻回。
  // 客户端的 ?key= 与 x-goog-api-key 不转发：上游请求只带 JSON 头与占位凭据，路径固定为 /chat/completions。
  async gemini(req, res, path, search) {
    const parsed = parsePath(path), where = `/gemini${path}`;
    if (!parsed) { sendGeminiError(res, 404, `没有这个路径：${where}`); return; }
    const { name, action } = parsed, method = action ? 'POST' : 'GET';
    if (action && action !== 'generateContent' && action !== 'streamGenerateContent') { sendGeminiError(res, 404, `不支持 ${action}`); return; }
    if (req.method !== method) { sendGeminiError(res, 405, `${where} 只收 ${method}`, { allow: method }); return; }
    const policy = this.getPolicy(), chat = SERVICES[0].api;
    if (!action) {
      if (name === null) { this.json(res, { models: geminiNames(policy).map(([one, group]) => modelEntry(one, group, this.getLimits(group, chat))) }); return; }
      const group = isGeminiName(name) ? geminiGroup(policy, name) : null;
      if (!group) { sendGeminiError(res, 404, `型号 ${name} 没有映射到可用的模型组`); return; }
      this.json(res, modelEntry(name, group, this.getLimits(group, chat)));
      return;
    }
    if (!isGeminiName(name)) { sendGeminiError(res, 404, '型号名不合规则'); return; }
    const stream = action === 'streamGenerateContent';
    if (stream && new URLSearchParams(search).get('alt') !== 'sse') { sendGeminiError(res, 400, 'streamGenerateContent 只支持 alt=sse'); return; }
    const reply = new GeminiReply(res, { stream, model: name });
    res.on('close', () => { if (!res.writableFinished) reply.destroy(); });
    const entry = {
      api: GEMINI_API, requestedModel: name, headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' },
      prepare: (body, snapshot) => {
        const group = geminiGroup(snapshot, name);
        if (!group) throw new RequestError(404, `型号 ${name} 没有映射到可用的模型组`);
        const { chat: translated, thoughts } = toChat(body, { stream });
        reply.thoughts = thoughts;
        return { body: { ...translated, model: group }, group };
      },
    };
    await this.infer(req, reply, SERVICES[0], SERVICES[0].infer, entry);
  }

  json(res, value) {
    const body = Buffer.from(JSON.stringify(value));
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length });
    res.end(body);
  }

  async infer(req, res, service, rest, entry) {
    const gone = { value: this.closing, request: null };
    this.activeGone.add(gone);
    try { await this.route(req, res, service, rest, gone, entry); } finally { this.activeGone.delete(gone); }
  }

  // `entry`：别的格式的入口（目前只有 Gemini）：{ api（记进记录）, requestedModel（已校验，记进记录）, headers（代替客户端的请求头）, prepare(body, policy) → { body, group }（翻不了抛 RequestError）}。
  async route(req, res, { api }, rest, gone, entry = null) {
    const started = this.now(), requestId = this.nextRequestId(), mark = { 'x-coda-router-request': requestId };
    // 脱敏的逐候选轨迹：只记叶子 ID、型号、tier、状态码、耗时与固定枚举，不记任何请求、响应正文、认证头与上游错误文案。
    // 普通跳过项至多占 steps - attempts 条（尝试项一条不丢），超出的只计数；预算截断项优先保留（见 skip）。
    // `group` 只在组名通过校验后才有值：没验证过的 body.model 绝不进记录。
    let group = '', attempts = 0;
    const steps = [], skips = { count: 0, plain: 0, budget: false }, skipRoom = this.limits.steps - this.limits.attempts;
    const finish = (fields, forwarded) => {
      const record = { at: started, group, api: entry?.api ?? api, ...(entry ? { requestedModel: entry.requestedModel } : {}), ...fields, ms: this.now() - started, switched: attempts > 1, requestId, attempts, skipped: skips.count, budgetExhausted: skips.budget, streamBroken: false, steps };
      this.record(record);
      if (!forwarded) this.trace?.write(record);
      return record;
    };
    // 本地拒绝（413、400、404）：回错误，同时记一条没有候选的完成态记录，让响应头里的关联号查得到。
    const refuse = (status, text, headers = {}) => {
      sendError(res, api, status, text, { ...headers, ...mark });
      finish({ leafId: null, model: null, tier: null, cost: null, status });
    };
    let raw;
    try { raw = await readBody(req, this.limits.body); } catch (failure) {
      if (failure.tooLarge) {
        refuse(413, `请求体超过 ${this.limits.body} 字节`, { connection: 'close' });
        res.once('finish', () => req.destroy());
      } else if (failure.aborted) finish({ leafId: null, model: null, tier: null, cost: null, status: 499 });   // 客户端上传途中走了：没有响应可回，只补一条记录
      return;
    }
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { refuse(400, '请求体不是 JSON'); return; }
    if (!isObject(body)) { refuse(400, '请求体须为 JSON 对象'); return; }
    const policy = this.getPolicy();   // 本次请求冻结的快照：之后策略换了也不影响这一次
    let name = body.model;
    if (entry) {
      try { ({ body, group: name } = entry.prepare(body, policy)); } catch (problem) {
        if (!(problem instanceof RequestError)) throw problem;
        refuse(problem.status, problem.message);
        return;
      }
    }
    if (typeof name !== 'string' || !hasApi(policy, name, api)) { refuse(404, `没有模型组 ${typeof name === 'string' ? name : ''}`.trim()); return; }
    group = name;
    if (api === 'openai-responses' && body.previous_response_id != null) {
      refuse(400, '跨节点路由不支持有状态的 previous_response_id，请带完整的上下文重试');
      return;
    }
    res.on('close', () => { if (!res.writableFinished) { gone.value = true; gone.request?.destroy(); } });
    const headers = this.upstreamHeaders(entry?.headers ?? req.headers, api);
    const generation = this.cooldowns.generation, cool = (key, ms, reason, kind) => this.cooldowns.set(key, ms, reason, kind, generation);
    const skipped = { items: [] }, queue = candidates(policy, name, api, this.getLeaves(), this.cooldowns, skipped);
    let broken = false;
    const stepOf = (action, { leaf, member, tier }, fields) => ({ action, leafId: leaf.id, model: member.model, tier: tier.name, cost: tier.cost, ...fields });
    const skip = (candidate, reason, fields) => {
      const step = stepOf('skipped', candidate, { reason, ...fields });
      skips.count++;
      if (!reason.startsWith('budget_')) { if (steps.length < this.limits.steps && skips.plain < skipRoom) { skips.plain++; steps.push(step); } return; }
      if (steps.length < this.limits.steps) steps.push(step);
      else if (!steps.some(one => one.reason?.startsWith('budget_'))) {   // 满了：挤掉最后一条普通跳过项，至少留下第一条截断原因与对象
        const at = steps.findLastIndex(one => one.action === 'skipped');
        if (at >= 0) { steps.splice(at, 1); steps.push(step); }
      }
    };
    for (const item of skipped.items) skip(item, item.reason, item.cooldownScope && { cooldownScope: item.cooldownScope, cooldownKind: item.cooldownKind });
    // 客户端中途走了：记一条完成态（499，没有选定叶子），已走过的候选都在 steps 里。
    const abandon = () => finish({ leafId: null, model: null, tier: null, cost: null, status: 499 });
    // 全失败时回哪个响应：留下各类失败里最后一条带体的，以及有没有遇到过「只是暂时不可用」。
    const kept = { transient: null, other: null, quota: null }, trouble = { transient: skipped.transient === true, other: false };
    for (const candidate of queue) {
      const { leaf, member, tier } = candidate;
      if (gone.value) { abandon(); return; }
      const list = blockers(this.cooldowns, leaf, member), blocked = blockedBy(list);
      if (blocked) { if (blocked === 'other') trouble.transient = true; skip(candidate, 'cooldown', cooldownOf(list)); continue; }
      const budget = attempts >= this.limits.attempts ? 'budget_attempts' : this.now() - started > this.limits.totalMs ? 'budget_timeout' : null;
      if (budget) { trouble.transient = true; skips.budget = true; skip(candidate, budget); continue; }
      attempts++;
      const tried = this.now();
      const outcome = await this.attempt({ res, gone, rest, body, headers, leaf, member, tier, cool, requestId, onBroken: () => { broken = true; } });
      if (outcome.forwarded) {
        steps.push(stepOf('forwarded', candidate, { status: outcome.status, ms: this.now() - tried }));
        const record = finish({ leafId: leaf.id, model: member.model, tier: tier.name, cost: tier.cost, status: outcome.status }, true);
        // 转发的流在下游关闭时才有最终耗时与是否中断；此时才落盘，且只落这一次（小响应可能在这里之前就写完了，close 已经发过）。
        let settled = false;
        // res.outcome：Gemini 入口把上游的 2xx 转换判成失败时的最终状态（见 gemini.mjs 的 GeminiReply），记录以它为准。
        const settle = () => {
          if (settled) return;
          settled = true; record.ms = this.now() - started; record.streamBroken = broken;
          if (res.outcome) { record.status = res.outcome.status; record.streamBroken ||= res.outcome.broken; }
          this.trace?.write(record);
        };
        if (res.writableFinished || res.destroyed) settle(); else res.once('close', settle);
        return;
      }
      if (outcome.gone) { steps.push(stepOf('failed', candidate, { outcome: 'aborted', ms: this.now() - tried })); abandon(); return; }
      steps.push(stepOf('failed', candidate, { ...outcome.failed, ms: this.now() - tried }));
      if (outcome.kind === undefined || (outcome.kind === 'transient' && !outcome.failure)) trouble.transient = true;   // 没有响应（连不上、超时）或可重试但响应体没留下
      if (outcome.kind === 'other') trouble.other = true;   // 鉴权、404 等：响应体没留下也不能让尾部的配额耗尽顶替
      if (outcome.failure) kept[outcome.kind] = { ...outcome.failure, leaf, member, tier };
    }
    if (gone.value) { abandon(); return; }
    // 优先级：可重试的 HTTP 失败 > 暂时不可用（503）> 鉴权、404 等 > 长期配额耗尽；尾部的配额耗尽不盖掉前面的临时故障。
    const failure = kept.transient ?? (trouble.transient ? null : kept.other ?? (trouble.other ? null : kept.quota));
    if (failure) {
      this.reply(res, failure, requestId);
      finish({ leafId: failure.leaf.id, model: failure.member.model, tier: failure.tier.name, cost: failure.tier.cost, status: failure.status });
    } else {
      sendError(res, api, 503, `模型组 ${name} ${trouble.transient ? '暂时' : '此刻'}没有可用的叶子`, mark);
      finish({ leafId: null, model: null, tier: null, cost: null, status: 503 });
    }
  }

  // 客户端的请求头去掉逐跳头、host、content-length、客户端自己的凭据，换上占位凭据；anthropic-version 等其余头原样带。
  upstreamHeaders(headers, api) {
    const out = stripHeaders(headers, ['host', 'content-length', 'authorization', 'x-api-key', 'expect', 'x-coda-router-request']);
    if (api === 'anthropic-messages') out['x-api-key'] = 'coda'; else out.authorization = 'Bearer coda';
    return out;
  }

  // 只回给客户端的诊断头：叶子、型号、tier 与本次请求的关联号（上游自己带的同名头被它盖掉）。
  diagnostics(leaf, member, tier, requestId) {
    return { 'x-coda-router-leaf': leaf.id, 'x-coda-router-model': headerValue(member.model), 'x-coda-router-tier': headerValue(tier.name), 'x-coda-router-request': requestId };
  }

  // 全部失败时把最后一次留下的失败响应回给客户端。
  reply(res, { status, headers, body, leaf, member, tier }, requestId) {
    res.writeHead(status, { ...stripHeaders(headers, ['content-length']), 'content-length': body.length, ...this.diagnostics(leaf, member, tier, requestId) });
    res.end(body);
  }

  // 一次尝试：{ forwarded, status }（已开始回客户端）、{ gone }（客户端走了）、{ failed, kind?, failure? }（换下一个；failed 是进轨迹的安全摘要，failure 是留着的失败响应）。
  // 已开始回客户端后上游流中断（客户端还在）时调 `onBroken()`。
  attempt(args) { return args.leaf.origin === 'source' ? this.attemptSource(args) : this.attemptService(args); }

  // Source 叶子：本机 Source 直接执行，远端的经持有机的 direct 流；分类、冷却与透传和物理服务同一套。
  async attemptSource({ res, gone, rest, body, headers, leaf, member, tier, cool, requestId, onBroken }) {
    const query = rest.indexOf('?'), path = query < 0 ? rest : rest.slice(0, query), search = query < 0 ? '' : rest.slice(query);
    const stop = new AbortController(), payload = JSON.stringify({ ...body, model: member.model });
    // Source 的路径是协议的后缀：Anthropic 的 /v1 在它的 baseUrl 里。
    const request = { method: 'POST', path: leaf.kind === 'anthropic-messages' ? path.replace(/^\/v1(?=\/)/, '') : path, search, headers: { ...headers, 'content-type': 'application/json' }, body: Buffer.from(payload) };
    const handle = { destroy: () => stop.abort() };
    gone.request = handle;
    this.active.add(handle);
    const timer = this.timers.set(() => stop.abort(), this.limits.headersMs);
    let response;
    try { response = await this.callSource(leaf, request, { signal: stop.signal, overrideModel: member.model }); } catch (error) {
      if (gone.value) return { gone: true };
      const outcome = stop.signal.aborted ? 'headers_timeout' : 'transport_error';
      cool(leafKey(leaf), COOLDOWN.fail, REASONS[outcome], 'transient');
      this.log(`叶子 ${leaf.id} ${REASONS[outcome]}`);
      return { failed: { outcome, ...LEAF_TRANSIENT } };
    } finally { this.timers.clear(timer); this.active.delete(handle); }
    const drop = () => { response.body?.cancel().catch(() => {}); };
    if (gone.value) { drop(); return { gone: true }; }
    if (stop.signal.aborted) { drop(); cool(leafKey(leaf), COOLDOWN.fail, '等响应头超时', 'transient'); return { failed: { outcome: 'headers_timeout', ...LEAF_TRANSIENT } }; }
    const answer = Object.fromEntries(response.headers);
    const verdict = classify(response.status, answer, this.now(), leaf.origin);
    if (verdict.forward) {
      this.active.add(handle);
      res.writeHead(response.status, { ...stripHeaders(answer), ...this.diagnostics(leaf, member, tier, requestId) });
      res.flushHeaders();
      if (response.body) {
        // 上游流出错时 pipeline 会先销毁 res（把 gone 置位），所以在源流自己的 error 事件上判断客户端是否还在。
        const source = Readable.fromWeb(response.body);
        source.once('error', () => { if (!gone.value) { cool(leafKey(leaf), COOLDOWN.fail, '上游流中断', 'transient'); onBroken(); } });
        pipeline(source, res).catch(() => {}).finally(() => this.active.delete(handle));
      }
      else { res.end(); this.active.delete(handle); }
      return { forwarded: true, status: response.status };
    }
    // 先按状态码冷却（读体期间别的请求就不再选它），读完响应体再按是否配额耗尽升级。
    cool(cooldownKey(verdict.scope, leaf, member), verdict.ms, verdict.reason, verdict.kind);
    const stored = response.body ? await collect(Readable.fromWeb(response.body), this.limits.failureBody, this.limits.failureBodyMs, this.timers) : Buffer.alloc(0);
    if (gone.value) return { gone: true };
    const final = classify(response.status, answer, this.now(), leaf.origin, stored);
    cool(cooldownKey(final.scope, leaf, member), final.ms, final.reason, final.kind);
    return { kind: final.kind, failed: failedOf(response.status, final), failure: stored && { status: response.status, headers: answer, body: stored } };
  }

  attemptService({ res, gone, rest, body, headers, leaf, member, tier, cool, requestId, onBroken }) {
    return new Promise(resolve => {
      let target;
      try { target = new URL(upstreamUrl(leaf, rest)); } catch { resolve({ failed: { outcome: 'invalid_url' } }); return; }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') { resolve({ failed: { outcome: 'invalid_url' } }); return; }
      const payload = Buffer.from(JSON.stringify({ ...body, model: member.model }));
      let settled = false, responded = false, forwarding = false, timedOut = 'transport_error', connectTimer, headersTimer;
      const finish = outcome => {
        if (settled) return;
        settled = true; this.timers.clear(connectTimer); this.timers.clear(headersTimer);
        resolve(gone.value ? { gone: true } : outcome);
      };
      const request = this.transports[target.protocol].request({
        hostname: target.hostname.replace(/^\[|\]$/g, ''), port: target.port || undefined, path: target.pathname + target.search,
        method: 'POST', agent: false, headers: { ...headers, 'content-length': payload.length },
      }, response => {
        this.timers.clear(headersTimer);
        responded = true;
        const verdict = classify(response.statusCode, response.headers, this.now(), leaf.origin);
        if (verdict.forward) {
          forwarding = true;
          const out = { ...stripHeaders(response.headers), ...this.diagnostics(leaf, member, tier, requestId) };
          res.writeHead(response.statusCode, out);
          res.flushHeaders();
          const broke = () => { if (!gone.value) { cool(leafKey(leaf), COOLDOWN.fail, '上游流中断', 'transient'); onBroken(); } res.destroy(); };
          response.once('error', broke);
          response.once('close', () => { if (!response.complete) broke(); });
          response.pipe(res);
          finish({ forwarded: true, status: response.statusCode });
          return;
        }
        cool(cooldownKey(verdict.scope, leaf, member), verdict.ms, verdict.reason, verdict.kind);
        collect(response, this.limits.failureBody, this.limits.failureBodyMs, this.timers).then(stored => {
          const final = classify(response.statusCode, response.headers, this.now(), leaf.origin, decodeBody(stored, response.headers['content-encoding'], this.limits.failureBody));
          cool(cooldownKey(final.scope, leaf, member), final.ms, final.reason, final.kind);
          finish({ kind: final.kind, failed: failedOf(response.statusCode, final), failure: stored && { status: response.statusCode, headers: response.headers, body: stored } });
        });
      });
      gone.request = request;
      this.active.add(request);
      request.once('close', () => { this.active.delete(request); if (!responded) finish({ failed: { outcome: timedOut, ...LEAF_TRANSIENT } }); });
      // 连接期限从新连接建立起算，到连接（https 为 TLS 握手）完成止；等响应头的期限从发出请求起独立计时，两者互不依赖。
      request.on('socket', socket => {
        connectTimer = this.timers.set(() => { timedOut = 'connect_timeout'; request.destroy(new Error('连接超时')); }, this.limits.connectMs);
        socket.once(target.protocol === 'https:' ? 'secureConnect' : 'connect', () => this.timers.clear(connectTimer));
      });
      headersTimer = this.timers.set(() => { timedOut = 'headers_timeout'; request.destroy(new Error('等响应头超时')); }, this.limits.headersMs);
      request.on('error', error => {
        if (forwarding) { if (!gone.value) { cool(leafKey(leaf), COOLDOWN.fail, '上游流中断', 'transient'); onBroken(); } res.destroy(); return; }
        if (!gone.value) { cool(leafKey(leaf), COOLDOWN.fail, REASONS[timedOut], 'transient'); this.log(`叶子 ${leaf.id} ${REASONS[timedOut]}`); }
        finish({ failed: { outcome: timedOut, ...LEAF_TRANSIENT } });
      });
      request.end(payload);
    });
  }
}

// 本地纯透传 HTTP 路由器：监听 127.0.0.1，按请求体里的 model（逻辑组名）选一个物理叶子，原样转发。
// 响应头提交之前按状态码换下一个叶子；一旦开始往客户端写，就不再重试、不拼接别的模型的输出。
// 不记录请求与响应的正文，不记录任何认证头。
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { eligibleTiers, groupNames, hasApi } from './policy.mjs';

// `base` 是登记给 Coda 的地址的路径；`infer` 是推理端点（在 base 之后），`list` 是模型列表端点。
export const SERVICES = [
  { id: 'openai', api: 'openai-completions', base: '/openai/v1', infer: '/chat/completions', list: ['/models'] },
  { id: 'responses', api: 'openai-responses', base: '/responses/v1', infer: '/responses', list: ['/models'] },
  // Anthropic 基址不含 /v1：客户端请求 /anthropic/v1/messages；有的客户端把基址直接接 /models，也认。
  { id: 'anthropic', api: 'anthropic-messages', base: '/anthropic', infer: '/v1/messages', list: ['/v1/models', '/models'] },
];
export const LIMITS = {
  body: 32 * 1024 * 1024, attempts: 8, connectMs: 10_000, headersMs: 600_000, totalMs: 15 * 60_000,
  failureBody: 256 * 1024, failureBodyMs: 10_000, recent: 50,
};
export const COOLDOWN = { fail: 15_000, auth: 5 * 60_000, retryDefault: 60_000, retryMin: 5_000, retryMax: 300_000 };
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

// Retry-After：秒数或 HTTP 日期；缺省 60 秒，钳在 5–300 秒。
export function retryAfterMs(value, now = Date.now()) {
  let ms = COOLDOWN.retryDefault;
  const text = String(value ?? '').trim();
  if (/^\d+(\.\d+)?$/.test(text)) ms = Number(text) * 1000;
  else if (text) { const at = Date.parse(text); if (Number.isFinite(at)) ms = at - now; }
  return Math.min(COOLDOWN.retryMax, Math.max(COOLDOWN.retryMin, ms));
}

// 响应头提交前的故障分类：forward 原样回客户端（成功，以及换叶子也没用的 4xx，404 不在内：已选叶子的 404 多为资源入口或供应商缺项），否则换下一个并冷却：leaf 冷却叶子，pool 冷却额度池。
export function classify(status, headers, now) {
  if (status >= 200 && status < 300) return { forward: true };
  if (status === 429) return { pool: retryAfterMs(headers['retry-after'], now) };
  if (status === 401 || status === 403) return { leaf: COOLDOWN.auth };
  if (status === 404 || status >= 500) return { leaf: COOLDOWN.fail };
  return { forward: true };
}

export class Cooldowns {
  constructor(now = Date.now) { this.now = now; this.map = new Map(); }
  set(key, ms, reason) {
    const until = this.now() + ms, old = this.map.get(key);
    if (!old || old.until < until) this.map.set(key, { until, reason });
  }
  active(key) {
    const found = this.map.get(key);
    if (found && found.until <= this.now()) this.map.delete(key);
    return Boolean(found) && this.map.has(key);
  }
  sweep() { for (const key of [...this.map.keys()]) this.active(key); }
  get size() { this.sweep(); return this.map.size; }
  entries() { this.sweep(); return [...this.map].map(([key, { until, reason }]) => ({ scope: key.slice(0, key.indexOf(':')), key: key.slice(key.indexOf(':') + 1), until, reason })); }
}
export const leafKey = leaf => `leaf:${leaf.id}`;
export const poolKey = member => `pool:${member.pool || `${member.leafId}:${member.model}`}`;

// 本次请求的候选队列：按 tier 顺序；付费 tier 只在 paidFallback 时进；tier 内本机叶子优先（preferLocal !== false），其余保持显式顺序；
// 按 (leafId, model) 去重；跳过停用的、宿主标离线的、冷却中的叶子与额度池、叶子表里没有或接口不符的。
export function candidates(snapshot, name, api, leaves, cooldowns) {
  const byId = new Map(leaves.map(leaf => [leaf.id, leaf]));
  const seen = new Set(), queue = [];
  for (const { tier, members } of eligibleTiers(snapshot, name, api, byId)) {
    const local = [], rest = [];
    for (const { member, leaf } of members) {
      const same = `${member.leafId}\0${member.model}`;
      if (leaf.offline === true || seen.has(same)) continue;
      if (cooldowns.active(leafKey(leaf)) || cooldowns.active(poolKey(member))) continue;
      seen.add(same);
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
  // `getPolicy()`：本机已应用的快照（没有为 null）；`getLeaves()`：物理叶子表；`getLimits(组名, api)`：该组已知的 { context_length?, max_output_tokens? }。
  // `callSource(leaf, { method, path, search, headers, body }, { signal, overrideModel })`：叶子是 Source（origin 为 source）时的调用，回 Response；叶子表里没有 Source 叶子时可以不给。
  // `timers`、`transports` 只为测试注入：定时器的 set/clear，与按协议发请求的 http/https。
  constructor({ getPolicy, getLeaves, getLimits = () => ({}), callSource, cooldowns, now = Date.now, log = () => {}, limits = {}, timers = { set: setTimeout, clear: clearTimeout }, transports = { 'http:': http, 'https:': https } }) {
    Object.assign(this, { getPolicy, getLeaves, getLimits, callSource, cooldowns, now, log, timers, transports });
    this.limits = { ...LIMITS, ...limits };
    this.server = null; this.active = new Set(); this.records = [];
  }

  async listen() {
    this.server = http.createServer((req, res) => this.dispatch(req, res).catch(error => {
      this.log(`请求处理出错：${message(error)}`);
      sendError(res, 'openai-completions', 500, '路由器内部错误');
    }));
    await new Promise((resolve, reject) => { this.server.once('error', reject); this.server.listen(0, '127.0.0.1', resolve); });
    return this.server.address().port;
  }

  async close() {
    const { server } = this;
    if (!server) return;
    this.server = null;
    for (const request of this.active) request.destroy();
    this.active.clear();
    await new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
  }

  recent() { return this.records.map(record => ({ ...record })); }
  record(record) {
    this.records.push(record);
    if (this.records.length > this.limits.recent) this.records.shift();
  }

  async dispatch(req, res) {
    const url = req.url ?? '/', query = url.indexOf('?'), pathname = query < 0 ? url : url.slice(0, query);
    const service = SERVICES.find(one => pathname === one.base || pathname.startsWith(`${one.base}/`));
    if (!service) { sendError(res, 'openai-completions', 404, `没有这个路径：${pathname}`); return; }
    const path = pathname.slice(service.base.length), rest = url.slice(service.base.length);
    const known = service.list.includes(path) ? 'GET' : path === service.infer ? 'POST' : null;
    if (!known) { sendError(res, service.api, 404, `没有这个路径：${pathname}`); return; }
    if (req.method !== known) { sendError(res, service.api, 405, `${pathname} 只收 ${known}`, { allow: known }); return; }
    if (known === 'GET') this.models(res, service);
    else await this.infer(req, res, service, rest);
  }

  // 策略里该 api 下的全部组名（叶子离线也留着），同时合 OpenAI 与 Anthropic 的列表口径；已知的窗口上限随组透出，未知的省略。
  models(res, { api }) {
    const created = Math.floor(this.now() / 1000), createdAt = new Date(created * 1000).toISOString();
    const names = groupNames(this.getPolicy(), api);
    const body = Buffer.from(JSON.stringify({
      object: 'list',
      data: names.map(id => {
        const { context_length: context, max_output_tokens: output } = this.getLimits(id, api);
        return { id, object: 'model', type: 'model', display_name: id, created, created_at: createdAt, owned_by: 'model-router', ...(context !== undefined && { context_length: context }), ...(output !== undefined && { max_output_tokens: output }) };
      }),
      has_more: false, first_id: names[0] ?? null, last_id: names.at(-1) ?? null,
    }));
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': body.length });
    res.end(body);
  }

  async infer(req, res, { api }, rest) {
    const started = this.now();
    let raw;
    try { raw = await readBody(req, this.limits.body); } catch (failure) {
      if (failure.tooLarge) {
        sendError(res, api, 413, `请求体超过 ${this.limits.body} 字节`, { connection: 'close' });
        res.once('finish', () => req.destroy());
      }
      return;
    }
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { sendError(res, api, 400, '请求体不是 JSON'); return; }
    if (!isObject(body)) { sendError(res, api, 400, '请求体须为 JSON 对象'); return; }
    const policy = this.getPolicy(), name = body.model;   // 本次请求冻结的快照：之后策略换了也不影响这一次
    if (typeof name !== 'string' || !hasApi(policy, name, api)) { sendError(res, api, 404, `没有模型组 ${typeof name === 'string' ? name : ''}`.trim()); return; }
    if (api === 'openai-responses' && body.previous_response_id != null) {
      sendError(res, api, 400, '跨节点路由不支持有状态的 previous_response_id，请带完整的上下文重试');
      return;
    }
    const gone = { value: false, request: null };
    res.on('close', () => { if (!res.writableFinished) { gone.value = true; gone.request?.destroy(); } });
    const headers = this.upstreamHeaders(req.headers, api);
    const queue = candidates(policy, name, api, this.getLeaves(), this.cooldowns);
    let attempts = 0, failure = null;
    for (const { leaf, member, tier } of queue) {
      if (gone.value) return;
      if (attempts >= this.limits.attempts || this.now() - started > this.limits.totalMs) break;
      if (this.cooldowns.active(leafKey(leaf)) || this.cooldowns.active(poolKey(member))) continue;
      attempts++;
      const outcome = await this.attempt({ res, gone, rest, body, headers, leaf, member, tier });
      if (outcome.forwarded) {
        const record = { at: started, group: name, api, leafId: leaf.id, model: member.model, tier: tier.name, cost: tier.cost, status: outcome.status, ms: this.now() - started, switched: attempts > 1 };
        this.record(record);
        res.once('close', () => { record.ms = this.now() - started; });
        return;
      }
      if (outcome.gone) return;
      if (outcome.failure) failure = { ...outcome.failure, leaf, member, tier };
    }
    if (gone.value) return;
    if (failure) {
      this.reply(res, failure);
      this.record({ at: started, group: name, api, leafId: failure.leaf.id, model: failure.member.model, tier: failure.tier.name, cost: failure.tier.cost, status: failure.status, ms: this.now() - started, switched: attempts > 1 });
    } else {
      sendError(res, api, 503, `模型组 ${name} 此刻没有可用的叶子`);
      this.record({ at: started, group: name, api, leafId: null, model: null, tier: null, cost: null, status: 503, ms: this.now() - started, switched: attempts > 1 });
    }
  }

  // 客户端的请求头去掉逐跳头、host、content-length、客户端自己的凭据，换上占位凭据；anthropic-version 等其余头原样带。
  upstreamHeaders(headers, api) {
    const out = stripHeaders(headers, ['host', 'content-length', 'authorization', 'x-api-key', 'expect']);
    if (api === 'anthropic-messages') out['x-api-key'] = 'coda'; else out.authorization = 'Bearer coda';
    return out;
  }

  diagnostics(leaf, member, tier) {
    return { 'x-coda-router-leaf': leaf.id, 'x-coda-router-model': headerValue(member.model), 'x-coda-router-tier': headerValue(tier.name) };
  }

  // 全部失败时把最后一次留下的失败响应回给客户端。
  reply(res, { status, headers, body, leaf, member, tier }) {
    res.writeHead(status, { ...stripHeaders(headers, ['content-length']), 'content-length': body.length, ...this.diagnostics(leaf, member, tier) });
    res.end(body);
  }

  // 一次尝试：{ forwarded, status }（已开始回客户端）、{ gone }（客户端走了）、{ failure? }（换下一个；failure 是留着的失败响应）。
  attempt(args) { return args.leaf.origin === 'source' ? this.attemptSource(args) : this.attemptService(args); }

  // Source 叶子：本机的直接执行，远端的经持有机的 direct 流；分类、冷却与透传和物理服务同一套。
  async attemptSource({ res, gone, rest, body, headers, leaf, member, tier }) {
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
      if (!gone.value) { this.cooldowns.set(leafKey(leaf), COOLDOWN.fail, message(error)); this.log(`叶子 ${leaf.id} 连不上或没有回应：${message(error)}`); }
      return gone.value ? { gone: true } : {};
    } finally { this.timers.clear(timer); this.active.delete(handle); }
    const drop = () => { response.body?.cancel().catch(() => {}); };
    if (gone.value) { drop(); return { gone: true }; }
    if (stop.signal.aborted) { drop(); this.cooldowns.set(leafKey(leaf), COOLDOWN.fail, '等响应头超时'); return {}; }
    const answer = Object.fromEntries(response.headers), verdict = classify(response.status, answer, this.now());
    if (verdict.forward) {
      this.active.add(handle);
      res.writeHead(response.status, { ...stripHeaders(answer), ...this.diagnostics(leaf, member, tier) });
      res.flushHeaders();
      if (response.body) pipeline(Readable.fromWeb(response.body), res).catch(() => {}).finally(() => this.active.delete(handle));
      else { res.end(); this.active.delete(handle); }
      return { forwarded: true, status: response.status };
    }
    const reason = `HTTP ${response.status}`;
    if (verdict.pool) this.cooldowns.set(poolKey(member), verdict.pool, reason); else this.cooldowns.set(leafKey(leaf), verdict.leaf, reason);
    const stored = response.body ? await collect(Readable.fromWeb(response.body), this.limits.failureBody, this.limits.failureBodyMs, this.timers) : Buffer.alloc(0);
    return gone.value ? { gone: true } : { failure: stored && { status: response.status, headers: answer, body: stored } };
  }

  attemptService({ res, gone, rest, body, headers, leaf, member, tier }) {
    return new Promise(resolve => {
      let target;
      try { target = new URL(upstreamUrl(leaf, rest)); } catch { resolve({}); return; }
      if (target.protocol !== 'http:' && target.protocol !== 'https:') { resolve({}); return; }
      const payload = Buffer.from(JSON.stringify({ ...body, model: member.model }));
      let settled = false, responded = false, forwarding = false, connectTimer, headersTimer;
      const finish = outcome => {
        if (settled) return;
        settled = true; this.timers.clear(connectTimer); this.timers.clear(headersTimer);
        resolve(gone.value ? { gone: true } : outcome);
      };
      const cool = (key, ms, reason) => this.cooldowns.set(key, ms, reason);
      const request = this.transports[target.protocol].request({
        hostname: target.hostname.replace(/^\[|\]$/g, ''), port: target.port || undefined, path: target.pathname + target.search,
        method: 'POST', agent: false, headers: { ...headers, 'content-length': payload.length },
      }, response => {
        this.timers.clear(headersTimer);
        responded = true;
        const verdict = classify(response.statusCode, response.headers, this.now());
        if (verdict.forward) {
          forwarding = true;
          const out = { ...stripHeaders(response.headers), ...this.diagnostics(leaf, member, tier) };
          res.writeHead(response.statusCode, out);
          res.flushHeaders();
          response.once('error', () => res.destroy());
          response.once('close', () => { if (!response.complete) res.destroy(); });
          response.pipe(res);
          finish({ forwarded: true, status: response.statusCode });
          return;
        }
        const reason = `HTTP ${response.statusCode}`;
        if (verdict.pool) cool(poolKey(member), verdict.pool, reason); else cool(leafKey(leaf), verdict.leaf, reason);
        collect(response, this.limits.failureBody, this.limits.failureBodyMs, this.timers).then(stored => {
          finish({ failure: stored && { status: response.statusCode, headers: response.headers, body: stored } });
        });
      });
      gone.request = request;
      this.active.add(request);
      request.once('close', () => { this.active.delete(request); if (!responded) finish({}); });
      // 连接期限从新连接建立起算，到连接（https 为 TLS 握手）完成止；等响应头的期限从发出请求起独立计时，两者互不依赖。
      request.on('socket', socket => {
        connectTimer = this.timers.set(() => request.destroy(new Error('连接超时')), this.limits.connectMs);
        socket.once(target.protocol === 'https:' ? 'secureConnect' : 'connect', () => this.timers.clear(connectTimer));
      });
      headersTimer = this.timers.set(() => request.destroy(new Error('等响应头超时')), this.limits.headersMs);
      request.on('error', error => {
        if (forwarding) { res.destroy(); return; }
        if (!gone.value) { cool(leafKey(leaf), COOLDOWN.fail, message(error)); this.log(`叶子 ${leaf.id} 连不上或没有回应：${message(error)}`); }
        finish({});
      });
      request.end(payload);
    });
  }
}

// 持有机上的 Sources：SourceStore 加 `model-router/source@1` 记录的发布（每条 Source 一条本机记录，key 是 Source id；禁用的也保留，recordId 不漂移）
// 与型号探测。记录只含非密摘要；Key 只在探测时由持有机从密文文件读出，拼进发给上游的请求头。
import { randomUUID } from 'node:crypto';
import { LIMITS as LISTING, fetchModelIds } from './models.mjs';
import { PROTOCOLS, SOURCE, authOf, normalizeApiKey, normalizeSource, requestHeaders } from './protocols.mjs';
import { Receipts } from './receipts.mjs';
import { SourceStore } from './source-store.mjs';
import { baseOf, failure, invokeSource, resolve } from './upstream.mjs';

const message = error => String(error?.message ?? error).slice(0, 200);

// 来源的非密摘要投影：持有机记录的 spec、source-save 回执与 list 摘要共用这一处计算。
export function projectSourceSummary(source) {
  const { id, name, protocol, baseUrl, models, capabilities, enabled, keySet, configRevision } = source, open = authOf(source).kind === 'none';
  return { id, name, protocol, baseUrlHost: new URL(baseUrl).host, authMode: open ? 'none' : 'configured', models, capabilities, enabled, keySet, configRevision, ready: enabled && (open || keySet) };
}
// 读完请求体，边读边累计字节，超过 maxBytes 立即放下读取并抛 413；信号中止时同样立刻放下读取（上传还开着也不挂住）并抛出。
async function readBody(request, signal, maxBytes) {
  const chunks = [];
  if (request.body) {
    const reader = request.body.getReader(), stop = () => { reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', stop, { once: true });
    let size = 0;
    try {
      for (let next = await reader.read(); !next.done; next = await reader.read()) {
        size += next.value.length;
        if (size > maxBytes) { stop(); throw Object.assign(new Error(`请求体超过 ${maxBytes} 字节`), { status: 413 }); }
        chunks.push(next.value);
      }
    } finally { signal.removeEventListener('abort', stop); }
    signal.throwIfAborted();
  }
  return Buffer.concat(chunks);
}
const REQUEST_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export class SourceService {
  // `machine()`：本机名（记录的 status.machine）；`listing`：fetchModelIds 的选项（测试注入 fetch、定时器）。
  // `owner()`：本机的稳定机器 ID（回执的 owner）。
  // `maxBodyBytes`：direct 流请求体的字节上限。
  constructor(coda, { dir, now = Date.now, log = () => {}, machine = () => null, owner = () => null, listing, maxBodyBytes = 32 * 1024 * 1024 } = {}) {
    Object.assign(this, { coda, now, log, machine, owner, listing, maxBodyBytes });
    this.receipts = new Receipts();
    this.store = new SourceStore(dir, { now, log });
    this.recordIds = new Map();   // Source id → 宿主给记录的 ID
    this.errors = new Map();      // Source id → 最近一次探测的失败（成功后清掉）
    this.turn = Promise.resolve();
  }

  // 整份换进宿主：不在本机配置里的旧记录一并撤下。
  async start() {
    this.store.load();
    const entries = await this.coda.replace(SOURCE, this.store.list().map(source => ({ key: source.id, ...this.recordOf(source) })));
    for (const { key, id } of entries) this.recordIds.set(key, id);
  }

  // 排队一次改动：记录的写入按顺序做，一次一件。
  exclusive(work) {
    const done = this.turn.then(work);
    this.turn = done.catch(() => {});
    return done;
  }

  recordOf(source) {
    const { ready, ...spec } = projectSourceSummary(source), error = this.errors.get(source.id);
    return { spec, status: { machine: this.machine(), ready, refreshedAt: this.now(), ...(error ? { lastError: error } : {}) } };
  }

  async publish(id) {
    const source = this.store.toPublicRecord(id);
    if (source) this.recordIds.set(id, (await this.coda.put({ kind: SOURCE, key: id }, this.recordOf(source))).id);
  }

  // 记录（宿主给的 ID，或自己的 key）对应的 Source；没有是 null。
  find({ id, key }) {
    const found = key ?? [...this.recordIds].find(([, recordId]) => recordId === id)?.[0];
    return this.store.toPublicRecord(found ?? '');
  }

  // 管理页看的条目：公共摘要加记录 ID。
  entry(source) { return { recordId: this.recordIds.get(source.id) ?? null, ...source }; }
  list() { return this.store.list().map(source => this.entry(source)); }

  // 配置不合规则抛 TypeError；落盘后发布记录，发布失败时配置已存下，下次启动会补发。
  save(config, key) { return this.saveDetail(config, key).then(({ entry }) => entry); }

  // 同 save，另回 created（在串行区里、落盘前判定，并发保存不会都当成新建）。落盘之后（发布记录时）的任何失败都抛 persisted: true、effects: 'unknown' 的普通 Error：配置已经存下。
  saveDetail(config, key) {
    return this.exclusive(async () => {
      const created = !this.store.has(config?.id);
      const saved = this.store.save(config, key);   // 它抛的错（TypeError、409、effects）原样透传
      this.errors.delete(saved.id);
      try { await this.publish(saved.id); } catch (error) { throw Object.assign(new Error(message(error)), { persisted: true, effects: 'unknown' }); }
      return { created, entry: this.entry(saved) };
    });
  }

  // 没有这个 id 返回 null。给了 expectedRevision（用户确认删除时看到的配置版本）就在串行区里、撤记录与动 Key、配置之前核对：
  // 不相符（期间被更新，或删了又同 id 重建：重建的版本从已删的最高版本往上续，不会撞回旧值）抛 409，什么也没动。
  remove(id, { expectedRevision } = {}) {
    return this.exclusive(async () => {
      if (!this.store.has(id)) return null;
      if (expectedRevision !== undefined && this.store.toPublicRecord(id).configRevision !== expectedRevision) throw Object.assign(new Error(`来源 ${id} 已不是确认删除时的配置第 ${expectedRevision} 版（已被更新或重建），没有删除`), { status: 409 });
      await this.coda.delete({ kind: SOURCE, key: id });   // 先撤记录（记录不在也不是失败）：失败时配置还在，可以重试
      this.store.delete(id);
      const recordId = this.recordIds.get(id) ?? null;
      this.errors.delete(id);
      this.recordIds.delete(id);
      return { id, recordId };
    });
  }

  // 向上游要型号名：标准协议 GET /models（用本机的 Key），其余协议没有统一的列表，回配置里的静态列表。
  // `key` 是 null 时不带鉴权头。失败抛 Error（消息里没有 Key）。
  async discover(source, key) {
    if (!PROTOCOLS[source.protocol].standard) return source.models;
    return fetchModelIds({ kind: source.protocol, url: baseOf(source) }, { ...this.listing, headers: requestHeaders(source, key) });
  }

  // 已保存的 Source 探测；结果记进记录的 lastError。没有这个 id 返回 null。
  async probe(id) {
    const source = this.store.toPublicRecord(id);
    if (!source) return null;
    try {
      const ids = await this.discover(source, this.store.readSecret(id));
      this.noted(id, undefined, source.configRevision);
      return ids;
    } catch (error) {
      this.noted(id, message(error), source.configRevision);
      throw error;
    }
  }

  // 探测结果变了才重发记录；探测期间配置又改过（revision 变了）的旧结果作废。发不出去只记日志（下次改动或重启会补上）。
  noted(id, error, revision) {
    this.exclusive(async () => {
      if (this.store.toPublicRecord(id)?.configRevision !== revision || this.errors.get(id) === error) return;
      if (error === undefined) this.errors.delete(id); else this.errors.set(id, error);
      await this.publish(id);
    }).catch(failure => this.log(`写 Source 记录失败：${message(failure)}`));
  }

  // 记录的 models 操作：静态列表优先；没有静态列表的已启用标准协议 Source 才去探测上游。
  async models(source) {
    if (source.models.length || !source.enabled || !PROTOCOLS[source.protocol].standard) return { ids: source.models, origin: 'configured' };
    return { ids: await this.probe(source.id), origin: 'upstream' };
  }

  // 给定的临时配置（还没保存）探测；Key 只在这一次请求里用，不落盘。
  async trial(config, apiKey) {
    const { source, problem } = normalizeSource(config);
    if (problem) throw new TypeError(problem);
    return this.discover(source, apiKey === undefined ? null : normalizeApiKey(apiKey));
  }

  // direct 流：对记录对应的 Source 做固定的单次调用，不重试、不回退、不碰日常路由的冷却；状态码、内容类型与字节流原样透传，落定后记一条回执。
  // 路径后缀取请求路径，查询串转发（requestId 除外，它只属于回执）。mode=route 是别的机器的日常路由经这条流来的调用：同样执行，但不记回执，mode 也不转发。
  async direct(request, { record, signal }) {
    const started = this.now(), url = new URL(request.url), routed = url.searchParams.get('mode') === 'route';
    if (routed) url.searchParams.delete('mode');
    const requestId = url.searchParams.get('requestId') ?? randomUUID();
    if (!routed && !REQUEST_ID.test(requestId)) return failure(400, 'requestId 须为 1–128 个字母、数字或 . _ : -');
    url.searchParams.delete('requestId');
    const source = this.find(record);
    const receipt = { requestId, sourceId: source?.id ?? record.key ?? null, recordId: record.id, owner: this.owner(), protocol: source?.protocol ?? null, configRevision: source?.configRevision ?? null };
    const note = (extra, status) => !routed && this.receipts.add({ ...receipt, requestedModel: null, actualModel: null, status, error: null, ...extra, latencyMs: this.now() - started, at: this.now() });
    const refuse = (status, text) => { note({ error: text }, status); return failure(status, text); };
    if (!source) return refuse(404, `没有这个 Source：${record.id}`);
    if (!source.enabled) return refuse(503, `Source ${source.id} 已停用`);
    const sent = await this.forward(source, request, url, signal);
    if (sent.status) return refuse(sent.status, sent.text);
    const { response, requestedModel, finished } = sent;
    finished.then(({ actualModel, error }) => note({ requestedModel, actualModel, error }, response.status));
    return response;
  }

  // friend-use 流：好友经网关委托来的单次调用。宿主已按 coda/resource-grant@1 核过好友的 rootAuthor 才进这里；这里只认带 rootAuthor 的委托，
  // 只给 Anthropic Messages 来源，路径白名单与 direct 的 Anthropic 一致。mode、requestId 都不转发，也不写回执；anthropic-beta 取并集；其余（Key 注入、调用方凭据丢弃、透传）同 direct。
  async friendUse(request, { record, caller, signal }) {
    if (!caller?.delegatedFriend?.rootAuthor) return failure(403, 'friend-use 只接受经好友委托、带 rootAuthor 的调用');
    const source = this.find(record);
    if (!source) return failure(404, `没有这个 Source：${record.id}`);
    if (!source.enabled) return failure(503, `Source ${source.id} 已停用`);
    if (source.protocol !== 'anthropic-messages') return failure(403, `Source ${source.id} 不是 Anthropic Messages 来源，不能给好友调用`);
    const url = new URL(request.url);
    url.searchParams.delete('mode');
    url.searchParams.delete('requestId');
    // anthropic-beta 取好友的值与来源配置值的并集（好友的在前、去重）；来源配置的头本会盖过调用方的，所以合好了放进来源这一份。
    const beta = [...new Set([request.headers.get('anthropic-beta'), source.headers['anthropic-beta']].flatMap(value => value?.split(',') ?? []).map(one => one.trim()).filter(Boolean))];
    const target = beta.length ? { ...source, headers: { ...source.headers, 'anthropic-beta': beta.join(',') } } : source;
    const sent = await this.forward(target, request, url, signal);
    return sent.status ? failure(sent.status, sent.text) : sent.response;
  }

  // direct 与 friend-use 共用的一次上游调用：路径与方法先验，不合规则不读请求体。本地拒绝回 { status, text }，否则回 invokeSource 的结果。
  async forward(source, request, url, signal) {
    const apiKey = this.store.readSecret(source.id);   // 与调用方刚查到的配置是同一刻的快照：等请求体时配置改了，也不会把新 Key 发给旧地址
    const route = resolve(source, request.method, url.pathname);
    if (route.status) return route;
    let body = null;
    if (request.method !== 'GET') {
      try { body = await readBody(request, signal, this.maxBodyBytes); } catch (error) {
        if (signal.aborted) return { status: 499, text: '已取消' };
        return error.status === 413 ? { status: 413, text: message(error) } : { status: 400, text: `读取请求体失败：${message(error)}` };
      }
    }
    return invokeSource(source, apiKey, {
      method: request.method, path: url.pathname, search: url.search, headers: Object.fromEntries(request.headers), body,
    }, { signal, fetch: this.listing?.fetch });
  }

  // 本机的日常路由直接调本机 Source（记录 ID 或 Source id）：不经环回 HTTP，不记回执；overrideModel 盖过请求体里的 model。返回完整 Response。
  async invokeLocal(id, request, { signal, overrideModel } = {}) {
    const source = this.find({ id }) ?? this.find({ key: id });
    if (!source) return failure(404, `没有这个 Source：${id}`);
    if (!source.enabled) return failure(503, `Source ${source.id} 已停用`);
    const { response } = await invokeSource(source, this.store.readSecret(source.id), request, { signal, fetch: this.listing?.fetch, overrideModel });
    return response;
  }

  // 已保存的 Source 用持有机当前的配置与密文测；没有这个 id 返回 null。
  async testSaved(id) {
    const source = this.store.toPublicRecord(id);
    return source ? this.test(source, this.store.readSecret(id)) : null;
  }

  // 临时配置（还没保存）：Key 只在这一次请求里用，不落盘。配置不合规则抛 TypeError。
  async testTrial(config, apiKey) {
    const { source, problem } = normalizeSource(config);
    if (problem) throw new TypeError(problem);
    return this.test(source, apiKey === undefined ? null : normalizeApiKey(apiKey));
  }

  // 连通测试（不落盘、不改记录）：标准协议与 Gemini 发一次 GET /models；decisions、system-one 没有无副作用的列表接口，只校验配置与鉴权齐备，不发推理请求。
  async test(source, key) {
    const started = this.now(), elapsed = () => this.now() - started;
    if (authOf(source).kind !== 'none' && !key) return { ok: false, status: null, latencyMs: 0, error: '缺少 API Key' };
    if (!PROTOCOLS[source.protocol].standard && source.protocol !== 'google-gemini')
      return { ok: true, checked: 'config', latencyMs: elapsed(), models: source.models };
    const limits = { ...LISTING, ...this.listing?.limits }, signal = AbortSignal.timeout(limits.ms);
    const { response, finished } = await invokeSource(source, key, { method: 'GET', path: '/models' }, { signal, fetch: this.listing?.fetch });
    const chunks = [];
    let size = 0, error = null;
    try {
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > limits.bytes) { error = `响应超过 ${limits.bytes} 字节`; break; }
        chunks.push(chunk);
      }
    } catch { error = signal.aborted ? `超过 ${limits.ms} 毫秒没有回应` : '读取响应失败'; }
    await response.body?.cancel().catch(() => {});
    const { error: failed } = await finished;
    if (!response.ok) return { ok: false, status: response.status, latencyMs: elapsed(), error: signal.aborted ? `超过 ${limits.ms} 毫秒没有回应` : failed ?? `HTTP ${response.status}` };
    if (error ?? failed) return { ok: false, status: response.status, latencyMs: elapsed(), error: error ?? failed };
    // 标准协议只认 { data: [{ id }] }（同 models.mjs），只有 Gemini 是 { models: [{ name: 'models/…' }] }。
    const gemini = source.protocol === 'google-gemini';
    let items;
    try { const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); items = gemini ? body.models : body.data; } catch {}
    if (!Array.isArray(items)) return { ok: false, status: response.status, latencyMs: elapsed(), error: '响应里没有型号列表' };
    const names = items.map(item => gemini ? (typeof item?.name === 'string' ? item.name.replace(/^models\//, '') : null) : (typeof item?.id === 'string' ? item.id : null));
    const models = [...new Set(names.filter(Boolean))].sort().slice(0, limits.ids);
    return { ok: true, status: response.status, models, latencyMs: elapsed() };
  }
}

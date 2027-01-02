// 持有机上的 Sources：SourceStore 加 `model-router/source@1` 记录的发布（每条 Source 一条本机记录，key 是 Source id；禁用的也保留，recordId 不漂移）
// 与型号探测。记录只含非密摘要；Key 只在探测时由持有机从密文文件读出，拼进发给上游的请求头。
// 打开了 spaceService 的来源经 coda.modelServices.provide 登记成本机的空间模型服务（地址是路由器回环上的 /sources/<id>，由 serveProvided 接），登记结果写进记录的 status。
import { createHash, randomUUID } from 'node:crypto';
import { LIMITS as LISTING, fetchModelIds } from './models.mjs';
import { PROTOCOLS, SOURCE, authOf, modalitiesOf, normalizeApiKey, normalizeSource, publicConfig, requestHeaders } from './protocols.mjs';
import { Receipts } from './receipts.mjs';
import { SourceStore } from './source-store.mjs';
import { baseOf, failure, invokeSource, resolve } from './upstream.mjs';

const message = error => String(error?.message ?? error).slice(0, 200);
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// 来源的输入模态摘要（登记给 Coda 的 revision）：只依赖模态，不含 Key 等敏感值；模态变它就变。
const modalitiesRevision = capabilities => createHash('sha256').update(`modalities\0${(modalitiesOf(capabilities) ?? []).join(',')}`).digest('hex').slice(0, 16);
// 改写后不再对应上游的缓存验证器与传输头。
// 要被改写的列表不向上游转发调用方的条件请求头，否则上游可能回 304，下游拿不到改写后的列表。
const CONDITIONAL = ['if-none-match', 'if-modified-since'];
const STALE = ['etag', 'last-modified', 'content-length', 'content-encoding'];

// 把已读的前缀接上剩余的流原样透传；消费端取消时一并取消上游读取。
const resumed = (chunks, reader) => new ReadableStream({
  async pull(controller) {
    if (chunks.length) { controller.enqueue(chunks.shift()); return; }
    const { done, value } = await reader.read();
    if (done) controller.close(); else controller.enqueue(value);
  },
  cancel: reason => reader.cancel(reason),
}, { highWaterMark: 0 });

// /sources/<id> 的型号列表应答：按字节读，最多 limit 字节。读完且能解析出 data 数组，就给每个条目写入来源配置决定的 input_modalities（覆盖上游自带的同名字段），
// 状态码、分页字段与条目的其他字段原样保留，去掉不再成立的验证器与传输头；超限、解析不了、没有 data 数组就原样回（超限时前缀接上剩余流）。
async function withModalities(response, modalities, limit, signal) {
  const reader = response.body?.getReader();
  if (!reader) return response;
  const chunks = [];
  let size = 0, done = false;
  try {
    while (!done && size <= limit) {
      const next = await reader.read();
      done = next.done;
      if (!done) { chunks.push(next.value); size += next.value.length; }
    }
  } catch { return failure(signal?.aborted ? 499 : 502, signal?.aborted ? '已取消' : '读取上游型号列表失败'); }
  const init = { status: response.status, statusText: response.statusText, headers: response.headers };
  if (!done) return new Response(resumed(chunks, reader), init);
  const raw = Buffer.concat(chunks);
  let body;
  try { body = JSON.parse(raw.toString('utf8')); } catch { return new Response(raw, init); }
  if (!Array.isArray(body?.data)) return new Response(raw, init);
  const headers = new Headers(response.headers);
  for (const name of STALE) headers.delete(name);
  headers.set('cache-control', 'no-store');
  const data = body.data.map(item => isObject(item) ? { ...item, input_modalities: modalities } : item);
  return new Response(JSON.stringify({ ...body, data }), { ...init, headers });
}

// 来源的非密摘要投影：持有机记录的 spec 与 create-source、update 的结果共用这一处计算。
export function projectSourceSummary(source) {
  const { id, name, protocol, baseUrl, models, capabilities, enabled, spaceService, keySet, configRevision } = source, open = authOf(source).kind === 'none';
  return { id, name, protocol, baseUrlHost: new URL(baseUrl).host, authMode: open ? 'none' : 'configured', models, capabilities, enabled, spaceService, keySet, configRevision, ready: enabled && (open || keySet) };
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
// provide 的 id 只许小写字母、数字与 -（至多 40 个字符），来源 id 不一定合：取来源 id（大小写不敏感唯一）的摘要。同 id 重建时 id 相同，服务 ID 靠新的 incarnation 区分。
const provideId = id => `source-${createHash('sha256').update(id.toLowerCase()).digest('hex').slice(0, 24)}`;
// 服务引用 coda://<api>/<UUID> 或新址 coda://coda.model/source/<UUID> 里的 UUID：与物理叶子的 ID 同一个值。别的接口、别的类型或带参数的给 undefined。
const serviceId = (reference, api) => new RegExp(`^coda://(?:${api}|coda\\.model/source)/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`).exec(reference)?.[1];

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
    this.provided = new Map();    // Source id → 作为空间模型服务的登记 { api, title, url, incarnation, keySet, revision, handle?, service?, error? }
    this.origin = null;           // 路由器回环的根地址；就绪（provideAll）之前与停用（withdrawAll）之后为 null，不登记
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
    const { ready, ...spec } = projectSourceSummary(source), error = this.errors.get(source.id), offer = this.provided.get(source.id);
    return { spec, status: {
      machine: this.machine(), ready, refreshedAt: this.now(), ...(error ? { lastError: error } : {}),
      ...(offer?.service ? { service: offer.service } : {}), ...(offer?.error ? { serviceError: offer.error } : {}),
    } };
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

  // 配置不合规则抛 TypeError。
  save(config, key) { return this.exclusive(() => this.written(config, key)); }

  // 只改 `changes` 给出的几项，其余（含 Key）照旧；在串行区里读现值再合并，不会盖掉期间的别的改动。authMode 离开 header 时旧的 authHeader 一并去掉。没有这个 id 返回 null。
  change(id, changes, key) {
    return this.exclusive(async () => {
      const now = this.store.toPublicRecord(id);
      if (!now) return null;
      const config = { ...publicConfig(now), ...changes };
      if (config.authMode !== 'header' && !Object.hasOwn(changes, 'authHeader')) delete config.authHeader;
      return this.written(config, key);
    });
  }

  // 落盘并发布。落盘之后（发布记录时）的任何失败都抛 persisted: true、effects: 'unknown' 的普通 Error：配置已经存下，下次启动会补发。
  async written(config, key) {
    const saved = this.store.save(config, key);   // 它抛的错（TypeError、409、effects）原样透传
    this.errors.delete(saved.id);
    await this.offer(saved.id);
    try { await this.publish(saved.id); } catch (error) { throw Object.assign(new Error(message(error)), { persisted: true, effects: 'unknown' }); }
    return this.entry(saved);
  }

  // 没有这个 id 返回 null。给了 expectedRevision（用户确认删除时看到的配置版本）就在串行区里、撤记录与动 Key、配置之前核对：
  // 不相符（期间被更新，或删了又同 id 重建：重建的版本从已删的最高版本往上续，不会撞回旧值）抛 409，什么也没动。
  remove(id, { expectedRevision } = {}) {
    return this.exclusive(async () => {
      if (!this.store.has(id)) return null;
      if (expectedRevision !== undefined && this.store.toPublicRecord(id).configRevision !== expectedRevision) throw Object.assign(new Error(`来源 ${id} 已不是确认删除时的配置第 ${expectedRevision} 版（已被更新或重建），没有删除`), { status: 409 });
      await this.coda.delete({ kind: SOURCE, key: id });   // 先撤记录（记录不在也不是失败）：失败时配置还在，可以重试
      this.store.delete(id);
      await this.offer(id);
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

  // 路由器回环就绪：打开了 spaceService 的来源逐条登记，并重发记录（登记当场被拒的原因随之写进 status）。
  provideAll(origin) {
    this.origin = origin;
    return this.exclusive(async () => {
      for (const { id, spaceService } of this.store.list()) {
        if (!spaceService) continue;
        await this.offer(id);
        await this.publish(id);
      }
    }).catch(failure => this.log(`写 Source 记录失败：${message(failure)}`));
  }

  // 停用：撤下全部登记（重新激活时 provideAll 以同一 incarnation 再登记，服务 ID 不变）。
  async withdrawAll() {
    this.origin = null;
    const offers = [...this.provided.values()];
    this.provided.clear();
    await Promise.all(offers.map(offer => this.dispose(offer)));
  }

  async dispose(offer) {
    try { await offer.handle?.dispose(); } catch (error) { this.log(`撤下空间模型服务失败：${message(error)}`); }
  }

  // 让一条来源的空间模型服务登记与当前配置相符（在串行区里调）：关了、删了、协议、名称或 incarnation 变了，或上次登记失败，就先撤下旧的；
  // 地址、keySet 或 revision（输入模态摘要）变了用 update()。要提供而没有登记时调 provide：ready 兑现后写 service，失败写 serviceError，两者都重发记录。
  async offer(id) {
    const source = this.store.toPublicRecord(id), current = this.provided.get(id);
    const want = source?.spaceService && this.origin !== null ? {
      api: source.protocol, title: source.name, incarnation: this.store.incarnation(id), keySet: source.keySet, revision: modalitiesRevision(source.capabilities),
      url: `${this.origin}/sources/${source.id}${source.protocol === 'anthropic-messages' ? '' : '/v1'}`,
    } : null;
    if (current) {
      if (want && !current.error && ['api', 'title', 'incarnation'].every(key => current[key] === want[key])) {
        if (['url', 'keySet', 'revision'].some(key => current[key] !== want[key])) { current.handle.update({ url: want.url, keySet: want.keySet, revision: want.revision }); Object.assign(current, want); }
        return;
      }
      this.provided.delete(id);
      await this.dispose(current);   // 关掉开关、删除：service 随登记一起从 status 里清掉
    }
    if (!want) return;
    const offer = { ...want };
    this.provided.set(id, offer);
    try { offer.handle = this.coda.modelServices.provide(provideId(id), want); } catch (error) { offer.error = message(error); return; }
    offer.handle.ready.then(async () => {
      offer.service = serviceId(offer.handle.service, want.api);
      if (offer.service) return;
      offer.error = `登记给回的不是 ${want.api} 的模型服务引用：${offer.handle.service}`;
      await this.dispose(offer);
      offer.handle = null;
    }, error => { offer.error = message(error); offer.handle = null; })
      .then(() => this.exclusive(async () => { if (this.provided.get(id) === offer) await this.publish(id); }))
      .catch(failure => this.log(`写 Source 记录失败：${message(failure)}`));
  }

  // /sources/<id> 入口（作为空间模型服务提供的来源）：只有打开了 spaceService 的本机来源可达，否则 404；转发同 direct（路径白名单、丢弃调用方凭据、注入 Key），
  // 另对 Responses 推理请求做正文二次校验（见 upstream.mjs 的 stateless）。不写回执。
  async serveProvided(id, request, signal) {
    const source = this.store.toPublicRecord(id);
    if (!source?.spaceService) return failure(404, `没有作为空间模型服务提供的来源：${id}`);
    if (!source.enabled) return failure(503, `Source ${source.id} 已停用`);
    const url = new URL(request.url), models = request.method === 'GET' && url.pathname === '/models';
    const sent = await this.forward(source, request, url, signal, { stateless: true, uncached: models });
    if (sent.status) return failure(sent.status, sent.text);
    return models && sent.response.ok ? withModalities(sent.response, modalitiesOf(source.capabilities), { ...LISTING, ...this.listing?.limits }.bytes, signal) : sent.response;
  }

  // direct 与 /sources/<id> 共用的一次上游调用：路径与方法先验，不合规则不读请求体。本地拒绝回 { status, text }，否则回 invokeSource 的结果。
  async forward(source, request, url, signal, { stateless = false, uncached = false } = {}) {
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
      method: request.method, path: url.pathname, search: url.search, headers: Object.fromEntries([...request.headers].filter(([name]) => !(uncached && CONDITIONAL.includes(name)))), body,
    }, { signal, fetch: this.listing?.fetch, stateless });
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

// 持有机上的 Sources：SourceStore 加 `model-router/source@1` 记录的发布（每条 Source 一条本机记录，key 是 Source id；禁用的也保留，recordId 不漂移）
// 与型号探测。记录只含非密摘要；Key 只在探测时由持有机从密文文件读出，拼进发给上游的请求头。
import { fetchModelIds } from './models.mjs';
import { PROTOCOLS, SOURCE, authOf, normalizeApiKey, normalizeSource, requestHeaders } from './protocols.mjs';
import { SourceStore } from './source-store.mjs';

const message = error => String(error?.message ?? error).slice(0, 200);

export class SourceService {
  // `machine()`：本机名（记录的 status.machine）；`listing`：fetchModelIds 的选项（测试注入 fetch、定时器）。
  constructor(coda, { dir, now = Date.now, log = () => {}, machine = () => null, listing } = {}) {
    Object.assign(this, { coda, now, log, machine, listing });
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
    const { id, name, protocol, baseUrl, models, capabilities, enabled, keySet, configRevision } = source, open = authOf(source).kind === 'none';
    const error = this.errors.get(id);
    return {
      spec: { id, name, protocol, baseUrlHost: new URL(baseUrl).host, authMode: open ? 'none' : 'configured', models, capabilities, enabled, keySet, configRevision },
      status: { machine: this.machine(), ready: enabled && (open || keySet), refreshedAt: this.now(), ...(error ? { lastError: error } : {}) },
    };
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
  save(config, key) {
    return this.exclusive(async () => {
      const saved = this.store.save(config, key);
      this.errors.delete(saved.id);
      await this.publish(saved.id);
      return this.entry(saved);
    });
  }

  // 没有这个 id 返回 null。
  remove(id) {
    return this.exclusive(async () => {
      if (!this.store.has(id)) return null;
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
    return fetchModelIds({ kind: source.protocol, url: source.baseUrl }, { ...this.listing, headers: requestHeaders(source, key) });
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
}

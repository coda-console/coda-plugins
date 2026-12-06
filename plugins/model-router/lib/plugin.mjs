// 模块的接线：策略同步、本地路由器、向 Coda 登记三个本机逻辑模型服务、协议 model-router/policy@1 的三个操作与 model-router/models@1 的 names，
// 以及本机 Sources（model-router/source@1 记录与它的 models、receipt、recent-receipts 操作、固定直连流 direct、管理服务 source-admin）。
import { LeafMetadata } from './metadata.mjs';
import { fetchModelIds } from './models.mjs';
import { APIS, MODELS, POLICY, groupNames } from './policy.mjs';
import { SOURCE } from './protocols.mjs';
import { revisionOf } from './revision.mjs';
import { sourceAdmin } from './source-admin.mjs';
import { SourceService } from './source-service.mjs';
import { PolicySync } from './sync.mjs';
import { Cooldowns, RouterServer, SERVICES } from './router.mjs';

const message = error => String(error?.message ?? error).slice(0, 200);
const defaultLog = text => console.error(`model-router：${text}`);

export class ModelRouter {
  constructor(coda, { now = Date.now, log = defaultLog, refreshMs, limits, listing, timers = { set: setTimeout, clear: clearTimeout }, metadataTtlMs, metadataRetryMs } = {}) {
    Object.assign(this, { coda, now, log, refreshMs, limits, listing, timers, metadataTtlMs, metadataRetryMs });
    this.leaves = []; this.handles = new Map(); this.disposables = []; this.stopped = false;
    this.refreshing = null; this.again = false; this.failures = 0; this.retry = null;
  }

  async start() {
    const { coda } = this;
    if (!coda.modelServices) throw new Error('这台机器的 Coda 太旧：没有 coda.modelServices（需要 API Level 30 及以上），模型路由不能启动');
    this.cooldowns = new Cooldowns(this.now);
    this.metadata = new LeafMetadata({
      getPolicy: () => this.sync.applied, getLeaves: () => this.leaves, onChange: () => this.revise(),
      now: this.now, log: this.log, timers: this.timers, listing: this.listing, ttlMs: this.metadataTtlMs, retryMs: this.metadataRetryMs,
    });
    this.sync = new PolicySync(coda, {
      now: this.now, log: this.log, refreshMs: this.refreshMs,
      summary: () => ({ cooldowns: this.cooldowns.size }), onApplied: () => { this.revise(); this.metadata.kick(); },
    });
    this.sources = new SourceService(coda, { dir: coda.plugin.state, now: this.now, log: this.log, machine: () => this.sync.machineName, owner: () => this.sync.machineId, listing: this.listing });
    this.server = new RouterServer({ getPolicy: () => this.sync.applied, getLeaves: () => this.leaves, getLimits: this.getLimits, cooldowns: this.cooldowns, now: this.now, log: this.log, limits: this.limits });
    try {
      this.disposables.push(
        coda.handle(POLICY, 'status', () => this.status()),
        coda.handle(POLICY, 'models', input => this.models(input)),
        coda.handle(POLICY, 'save', input => this.sync.save(input)),
        coda.handle(MODELS, 'names', () => this.names()),
        coda.handle(SOURCE, 'models', (input, { record }) => this.sourceModels(record)),
        coda.handle(SOURCE, 'receipt', ({ requestId }, { record }) => ({ receipt: this.sources.receipts.get(record.id, requestId) })),
        coda.handle(SOURCE, 'recent-receipts', ({ limit = 20 }, { record }) => ({ receipts: this.sources.receipts.recent(record.id, limit) })),
        coda.self.handle('policy-record', async () => {
          await this.sync.writing;
          const [record] = await coda.list(POLICY, { scope: 'local' });
          return { id: record?.id ?? null };
        }),
      );
      this.disposables.push(await coda.stream(SOURCE, 'direct', (request, ctx) => this.sources.direct(request, ctx)));
      await this.sync.start();
      await this.sources.start();
      this.disposables.push(await coda.serve('source-admin', sourceAdmin(this.sources, this.log)));
      const port = await this.server.listen();
      // 先订阅再首次拉取：拉的途中的变化进合并逻辑，不会丢。
      this.disposables.push(coda.modelServices.onPhysicalChanged(() => { this.refreshLeaves(); }));
      await this.refreshLeaves();
      for (const { id, api, base } of SERVICES) {
        const revision = revisionOf(this.sync.applied, api, this.getLimits);
        const handle = coda.modelServices.registerLocal(id, { url: `http://127.0.0.1:${port}${base}`, revision });
        this.handles.set(api, { handle, revision });
        this.log(`本机逻辑模型服务 ${id}：${handle.name}（监听 127.0.0.1:${port}${base}）`);
      }
      await coda.put({ kind: MODELS, key: 'local' }, { spec: { version: 1 } });
      this.metadata.begin();
    } catch (error) { await this.stop(); throw error; }
  }

  getLimits = (name, api) => this.metadata.limits(name, api);

  // 只有某个接口下可见的组名集合或组的窗口上限变了才更新 revision：成员、tier、冷却变化都不触发。
  revise() {
    for (const [api, entry] of this.handles) {
      const revision = revisionOf(this.sync.applied, api, this.getLimits);
      if (revision === entry.revision) continue;
      entry.revision = revision;
      entry.handle.update({ revision });
    }
  }

  // 重新拉物理叶子表；拉的时候又有变化就再拉一次，并发与抖动合并成至多一轮在跑加一轮排队。
  // 失败时保留上一次成功的表，按 1s、2s、4s…封顶 60s 退避后自动重读，直到成功；变化通知会跳过等待立即重读。
  refreshLeaves() {
    if (this.refreshing) { this.again = true; return this.refreshing; }
    this.timers.clear(this.retry); this.retry = null;
    this.refreshing = (async () => {
      let failed;
      do {
        this.again = false; failed = false;
        try { this.leaves = await this.coda.modelServices.listPhysical(); this.failures = 0; } catch (error) {
          failed = true;
          this.log(`列不出物理模型服务：${message(error)}`);
        }
        if (!failed) { this.metadata.sync(); this.revise(); }
      } while (this.again && !this.stopped);
      if (failed && !this.stopped) {
        const delay = Math.min(1000 * 2 ** this.failures++, 60_000);
        this.retry = this.timers.set(() => { this.retry = null; this.refreshLeaves(); }, delay);
      }
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  // 只含非密信息：不带叶子的地址、路径，也没有请求内容。
  status() {
    const policy = this.sync.applied;
    return {
      version: policy?.version ?? null,
      groups: Object.fromEntries(APIS.map(api => [api, groupNames(policy, api)])),
      leaves: this.leaves.map(({ kind, id, name, owner, location, ref, title, local, offline, heardAt }) => ({ kind, id, name, owner, location, ref, title, local, offline, heardAt })),
      cooldowns: this.cooldowns.entries(),
      recent: this.server.recent(),
    };
  }

  // 同型号映射（与 magpie/models@1 同形）：已应用策略里声明了 canonicalModel 的组名 → 底层型号名，services 是本机已登记的三个逻辑模型服务。
  names() {
    const groups = Object.entries(this.sync.applied?.groups ?? {});
    return {
      names: Object.fromEntries(groups.filter(([, { canonicalModel }]) => canonicalModel).map(([name, { canonicalModel }]) => [name, canonicalModel])),
      services: [...this.handles.values()].map(({ handle }) => handle.service),
    };
  }

  // 管理页不能直接发 HTTP：由被调用的节点替它去问叶子要型号名。
  async models({ leafId }) {
    const leaf = (await this.coda.modelServices.listPhysical()).find(one => one.id === leafId);
    if (!leaf) throw this.coda.error('not_found', `没有这个物理模型服务：${leafId}`, { effects: 'none' });
    try { return { ids: await fetchModelIds(leaf, this.listing) }; } catch (error) {
      throw this.coda.error('upstream_failed', `拉不到型号列表：${message(error)}`, { effects: 'none' });
    }
  }

  // 记录的 models 操作：静态列表优先，否则由本机（持有机）带着 Key 去问上游。
  async sourceModels(record) {
    const source = this.sources.find(record);
    if (!source) throw this.coda.error('not_found', `没有这个 Source：${record.id}`, { effects: 'none' });
    try { return await this.sources.models(source); } catch (error) {
      throw this.coda.error('upstream_failed', `拉不到型号列表：${message(error)}`, { effects: 'none' });
    }
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    this.timers.clear(this.retry); this.retry = null;
    this.metadata?.stop();
    for (const { handle } of this.handles.values()) handle.dispose();
    this.handles.clear();
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    await this.sync?.stop();
    await this.server?.close();
  }
}

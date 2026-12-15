// 模块的接线：策略同步、本地路由器、向 Coda 登记四个本机逻辑模型服务（三种透传加 Gemini 翻译）、协议 model-router/policy@1 的三个操作与跨机来源管理流 source-ops（及 self 的 source-list、source-get、source-save）与 model-router/models@1 的 names，
// 空间里全部机器的 Sources（标准 3 接口的当路由叶子，与物理服务合表）、本机收到的好友分享（friends/model-share@1 的 catalog 与 call，同样并进叶子表）、以及本机 Sources（model-router/source@1 记录与它的 models、receipt、recent-receipts 操作、固定直连流 direct、好友调用流 friend-use、管理服务 source-admin）。
import { LeafMetadata } from './metadata.mjs';
import { fetchModelIds, fetchModels, modelIds } from './models.mjs';
import { APIS, MODELS, POLICY, fitsModel, groupNames } from './policy.mjs';
import { SOURCE } from './protocols.mjs';
import { revisionOf } from './revision.mjs';
import { sourceAdmin } from './source-admin.mjs';
import { SourceOps, serveSourceOps } from './source-ops.mjs';
import { SourceService } from './source-service.mjs';
import { PolicySync } from './sync.mjs';
import { Cooldowns, RouterServer, SERVICES } from './router.mjs';

const message = error => String(error?.message ?? error).slice(0, 200);
// 一条 source@1 记录投影成与物理服务同形的路由叶子。
const MACHINE = 'coda/machine@1';
const sourceLeaf = ({ id, spec, status, local, owner, location }, offline) => ({
  origin: 'source', id, kind: spec.protocol, name: spec.name, sourceId: spec.id, local: Boolean(local), owner, location,
  offline: offline || spec.enabled === false || status?.ready === false, stamp: String(spec.configRevision),
});
// 收到的好友分享：本机 friends 的一条 friends/model-share@1 记录给出目录（catalog）与调用流（call）；每片投影成一个只读叶子，ID 沿用 friends 给的。
const SHARE = 'friends/model-share@1';
const friendLeaf = (record, { id, api, displayName, issuerRoot, models }) => ({ origin: 'friend', id, kind: api, name: displayName, issuerRoot, models, record, local: false, offline: false, stamp: '' });
const defaultLog = text => console.error(`model-router：${text}`);

export class ModelRouter {
  constructor(coda, { now = Date.now, log = defaultLog, refreshMs, limits, listing, timers = { set: setTimeout, clear: clearTimeout }, metadataTtlMs, metadataRetryMs, maxBodyBytes, machineRefreshMs = 30_000, sourceOpsTimeouts } = {}) {
    Object.assign(this, { coda, now, log, refreshMs, limits, listing, timers, metadataTtlMs, metadataRetryMs, maxBodyBytes, machineRefreshMs, sourceOpsTimeouts });
    this.leaves = []; this.physical = []; this.friends = []; this.friendError = null; this.friendRead = null; this.sourceRecords = new Map(); this.machineRecords = new Map(); this.handles = new Map(); this.disposables = []; this.stopped = false;
    this.refreshing = null; this.again = false; this.failures = 0; this.retry = null; this.machineTimer = null;
  }

  async start() {
    const { coda } = this;
    if (!coda.modelServices) throw new Error('这台机器的 Coda 太旧：没有 coda.modelServices（需要 API Level 30 及以上），模型路由不能启动');
    this.cooldowns = new Cooldowns(this.now);
    this.metadata = new LeafMetadata({
      getPolicy: () => this.sync.applied, getLeaves: () => this.leaves, fetchModels: (leaf, options) => this.fetchLeafModels(leaf, options), onChange: () => this.revise(),
      now: this.now, log: this.log, timers: this.timers, listing: this.listing, ttlMs: this.metadataTtlMs, retryMs: this.metadataRetryMs,
    });
    this.sync = new PolicySync(coda, {
      now: this.now, log: this.log, refreshMs: this.refreshMs,
      summary: () => ({ cooldowns: this.cooldowns.size }), onApplied: policy => { this.policyChanged(policy); this.revise(); this.metadata.kick(); },
    });
    this.sources = new SourceService(coda, { dir: coda.plugin.state, now: this.now, log: this.log, machine: () => this.sync.machineName, owner: () => this.sync.machineId, listing: this.listing, maxBodyBytes: this.maxBodyBytes });
    this.sourceOps = new SourceOps(this, this.sourceOpsTimeouts);
    this.server = new RouterServer({ getPolicy: () => this.sync.applied, getLeaves: () => this.leaves, getLimits: this.getLimits, callSource: (leaf, request, options) => this.callSource(leaf, request, options), cooldowns: this.cooldowns, now: this.now, log: this.log, limits: this.limits, stateDir: coda.plugin.state });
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
        coda.self.handle('source-list', input => this.sourceOps.list(input)),
        coda.self.handle('source-get', input => this.sourceOps.get(input)),
        coda.self.handle('source-save', input => this.sourceOps.save(input)),
      );
      this.disposables.push(await coda.stream(SOURCE, 'direct', (request, ctx) => this.sources.direct(request, ctx)));
      this.disposables.push(await coda.stream(SOURCE, 'friend-use', (request, ctx) => this.sources.friendUse(request, ctx)));
      this.disposables.push(await coda.stream(POLICY, 'source-ops', serveSourceOps(this.sources, this.log)));
      await this.sync.start();
      await this.sources.start();
      this.disposables.push(await coda.serve('source-admin', sourceAdmin(this.sources, this.log)));
      const port = await this.server.listen();
      // 先订阅再首次拉取：拉的途中的变化进合并逻辑，不会丢。
      this.disposables.push(coda.modelServices.onPhysicalChanged(() => { this.refreshLeaves(); }));
      // 拉取期间 watch 已经说过的记录（含删除）以 watch 为准，不让拉到的旧快照盖掉或复活它们。
      const touched = new Set();
      this.disposables.push(await coda.watch(SOURCE, change => { touched.add(change.id); this.sourceChanged(change); }));
      for (const record of await coda.list(SOURCE)) if (!touched.has(record.id)) this.sourceRecords.set(record.id, record);
      // 远端 Source 的离线状态来自持有机的 coda/machine@1 记录（status.offline），同样先订阅再拉取。
      const touchedMachines = new Set();
      this.disposables.push(await coda.watch(MACHINE, change => { touchedMachines.add(change.id); this.machineChanged(change); }));
      for (const record of await coda.list(MACHINE)) if (!touchedMachines.has(record.id)) this.machineRecords.set(record.id, record);
      this.merge();
      await this.refreshLeaves();
      this.refreshFriends();
      for (const { id, api, base } of SERVICES) {
        const revision = revisionOf(this.sync.applied, api, this.getLimits);
        const handle = coda.modelServices.registerLocal(id, { url: `http://127.0.0.1:${port}${base}`, revision });
        this.handles.set(api, { handle, revision });
        this.log(`本机逻辑模型服务 ${id}：${handle.name}（监听 127.0.0.1:${port}${base}）`);
      }
      await coda.put({ kind: MODELS, key: 'local' }, { spec: { version: 1 } });
      this.metadata.begin();
      this.scheduleMachines();
    } catch (error) { await this.stop(); throw error; }
  }

  // 已有旧策略时换了新版本（别处编辑同步来或本机保存）：清掉冷却，充值或改策略后无需重启就能恢复被长冷却的池；首次加载不清。
  policyChanged({ version }) {
    if (this.appliedVersion && this.appliedVersion !== JSON.stringify(version)) this.cooldowns.clear();
    this.appliedVersion = JSON.stringify(version);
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
        try { this.physical = await this.coda.modelServices.listPhysical(); this.merge(); this.failures = 0; } catch (error) {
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

  // 远端 Source 离线：持有机的机器记录（id 或 owner 对得上）标了离线，或记录自带 offline。
  sourceOffline(record) {
    return !record.local && (record.offline === true || [...this.machineRecords.values()].some(({ id, owner, status }) => status?.offline === true && (id === record.owner || owner === record.owner)));
  }

  // 宿主按最后联络时间在读取时算 status.offline，机器静默断电不会推送 watch：周期重读机器记录，离线的机器集合真变了才刷新叶子与状态。
  scheduleMachines() {
    this.machineTimer = this.timers.set(async () => {
      try {
        const before = this.offlineMachines();
        this.machineRecords = new Map((await this.coda.list(MACHINE)).map(record => [record.id, record]));
        if (this.offlineMachines() !== before) { this.merge(); this.metadata.sync(); this.revise(); }
      } catch (error) { this.log(`重读机器记录失败：${message(error)}`); }
      this.refreshFriends();
      if (!this.stopped) this.scheduleMachines();
    }, this.machineRefreshMs);
  }

  offlineMachines() {
    return JSON.stringify([...this.machineRecords.values()].filter(({ status }) => status?.offline === true).map(({ id, owner }) => [id, owner]).sort());
  }

  // 机器上线或下线：Source 叶子与状态随之变。
  machineChanged({ type, id, entry }) {
    if (type === 'DELETED') this.machineRecords.delete(id); else this.machineRecords.set(id, entry);
    this.merge();
    this.metadata.sync();
    this.revise();
  }

  // 收到的好友分享：启动时读一次 friends 的目录，之后由机器记录的周期重读顺带触发（不等它读完，不拖住机器记录的节奏）；在途的读取合并成一次。
  // 没装 friends、读不到（含暂时不可用）一律当没有好友叶子（缺席），只在原因变了时记一次日志。
  refreshFriends() {
    this.friendRead ??= this.readFriends().finally(() => { this.friendRead = null; });
    return this.friendRead;
  }

  async readFriends() {
    let friends = [];
    try {
      const record = (await this.coda.list(SHARE, { scope: 'local' })).find(entry => entry.local && entry.plugin === 'friends');
      if (record) friends = (await this.coda.query({ kind: SHARE, id: record.id }, 'catalog', {})).leaves.map(leaf => friendLeaf(record.id, leaf));
      this.friendError = null;
    } catch (error) {
      if (error?.code !== 'not_found' && message(error) !== this.friendError) this.log(`读不到收到的好友分享，好友叶子按缺席处理：${message(error)}`);
      this.friendError = message(error);
    }
    if (this.stopped || JSON.stringify(friends) === JSON.stringify(this.friends)) return;
    this.friends = friends;
    this.merge(); this.metadata.sync(); this.revise();
  }

  // 路由叶子表：物理服务、空间里标准 3 接口的 Source 与本机收到的好友分享。
  merge() {
    const sources = [...this.sourceRecords.values()].filter(({ spec }) => APIS.includes(spec.protocol)).map(record => sourceLeaf(record, this.sourceOffline(record)));
    this.leaves = [...this.physical.map(leaf => ({ ...leaf, origin: 'service' })), ...sources, ...this.friends];
  }

  // 空间里任一台机器的 Source 记录变了（含本机 source-admin 的增删改）。
  sourceChanged({ type, id, entry }) {
    if (type === 'DELETED') this.sourceRecords.delete(id); else this.sourceRecords.set(id, entry);
    this.merge();
    this.metadata.sync();
    this.revise();
  }

  // Source 叶子的一次调用：本机的直接执行，别的机器的经持有机的 direct 流（mode=route：不记评测回执）；好友分享经本机 friends 的 call 流（?leaf=叶子 ID）。
  callSource(leaf, { method, path, search = '', headers, body }, { signal, overrideModel } = {}) {
    if (leaf.origin === 'friend') {
      const params = new URLSearchParams(search);
      params.set('leaf', leaf.id);
      return this.coda.openStream({ kind: SHARE, id: leaf.record }, 'call', { method, suffix: path, search: `?${params}`, headers, body: body.toString('utf8'), signal });
    }
    if (leaf.local) return this.sources.invokeLocal(leaf.id, { method, path, search, headers, body }, { signal, overrideModel });
    const params = new URLSearchParams(search);
    params.set('mode', 'route');
    return this.coda.openStream({ kind: SOURCE, id: leaf.id }, 'direct', { method, suffix: path, search: `?${params}`, headers, ...(body === undefined ? {} : { body: body.toString('utf8') }), signal });
  }

  // 叶子型号信息：物理服务直接问它的地址；Source 借自己的调用通道，列表解析与分页沿用 fetchModels；好友分享用目录里能存进成员的型号（没有窗口上限）。
  fetchLeafModels(leaf, options) {
    if (leaf.origin === 'friend') return { models: new Map(leaf.models.filter(({ id }) => fitsModel(leaf.id, id)).map(({ id }) => [id, {}])), complete: true };
    if (leaf.origin !== 'source') return fetchModels(leaf, options);
    const fetch = (url, { signal }) => this.callSource(leaf, { method: 'GET', path: '/models', search: new URL(url).search }, { signal });
    return fetchModels({ kind: leaf.kind, url: 'http://source.invalid' }, { ...options, fetch });
  }

  // 只含非密信息：不带叶子的地址、路径，也没有请求内容。
  status() {
    const policy = this.sync.applied;
    return {
      version: policy?.version ?? null,
      groups: Object.fromEntries(APIS.map(api => [api, groupNames(policy, api)])),
      leaves: this.physical.map(({ kind, id, name, owner, location, ref, title, local, offline, heardAt }) => ({ kind, id, name, owner, location, ref, title, local, offline, heardAt })),
      sources: [...this.sourceRecords.values()].map(record => { const { id, spec, status, owner, location, local } = record; return {
        recordId: id, id: spec.id, name: spec.name, protocol: spec.protocol, baseUrlHost: spec.baseUrlHost, authMode: spec.authMode, models: spec.models, capabilities: spec.capabilities,
        enabled: spec.enabled, keySet: spec.keySet, configRevision: spec.configRevision, owner, location, local: Boolean(local), offline: this.sourceOffline(record),
        ready: status?.ready === true, ...(status?.lastError ? { lastError: status.lastError } : {}),
      }; }),
      friends: this.friends.map(({ id, kind, name, issuerRoot, models }) => ({ id, api: kind, displayName: name, issuerRoot, models })),
      cooldowns: this.cooldowns.entries(),
      recent: this.server.recent(),
    };
  }

  // 同型号映射（与 magpie/models@1 同形）：已应用策略里声明了 canonicalModel 的组名 → 底层型号名，services 是本机已登记的三个透传逻辑模型服务。
  names() {
    const groups = Object.entries(this.sync.applied?.groups ?? {});
    return {
      names: Object.fromEntries(groups.filter(([, { canonicalModel }]) => canonicalModel).map(([name, { canonicalModel }]) => [name, canonicalModel])),
      services: [...this.handles].filter(([api]) => APIS.includes(api)).map(([, { handle }]) => handle.service),   // Gemini 服务的型号名不是组名，不在映射里
    };
  }

  // 管理页不能直接发 HTTP：由被调用的节点替它去问叶子要型号名；leafId 可以是物理服务、任一台机器的 Source 记录，或本机收到的好友分享（答目录里的型号 ID）。
  async models({ leafId }) {
    const friend = this.friends.find(one => one.id === leafId);
    if (friend) return { ids: modelIds(this.fetchLeafModels(friend).models, this.listing) };
    // 物理表刷新不了就用已知的，不挡着 Source 的型号查询。
    const leaf = (await this.coda.modelServices.listPhysical().catch(() => this.physical)).find(one => one.id === leafId), record = this.sourceRecords.get(leafId);
    if (!leaf && !record) throw this.coda.error('not_found', `没有这个物理模型服务或 Source：${leafId}`, { effects: 'none' });
    try {
      if (leaf) return { ids: await fetchModelIds(leaf, this.listing) };
      if (!record.local) return { ids: (await this.coda.query({ kind: SOURCE, id: leafId }, 'models', {})).ids };
      return { ids: (await this.sources.models(this.sources.find(record))).ids };
    } catch (error) {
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
    this.timers.clear(this.machineTimer); this.machineTimer = null;
    this.metadata?.stop();
    for (const { handle } of this.handles.values()) handle.dispose();
    this.handles.clear();
    for (const disposable of this.disposables.splice(0)) disposable.dispose();
    await this.sync?.stop();
    await this.server?.close();
  }
}

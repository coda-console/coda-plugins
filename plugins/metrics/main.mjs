// 观测存储的插件入口（Coda 的 docs/plugins.md「插件宿主」）：常驻，随后端启动（activationEvents: onStartupFinished）。
// 打开 <状态目录>/metrics.sqlite，登记 metrics/series@1 的 6 个操作，由调度器采样本机持有的 metrics/source@1，并发布本机唯一的一条 metrics/series@1 发现记录。
// 保留期只在首次建库时取设置里的值并持久化进库，此后设置变化只热更新采样周期与容量上限，绝不改保留期（缩短要经 preview-retention 预览、带令牌 apply-retention）。
// storage 的按来源统计合并调度器的当前状态：已发现但还没写入、或首轮就失败的来源也列出，失败原因进 lastError。
// 发现记录的发布有界：启动就绪、每轮维护（60 秒）、来源数或序列数变化、有效来源集合变化、apply-retention 与 purge-source 完成后各一次；
// 10 秒一次的采样本身不发布。发布全部合并成单飞：进行中时来的请求并进紧接着的一次。
// 预览重算或发布失败时不回滚已提交的数据改动：previewDirty（refreshError 或 publishError 非空，即刷新或发布还欠着）保持为真，每轮维护的刷新会自动重试；
// apply-retention、purge-source 的结果里带 previewSynced 与脱敏后的 previewError，让调用方知道目录里的预览还没跟上。
import { hostname } from 'node:os';
import { Scheduler } from './lib/scheduler.mjs';
import { MetricsError, openStore } from './lib/store.mjs';

const SERIES = 'metrics/series@1', MACHINE = 'coda/machine@1', KEY = 'local', NAME = '观测存储';
const MB = 1024 * 1024, DEFAULT_INTERVAL_SECONDS = 10;
const report = what => error => console.error(`观测存储：${what}：${error?.message ?? error}`);
// 给调用方看的失败摘要：只留信息本身，去掉绝对路径，至多 200 字。
const brief = (what, error) => `${what}：${String(error?.message ?? error).replace(/(?<![\w.])(?:\/[\w.@~-]+)+/g, '<路径>')}`.slice(0, 200);

let current = null;

export async function activate(coda) {
  let store = null, scheduler = null, stopped = false, ready = false, notified = false, signature = null, loop = null, pending = false;
  let refreshError = null, publishError = null;
  let machine = { id: null, name: null };
  const disposables = [];
  const own = disposable => { if (stopped) disposable.dispose(); else disposables.push(disposable); return disposable; };
  current = { stop() {
    stopped = true;
    scheduler?.stop();
    for (const disposable of disposables.splice(0)) disposable.dispose();
    try { store?.close(); } catch (error) { report('关闭时序库失败')(error); }
    store = null;
  } };

  // —— 发现记录 ——
  const item = () => ({ key: KEY, spec: store.record({ name: NAME, machineName: (machine.name ?? hostname()).slice(0, 128), activeSourceIds: scheduler.activeIds() }), status: store.status });
  const publish = () => {
    pending = true;
    return loop ??= (async () => {
      await null;
      try {
        while (pending && !stopped) {
          pending = false;
          try { await coda.replace(SERIES, [item()]); publishError = null; } catch (error) { publishError = brief('发布发现记录失败', error); report('发布发现记录失败，下一轮再试')(error); }
        }
      } finally { loop = null; }
    })();
  };
  // 来源数、序列数与当前有效来源的集合：变了就要重算预览并发布。
  const shape = () => { const { sources, series } = store.q('SELECT (SELECT COUNT(*) FROM sources) AS sources, (SELECT COUNT(*) FROM series WHERE active = 1) AS series').get(); return `${sources}/${series}/${JSON.stringify(scheduler.activeIds().sort())}`; };
  // 重算预览缓存再发布；publishStale 为假时，缓存没能更新（超预算跳过或重算失败）就不发布，免得把过期的预览当成刚清掉数据后的结果发出去。
  const refresh = (publishStale = true) => {
    if (stopped) return;
    let synced = true;
    try {
      const result = store.refreshPreviews(scheduler.activeIds());
      refreshError = result.refreshed ? null : '预览没有刷新：超出容量预算，暂停写入';
      synced = result.refreshed;
    } catch (error) { synced = false; refreshError = brief('刷新预览失败', error); report('刷新预览失败，下一轮再试')(error); }
    signature = shape();
    return synced || publishStale ? publish() : undefined;
  };
  const notify = reason => (reason === 'tick' || shape() !== signature ? refresh() : undefined);

  // —— 设置 ——
  const applySettings = settings => {
    const size = settings['metrics.maxStorageMB'];
    try { store.configure({ maxBytes: size === undefined ? undefined : size * MB, maxSeries: settings['metrics.maxSeries'] }); } catch (error) { report('容量设置无效，沿用原来的')(error); }
    // 库里还没有保留策略（首次建库）才按设置定下初始策略；已有策略时这是空操作。
    try {
      store.initRetention({ rawRetentionHours: settings['metrics.rawRetentionHours'], m1RetentionHours: settings['metrics.m1RetentionHours'], m15RetentionDays: settings['metrics.m15RetentionDays'] });
    } catch (error) { report('保留期设置无效，按默认值建库')(error); store.initRetention({}); }
    scheduler.setIntervalMs((settings['metrics.sampleIntervalSeconds'] ?? DEFAULT_INTERVAL_SECONDS) * 1000);
  };

  // —— 操作 ——
  const operation = fn => async input => {
    if (stopped || !ready) throw coda.error('unavailable', '观测存储尚未就绪或已停用', { effects: 'none' });
    try { return await fn(input ?? {}); } catch (error) {
      throw error instanceof MetricsError ? coda.error(error.code, error.message, { effects: 'none' }) : error;
    }
  };
  // 数据已改：立刻刷新预览与发现记录，免得清掉的数据还留在目录预览里；刷新或发布失败不让已经提交的操作报错，结果里如实说明。
  const changed = async result => {
    await refresh(false);
    const previewError = refreshError ?? publishError;
    return { ...result, previewSynced: previewError === null, previewError };
  };

  store = openStore({ stateDir: coda.plugin.state, now: () => Date.now() });
  scheduler = new Scheduler({ coda, store, self: () => machine.id, intervalMs: DEFAULT_INTERVAL_SECONDS * 1000, notify });
  own(coda.settings.onChange(settings => { notified = true; if (!stopped) applySettings(settings); }));
  const settings = await coda.settings.get();
  if (stopped) return;
  if (!notified) applySettings(settings);

  own(coda.handle(SERIES, 'describe', operation(input => store.describe(input))));
  own(coda.handle(SERIES, 'range', operation(input => store.range(input))));
  own(coda.handle(SERIES, 'storage', operation(() => scheduler.annotate(store.storage()))));
  own(coda.handle(SERIES, 'preview-retention', operation(input => store.previewRetention(input))));
  own(coda.handle(SERIES, 'apply-retention', operation(input => changed(store.applyRetention(input)))));
  own(coda.handle(SERIES, 'purge-source', operation(input => changed(store.purgeSource(input)))));

  // 本机的机器记录：owner 过滤用它的 ID，发现记录的机器名用它的名字。
  try {
    const local = (await coda.list(MACHINE, { scope: 'local' })).find(entry => entry?.local);
    if (local) machine = { id: local.id, name: local.spec?.name ?? null };
  } catch (error) { report('读不到本机的机器记录，暂不采样')(error); }
  if (stopped) return;
  try {
    own(await coda.watch(MACHINE, ({ type, entry }) => {
      if (stopped || entry?.local === false) return;
      const next = type === 'DELETED' ? { id: null, name: null } : { id: entry.id, name: entry.spec?.name ?? null };
      const renamed = next.name !== machine.name, moved = next.id !== machine.id;
      machine = next;
      if (moved) scheduler.reconcile();
      if (renamed) publish();
    }, { scope: 'local' }));
  } catch (error) { report('读不到本机机器记录的变化')(error); }
  if (stopped) return;

  ready = true;
  await scheduler.start();
  if (stopped) return;
  await (signature === null ? refresh() : loop);
}

export function deactivate() {
  current?.stop();
  current = null;
}

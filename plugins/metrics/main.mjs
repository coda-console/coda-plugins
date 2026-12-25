// 观测存储的插件入口（Coda 的 docs/plugins.md「插件宿主」）：常驻，随后端启动（activationEvents: onStartupFinished）。
// 打开 <状态目录>/metrics.sqlite，登记 metrics/series@1 的 6 个操作，由调度器采样本机持有的 metrics/source@1，并发布本机唯一的一条 metrics/series@1 发现记录。
// 保留期只在首次建库时取设置里的值并持久化进库，此后设置变化只热更新采样周期与容量上限，绝不改保留期（缩短要经 preview-retention 预览、带令牌 apply-retention）。
// storage 的按来源统计合并调度器的当前状态：已发现但还没写入、或首轮就失败的来源也列出，失败原因进 lastError。
// 发现记录有界发布：10 秒一次的采样本身不发布。每分钟维护都刷新预览缓存；发现记录只在启动就绪、来源数/序列数/有效来源集合变化
// （shape() 变化）、apply-retention 与 purge-source 完成后立即发布，或常规维护 tick 距上次成功发布满 5 分钟且记录内容（spec、status、labels）确有变化时发布。
// 发布全部合并成单飞：进行中时来的请求并进紧接着的一次。
// 预览重算或发布失败时不回滚已提交的数据改动：previewDirty（刷新或发布还欠着）保持为真，直到后续刷新成功并发布成功才清掉；
// 只有 apply-retention、purge-source 在刷新失败时不发布过期预览，启动、shape() 变化与常规 tick 仍按当前记录内容是否有差异决定是否发布，
// 超预算期间内容不再变时不会重复发布；两个写操作的结果里带 previewSynced 与脱敏后的 previewError，让调用方知道目录里的预览还没跟上。
import { readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isDeepStrictEqual } from 'node:util';
import { Scheduler } from './lib/scheduler.mjs';
import { MetricsError, openStore } from './lib/store.mjs';

const SERIES = 'metrics/series@1', MACHINE = 'coda/machine@1', KEY = 'local', NAME = '观测存储';
const MB = 1024 * 1024, DEFAULT_INTERVAL_SECONDS = 10;
const PREVIEW_PUBLISH_EVERY_MS = 5 * 60_000;
const report = what => error => console.error(`观测存储：${what}：${error?.message ?? error}`);
// 给调用方看的失败摘要：只留信息本身，去掉绝对路径，至多 200 字。
const brief = (what, error) => `${what}：${String(error?.message ?? error).replace(/(?<![\w.])(?:\/[\w.@~-]+)+/g, '<路径>')}`.slice(0, 200);

export async function activate(coda) {
  let store = null, scheduler = null, stopped = false, ready = false, notified = false, signature = null, loop = null, pending = false;
  let refreshError = null, publishError = null, previewDirty = false, lastPublishedAt = null, lastPublished = null;
  let machine = { id: null, name: null };
  const now = () => Date.now();
  const disposables = [];
  const own = disposable => { if (stopped) disposable.dispose(); else disposables.push(disposable); return disposable; };

  // —— 发现记录 ——
  const item = () => ({ key: KEY, spec: store.record({ name: NAME, machineName: (machine.name ?? hostname()).slice(0, 128), activeSourceIds: scheduler.activeIds() }), status: store.status });
  const view = entry => ({ spec: entry.spec ?? null, status: entry.status ?? null, labels: entry.labels ?? null });
  const unchanged = entry => lastPublished !== null && isDeepStrictEqual(view(entry), lastPublished);
  const publish = () => {
    pending = true;
    return loop ??= (async () => {
      await null;
      try {
        while (pending && !stopped) {
          pending = false;
          const entry = item();
          try {
            await coda.replace(SERIES, [entry]);
            publishError = null;
            previewDirty = refreshError !== null;
            lastPublished = view(entry);
            lastPublishedAt = now();
          } catch (error) {
            publishError = brief('发布发现记录失败', error);
            previewDirty = true;
            report('发布发现记录失败，下一轮再试')(error);
          }
        }
      } finally { loop = null; }
    })();
  };
  // 记录内容与上次成功发布的一致就不重复 replace；首次发布总要发。
  const publishIfChanged = () => { if (lastPublished === null || !unchanged(item())) return publish(); };
  // 来源数、序列数与当前有效来源的集合：变了就要重算预览并发布。
  const shape = () => { const { sources, series } = store.q('SELECT (SELECT COUNT(*) FROM sources) AS sources, (SELECT COUNT(*) FROM series WHERE active = 1) AS series').get(); return `${sources}/${series}/${JSON.stringify(scheduler.activeIds().sort())}`; };
  // 重算预览缓存；刷新失败或跳过时记下 previewDirty，留给后续刷新与发布重试。
  const refreshPreviews = () => {
    if (stopped) return false;
    let synced = true;
    try {
      const result = store.refreshPreviews(scheduler.activeIds());
      refreshError = result.refreshed ? null : '预览没有刷新：超出容量预算，暂停写入';
      synced = result.refreshed;
    } catch (error) {
      synced = false;
      refreshError = brief('刷新预览失败', error);
      report('刷新预览失败，下一轮再试')(error);
    }
    if (!synced) previewDirty = true;
    signature = shape();
    return synced;
  };
  const refreshAndPublish = () => {
    const synced = refreshPreviews();
    if (stopped) return;
    return (synced ? publish : publishIfChanged)();
  };
  // 常规维护 tick：预览缓存每分钟都刷新；只有 shape 变化、刷新/发布还欠着（previewDirty），或满 5 分钟且记录内容确有变化时才发布。
  // 刷新跳过或抛错时仍按当前记录内容比较，状态与来源集合变化照常发布，但内容没变就不重复 replace。
  const tick = () => {
    if (stopped) return;
    const shapeChanged = shape() !== signature;
    const synced = refreshPreviews();
    if (shapeChanged) return synced ? publish() : publishIfChanged();
    if (previewDirty) return publishIfChanged();
    if (lastPublishedAt !== null && now() - lastPublishedAt >= PREVIEW_PUBLISH_EVERY_MS && !unchanged(item())) publish();
  };
  const notify = reason => reason === 'tick' ? tick() : shape() !== signature ? refreshAndPublish() : undefined;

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
    if (refreshPreviews()) await publish();
    const previewError = refreshError ?? publishError;
    return { ...result, previewSynced: previewError === null, previewError };
  };

  store = openStore({ stateDir: coda.plugin.state, now });
  // 停下或激活失败时收尾：先停调度器、撤登记，最后关库。
  coda.onDispose(() => {
    stopped = true;
    scheduler?.stop();
    for (const disposable of disposables.splice(0)) disposable.dispose();
    try { store.close(); } catch (error) { report('关闭时序库失败')(error); }
    store = null;
  });
  // 宿主打开带 main 的插件视图时，只认模块经 coda.views.register 登记过的处理者，没登记就拒绝（view_failed）。
  // 页面只走 window.coda，不靠处理者下发 message 或 collection，所以 open 是空的；在任何等待之前登记，库与采样没就绪时页面也能打开。
  for (const { id } of JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).contributes.views) own(coda.views.register(id, { open() {} }));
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
  await (signature === null ? refreshAndPublish() : loop);
}

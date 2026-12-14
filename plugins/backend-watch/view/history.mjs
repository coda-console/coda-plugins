const SERIES = 'metrics/series@1';
const WEEK = 7 * 86400000;
export const historyMeasures = [
  ['loop.max', '主线程最长延迟'], ['session.p95', '会话打开 P95'], ['http.p95', '请求 P95'],
  ['cpu', '进程 CPU'], ['rss', '常驻内存'], ['gc.ms', '垃圾回收'],
  ['probe.ms', '独立探测耗时'], ['probe.failed', '巡检异常（1 为异常）']
];

// History lives in metrics on the observer. Never guess a global series ID or mix an identically named
// series from another source. Only fetch the selected deployment and measurement, on demand.
export async function history(coda, machine, sourceId, period, metric) {
  const options = { machine };
  const [storage] = await coda.list(SERIES, { scope: 'local' }, options);
  if (!storage || !sourceId) throw new Error('missing_source');
  const query = (operation, args) => coda.query({ kind: SERIES, id: storage.id }, operation, args, options);
  const { series } = await query('describe', { sourceId });
  const selected = series.find(s => s.sourceId === sourceId && s.sourceSeriesId === metric);
  if (!selected) return null;
  // Gauge observations are timestamped at the end of the window. A boundary shared with the previous
  // release belongs to the previous release. Skip roll-up buckets that would mix the two.
  const to = period.to + 1, from = Math.max(period.from + 1, to - WEEK);
  const result = await query('range', { seriesIds: [selected.seriesId], from, to, maxPoints: 1000 });
  const item = result.series.find(s => s.seriesId === selected.seriesId);
  if (!item) return null;
  const count = Math.min(20, Math.ceil((to - from) / Math.max(item.stepMs || 0, 60000)));
  const span = (to - from) / count;
  const bins = Array.from({ length: count }, (_, i) => ({ at: from + i * span, peak: null, samples: 0 }));
  for (const point of item.points) {
    if (point.at < from || point.at >= to || !Number.isFinite(point.max) || !point.count) continue;
    if (item.resolution !== 'raw' && point.at + item.stepMs > to) continue;
    const b = bins[Math.floor((point.at - from) / span)];
    b.peak = Math.max(b.peak ?? 0, point.max);
    b.samples += point.count;
  }
  return { from, to, bins, unit: item.unit, resolution: item.resolution };
}

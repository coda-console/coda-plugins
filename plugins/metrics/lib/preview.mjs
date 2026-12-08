// 发现记录携带的有界微曲线预览：每个对象至多 2 条首选指标（overview 优先），每条至多最近 24 个等距桶，缺口为 null，
// 数值保留 4 位有效数字。整份序列化后的 UTF-8 字节不超过 maxBytes（默认 2048）：
// 放不下就依次裁次要指标、缩点数（12、6）、只留引用不带曲线，仍放不下就从末尾略去对象并记下略去数。
export const PREVIEW_MAX_BYTES = 2048;
export const PREVIEW_POINTS = 24;
export const PREVIEW_SERIES_PER_OBJECT = 2;

const LEVELS = [['full', 2, 24], ['secondary_trimmed', 1, 24], ['points_reduced', 1, 12], ['points_reduced', 1, 6]];

export const compactValue = value => (value === null || !Number.isFinite(value) ? null : Number(value.toPrecision(4)) + 0);

export const previewBytes = previews => Buffer.byteLength(JSON.stringify(previews), 'utf8');

const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function item(objectId, series, points) {
  const head = { objectId, sourceId: series.sourceId, seriesId: series.seriesId, name: series.name, unit: series.unit };
  if (!points) return head;
  const n = Math.min(points, series.values.length);
  return { ...head, start: series.start + (series.values.length - n) * series.stepMs, stepMs: series.stepMs, values: series.values.slice(-n).map(compactValue) };
}

// objects：[{ objectId, series: [{ sourceId, seriesId, name, unit, overview, start, stepMs, values }] }]，values 是从 start 起的等距桶。
export function buildPreviews(objects, { maxBytes = PREVIEW_MAX_BYTES } = {}) {
  const picked = objects
    .map(({ objectId, series }) => ({ objectId, series: [...series].sort((a, b) => Number(b.overview) - Number(a.overview) || order(a.seriesId, b.seriesId)).slice(0, PREVIEW_SERIES_PER_OBJECT) }))
    .filter(object => object.series.length)
    .sort((a, b) => order(a.objectId, b.objectId));
  for (const [level, perObject, points] of LEVELS) {
    const previews = { level, items: picked.flatMap(object => object.series.slice(0, perObject).map(series => item(object.objectId, series, points))), omittedObjects: 0 };
    if (previewBytes(previews) <= maxBytes) return previews;
  }
  const references = picked.map(object => item(object.objectId, object.series[0], 0));
  let kept = references.length, previews;
  do previews = { level: 'reference_only', items: references.slice(0, kept), omittedObjects: references.length - kept };
  while (previewBytes(previews) > maxBytes && kept-- > 0);
  return previews;
}

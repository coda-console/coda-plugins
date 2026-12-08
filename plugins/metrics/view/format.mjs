// 「观测存储」页面的纯格式化：字节、数量、时刻、保留期、可查区间与固定截止的清理范围。不碰 DOM，也不读时钟（现在由调用方传入）。
const pad = n => String(n).padStart(2, '0');
const HOUR = 3_600_000, DAY = 24 * HOUR;

export const bytes = n => {
  if (!Number.isFinite(n)) return '—';
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024, i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${value.toFixed(value >= 100 ? 0 : 1)} ${units[i]}`;
};
export const count = n => (Number.isFinite(n) ? n.toLocaleString('en-US') : '—');
export const when = at => {
  if (!Number.isFinite(at)) return '—';
  const d = new Date(at);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
};
export const span = ms => {
  if (ms >= DAY) return `${+(ms / DAY).toFixed(1)} 天`;
  if (ms >= HOUR) return `${+(ms / HOUR).toFixed(1)} 小时`;
  return `${Math.max(1, Math.round(ms / 60_000))} 分钟`;
};
export const hoursText = hours => (hours >= 48 && hours % 24 === 0 ? `${hours / 24} 天` : `${hours} 小时`);
export const range = (earliestAt, latestAt) => (Number.isFinite(earliestAt) && Number.isFinite(latestAt) ? `${when(earliestAt)} – ${when(latestAt)}` : '暂无数据');
export const signed = (before, after) => `${bytes(before)} → ${bytes(after)}`;
export const percent = (used, max) => (max > 0 ? Math.min(100, Math.round((used / max) * 100)) : 0);

// 清理范围：截止时刻在点下去的那一刻算成固定的 beforeAt 再发送，重发同一个值幂等。
export const PURGE_OPTIONS = [
  { id: '7d', label: '清理 7 天前', ms: 7 * DAY },
  { id: '24h', label: '清理 24 小时前', ms: DAY },
  { id: 'all', label: '清空全部历史', ms: 0 },
];
export const beforeAt = (option, now) => now - option.ms;

export const sourcePoints = source => source.rawPoints + source.m1Buckets + source.m15Buckets;
export const message = error => error?.message ?? String(error);

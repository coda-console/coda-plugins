// 时间窗均为 [from, to)，时钟由调用方提供。自然周期以查看设备的当地日历为准。
export const HOUR_MS = 3_600_000;
export const RANGES = ['6h', '24h', 'today', 'yesterday', '7d', 'week', '30d', 'month'];
export const relative = range => ({ kind: 'relative', range });
const absolute = (from, to, unit) => ({ kind: 'absolute', from, to, unit });

export function midnight(at, offset = 0) {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset).getTime();
}

function monthStart(at, offset = 0) {
  const d = new Date(at);
  return new Date(d.getFullYear(), d.getMonth() + offset, 1).getTime();
}

export function rangeWindow(range, now) {
  const to = now + 1;
  switch (range) {
    case '6h': return { from: now - 6 * HOUR_MS, to };
    case '24h': return { from: now - 24 * HOUR_MS, to };
    case 'today': return { from: midnight(now), to };
    case 'yesterday': return { from: midnight(now, -1), to: midnight(now) };
    case 'week': return { from: midnight(now, -((new Date(now).getDay() + 6) % 7)), to };
    case 'month': return { from: monthStart(now), to };
    case '7d': return { from: midnight(now, -6), to };
    case '30d': return { from: midnight(now, -29), to };
  }
}

export const resolveWindow = (selection, now) => selection.kind === 'relative' ? rangeWindow(selection.range, now) : selection;

export function canShiftForward(selection, now) {
  return selection.kind === 'relative' ? selection.range === 'yesterday' : selection.to < now;
}

export function shiftWindow(selection, dir, now) {
  if (dir > 0 && !canShiftForward(selection, now)) return selection;
  const { from, to } = resolveWindow(selection, now);
  const unit = selection.unit ?? ({ today: 'day', yesterday: 'day', '6h': 'hour', '24h': 'hour' }[selection.range] ?? selection.range);
  if (unit === 'hour' || unit === 'custom') {
    const span = to - from, end = Math.min(now + 1, to + dir * span);
    if (unit === 'hour' && end === now + 1) return relative(span === 6 * HOUR_MS + 1 ? '6h' : '24h');
    return absolute(end - span, end, unit);
  }

  // 上一周期取完整日历区间，不沿用今天、本周或本月已过去的时长。
  const step = unit === 'month' ? monthStart : (at, n) => midnight(at, n * ({ day: 1, week: 7, '7d': 7, '30d': 30 })[unit]);
  const start = step(from, dir), current = unit === 'day' ? 'today' : unit;
  if (start >= rangeWindow(current, now).from) return relative(current);
  if (unit === 'day' && start === midnight(now, -1)) return relative('yesterday');
  return absolute(start, step(start, 1), unit);
}

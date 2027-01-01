// 时间窗均为 [from, to)，时钟由调用方提供。自然周期以查看设备的当地日历为准。
export const HOUR_MS = 3_600_000;
export const SLOT_MS = 1_800_000;   // 曲线的时间桶：半小时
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

// 近 6 小时、近 24 小时从不早于 6（24）小时前的第一个半小时起：桶和记录里的半小时槽重合，不算更早的用量，最后一个桶止于此刻。
const alignedStart = (now, hours) => Math.ceil((now - hours * HOUR_MS) / SLOT_MS) * SLOT_MS;

export function rangeWindow(range, now) {
  const to = now + 1;
  switch (range) {
    case '6h': return { from: alignedStart(now, 6), to };
    case '24h': return { from: alignedStart(now, 24), to };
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
  if (unit === 'hour') {
    // 整 6 或 24 小时一格，格子首尾相接；往后翻到不早于相对范围起点的那格，就是相对范围本身。
    const range = selection.range ?? (to - from === 6 * HOUR_MS ? '6h' : '24h'), span = (range === '6h' ? 6 : 24) * HOUR_MS, start = from + dir * span;
    return dir > 0 && start >= alignedStart(now, span / HOUR_MS) ? relative(range) : absolute(start, start + span, unit);
  }
  if (unit === 'custom') {
    const span = to - from, end = Math.min(now + 1, to + dir * span);
    return absolute(end - span, end, unit);
  }

  // 上一周期取完整日历区间，不沿用今天、本周或本月已过去的时长。
  const step = unit === 'month' ? monthStart : (at, n) => midnight(at, n * ({ day: 1, week: 7, '7d': 7, '30d': 30 })[unit]);
  const start = step(from, dir), current = unit === 'day' ? 'today' : unit;
  if (start >= rangeWindow(current, now).from) return relative(current);
  if (unit === 'day' && start === midnight(now, -1)) return relative('yesterday');
  return absolute(start, step(start, 1), unit);
}

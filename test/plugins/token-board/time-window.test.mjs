import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOUR_MS as hour, RANGES, canShiftForward, relative, resolveWindow, shiftWindow } from '../../../plugins/token-board/lib/time-window.mjs';
import { rangeWindow, trendBuckets } from '../../../plugins/token-board/lib/usage.mjs';

process.env.TZ = 'America/New_York';
const at = (month, day, h = 0) => new Date(2026, month - 1, day, h).getTime();
const now = at(3, 11, 14);

test('八个相对范围按本地日历和实际小时取左闭右开区间，向右到最新即止', () => {
  const starts = { '6h': now - 6 * hour, '24h': now - 24 * hour, today: at(3, 11), yesterday: at(3, 10),
    '7d': at(3, 5), week: at(3, 9), '30d': at(2, 10), month: at(3, 1) };
  assert.deepEqual(RANGES, Object.keys(starts));
  for (const range of RANGES) {
    const selection = relative(range);
    assert.deepEqual(rangeWindow(range, now), { from: starts[range], to: range === 'yesterday' ? at(3, 11) : now + 1 });
    assert.equal(canShiftForward(selection, now), range === 'yesterday');
    const past = shiftWindow(selection, -1, now);
    assert.equal(resolveWindow(past, now).to, starts[range]);
    assert.equal(canShiftForward(past, now), true);
    assert.deepEqual(shiftWindow(past, 1, now), selection);
  }
  assert.equal(rangeWindow('week', at(3, 15)).from, at(3, 9));
  for (const [unit, from] of [['week', at(3, 2)], ['7d', at(2, 26)], ['30d', at(1, 11)]]) {
    assert.deepEqual(shiftWindow(relative(unit), -1, now), { kind: 'absolute', unit, from, to: starts[unit] });
  }
});

test('近 6 小时、近 24 小时从半小时整点起、最后一桶止于此刻；前后翻的各格首尾相接、都是整 6 或 24 小时，翻回来就是原来的相对范围', () => {
  const minute = 60_000, now = at(3, 11, 14) + 17 * minute;
  for (const [range, hours] of [['6h', 6], ['24h', 24]]) {
    const { from, to } = rangeWindow(range, now), { starts } = trendBuckets({ granularity: 'slot' }, from, to);
    assert.equal(from, at(3, 11, 14) - hours * hour);
    assert.equal(starts.length, hours * 2 + 1);
    assert.equal(starts.at(-1), at(3, 11, 14), '最后一桶 14:00 起，止于 14:17');
    const past = shiftWindow(relative(range), -1, now), older = shiftWindow(past, -1, now);
    assert.deepEqual([past.to, past.to - past.from, older.to, older.to - older.from], [from, hours * hour, past.from, hours * hour]);
    assert.deepEqual(shiftWindow(shiftWindow(older, 1, now), 1, now), relative(range));
  }
});

test('前后翻月取完整自然月，含闰年、跨年', () => {
  for (const [year, month, days] of [[2026, 2, 28], [2024, 2, 29], [2026, 4, 30], [2026, 12, 31]]) {
    const at = new Date(year, month, 15).getTime();
    const past = shiftWindow(relative('month'), -1, at);
    assert.equal(new Date(past.from).getDate(), 1);
    assert.equal(past.to - past.from, days * 24 * hour);
    assert.deepEqual(shiftWindow(past, 1, at), relative('month'));
  }
});

test('夏令时切换日按日历翻窗和分桶，绝对范围不随时钟漂移', () => {
  for (const [month, day, hours] of [[3, 8, 23], [11, 1, 25]]) {
    const now = at(month, day + 2, 12);
    const past = shiftWindow(relative('yesterday'), -1, now);
    assert.equal(past.to - past.from, hours * hour);
    assert.equal(past.from, at(month, day));
    assert.equal(resolveWindow(past, now + hour).to, past.to);
    assert.deepEqual(shiftWindow(past, 1, now), relative('yesterday'));
    assert.deepEqual(trendBuckets({ granularity: 'day' }, past.from, now).starts, [past.from, past.to, at(month, day + 2)]);
  }
});

test('自定义按实际跨度步进，到最新保留固定窗口；单桶索引始终为零', () => {
  const w = { kind: 'absolute', unit: 'custom', from: now - 4 * hour, to: now - hour };
  const prev = shiftWindow(w, -1, now);
  assert.equal(prev.to, w.from);
  assert.deepEqual(shiftWindow(prev, 1, now), w);
  const latest = shiftWindow(w, 1, now);
  assert.deepEqual(latest, { ...w, from: now + 1 - 3 * hour, to: now + 1 });
  for (const to of [now, now + 1]) assert.equal(canShiftForward({ ...w, to }, now), false);
  for (const granularity of ['day', 'slot']) {
    const { starts, indexOf } = trendBuckets({ granularity }, now, now + 1);
    assert.deepEqual(starts, [now]);
    assert.deepEqual([now - hour, now, now + hour].map(indexOf), [0, 0, 0]);
  }
});

import { MINUTE } from './monitor.mjs';

// A stable series per measurement, across restarts and upgrades. Replaying a recent point with the same
// observedAt lets the store reconcile two independent clocks without counting the same interval twice.
export function sample(state, now) {
  const samples = [];
  if (!state.at || now - state.at > 90000) return { samples };
  const add = (at, id, name, unit, value, group, overview = false, window) => {
    if (!Number.isFinite(value)) return;
    samples.push({ seriesId: id, name, unit, value, observedAt: at, group, overview, quality: 'ok',
      ...window ? { kind: 'delta', bucketStartMs: window.from, bucketEndMs: window.to } : { kind: 'gauge' } });
  };
  for (const p of state.probes.slice(-2)) {
    // A failed probe says nothing on its own about which end broke.
    add(p.at, 'probe.failed', '巡检异常', '', +!['steady', 'startup'].includes(p.status), '独立探测');
    add(p.at, 'probe.ms', '探活耗时', 'ms', p.elapsed, '独立探测');
    if (p.status === 'steady' || p.status === 'missing')
      add(p.at, 'probe.missing', '分钟指标缺失', '', +(p.status === 'missing'), '独立探测');
  }
  for (const r of state.minutes.slice(-10)) {
    if (now - r.to > 11 * MINUTE) continue;
    const point = (id, name, unit, value, group, overview) => add(r.to, id, name, unit, value, group, overview);
    const count = (id, name, value, group) => add(r.to, id, name, '次', value, group, false, r);
    point('startup', '启动期', '', +r.startup, '主线程');
    point('loop.p99', '事件循环 P99', 'ms', r.loopP99Ms, '主线程');
    point('loop.max', '事件循环最长延迟', 'ms', r.loopMaxMs, '主线程', true);
    count('stalls', '秒级停顿', r.stallCount, '主线程');
    point('stall.max', '最长秒级停顿', 'ms', r.longestMs, '主线程');
    point('cpu', '后端进程 CPU', '%', r.cpuPct, '资源');
    point('rss', '常驻内存', 'MB', r.rssMB, '资源');
    point('heap', '堆已用', 'MB', r.heapMB, '资源');
    point('gc.ms', '垃圾回收总时长', 'ms', r.gcMs, '资源');
    count('gc.count', '垃圾回收', r.gcCount, '资源');
    count('http.requests', '请求', r.http.requests, '请求');
    count('http.rejected', '请求 4xx', r.http.rejected, '请求');
    count('http.failed', '请求 5xx', r.http.failed, '请求');
    count('http.disconnected', '响应前断开', r.http.disconnected, '请求');
    point('http.p95', '请求 P95', 'ms', r.http.p95Ms, '请求');
    const reported = r.sessions.opened + r.sessions.failed + r.sessions.interrupted;
    count('session.reported', '当期会话上报', reported, '会话');
    if (reported) {
      count('session.opened', '打开成功', r.sessions.opened, '会话');
      count('session.failed', '打开失败', r.sessions.failed, '会话');
      count('session.interrupted', '打开中断', r.sessions.interrupted, '会话');
    }
    count('session.delayed', '积压或时钟偏差', r.sessions.delayed, '会话');
    point('session.p95', '会话打开 P95', 'ms', r.sessions.p95Ms, '会话', true);
  }
  return { samples };
}

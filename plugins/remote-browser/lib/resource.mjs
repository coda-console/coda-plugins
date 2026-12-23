export const RESOURCE = 'coda/resource@1', KEY = 'remote-browser';

const span = ms => { const minutes = Math.max(1, Math.round(ms / 60_000)); return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时`; };

export function resourceSpec(status, problem, now = Date.now()) {
  const value = status.state === 'used' ? `${status.name.slice(0, 40)}正在使用 · ${span(now - status.since)}`
    : status.state === 'detached' ? `已断开 · ${span(status.closesAt - now)}后关闭` : '空闲';
  return { type: KEY, title: '远程浏览器', resources: [{ values: [{ value }], ...(problem ? { error: problem.slice(0, 80) } : {}), buttons: [{ label: '连接', view: 'browser' }] }] };
}

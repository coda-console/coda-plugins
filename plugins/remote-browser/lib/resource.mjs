export const RESOURCE = 'coda/resource@1', KEY = 'remote-browser', BROWSER = 'remote-browser/browser@1';

const span = ms => { const minutes = Math.max(1, Math.round(ms / 60_000)); return minutes < 60 ? `${minutes} 分钟` : `${Math.floor(minutes / 60)} 小时`; };

// 读数不能恰好一个：资源页会把「一个资源、一个读数」当成机器负载，不放进「设施」。
export function resourceSpec(status, problem, now = Date.now()) {
  const values = status.state === 'used' ? [{ label: '正在使用', value: status.name.slice(0, 40) }, { label: '已连接', value: span(now - status.since) }]
    : status.state === 'detached' ? [{ label: '状态', value: '已断开' }, { label: '自动关闭', value: `${span(status.closesAt - now)}后` }] : [];
  return { type: KEY, title: '远程浏览器', resources: [{ name: '远程浏览器', values, ...(problem ? { error: problem.slice(0, 80) } : {}), buttons: [{ label: '连接', view: 'browser' }] }] };
}

export const reasons = {
  observer: '探测机采样异常', connection: '跨机连接不可用', backend_timeout: '目标机本地读取后端超时',
  timeout: '跨机请求超时，原因未知', unavailable: '目标机诊断不可用', unknown: '探活失败，原因未知',
  missing: '分钟指标缺失', denied: '探测未授权或来源已关闭', clock: '两端时钟偏差过大',
  slow: '单次停顿超过 2 秒', repeated: '5 分钟内至少 3 次秒级停顿'
};

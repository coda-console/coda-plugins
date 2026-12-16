// 引擎托管与磁盘预算共用的时钟；测试换成假时钟。定时器 unref，不拖住插件宿主退出。
export const realClock = {
  now: () => Date.now(),
  setTimeout(fn, ms) {
    const timer = setTimeout(fn, ms);
    timer.unref();
    return timer;
  },
  clearTimeout: timer => clearTimeout(timer),
};

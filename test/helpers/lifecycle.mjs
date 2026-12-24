// 测试里代插件宿主走生命周期：按 `coda.onDispose` 的约定执行清理（后登记的先执行、逐个等待、一个抛错记下其余照做、
// 清理开始后登记的立刻执行），激活失败与正常停下都执行。
export function disposals() {
  const waiting = [];
  let started = false;
  const run = async fn => { try { await fn(); } catch (error) { console.error('清理失败：', error); } };
  return {
    onDispose(fn) {
      if (typeof fn !== 'function') throw new TypeError('onDispose 要传函数');
      if (started) void run(fn); else waiting.push(fn);
    },
    async dispose() {
      started = true;
      while (waiting.length) await run(waiting.pop());
    },
  };
}

// 激活一次：给 `coda` 换上这一次的清理登记。激活失败时执行清理再抛出；`stop()` 是正常停下：先 `deactivate`（有的话），再执行清理。
export async function load(module, coda, ...options) {
  const { onDispose, dispose } = disposals();
  coda.onDispose = onDispose;
  try { await module.activate(coda, ...options); }
  catch (error) { await dispose(); throw error; }
  return { async stop() { await module.deactivate?.(); await dispose(); } };
}

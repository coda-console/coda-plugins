// 模型路由（逻辑模型组 → 全空间物理模型服务）：本机的三个逻辑模型服务、无中心的策略同步与纯透传路由器，见 README。
import { ModelRouter } from './lib/plugin.mjs';
import { runAll } from './lib/teardown.mjs';

let running = null, manage = null;

export async function activate(coda, options) {
  await deactivate();
  manage = coda.views.register('manage', { open() {} });
  const router = new ModelRouter(coda, options);
  running = router;
  try { await router.start(); } catch (error) {
    await deactivate().catch(failure => console.error(`model-router：启动失败后的回收出错：${failure?.message ?? failure}`));
    throw error;
  }
}

export async function deactivate() {
  const view = manage, router = running;
  manage = running = null;
  await runAll([() => view?.dispose(), () => router?.stop()]);
}

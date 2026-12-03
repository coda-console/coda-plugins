// 模型路由（逻辑模型组 → 全空间物理模型服务）：本机的三个逻辑模型服务、无中心的策略同步与纯透传路由器，见 README。
import { ModelRouter } from './lib/plugin.mjs';

let running = null, manage = null;

export async function activate(coda, options) {
  await deactivate();
  manage = coda.views.register('manage', { open() {} });
  const router = new ModelRouter(coda, options);
  running = router;
  try { await router.start(); } catch (error) { running = null; manage?.dispose(); manage = null; throw error; }
}

export async function deactivate() {
  manage?.dispose();
  manage = null;
  const router = running;
  running = null;
  await router?.stop();
}

// 环境管理插件：本机环境正本 coda/work-environment@2 与锚点 coda/environment-manager@1 的唯一实现者（宿主只认 npm 包 @coda-console/environments）。
// 启动时按固定 key `local` 幂等建立锚点（每台持有机一条），再挂上集合与读写操作（lib/environments.mjs）；
// 草稿正文在插件状态目录（lib/store.mjs）。bind、configure、retire、admit 在下一块。
import { createEnvironments, ENVIRONMENT, MANAGER } from './lib/environments.mjs';
import { openStore } from './lib/store.mjs';

const handles = [];

export async function activate(coda) {
  const anchor = await coda.put({ kind: MANAGER, key: 'local' }, { spec: {} });
  const { anchor: collection, environment } = createEnvironments(coda, { store: openStore(coda.plugin.state), holder: anchor.location });
  for (const [operation, handler] of Object.entries(collection)) handles.push(coda.handle(MANAGER, operation, handler));
  for (const [operation, handler] of Object.entries(environment)) handles.push(coda.handle(ENVIRONMENT, operation, handler));
}

export function deactivate() {
  for (const handle of handles.splice(0)) handle.dispose();
}

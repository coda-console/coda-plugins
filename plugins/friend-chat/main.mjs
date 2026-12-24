// 好友对话：与已绑定个人身份的好友收发 coda/accord@1 签名的消息，实现 coda/session@1（见 lib/service.mjs）；
// 无群主群的同步引擎（lib/group-engine.mjs）与私聊服务同启同停，群会话由私聊服务统一投影。
// 群管理页（view/）的动作（lib/group-view-bridge.mjs）既登记为 coda.self.handle，也经页面消息 `{ type, rid, ... }` 调用，回 `{ type: 'reply', rid, ok, value | error }`。
import { createGroupViewBridge } from './lib/group-view-bridge.mjs';
import { startGroupEngine } from './lib/group-engine.mjs';
import { startService } from './lib/service.mjs';
import { runAll } from './lib/teardown.mjs';

let engine = null, service = null;
const handles = [];

export async function activate(coda) {
  engine = await startGroupEngine(coda);
  try { service = await startService(coda, { groups: engine }); } catch (e) {
    await engine.stop().catch(error => console.error('[friend-chat] 启动失败后停群引擎出错：', error?.message ?? error));
    engine = null;
    throw e;
  }
  const actions = createGroupViewBridge(coda, engine);
  for (const [name, action] of Object.entries(actions)) handles.push(coda.self.handle(name, input => action(input ?? {})));
  handles.push(coda.views.register('groups', {
    open(view) {
      view.onMessage(async message => {
        const name = message?.type;
        if (!Object.hasOwn(actions, name) || typeof message.rid !== 'string') return;
        try { view.postMessage({ type: 'reply', rid: message.rid, ok: true, value: await actions[name](message, { fromView: true }) }); }
        catch (e) { view.postMessage({ type: 'reply', rid: message.rid, ok: false, error: String(e?.message ?? e), effects: e?.effects, ...(typeof e?.code === 'string' ? { code: e.code } : {}) }); }
      });
    },
  }));
}

export async function deactivate() {
  await runAll([
    ...handles.splice(0).map(handle => () => handle?.dispose?.()),
    () => service?.stop(),
    () => engine?.stop(),
    () => { service = engine = null; },
  ]);
}

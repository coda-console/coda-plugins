import { h } from './dom.mjs';

// 客户端还没有原生接收端或可信的本地能力、好友轮次提示。接入后，同一访问代次返回同一份快照，
// 换空间、换根、关轮或来源失效即作废，切回也不复用。不能从页面参数或通道状态推断。
export const packagedNavigation = { current: () => null };

export function packagedEntry(coda, detail, friend, active, redraw) {
  const providerRoot = friend.rootAuthor;
  const snapshot = friend.identityKind === 'person' && !friend.heldOnly && packagedNavigation.current(providerRoot);
  if (snapshot?.supported !== true || snapshot.unrestrictedOwner !== true || !snapshot.activeRoundId
    || snapshot.providerRoot !== providerRoot || !snapshot.selfRoot || typeof coda.open !== 'function'
    || !friend.connections.some(c => c.selfAuthor === snapshot.selfRoot && c.status === 'bound' && !c.conflict)) {
    detail.packaged = null;
    return null;
  }

  if (detail.packaged?.snapshot !== snapshot) detail.packaged = { snapshot };
  const entry = detail.packaged;
  const current = () => active() && detail.packaged === entry && packagedNavigation.current(providerRoot) === snapshot;
  async function open(event) {
    if (document.visibilityState !== 'visible' || !event.currentTarget.isConnected || entry.busy || !current()) return;
    entry.busy = true;
    entry.failed = false;
    redraw();
    try { await coda.open({ view: 'friends', args: { packagedAccess: { providerRoot } } }); }
    catch { entry.failed = true; }
    entry.busy = false;
    if (current()) redraw();
  }

  return h('div', { class: 'line' },
    h('button', { class: 'btn small', type: 'button', 'data-focus-id': `packaged:${providerRoot}`, disabled: entry.busy, onclick: open }, '封装助手'),
    entry.failed ? h('span', { class: 'error', role: 'alert' }, '未能打开封装助手，请重试。')
      : h('span', { class: 'g-sub' }, '在 Mac 上确认好友后再查找，不计入资源数。'));
}

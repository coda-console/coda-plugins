import { isAuthor } from 'coda-view://lib/v1/accord.js';
import { h } from './dom.mjs';

// 整份通知只属于当前文档。重新登记或换证后三个字段可能都没变，仍给每位好友新的快照。
export function packagedHints(value) {
  const hints = new Map();
  if (!Array.isArray(value)) return hints;
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 3) return new Map();
    const { selfRoot, providerRoot, activeRoundId } = item;
    if (!isAuthor(selfRoot) || !isAuthor(providerRoot) || selfRoot === providerRoot || selfRoot !== value[0].selfRoot
      || typeof activeRoundId !== 'string' || !/^[0-9a-f]{32}$/.test(activeRoundId) || hints.has(providerRoot)) return new Map();
    hints.set(providerRoot, { selfRoot, activeRoundId });
  }
  return hints;
}

export function packagedEntry(coda, detail, friend, hints, active, redraw) {
  const providerRoot = friend.rootAuthor;
  const snapshot = friend.identityKind === 'person' && !friend.heldOnly && hints.get(providerRoot);
  if (!snapshot || typeof coda.open !== 'function'
    || !friend.connections.some(c => c.selfAuthor === snapshot.selfRoot && c.status === 'bound' && !c.conflict)) {
    detail.packaged = null;
    return null;
  }

  if (detail.packaged?.snapshot !== snapshot) detail.packaged = { snapshot };
  if (detail.dir !== 'in') return null;
  const entry = detail.packaged;
  const current = () => active() && detail.packaged === entry;
  async function open(event) {
    if (!event.isTrusted || document.visibilityState !== 'visible' || !event.currentTarget.isConnected || entry.busy || !current()) return;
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

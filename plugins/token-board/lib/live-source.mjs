// 实时榜单的一份来源和它在流里的帧：`{ own, author, sourceId, body, running }`，`body` 就是 coda/token-today 的记录体，`running` 是 `{ 型号名: 几个在跑 }`。
// 来源是不可变的：变了给新的，没变的槽沿用同一个对象，所以比一比引用就知道该发哪几个槽。模块与页面都加载它。
import { aliasModelName } from './price-core.mjs';
import { SOURCE_ID, counter, readTodayRecord, validName } from './usage.mjs';

export const sourceKey = ({ author, sourceId }) => JSON.stringify([author, sourceId]);
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const shapeOf = ({ body: { slots, ...rest } }) => JSON.stringify(rest);

/** 新算出的来源里，和上一份内容一样的槽换成上一份的对象；整个没变就给上一份。 */
export function settle(before, next) {
  if (!before || sourceKey(before) !== sourceKey(next)) return next;
  const slots = {}, old = before.body.slots;
  let changed = !same(before.running, next.running) || shapeOf(before) !== shapeOf(next) || Object.keys(old).length !== Object.keys(next.body.slots).length;
  for (const [at, slot] of Object.entries(next.body.slots)) {
    slots[at] = Object.hasOwn(old, at) && (slot === old[at] || same(slot, old[at])) ? old[at] : slot;
    changed ||= slots[at] !== old[at];
  }
  return changed ? { ...next, body: { ...next.body, slots } } : before;
}

/** 已经发过 `sent`（没发过是 undefined），现在是 `source`（没了是 undefined）：要发的帧，不用发是 null。窗口或槽宽变了整份重发，否则只发变了的槽，没了的槽写 null。 */
export function frameOf(sent, source) {
  if (sent === source) return null;
  if (!source) return { type: 'gone', author: sent.author, sourceId: sent.sourceId };
  const { own, author, sourceId, body, running } = source;
  if (!sent || shapeOf(sent) !== shapeOf(source)) return { type: 'source', own, author, sourceId, body, running };
  const slots = {};
  for (const at of new Set([...Object.keys(sent.body.slots), ...Object.keys(body.slots)])) if (sent.body.slots[at] !== body.slots[at]) slots[at] = body.slots[at] ?? null;
  return { type: 'source', own, author, sourceId, slots, running };
}

/** 收到一帧 `source`：在手里的 `before` 上换掉帧里的槽，或整份换掉。只有槽、手里却没有整份的是坏流，抛错。 */
export function applyFrame(before, { own, author, sourceId, body, slots, running }) {
  if (body) return { own, author, sourceId, body, running };
  if (!before) throw new Error('实时榜单的流缺了整份');
  const next = { ...before.body.slots };
  for (const [at, slot] of Object.entries(slots)) if (slot === null) delete next[at]; else next[at] = slot;
  return { own, author, sourceId, body: { ...before.body, slots: next }, running };
}

/**
 * 好友发来的一帧 `source` 不可信：作者只认通道的，不看帧里写的；记录体照他签名发布的那条一样校验，只留认得的字段；型号名与个数照读记录的规则夹住。
 * 接到手里的 `before` 上，不合格或合起来超过 `maxBytes` 就抛错。
 */
export function friendSource(before, frame, { author, maxBytes }) {
  if (typeof frame.sourceId !== 'string' || !SOURCE_ID.test(frame.sourceId) || !(plain(frame.body) || plain(frame.slots))) throw new Error('好友的实时榜单不合格式');
  const running = {};
  for (const [name, n] of Object.entries(plain(frame.running) ? frame.running : {})) if (validName(name) && counter(n)) running[aliasModelName(name)] = counter(n);
  const next = applyFrame(before, { ...frame, own: false, author, running }), { v, normalized, slotMs, windowStart, windowEnd, slots } = next.body;
  const body = { v, ...(normalized === undefined ? {} : { normalized }), slotMs, windowStart, windowEnd, slots };
  if (!readTodayRecord({ id: next.sourceId, body }) || JSON.stringify([body, running]).length > maxBytes) throw new Error('好友的实时榜单不合格式');
  return { ...next, body };
}

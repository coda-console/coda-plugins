import { reasons } from '../view/labels.mjs';

// The feed is the bounded incident log itself. Never create an empty conversation, a task, or an agent.
// Publish the same cursor after a restart or a failed write. Coda notifies only when the head advances.
export const SESSION = 'coda/session@1';
const bot = { id: 'watch', name: '后端巡检', kind: 'bot' };
const headline = n => (n.kind === 'stall' ? '后端卡顿' : '后端探活') +
  ({ opened: '异常', ongoing: '仍异常', recovered: '已恢复' })[n.event];

export function feed(state) {
  const last = state?.notices.at(-1);
  if (!last) return [];
  return [{ key: state.target, spec: { title: headline(last) + ' · ' + state.target.slice(0, 8),
    container: { id: 'backend-watch', title: '后端巡检' } },
    status: { participants: [bot], head: last.cursor, notify: true, state: 'active' } }];
}

function message(n) {
  const duration = n.ms ? '（' + n.ms + ' ms）' : '';
  const previous = n.event === 'recovered' ? '此前' : '';
  const text = headline(n) + '。' + previous + reasons[n.reason] + duration + '。' +
    (n.revision ? '后端版本 ' + n.revision.slice(0, 12) : '版本未知') +
    '。打开「后端巡检」页面查看趋势和现场。本频道只读。';
  return { id: n.cursor, cursor: n.cursor, sender: bot.id, createdAt: new Date(n.at).toISOString(), text };
}

export function readNotices({ notices }, { after, before, limit = 50 }) {
  const edge = notices.findIndex(n => n.cursor === (after ?? before));
  // An evicted cursor precedes the entire retained history.
  const batch = after ? notices.slice(edge + 1) : before ? notices.slice(0, Math.max(0, edge)) : notices;
  const messages = (after ? batch.slice(0, limit) : batch.slice(-limit)).map(message);
  return { messages, cursor: messages.at(-1)?.cursor ?? null, more: batch.length > messages.length };
}

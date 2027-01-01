// 对话给人看的标题，会话投影与群管理页共用这一处：有群名用群名；没有就把自己以外在籍成员的展示名按个人公钥排序连起来；没有其他成员是「群聊」。
import { SESSION_PROTOCOL } from '@coda-console/protocol/protocol';

const MAX_LENGTH = SESSION_PROTOCOL.spec.properties.title.maxLength;

/** `title` 是群名（没有为 null），`members` 是在籍成员 `[{ author }]`，`self` 是本人，`names` 是展示名（见 names.mjs）。超过协议上限时少列几位，写明还有几人。 */
export function groupTitle({ title, members }, self, names) {
  if (title) return title;
  const others = members.map(({ author }) => author).filter(author => author !== self).sort().map(author => names.get(author));
  if (!others.length) return '群聊';
  const written = count => others.slice(0, count).join('、') + (count < others.length ? `，还有 ${others.length - count} 人` : '');
  let count = others.length;
  while (written(count).length > MAX_LENGTH) count--;
  return written(count);
}

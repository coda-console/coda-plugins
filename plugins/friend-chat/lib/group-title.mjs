// 对话给人看的标题，会话投影与群管理页共用这一处：有群名用群名；没有就把自己以外在籍成员的展示名按个人公钥排序连起来；没有其他成员是「群聊」。
import { identityTitles } from '@coda-console/protocol/accord';
import { SESSION_PROTOCOL } from '@coda-console/protocol/protocol';

const MAX_LENGTH = SESSION_PROTOCOL.spec.properties.title.maxLength;

/**
 * 标题与成员名用的展示名：个人公钥 → 展示名。本人 `self`、Accord 里的好友 `friends`（resolveAccordPeers 的）与各群 `groups`（在籍的，或已退出但有历史的）的成员
 * 一起算，同昵称且尾号相撞时向左加位；换一套公钥，同一个群会显示成两个样子。
 */
export const groupNames = (self, friends, groups) => identityTitles([self, ...friends.map(({ author }) => author), ...groups.flatMap(({ members }) => members.map(({ author }) => author))]);

/** `title` 是群名（没有为 null），`members` 是在籍成员 `[{ author }]`，`self` 是本人，`names` 见 groupNames。超过协议上限时少列几位，写明还有几人。 */
export function groupTitle({ title, members }, self, names) {
  if (title) return title;
  const others = members.map(({ author }) => author).filter(author => author !== self).sort().map(author => names.get(author));
  if (!others.length) return '群聊';
  const written = count => others.slice(0, count).join('、') + (count < others.length ? `，还有 ${others.length - count} 人` : '');
  let count = others.length;
  while (written(count).length > MAX_LENGTH) count--;
  return written(count);
}

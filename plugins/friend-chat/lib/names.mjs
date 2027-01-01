// 展示名只在这里算：会话标题、参与者、消息里的人与群管理页都从它取，同一个人处处是同一个名字。名单每次由已有状态现推，不落盘。
import { identityTitles, isAuthor } from '@coda-console/protocol/accord';

/**
 * 个人公钥 → 展示名，名单里的人一起比，同昵称且尾号相撞时向左加位。`view` 是 group-accord.mjs 的 accordView（本人、好友、拉黑名单）；
 * `groups` 是 listGroups 给的，只算在籍的，或已退出但有历史的：成员、历史发言者与邻居里出现的人；`invites` 是 listPendingInvites 给的，算邀请人。
 * 加好友的申请人必是那个群的在籍成员，已经在内。
 */
export function displayNames({ view, groups, invites }) {
  const people = [view.selfRoot, ...view.friends.map(friend => friend?.author), ...view.blocked, ...invites.map(({ from }) => from.author),
    ...groups.filter(info => info.active || info.history).flatMap(({ members, speakers, neighbors }) => [...members.map(({ author }) => author), ...speakers, ...Object.values(neighbors).flat()])];
  return identityTitles([...new Set(people.filter(isAuthor))]);
}

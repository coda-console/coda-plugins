// 群的共用清单（friend-chat/shared@1 的 list）收哪些，只在这里定：
// - 在籍成员（含本人）发的带 `target` 的引用，与回复快照（`type` 为 `file`、`mime` 为 REPLY_MIME 的附件）；没有 `target` 的只是提到，别的附件也不收；本人不在籍给空清单；
// - 同一作者的同一个 `target`、内容（`sha256`）相同的快照只留最近一条，不同作者的各算一项。
// 消息看不看得见、撤没撤回由状态机判过（group-state.mjs 的 current）；这里不存任何东西，每次现推。
import { attachmentParts, groupParts } from './envelope.mjs';
import { fitting } from './page-size.mjs';

/** Agent 回复快照附件的 mime。 */
export const REPLY_MIME = 'text/markdown; profile=coda-reply';

/**
 * 清单 `{ items: [{ author, at, message, reference | file }], more? }`，新的在前，同一条消息里的按书写先后；超过一页的字节预算时丢最旧的，并带 `more: true`。
 * `messages` 是状态机的 current，`members` 是在籍成员 `[{ author }]`，`self` 是本人，`pointer` 见 attachmentParts。
 */
export function sharedItems(messages, { members, self, pointer }) {
  const here = new Set(members.map(({ author }) => author)), seen = new Set(), items = [];
  if (!here.has(self)) return { items };
  for (const { id: message, author, at, text, parts, attachments } of messages) {
    if (!here.has(author)) continue;
    for (const part of attachments.length ? attachmentParts(parts, attachments, pointer) : groupParts(text, parts)) {
      let same;
      if (part.type === 'reference' && part.target) same = [part.target.kind, part.target.id, part.target.holder];
      else if (part.type === 'file' && part.mime === REPLY_MIME) same = [part.blob.sha256];
      else continue;
      const key = JSON.stringify([author, ...same]);
      if (!seen.has(key)) items.push({ author, at, message, [part.type]: part });
      seen.add(key);
    }
  }
  const kept = fitting(items, false);
  return { items: items.slice(0, kept), ...(kept < items.length ? { more: true } : {}) };
}

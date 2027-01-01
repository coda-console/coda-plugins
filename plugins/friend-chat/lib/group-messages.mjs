// 群消息：发送、已发查询、互动核对、读页与会话 head。
import { attachmentContent, changeText, linksOf } from './envelope.mjs';
import { eventHash } from './group-events.mjs';
import { messageCursor } from './group-state.mjs';

/** `ledger`、`identity`、`transport` 见 group-engine.mjs。 */
export function createMessages(coda, { ledger, identity, transport }) {
  const fail = (code, message) => coda.error(code, message, { effects: 'none' });

  return {
    /**
     * 发一条消息；带 `attachments`（附件描述）时 `text` 是代写文字、`caption` 是附言（见 attachmentContent），不收 `parts`。
     * `replyTo`、`mentions` 随它一起签；带 `about` 的是撤回或回应，`text` 不用给。`call` 是这次 post 调用的标记，签进事件，之后 postedMessage 认得出来。
     */
    async sendText(group, text, parts, { attachments, caption, replyTo, mentions, about, call } = {}) {
      if (parts && attachments) throw fail('invalid_input', '附件不能与其他片段混在一条消息里');
      const links = linksOf({ replyTo, mentions });
      const content = about ? { text: changeText(about), about } : attachments ? attachmentContent({ text, caption, attachments, links }) : { text, ...(parts ? { parts } : {}), ...links };
      const record = await ledger.lock(group, () => ledger.signContent(group, 'text', { ...content, ...(call ? { call } : {}) })), hash = eventHash(record);
      transport.pushOut(group, [record]);
      return { id: record.id, hash, cursor: messageCursor(record.version, hash) };
    },

    /** 本机那次 post 调用 `call` 已经签出入账的消息 `{ id, cursor }`，没有为 null。 */
    postedMessage: (group, call) => ledger.requireStore().posted(group, identity.root, call),
    /** 本机要发的变更或引用 `{ about?, replyTo? }` 核对目标，见 interactions.mjs 的 check。 */
    checkInteraction: (group, request) => ledger.requireStore().check(group, identity.root, request, { blocked: identity.view.blocked }),

    /** 会话 head：最后一条可见消息的游标，没有为 null。 */
    head: group => ledger.requireStore().head(group, { blocked: identity.view.blocked }),
    readMessages: (group, options = {}) => ledger.requireStore().readTexts(group, { ...options, blocked: identity.view.blocked }),
    /** 看得见、没撤回的普通消息，新的在前，见 group-state.mjs 的 current。 */
    currentMessages: group => ledger.requireStore().current(group, { blocked: identity.view.blocked }),
  };
}

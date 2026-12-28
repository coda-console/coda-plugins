// 好友对话的互动（引用、提及、撤回、回应）：单聊与群聊共用的一份解释——谁能改、谁先谁后、读出来是什么样、发之前怎么核对。
// 单聊（store.mjs）与群聊（group-state.mjs）各把自己的签名事件翻成条目 `{ localSeq, event }` 或 `{ cursor, event }`，event 是
// `{ id, author, order, at, text, replyTo?, mentions?, about?, files? }`：id 是读出来的消息 ID，files 是附件与预览图的摘要，order 是作者自己的先后（群 `[签名时间, 事件哈希]`、
// 单聊 `[sentAt, 事件 ID]`，只在同一作者之间比），about 是 changeOf 认过的变更。不合规、没有可显示内容的条目 event 为 null。
// - 撤回只认目标消息的作者本人；回应谁都能加，同一个人对同一条、同一个表情以他自己最新的一次为准；撤回后回应与引文都不再带出内容。
// - 目标还没到、看不到、不是普通消息，或撤的不是自己的：变更既不生效也不显示，目标到了自然生效。
// - 撤回收回哪些附件也只从这里推出（`withdrawn`），不另记清单。
// 索引只有「消息 ID → 条目」「目标 ID → 它的变更」「撤过的目标」和「摘要 → 写着它的消息」，在内存里由签名原件按入账顺序重建，不另落盘；读一页只看页内各条自己的变更。
import { changeOf, changeText, invalidInput, REACTIONS, unsupported } from './envelope.mjs';

export const RECALLED = '消息已撤回';
const MAX_QUOTE = 200;

/** 这种对话的 `post` 收哪些互动，即 `read` 答的 `interactions`。 */
export const accepted = ({ group }) => ({ reply: true, ...(group ? { mention: true } : {}), recall: true, reactions: REACTIONS });

/** `post` 输入里互动的写法：不收的 unsupported，搭配不对的 invalid_input，都没有写入。目标在不在、能不能改由 `check` 核对。 */
export function checkInput({ text, parts, replyTo, mentions, about }, { group }) {
  if (about === undefined) {
    if (mentions?.length && !group) throw unsupported('单聊里不能 @ 成员');
    return;
  }
  if (text !== '' || parts !== undefined || replyTo !== undefined || mentions !== undefined) throw invalidInput('撤回和回应不能带别的内容');
  if (!changeOf(about) || about.change === 'edit') throw unsupported('好友对话只收撤回，和这几个表情的回应：' + REACTIONS.join(' '));
}

const compare = (a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
// 一行、至多 200 个字（码点）。
const oneLine = text => [...text.replace(/\s+/g, ' ').trim().slice(0, MAX_QUOTE * 2)].slice(0, MAX_QUOTE).join('');

/** 一段对话的互动索引：`add` 按入账顺序收条目，`under(usable)` 给一次读用的视图；`usable(entry)` 为假的（作废、拉黑）当不存在。 */
export function createInteractions() {
  const messages = new Map(), changes = new Map(), recalls = new Set(), holders = new Map();

  function under(usable = () => true) {
    const states = new Map();
    const find = id => { const entry = messages.get(id); return entry && usable(entry) ? entry : null; };

    // 一条消息现在的样子：`recall` 是第一条有效的撤回，`latest` 是各表情下每人最新的一次，`reactions` 是当前的回应。
    function stateOf(id) {
      if (states.has(id)) return states.get(id);
      const { author } = messages.get(id).event, latest = new Map();
      let recall = null;
      // 群消息跨机到达顺序不同，首次撤回和回应的展示顺序都按签名顺序确定。单聊沿用入账顺序。
      const edits = changes.get(id) ?? [];
      const ordered = messages.get(id).cursor && edits.length > 1 ? edits.toSorted((a, b) => compare(a.event.order, b.event.order)) : edits;
      for (const entry of ordered) {
        const { event } = entry, { change, value } = event.about;
        if (!usable(entry)) continue;
        if (change === 'recall' && event.author === author) recall ??= entry;
        if (change !== 'reaction') continue;
        if (!latest.has(value)) latest.set(value, new Map());
        const by = latest.get(value), last = by.get(event.author);
        if (!last || compare(event.order, last.order) > 0) by.set(event.author, event);
      }
      const reactions = recall ? [] : [...latest].map(([emoji, by]) => ({ emoji, by: [...by.values()].filter(event => !event.about.remove).map(event => ({ id: event.author })) }))
        .filter(({ by }) => by.length);
      states.set(id, { recall, latest, reactions });
      return states.get(id);
    }

    function quoteOf(id) {
      const target = id === undefined ? null : find(id);
      if (!target) return {};
      const { author: sender, text } = target.event, line = oneLine(text);
      return { quote: { sender, ...(stateOf(id).recall ? { recalled: true } : line ? { text: line } : {}) } };
    }

    const place = ({ event: { id }, cursor, localSeq }) => ({ id, cursor: cursor ?? String(localSeq) });

    return {
      /** 普通消息 `id` 是不是已撤回。 */
      recalled: id => Boolean(stateOf(id).recall),

      /**
       * 已生效的撤回收回了哪些附件：`[{ sha256, roles, used }]`。只看被撤回的消息里写着的摘要：`roles` 是收回的用途（`self` 撤回的是 `sent`，
       * 别人撤回的是 `received`），同一种用途还有别的有效消息写着它就不收；`used` 表示这个对话里还有有效消息写着它。只碰撤过的消息，不扫历史。
       */
      withdrawn(self) {
        const roleOf = ({ event }) => event.author === self ? 'sent' : 'received', gone = new Map();
        for (const id of recalls) {
          const target = find(id);
          if (target && stateOf(id).recall) for (const sha256 of target.event.files ?? []) gone.set(sha256, (gone.get(sha256) ?? new Set()).add(roleOf(target)));
        }
        return [...gone].map(([sha256, roles]) => {
          const using = new Set(holders.get(sha256).filter(entry => usable(entry) && !stateOf(entry.event.id).recall).map(roleOf));
          return { sha256, roles: [...roles].filter(role => !using.has(role)), used: using.size > 0 };
        }).filter(({ roles }) => roles.length);
      },

      /** 条目此刻要不要给出来。 */
      shown(entry) {
        if (!entry.event || !usable(entry)) return false;
        const { author, about } = entry.event, target = about && find(about.message);
        if (!about) return true;
        if (!target || about.change === 'reaction') return Boolean(target);
        // 改过的内容也是原内容：目标撤回后，编辑不再显示。
        return target.event.author === author && (about.change === 'recall' || !stateOf(about.message).recall);
      },

      /** 要给出来的条目读出来的样子（各项都带，按读的一方要什么收尾见 `present`）；`content(entry)` 给普通消息的 parts 等，已撤回的不问它。 */
      view(entry, content) {
        const { id, author, at, text, about, replyTo, mentions } = entry.event;
        const base = { ...place(entry), sender: author, createdAt: new Date(at).toISOString() };
        // 回应写明冲着谁：目标消息的作者算被提及，取消的不写。
        if (about?.change === 'reaction') return { ...base, text: changeText(about), about: { ...about, reactions: stateOf(about.message).reactions },
          ...(about.remove ? {} : { mentions: [find(about.message).event.author] }) };
        if (about) return { ...base, text: changeText(about) ?? text, about };
        const { recall, reactions } = stateOf(id);
        if (recall) return { ...base, text: RECALLED, recalled: true };
        return { ...base, text, ...content(entry), ...(replyTo ? { replyTo } : {}), ...(mentions ? { mentions } : {}), ...quoteOf(replyTo), ...(reactions.length ? { reactions } : {}) };
      },

      /**
       * `self` 要发的变更或引用，核对目标：不在、不是自己的（撤回）、已撤回（回应、引用）抛 invalid_input。撤过的再撤给 `{ sent }`（第一次那条的
       * `{ id, cursor }`）；回应另给 `last`（自己上一次对它点这个表情的 order，没有就不给）；引用给目标作者 `author`。
       */
      check(self, { about, replyTo }) {
        const id = about?.message ?? replyTo;
        if (id === undefined) return {};
        const target = find(id);
        if (!target) throw invalidInput('找不到这条消息');
        const { author } = target.event, { recall, latest } = stateOf(id);
        if (about?.change === 'recall') {
          if (author !== self) throw invalidInput('只能撤回自己发的消息');
          return recall ? { sent: place(recall) } : {};
        }
        if (recall) throw invalidInput(`这条消息已撤回，不能${about ? '回应' : '回复'}`);
        return about ? { last: latest.get(about.value)?.get(self)?.order } : { author };
      },
    };
  }

  return {
    add(entry) {
      const { event } = entry;
      if (!event) return;
      if (event.about?.change === 'recall') recalls.add(event.about.message);
      for (const sha256 of new Set(event.files)) {
        if (!holders.has(sha256)) holders.set(sha256, []);
        holders.get(sha256).push(entry);
      }
      if (!event.about) messages.set(event.id, entry);
      else if (changes.has(event.about.message)) changes.get(event.about.message).push(entry);
      else changes.set(event.about.message, [entry]);
    },
    under,
  };
}

/** 一页消息里要配名字的人：发送者、引文的作者、点了回应的。 */
export const peopleIn = messages => messages.flatMap(({ sender, quote, reactions = [], about }) =>
  [sender, ...(quote ? [quote.sender] : []), ...[...reactions, ...(about?.reactions ?? [])].flatMap(({ by }) => by.map(({ id }) => id))]);

/**
 * 按读的一方收尾：没在 `accept` 里要 interactions 的不给 quote、recalled、reactions，取消回应那一行也不给 about（旧版会当成加了回应）。
 * `titles`（个人公钥 → 展示名）给了就给引文与回应里的人配上名字。
 */
export function present({ quote, recalled, reactions, about, ...message }, accept, titles) {
  const { reactions: now, remove, ...change } = about ?? {};
  if (!accept?.includes('interactions')) return about && !remove ? { ...message, about: change } : message;
  const named = list => titles ? list.map(({ emoji, by }) => ({ emoji, by: by.map(({ id }) => ({ id, name: titles.get(id) })) })) : list;
  return { ...message, ...(about ? { about: { ...change, ...(now ? { reactions: named(now) } : {}) } } : {}),
    ...(quote ? { quote: { ...quote, ...(titles ? { senderName: titles.get(quote.sender) } : {}) } } : {}),
    ...(recalled ? { recalled } : {}), ...(reactions ? { reactions: named(reactions) } : {}) };
}

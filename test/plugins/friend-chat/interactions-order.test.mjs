// 互动的先后与核权（interactions.mjs 那一份解释），不经网络：签名事件直接按任意先后交给单聊的 store 与群的状态机，两边走同一套断言。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { attachmentContent } from '../../../plugins/friend-chat/lib/envelope.mjs';
import { eventHash, signerOf } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupState } from '../../../plugins/friend-chat/lib/group-state.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { dmConversationId } from '../../../plugins/friend-chat/lib/identity.mjs';
import { createInteractions, present } from '../../../plugins/friend-chat/lib/interactions.mjs';
import { createStore } from '../../../plugins/friend-chat/lib/store.mjs';
import { chain, feed, GROUP, KA, KB, T0 } from './group-fixtures.mjs';
import { byId, faces, react, recall } from './interaction-fixtures.mjs';

const ACCEPT = { limit: 100, accept: ['interactions'] };
const temp = async t => { const dir = await mkdtemp(join(tmpdir(), 'friend-chat-order-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; };

// 两种对话各一个：`text(who, n, text, more)`、`change(who, n, about, more)` 造 `who`（'a' 或 'b'）的第 n 条事件，`id(event)` 是它读出来的消息 ID，
// `open()` 开一个空的本机（A 的），`put(...events)` 依次入账，`read(input)` 读，`head()` 是会话 head。
const SIDES = {
  单聊: t => {
    const conv = dmConversationId(KA, KB), author = { a: KA, b: KB };
    const event = (who, n, body) => ({ author: author[who], kind: 'friend-chat/event', id: `${conv}/${who}${n}`, version: n, body: { v: 1, conv, id: `${who}${n}`, sentAt: n, ...body } });
    return {
      author, id: ({ author: by, body }) => `${by}/${body.id}`,
      text: (who, n, text, more) => event(who, n, { type: 'message', text, ...more }),
      change: (who, n, { message, change, ...rest }, more) => event(who, n, { type: change, target: message, ...rest, text: '兜底', ...more }),
      async open() {
        const store = createStore(await temp(t), KA);
        return { put: async (...events) => { for (const one of events) await store.ingest(one, KB); }, read: (input = ACCEPT) => store.readMessages(conv, input), head: () => store.head(conv) };
      },
    };
  },
  群聊: t => {
    const { a, b, records } = chain(), who = { a, b }, base = records.filter(({ body }) => body.type !== 'text');
    const event = (by, n, body) => who[by].draft('text', body, { at: T0 + 10_000_000 + n * 10 + (by === 'a' ? 0 : 1) });
    return {
      author: { a: KA, b: KB }, id: ({ author, id }) => `${author}/${id.slice(GROUP.length + 1)}`,
      text: (by, n, text, more) => event(by, n, { text, ...more }),
      change: (by, n, about, more) => event(by, n, { text: '兜底', about, ...more }),
      async open() {
        const store = createGroupStore(await temp(t), KA), put = (...events) => store.ingest(GROUP, events.map(record => ({ record, signer: signerOf(record) })));
        await put(...base);
        return { put: async (...events) => { for (const one of events) assert.match((await put(one))[0].status, /^(accepted|duplicate)$/); },
          read: async (input = ACCEPT) => { const page = await store.readTexts(GROUP, input); return { ...page, messages: page.messages.map(message => present(message, input.accept)) }; }, head: () => store.head(GROUP),
          exported: async () => (await store.exportEvents(GROUP, { limit: 100 })).events };
      },
    };
  },
};
const orders = list => list.length < 2 ? [list] : list.flatMap((one, i) => orders(list.toSpliced(i, 1)).map(rest => [one, ...rest]));
const about = ({ about: value }) => value;
// `author` 在夹具里说的第一句的消息 ID。
const messageOf = (records, author) => `${author}/${eventHash(records.find(one => one.author === author && one.body.type === 'text'))}`;

for (const [kind, side] of Object.entries(SIDES)) {
  test(`${kind}：事件不论先后到、到几次，目标现在的样子都一样；以各人自己最新的一次为准`, async t => {
    const { text, change, id, open, author } = side(t), target = text('b', 5, '原话'), on = { id: id(target) };
    const events = [target, change('a', 1, about(react(on, '👍'))), change('a', 2, about(react(on, '👍', true))), change('b', 7, about(react(on, '👍'))), change('a', 3, about(react(on, '❤️')))];
    for (const order of orders(events)) {
      const me = await open();
      await me.put(...order, ...order.slice(0, 2));
      const { messages } = await me.read(), shown = byId(messages, on);
      assert.equal(messages.length, events.length);
      assert.deepEqual(faces(shown).toSorted(), [['❤️', [author.a]], ['👍', [author.b]]].toSorted(), '加了又取消的不算');
    }
    // 取消先到、加的后到：仍是取消。反过来加在取消之后的，算加。
    const me = await open();
    await me.put(target, change('a', 9, about(react(on, '😂', true))), change('a', 8, about(react(on, '😂'))));
    assert.equal(faces(byId((await me.read()).messages, on)), undefined);
    await me.put(change('a', 10, about(react(on, '😂'))));
    assert.deepEqual(faces(byId((await me.read()).messages, on)), [['😂', [author.a]]]);
  });

  test(`${kind}：改动先到先留着、不显示不推进 head，原消息到了就生效；撤回之后的回应与引用不带出内容`, async t => {
    const { text, change, id, open } = side(t), target = text('b', 1, '秘密'), on = { id: id(target) }, me = await open();
    const gone = change('b', 2, about(recall(on)));
    await me.put(change('a', 1, about(react(on, '👍'))), gone);
    assert.deepEqual([(await me.read()).messages, await me.head()], [[], null]);
    await me.put(target);
    const first = (await me.read()).messages;
    assert.equal(await me.head(), first.at(-1).cursor);
    await me.put(change('a', 2, about(react(on, '❤️'))), text('a', 3, '引用', { replyTo: on.id }), change('b', 3, about(recall(on))));
    for (const accept of [undefined, ['interactions']]) for (const input of [{}, { before: (await me.read()).cursor }, { after: first[0].cursor }]) {
      const page = await me.read({ limit: 100, accept, ...input });
      assert.ok(!JSON.stringify(page).includes('秘密'));
      assert.deepEqual(byId(page.messages, on), { id: on.id, cursor: byId(first, on).cursor, sender: target.author, text: '消息已撤回', ...(accept ? { recalled: true } : {}), createdAt: page.messages.find(one => one.id === on.id).createdAt });
    }
    const { messages } = await me.read();
    assert.deepEqual(messages.at(-2).quote, { sender: target.author, recalled: true });
    assert.deepEqual(messages.filter(one => one.about?.change === 'reaction').map(faces), [[], []]);
  });

  test(`${kind}：冒名撤回、撤改动那一行、目标不在这段对话、表情或写法不对：不生效、不显示、不推进 head`, async t => {
    const { text, change, id, open, author } = side(t), theirs = text('b', 1, '你的'), mine = text('a', 1, '我的'), me = await open();
    const on = { id: id(theirs) }, up = change('a', 2, about(react(on, '👍')));
    await me.put(theirs, mine, up);
    const before = await me.read(), head = await me.head();
    await me.put(change('a', 3, about(recall(on))), change('b', 3, about(recall({ id: id(mine) }))), change('a', 4, about(recall({ id: id(up) }))), change('b', 4, about(react({ id: id(up) }, '👍'))),
      change('b', 5, about(react({ id: `${author.a}/别处` }, '👍'))), change('b', 6, about(react(on, '🎉'))), change('b', 7, { ...about(react(on, '😂')), remove: false }));
    assert.deepEqual([await me.read(), await me.head()], [before, head]);
    // 不显示的改动不影响后续发言。
    await me.put(text('b', 8, '后面的'));
    assert.deepEqual([(await me.read()).messages.at(-1).text, await me.head()], ['后面的', kind === '单聊' ? '11' : (await me.read()).cursor]);
  });

  test(`${kind}：replyTo、mentions 写法不对的去掉，消息照收`, async t => {
    const { text, open, author } = side(t), me = await open();
    await me.put(text('b', 1, '一', { replyTo: 5, mentions: 'x' }), text('b', 2, '二', { replyTo: '', mentions: [author.a, 'x', author.a, 3] }), text('b', 3, '三', { replyTo: '不在的' }));
    assert.deepEqual((await me.read()).messages.map(({ text: said, replyTo, mentions, quote }) => [said, replyTo, mentions, quote]),
      [['一', undefined, undefined, undefined], ['二', undefined, [author.a], undefined], ['三', '不在的', undefined, undefined]]);
  });
}

test('群聊：带 about 又夹带附件、引用、提及的整条无效：照样入账转发，不显示、不生效、不供附件', () => {
  const { a, b, records } = chain(), state = createGroupState(GROUP), attachments = [{ type: 'file', name: 'a', size: 1, sha256: 'a'.repeat(64) }];
  feed(state, ...records);
  const on = messageOf(records, KA), change = { message: on, change: 'reaction', value: '👍' }, before = state.readTexts();
  for (const extra of [{ parts: [{ type: 'text', text: 'x' }] }, { attachments }, { replyTo: on }, { mentions: [KA] }, { about: null }, { about: { message: on, change: 'pin' } }]) {
    const record = b.sign('text', { text: '回应了 👍', about: change, ...extra });
    assert.deepEqual(feed(state, record), ['accepted']);
  }
  assert.deepEqual([state.readTexts(), state.attached()], [before, []]);
  assert.equal(state.exportEvents({ limit: 100 }).events.length, records.length + 6);
  assert.equal(a.author, KA);
});

test('群聊：about 是 edit 或别的动作的整条无效，本人改自己的也一样：照样入账转发，不显示、不推进 head', async t => {
  const { text, change, id, open } = SIDES.群聊(t), target = text('b', 1, '原话'), message = id(target), me = await open();
  await me.put(target);
  const before = await me.read();
  await me.put(change('b', 2, { message, change: 'edit', value: '改后' }), change('b', 3, { message, change: 'edit' }), change('b', 4, { message, change: 'pin' }));
  assert.deepEqual([await me.read(), await me.read({ limit: 100 }), await me.head()], [before, before, before.cursor]);
  assert.deepEqual((await me.exported()).slice(-3).map(({ body }) => body.about.change), ['edit', 'edit', 'pin']);
  await me.put(text('b', 5, '后面的'));
  assert.deepEqual([(await me.read()).messages.at(-1).text, await me.head()], ['后面的', (await me.read()).cursor]);
});

test('群聊：签于退群之后的改动不算；拉黑的人的回应、对他的消息的引文与改动都不出，取消拉黑又回来', () => {
  const { a, b, c, records } = chain(), state = createGroupState(GROUP), on = messageOf(records, KA), his = messageOf(records, KB), reaction = message => ({ text: '回应了 👍', about: { message, change: 'reaction', value: '👍' } });
  feed(state, ...records);
  // B 的退群签在两次回应之间：后一次先到也作废。
  const up = b.sign('text', reaction(on)), leave = b.draft('leave');
  feed(state, up, b.sign('text', { text: '回应了 ❤️', about: { message: on, change: 'reaction', value: '❤️' } }), a.sign('text', { text: '引用 B', replyTo: his }), c.sign('text', reaction(his)));
  assert.equal(byId(state.readTexts().messages, { id: on }).reactions.length, 2);
  feed(state, leave);
  const full = state.readTexts().messages;
  assert.deepEqual(faces(byId(full, { id: on })), [['👍', [KB]]]);
  const { messages } = state.readTexts({ blocked: new Set([KB]) });
  assert.deepEqual([byId(messages, { id: on }).reactions, messages.at(-1).text, messages.at(-1).quote, messages.length], [undefined, '引用 B', undefined, full.length - 3]);
  assert.throws(() => state.check(KA, { replyTo: his }, { blocked: new Set([KB]) }), { code: 'invalid_input', effects: 'none' });
  assert.deepEqual(state.readTexts().messages, full);
});

test('撤回收回哪些附件：只有被撤回的消息里写着的，减去同一种用途还有效的；拉黑不影响，冒名的、被退群作废的撤回不算', () => {
  const { a, b, records } = chain(), state = createGroupState(GROUP), [x, y, z] = ['a', 'b', 'c'].map(one => one.repeat(64));
  const file = (sha256, preview) => ({ text: '[文件] a', attachments: [{ type: 'file', name: 'a', size: 1, sha256, ...(preview ? { preview: { sha256: preview, size: 1 } } : {}) }] });
  const undo = ({ author, id }) => ({ text: '撤回了一条消息', about: { message: `${author}/${id.slice(GROUP.length + 1)}`, change: 'recall' } });
  feed(state, ...records);
  const mine = a.sign('text', file(x, y)), his = b.sign('text', file(x)), other = b.sign('text', file(z));
  feed(state, mine, his, other, b.sign('text', undo(mine)));
  assert.deepEqual([state.withdrawn(KA), state.withdrawn(KB)], [[], []]);
  feed(state, a.sign('text', undo(mine)));
  assert.deepEqual(state.withdrawn(KA), [{ sha256: x, roles: ['sent'], used: true }, { sha256: y, roles: ['sent'], used: false }]);
  assert.deepEqual(state.withdrawn(KB), [{ sha256: x, roles: ['received'], used: true }, { sha256: y, roles: ['received'], used: false }]);
  const leave = b.draft('leave'), late = b.sign('text', undo(his));
  feed(state, late);
  assert.deepEqual(state.withdrawn(KA).find(one => one.sha256 === x), { sha256: x, roles: ['sent', 'received'], used: false });
  assert.deepEqual(state.attached({ blocked: new Set([KB]) }), []);
  feed(state, leave);
  assert.deepEqual(state.withdrawn(KA).find(one => one.sha256 === x), { sha256: x, roles: ['sent'], used: true });
  assert.deepEqual(state.attached().map(({ attachments: [one] }) => one.sha256).sort(), [x, z].sort());
});

test('引文是一行、至多 200 个字，不切坏表情', () => {
  const index = createInteractions(), entry = (localSeq, event) => ({ localSeq, event: { author: KA, order: [1, localSeq], at: 0, ...event } });
  const long = entry(1, { id: 'long', text: `a\r\n\u2028b ${'👍'.repeat(300)}` }), reply = entry(2, { id: 'reply', text: '答', replyTo: 'long' });
  index.add(long);
  index.add(reply);
  const { text } = index.under().view(reply, () => ({})).quote;
  assert.equal(text, `a b ${'👍'.repeat(196)}`);
});

test('读一页只碰页内各条自己的变更，不重扫历史', () => {
  const index = createInteractions(), reaction = n => ({ localSeq: n, event: { id: `r${n}`, author: KA, order: [1, n], at: 0, text: '', about: { message: `m${n % 500}`, change: 'reaction', value: '👍' } } });
  const messages = Array.from({ length: 500 }, (_, i) => ({ localSeq: i + 1, event: { id: `m${i}`, author: KB, order: [1, i], at: 0, text: 'x' } }));
  for (const one of messages) index.add(one);
  for (let n = 501; n <= 5500; n++) index.add(reaction(n));
  let touched = 0;
  const { view } = index.under(() => { touched++; return true; });
  for (const one of messages.slice(0, 5)) view(one, () => ({}));
  assert.equal(touched, 50);
});

test('推收回哪些附件只碰撤过的消息，不扫历史', () => {
  const index = createInteractions(), entry = (localSeq, event) => ({ localSeq, event: { author: KB, order: [1, localSeq], at: 0, text: 'x', ...event } });
  for (let n = 1; n <= 5000; n++) index.add(entry(n, { id: `m${n}`, files: [`f${n}`] }));
  index.add(entry(5001, { id: 'gone', about: { message: 'm7', change: 'recall' } }));
  let touched = 0;
  const { withdrawn } = index.under(() => { touched++; return true; });
  assert.deepEqual(withdrawn(KA), [{ sha256: 'f7', roles: ['received'], used: false }]);
  assert.ok(touched <= 5, `碰了 ${touched} 条`);
});

test('单聊：0.7.0 只存了解释结果的取消回应（没记 remove），补回原件后按取消算', async t => {
  const dir = await temp(t), conv = dmConversationId(KA, KB), hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
  const { text, change, id } = SIDES.单聊(t), target = text('b', 1, '原话'), on = { id: id(target) };
  const events = [target, change('b', 2, about(react(on, '👍')), { text: '回应了 👍' }), change('b', 3, about(react(on, '👍', true)), { text: '取消了回应 👍' })];
  const messages = events.map(({ author, body: { id: event, sentAt, text: said, target: message, value } }, i) =>
    ({ author, id: event, sentAt, localSeq: i + 1, text: said, ...(message ? { about: { message, change: 'reaction', value } } : {}) }));
  await mkdir(join(dir, 'roots', hash(KA)), { recursive: true });
  await writeFile(join(dir, 'roots', hash(KA), `${hash(conv)}.json`), JSON.stringify({ v: 1, conv, root: KA, peer: KB, messages }));
  const store = createStore(dir, KA), shown = async () => faces(byId((await store.readMessages(conv, ACCEPT)).messages, on));
  assert.deepEqual(await shown(), [['👍', [KB]]]);
  await store.ingestAll(events, KB);
  assert.equal(await shown(), undefined);
});

test('附件消息带引用与提及：一起算进大小，放不下先去缩略图，键不丢', () => {
  const attachments = [{ type: 'image', name: 'a.png', size: 1, sha256: 'a'.repeat(64), thumb: 'x'.repeat(8000) }], links = { replyTo: `${KA}/1/1`, mentions: Array.from({ length: 700 }, () => KB) };
  const content = attachmentContent({ text: '[图片] a.png', attachments, links });
  assert.deepEqual([content.replyTo, content.mentions.length, content.attachments[0].thumb], [links.replyTo, 700, undefined]);
  assert.equal(attachmentContent({ text: '[图片] a.png', attachments }).attachments[0].thumb.length, 8000);
});

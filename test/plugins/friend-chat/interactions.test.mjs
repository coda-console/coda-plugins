// 引用回复、@、撤回、表情回应：单聊与群聊走同一套断言（两种签名装法见各条的 signed）。乱序、冒名这些不经网络的在 interactions-order.test.mjs。
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { SESSION_PROTOCOL } from '@coda-console/protocol/protocol';
import { pointProblem } from '@coda-console/protocol/validate';
import { titleOf } from '../../helpers/accord-keys.mjs';
import { REACTIONS } from '../../../plugins/friend-chat/lib/envelope.mjs';
import { groupNetwork, HOUR, invite, until } from './group-network-host.mjs';
import { ALL, byId, faces, KINDS, newCall, over, react, recall, talk } from './interaction-fixtures.mjs';

const refused = (promise, code) => assert.rejects(promise, error => { assert.deepEqual([error.code, error.effects], [code, 'none']); return true; });
// 签出去的事件正文（单聊进账本，群里签原件）。
const bodies = node => [...node.publishes, ...node.signs].map(({ body }) => body).filter(body => ['message', 'text', 'recall', 'reaction'].includes(body?.type));
const NEW_KEYS = ['quote', 'recalled', 'reactions'];

for (const kind of KINDS) {
  const grouped = kind === '群聊';

  test(`${kind}：四样都发一遍，三种读法一致；没要 interactions 的看不到新键，谁都读不到撤回的内容；回应写明冲着谁，取消的不写`, async t => {
    const chat = await talk(t, kind), { a, b, say, read, page, head } = chat;
    const first = await say(a, '明天 三点\n开会'), secret = await say(a, '密码是 1234');
    const reply = await say(b, { text: '好', replyTo: first.id }), quoting = await say(b, { text: '记下了', replyTo: secret.id });
    const up = await say(b, react(first, '👍')), heart = await say(b, react(first, '❤️')), mine = await say(a, react(first, '👍')), undone = await say(b, react(first, '❤️', true));
    const gone = await say(a, recall(secret)), last = await say(b, '到');
    const by = (...who) => who.map(node => (grouped ? { id: node.root, name: titleOf(node.root) } : { id: node.root }));
    const from = node => ({ sender: node.root, ...(grouped ? { senderName: titleOf(node.root) } : {}) }), now = [{ emoji: '👍', by: by(b, a) }];
    const parts = text => ({ text, parts: [{ type: 'text', text }] });

    for (const node of [a, b]) {
      const full = await read(node), plain = await read(node, null);
      const shape = messages => messages.map(({ cursor, createdAt, ...message }) => { assert.ok(cursor && createdAt); return message; });
      assert.deepEqual(shape(full), [
        { id: first.id, ...from(a), ...parts('明天 三点\n开会'), reactions: now },
        { id: secret.id, ...from(a), text: '消息已撤回', recalled: true },
        { id: reply.id, ...from(b), ...parts('好'), replyTo: first.id, mentions: [a.root], quote: { ...from(a), text: '明天 三点 开会' } },
        { id: quoting.id, ...from(b), ...parts('记下了'), replyTo: secret.id, mentions: [a.root], quote: { ...from(a), recalled: true } },
        { id: up.id, ...from(b), text: '回应了 👍', mentions: [a.root], about: { message: first.id, change: 'reaction', value: '👍', reactions: now } },
        { id: heart.id, ...from(b), text: '回应了 ❤️', mentions: [a.root], about: { message: first.id, change: 'reaction', value: '❤️', reactions: now } },
        { id: mine.id, ...from(a), text: '回应了 👍', mentions: [a.root], about: { message: first.id, change: 'reaction', value: '👍', reactions: now } },
        { id: undone.id, ...from(b), text: '取消了回应 ❤️', about: { message: first.id, change: 'reaction', value: '❤️', reactions: now } },
        { id: gone.id, ...from(a), text: '撤回了一条消息', about: { message: secret.id, change: 'recall' } },
        { id: last.id, ...from(b), ...parts('到') },
      ]);
      // 旧的读法：同样的行、同样的文字，只少了新键；取消回应那一行不给 about。
      assert.deepEqual(plain, full.map(message => {
        const old = Object.fromEntries(Object.entries(message).filter(([key]) => !NEW_KEYS.includes(key)));
        if (old.about) { const { reactions, ...about } = old.about; old.about = about; }
        if (message.id === undone.id) delete old.about;
        return old;
      }));
      assert.equal(await head(node), full.at(-1).cursor);
      for (const accept of [undefined, ALL, ['reference'], ['reference', 'attachments', 'interactions']]) {
        const whole = await page(node, { limit: 100, accept }), back = [], on = [];
        for (let before; ;) { const one = await page(node, { limit: 3, accept, before }); back.unshift(...one.messages); if (!one.more) break; before = one.messages[0].cursor; }
        for (let after = whole.messages[0].cursor; ;) { const one = await page(node, { limit: 3, accept, after }); on.push(...one.messages); if (!one.more) break; after = one.cursor; }
        assert.deepEqual(back, whole.messages);
        assert.deepEqual(on, whole.messages.slice(1));
        assert.ok(!JSON.stringify([whole, back, on]).includes('密码是 1234'), '撤回的内容读不到');
        if (!accept?.includes('interactions')) assert.equal(pointProblem(SESSION_PROTOCOL.operations.read.result, whole, '结果'), null, '合旧版协议');
      }
    }
  });

  test(`${kind}：签出来的事件形状`, async t => {
    const { a, b, say, group } = await talk(t, kind), one = await say(b, '原话');
    await say(a, { text: '答', replyTo: one.id });
    await say(a, react(one, '👍'));
    await say(a, react(one, '👍', true));
    await say(a, recall(await say(a, '错的')));
    const wrong = byId(await over(group, [a, b]).read(a), { id: grouped ? bodies(a)[4].about.message : `${a.root}/${bodies(a)[3].id}` });
    const bare = bodies(a).map(({ v, conv, id, group: _, termHash, sentAt, call, ...body }) => { assert.ok(grouped ? /^[0-9a-f-]{36}$/.test(call) : call === undefined); return body; });
    assert.equal(wrong.recalled, true);
    // 时钟没走也分得出先后：单聊看 sentAt，群里看签名时间。
    const [add, undo] = grouped ? a.signs.filter(one => one.body.type === 'text').slice(1, 3).map(one => one.version) : bodies(a).slice(1, 3).map(({ sentAt }) => sentAt);
    assert.ok(undo > add);
    assert.deepEqual(bare, grouped ? [
      { type: 'text', text: '答', replyTo: one.id, mentions: [b.root] },
      { type: 'text', text: '回应了 👍', about: { message: one.id, change: 'reaction', value: '👍' } },
      { type: 'text', text: '取消了回应 👍', about: { message: one.id, change: 'reaction', value: '👍', remove: true } },
      { type: 'text', text: '错的' },
      { type: 'text', text: '撤回了一条消息', about: { message: wrong.id, change: 'recall' } },
    ] : [
      { type: 'message', text: '答', parts: [{ type: 'text', text: '答' }], replyTo: one.id, mentions: [b.root] },
      { type: 'reaction', target: one.id, value: '👍', text: '回应了 👍' },
      { type: 'reaction', target: one.id, value: '👍', remove: true, text: '取消了回应 👍' },
      { type: 'message', text: '错的', parts: [{ type: 'text', text: '错的' }] },
      { type: 'recall', target: wrong.id, text: '撤回了一条消息' },
    ]);
  });

  test(`${kind}：不合规的在签名前拒绝；重复撤回算成功，给第一次那条，不另签`, async t => {
    const { a, b, say, post, read, head } = await talk(t, kind), mine = await say(a, '我的'), theirs = await say(b, '你的'), change = await say(a, react(theirs, '😂'));
    const other = await talk(t, kind), elsewhere = await other.say(other.a, '另一段对话');
    const gone = await say(a, '撤掉'), first = await say(a, recall(gone));
    await until(async () => await head(b) === first.cursor, 'B 收齐');
    const signed = bodies(a).length, before = await read(a);
    for (const missing of [{ id: `${a.root}/没有` }, elsewhere, change]) {
      for (const input of [recall(missing), react(missing, '👍'), { text: '答', replyTo: missing.id }]) await refused(post(a, input), 'invalid_input');
    }
    await refused(post(a, recall(theirs)), 'invalid_input');
    await refused(post(a, react(gone, '👍')), 'invalid_input');
    await refused(post(a, react(gone, '👍', true)), 'invalid_input');
    await refused(post(a, { text: '答', replyTo: gone.id }), 'invalid_input');
    for (const mixed of [{ text: 'x' }, { parts: [{ type: 'text', text: 'x' }] }, { replyTo: mine.id }, { mentions: [b.root] }]) await refused(post(a, { ...recall(mine), ...mixed }), 'invalid_input');
    for (const value of ['🎉', '❤', '']) await refused(post(a, react(mine, value)), 'unsupported');
    await refused(post(a, { text: '', about: { message: mine.id, change: 'edit', value: '改' } }), 'unsupported');
    if (!grouped) await refused(post(a, { text: '@你', mentions: [b.root] }), 'unsupported');
    // 互动键算进签名前的大小：正文单独放得下，加上就放不下。
    if (!grouped) {
      const text = 'a'.repeat((60000 - 250) / 2 | 0);
      await refused(post(a, { text, replyTo: mine.id }), 'invalid_input');
    }
    assert.deepEqual(await post(a, recall(gone)), first);
    assert.deepEqual([bodies(a).length, await read(a), await head(a)], [signed, before, first.cursor]);
  });

  test(`${kind}：同一次调用重跑不多签一条，重启后也认得出；晚到的重跑不把后来的取消翻回去`, async t => {
    const { a, b, say, post, read, seen } = await talk(t, kind), target = await say(b, '目标'), calls = [newCall(), newCall(), newCall()];
    const said = await post(a, { text: '答', replyTo: target.id }, { id: calls[0] }), up = await post(a, react(target, '👍'), { id: calls[1] });
    await say(a, react(target, '👍', true));
    const doomed = await say(a, '要撤的'), gone = await post(a, recall(doomed), { id: calls[2] });
    await seen(b, gone);
    const signed = bodies(a).length, before = await read(a);
    // 引用的那条后来撤回了，重跑也还是原来那次的结果。
    const replay = async () => {
      assert.deepEqual(await post(a, { text: '答', replyTo: target.id }, { id: calls[0] }), said);
      assert.deepEqual(await post(a, react(target, '👍'), { id: calls[1] }), up);
      assert.deepEqual(await post(a, recall(doomed), { id: calls[2] }), gone);
    };
    await replay();
    const withdrawn = await say(b, recall(target));
    await a.stop();
    await a.start();
    await replay();
    assert.equal(bodies(a).length, signed);
    assert.equal(byId(before, target).reactions, undefined, '取消仍算数');
    for (const node of [a, b]) assert.deepEqual((await read(node)).map(message => message.id), [...before.map(message => message.id), withdrawn.id]);
  });

  test(`${kind}：现在能发才在 interactions 里给入口，单聊不带 mention；证书失效、不再是好友、退群答空的，没要的不答`, async t => {
    const { net, a, b, say, page, group } = await talk(t, kind);
    await say(a, '有历史');
    const answer = async (accept = ALL) => (await page(a, { accept })).interactions;
    const yes = { reply: true, ...(grouped ? { mention: true } : {}), recall: true, reactions: ['👍', '❤️', '😂', '😮', '😢', '🙏'] };
    assert.deepEqual(REACTIONS, yes.reactions);
    assert.deepEqual([await answer(), await answer(['attachments']), await answer(null)], [yes, undefined, undefined]);
    net.clock.pass(49 * HOUR);
    assert.deepEqual([await answer(), await answer(['attachments']), await answer(null)], [{}, undefined, undefined]);
    b.renew(48);
    a.renew(48);
    await a.settled();
    assert.deepEqual(await answer(), yes);
    if (grouped) await a.engine.membership.leaveGroup(group); else net.unfriend(a, b);
    await a.settled();
    assert.deepEqual([await answer(), await answer(['attachments']), await answer(null)], [{}, undefined, undefined]);
    assert.equal((await page(a, { accept: ALL })).messages.length, 1, '历史照读');
  });

  test(`${kind}：引用可以和附件、语音、@ 分享一起发；引文写代写文字，撤回后不带附件`, async t => {
    const { a, b, say, read } = await talk(t, kind), upload = async (name, more) => a.upload({ name, bytes: Buffer.from(name), ...more });
    const target = await say(b, '发来看看');
    const picture = await say(a, { text: '[图片] 图.png\n这张', replyTo: target.id, parts: [{ type: 'text', text: '这张' }, { type: 'image', name: '图.png', upload: await upload('图.png') }] });
    const voice = await say(a, { text: '[语音] 3″', replyTo: target.id, parts: [{ type: 'audio', name: '语音.m4a', duration: 3, upload: await upload('语音.m4a') }] });
    const shared = [{ type: 'text', text: '用 ' }, { type: 'reference', kindTitle: '远程浏览器', symbol: 'globe', title: '书房', machine: 'm1' }];
    const share = await say(a, { text: '用 @书房 · m1', replyTo: target.id, parts: shared });
    const answered = await say(b, { text: '收到', replyTo: picture.id });
    const now = await read(b, ['interactions', 'reference']);
    for (const one of [picture, voice, share]) assert.deepEqual([byId(now, one).replyTo, byId(now, one).mentions, byId(now, one).quote.text], [target.id, [b.root], '发来看看']);
    assert.deepEqual([picture, voice].map(one => byId(now, one).parts.at(-1).type), ['image', 'audio']);
    assert.deepEqual(byId(now, share).parts, shared);
    assert.equal(byId(now, answered).quote.text, '[图片] 图.png 这张');
    await say(a, recall(picture));
    for (const node of [a, b]) for (const accept of [null, ALL]) {
      const after = await read(node, accept);
      assert.deepEqual([byId(after, picture).text, byId(after, picture).parts], ['消息已撤回', undefined]);
      assert.ok(!JSON.stringify(after).includes('图.png'));
    }
  });
}

test('群聊 @：只留发送时在籍的，去重、去掉自己；回复谁就算 @ 了谁，回复自己不算；不在籍的被回复者不写', async t => {
  const { net, a, b, group } = await talk(t, '群聊'), c = await net.node('C', { sessions: true });
  net.befriend(a, c);
  await invite(a, c, group);
  const { say, read } = over(group, [a, b, c]), hers = await say(c, '我说的'), own = await say(a, '我自己的');
  const mentioned = async input => { const sent = await say(a, input); return byId(await read(b), sent).mentions; };
  assert.deepEqual(await mentioned({ text: '@B @C', mentions: [b.root, c.root, b.root, a.root, 'x', `ed25519:${'0'.repeat(64)}`] }), [b.root, c.root]);
  assert.deepEqual(await mentioned({ text: '@B', mentions: [b.root], replyTo: hers.id }), [b.root, c.root]);
  assert.deepEqual(await mentioned({ text: '@C', mentions: [c.root], replyTo: hers.id }), [c.root]);
  assert.equal(await mentioned({ text: '补一句', replyTo: own.id }), undefined);
  await c.engine.membership.leaveGroup(group);
  await until(async () => (await a.engine.membership.getGroup(group)).members.length === 2, 'A 看到 C 退群');
  const late = await over(group, [a, b]).say(a, { text: '她走了 @C', mentions: [c.root], replyTo: hers.id }), message = byId(await read(b), late);
  assert.deepEqual([message.mentions, message.quote], [undefined, { sender: c.root, senderName: titleOf(c.root), text: '我说的' }]);
  // 退了的人发不出改动。
  await refused(over(group, [a, b, c]).post(c, recall(hers)), 'invalid_state');
});

test('群聊：重新入群后撤得了以前的；退群期间别人照样能回应它', async t => {
  const { a, b, group, say, read, seen } = await talk(t, '群聊'), old = await say(b, '上一任期说的');
  await b.engine.membership.leaveGroup(group);
  await until(async () => (await a.engine.membership.getGroup(group)).members.length === 1, 'A 看到 B 退群');
  await over(group, [a, b]).post(a, react(old, '😢'));
  await invite(a, b, group);
  await until(async () => faces(byId(await read(b), old))?.length === 1, 'B 补齐离开期间的回应');
  await seen(a, await over(group, [a, b]).post(b, recall(old)));
  for (const node of [a, b]) assert.equal(byId(await read(node), old).recalled, true);
});

test('单聊：发布结果未知但已进账本，重跑认得出那一条，不另签', async t => {
  const { a, b, say, post, read, seen } = await talk(t, '单聊'), target = await say(b, '目标'), id = newCall();
  a.faults.publish.push({ error: Object.assign(new Error('连接断了'), { code: 'unavailable', effects: 'unknown' }), lands: true });
  await assert.rejects(post(a, react(target, '🙏'), { id }), error => error.effects === 'unknown');
  const signed = bodies(a).length, sent = await post(a, react(target, '🙏'), { id });
  assert.equal(bodies(a).length, signed);
  await seen(b, sent);
  for (const node of [a, b]) assert.deepEqual(faces(byId(await read(node), target)), [['🙏', [a.root]]]);
});

test('群聊：签完入了账、没来得及回结果就断了，重跑给那一条', async t => {
  const { a, b, group, say, read, post } = await talk(t, '群聊'), target = await say(b, '目标'), id = newCall(), { sendText } = a.engine.messages;
  a.engine.messages.sendText = async (...input) => { await sendText(...input); throw new Error('断了'); };
  await assert.rejects(post(a, react(target, '👍'), { id }), error => error.effects === 'unknown');
  await a.stop();
  await a.start();
  const signed = bodies(a).length, sent = await post(a, react(target, '👍'), { id }), messages = await read(a);
  assert.deepEqual([bodies(a).length, messages.at(-1).id, messages.length], [signed, sent.id, 2]);
  assert.equal((await a.engine.membership.getGroup(group)).active, true);
});

// 四样各来一次：引用、@（群里）、撤回、回应与取消。
async function everything({ a, b, group, say }) {
  const theirs = await say(b, '旧版说的'), secret = await say(a, '发错了'), kept = await say(a, '留着');
  return { theirs, secret, kept, reply: await say(a, { text: '引用回复', replyTo: theirs.id }), mention: await say(a, { text: '@旧版 看这里', ...(group ? { mentions: [b.root] } : {}) }),
    gone: await say(a, recall(secret)), up: await say(a, react(theirs, '👍')), heart: await say(a, react(theirs, '❤️')), undone: await say(a, react(theirs, '❤️', true)), last: await say(a, '后面的消息') };
}

test('群里经 B 中转：改动转到 C 那里并生效；状态目录里没有另存索引', async t => {
  const chat = await talk(t, '群聊'), { net, a, b, group } = chat, c = await net.node('C', { sessions: true });
  net.befriend(b, c);
  await invite(b, c, group);
  const { say, read } = over(group, [a, b, c]), sent = await everything({ a, b, group, say });
  const answer = await say(c, { text: '隔着也看得到', replyTo: sent.kept.id }), hers = await say(c, react(sent.kept, '👍'));
  assert.equal(a.friends.has('C'), false, 'A 与 C 只能经 B');
  const [mine, far] = [await read(a), await read(c)], sorted = messages => messages.map(({ cursor, ...message }) => message).toSorted((x, y) => (x.id < y.id ? -1 : 1));
  assert.deepEqual(sorted(far), sorted(mine));
  assert.deepEqual([byId(far, sent.secret).recalled, faces(byId(far, sent.theirs)), byId(far, answer).quote.text, faces(byId(mine, sent.kept))], [true, [['👍', [a.root]]], '留着', [['👍', [c.root]]]]);
  assert.ok(byId(await read(b), hers));
  // 状态目录里没有另存索引：事件日志一行一条原件，别的只有易变状态。
  const [root] = await readdir(join(c.dir, 'roots')), dir = join(c.dir, 'roots', root, 'groups-v2'), [one] = await readdir(dir);
  assert.deepEqual((await readdir(join(dir, one))).toSorted(), ['events.ndjson', 'state.json']);
  assert.ok((await readFile(join(dir, one, 'events.ndjson'), 'utf8')).trim().split('\n').every(line => JSON.parse(line).record.sig));
  await until(async () => (await b.engine.membership.getGroup(group)).members.length === 3, 'B 看到三人');
});

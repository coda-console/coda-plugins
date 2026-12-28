// 引用、@、撤回、回应与旧版混用：旧版一端跑的是 0.8.0、0.9.0 的真实模块（old-modules.mjs），和本版在同一张测试网里真的收发、同步、重启。
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { startGroupEngine } from '../../../plugins/friend-chat/lib/group-engine.mjs';
import { startService } from '../../../plugins/friend-chat/lib/service.mjs';
import { invite, until } from './group-network-host.mjs';
import { ALL, byId, faces, over, react, recall, talk } from './interaction-fixtures.mjs';
import { OLD_VERSIONS, oldModules } from './old-modules.mjs';

const NOW = { startGroupEngine, startService };
const rows = messages => messages.map(({ id, cursor, text }) => ({ id, cursor, text }));
/** 停下、换成 `lib` 那一版、照原来的状态目录再起。 */
async function become(node, lib) {
  await node.stop();
  node.lib = lib;
  await node.start();
  await node.settled();
  await node.service.settled();
}
// 四样各来一次：引用、@（群里）、撤回、回应与取消。
async function everything({ a, b, group, say }) {
  const theirs = await say(b, '旧版说的'), secret = await say(a, '发错了'), kept = await say(a, '留着');
  return { theirs, secret, kept, reply: await say(a, { text: '引用回复', replyTo: theirs.id }), mention: await say(a, { text: '@旧版 看这里', ...(group ? { mentions: [b.root] } : {}) }),
    gone: await say(a, recall(secret)), up: await say(a, react(theirs, '👍')), heart: await say(a, react(theirs, '❤️')), undone: await say(a, react(theirs, '❤️', true)), last: await say(a, '后面的消息') };
}

for (const version of Object.keys(OLD_VERSIONS)) {
  const old = await oldModules(version);

  {
    const kind = '单聊';
    test(`对方是 ${version}（${kind}）：引用与 @ 是普通文字，撤回、回应各多一行，原消息还在，后面照常；它升上来后不用重发就生效`, async t => {
      const chat = await talk(t, kind, { B: { lib: old } }), { a, b, read, head } = chat, sent = await everything(chat);
      const before = await read(b);
      assert.deepEqual(before.map(({ text }) => text), ['旧版说的', '发错了', '留着', '引用回复', '@旧版 看这里', '撤回了一条消息', '回应了 👍', '回应了 ❤️', '取消了回应 ❤️', '后面的消息']);
      assert.ok(before.every(message => !['quote', 'recalled', 'reactions', 'replyTo', 'mentions'].some(key => key in message)));
      const signed = [a.publishes.length, a.signs.length], count = await head(b);
      await become(b, NOW);
      const after = await read(b), mine = await read(a);
      assert.deepEqual(rows(after), rows(before).map(row => (row.id === sent.secret.id ? { ...row, text: '消息已撤回' } : row)), 'ID、顺序、游标不变');
      assert.equal(await head(b), count);
      assert.deepEqual(faces(byId(after, sent.theirs)), [['👍', [a.root]]]);
      assert.deepEqual([byId(after, sent.reply).quote.text, byId(after, sent.mention).mentions], ['旧版说的', kind === '群聊' ? [b.root] : undefined]);
      assert.deepEqual(after.map(({ cursor, ...message }) => message), mine.map(({ cursor, ...message }) => message), '两端一致');
      assert.deepEqual([a.publishes.filter(one => one.kind === 'friend-chat/event').length, a.signs.length], [kind === '群聊' ? 0 : signed[0] - 1, signed[1]], '没有重发');
    });

    test(`新 App 配 ${version}（${kind}）：不答 interactions，改动整条拒绝、什么都不写，其余照常`, async t => {
      const { a, b, page, post, say } = await talk(t, kind, { B: { lib: old } }), first = await say(a, '一'), signed = () => [b.publishes.length, b.signs.length], before = signed();
      assert.equal('interactions' in await page(b, { accept: ALL }), false);
      for (const input of [recall(first), react(first, '👍'), { text: '答', replyTo: first.id }]) await assert.rejects(post(b, input), { effects: 'none' });
      assert.deepEqual(signed(), before);
      await say(b, '照常');
    });

    test(`本版的状态目录退回 ${version} 再升上来（${kind}）：不报错、不丢消息，退回期间的也在，四样照旧`, async t => {
      const chat = await talk(t, kind), { a, b, say, read, head } = chat, sent = await everything(chat), before = await read(b);
      await become(b, old);
      assert.deepEqual(rows(await read(b)).map(({ id, cursor }) => [id, cursor]), before.map(({ id, cursor }) => [id, cursor]));
      assert.equal(byId(await read(b), sent.secret).text, '发错了', '旧版读的是原件');
      const while1 = await say(b, '退回期间我说的'), while2 = await say(a, react(while1, '😂')), while3 = await say(a, recall(sent.kept));
      await become(b, NOW);
      const after = await read(b);
      assert.deepEqual(rows(after).slice(0, before.length), rows(before).map(row => (row.id === sent.kept.id ? { ...row, text: '消息已撤回' } : row)));
      assert.deepEqual(after.slice(before.length).map(({ id }) => id), [while1.id, while2.id, while3.id]);
      assert.deepEqual([faces(byId(after, while1)), faces(byId(after, sent.theirs)), await head(b)], [[['😂', [a.root]]], [['👍', [a.root]]], after.at(-1).cursor]);
      await say(b, react(sent.last, '🙏'));
      assert.deepEqual(faces(byId(await read(a), sent.last)), [['🙏', [b.root]]]);
    });
  }

  test(`好友是 ${version}：群不再互通，邀请直接说明要对方升级；单聊照常；它升上来后照常入群`, async t => {
    const { net, a, b, say } = await talk(t, '单聊', { B: { lib: old } }), { group } = await a.engine.createGroup({ title: '群' });
    await until(() => a.engine.listInvitees()[0]?.outdated, 'A 认出 B 是旧版');
    await assert.rejects(a.engine.inviteFriend(group, { author: b.root }), error => error.code === 'invalid_state' && /升级/.test(error.message));
    await say(a, '单聊照常');
    await become(b, NOW);
    net.touch(a);
    await until(() => !a.engine.listInvitees()[0].outdated, 'B 升上来了');
    await invite(a, b, group);
  });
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
    await until(async () => (await b.engine.getGroup(group)).members.length === 3, 'B 看到三人');
  });

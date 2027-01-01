// 群的共用清单（friend-chat/shared@1）：收哪些用状态机加纯函数逐条核对；两台之间一致、找会话与谁能读经真实的流。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fromOwner } from '../../../plugins/friend-chat/lib/access.mjs';
import { eventHash, signerOf } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { REPLY_MIME, sharedItems } from '../../../plugins/friend-chat/lib/group-shared.mjs';
import { createGroupState } from '../../../plugins/friend-chat/lib/group-state.mjs';
import { arrived, bytesOf, get, sha } from './attachment-fixtures.mjs';
import { chain, feed, KA, KB, KC, KD } from './group-fixtures.mjs';
import { recall, talk } from './interaction-fixtures.mjs';

const SHARED = 'friend-chat/shared@1', HOLDER = '9f0c0a9e-6d0b-4a4c-9a36-0c4b8ae7e0d1';
const target = (id, more) => ({ kind: 'remote-browser/browser@1', id, holder: HOLDER, ...more });
const reference = (to, more) => ({ type: 'reference', kindTitle: '远程浏览器', symbol: 'globe', title: '浏览器', machine: 'mini', ...(to ? { target: to } : {}), ...more });
// 一条只有这些引用的消息，正文与片段对得上。
const pointing = (...parts) => ({ text: parts.map(part => `@${part.title} · ${part.machine}`).join(''), parts });
const attachment = (name, mime, more) => ({ type: 'file', name, size: 3, sha256: sha(name), mime, ...more });
const attached = (...attachments) => ({ text: '[文件]', attachments });
const pointer = ({ sha256 }) => ({ path: sha256, sha256 });
// 与 1.md 内容相同、另起了名字的快照。
const renamed = attachment('改名.md', REPLY_MIME, { sha256: sha('1.md') });
const X = target('x'), Y = target('y');

// 每例 `say({ a, b, c, d, put, undo })` 依次入账，给新的在前的 `[谁, target 的 id 或文件名]`。
const CASES = [
  ['不同的东西新的在前，快照每个附件各一项', ({ a, b, put }) => {
    put(a, pointing(reference(X)));
    put(b, attached(attachment('1.md', REPLY_MIME), attachment('2.md', REPLY_MIME)));
    put(a, pointing(reference(Y)));
  }, [['a', 'y'], ['b', '1.md'], ['b', '2.md'], ['a', 'x']]],
  ['撤回的不列', ({ a, put, undo }) => { put(a, attached(attachment('1.md', REPLY_MIME))); undo(a, put(a, pointing(reference(X)))); undo(a, put(a, attached(attachment('2.md', REPLY_MIME)))); }, [['a', '1.md']]],
  ['最近一条撤回了，更早的一条顶上，排在它自己的位置', ({ a, put, undo }) => {
    put(a, pointing(reference(X)));
    put(a, pointing(reference(Y)));
    undo(a, put(a, pointing(reference(X))));
  }, [['a', 'y'], ['a', 'x']]],
  ['同一作者重复分享只留最近一条；kind、id、holder 有一样不同就是另一样', ({ a, put }) => {
    put(a, pointing(reference(X)));
    put(a, pointing(reference(target('x', { kind: 'android/device@1' }))));
    put(a, pointing(reference(target('x', { holder: HOLDER.replace('9f', '8e') }))));
    put(a, pointing(reference(Y)));
    put(a, pointing(reference(X, { title: '改了名' })));
  }, [['a', 'x'], ['a', 'y'], ['a', 'x'], ['a', 'x']]],
  ['两人分享同一样各算一项', ({ a, b, put }) => { put(a, pointing(reference(X))); put(b, pointing(reference(X))); }, [['b', 'x'], ['a', 'x']]],
  ['同一作者重复发内容相同的快照只留最近一条；内容不同各算一项', ({ a, put }) => {
    put(a, attached(attachment('1.md', REPLY_MIME)));
    put(a, attached(attachment('2.md', REPLY_MIME)));
    put(a, attached(renamed));
  }, [['a', '改名.md'], ['a', '2.md']]],
  ['重复的快照最近一条撤回了，更早的一条顶上', ({ a, put, undo }) => {
    put(a, attached(attachment('1.md', REPLY_MIME)));
    put(a, attached(attachment('2.md', REPLY_MIME)));
    undo(a, put(a, attached(renamed)));
  }, [['a', '2.md'], ['a', '1.md']]],
  ['两人发同一份快照各算一项', ({ a, b, put }) => { for (const by of [a, b]) put(by, attached(attachment('1.md', REPLY_MIME))); }, [['b', '1.md'], ['a', '1.md']]],
  ['同一条消息里重复引用算一项', ({ a, put }) => put(a, pointing(reference(X), reference(Y), reference(X))), [['a', 'x'], ['a', 'y']]],
  ['只是提到的、普通文件与图片不收', ({ a, put }) => {
    put(a, pointing(reference()));
    put(a, attached(attachment('笔记.md', 'text/markdown'), attachment('a.jpg', 'image/jpeg', { type: 'image' }), attachment('无.md')));
  }, []],
  ['图片、视频、语音带快照的 mime 也不收', ({ a, put }) => put(a, attached(...['image', 'video', 'audio'].map(type => attachment(type, REPLY_MIME, { type })))), []],
  ['不合格的引用丢掉；剩下的与正文对不上就整条不列，与消息页一样', ({ a, put }) => {
    put(a, { ...pointing(reference(X)), parts: [reference(X), reference(Y, { grant: 'g' })] });
    put(a, pointing(reference(Y), reference(target('z', { extra: 1 }))));
  }, [['a', 'x']]],
  ['拉黑的人发的不列', ({ b, c, put }) => { put(c, pointing(reference(X))); put(b, pointing(reference(X))); }, [['c', 'x']], { blocked: [KB] }],
  ['退群的人发的不列', ({ b, c, put, leave }) => { put(b, pointing(reference(Y))); put(c, pointing(reference(X))); leave(c); }, [['b', 'y']]],
  ['重新入群后以前发的重新列出，签于退群之后的仍作废', ({ a, c, put, leave, join }) => {
    put(c, pointing(reference(X)));
    // 比退群事件先到，签名时间却在它之后。
    put(c.draft('text', pointing(reference(Y)), { at: 1_800_000_000_000 }));
    leave(c);
    join(a, c);
  }, [['c', 'x']]],
  ['本人不在群里给空清单', ({ a, b, put, leave }) => { put(a, pointing(reference(X))); put(b, pointing(reference(X))); leave(a); }, []],
];
for (const [name, say, expected, { blocked = [] } = {}] of CASES) test(`收录：${name}`, () => {
  const { records, a, b, c, d } = chain(), state = createGroupState(records[0].body.group), letters = new Map([[KA, 'a'], [KB, 'b'], [KC, 'c'], [KD, 'd']]);
  feed(state, ...records);
  const take = record => { state.accept(record, signerOf(record)); return record; };
  const put = (by, fields) => take(fields ? by.sign('text', fields) : by);
  say({ a, b, c, d, put, leave: by => take(by.sign('leave')), join: (from, by) => take(by.sign('join', { admitHash: eventHash(take(from.sign('admit', { invitee: by.author }))) })),
    undo: (by, record) => put(by, { text: '撤', about: { message: `${record.author}/${eventHash(record)}`, change: 'recall' } }) });
  const { items } = sharedItems(state.current({ blocked: new Set(blocked) }), { members: state.members(), self: KA, pointer });
  assert.deepEqual(items.map(one => [letters.get(one.author), one.reference?.target.id ?? one.file.name]), expected);
});

// 每条消息一份快照，各带 8 KiB 的附加内容。
const pages = count => {
  const messages = Array.from({ length: count }, (_, i) => ({ id: `m${i}`, author: KA, at: count - i, text: '[文件]', attachments: [attachment(`${i}.md`, REPLY_MIME, { thumb: 'x'.repeat(8192) })] }));
  return { messages, page: sharedItems(messages, { members: [{ author: KA }], self: KA, pointer }) };
};
test('收录：放不下一页的字节预算时只丢最旧的，带 more', () => {
  const { messages, page } = pages(200), { items } = page, size = Buffer.byteLength(JSON.stringify(page));
  assert.ok(size <= 768 * 1024 && size > 750 * 1024, String(size));
  assert.deepEqual(items.map(one => one.message), messages.slice(0, items.length).map(one => one.id));
  assert.equal(page.more, true);
});
test('收录：都放得下就不带 more', () => {
  const { page } = pages(50);
  assert.deepEqual([page.items.length, Object.keys(page)], [50, ['items']]);
});

/** 照客户端那样读 `session` 那个群的清单。 */
const list = async (node, session, caller = { role: 'client', device: 'phone', principal: { owner: true } }) => {
  const [{ id }] = await node.host.coda.list(SHARED, { scope: 'local' });
  const response = await node.host.stream({ kind: SHARED, id }, 'list', new Request(`http://stream/?${new URLSearchParams({ session })}`), { caller });
  return (await response.json()).items;
};
const sessionId = async (node, key) => (await node.sessions())[key].id;
const refused = (promise, code) => assert.rejects(promise, { code, effects: 'none' });

test('两台各发引用与快照：双方读到同样的条目与顺序，片段与消息页一样，快照经附件服务取得到内容；撤回后两边都没了', async t => {
  const { a, b, key, say, read, seen, post } = await talk(t), bytes = Buffer.from('# 回复'), mine = reference(X), theirs = reference(Y);
  const snapshot = async (node, name) => ({ text: `[文件] ${name}`, parts: [{ type: 'file', name, upload: await node.upload({ name, bytes, mime: REPLY_MIME }) }] });
  const sent = [await say(a, pointing(mine)), await say(b, pointing(theirs)), await say(a, await snapshot(a, 'a.md')), await say(b, await snapshot(b, 'b.md'))];
  const plain = items => items.map(({ file: { blob, ...file } = {}, ...one }) => ({ ...one, file }));
  const lists = [];
  for (const node of [a, b]) {
    const items = await list(node, await sessionId(node, key(node))), messages = await read(node, ['reference', 'attachments']);
    assert.deepEqual(items.map(one => one.message), sent.map(one => one.id).reverse());
    assert.deepEqual(items.map(({ author, at, message, ...one }) => [author, new Date(at).toISOString(), message, Object.values(one)]),
      messages.toReversed().map(one => [one.sender, one.createdAt, one.id, one.parts]));
    for (const { file } of items.slice(0, 2)) {
      await arrived(node, file.blob);
      assert.deepEqual(await bytesOf(await get(node, file.blob)), bytes);
    }
    lists.push(plain(items));
  }
  assert.deepEqual(lists[0], lists[1]);
  await seen(b, await post(a, recall(sent[2])));
  for (const node of [a, b]) assert.deepEqual((await list(node, await sessionId(node, key(node)))).map(one => one.message), [sent[3], sent[1], sent[0]].map(one => one.id));
});

test('按会话记录 ID 找群：启动后才有的群也认得；没在这台发布的、认不出的、已撤下的、关了显示之后的（撤下失败也一样）都答 not_found', async t => {
  const { a, b, key, say } = await talk(t), message = await say(a, pointing(reference(X)));
  const { group: later } = await a.engine.membership.createGroup({ title: '后建的' });
  await a.service.settled();
  const old = await sessionId(a, key(a));
  const added = await sessionId(a, `${a.root}:${later}`);
  assert.deepEqual(await list(a, added), []);
  await a.engine.membership.leaveGroup(later);
  await a.service.settled();
  await refused(list(a, added), 'not_found');
  for (const id of [await sessionId(b, key(b)), key(a), '']) await refused(list(a, id), 'not_found');
  const { replace } = a.coda;
  a.coda.replace = async () => { throw new Error('写不进去'); };
  await a.host.setSettings({ 'friend-chat.provideSessions': false });
  await a.service.settled();
  assert.equal(await sessionId(a, key(a)), old, '没撤下来');
  await refused(list(a, old), 'not_found');
  a.coda.replace = replace;
  await a.host.setSettings({ 'friend-chat.provideSessions': true });
  await a.service.settled();
  assert.deepEqual((await list(a, await sessionId(a, key(a)))).map(one => one.message), [message.id]);
});

test('一个群的会话记录写失败，到重试成功之前两个群的清单都读得到', async t => {
  const { net, a, key, say, group } = await talk(t), message = await say(a, pointing(reference(X)));
  const { group: other } = await a.engine.membership.createGroup({ title: '另一个' });
  await a.service.settled();
  const ids = [await sessionId(a, key(a)), await sessionId(a, `${a.root}:${other}`)], { put, replace } = a.coda, failed = [];
  const readable = async () => assert.deepEqual((await Promise.all(ids.map(id => list(a, id)))).map(items => items.map(one => one.message)), [[message.id], []]);
  const title = async () => (await a.sessions())[key(a)].spec.title;
  a.coda.put = async (ref, value) => { if (ref.key === key(a)) { failed.push('put'); throw new Error('写不进去'); } return put(ref, value); };
  a.coda.replace = async () => { failed.push('replace'); throw new Error('写不进去'); };
  await a.engine.membership.updateTitle(group, '改名');
  await a.service.settled();
  assert.equal(failed[0], 'put');
  assert.equal(await title(), '群');
  await readable();
  Object.assign(a.coda, { put, replace });
  await net.clock.advance(60_000);
  await a.service.settled();
  assert.equal(await title(), '改名');
  await readable();
});

const FRIEND = { author: KB, machine: KC, channel: 'link:B', scope: 's' }, CLIENT = { role: 'client', principal: { owner: true } };
for (const [who, caller, allowed] of [
  ['机主自己的客户端', CLIENT, true],
  ['机主的其他机器转来的', { ...CLIENT, machine: 'elsewhere' }, true],
  ['本插件自己', { plugin: 'friend-chat' }, true],
  ['没有 principal 的宿主内部调用', { local: true }, true],
  ['不带 caller 的', undefined, true],
  ['别的插件', { ...CLIENT, plugin: 'other' }, false],
  ['好友', { friend: FRIEND }, false],
  ['委托好友', { ...CLIENT, delegatedFriend: FRIEND }, false],
  ['访客', { ...CLIENT, principal: { owner: false } }, false],
  ['访客经机主的其他机器转来的', { ...CLIENT, machine: 'elsewhere', principal: { owner: false } }, false],
]) test(`只给机主本人：${who}${allowed ? '放行' : '拒绝'}`, () => assert.equal(fromOwner(caller), allowed));

test('清单接了「只给机主本人」的检查：机主的其他机器转来的照答，好友答 forbidden', async t => {
  const { a, key } = await talk(t), session = await sessionId(a, key(a));
  assert.deepEqual(await list(a, session, { ...CLIENT, machine: 'elsewhere' }), []);
  await refused(list(a, session, { friend: FRIEND }), 'forbidden');
});

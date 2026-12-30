// 收到带附件的消息之后：会话读得出媒体片段、后台自动取回、附件服务按有没有取到应答，单聊与群聊同一套。
// 几台真实的 startGroupEngine + startService 经 group-network-host.mjs 的隧道相连，时钟由测试推进。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { EVENT_KIND, buildMessageEvent, parseEventRecord } from '../../../plugins/friend-chat/lib/envelope.mjs';
import { dmConversationId } from '../../../plugins/friend-chat/lib/identity.mjs';
import { createStore } from '../../../plugins/friend-chat/lib/store.mjs';
import { answer, arrived, bytesOf, convOf, get, groupOf, keyOf, messages, network, sha } from './attachment-fixtures.mjs';
import { GROUP_EVENT_KIND, eventHash, eventId } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { groupNetwork, until } from './group-network-host.mjs';

const exported = async (node, group) => (await createGroupStore(node.dir, node.root).exportEvents(group, { limit: 100 })).events;

const PROVIDE = 'friend-chat.provideSessions', SOON = '正在取回', AWAY = '等对方的电脑上线后取回';
/** `from` 把 `bytes` 接管成发给 `to`（`{ peer }` 或 `{ group }`）的附件，给描述。 */
async function attach(from, to, bytes, { type = 'image', name = 'a.jpg', mime = 'image/jpeg', preview, ...more } = {}) {
  const path = join(from.dir, `upload-${sha(bytes).slice(0, 8)}`);
  await writeFile(path, bytes);
  const one = { type, name, mime, ...more, ...await from.engine.attachments.takeInAttachment({ ...(to.group ? to : { conv: dmConversationId(from.root, to.peer) }), path }) };
  if (preview) { const { sha256, size } = await attach(from, to, preview); one.preview = { sha256, size, mime: 'image/jpeg' }; }
  return one;
}
let serial = 0;
/** 单聊消息直接进账本，不经 `post`；`patch(body)` 改正文（坏描述、旧版），`tell: false` 只写不通知。 */
async function send(net, from, to, attachments, { id = `m${++serial}`, text = '[图片] a.jpg', caption, machine = from.machine, patch = body => body, tell = true } = {}) {
  const { recordId, body } = buildMessageEvent({ conv: convOf(from, to), id, sentAt: net.clock.now() + ++serial, text, ...(attachments ? { caption, attachments, machine } : {}) });
  net.events.push({ kind: EVENT_KIND, author: from.root, id: recordId, version: net.clock.now() + serial, body: patch(body), audience: [to.root] });
  if (tell) await deliver(net, to);
  return `${from.root}/${id}`;
}
async function deliver(net, node) { net.touch(node); await node.settled(); await node.service.settled(); }
const blobOf = async (node, other, index = -1, part = -1) => (await messages(node, other)).at(index).parts.at(part).blob;
const dials = (net, node) => net.tunnels.filter(one => one.from === node.name);
const pause = () => new Promise(resolve => setTimeout(resolve, 30));
const heldBy = async (node, sha256) => (await stat(join(node.dir, 'group-attachments', 'partial', sha256)).catch(() => null))?.size ?? 0;
const sentIn = tunnel => tunnel.trace.filter(([from, kind]) => from === 'target' && kind === 'data').reduce((sum, [, , n]) => sum + n, 0);
/** 给到约 40 万字节、`node` 都写下之后断开。 */
const cutHalfway = (node, sha256) => async ({ from, offset, chunk }) => {
  if (from !== 'target' || offset < 400_000) return chunk;
  await until(async () => await heldBy(node, sha256) > offset - 1024, '前面的都写下了');
  return 'cut';
};
/** 只认单聊、群两种对话的同一段用例：`talk(from, to)` 准备好对话，给 `{ to: 接管去处, other: 会话 key 的另一半, say(attachments, options) }`。 */
const talks = {
  单聊: async (net, a, b) => ({ where: { peer: b.root }, other: a, say: (attachments, options) => send(net, a, b, attachments, options) }),
  群聊: async (net, a, b) => {
    const group = await groupOf(a, b);
    return { where: { group }, other: group, async say(attachments, { text = '[图片] a.jpg', caption } = {}) {
      await a.engine.messages.sendText(group, text, undefined, attachments ? { attachments, caption } : {});
      const size = (await b.texts(group)).length;
      await until(async () => (await b.texts(group)).length > size || (await b.texts(group)).at(-1) === text, 'B 收到');
      await b.service.settled();
    } };
  },
};

for (const [name, prepare] of Object.entries(talks)) {
  test(`${name}：图片、视频、文件、语音都读得出媒体片段，不打开对话也自动取回，字节一致；纯文字消息与以前一字不差`, async t => {
    const [net, a, b] = await network(t, ['A', 'B']), { where, other, say } = await prepare(net, a, b);
    const [photo, video, pdf, voice, cover, small] = Array.from({ length: 6 }, (_, i) => randomBytes(20_000 + i));
    const image = await attach(a, where, photo, { width: 4, height: 3, thumb: 'QUJD', preview: small });
    const list = [image, await attach(a, where, video, { type: 'video', name: 'v.mp4', mime: 'video/mp4', duration: 2.5, preview: cover }),
      await attach(a, where, pdf, { type: 'file', name: 'notes.pdf', mime: 'application/pdf' })];
    await say(undefined, { text: '先说一句' });
    await say(list, { text: '[图片] a.jpg\n[视频] v.mp4\n[文件] notes.pdf\n看这些', caption: '看这些' });
    await say([await attach(a, where, voice, { type: 'audio', name: '语音.m4a', mime: 'audio/mp4', duration: 12 })], { text: '[语音] 12″' });

    const [plain, media, spoken] = await messages(b, other);
    assert.deepEqual(plain.parts, [{ type: 'text', text: '先说一句' }]);
    assert.equal(media.text, '[图片] a.jpg\n[视频] v.mp4\n[文件] notes.pdf\n看这些', '代写文字原样');
    assert.deepEqual(media.parts.map(part => part.text ?? `${part.type} ${part.name}`), ['看这些', 'image a.jpg', 'video v.mp4', 'file notes.pdf']);
    const { blob, preview, ...rest } = media.parts[1];
    assert.deepEqual(rest, { type: 'image', name: 'a.jpg', size: photo.length, mime: 'image/jpeg', width: 4, height: 3, thumb: 'QUJD' });
    assert.deepEqual([blob.owner, blob.size, blob.sha256], [TEST_OWNER, photo.length, sha(photo)]);
    assert.deepEqual([preview.sha256, preview.mime], [sha(small), 'image/jpeg']);
    assert.deepEqual(spoken.parts.map(part => [part.type, part.duration]), [['audio', 12]], '没有附言就没有文字片段');

    for (const [at, bytes] of [[blob, photo], [preview, small], [media.parts[2].blob, video], [media.parts[2].preview, cover], [media.parts[3].blob, pdf], [spoken.parts[0].blob, voice]]) {
      await arrived(b, at);
      assert.deepEqual(await bytesOf(await get(b, at)), bytes);
    }
    assert.equal(dials(net, b).length, 6, '一份只取一次');
    assert.deepEqual(dials(net, a), [], '自己发的不取');
    assert.deepEqual((await messages(b, other)).map(message => message.id), [plain, media, spoken].map(message => message.id));
  });

  test(`${name}：取到一半断了，过 5 秒从断处接着取；插件重启后也接着取`, async t => {
    const [net, a, b] = await network(t, ['A', 'B']), { where, other, say } = await prepare(net, a, b);
    const [one, two] = [randomBytes(1_000_000), randomBytes(1_000_001)];
    net.wire = cutHalfway(b, sha(one));
    await say([await attach(a, where, one)]);
    await until(() => dials(net, b).at(-1)?.events.some(([kind]) => kind === 'cut'), '断了');
    await until(async () => (await answer(b, await blobOf(b, other)))[2] === AWAY, '断了就等下次');
    net.wire = null;
    const held = await heldBy(b, sha(one));
    await net.clock.advance(5000);
    await arrived(b, await blobOf(b, other));
    assert.ok(held > 300_000 && sentIn(dials(net, b).at(-1)) < one.length - held + 1024, '第二次只补了剩下的');

    net.wire = cutHalfway(b, sha(two));
    await say([await attach(a, where, two)]);
    await until(async () => (await answer(b, await blobOf(b, other)))[2] === AWAY, '又断了');
    await b.stop();
    net.wire = null;
    const count = dials(net, b).length, left = await heldBy(b, sha(two));
    await b.start();
    await arrived(b, await blobOf(b, other), '重启后没推时钟也接着取');
    assert.deepEqual(await bytesOf(await get(b, await blobOf(b, other))), two);
    assert.equal(dials(net, b).length, count + 1);
    assert.ok(sentIn(dials(net, b).at(-1)) < two.length - left + 1024);
  });

  test(`${name}：开隧道被限速（busy）：App 一直听到「正在取回」，半秒后就取到`, async t => {
    const [net, a, b] = await network(t, ['A', 'B']), { where, other, say } = await prepare(net, a, b);
    const open = b.coda.openTunnel;
    let refused = 0;
    b.coda.openTunnel = async () => { refused++; throw Object.assign(new Error('隧道被拒：busy'), { code: 'busy', effects: 'none' }); };
    await say([await attach(a, where, randomBytes(100))]);
    await until(() => refused === 1, '撞上限速');
    await pause();
    const blob = await blobOf(b, other);
    assert.deepEqual(await answer(b, blob), [409, 'not_ready', SOON]);
    b.coda.openTunnel = open;
    await net.clock.advance(500);
    await arrived(b, blob);
  });
}

test('好友不在线：App 听到「等对方上线」，退避重试；别的好友照常取；好友回来随 Accord 变化立即取，不等退避到点', async t => {
  const [net, me, off, on] = await network(t, ['M', 'Off', 'On']);
  net.offline(off);
  for (const n of [1, 2, 3]) await send(net, off, me, [await attach(off, { peer: me.root }, randomBytes(100 + n))]);
  await send(net, on, me, [await attach(on, { peer: me.root }, randomBytes(200))]);
  await arrived(me, await blobOf(me, on), '在线的那位不受影响');
  await until(async () => (await answer(me, await blobOf(me, off)))[2] === AWAY, '说清在等什么');
  const tries = () => net.tunnels.filter(one => one.route[0] === 'Off').length;
  assert.equal(tries(), 1, '一位不在线，三份附件一起等，不挨个拨');
  // 之后三份都在了，每轮同时试两份。
  for (const [wait, total] of [[4999, 1], [1, 3], [9999, 3], [1, 5], [20_000, 7], [40_000, 9], [60_000, 11], [60_000, 13]]) {
    await net.clock.advance(wait);
    await until(() => tries() === total && net.active.size === 0, `推进 ${wait} 后试过 ${total} 次`);
    await pause();
    assert.equal(tries(), total);
  }
  net.online(off);
  net.clock.pass(5000);
  await deliver(net, me);
  for (const index of [0, 1, 2]) await arrived(me, await blobOf(me, off, index), '回来就取');
});

test('一位好友的大文件停着不动：别人的照常取，同一人后来的小件照样来、大件要等；停满一分钟断开，之后接着取', async t => {
  const [net, me, slow, other] = await network(t, ['M', 'Slow', 'Other']), big = randomBytes(3_000_000), small = randomBytes(500);
  net.wire = async ({ tunnel, from, offset, chunk }) => (from === 'target' && offset > 60_000 && tunnel.path[1] === slow ? new Promise(() => {}) : chunk);
  await send(net, slow, me, [await attach(slow, { peer: me.root }, big)]);
  await until(async () => await heldBy(me, sha(big)) > 0, '取了一些就停住');
  assert.deepEqual(await answer(me, await blobOf(me, slow)), [409, 'not_ready', SOON]);
  await send(net, slow, me, [await attach(slow, { peer: me.root }, randomBytes(50_000), { preview: small })]);
  await send(net, slow, me, [await attach(slow, { peer: me.root }, randomBytes(2_100_000))]);
  await send(net, other, me, [await attach(other, { peer: me.root }, randomBytes(50_000))]);
  await arrived(me, await blobOf(me, other), '别人的照常');
  await arrived(me, await blobOf(me, slow, 1), '小件照样来');
  assert.equal((await answer(me, await blobOf(me, slow)))[0], 409, '同一人的大件一次一个');
  net.wire = null;
  await net.clock.advance(60_000);
  await until(async () => (await answer(me, await blobOf(me, slow, 0)))[2] === AWAY, '停满一分钟算断了');
  await net.clock.advance(5000);
  for (const index of [0, 2]) await arrived(me, await blobOf(me, slow, index), '接着取完');
});

test('先预览图后原件：预览图没到，原件不开始', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), held = [];
  net.wire = ({ from, chunk }) => (from === 'target' ? new Promise(resolve => { held.push(() => resolve(chunk)); }) : chunk);
  await send(net, a, b, [await attach(a, { peer: b.root }, randomBytes(5000), { preview: randomBytes(300) })]);
  await until(() => held.length === 1, '第一条流');
  await pause();
  assert.equal(net.tunnels.length, 1);
  net.wire = null;
  held[0]();
  const { blob, preview } = (await messages(b, a))[0].parts[0];
  await arrived(b, blob);
  assert.deepEqual(await answer(b, preview), [200]);
  assert.deepEqual(net.tunnels.map(one => sentIn(one) > 5000), [false, true]);
});

test('同时取的有上限：六位好友的原件至多四份一起取，取完一份补上下一位', async t => {
  const names = ['B', 'C', 'D', 'E', 'F', 'G'], [net, me, ...friends] = await network(t, ['M', ...names]), gates = new Map();
  net.wire = ({ tunnel, from, chunk }) => {
    if (from !== 'target') return chunk;
    if (!gates.has(tunnel)) { let open; gates.set(tunnel, { wait: new Promise(resolve => { open = resolve; }), open }); }
    return gates.get(tunnel).wait.then(() => chunk);
  };
  for (const one of friends) await send(net, one, me, [await attach(one, { peer: me.root }, randomBytes(100))]);
  await until(() => gates.size === 4, '四份在取');
  await pause();
  assert.equal(net.tunnels.length, 4);
  [...gates.values()][0].open();
  await until(() => gates.size === 5, '空出一个就补上');
  for (const seen of [5, 6]) { await until(() => gates.size >= seen, '接着补'); for (const gate of gates.values()) gate.open(); }
  for (const one of friends) await arrived(me, await blobOf(me, one));
});

test('大小或摘要与描述不符的不收，答取不到；对方明确没有的也一样，隔 6 小时再试一次', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), bytes = randomBytes(1000), good = await attach(a, { peer: b.root }, bytes);
  await send(net, a, b, [{ ...good, size: 999 }]);
  await until(async () => (await answer(b, await blobOf(b, a)))[0] === 404, '大小不符');
  assert.equal(sentIn(dials(net, b)[0]) < 1200, true);
  assert.equal(await heldBy(b, good.sha256), 0);

  const other = await attach(a, { peer: b.root }, randomBytes(2000));
  net.wire = ({ from, offset, chunk }) => (from === 'target' && offset > 0 ? Buffer.alloc(chunk.length) : chunk);
  await send(net, a, b, [other]);
  await until(async () => (await answer(b, await blobOf(b, a)))[0] === 404, '摘要不符');
  net.wire = null;

  const missing = randomBytes(300), late = { type: 'file', name: 'x', size: 300, sha256: sha(missing) };
  await send(net, a, b, [late, good]);
  await until(async () => (await answer(b, await blobOf(b, a, -1, 0)))[0] === 404, '对方说没有');
  await arrived(b, await blobOf(b, a, -1, 1), '不耽误同一条里别的');
  const count = net.tunnels.length;
  await attach(a, { peer: b.root }, missing);
  await deliver(net, b);
  await net.clock.advance(6 * 3_600_000 - 1);
  await pause();
  assert.equal(net.tunnels.length, count, '没到时候不问，Accord 变了也不问');
  await net.clock.advance(1);
  await arrived(b, await blobOf(b, a, -1, 0), '到时候再问就有了');
});

test('描述逐项校验：坏的丢掉，文字和好的照常；全坏就只剩文字，与没有附件的消息读出来一样', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), good = await attach(a, { peer: b.root }, randomBytes(100));
  const bad = [null, { ...good, type: 'exe' }, { ...good, sha256: 'x' }, { ...good, size: 0 }, { ...good, size: 105 * 1024 * 1024 }, { ...good, thumb: 'x'.repeat(8193) }];
  await send(net, a, b, [good], { patch: body => ({ ...body, attachments: [...bad, good] }) });
  assert.deepEqual((await messages(b, a)).at(-1).parts.map(part => part.name), ['a.jpg']);
  await send(net, a, b, [good], { patch: body => ({ ...body, attachments: bad }) });
  await send(net, a, b, [good], { patch: body => ({ ...body, attachments: 'x' }) });
  const [, dropped, odd] = await messages(b, a);
  for (const message of [dropped, odd]) assert.deepEqual([message.text, 'parts' in message], ['[图片] a.jpg', false]);

  const group = await groupOf(a, b);
  const { sha256, size } = await attach(a, { group }, randomBytes(50));
  // 绕过发送一侧的校验，直接签出带坏描述的群事件：对方版本不同或有意为之。
  const [{ termHash }] = (await exported(a, group)).filter(({ body }) => body.type === 'create').map(record => ({ termHash: eventHash(record) }));
  const event = { author: a.root, kind: GROUP_EVENT_KIND, version: net.clock.now() + 1000, body: { v: 2, group, type: 'text', termHash, text: '[文件] n', attachments: [...bad, { type: 'file', name: 'n', size, sha256 }] } };
  const { record } = await a.coda.call({ kind: 'coda/accord@1', id: 'local' }, 'sign', { kind: event.kind, id: eventId(event), body: event.body, version: event.version, expectAuthor: a.root });
  const suffix = `/${['link:B', 'coda-tailnet/test', 'friend-chat/group-sync@1', b.syncRecordId].map(encodeURIComponent).join('/')}/streams/sync`;
  assert.deepEqual((await (await a.open({ suffix, body: JSON.stringify({ op: 'push', group, events: [record] }) })).json()).results, ['accepted']);
  await until(async () => (await b.texts(group)).includes('[文件] n'), 'B 收到');
  assert.deepEqual((await messages(b, group)).at(-1).parts.map(part => part.name), ['n']);
  await arrived(b, await blobOf(b, group));
});

test('关掉「在这台上显示好友对话」：正在取的立即停、新的不取；重新打开后补收消息、补取', async t => {
  const [net, a, b] = await network(t, ['A', 'B'], { B: { settings: { [PROVIDE]: true } } }), one = randomBytes(1_000_000);
  net.wire = ({ from, offset, chunk }) => (from === 'target' && offset > 400_000 ? new Promise(() => {}) : chunk);
  await send(net, a, b, [await attach(a, { peer: b.root }, one)]);
  await until(async () => await heldBy(b, sha(one)) > 0, '取到一半');
  const blob = await blobOf(b, a);
  await b.host.setSettings({ [PROVIDE]: false });
  await until(() => net.active.size === 0, '停了');
  net.wire = null;
  await send(net, a, b, [await attach(a, { peer: b.root }, randomBytes(100))]);
  await net.clock.advance(120_000);
  await pause();
  assert.equal(dials(net, b).length, 1);
  assert.equal((await answer(b, blob))[0], 409);
  await b.host.setSettings({ [PROVIDE]: true });
  await until(async () => Boolean((await b.sessions())[keyOf(b, a)]), '会话回来了');
  for (const index of [0, 1]) await arrived(b, await blobOf(b, a, index), '补取');
});

test('关掉显示时会话投影正卡在写入：不等它写完，在取的立即断开，也不再新取', async t => {
  const [net, b, a, c] = await network(t, ['B', 'A', 'C'], { B: { settings: { [PROVIDE]: true } } });
  net.wire = ({ from, chunk }) => (from === 'target' ? new Promise(() => {}) : chunk);
  await send(net, a, b, [await attach(a, { peer: b.root }, randomBytes(100))]);
  await until(() => net.active.size === 1, 'A 的在取');
  // C 不在线，它的那份在退避；随后一条新消息让投影卡在写会话记录上。
  net.offline(c);
  await send(net, c, b, [await attach(c, { peer: b.root }, randomBytes(101))]);
  await until(async () => (await answer(b, await blobOf(b, c)))[2] === AWAY, 'C 的在退避');
  const { put } = b.coda;
  let release;
  const stuck = new Promise(resolve => { release = resolve; });
  let writing = 0;
  b.coda.put = async (...args) => { writing++; await stuck; return put(...args); };
  try {
    await send(net, a, b, undefined, { text: '卡住投影', tell: false });
    net.touch(b);
    await until(() => writing === 1, '投影卡在写入');
    assert.equal(net.active.size, 1);
    const count = dials(net, b).length;
    await b.host.setSettings({ [PROVIDE]: false });
    await until(() => net.active.size === 0, '没等投影写完就断了');
    net.online(c);
    await net.clock.advance(120_000);
    await pause();
    assert.deepEqual([dials(net, b).length, writing], [count, 1], '到点的也不再新取，投影仍卡着');
  } finally { release(); }
  await b.service.settled();
  assert.deepEqual(await b.sessions(), {});
});

test('解除好友、退群：停取，没取到的答取不到，已有的照样能看', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), group = await groupOf(a, b), [dm, shared] = [randomBytes(100), randomBytes(101)];
  await send(net, a, b, [await attach(a, { peer: b.root }, dm)]);
  await a.engine.messages.sendText(group, '[图片] a.jpg', undefined, { attachments: [await attach(a, { group }, shared)] });
  await until(async () => (await b.texts(group)).length === 1, 'B 收到');
  const [had, hadShared] = [await blobOf(b, a), await blobOf(b, group)];
  await arrived(b, had);
  await arrived(b, hadShared);
  net.wire = ({ from, chunk }) => (from === 'target' ? new Promise(() => {}) : chunk);
  await send(net, a, b, [await attach(a, { peer: b.root }, randomBytes(200))]);
  await a.engine.messages.sendText(group, '[图片] b.jpg', undefined, { attachments: [await attach(a, { group }, randomBytes(201))] });
  await until(async () => (await b.texts(group)).length === 2, 'B 收到第二条');
  const [never, neverShared] = [await blobOf(b, a), await blobOf(b, group)];
  assert.equal((await answer(b, neverShared))[0], 409);
  // 此刻还开着的取件通道各是哪段对话的。
  const open = () => a.tunnelSeen.handle.filter(peer => [...net.active].some(tunnel => tunnel.id === peer.tunnelId)).map(peer => peer.context).sort();
  await until(() => open().length === 2, '两条都开着');
  assert.deepEqual(open(), [convOf(a, b), group]);

  await b.engine.membership.leaveGroup(group);
  await b.service.settled();
  assert.deepEqual(await answer(b, neverShared), [404, 'not_found']);
  await until(() => !open().includes(group), '群里的停了');
  assert.deepEqual(open(), [convOf(a, b)], '单聊的不受影响');
  net.unfriend(a, b);
  await b.settled();
  await b.service.settled();
  await until(() => net.active.size === 0, '都停了');
  net.wire = null;
  const count = net.tunnels.length;
  await net.clock.advance(300_000);
  await pause();
  assert.equal(net.tunnels.length, count, '不再去取');
  assert.deepEqual(await answer(b, never), [404, 'not_found']);
  assert.deepEqual([await bytesOf(await get(b, had)), await bytesOf(await get(b, hadShared))], [dm, shared]);
});

/** `me` 按 0.7.0 的样子存着这几条 `other` 发来的消息：只有解释结果，没有附件描述与 machine。 */
async function storedBefore(stateDir, me, other, records) {
  const conv = convOf(me, other), folder = join(stateDir, 'roots', sha(me.root).slice(0, 24));
  const messages = records.map((record, index) => {
    const { status, conv, attachments, machine, ...shown } = parseEventRecord(record, { selfRoot: me.root, peerAuthor: other.root });
    return { ...shown, localSeq: index + 1 };
  });
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${sha(conv).slice(0, 24)}.json`), `${JSON.stringify({ v: 1, conv, root: me.root, peer: other.root, messages })}\n`);
}

test('升级前只存了文字的带附件消息：从仍在的原件里补出描述并取回，ID、顺序、游标不变；原件不在的保持文字，重启不重复', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), conv = convOf(a, b), bytes = randomBytes(400);
  await b.stop();
  const one = await attach(a, { peer: b.root }, bytes);
  await send(net, a, b, undefined, { id: 'old1', text: '你好', tell: false });
  await send(net, a, b, [one], { id: 'old2', text: '[图片] a.jpg\n看', caption: '看', tell: false });
  await send(net, a, b, [one], { id: 'gone', tell: false });
  await send(net, a, b, undefined, { id: 'old3', text: '再见', tell: false });
  // 顺序故意与发送时间不同。
  await storedBefore(b.dir, b, a, [2, 1, 0, 3].map(index => net.events[index]));
  net.events.splice(2, 1);
  await b.start();
  const shape = list => list.map(message => [message.id.split('/')[1], message.cursor, message.text]);
  const expected = [['gone', '1', '[图片] a.jpg'], ['old2', '2', '[图片] a.jpg\n看'], ['old1', '3', '你好'], ['old3', '4', '再见']];
  const read = await messages(b, a);
  assert.deepEqual(shape(read), expected);
  assert.deepEqual(read.map(message => message.parts?.map(part => part.text ?? part.type)), [undefined, ['看', 'image'], ['你好'], ['再见']]);
  assert.equal((await b.sessions())[keyOf(b, a)].status.head, '4');
  await arrived(b, read[1].parts[1].blob);
  await b.stop();
  await b.start();
  assert.deepEqual(await messages(b, a), read);
  assert.equal(dials(net, b).length, 1);
  assert.equal((await createStore(b.dir, b.root).attached(conv)).messages.length, 1, '原件已落盘');
});

test('旧条目换原件时落盘失败：整批回滚，下次再换', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), one = await attach(a, { peer: b.root }, randomBytes(10));
  await send(net, a, b, [one], { id: 'm', tell: false });
  const dir = join(b.dir, 'other'), store = createStore(dir, b.root), conv = convOf(a, b), [record] = net.events;
  await storedBefore(dir, b, a, [record]);
  assert.deepEqual([await store.head(conv), await store.hasOriginal(conv, a.root, 'm')], ['1', false]);
  // 目录换成同名文件：写不进去。
  await rename(join(dir, 'roots'), join(dir, 'aside'));
  await writeFile(join(dir, 'roots'), '');
  await assert.rejects(store.ingest(record, a.root));
  assert.deepEqual([(await store.attached(conv)).messages, await store.hasOriginal(conv, a.root, 'm')], [[], false]);
  await rm(join(dir, 'roots'));
  await rename(join(dir, 'aside'), join(dir, 'roots'));
  assert.deepEqual(await store.ingest(record, a.root), { inserted: false, localSeq: 1 });
  const { messages: [found] } = await store.attached(conv);
  assert.deepEqual([found.attachments, found.machine, await store.hasOriginal(conv, a.root, 'm')], [[one], a.machine, true]);
});

test('本人另一台电脑发的：显示名字和缩略图，不去取，取内容答 404；发的那台自己有', async t => {
  const net = groupNetwork(t), a = await net.node('A', { sessions: true }), b = await net.node('B', { sessions: true });
  const b2 = await net.node('B2', { sessions: true, sameRoot: b });
  net.befriend(a, b);
  net.befriend(a, b2);
  const one = await attach(b, { peer: a.root }, randomBytes(100), { thumb: 'QUJD' });
  await send(net, b, a, [one]);
  for (const node of [b, b2]) await deliver(net, node);
  const [message] = await messages(b2, a);
  assert.deepEqual([message.sender, message.parts[0].name, message.parts[0].thumb], [b.root, 'a.jpg', 'QUJD']);
  await pause();
  assert.deepEqual(await answer(b2, message.parts[0].blob), [404, 'not_found']);
  assert.deepEqual([...dials(net, b2), ...dials(net, b)], []);
  assert.deepEqual(await answer(b, await blobOf(b, a)), [200]);
  await arrived(a, await blobOf(a, b), '对方从发的那台取到');
});

test('消息里写的机器不是这位好友绑定的、或没写：不拨，算还没取到；旧版对端不认单聊也一样，升级后就取', async t => {
  const [net, a, b, c] = await network(t, ['A', 'B', 'C']), one = await attach(a, { peer: b.root }, randomBytes(100));
  await send(net, a, b, [one], { machine: c.machine });
  await send(net, a, b, [one], { patch: ({ machine, ...body }) => body });
  for (const index of [0, 1]) assert.deepEqual(await answer(b, await blobOf(b, a, index)), [409, 'not_ready', AWAY]);
  assert.equal(net.tunnels.length, 0);
  const { authorize } = a.tunnel.endpoints.attachment;
  a.tunnel.endpoints.attachment.authorize = async peer => peer.context.startsWith('grp:');
  await send(net, a, b, [one]);
  await until(async () => net.tunnels.length === 1 && (await answer(b, await blobOf(b, a)))[2] === AWAY, '旧版拒了，继续等');
  a.tunnel.endpoints.attachment.authorize = authorize;
  await net.clock.advance(5000);
  await arrived(b, await blobOf(b, a), '升级后取到');
});

test('附件服务：整份 200、分段 206（头、中、尾）、越界 416、HEAD 只给头、只收 GET 与 HEAD', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), bytes = randomBytes(200_000);
  await send(net, a, b, [await attach(a, { peer: b.root }, bytes, { type: 'video', name: 'v.mp4', mime: 'video/mp4' })]);
  const blob = await blobOf(b, a);
  await arrived(b, blob);
  const whole = await get(b, blob);
  assert.deepEqual([whole.status, ...['content-type', 'content-length', 'accept-ranges', 'x-content-type-options', 'content-disposition'].map(name => whole.headers.get(name))],
    [200, 'video/mp4', '200000', 'bytes', 'nosniff', null]);
  assert.deepEqual(await bytesOf(whole), bytes);
  for (const [range, start, end] of [['bytes=0-1', 0, 1], ['bytes=100000-', 100_000, 199_999], ['bytes=5-999999', 5, 199_999], ['bytes=-10', 199_990, 199_999]]) {
    const part = await get(b, blob, { headers: { range } });
    assert.deepEqual([part.status, part.headers.get('content-range'), part.headers.get('content-length')], [206, `bytes ${start}-${end}/200000`, String(end - start + 1)]);
    assert.deepEqual(await bytesOf(part), bytes.subarray(start, end + 1));
  }
  for (const range of ['bytes=9-2', 'bytes=0-1,4-5', 'items=0-1', 'bytes=-']) assert.equal((await bytesOf(await get(b, blob, { headers: { range } }))).length, 200_000);
  for (const range of ['bytes=200000-', 'bytes=-0']) {
    const out = await get(b, blob, { headers: { range } });
    assert.deepEqual([out.status, out.headers.get('content-range')], [416, 'bytes */200000']);
  }
  const head = await get(b, blob, { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers.get('content-length'), head.body], [200, '200000', null]);
  assert.equal((await get(b, blob, { method: 'DELETE' })).status, 405);
});

test('附件服务只给这个对话里确有的那份：换对话、换身份、只在存储里的摘要都是 404；别的插件与访客不给', async t => {
  const [net, a, b, c] = await network(t, ['A', 'B', 'C']), group = await groupOf(a, b);
  await send(net, b, a, [await attach(b, { peer: a.root }, randomBytes(100))]);
  const blob = await blobOf(a, b), at = (root, conv, digest) => ({ path: `plugins/friend-chat/services/attachment/${root.slice(8)}/${conv.replace(':', '/')}/${digest}` });
  await arrived(a, blob);
  assert.equal(blob.path, at(a.root, convOf(a, b), blob.sha256).path);
  const unsent = await attach(a, { peer: b.root }, randomBytes(70));
  for (const bad of [at(a.root, convOf(a, c), blob.sha256), at(a.root, group, blob.sha256), at(b.root, convOf(a, b), blob.sha256), at(a.root, convOf(a, b), 'a'.repeat(64)),
    at(a.root, convOf(a, b), unsent.sha256), at(a.root, convOf(a, b), `${blob.sha256}/x`), at(a.root, convOf(a, b), `${blob.sha256}?x=1`), at(a.root, convOf(a, b), '..%2f..')]) {
    assert.deepEqual(await answer(a, bad), [404, 'not_found'], bad.path);
  }
  await assert.rejects(get(a, blob, { caller: { plugin: 'other' } }), { code: 'forbidden' });
  await assert.rejects(get(a, blob, { caller: { principal: { subject: b.root, owner: false } } }), { code: 'forbidden' });
  assert.equal((await get(a, blob, { caller: { principal: { subject: a.root, owner: true } } })).status, 200);
});

test('类型由对方写，不可信：SVG、HTML、没写类型的一律按二进制下载；图片、视频、音频按原类型，都禁止猜类型', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), binary = 'application/octet-stream';
  const cases = [['image/svg+xml', binary], ['IMAGE/SVG+XML; charset=utf-8', binary], ['image/x+xml', binary], ['text/html', binary], ['application/pdf', binary], ['video/mp4\r\nx: y', binary],
    ['image/png, text/html', binary], [undefined, binary], ['image/png', 'image/png'], ['Audio/MP4; codecs=mp4a', 'audio/mp4'], ['video/quicktime', 'video/quicktime']];
  for (const [mime, expected] of cases) {
    await send(net, a, b, [{ ...await attach(a, { peer: b.root }, randomBytes(40)), mime }]);
    const blob = await blobOf(b, a);
    await arrived(b, blob);
    const { headers } = await get(b, blob);
    assert.deepEqual([headers.get('content-type'), headers.get('content-disposition'), headers.get('x-content-type-options')], [expected, expected === binary ? 'attachment' : null, 'nosniff'], String(mime));
  }
});

test('读一页的预算算进媒体片段：缩略图塞满的消息一页放不下就少给，翻页一条不落', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), total = 60, thumb = 'A'.repeat(8192);
  const list = Array.from({ length: 9 }, (_, i) => ({ type: 'image', name: '图'.repeat(200) + i, size: 1, sha256: String(i).repeat(64), thumb, preview: { sha256: 'e'.repeat(64), size: 1 } }));
  const group = await groupOf(a, b);
  let last;
  for (let i = 0; i < total; i++) {
    await send(net, a, b, list, { id: `big${i}`, text: `第 ${i} 条`, tell: false });
    last = await a.engine.messages.sendText(group, `第 ${i} 条`, undefined, { attachments: list });
  }
  await deliver(net, b);
  await until(async () => { try { return (await b.sessions())[keyOf(b, group)].status.head === last.cursor; } catch { return false; } }, '群里都收到');
  const expected = Array.from({ length: total }, (_, i) => `第 ${i} 条`);
  for (const other of [a, group]) {
    const back = [], forth = [], sizes = [];
    let first;
    for (let before; ;) {
      const page = await b.read(keyOf(b, other), { limit: 100, ...(before ? { before } : {}) });
      sizes.push([page.messages.length, Buffer.byteLength(JSON.stringify(page))]);
      back.unshift(...page.messages.map(message => message.text));
      if (!page.more) { first = page.messages[0]; break; }
      before = page.messages[0].cursor;
    }
    forth.push(first.text);
    for (let after = first.cursor, page; !page || page.more; after = page.cursor) {
      page = await b.read(keyOf(b, other), { limit: 100, after });
      sizes.push([page.messages.length, Buffer.byteLength(JSON.stringify(page))]);
      forth.push(...page.messages.map(message => message.text));
    }
    assert.deepEqual([back, forth], [expected, expected]);
    assert.ok(sizes.length > 4 && sizes.every(([, size]) => size <= 768 * 1024), JSON.stringify(sizes));
    t.diagnostic(`${other === a ? '单聊' : '群聊'} 每页 [条数, 字节]：${JSON.stringify(sizes)}`);
  }
});

test('停用：在取的当场收住，不留流和定时器；已收的留着', async t => {
  const [net, a, b] = await network(t, ['A', 'B']), bytes = randomBytes(1_000_000);
  net.wire = ({ from, offset, chunk }) => (from === 'target' && offset > 400_000 ? new Promise(() => {}) : chunk);
  await send(net, a, b, [await attach(a, { peer: b.root }, bytes)]);
  await until(async () => await heldBy(b, sha(bytes)) > 0, '取到一半');
  // 只停会话服务：它起的取件要自己收住，不靠群引擎后停来兜底。
  await b.service.stop();
  assert.equal(net.active.size, 0);
  assert.ok(await heldBy(b, sha(bytes)) > 0);
  await b.stop();
  await a.stop();
  assert.equal(net.clock.timers.size, 0);
});

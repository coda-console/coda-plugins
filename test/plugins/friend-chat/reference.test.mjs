// 消息里的引用片段（coda/session@1 的 `reference`）：单聊与群聊的发、收、读，以及新旧版本混用。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SESSION_PROTOCOL } from '@coda-console/protocol/protocol';
import { pointProblem } from '@coda-console/protocol/validate';
import { buildMessageEvent } from '../../../plugins/friend-chat/lib/envelope.mjs';
import { dmConversationId } from '../../../plugins/friend-chat/lib/identity.mjs';
import { groupNetwork, invite, until } from './group-network-host.mjs';
import { author, EVENT, friend, network, side } from './host.mjs';

const [A, B] = ['a', 'b'].map(author);
const ACCEPT = { accept: ['reference'] };
const TARGET = { kind: 'remote-browser/browser@1', id: '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b', holder: '9f0c0a9e-6d0b-4a4c-9a36-0c4b8ae7e0d1' };
const BROWSER = { type: 'reference', kindTitle: '远程浏览器', symbol: 'globe', title: '远程浏览器', machine: 'dickda1' };
const GIVEN = { ...BROWSER, target: TARGET };
const text = value => ({ type: 'text', text: value });
const WRITTEN = '给你用 @远程浏览器 · dickda1';
// 读结果须通过没有引用片段的 6.93.0 格式。
const OLD_RESULT = structuredClone(SESSION_PROTOCOL.operations.read.result);
OLD_RESULT.$defs.part.oneOf = OLD_RESULT.$defs.part.oneOf.filter(one => one.properties.type.const !== 'reference');
const oldReadable = page => assert.equal(pointProblem(OLD_RESULT, page, '结果'), null);
const shown = page => page.messages.map(message => [message.text, message.parts]);
// 不合格的引用：都要整段丢掉。
const BAD = [
  { ...GIVEN, grant: 'g1' },
  { ...GIVEN, target: { ...TARGET, extra: 1 } },
  { ...GIVEN, target: { kind: TARGET.kind, id: TARGET.id } },
  { ...GIVEN, target: { ...TARGET, kind: '不是协议名' } },
  { ...GIVEN, target: { ...TARGET, kind: 'openai-completions', id: 'm1' } },
  { ...BROWSER, title: 'x'.repeat(201) },
  { ...BROWSER, machine: '' },
  { ...BROWSER, symbol: '\ud800' },
  { type: 'reference' },
];

async function pair(t, options = {}) {
  const net = network();
  const alice = await side(t, net, { root: A, friends: [friend(B)], ...options });
  const bob = await side(t, net, { root: B, friends: [friend(A)] });
  return { net, alice, bob };
}

test('单聊：引用写进签名消息，正文写成 @ 那行字；带 accept 才给片段，不带只给文字', async t => {
  const { net, alice, bob } = await pair(t);
  await alice.post(B, { text: WRITTEN, parts: [text('给你用 '), GIVEN] });
  await net.settled();
  const { body } = net.ledger.at(-1);
  assert.deepEqual([body.text, body.parts], [WRITTEN, [text('给你用 '), GIVEN]]);
  for (const [one, peer] of [[alice, B], [bob, A]]) {
    assert.deepEqual(shown(await one.read(peer, ACCEPT)), [[WRITTEN, [text('给你用 '), GIVEN]]]);
    oldReadable(await one.read(peer, { accept: [] }));
    const plain = await one.read(peer);
    assert.deepEqual(shown(plain), [[WRITTEN, [text(WRITTEN)]]]);
    oldReadable(plain);
  }
  // 只有引用的消息不带 accept 时给整段文字；没带引用的消息带不带 accept 一样。
  await bob.post(A, { text: '@远程浏览器 · dickda1', parts: [BROWSER] });
  await bob.post(A, { text: '好的' });
  await net.settled();
  assert.deepEqual(shown(await alice.read(B, { after: '1' })), [['@远程浏览器 · dickda1', [text('@远程浏览器 · dickda1')]], ['好的', [text('好的')]]]);
  assert.deepEqual(shown(await alice.read(B, { after: '1', ...ACCEPT })), [['@远程浏览器 · dickda1', [BROWSER]], ['好的', [text('好的')]]]);
});

test('发送：引用在正文里写成 @<title> · <machine>；正文与片段接起来对不上，签名前拒绝', async t => {
  const { net, alice } = await pair(t);
  const model = { type: 'reference', kindTitle: '模型', symbol: 'cpu', title: 'ds-flash', machine: 'mac-mini' };
  const parts = [model, text(' 和 '), BROWSER], written = '@ds-flash · mac-mini 和 @远程浏览器 · dickda1';
  for (const other of ['@模型 · ds-flash · mac-mini 和 @远程浏览器 · dickda1', `看 ${written}`, '和']) {
    await assert.rejects(alice.post(B, { text: other, parts }), { code: 'invalid_input', effects: 'none' }, other);
  }
  assert.equal(alice.accord.calls.length, 0);
  await alice.post(B, { text: written, parts });
  await net.settled();
  assert.deepEqual([net.ledger.at(-1).body.text, net.ledger.at(-1).body.parts], [written, parts]);
});

test('发送：不合格的引用整条拒绝，什么都不发', async t => {
  const { alice } = await pair(t);
  for (const bad of BAD) {
    await assert.rejects(alice.handlers.get('post')({ text: WRITTEN, parts: [text('给你用 '), bad] }, { id: 'c', record: { key: `${A}:${B}` }, signal: new AbortController().signal }),
      { code: 'invalid_input', effects: 'none' }, JSON.stringify(bad));
  }
  assert.equal(alice.accord.calls.length, 0);
});

test('接收：伪造、超长、多余键的引用丢掉，与正文对得上的合格引用保留，对不上的给整段文字，整页照读', async t => {
  const { net, alice } = await pair(t);
  const conv = dmConversationId(A, B);
  const forged = (id, parts) => net.deliver({ kind: EVENT, author: B, id: `${conv}/${id}`, version: 5, audience: [A],
    body: { v: 1, conv, id, type: 'message', sentAt: 5, text: WRITTEN, parts } });
  await forged('m1', [text('给你用 '), ...BAD, null, GIVEN]);
  // 引用不合格（这里是多了一个字段）丢掉后只剩前半句：给整段正文。
  await forged('m2', [text('给你用 '), { ...GIVEN, expiresAt: 1 }]);
  await net.settled();
  assert.deepEqual(shown(await alice.read(B, ACCEPT)), [[WRITTEN, [text('给你用 '), GIVEN]], [WRITTEN, [text(WRITTEN)]]]);
  const plain = await alice.read(B);
  assert.deepEqual(shown(plain), [[WRITTEN, [text(WRITTEN)]], [WRITTEN, [text(WRITTEN)]]]);
  oldReadable(plain);
});

test('不带引用的媒体消息：parts 与正文对不上也照旧', async t => {
  const { net, alice } = await pair(t);
  const conv = dmConversationId(A, B);
  const parts = [text('看'), { type: 'image', name: 'a.png', blob: { owner: TARGET.holder, path: `uploads/${TARGET.id}` } }];
  await net.deliver({ kind: EVENT, author: B, id: `${conv}/m1`, version: 5, audience: [A],
    body: { v: 1, conv, id: 'm1', type: 'message', sentAt: 5, text: '看 [图片]', parts } });
  await net.settled();
  for (const input of [{}, ACCEPT]) assert.deepEqual(shown(await alice.read(B, input)), [['看 [图片]', parts]]);
});

test('0.6.2 只存下文字的消息：升级后从账本补回原件，读得到引用；head 不动、会话记录不重写、再同步不写文件', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'friend-chat-')), conv = dmConversationId(A, B), hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
  const folder = join(dir, 'roots', hash(A)), file = join(folder, `${hash(conv)}.v2.json`);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${hash(conv)}.json`), JSON.stringify({ v: 1, conv, root: A, peer: B,
    messages: [{ author: B, id: 'm1', sentAt: 5, localSeq: 1, text: WRITTEN, parts: [text('给你用 ')] }] }));
  const { recordId, body } = buildMessageEvent({ conv, id: 'm1', sentAt: 5, text: WRITTEN, parts: [text('给你用 '), GIVEN] });
  const net = network();
  // 起来时账本里还没有原件，之后才同步到。
  const alice = await side(t, net, { root: A, friends: [friend(B)], dir });
  assert.deepEqual(shown(await alice.read(B, ACCEPT)), [[WRITTEN, [text('给你用 ')]]]);
  const writes = alice.writes.length;
  await net.deliver({ kind: EVENT, author: B, id: recordId, version: 5, body, audience: [A] });
  await net.settled();
  assert.deepEqual(shown(await alice.read(B, ACCEPT)), [[WRITTEN, [text('给你用 '), GIVEN]]]);
  assert.deepEqual(shown(await alice.read(B)), [[WRITTEN, [text(WRITTEN)]]]);
  assert.equal((await alice.session(B)).status.head, '1');
  assert.equal(alice.writes.length, writes);
  const { ino } = await stat(file);
  await net.notify();
  await net.settled();
  assert.equal((await stat(file)).ino, ino);
});

test('群：带 target 的引用发送被拒；只当提到的引用群友收得到，带 accept 才给片段', async t => {
  const net = groupNetwork(t);
  const [a, b] = await Promise.all(['A', 'B'].map(name => net.node(name, { sessions: true })));
  net.befriend(a, b);
  const { group } = await a.engine.membership.createGroup({ title: '小组' });
  await invite(a, b, group);
  const key = node => `${node.root}:${group}`;
  for (const node of [a, b]) await until(async () => (await node.sessions())[key(node)]?.status.participants.length === 2, `${node.name} 投影出群会话`);

  const written = `${WRITTEN}，试试`, parts = [text('给你用 '), BROWSER, text('，试试')];
  await assert.rejects(a.post(key(a), { text: WRITTEN, parts: [text('给你用 '), GIVEN] }), { code: 'unsupported', effects: 'none' });
  await assert.rejects(a.post(key(a), { text: WRITTEN, parts: [text('给你用 '), { ...BROWSER, grant: 'g1' }] }), { code: 'invalid_input', effects: 'none' });
  await assert.rejects(a.post(key(a), { text: WRITTEN, parts }), { code: 'invalid_input', effects: 'none' });
  assert.deepEqual(await a.engine.messages.readMessages(group), { messages: [], cursor: null, more: false });

  await a.post(key(a), { text: written, parts });
  await until(async () => (await b.texts(group)).length === 1, 'B 收到');
  assert.deepEqual(shown(await b.read(key(b), ACCEPT)), [[written, parts]]);
  const plain = await b.read(key(b));
  assert.deepEqual(shown(plain), [[written, [text(written)]]]);
  oldReadable(plain);

  // 绕过发送检查的签名原件：好 target 去掉后当提到；坏 target 的那段丢掉、与正文对不上只给文字；
  // 丢掉后仍对得上的照给；对不上的、parts 不是数组的只给文字。
  const forged = [
    [WRITTEN, [text('给你用 '), GIVEN]],
    [WRITTEN, [text('给你用 '), { ...GIVEN, target: { ...TARGET, kind: '不是协议名' } }]],
    [WRITTEN, [null, text('给你用 '), BROWSER, { ...BROWSER, grant: 'g1' }]],
    ['乱写', [text('给你用 '), BROWSER]],
    ['不是数组', { type: 'reference' }],
  ];
  for (const [body, pieces] of forged) await a.engine.messages.sendText(group, body, pieces);
  await until(async () => (await b.texts(group)).length === 6, 'B 收到');
  assert.deepEqual(shown(await b.read(key(b), { after: plain.cursor, ...ACCEPT })), [
    [WRITTEN, [text('给你用 '), BROWSER]],
    [WRITTEN, [text(WRITTEN)]],
    [WRITTEN, [text('给你用 '), BROWSER]],
    ['乱写', [text('乱写')]],
    ['不是数组', [text('不是数组')]],
  ]);
});

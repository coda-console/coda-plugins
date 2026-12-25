import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { SESSION_PROTOCOL } from '@coda-console/protocol/protocol';
import { newAjv } from '@coda-console/protocol/validate';
import { parseEventRecord } from '../../../plugins/friend-chat/lib/envelope.mjs';
import { dmConversationId } from '../../../plugins/friend-chat/lib/identity.mjs';
import { createStore, storedRoots } from '../../../plugins/friend-chat/lib/store.mjs';

const [A, B, C] = ['11', '22', '33'].map(n => `ed25519:${n.repeat(32)}`);
const conv = dmConversationId(A, B);
let dir;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'friend-chat-store-')); });
after(() => rm(dir, { recursive: true, force: true }));

// 账本给的一条记录：默认是 B 发在与 A 的单聊里的一条文字。
const record = (id, { author = B, peer = B, ...rest } = {}) => {
  const conv = dmConversationId(A, peer), body = { v: 1, conv, id, type: 'message', sentAt: 1_700_000_000_000, text: `text ${id}`, ...rest };
  return { author, id: `${conv}/${id}`, version: body.sentAt, body };
};
const fresh = () => mkdtemp(join(dir, 's-'));
async function filled(count) {
  const store = createStore(await fresh(), A);
  for (let i = 1; i <= count; i++) await store.ingest(record(`m${i}`), B);
  return store;
}
const ids = page => page.messages.map(m => m.id.slice(m.id.indexOf('/') + 1));

test('入库：localSeq 从 1 严格递增，重复喂入幂等', async () => {
  const store = createStore(await fresh(), A);
  assert.equal(await store.head(conv), null);
  assert.deepEqual(await store.ingest(record('m1'), B), { inserted: true, localSeq: 1 });
  assert.deepEqual(await store.ingest(record('m2'), B), { inserted: true, localSeq: 2 });
  assert.deepEqual(await store.ingest(record('m1', { text: '不同内容' }), B), { inserted: false, localSeq: 1 });
  assert.deepEqual(await store.ingest(record('m3'), B), { inserted: true, localSeq: 3 });
  assert.equal(await store.head(conv), '3');
  assert.equal((await store.readMessages(conv)).messages[0].text, 'text m1');
});

test('对外 Message.id 带作者命名空间：不同作者的同名 eventId 不会撞 ID', async () => {
  const store = createStore(await fresh(), A);
  await store.ingest(record('m1'), B);
  await store.ingest(record('m1', { author: A }), B);
  assert.deepEqual((await store.readMessages(conv)).messages.map(m => m.id), [`${B}/m1`, `${A}/m1`]);
});

test('hasOriginal：按会话、作者与 eventId 查是否已存原件，重开后仍在', async () => {
  const state = await fresh(), store = createStore(state, A);
  await store.ingest(record('m1'), B);
  assert.equal(await store.hasOriginal(conv, B, 'm1'), true);
  assert.equal(await store.hasOriginal(conv, A, 'm1'), false);
  assert.equal(await store.hasOriginal(conv, B, 'm2'), false);
  assert.equal(await store.hasOriginal(dmConversationId(A, C), B, 'm1'), false);
  assert.equal(await createStore(state, A).hasOriginal(conv, B, 'm1'), true);
});

test('去重按作者加 eventId：不同作者的同名 eventId 是两条消息', async () => {
  const store = createStore(await fresh(), A);
  assert.equal((await store.ingest(record('m1'), B)).inserted, true);
  assert.deepEqual(await store.ingest(record('m1', { author: A }), B), { inserted: true, localSeq: 2 });
  assert.deepEqual(await store.ingest(record('m1', { author: C, peer: C }), C), { inserted: true, localSeq: 1 });
});

test('离线补进来的旧消息：sentAt 更早也拿到更大的 localSeq，head 前进', async () => {
  const store = createStore(await fresh(), A);
  await store.ingest(record('new', { sentAt: 2_000_000_000_000 }), B);
  await store.ingest(record('old', { sentAt: 1_000_000_000_000 }), B);
  const page = await store.readMessages(conv);
  assert.deepEqual(page.messages.map(m => [m.id, m.cursor, m.createdAt]), [
    [`${B}/new`, '1', '2033-05-18T03:33:20.000Z'], [`${B}/old`, '2', '2001-09-09T01:46:40.000Z']]);
  assert.equal(await store.head(conv), '2');
});

test('消息输出符合 coda/session@1 的 message 形状', async () => {
  const store = createStore(await fresh(), A);
  const parts = [{ type: 'text', text: 'hi' }], about = { message: `${B}/m1`, change: 'edit', value: 'x' };
  await store.ingest(record('m1', { text: 'hi', parts }), B);
  await store.ingest(record('m2', { type: 'edit', target: 'm1', value: 'x', text: '' }), B);
  assert.deepEqual((await store.readMessages(conv)).messages, [
    { id: `${B}/m1`, cursor: '1', sender: B, text: 'hi', parts, createdAt: '2023-11-14T22:13:20.000Z' },
    { id: `${B}/m2`, cursor: '2', sender: B, text: '', about, createdAt: '2023-11-14T22:13:20.000Z' }]);
});

test('读：默认取最新 limit 条（升序），more 表示更早还有', async () => {
  const store = await filled(5);
  assert.deepEqual(await store.readMessages(conv), { messages: (await store.readMessages(conv, { limit: 100 })).messages, cursor: '5', more: false });
  const page = await store.readMessages(conv, { limit: 2 });
  assert.deepEqual([ids(page), page.cursor, page.more], [['m4', 'm5'], '5', true]);
  const exact = await store.readMessages(conv, { limit: 5 });
  assert.deepEqual([exact.messages.length, exact.more], [5, false]);
  const empty = await createStore(await fresh(), A).readMessages(conv);
  assert.deepEqual(empty, { messages: [], cursor: null, more: false });
});

test('读：after 取之后最早的 limit 条，无新消息时游标为 null', async () => {
  const store = await filled(5);
  let page = await store.readMessages(conv, { after: '1', limit: 2 });
  assert.deepEqual([ids(page), page.cursor, page.more], [['m2', 'm3'], '3', true]);
  page = await store.readMessages(conv, { after: '3', limit: 2 });
  assert.deepEqual([ids(page), page.cursor, page.more], [['m4', 'm5'], '5', false]);
  page = await store.readMessages(conv, { after: '5' });
  assert.deepEqual(page, { messages: [], cursor: null, more: false });
  page = await store.readMessages(conv, { after: '99' });
  assert.deepEqual(page, { messages: [], cursor: null, more: false });
});

test('读：before 取之前最新的 limit 条并按升序返回', async () => {
  const store = await filled(5);
  let page = await store.readMessages(conv, { before: '5', limit: 2 });
  assert.deepEqual([ids(page), page.cursor, page.more], [['m3', 'm4'], '4', true]);
  page = await store.readMessages(conv, { before: '3', limit: 2 });
  assert.deepEqual([ids(page), page.cursor, page.more], [['m1', 'm2'], '2', false]);
  page = await store.readMessages(conv, { before: '99', limit: 2 });
  assert.deepEqual([ids(page), page.cursor, page.more], [['m4', 'm5'], '5', true]);
  page = await store.readMessages(conv, { before: '1' });
  assert.deepEqual(page, { messages: [], cursor: null, more: false });
});

test('读：非法游标、limit、会话与 after/before 同带都抛 invalid_input', async () => {
  const store = await filled(1);
  const bad = options => assert.rejects(store.readMessages(conv, options), { code: 'invalid_input', effects: 'none' });
  for (const cursor of ['0', '-1', '01', '1.5', 'abc', '', '1'.repeat(17), 5, null]) {
    await bad({ after: cursor });
    await bad({ before: cursor });
  }
  await bad({ after: '1', before: '2' });
  for (const limit of [0, 101, 1.5, '5']) await bad({ limit });
  await assert.rejects(store.readMessages('nope'), { code: 'invalid_input', effects: 'none' });
  assert.equal((await store.readMessages(conv, { after: '1'.repeat(16) })).more, false);
});

test('持久化：重开后消息、序号与去重都在，别的会话与别的本机身份互相隔离', async () => {
  const root = await fresh();
  const first = createStore(root, A);
  await first.ingest(record('m1'), B);
  await first.ingest(record('m2'), B);
  const again = createStore(root, A);
  assert.deepEqual(await again.ingest(record('m2'), B), { inserted: false, localSeq: 2 });
  assert.deepEqual(await again.ingest(record('m3'), B), { inserted: true, localSeq: 3 });
  assert.deepEqual(ids(await createStore(root, A).readMessages(conv)), ['m1', 'm2', 'm3']);
  assert.equal(await again.head(dmConversationId(A, C)), null);
  assert.equal(await createStore(root, B).head(conv), null);
});

test('文件布局与权限：roots/<哈希>/ 下 0700 目录、0600 文件，原子写不留临时文件', async () => {
  const root = await fresh(), store = createStore(root, A);
  await store.ingest(record('m1'), B);
  const [rootDir] = await readdir(join(root, 'roots'));
  assert.match(rootDir, /^[0-9a-f]{24}$/);
  const folder = join(root, 'roots', rootDir), files = await readdir(folder);
  assert.equal(files.length, 1);
  assert.match(files[0], /^[0-9a-f]{24}\.v2\.json$/);
  assert.equal((await stat(folder)).mode & 0o777, 0o700);
  assert.equal((await stat(join(root, 'roots'))).mode & 0o777, 0o700);
  assert.equal((await stat(join(folder, files[0]))).mode & 0o777, 0o600);
  const saved = JSON.parse(await readFile(join(folder, files[0]), 'utf8'));
  assert.deepEqual(saved, { v: 2, conv, root: A, peer: B, head: 1, messages: [{ localSeq: 1, ...record('m1') }] });
});

test('并发入库：序号不重复、不丢', async () => {
  const root = await fresh(), store = createStore(root, A);
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => store.ingest(record(`m${i}`), B)));
  assert.deepEqual(results.map(r => r.localSeq), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.equal((await createStore(root, A).readMessages(conv, { limit: 100 })).messages.length, 20);
});

test('写盘失败时不留半条：回滚后可重新入库', async () => {
  const root = await fresh();
  const store = createStore(join(root, 'blocked'), A);
  await store.ingest(record('m1'), B);
  await rm(join(root, 'blocked'), { recursive: true });
  await writeFile(join(root, 'blocked'), 'file');
  await assert.rejects(store.ingest(record('m2'), B));
  assert.equal(await store.head(conv), '1');
  await rm(join(root, 'blocked'));
  assert.deepEqual(await store.ingest(record('m2'), B), { inserted: true, localSeq: 2 });
});

test('selfRoot 必须是合法公钥', () => {
  assert.throws(() => createStore(dir, 'bad'), TypeError);
});

test('远端畸形记录不会污染 store：入库的消息始终通过 coda/session@1 read 结果校验', async () => {
  const validate = newAjv().compile(SESSION_PROTOCOL.operations.read.result);
  const store = createStore(await fresh(), A);
  const owner = '12345678-1234-1234-1234-123456789abc';
  const records = [
    record('ok', { type: 'message', text: '正常', parts: [{ type: 'image', name: 'a', blob: { owner, path: `uploads/${owner}` } }] }),
    record('badblob', { type: 'message', text: '坏附件', parts: [{ type: 'image', name: 'a', blob: { owner: 'x', path: '../x' } }, { type: 'audio', name: 'b', blob: { owner, path: 'nope' } }] }),
    record('long', { type: 'recall', target: 'x'.repeat(5000) }),
    record('longvalue', { type: 'edit', target: 'm0', value: 'x'.repeat(5000) }),
    record('numvalue', { type: 'reaction', target: 'm0', value: 5 }),
    record('badtarget', { type: 'recall', target: 'a/b/c' }),
    record('arrayowner', { type: 'message', text: '数组 owner', parts: [{ type: 'image', name: 'a', blob: { owner: [owner], path: `uploads/${owner}` } },
      { type: 'video', name: 'v', blob: { owner, path: `uploads/${owner}` }, preview: { owner: [owner], path: `uploads/${owner}/preview` } }] }),
    record('good-recall', { type: 'recall', target: 'ok' }),
  ];
  const seqs = [];
  for (const one of records) seqs.push((await store.ingest(one, B))?.localSeq);
  assert.deepEqual(seqs, [1, 2, undefined, undefined, undefined, undefined, 3, 4]);
  const page = await store.readMessages(conv);
  assert.equal(validate(page), true, JSON.stringify(validate.errors));
  assert.deepEqual(page.messages.map(m => m.id), [`${B}/ok`, `${B}/badblob`, `${B}/arrayowner`, `${B}/good-recall`]);
  assert.deepEqual([page.messages[1].parts, page.messages[2].parts], [undefined, undefined]);
  assert.deepEqual(page.messages[3].about, { message: `${B}/ok`, change: 'recall' });
});

test('read 一页按 UTF-8 JSON 字节预算裁剪：20 条约 28 KB 长文本，默认 / before / after 页都在 768 KiB 内，翻页不丢不重', async () => {
  const BUDGET = 768 * 1024, bytes = page => Buffer.byteLength(JSON.stringify(page));
  const store = createStore(await fresh(), A);
  for (let i = 1; i <= 20; i++) {
    const text = `${i}:${'长'.repeat(9300)}`;
    await store.ingest(record(`m${i}`, { text, parts: [{ type: 'text', text }] }), B);
  }
  const seq = page => page.messages.map(m => Number(m.cursor));
  const latest = await store.readMessages(conv);
  assert.ok(bytes(latest) <= BUDGET && latest.messages.length < 20 && latest.more);
  assert.equal(latest.cursor, '20');
  // before 一页页往前，接得上，直到最早。
  const backward = [seq(latest)];
  for (let page = latest; page.more;) {
    page = await store.readMessages(conv, { before: page.messages[0].cursor });
    assert.ok(bytes(page) <= BUDGET && page.messages.length > 0);
    assert.equal(page.cursor, page.messages.at(-1).cursor);
    backward.unshift(seq(page));
  }
  assert.deepEqual(backward.flat(), Array.from({ length: 20 }, (_, i) => i + 1));
  // after 从第 1 条起一页页往后，cursor 是这页最后一条。
  const forward = [];
  for (let cursor = '1', more = true; more;) {
    const page = await store.readMessages(conv, { after: cursor });
    assert.ok(bytes(page) <= BUDGET && page.messages.length > 0);
    assert.equal(page.cursor, page.messages.at(-1).cursor);
    forward.push(...seq(page));
    ({ cursor, more } = page);
  }
  assert.deepEqual(forward, Array.from({ length: 19 }, (_, i) => i + 2));
});

test('hasOriginal：eventId 不是字符串时给 false，不抛', async () => {
  const store = await filled(1);
  assert.equal(await store.hasOriginal(conv, B, { toString: 1 }), false);
});

// —— 从 0.7.0 及更早的文件搬过来 ——
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
const text = value => ({ type: 'text', text: value });
const BROWSER = { type: 'reference', kindTitle: '远程浏览器', symbol: 'globe', title: '书房', machine: 'm1',
  target: { kind: 'remote-browser/browser@1', id: '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b', holder: '9f0c0a9e-6d0b-4a4c-9a36-0c4b8ae7e0d1' } };
const IMAGE = { type: 'image', name: 'a.png', blob: { owner: BROWSER.target.holder, path: `uploads/${BROWSER.target.id}` } };
const WRITTEN = '给你 @书房 · m1', AT = 1_700_000_000_000;
// 两个版本当时写出的会话文件；0.6.2 收下带引用的消息时只留了文字片段。
const OLD_FILES = {
  '0.6.2': [
    { author: B, id: 'm1', sentAt: AT, localSeq: 1, text: '早', parts: [text('早')] },
    { author: B, id: 'm2', sentAt: AT + 2, localSeq: 2, text: WRITTEN, parts: [text('给你 ')] },
    { author: A, id: 'm3', sentAt: AT + 1, localSeq: 3, text: '回应了 👍', about: { message: `${B}/m1`, change: 'reaction', value: '👍' } },
  ],
  '0.7.0': [
    { author: A, id: 'm1', sentAt: AT + 5, localSeq: 1, text: '在', parts: [text('在')] },
    { author: B, id: 'm2', sentAt: AT, localSeq: 2, text: WRITTEN, parts: [text('给你 '), BROWSER] },
  ],
};
async function oldState(messages) {
  const state = await fresh(), folder = join(state, 'roots', hash(A)), content = `${JSON.stringify({ v: 1, conv, root: A, peer: B, messages })}\n`;
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, `${hash(conv)}.json`), content);
  return { state, content, old: join(folder, `${hash(conv)}.json`), now: join(folder, `${hash(conv)}.v2.json`) };
}
const all = { limit: 100, accept: ['reference'] };
const shape = page => page.messages.map(({ id, cursor, text, parts, about, createdAt }) => ({ id, cursor, text, parts, about, createdAt }));

for (const [version, messages] of Object.entries(OLD_FILES)) {
  test(`${version} 的会话文件搬过来：条数、顺序、游标、内容与 head 不变，来了新消息旧文件也原样留着`, async () => {
    const { state, content, old } = await oldState(messages), store = createStore(state, A);
    const expected = messages.map(({ author, id, sentAt, localSeq, text, parts, about }) =>
      ({ id: `${author}/${id}`, cursor: String(localSeq), text, parts, about, createdAt: new Date(sentAt).toISOString() }));
    const count = messages.length;
    assert.deepEqual(await storedRoots(state), [A]);
    assert.deepEqual(await store.conversations(), [{ conv, peer: B, head: String(count) }]);
    assert.deepEqual(shape(await store.readMessages(conv, all)), expected);
    assert.deepEqual(await store.ingest(record('new'), B), { inserted: true, localSeq: count + 1 });
    const again = createStore(state, A);
    assert.deepEqual(await again.conversations(), [{ conv, peer: B, head: String(count + 1) }]);
    assert.deepEqual(shape(await again.readMessages(conv, all)).slice(0, count), expected);
    assert.equal(await readFile(old, 'utf8'), content);
  });
}

test('补回原件：账本里 sentAt、正文与当时显示的片段都对得上才换，对不上或账本里没有的保持旧样子', async () => {
  const messages = ['same', 'text', 'time', 'image', 'gone'].map((id, i) => ({ author: B, id, sentAt: AT, localSeq: i + 1, text: WRITTEN, parts: [text('给你 ')] }));
  messages.push({ author: B, id: 'target', sentAt: AT, localSeq: 6, text: WRITTEN, parts: [text('给你 '), BROWSER] });
  const { state } = await oldState(messages), store = createStore(state, A), before = shape(await store.readMessages(conv, all));
  const parts = [text('给你 '), BROWSER], original = (id, extra) => record(id, { text: WRITTEN, parts, ...extra });
  await store.ingestAll([original('same'), original('text', { text: '换了内容 @书房 · m1', parts: [text('换了内容 '), BROWSER] }), original('time', { sentAt: AT + 1 }),
    original('image', { parts: [text('给你 '), IMAGE] }), original('target', { parts: [text('给你 '), { ...BROWSER, target: { ...BROWSER.target, id: BROWSER.target.holder } }] })], B);
  const after = shape(await createStore(state, A).readMessages(conv, all));
  assert.deepEqual(after, [{ ...before[0], parts }, ...before.slice(1)]);
  assert.equal(await store.head(conv), '6');
});

test('补回写到一半失败：磁盘上仍是旧样子，重来与一次做完相同；补完再同步不写文件', async () => {
  const ledger = [record('m1', { text: '早', parts: [text('早')] }), record('m2', { sentAt: AT + 2, text: WRITTEN, parts: [text('给你 '), BROWSER] }),
    record('m4', { sentAt: AT + 3 })];
  const once = await oldState(OLD_FILES['0.6.2']), broken = await oldState(OLD_FILES['0.6.2']);
  await createStore(once.state, A).ingestAll(ledger, B);
  const store = createStore(broken.state, A), before = await store.readMessages(conv, all);
  // 目标位置占着一个目录：临时文件写好了，rename 失败。
  await mkdir(broken.now);
  await assert.rejects(store.ingestAll(ledger, B));
  assert.deepEqual(await store.readMessages(conv, all), before);
  await rm(broken.now, { recursive: true });
  // 断电留下的半个临时文件不碍事。
  await writeFile(`${broken.now}.1.1.tmp`, '{"v":2,"conv"');
  const again = createStore(broken.state, A);
  assert.deepEqual(await again.readMessages(conv, all), before);
  await again.ingestAll(ledger, B);
  assert.equal(await readFile(broken.now, 'utf8'), await readFile(once.now, 'utf8'));
  // 重写会换 inode（临时文件 + rename）；m3 账本里没有，仍是旧样子。
  const { ino } = await stat(broken.now);
  await again.ingestAll(ledger, B);
  await createStore(broken.state, A).ingestAll(ledger, B);
  assert.equal((await stat(broken.now)).ino, ino);
});

test('现在看不懂的也占住位置：不给出来、不推进 head；换成认得的解释后在原位置出现，翻页不漏不重', async () => {
  const state = await fresh(), store = createStore(state, A);
  const hidden = { m2: { type: 'sticker', text: '' }, m3: { v: 2 }, m5: { text: '', parts: [{ type: 'sticker' }] }, m7: { v: 2 } };
  await store.ingestAll(['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7'].map((id, i) => record(id, { sentAt: AT + i, ...hidden[id] })), B);
  const seqs = page => page.messages.map(m => Number(m.cursor));
  // 两头各自一页页翻到底。
  const paged = async (store, limit) => {
    const forward = [], backward = [];
    for (let after = '1', more = true; more;) { const page = await store.readMessages(conv, { after, limit }); forward.push(...seqs(page)); ({ cursor: after, more } = page); }
    for (let before, more = true; more;) { const page = await store.readMessages(conv, { before, limit }); backward.unshift(...seqs(page)); before = page.messages[0].cursor; more = page.more; }
    return [forward, backward];
  };
  assert.equal(await store.head(conv), '6');
  for (const limit of [1, 2, 3]) assert.deepEqual(await paged(store, limit), [[4, 6], [1, 4, 6]]);

  const parse = (one, context) => {
    const event = parseEventRecord(one, context);
    return event.status === 'ignored' ? { status: 'ok', author: one.author, id: one.body.id, sentAt: one.body.sentAt, text: `看懂 ${one.body.id}` } : event;
  };
  const later = createStore(state, A, { parse });
  for (const limit of [1, 2, 3]) assert.deepEqual(await paged(later, limit), [[2, 3, 4, 5, 6, 7], [1, 2, 3, 4, 5, 6, 7]]);
  assert.equal((await later.readMessages(conv, { after: '2', limit: 1 })).messages[0].text, '看懂 m3');
  assert.deepEqual(await later.conversations(), [{ conv, peer: B, head: '6' }]);
  await later.ingest(record('m8'), B);
  assert.equal(await later.head(conv), '8');
});

test('原件只解释一次：反复问有哪些附件、翻页、来新消息，已解释过的都沿用内存里的结果', async () => {
  const state = await fresh(), attachments = [{ type: 'file', name: 'a.pdf', size: 3, sha256: 'a'.repeat(64) }], times = new Map();
  await createStore(state, A).ingestAll([record('m1'), record('m2', { attachments, machine: C }), record('m3', { v: 2 })], B);
  const parse = (one, context) => { times.set(one.body.id, (times.get(one.body.id) ?? 0) + 1); return parseEventRecord(one, context); };
  const store = createStore(state, A, { parse });
  const attached = async () => (await store.attached(conv)).messages.map(({ id, attachments, machine }) => ({ id, attachments, machine }));
  for (let i = 0; i < 3; i++) assert.deepEqual(await attached(), [{ id: 'm2', attachments, machine: C }]);
  await store.ingest(record('m4', { attachments }), B);
  assert.deepEqual(await attached(), [{ id: 'm4', attachments, machine: undefined }, { id: 'm2', attachments, machine: C }]);
  assert.deepEqual(ids(await store.readMessages(conv, {}, blob => blob)), ['m1', 'm2', 'm4']);
  // m4 入库时另解释一次，看收不收。
  assert.deepEqual(Object.fromEntries(times), { m1: 1, m2: 1, m3: 1, m4: 2 });
});

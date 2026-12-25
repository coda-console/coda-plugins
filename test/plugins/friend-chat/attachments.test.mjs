// 本机附件存储（attachments.mjs）：接管、去重、多个对话共用、续传与摘要核对、崩溃残留、旧索引升级；大附件流式处理不随大小涨内存。
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { after, before, test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createAttachments } from '../../../plugins/friend-chat/lib/attachments.mjs';
import { MAX_ATTACHMENT_BYTES } from '../../../plugins/friend-chat/lib/envelope.mjs';

const [DM, DM2] = ['a', 'b'].map(c => `dm:${c.repeat(32)}`), [GROUP, GROUP2] = ['1', '2'].map(c => `grp:${c.repeat(32)}`);
const [TERM, TERM2] = ['c', 'd'].map(c => c.repeat(64));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const error = (code, message = code) => Object.assign(new Error(message), { code, effects: 'none' });
const read = async found => Buffer.concat(await found.createReadStream().toArray());
const indexOf = async base => JSON.parse(await readFile(join(base, 'index.json'), 'utf8'));

let dir;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'friend-chat-attachments-')); });
after(() => rm(dir, { recursive: true, force: true }));
async function sourceOf(name, bytes) {
  const path = join(dir, name);
  await writeFile(path, bytes);
  return path;
}

test('接管：校验后按摘要存一份、不动原文件；单聊与群共用同一份正文，只对发过的那个对话供应', async () => {
  const base = join(dir, 'take'), store = createAttachments(base), bytes = randomBytes(200_000), sha256 = sha(bytes), path = await sourceOf('photo.jpg', bytes);
  assert.deepEqual(await store.takeIn({ conv: DM, path }), { sha256, size: bytes.length });
  assert.deepEqual(await readFile(path), bytes);
  assert.deepEqual(await read(await store.openShared({ conv: DM, sha256 })), bytes);
  assert.equal(await store.openShared({ conv: DM2, sha256 }), null);
  assert.equal(await store.openShared({ group: GROUP, termHash: TERM, sha256 }), null);
  assert.equal(await store.openLocal({ context: DM2, sha256 }), null);

  await store.takeIn({ conv: DM, path });
  await store.takeIn({ conv: DM2, path });
  await store.takeIn({ group: GROUP, termHash: TERM, path });
  assert.deepEqual(await readdir(join(base, 'blobs')), [sha256]);
  assert.deepEqual(await readdir(join(base, 'incoming')), []);
  assert.deepEqual(await indexOf(base), { v: 2, files: { [sha256]: { size: bytes.length, uses: [
    { context: DM, role: 'sent' }, { context: DM2, role: 'sent' }, { context: GROUP, role: 'sent', term: TERM }] } } });
  for (const where of [{ conv: DM }, { conv: DM2 }, { group: GROUP, termHash: TERM }]) assert.ok(await store.openShared({ ...where, sha256 }));

  // 退群只停这个群的供应，别的对话照常；正文与「我发的」留着，本机照样能看。
  await store.revokeGroup(GROUP, TERM);
  assert.equal(await store.openShared({ group: GROUP, termHash: TERM, sha256 }), null);
  assert.ok(await store.openShared({ conv: DM, sha256 }));
  assert.deepEqual(await read(await store.openLocal({ context: GROUP, sha256 })), bytes);

  // 空文件、超过 100 MiB 的不收，也不留下临时文件。
  const big = await sourceOf('big', '');
  await assert.rejects(store.takeIn({ conv: DM, path: big }), { code: 'invalid_input' });
  await truncate(big, MAX_ATTACHMENT_BYTES + 1);
  await assert.rejects(store.takeIn({ conv: DM, path: big }), { code: 'invalid_input' });
  await assert.rejects(store.takeIn({ conv: 'grp:x', path }), { code: 'invalid_input' });
  assert.deepEqual([await readdir(join(base, 'incoming')), await readdir(join(base, 'blobs'))], [[], [sha256]]);
});

test('接管途中取消：抄到一半就停，不登记、不留临时文件', async () => {
  const base = join(dir, 'cancel'), store = createAttachments(base), path = await sourceOf('long', ''), ctrl = new AbortController();
  await truncate(path, MAX_ATTACHMENT_BYTES);
  const going = store.takeIn({ conv: DM, path, signal: ctrl.signal, batch: {} });
  while (!(await readdir(join(base, 'incoming')).catch(() => [])).length) await new Promise(resolve => setImmediate(resolve));
  ctrl.abort();
  await assert.rejects(going, { name: 'AbortError' });
  assert.deepEqual(await readdir(base), ['incoming']);
  assert.deepEqual(await readdir(join(base, 'incoming')), []);
});

test('取件：断线留下已收的、重启后接着取；收到的不对外供应；本机已有同一份就不再取', async () => {
  const base = join(dir, 'resume'), bytes = randomBytes(1000), sha256 = sha(bytes), offsets = [];
  // 给到 `until` 为止，没给完就断。
  const pull = until => async (offset, { start, write }) => {
    offsets.push(offset);
    await start(offset);
    await write(bytes.subarray(offset, until));
    if (until < bytes.length) throw error('interrupted');
  };
  let store = createAttachments(base);
  await assert.rejects(store.receive({ conv: DM, sha256 }, pull(400)), { code: 'interrupted' });
  assert.equal(await store.openLocal({ context: DM, sha256 }), null);
  await store.close();
  store = createAttachments(base);
  await assert.rejects(store.receive({ conv: DM, sha256 }, pull(700)), { code: 'interrupted' });
  assert.deepEqual(await store.receive({ conv: DM, sha256 }, pull(1000)), { sha256, size: 1000 });
  assert.deepEqual(offsets, [0, 400, 700]);
  assert.deepEqual(await read(await store.openLocal({ context: DM, sha256 })), bytes);
  assert.deepEqual(await readdir(join(base, 'partial')), []);
  assert.equal(await store.openShared({ conv: DM, sha256 }), null);

  const never = async () => assert.fail('不该再取');
  assert.deepEqual(await store.receive({ group: GROUP, termHash: TERM, sha256 }, never), { sha256, size: 1000 });
  assert.ok(await store.openLocal({ context: GROUP, sha256 }));
  assert.equal(await store.openShared({ group: GROUP, termHash: TERM, sha256 }), null);
});

test('取件：旧端不认 offset 从 0 给起时从头来；续出来摘要不符删掉重取一次；从头取还不符给 integrity_error、不留坏文件', async () => {
  const base = join(dir, 'mismatch'), store = createAttachments(base), bytes = randomBytes(1000), sha256 = sha(bytes);
  const partial = (of, name = sha256) => mkdir(join(base, 'partial'), { recursive: true }).then(() => writeFile(join(base, 'partial', name), of));
  const offsets = [];
  await partial(bytes.subarray(0, 300));
  await store.receive({ conv: DM, sha256 }, async (offset, { start, write }) => { offsets.push(offset); await start(0); await write(bytes); });
  assert.deepEqual(offsets, [300]);
  assert.deepEqual(await read(await store.openLocal({ context: DM, sha256 })), bytes);

  const other = randomBytes(1000), otherSha = sha(other);
  offsets.length = 0;
  await partial(Buffer.alloc(300), otherSha);
  await store.receive({ conv: DM, sha256: otherSha }, async (offset, { start, write }) => { offsets.push(offset); await start(offset); await write(other.subarray(offset)); });
  assert.deepEqual(offsets, [300, 0]);
  assert.deepEqual(await read(await store.openLocal({ context: DM, sha256: otherSha })), other);

  const never = sha('不是这份');
  offsets.length = 0;
  await assert.rejects(store.receive({ conv: DM, sha256: never }, async (offset, { start, write }) => { offsets.push(offset); await start(0); await write(other); }), { code: 'integrity_error' });
  assert.deepEqual(offsets, [0]);
  assert.equal(await store.openLocal({ context: DM, sha256: never }), null);
  assert.deepEqual([await readdir(join(base, 'partial')), (await readdir(join(base, 'blobs'))).sort()], [[], [sha256, otherSha].sort()]);
});

test('崩溃残留：没写完的接管启动后清掉、没登记进索引的正文不供应也读不到、写到一半的索引不影响旧索引', async () => {
  const base = join(dir, 'crash'), bytes = randomBytes(100), sha256 = sha(bytes), path = await sourceOf('crash.bin', bytes);
  let store = createAttachments(base);
  const kept = await store.takeIn({ conv: DM, path: await sourceOf('kept.bin', 'kept') });
  await writeFile(join(base, 'incoming', 'half'), bytes.subarray(0, 50));
  await writeFile(join(base, 'blobs', sha256), bytes);
  await writeFile(join(base, 'index.json.tmp'), '{"v":2,"fil');
  store = createAttachments(base);
  assert.ok(await store.openShared({ conv: DM, sha256: kept.sha256 }));
  assert.equal(await store.openShared({ conv: DM, sha256 }), null);
  assert.equal(await store.openLocal({ context: DM, sha256 }), null);
  assert.deepEqual(await store.takeIn({ conv: DM, path }), { sha256, size: 100 });
  assert.deepEqual(await readdir(join(base, 'incoming')), []);
  assert.ok(await store.openShared({ conv: DM, sha256 }));
});

test('旧索引（v1）：分享的照旧按任期供应，取回的照旧读回，cache/ 并进 blobs/；搬到一半崩溃重来也一样', async () => {
  const [mine, got, both] = ['分享的', '取回的', '两边都有'].map(text => Buffer.from(text));
  for (const crashed of [false, true]) {
    const base = join(dir, `v1-${crashed}`), put = (sub, bytes) => writeFile(join(base, sub, sha(bytes)), bytes);
    await mkdir(join(base, 'blobs'), { recursive: true });
    await mkdir(join(base, 'cache'), { recursive: true });
    for (const bytes of [mine, both]) await put('blobs', bytes);
    await put(crashed ? 'blobs' : 'cache', got);
    await put('cache', both);
    // 0.7.0 写出来的样子。
    await writeFile(join(base, 'index.json'), JSON.stringify({ v: 1,
      blobs: { [sha(mine)]: { size: mine.length, name: 'a.txt', mime: 'text/plain', grants: [{ group: GROUP, termHash: TERM }, { group: GROUP2, termHash: TERM2 }] },
        [sha(both)]: { size: both.length, grants: [{ group: GROUP, termHash: TERM }] } },
      cache: { [sha(got)]: { size: got.length, grants: [{ group: GROUP, termHash: TERM }] }, [sha(both)]: { size: both.length, grants: [{ group: GROUP2, termHash: TERM2 }] } } }));
    const store = createAttachments(base), shared = (group, termHash, bytes) => store.openShared({ group, termHash, sha256: sha(bytes) });
    assert.deepEqual(await read(await shared(GROUP, TERM, mine)), mine);
    assert.ok(await shared(GROUP2, TERM2, mine));
    assert.equal(await shared(GROUP, TERM2, mine), null);
    assert.equal(await shared(GROUP, TERM, got), null);
    assert.ok(await shared(GROUP, TERM, both));
    assert.equal(await shared(GROUP2, TERM2, both), null);
    for (const [context, bytes] of [[GROUP, mine], [GROUP, got], [GROUP, both], [GROUP2, both]]) {
      assert.deepEqual((await store.readChunk({ context, sha256: sha(bytes), offset: 0, length: 100 })).bytes, bytes);
    }
    await assert.rejects(store.readChunk({ context: GROUP2, sha256: sha(got), offset: 0, length: 1 }), { code: 'not_found' });
    const { v, files } = await indexOf(base);
    assert.deepEqual([v, files[sha(mine)].name, files[sha(got)].uses], [2, 'a.txt', [{ context: GROUP, role: 'received' }]]);
    await assert.rejects(stat(join(base, 'cache')), { code: 'ENOENT' });
  }
});

test('100 MiB：接管、供应、取件都是流式的，常驻内存不随附件大小涨', async () => {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc'), path = join(dir, 'huge'), block = randomBytes(1024 * 1024);
  await pipeline(function* blocks() { for (let i = 0; i < 100; i++) yield block; }, createWriteStream(path));
  const sender = createAttachments(join(dir, 'huge-a')), receiver = createAttachments(join(dir, 'huge-b'));
  gc();
  const base = process.memoryUsage().arrayBuffers;
  let peak = 0;
  const sampler = setInterval(() => { gc(); peak = Math.max(peak, process.memoryUsage().arrayBuffers - base); }, 10);
  try {
    const { sha256, size } = await sender.takeIn({ conv: DM, path });
    assert.equal(size, MAX_ATTACHMENT_BYTES);
    const file = await sender.openShared({ conv: DM, sha256 });
    assert.deepEqual(await receiver.receive({ conv: DM, sha256 }, async (offset, { start, write }) => {
      await start(0);
      for await (const chunk of file.createReadStream()) await write(chunk);
    }), { sha256, size });
    assert.equal((await receiver.openLocal({ context: DM, sha256 })).size, size);
  } finally { clearInterval(sampler); }
  assert.ok(peak < 32 * 1024 * 1024, `常驻缓冲最多 ${peak} 字节`);
});

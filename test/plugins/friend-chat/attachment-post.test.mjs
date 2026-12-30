// 经 `post` 发附件，单聊与群聊同一套：声明、校验、先接管再签名发布、没发成就撤回登记，对端用真实的收取路径读出并取回。
// 几台真实的 startGroupEngine + startService 经 group-network-host.mjs 相连；上传照宿主的样子放在 `<id>/<name>` 与旁边的 `<id>.preview.jpg`。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, open, readFile, readdir, rm, truncate } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { SESSION_PROTOCOL } from '@coda-console/protocol/protocol';
import { pointProblem } from '@coda-console/protocol/validate';
import { cleanAttachments } from '../../../plugins/friend-chat/lib/envelope.mjs';
import { arrived, bytesOf, convOf, get, groupOf, keyOf, messages, network, sha } from './attachment-fixtures.mjs';
import { until } from './group-network-host.mjs';

const LIMIT = 100 * 1024 * 1024, NONE = { code: 'unsupported', effects: 'none' };
const lost = (code, effects) => Object.assign(new Error(code), { code, effects });
const file = (upload, more) => ({ type: 'file', name: 'a.bin', upload, ...more });
/** `node` 自己存储里登记着的：正文名单与「我发的」用途。 */
async function stored(node) {
  const base = join(node.dir, 'group-attachments'), blobs = await readdir(join(base, 'blobs')).catch(() => []);
  const { files } = JSON.parse(await readFile(join(base, 'index.json'), 'utf8').catch(() => '{"files":{}}'));
  return { blobs: blobs.sort(), sent: Object.entries(files).flatMap(([sha256, { uses }]) => uses.filter(use => use.role === 'sent').map(use => `${use.context} ${sha256}`)).sort(),
    incoming: await readdir(join(base, 'incoming')).catch(() => []) };
}
const EMPTY = { blobs: [], sent: [], incoming: [] };

// 两种对话的同一段用例：`context` 是这段对话的 ID，`other` 是会话 key 的另一半，`signed()` 数签过几条消息，
// `fail(error, { lands })` 让下一次签名发布失败，`body()` 是最近签出的正文，`fetch(sha256)` 让 B 直接向 A 要一份。
const talks = {
  单聊: async (net, a, b) => ({ context: convOf(a, b), other: a, mine: b, signed: () => a.publishes.filter(one => one.kind === 'friend-chat/event').length,
    fail: (error, options) => a.faults.publish.push({ error, ...options }), body: () => net.events.at(-1).body,
    fetch: sha256 => b.engine.attachments.cacheDirectAttachment({ peer: a.root, machine: a.machine, sha256 }) }),
  群聊: async (net, a, b) => {
    const group = await groupOf(a, b), texts = () => a.signs.filter(one => one.body.type === 'text');
    return { context: group, other: group, mine: group, signed: () => texts().length, fail: error => a.faults.sign.push(error), body: () => texts().at(-1).body,
      fetch: sha256 => b.engine.attachments.cacheGroupAttachment({ group, fromAuthor: a.root, sha256 }) };
  },
};
async function setup(t, prepare, options) {
  const [net, a, b] = await network(t, ['A', 'B'], options), talk = await prepare(net, a, b), key = keyOf(a, talk.mine);
  // 输入都合乎正式的 schema：不收是插件自己拒的。
  const say = async (parts, { text = '[文件] a.bin', ...rest } = {}) => {
    assert.equal(pointProblem(SESSION_PROTOCOL.operations.post.input, { text, parts }, '输入'), null);
    return a.post(key, { text, parts }, rest);
  };
  return { net, a, b, ...talk, key, say, head: async () => (await a.sessions())[key].status.head,
    /** B 那边等到第 n 条消息。 */
    async got(n) { await until(async () => (await messages(b, talk.other)).length >= n, `B 收到第 ${n} 条`); return (await messages(b, talk.other))[n - 1]; } };
}

/**
 * 发两个附件，停在第二个的接管中途：它的上传换成命名管道，写端要等接管打开了它才开得成，写完关上之前接管读不到头。
 * 停住时第一个（连预览图）已登记、第二个还没有，这时做 `act()`，做完放行，给这次发送的结果。
 */
async function duringSecond({ a, context, say }, act, options) {
  const [first, preview, second] = [randomBytes(100), randomBytes(20), randomBytes(100)];
  const one = await a.upload({ name: 'a.jpg', bytes: first, preview }), two = await a.upload({ name: 'b.bin', bytes: second }), { path } = a.uploads.get(two);
  await rm(path);
  execFileSync('mkfifo', [path]);
  const going = say([file(one), file(two)], options), opening = open(path, 'w');
  try { await Promise.race([opening, going.then(() => assert.fail('没等第二个就发完了'))]); } catch (e) {
    // 没走到第二个：自己打开读端，放开等着的写端，不让它挂住进程。
    const both = await open(path, 'r+');
    await (await opening).close();
    await both.close();
    throw e;
  }
  const writer = await opening;
  try {
    const { blobs, sent } = await stored(a), collected = [sha(first), sha(preview)].sort();
    assert.deepEqual({ blobs, sent }, { blobs: collected, sent: collected.map(sha256 => `${context} ${sha256}`) });
    await act();
  } finally {
    await writer.write(second);
    await writer.close();
  }
  return going;
}

for (const [name, prepare] of Object.entries(talks)) {
  test(`${name}：图片、视频、文件、语音各发一条，再发一条多附件加附言；自己这边立刻可读可取，对方自动取回、字节一致`, async t => {
    const { net, a, b, context, key, mine, say, got, body, head } = await setup(t, prepare);
    const [photo, video, pdf, voice, small, cover] = Array.from({ length: 6 }, (_, i) => randomBytes(30_000 + i));
    const image = await a.upload({ name: 'IMG_1.jpg', bytes: photo, mime: 'image/jpeg', width: 40, height: 30, thumb: 'QUJD', preview: small });
    const movie = await a.upload({ name: 'v.mp4', bytes: video, mime: 'video/quicktime', duration: 9, preview: cover });
    const notes = await a.upload({ name: 'notes.pdf', bytes: pdf, mime: 'application/pdf' });
    const spoken = await a.upload({ name: 'voice.m4a', bytes: voice, mime: 'audio/mp4', duration: 12.4, width: 1, height: 1, thumb: 'QUJD', preview: small });
    const sha256 = sha(photo), jpeg = bytes => ({ sha256: sha(bytes), size: bytes.length, mime: 'image/jpeg' });
    const cases = [
      // 片段没写的用上传自带的；写了的以片段为准，大小以实测为准。
      ['[图片] IMG_1.jpg', [{ type: 'image', name: 'IMG_1.jpg', size: 7, upload: image }], [{ type: 'image', name: 'IMG_1.jpg', mime: 'image/jpeg', width: 40, height: 30, thumb: 'QUJD', size: photo.length, sha256, preview: jpeg(small) }], [photo]],
      ['[视频] 片段.mp4', [{ type: 'video', name: '片段.mp4', mime: 'video/mp4', width: 8, height: 6, duration: 3, thumb: 'REVG', upload: movie }],
        [{ type: 'video', name: '片段.mp4', mime: 'video/mp4', width: 8, height: 6, duration: 3, thumb: 'REVG', size: video.length, sha256: sha(video), preview: jpeg(cover) }], [video]],
      ['[文件] notes.pdf', [{ type: 'file', name: 'notes.pdf', upload: notes }], [{ type: 'file', name: 'notes.pdf', mime: 'application/pdf', size: pdf.length, sha256: sha(pdf) }], [pdf]],
      ['[语音] 12″', [{ type: 'audio', name: 'voice.m4a', upload: spoken }], [{ type: 'audio', name: 'voice.m4a', mime: 'audio/mp4', duration: 12.4, size: voice.length, sha256: sha(voice) }], [voice]],
      ['[图片] IMG_1.jpg\n[文件] notes.pdf\n看这些', [{ type: 'text', text: '看这些' }, { type: 'image', name: 'IMG_1.jpg', upload: image }, { type: 'file', name: 'notes.pdf', upload: notes }], null, [photo, pdf]],
    ];
    for (const [index, [text, parts, described, originals]] of cases.entries()) {
      const { message } = await say(parts, { text });
      // 自己这边：ID、游标、head 与读到的一致，原件与预览图马上取得到。
      const own = (await messages(a, mine)).at(-1);
      assert.deepEqual([own.id, own.cursor, await head()], [message.id, message.cursor, message.cursor]);
      for (const part of own.parts.filter(part => part.blob)) for (const blob of [part.blob, ...(part.preview ? [part.preview] : [])]) {
        assert.equal(sha(await bytesOf(await get(a, blob))), blob.sha256);
      }
      const signed = body();
      assert.equal(signed.text, text, '代写文字原样签进正文');
      if (described) assert.deepEqual([signed.attachments, 'parts' in signed], [described, false]);
      else assert.deepEqual(signed.parts, [{ type: 'text', text: '看这些' }]);
      assert.equal(signed.machine, context.startsWith('dm:') ? a.machine : undefined);

      // 对方：同样的片段，自动取回。
      const seen = await got(index + 1), media = seen.parts.filter(part => part.blob);
      assert.equal(seen.text, text);
      assert.deepEqual(seen.parts.map(part => part.text ?? part.type), parts.map(part => part.text ?? part.type));
      for (const [at, bytes] of originals.entries()) {
        await arrived(b, media[at].blob);
        assert.deepEqual(await bytesOf(await get(b, media[at].blob)), bytes);
        if (media[at].preview) { await arrived(b, media[at].preview); assert.equal(sha(await bytesOf(await get(b, media[at].preview))), media[at].preview.sha256); }
      }
    }
    assert.ok(net.tunnels.every(one => one.from === 'B'), '自己发的不去取');
  });

  test(`${name}：预览图读不到、是空的或超过 2 MiB 就当没有，照样发出`, async t => {
    const { a, say, body } = await setup(t, prepare);
    for (const spoil of [path => rm(path), path => truncate(path, 0), path => truncate(path, 2 * 1024 * 1024 + 1)]) {
      const upload = await a.upload({ name: 'a.jpg', bytes: randomBytes(100), preview: randomBytes(10) });
      await spoil(join(dirname(a.uploads.get(upload).path), `${upload}.preview.jpg`));
      await say([{ type: 'image', name: 'a.jpg', upload }]);
      assert.equal('preview' in body().attachments[0], false);
    }
  });

  test(`${name}：不收的一律 unsupported，不接管、不签名、不推进 head`, async t => {
    const { a, say, signed, head } = await setup(t, prepare), text = value => ({ type: 'text', text: value });
    const [one, voice, long, huge] = [await a.upload({ name: 'a.bin', bytes: randomBytes(10) }), await a.upload({ name: 'v.m4a', bytes: randomBytes(10), duration: 5 }),
      await a.upload({ name: 'v.m4a', bytes: randomBytes(10), duration: 60.5 }), await a.upload({ name: 'big.bin', bytes: randomBytes(10) })];
    a.uploads.get(huge).size = LIMIT + 1;
    const audio = (upload, more) => ({ type: 'audio', name: 'v.m4a', upload, ...more }), reference = { type: 'reference', kindTitle: '远程浏览器', symbol: 'globe', title: 'x', machine: 'y' };
    const refused = {
      超过九个: Array(10).fill(file(one)),
      不收的类型: [file(one), { type: 'tool', text: 'x' }],
      没有上传: [{ type: 'image', name: 'a.jpg', thumb: 'QUJD' }],
      旧写法: [{ type: 'image', name: 'a.jpg', service: 'media', path: 'a.jpg' }],
      语音与别的混: [audio(voice), file(one)],
      两条语音: [audio(voice), audio(voice)],
      语音带附言: [text('听'), audio(voice)],
      附件与引用混: [reference, file(one)],
      两段附言: [text('一'), text('二'), file(one)],
      附言不在最前: [file(one), text('看')],
      空附言: [text(''), file(one)],
      语音太长: [audio(long)],
      片段写的时长太长: [audio(voice, { duration: 61 })],
      太大: [file(one), file(huge)],
    };
    for (const [what, parts] of Object.entries(refused)) await assert.rejects(say(parts), error => { assert.deepEqual({ code: error.code, effects: error.effects }, NONE, what); return true; });
    await assert.rejects(say([file(huge)]), { message: /100 MB/ });
    assert.deepEqual([await stored(a), signed(), await head()], [EMPTY, 0, undefined]);
    // 界面写 60″ 的收，九个也收。
    await say([audio(voice, { duration: 60.4 })], { text: '[语音] 60″' });
    await say(Array(9).fill(file(one)));
    assert.equal(signed(), 2);
  });

  test(`${name}：明确没发出（签名被拒、正文太大、接管到一半失败、取消）就撤回登记、删掉正文，head 不动`, async t => {
    const talk = await setup(t, prepare), { a, say, signed, fail, head } = talk;
    const [one, two, gone] = [await a.upload({ name: 'a.jpg', bytes: randomBytes(100), preview: randomBytes(20) }), await a.upload({ name: 'b.bin', bytes: randomBytes(100) }),
      await a.upload({ name: 'c.bin', bytes: randomBytes(30) })];
    await rm(a.uploads.get(gone).path);
    const clean = async () => assert.deepEqual([await stored(a), await head()], [EMPTY, undefined]);

    // 签名发布那一刻原件与预览图已经收好。
    const { call } = a.coda;
    let held;
    a.coda.call = async (...args) => { held = (await stored(a)).blobs.length; return call(...args); };
    fail(lost('invalid_state', 'none'));
    await assert.rejects(say([file(one), file(one), file(two)]), { code: 'invalid_state', effects: 'none' });
    assert.equal(held, 3, '先接管，后签名');
    await clean();
    a.coda.call = call;

    const before = signed();
    await assert.rejects(say([file(one)], { text: '长'.repeat(20_000) }), { code: 'invalid_input', effects: 'none' });
    await assert.rejects(say([file(one), file(gone)]), { code: 'unavailable', effects: 'none' });
    await assert.rejects(say([file(one), file('没有这个上传')]), { code: 'unavailable', effects: 'none' });
    await clean();

    const early = AbortSignal.abort();
    await assert.rejects(say([file(one)], { signal: early }), error => error === early.reason);
    const midway = new AbortController();
    await assert.rejects(duringSecond(talk, () => midway.abort(), { signal: midway.signal }), error => error === midway.signal.reason);
    await clean();
    assert.equal(signed(), before);
    // 撤干净之后照样能重发。
    const sent = await say([file(one)]);
    assert.equal(await head(), sent.message.cursor);
  });

  test(`${name}：同一文件此前在这里发成过，或别的对话在用：这次没发成不动它们`, async t => {
    const { net, a, b, context, say, fail, got, fetch } = await setup(t, prepare), bytes = randomBytes(5000), sha256 = sha(bytes), upload = await a.upload({ name: 'a.bin', bytes });
    net.offline(b);
    await say([file(upload)]);
    fail(lost('invalid_state', 'none'));
    await assert.rejects(say([file(upload)]), { code: 'invalid_state' });
    assert.deepEqual(await stored(a), { blobs: [sha256], sent: [`${context} ${sha256}`], incoming: [] });
    const { group } = await a.engine.membership.createGroup({ title: '别的群' });
    a.faults.sign.push(lost('invalid_state', 'none'));
    await assert.rejects(a.post(`${a.root}:${group}`, { text: 'x', parts: [file(upload)] }), { code: 'invalid_state' });
    assert.deepEqual(await stored(a), { blobs: [sha256], sent: [`${context} ${sha256}`], incoming: [] });
    net.online(b);
    net.touch(b);
    await net.clock.advance(60_000);
    const { parts: [{ blob }] } = await got(1);
    await arrived(b, blob, '旧消息的附件照样取得到');
    assert.deepEqual(await fetch(sha256), { sha256, size: 5000 });
  });

  test(`${name}：结果未知时登记留着，对方来取仍给；之后再发同一文件失败也不撤它`, async t => {
    const { a, say, fail, fetch } = await setup(t, prepare), [bytes, small] = [randomBytes(4000), randomBytes(50)], upload = await a.upload({ name: 'a.jpg', bytes, preview: small });
    fail(lost('unavailable', 'unknown'), { lands: true });
    await assert.rejects(say([file(upload)]), { code: 'unknown', effects: 'unknown' });
    assert.deepEqual((await stored(a)).blobs, [sha(bytes), sha(small)].sort());
    fail(lost('invalid_state', 'none'));
    await assert.rejects(say([file(upload)]), { code: 'invalid_state' });
    for (const one of [bytes, small]) assert.deepEqual(await fetch(sha(one)), { sha256: sha(one), size: one.length });
  });

  test(`${name}：两条同时发同一个文件，一条失败另一条照样供应，不论先后`, async t => {
    const { a, say, fail, fetch, head } = await setup(t, prepare);
    for (const [index, order] of [[true, false], [false, true]].entries()) {
      const bytes = randomBytes(200_000 + index), upload = await a.upload({ name: 'a.bin', bytes });
      // 群签名与单聊发布都按到来先后取排着的失败，null 是放行。
      const queue = a.faults[name === '单聊' ? 'publish' : 'sign'];
      queue.push(...order.map(ok => ok ? null : name === '单聊' ? { error: lost('invalid_state', 'none') } : lost('invalid_state', 'none')));
      const results = await Promise.allSettled([say([file(upload)]), say([file(upload)])]);
      assert.deepEqual(results.map(one => one.status === 'fulfilled'), order);
      assert.deepEqual(await fetch(sha(bytes)), { sha256: sha(bytes), size: bytes.length });
      assert.equal(await head(), results.find(one => one.status === 'fulfilled').value.message.cursor);
    }
  });

  test(`${name}：要了才说收哪些附件，没要的读法一字不变；能发的会话才声明收语音`, async t => {
    const { net, a, b, key, say, mine } = await setup(t, prepare);
    await a.post(key, { text: '你好' });
    await say([file(await a.upload({ name: 'a.bin', bytes: randomBytes(10) }))]);
    const plain = await a.read(key, {}), asked = await a.read(key, { accept: ['attachments'] });
    assert.deepEqual(Object.keys(plain), ['messages', 'cursor', 'more']);
    assert.deepEqual(asked, { ...plain, attachments: { types: ['image', 'video', 'file'], maxSize: 104857600, maxCount: 9 } });
    for (const input of [{ accept: ['reference'] }, { limit: 100 }]) assert.equal(JSON.stringify(await a.read(key, input)), JSON.stringify(plain));
    const status = async () => (await a.sessions())[key].status;
    assert.deepEqual((await status()).accepts, { audio: { maxDuration: 60 } });
    if (name === '单聊') net.unfriend(a, b); else await a.engine.membership.leaveGroup(mine);
    await a.settled();
    await until(async () => (await status()).state === 'unreachable', '不能发了');
    assert.equal('accepts' in await status(), false);
    assert.deepEqual((await a.read(key, {})).messages, plain.messages);
    await assert.rejects(say([file('u')]), { code: 'invalid_state', effects: 'none' });
  });
}

test('群的正文有自己的上限：带附件也绕不过；缩略图放不下就去掉，消息照发', async t => {
  const { a, b, say, body, got } = await setup(t, talks.群聊), upload = await a.upload({ name: 'a.jpg', bytes: randomBytes(10), thumb: 'A'.repeat(8192) });
  await assert.rejects(say([file(upload)], { text: 'x'.repeat(16 * 1024 + 1) }), { code: 'invalid_input', effects: 'none' });
  assert.deepEqual(await stored(a), EMPTY);
  await say(Array(9).fill(file(upload)), { text: 'x'.repeat(16 * 1024) });
  const { attachments } = body();
  assert.ok(attachments.length === 9 && attachments.filter(one => one.thumb).length < 5);
  assert.equal(cleanAttachments(attachments).length, 9);
  assert.equal((await got(1)).parts.length, 9);
});

test('发到一半退群：这条发不出，新加的登记与正文都撤掉', async t => {
  const talk = await setup(t, talks.群聊), { a, context, signed } = talk;
  // leaveGroup 返回时退群已入账，第一个附件的登记也已改写成不供应。
  await assert.rejects(duringSecond(talk, () => a.engine.membership.leaveGroup(context)), { code: 'invalid_state', effects: 'none' });
  assert.equal(signed(), 0);
  assert.deepEqual(await stored(a), EMPTY);
});

test('群页面在发送途中分享了同一个文件：这条没发成，页面分享的照样供应', async t => {
  const { a, context, say, fetch } = await setup(t, talks.群聊), bytes = randomBytes(100), upload = await a.upload({ name: 'a.bin', bytes }), { call } = a.coda;
  a.coda.call = async (...args) => {
    a.coda.call = call;
    await a.engine.attachments.registerGroupAttachment({ group: context, bytes });
    throw lost('invalid_state', 'none');
  };
  await assert.rejects(say([file(upload)]), { code: 'invalid_state' });
  assert.deepEqual(await fetch(sha(bytes)), { sha256: sha(bytes), size: 100 });
});

test('索引写不进去：这条明确没发出，抄好的正文不留在盘上', async t => {
  const { a, say, signed } = await setup(t, talks.单聊), upload = await a.upload({ name: 'a.bin', bytes: randomBytes(100) }), blocked = join(a.dir, 'group-attachments', 'index.json.tmp');
  await mkdir(blocked, { recursive: true });
  await assert.rejects(say([file(upload)]), { code: 'unavailable', effects: 'none' });
  assert.deepEqual([await stored(a), signed()], [EMPTY, 0]);
  await rm(blocked, { recursive: true });
  await say([file(upload)]);
  assert.equal((await stored(a)).blobs.length, 1);
});

test('单聊：自己发出的附件消息，存下的就是账本里那条原件', async t => {
  const { net, a, b, say } = await setup(t, talks.单聊);
  await say([{ type: 'text', text: '看' }, file(await a.upload({ name: 'a.bin', bytes: randomBytes(10) }))], { text: '[文件] a.bin\n看' });
  const name = value => sha(value).slice(0, 24), path = join(a.dir, 'roots', name(a.root), `${name(convOf(a, b))}.v2.json`);
  const [{ author, id, version, body }] = net.events;
  assert.ok(body.attachments);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).messages, [{ localSeq: 1, author, id, version, body }]);
});

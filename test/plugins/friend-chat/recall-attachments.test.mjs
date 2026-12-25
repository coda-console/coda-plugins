// 撤回带附件的消息：撤回方停止提供、断开正在传的、删掉自己存的；收到方不再取、停下在取的、删掉已取回的；还被用着的都留着。单聊、群聊同一套。
// 几台真实的 startGroupEngine + startService 经 group-network-host.mjs 相连，附件都经 `post` 发出；对方是 0.8.0、0.9.0 的用真实旧模块。
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { appendFile, cp, mkdir, readFile, readdir, rm, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { answer, arrived, bytesOf, convOf, get, sha } from './attachment-fixtures.mjs';
import { invite, until } from './group-network-host.mjs';
import { byId, KINDS, over, recall, talk } from './interaction-fixtures.mjs';
import { OLD_VERSIONS, oldModules } from './old-modules.mjs';

const ENDPOINT = { plugin: 'friend-chat', name: 'attachment' }, NONE = { blobs: [], partial: [], uses: [] };
const base = node => join(node.dir, 'group-attachments');
const names = path => readdir(path).then(list => list.sort(), () => []);
/** 一端附件存储里还有什么：正文、没取完的、登记着的用途。 */
async function stored(node) {
  const { files } = JSON.parse(await readFile(join(base(node), 'index.json'), 'utf8').catch(() => '{"files":{}}'));
  return { blobs: await names(join(base(node), 'blobs')), partial: await names(join(base(node), 'partial')),
    uses: Object.entries(files).flatMap(([sha256, { uses }]) => uses.map(({ context, role }) => `${context} ${role} ${sha256}`)).sort() };
}
const emptied = node => until(async () => JSON.stringify(await stored(node)) === JSON.stringify(NONE), `${node.name} 什么都没剩`);
const idle = () => new Promise(resolve => setTimeout(resolve, 30));

/** 在一段对话上加：`send` 经 post 发一个附件（可带预览图），`blobs` 是一条消息里各附件的地址，`ask` 让 `by` 直接向 `from` 的端点要一份。 */
function files(net, chat, context) {
  return {
    async send(node, bytes, { preview, ...options } = {}) {
      const upload = await node.upload({ name: 'a.bin', bytes, preview });
      return chat.post(node, { text: '[文件] a.bin', parts: [{ type: 'file', name: 'a.bin', upload }] }, options);
    },
    async blobs(node, message) {
      await chat.seen(node, message);
      return byId(await chat.read(node), message).parts.flatMap(({ blob, preview }) => preview ? [blob, preview] : [blob]);
    },
    /** 不经插件的取件逻辑，给 `{ head, size, error }`。 */
    async ask(by, from, sha256) {
      const stream = await by.dial({ route: [{ author: from.root, machine: from.machine }], endpoint: ENDPOINT, context }), chunks = [];
      let error = null;
      stream.end(`${JSON.stringify({ v: 1, sha256 })}\n`);
      try { for await (const chunk of stream) chunks.push(chunk); } catch (e) { error = e.code; }
      const got = Buffer.concat(chunks), at = got.indexOf('\n');
      return { head: at < 0 ? null : JSON.parse(got.subarray(0, at).toString('utf8')), size: got.length - at - 1, error };
    },
  };
}
async function setup(t, kind, options) {
  const chat = await talk(t, kind, options), context = chat.group ?? convOf(chat.a, chat.b);
  return { ...chat, context, ...files(chat.net, chat, context) };
}
/** 正文给到 `limit` 字节后停住不动，直到隧道断开。 */
const stuckAt = limit => ({ from, offset, chunk }) => (from === 'target' && offset >= limit ? new Promise(() => {}) : chunk);
const refused = async (chat, by, from, sha256) => assert.deepEqual((({ head: { ok, code }, size }) => ({ ok, code, size }))(await chat.ask(by, from, sha256)), { ok: false, code: 'not_found', size: 0 });

for (const kind of KINDS) {
  test(`${kind}：撤回后新开的取件被拒，两边存的原件与预览图都删掉，旧地址读到「没有」；用户原来的文件不动`, async t => {
    const chat = await setup(t, kind), { a, b, send, blobs, post, seen } = chat, photo = randomBytes(50_000), small = randomBytes(300);
    const sent = await send(a, photo, { preview: small }), theirs = await blobs(b, sent), mine = await blobs(a, sent), [{ path }] = a.uploads.values();
    for (const blob of theirs) await arrived(b, blob);
    const gone = await post(a, recall(sent));
    for (const sha256 of [sha(photo), sha(small)]) await refused(chat, b, a, sha256);
    await seen(b, gone);
    for (const node of [a, b]) await emptied(node);
    for (const [node, list] of [[a, mine], [b, theirs]]) for (const blob of list) assert.deepEqual(await answer(node, blob), [404, 'not_found']);
    assert.deepEqual(await readFile(path), photo);
    // 再撤一次、重放一遍、重启，都不报错、不多出什么。
    assert.deepEqual(await post(a, recall(sent)), gone);
    for (const node of [a, b]) { chat.net.touch(node); await node.settled(); await node.service.settled(); await node.stop(); await node.start(); await node.service.settled(); assert.deepEqual(await stored(node), NONE); }
  });

  test(`${kind}：传到一半撤回，对方得到的是失败、不是完整文件，半份不留，之后也不再取`, async t => {
    const chat = await setup(t, kind), { net, a, b, send, blobs, ask, post } = chat, bytes = randomBytes(1_000_000);
    net.wire = stuckAt(400_000);
    const sent = await send(a, bytes), [blob] = await blobs(b, sent), direct = ask(b, a, sha(bytes));
    await until(async () => (await stored(b)).partial.length === 1 && net.active.size === 2, '两条都传到一半');
    await post(a, recall(sent));
    const { head, size, error } = await direct;
    assert.deepEqual([head.ok, error], [true, 'interrupted']);
    assert.ok(size > 0 && size < bytes.length);
    await until(() => net.active.size === 0, '都断了');
    net.wire = null;
    await emptied(b);
    await emptied(a);
    const dialed = net.tunnels.length;
    await net.clock.advance(120_000);
    await idle();
    assert.equal(net.tunnels.length, dialed);
    assert.deepEqual(await answer(b, blob), [404, 'not_found']);
  });

  test(`${kind}：连不上在退避、在排队的，撤回后不再取；没撤回的照常取到`, async t => {
    const { net, a, b, send, blobs, say } = await setup(t, kind), open = b.coda.openTunnel;
    b.coda.openTunnel = async () => { throw Object.assign(new Error('连不上'), { code: 'peer_offline', effects: 'none' }); };
    const [one, two, kept] = [await send(a, randomBytes(1000)), await send(a, randomBytes(3_000_000)), await send(a, randomBytes(3_000_001))];
    const [[waiting], [queued], [wanted]] = [await blobs(b, one), await blobs(b, two), await blobs(b, kept)];
    assert.equal((await answer(b, waiting))[0], 409);
    for (const sent of [one, two]) await say(a, recall(sent));
    b.coda.openTunnel = open;
    await net.clock.advance(60_000);
    await arrived(b, wanted);
    await idle();
    assert.deepEqual([net.tunnels.length, (await stored(b)).blobs], [1, [wanted.sha256]]);
    for (const blob of [waiting, queued]) assert.deepEqual(await answer(b, blob), [404, 'not_found']);
  });

  test(`${kind}：同一份内容还有别的有效消息，留着并照常能取；最后一条也撤回了才删`, async t => {
    const chat = await setup(t, kind), { a, b, send, blobs, say, ask } = chat, bytes = randomBytes(20_000);
    const [first, second] = [await send(a, bytes), await send(a, bytes)], [blob] = await blobs(b, second);
    await arrived(b, blob);
    await say(a, recall(first));
    await idle();
    assert.deepEqual([(await answer(b, blob))[0], (await answer(a, (await blobs(a, second))[0]))[0], (await ask(b, a, sha(bytes))).size], [200, 200, bytes.length]);
    await say(a, recall(second));
    for (const node of [a, b]) await emptied(node);
    // 撤回之后又发来同一份，照常取到。
    const [again] = await blobs(b, await send(a, bytes));
    await arrived(b, again);
  });

  test(`${kind}：同一份内容两个人都发过，各撤各的：没撤的那条两边都照常能看，撤了的一方不再提供`, async t => {
    const chat = await setup(t, kind), { a, b, context, send, blobs, say, ask } = chat, bytes = randomBytes(20_000), sha256 = sha(bytes);
    const hers = await send(a, bytes), [blob] = await blobs(b, hers);
    await arrived(b, blob);
    const his = await send(b, bytes);
    await blobs(a, his);
    await say(a, recall(hers));
    await until(async () => (await stored(a)).uses.every(use => use.includes(' received ')) && (await stored(b)).uses.length === 1, '各收回一种用途');
    assert.deepEqual([(await stored(a)).uses, (await stored(b)).uses], [[`${context} received ${sha256}`], [`${context} sent ${sha256}`]]);
    await refused(chat, b, a, sha256);
    assert.equal((await ask(a, b, sha256)).size, bytes.length);
    for (const node of [a, b]) assert.deepEqual(await bytesOf(await get(node, (await blobs(node, his))[0])), bytes);
    await say(b, recall(his));
    for (const node of [a, b]) await emptied(node);
  });

  test(`${kind}：撤回后把同一份再发一次，发到一半有别的消息进来也不误删；没发成的不留下`, async t => {
    const chat = await setup(t, kind), { a, b, send, blobs, say, ask } = chat, bytes = randomBytes(20_000), { call } = a.coda, before = await send(a, bytes);
    // 等 B 取完再撤回：正在取时断开，B 会先退避 5 秒。
    await arrived(b, (await blobs(b, before))[0]);
    await say(a, recall(before));
    await emptied(a);
    for (const fails of [true, false]) {
      let go, reached;
      const held = new Promise(resolve => { go = resolve; }), signing = new Promise(resolve => { reached = resolve; });
      a.coda.call = async (ref, operation, input, options) => {
        if (input.body?.attachments) { reached(); await held; if (fails) throw Object.assign(new Error('不签'), { code: 'forbidden', effects: 'none' }); }
        return call(ref, operation, input, options);
      };
      const sending = send(a, bytes);
      sending.catch(() => {});
      await signing;
      await say(b, '插一句');
      await idle();
      assert.equal((await stored(a)).blobs.length, 1, '正在发的留着');
      go();
      if (fails) { await assert.rejects(sending, { effects: 'none' }); await emptied(a); await refused(chat, b, a, sha(bytes)); continue; }
      const [blob] = await blobs(b, await sending);
      await arrived(b, blob);
      await say(b, '再插一句');
      await idle();
      assert.equal((await ask(b, a, sha(bytes))).size, bytes.length);
    }
  });

  test(`${kind}：撤回写进了日志、文件还没删就退出：重启后接着删，这期间也不对外给；删到一半退出的也一样`, async t => {
    const chat = await setup(t, kind), { a, b, send, blobs, say, ask } = chat, bytes = randomBytes(20_000), sha256 = sha(bytes);
    const sent = await send(a, bytes), [blob] = await blobs(b, sent);
    await arrived(b, blob);
    // 存下撤回之前的附件目录，撤回之后换回去：日志是新的，文件还是旧的。
    for (const node of [a, b]) await cp(base(node), `${base(node)}-before`, { recursive: true });
    await say(a, recall(sent));
    for (const node of [a, b]) await emptied(node);
    for (const half of [false, true]) for (const node of [a, b]) {
      await node.stop();
      await rm(base(node), { recursive: true });
      await cp(`${base(node)}-before`, base(node), { recursive: true });
      if (half) await rm(join(base(node), 'blobs', sha256));
      if (node === b) {
        await mkdir(join(base(b), 'partial'), { recursive: true });
        await writeFile(join(base(b), 'partial', sha256), bytes.subarray(0, 5000));
      }
      let up = false;
      const starting = node.start().finally(() => { up = true; });
      // A 起来的途中 B 一直在要。
      while (!up) {
        if (node === a) assert.notEqual((await ask(b, a, sha256).catch(() => null))?.head?.ok, true);
        await new Promise(setImmediate);
      }
      await starting;
      await emptied(node);
    }
    assert.deepEqual(await answer(b, blob), [404, 'not_found']);
    await refused(chat, b, a, sha256);
  });

  test(`${kind}：撤回先到、原消息后到：附件从不去取`, async t => {
    const { net, a, b, group, send, post, seen, read } = await setup(t, kind);
    if (group) {
      // B 停着时把两条原件按相反的先后写进它的日志，开起来重放。
      await b.stop();
      const log = async node => { const [root] = await readdir(join(node.dir, 'roots')), dir = join(node.dir, 'roots', root, 'groups'), [one] = await readdir(dir); return join(dir, one, 'events.ndjson'); };
      const sent = await send(a, randomBytes(1000)), gone = await post(a, recall(sent)), lines = (await readFile(await log(a), 'utf8')).trim().split('\n');
      await appendFile(await log(b), `${lines.at(-1)}\n${lines.at(-2)}\n`);
      await b.start();
      await until(async () => byId(await read(b), sent)?.recalled && byId(await read(b), gone), 'B 都有了');
    } else {
      const { query } = b.coda;
      let hidden = null;
      b.coda.query = async (...args) => { const result = await query(...args); return hidden ? { ...result, records: result.records.filter(hidden) } : result; };
      hidden = record => !record.body.attachments;
      const sent = await send(a, randomBytes(1000));
      await post(a, recall(sent));
      await b.settled();
      await b.service.settled();
      assert.deepEqual(await read(b), []);
      hidden = null;
      net.touch(b);
      await seen(b, sent);
      assert.equal(byId(await read(b), sent).recalled, true);
    }
    await net.clock.advance(60_000);
    await idle();
    assert.deepEqual([net.tunnels.length, await stored(b)], [0, NONE]);
  });

  test(`${kind}：删文件时出错：照样不再对外给，一分钟后接着删`, async t => {
    const { net, a, b, send, blobs, say, ask } = await setup(t, kind), bytes = randomBytes(20_000), sent = await send(a, bytes), blocked = join(base(a), 'index.json.tmp');
    await arrived(b, (await blobs(b, sent))[0]);
    await mkdir(blocked);
    await say(a, recall(sent));
    assert.notEqual((await ask(b, a, sha(bytes))).head?.ok, true);
    assert.equal((await stored(a)).uses.length, 1);
    await rmdir(blocked);
    await net.clock.advance(60_000);
    await emptied(a);
  });

  test(`${kind}：一条消息两份附件，撤回时第一份删不掉：两份正在传的都断开，第二份照样删掉，之后补删第一份`, async t => {
    const chat = await setup(t, kind), { net, a, b, post, ask } = chat, both = [randomBytes(1_000_000), randomBytes(1_000_001)], [first, second] = both.map(sha);
    net.wire = stuckAt(400_000);
    const parts = [];
    for (const bytes of both) parts.push({ type: 'file', name: 'a.bin', upload: await a.upload({ name: 'a.bin', bytes }) });
    const sent = await post(a, { text: '[文件] a.bin\n[文件] a.bin', parts }), direct = [first, second].map(sha256 => ask(b, a, sha256));
    await until(() => [...net.active].filter(tunnel => tunnel.trace.some(([from, type]) => from === 'target' && type === 'data')).length >= 3, '两份都在传，B 自己也在取');
    // 正文的位置换成目录，删除就报错。
    const blocked = join(base(a), 'blobs', first);
    await rm(blocked);
    await mkdir(blocked);
    await post(a, recall(sent));
    await until(() => net.active.size === 0, '都断了');
    assert.deepEqual((await Promise.all(direct)).map(({ error }) => error), ['interrupted', 'interrupted']);
    await until(async () => (await stored(a)).uses.length === 1, '第二份删了');
    assert.deepEqual([(await stored(a)).blobs, (await stored(a)).uses], [[first], [`${chat.context} sent ${first}`]]);
    net.wire = null;
    for (const sha256 of [first, second]) assert.notEqual((await ask(b, a, sha256)).head?.ok, true);
    await rmdir(blocked);
    await net.clock.advance(60_000);
    await emptied(a);
  });
}

test('同一份内容在别的对话里也用着：只收回撤回的那段对话，别的照常能看能取，正在取的也不耽误', async t => {
  const chat = await setup(t, '单聊'), { net, a, b, context, send, say } = chat, bytes = randomBytes(1_000_000), sha256 = sha(bytes);
  const { group } = await a.engine.createGroup({ title: '群' });
  await invite(a, b, group);
  const crowd = over(group, [a, b]), shared = files(net, crowd, group);
  net.wire = stuckAt(400_000);
  const sent = await send(a, bytes), kept = await shared.send(a, bytes), [old] = await chat.blobs(b, sent), [blob] = await shared.blobs(b, kept);
  await until(async () => (await stored(b)).partial.length === 1, '在取');
  net.wire = null;
  await say(a, recall(sent));
  await arrived(b, blob);
  assert.deepEqual(await bytesOf(await get(b, blob)), bytes);
  assert.deepEqual(await answer(b, old), [404, 'not_found']);
  await refused(chat, b, a, sha256);
  assert.equal((await shared.ask(b, a, sha256)).size, bytes.length);
  assert.deepEqual([(await stored(a)).uses, (await stored(b)).uses], [[`${group} sent ${sha256}`], [`${group} received ${sha256}`]]);
  assert.notEqual(context, group);
  // 反过来：撤回群里的，单聊里后来又发的那份留着。
  const again = await send(a, bytes);
  await net.clock.advance(5000);
  await arrived(b, (await chat.blobs(b, again))[0]);
  await crowd.say(a, recall(kept));
  await until(async () => (await stored(b)).uses.length === 1, '群里的收回了');
  assert.equal((await answer(b, (await chat.blobs(b, again))[0]))[0], 200);
  assert.equal((await chat.ask(b, a, sha256)).size, bytes.length);
});

test('没有消息引用的附件不动：群聊页面分享过的照常能取', async t => {
  const chat = await setup(t, '群聊'), { a, b, group, send, blobs, say } = chat, shared = randomBytes(500), { sha256 } = await a.engine.registerGroupAttachment({ group, bytes: shared });
  await b.engine.cacheGroupAttachment({ group, fromAuthor: a.root, sha256 });
  const sent = await send(a, randomBytes(1000));
  await arrived(b, (await blobs(b, sent))[0]);
  await say(a, recall(sent));
  for (const node of [a, b]) await until(async () => (await stored(node)).blobs.length === 1, '只删了撤回的');
  assert.equal((await chat.ask(b, a, sha256)).size, shared.length);
  assert.deepEqual((await b.engine.readGroupAttachmentChunk({ group, sha256, offset: 0, length: 500 })).bytes, shared);
});

test('单聊：发出去了但结果未知的那条，附件留着，入库后又撤回照样收回', async t => {
  const { a, b, send, blobs, say, read, ask } = await setup(t, '单聊'), bytes = randomBytes(1000), before = await send(a, bytes);
  // 等 B 取完再撤回：正在取时断开，B 会先退避 5 秒。
  await arrived(b, (await blobs(b, before))[0]);
  await say(a, recall(before));
  await emptied(a);
  a.faults.publish.push({ error: Object.assign(new Error('断了'), { code: 'interrupted', effects: 'unknown' }), lands: true });
  await assert.rejects(send(a, bytes), { effects: 'unknown' });
  await until(async () => (await read(b)).at(-1)?.parts?.[0].blob, 'B 收到');
  const sent = (await read(b)).at(-1);
  await arrived(b, (await blobs(b, sent))[0]);
  assert.equal((await ask(b, a, sha(bytes))).size, bytes.length);
  await say(a, recall(sent));
  for (const node of [a, b]) await emptied(node);
});

test('单聊：撤回后重新发出、还没入库就退出：起来的途中有人来要也不误删，补进账本后照常给', async t => {
  const { a, b, send, blobs, say, ask } = await setup(t, '单聊'), bytes = randomBytes(1000), sha256 = sha(bytes);
  await say(a, recall(await send(a, bytes)));
  await emptied(a);
  // 发出去了，但 A 直到退出都没读到账本；B 先不取。
  const { call, query } = a.coda;
  a.coda.call = async (...args) => { await call(...args); throw Object.assign(new Error('断了'), { code: 'interrupted', effects: 'unknown' }); };
  const open = b.coda.openTunnel;
  b.coda.openTunnel = async () => { throw Object.assign(new Error('连不上'), { code: 'peer_offline', effects: 'none' }); };
  a.coda.query = async (ref, operation, input) => (input.id ? { records: [] } : Promise.reject(new Error('读不到账本')));
  await assert.rejects(send(a, bytes), { effects: 'unknown' });
  await a.stop();
  Object.assign(a.coda, { call, query });
  let up = false;
  const starting = a.start().finally(() => { up = true; });
  while (!up) { await ask(b, a, sha256).catch(() => null); await new Promise(setImmediate); }
  await starting;
  await idle();
  assert.equal((await ask(b, a, sha256)).size, bytes.length);
  b.coda.openTunnel = open;
  assert.equal((await blobs(b, { id: (await a.read(`${a.root}:${b.root}`)).messages.at(-1).id })).length, 1);
});

test('单聊：账本没读完并入库就不删：关着显示、不能签名、入账失败都一样，读完再删；撤回了的这期间不给，别的照给', async t => {
  for (const how of ['关着显示', '不能签名，随后入账失败']) {
    const { net, a, b, send, say, ask } = await setup(t, '单聊'), [again, gone, other] = [1000, 2000, 3000].map(size => randomBytes(size)), index = join(base(a), 'index.json');
    await send(a, other);
    await say(a, recall(await send(a, again)));
    // 这一份撤回了、没删就退出：正文与登记退出后放回去。
    const last = await send(a, gone), entry = JSON.parse(await readFile(index, 'utf8')).files[sha(gone)];
    await say(a, recall(last));
    await until(async () => (await stored(a)).blobs.length === 1, '两份都删了');
    // 同一份内容重新发出去了，但直到退出都没入库。
    const { call, query } = a.coda;
    a.coda.call = async (...args) => { await call(...args); throw Object.assign(new Error('断了'), { code: 'interrupted', effects: 'unknown' }); };
    a.coda.query = async (ref, operation, input) => (input.id ? { records: [] } : Promise.reject(new Error('读不到账本')));
    await assert.rejects(send(a, again), { effects: 'unknown' });
    await a.stop();
    Object.assign(a.coda, { call, query });
    const saved = JSON.parse(await readFile(index, 'utf8'));
    await writeFile(index, JSON.stringify({ ...saved, files: { ...saved.files, [sha(gone)]: entry } }));
    await writeFile(join(base(a), 'blobs', sha(gone)), gone);
    const kept = async () => {
      await a.settled();
      await a.service.settled();
      await idle();
      assert.deepEqual((await stored(a)).blobs, [again, gone, other].map(sha).sort(), how);
    };
    if (how === '关着显示') {
      await a.host.setSettings({ 'friend-chat.provideSessions': false });
      await a.start();
      for (const bytes of [again, gone]) assert.equal((await ask(b, a, sha(bytes))).head, null);
      assert.equal((await ask(b, a, sha(other))).size, other.length);
      await kept();
      await a.host.setSettings({ 'friend-chat.provideSessions': true });
    } else {
      net.clock.pass(49 * 3_600_000);
      await a.start();
      await kept();
      a.queryFault = new Error('读不到账本');
      b.renew(48);
      a.renew(48);
      await kept();
      // 群里的变化只重算投影，不算读过账本。
      await a.engine.createGroup({ title: '群' });
      await kept();
      for (const bytes of [again, gone]) assert.equal((await ask(b, a, sha(bytes))).head, null);
      a.queryFault = null;
      net.touch(a);
    }
    await until(async () => (await stored(a)).blobs.length === 2, '读完了，撤回的删掉');
    assert.deepEqual((await stored(a)).blobs, [again, other].map(sha).sort());
    for (const bytes of [again, other]) assert.equal((await ask(b, a, sha(bytes))).size, bytes.length);
  }
});

test('单聊：还不知道撤回就去取、被答「没有」，对方随后又发来同一份：照常取到，不等 6 小时', async t => {
  const { net, a, b, send, blobs, post } = await setup(t, '单聊'), bytes = randomBytes(1_000_000);
  net.wire = stuckAt(400_000);
  const sent = await send(a, bytes), [blob] = await blobs(b, sent);
  await until(async () => (await stored(b)).partial.length === 1, '在取');
  b.queryFault = new Error('读不到账本');
  await post(a, recall(sent));
  await until(() => net.active.size === 0, '断了');
  net.wire = null;
  await until(async () => {
    await net.clock.advance(5000);
    return (await answer(b, blob))[0] === 404;
  }, '被答没有');
  const again = await send(a, bytes);
  b.queryFault = null;
  net.touch(b);
  await arrived(b, (await blobs(b, again))[0]);
});

test('单聊：在自己另一台电脑上撤回，发出它的那台也停止提供并删掉', async t => {
  const chat = await setup(t, '单聊'), { net, a, b, send, blobs, seen } = chat, bytes = randomBytes(1000);
  const other = await net.node('A2', { sessions: true, sameRoot: a });
  net.befriend(other, b);
  await Promise.all([a, b, other].map(async node => { await node.settled(); await node.service.settled(); }));
  const sent = await send(a, bytes), [blob] = await blobs(b, sent);
  await arrived(b, blob);
  const key = `${a.root}:${b.root}`;
  await until(async () => byId((await other.read(key)).messages, sent), '另一台也有');
  const { message } = await other.post(key, recall(sent));
  await seen(a, message);
  await refused(chat, b, a, sha(bytes));
  for (const node of [a, b]) await emptied(node);
});

for (const version of Object.keys(OLD_VERSIONS)) {
  const old = await oldModules(version);
  for (const kind of KINDS) {
    test(`对方是 ${version}（${kind}）：撤回方照样停止提供、断开正在传的、删掉自己存的；对方已取回的留在对方那里`, async t => {
      const chat = await setup(t, kind, { B: { lib: old } }), { net, a, b, group, context, send, ask, seen, post, say } = chat, [had, half] = [randomBytes(1000), randomBytes(1_000_000)];
      const first = await send(a, had);
      await seen(b, first);
      // 0.8.0 只会取群里的、由页面来要；0.9.0 自动取。
      const cached = version === '0.9.0' || group;
      if (version === '0.8.0' && group) await b.engine.cacheGroupAttachment({ group, fromAuthor: a.root, sha256: sha(had) });
      else if (cached) await until(async () => (await stored(b)).blobs.length === 1, 'B 自动取回');
      net.wire = stuckAt(400_000);
      const second = await send(a, half), direct = ask(b, a, sha(half));
      await until(() => net.active.size === (version === '0.9.0' ? 2 : 1), '在传');
      await until(() => [...net.active].every(tunnel => tunnel.trace.some(([from, type]) => from === 'target' && type === 'data')), '开始给了');
      const gone = await post(a, recall(second)), result = await direct;
      assert.deepEqual([result.error, result.size < half.length], ['interrupted', true]);
      await until(() => net.active.size === 0, '都断了');
      net.wire = null;
      await seen(b, gone);
      await say(a, recall(first));
      await emptied(a);
      for (const bytes of [had, half]) await refused(chat, b, a, sha(bytes));
      if (cached) assert.deepEqual((await b.engine.readGroupAttachmentChunk?.({ group, sha256: sha(had), offset: 0, length: 1000 }).catch(() => null))?.bytes
        ?? Buffer.concat(await (await b.engine.openAttachment({ context, sha256: sha(had) })).createReadStream().toArray()), had);
      await say(a, '后面照常');
    });
  }

  test(`群里中间隔着 ${version}：撤回后经它正在传的断得开，新开的被拒，另一头已取回的删掉`, async t => {
    const { net, a, b, group } = await talk(t, '群聊', { B: { lib: old } }), c = await net.node('C', { sessions: true });
    net.befriend(b, c);
    await invite(b, c, group);
    const chat = over(group, [a, b, c]), { send, blobs } = files(net, chat, group), [had, half] = [randomBytes(1000), randomBytes(1_000_000)];
    const first = await send(a, had), [blob] = await blobs(c, first);
    await until(async () => { await net.clock.advance(5000); return (await answer(c, blob))[0] === 200; }, 'C 经 B 取回');
    net.wire = stuckAt(400_000);
    const second = await send(a, half);
    await chat.seen(c, second);
    await until(async () => (await stored(c)).partial.length === 1, 'C 在取');
    assert.ok([...net.active].some(tunnel => tunnel.path.map(node => node.name).join('') === 'CBA'));
    await chat.post(a, recall(second));
    await until(() => net.active.size === 0, '断了');
    net.wire = null;
    await chat.say(a, recall(first), c);
    for (const node of [a, c]) await emptied(node);
    for (const bytes of [had, half]) await assert.rejects(c.engine.fetchGroupAttachment({ group, fromAuthor: a.root, sha256: sha(bytes) }), { code: 'not_found' });
  });
}

// 与两个旧版（没有附件的 0.7.0、改存原件的 0.8.0）混用、升级、降级。样本 old-versions/<版本>.json 由 npm 上那一版的真实代码跑出来，仓里只放结果：
// - `ours`：本版发出的消息，`{ input, record }`（buildMessageEvent 的输入与账本记录）；`files`：附件原文（摘要 → 文字）；
// - `before`：旧版收下 `ours`、自己又发了一条文字之后的状态文件、head 与读出来的消息；`ledger`：那时的账本；
// - `later`：升级后又来的两条；`upgraded`：本版接着旧状态写出的文件；`back`：旧版再拿这份状态与账本读出来的。
// 两端钥匙由 seed `new`（本版）、`old`（旧版）定死，见 group-network-host.mjs 的 keypair。
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { buildMessageEvent } from '../../../plugins/friend-chat/lib/envelope.mjs';
import { arrived, bytesOf, convOf, get, keyOf, messages, network } from './attachment-fixtures.mjs';

const media = message => message.parts?.filter(part => part.type !== 'text') ?? [];
const byId = list => Object.fromEntries(list.map(message => [message.id, message.text]));

for (const version of ['0.7.0', '0.8.0']) {
  const sample = JSON.parse(await readFile(new URL(`./old-versions/${version}.json`, import.meta.url), 'utf8'));
  const { ours, files, before, ledger, later, upgraded, back } = sample;
  /** A 是本版，B 刚从旧版升上来：状态目录是旧版留下的，账本是 `records`；A 手里有它发过的附件原文。 */
  async function upgrade(t, records) {
    const [net, a, b] = await network(t, ['A', 'B'], { A: { seed: 'new' }, B: { seed: 'old' } });
    await b.stop();
    for (const text of Object.values(files)) {
      const path = join(a.dir, 'upload');
      await writeFile(path, text);
      await a.engine.attachments.takeInAttachment({ conv: convOf(a, b), path });
    }
    for (const [name, content] of Object.entries(before.files)) {
      const path = join(b.dir, 'roots', name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `${JSON.stringify(content)}\n`);
    }
    net.events.push(...structuredClone(records));
    await b.start();
    await b.service.settled();
    return { net, a, b, head: async () => (await b.sessions())[keyOf(b, a)].status.head };
  }
  const deliver = async (net, node, record) => { net.events.push(structuredClone(record)); net.touch(node); await node.settled(); await node.service.settled(); };
  const stored = async (node, name) => JSON.parse(await readFile(join(node.dir, 'roots', name), 'utf8'));

  test(`${version} 收到本版发的消息：样本里的正文就是本版此刻发的，它显示代写文字`, () => {
    for (const { input, record } of [...ours, ...later]) assert.deepEqual(buildMessageEvent(input), { recordId: record.id, body: record.body });
    const seen = byId(before.messages);
    for (const { input, record } of ours) assert.equal(seen[`${record.author}/${input.id}`], input.text);
  });

  test(`${version} 发来的纯文字照常显示`, async t => {
    const [net, a, b] = await network(t, ['A', 'B'], { A: { seed: 'new' }, B: { seed: 'old' } }), record = ledger.find(one => one.author === b.root);
    await deliver(net, a, record);
    assert.deepEqual((await messages(a, b)).map(({ sender, text, parts }) => ({ sender, text, parts })), [{ sender: b.root, text: '旧版发的文字', parts: [{ type: 'text', text: '旧版发的文字' }] }]);
  });

  test(`从 ${version} 升级：附件读得出、自动取回，ID、顺序、游标、文字与 head 不变`, async t => {
    const { a, b, head } = await upgrade(t, ledger), read = await messages(b, a);
    assert.equal(await head(), before.head);
    assert.deepEqual(read.map(({ parts, ...message }) => message), before.messages.map(({ parts, ...message }) => message));
    // 没带附件的一字不差；带附件的在原来的片段（附言）之后多出各个媒体片段。
    const described = new Map(ours.map(({ input, record }) => [`${record.author}/${input.id}`, input.attachments ?? []]));
    for (const [index, message] of read.entries()) {
      const attachments = described.get(message.id) ?? [], old = before.messages[index].parts;
      if (!attachments.length) { assert.deepEqual(message.parts, old); continue; }
      assert.deepEqual(message.parts.filter(part => part.type === 'text'), old ?? []);
      assert.deepEqual(media(message).map(({ type, name, blob, preview }) => [type, name, blob.sha256, preview?.sha256]), attachments.map(({ type, name, sha256, preview }) => [type, name, sha256, preview?.sha256]));
      for (const { blob, preview } of media(message)) for (const one of preview ? [preview, blob] : [blob]) {
        await arrived(b, one);
        assert.equal((await bytesOf(await get(b, one))).toString(), files[one.sha256]);
      }
    }
    assert.equal(read.flatMap(media).length, 4);
  });

  test(`从 ${version} 升级时账本里原件没了、或同一个 ID 换了内容：显示过的文字不变`, async t => {
    const other = ledger.map(record => record.body.id === 'n3' ? { ...record, version: record.version + 1, body: { ...record.body, text: '[视频] 换了.mp4' } } : record).filter(record => record.body.id !== 'n4');
    const { a, b, head } = await upgrade(t, other), read = await messages(b, a);
    assert.equal(await head(), before.head);
    assert.deepEqual(read.map(({ id, cursor, text }) => [id, cursor, text]), before.messages.map(({ id, cursor, text }) => [id, cursor, text]));
    // 0.8.0 自己就存着原件，不靠账本；0.7.0 只有文字，保持文字。
    assert.deepEqual(read.map(message => media(message).length), version === '0.7.0' ? [0, 1, 0, 0, 0] : [0, 1, 0, 2, 1]);
  });

  test(`退回 ${version}：本版写出的文件就是样本里它读过的那份，一条不丢`, async t => {
    const { net, a, b, head } = await upgrade(t, ledger);
    for (const { record } of later) await deliver(net, b, record);
    const read = await messages(b, a), names = Object.keys(upgraded);
    assert.deepEqual((await readdir(join(b.dir, 'roots', dirname(names[0])))).filter(name => /^[0-9a-f]{24}\./.test(name)).sort(), names.map(name => name.split('/')[1]).sort());
    for (const name of names) assert.deepEqual(await stored(b, name), upgraded[name]);
    assert.equal(read.length, before.messages.length + later.length);
    assert.deepEqual([back.head, byId(back.messages)], [await head(), byId(read)]);
  });
}

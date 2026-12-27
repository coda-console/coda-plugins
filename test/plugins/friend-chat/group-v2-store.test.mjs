import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsp, { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { deriveGroupId, eventHash, signerOf } from '../../../plugins/friend-chat/lib/v2/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/v2/group-store.mjs';
import { generateX25519KeyPair, publicKeyOf, sealFriendInviteEnvelope, sealFriendRequest } from '../../../plugins/friend-chat/lib/group-seal.mjs';
import { buildMessageEvent } from '../../../plugins/friend-chat/lib/envelope.mjs';
import { createStore, storedRoots } from '../../../plugins/friend-chat/lib/store.mjs';
import { dmConversationId } from '../../../plugins/friend-chat/lib/identity.mjs';
import { GROUP, KA, KB, KD, KX, MA, MB, MX, NONCE, T0, actor, chain } from './group-v2-fixtures.mjs';

const SELF = KA, A1 = { author: KA, machine: MA };
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
let dir;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'friend-chat-group-store-')); });
after(() => rm(dir, { recursive: true, force: true }));

const fresh = () => mkdtemp(join(dir, 's-'));
const groupDir = stateDir => join(stateDir, 'roots', digest(SELF), 'groups-v2', digest(GROUP));
const items = records => records.map(record => ({ record, signer: signerOf(record) }));
// 落盘后能看到的全部：概况、消息页、同步页、head。
const snapshot = async store => ({
  info: await store.info(GROUP), texts: await store.readTexts(GROUP, { limit: 100 }),
  exported: await store.exportEvents(GROUP, { limit: 100 }), head: await store.head(GROUP), meta: await store.meta(GROUP),
});

test('落盘布局：events.ndjson 每条永久原件一行、只追加；state.json 存邻居与同步元数据；目录 0700、文件 0600', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF), { records, b } = chain();
  const results = await store.ingest(GROUP, items(records.slice(0, 5)));
  assert.ok(results.every(r => r.status === 'accepted'));
  const path = join(groupDir(stateDir), 'events.ndjson'), early = await readFile(path, 'utf8');
  const neighbors = b.neighbors([A1]);
  await store.ingest(GROUP, items([...records.slice(5), neighbors]));
  const text = await readFile(path, 'utf8');
  assert.ok(text.startsWith(early), '已写的行原样不动');
  const lines = text.trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines, records);
  assert.equal(lines.length, (await store.info(GROUP)).size);
  const saved = JSON.parse(await readFile(join(groupDir(stateDir), 'state.json'), 'utf8'));
  assert.deepEqual(saved, { v: 2, group: GROUP, root: SELF, neighbors: [neighbors], held: [], peerCursors: {}, pendingInvites: {}, pendingLeavePeers: [], headSeq: 4 });
  assert.equal((await stat(groupDir(stateDir))).mode & 0o777, 0o700);
  for (const name of ['events.ndjson', 'state.json']) assert.equal((await stat(join(groupDir(stateDir), name))).mode & 0o777, 0o600);
  assert.deepEqual((await readdir(groupDir(stateDir))).sort(), ['events.ndjson', 'state.json']);
});

test('重启恢复：重放 events.ndjson 与 state.json 后 localSeq、成员、群名、邻居、同步页完全一致', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF), { records, b, c, admitD } = chain();
  // 乱序喂入：入账顺序（logSeq / localSeq）由级联决定，重启后必须一模一样。
  await store.ingest(GROUP, items(records.toReversed()));
  await store.ingest(GROUP, items([b.neighbors([A1]), c.sign('profile', { title: '新名' }), c.sign('text', { text: 'c2' })]));
  await store.setMeta(GROUP, { peerCursors: { [KB]: '7' }, pendingInvites: { [KX]: { machine: MX } } });
  const before = await snapshot(store);
  assert.equal(before.info.title, '新名');
  assert.deepEqual(before.info.neighbors.map(one => one.author), [KB]);
  assert.deepEqual(before.meta, { peerCursors: { [KB]: '7' }, pendingInvites: { [KX]: { machine: MX } }, pendingLeavePeers: [] });
  const reopened = createGroupStore(stateDir, SELF);
  assert.deepEqual(await snapshot(reopened), before);
  // 重启后接着收：localSeq 接着涨，已有的不重复。
  assert.deepEqual((await reopened.ingest(GROUP, items([records[0], c.sign('text', { text: 'c3' })]))).map(r => r.status), ['duplicate', 'accepted']);
  assert.deepEqual((await reopened.readTexts(GROUP, { limit: 1 })).messages.map(m => [m.text, m.cursor]), [['c3', '6']]);
  assert.deepEqual([await reopened.term(GROUP, c.author), await reopened.has(GROUP, eventHash(admitD))], [{ hash: c.term }, true]);
});

test('重启不恢复旧任期的邻居快照：退群重入后 state.json 里残留的旧任期快照被丢弃', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF), { records, a, b } = chain();
  await store.ingest(GROUP, items(records));
  const old = b.neighbors([A1], { at: T0 + 9e6 }), leave = b.sign('leave');
  await store.ingest(GROUP, items([old]));
  const again = a.sign('admit', { invitee: KB });
  await store.ingest(GROUP, items([leave, again, b.sign('join', { admitHash: eventHash(again) })]));
  assert.deepEqual((await store.info(GROUP)).neighbors, []);
  // 模拟旧版本或别处写回了旧任期快照：重启时照规则重验，不恢复。
  const path = join(groupDir(stateDir), 'state.json'), saved = JSON.parse(await readFile(path, 'utf8'));
  await writeFile(path, JSON.stringify({ ...saved, neighbors: [old] }));
  assert.deepEqual((await createGroupStore(stateDir, SELF).info(GROUP)).neighbors, []);
});

test('半截尾行：没写完的最后一行按原始字节起点截掉，前面的历史不动，之后照常追加', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF), { records, a } = chain();
  await store.ingest(GROUP, items(records));
  const before = await snapshot(store), path = join(groupDir(stateDir), 'events.ndjson'), intact = await readFile(path);
  const lost = a.sign('text', { text: '断电' });
  await appendFile(path, JSON.stringify(lost).slice(0, 40));
  const reopened = createGroupStore(stateDir, SELF);
  assert.deepEqual(await snapshot(reopened), before);
  assert.deepEqual(await readFile(path), intact, '半截行已从文件截掉');
  // 截掉的那条重新到来照常入账，追加在完整历史之后。
  assert.deepEqual((await reopened.ingest(GROUP, items([lost]))).map(r => r.status), ['accepted']);
  assert.equal((await createGroupStore(stateDir, SELF).readTexts(GROUP)).messages.at(-1).text, '断电');

  // 有换行但解析不了的最后一行（含非法的半截 UTF-8）同样丢掉，按字节精确截回。
  const good = await readFile(path);
  for (const tail of [Buffer.from('{"author":\n'), Buffer.from([0x7b, 0xe4, 0xb8, 0x0a])]) {
    await appendFile(path, tail);
    assert.equal((await createGroupStore(stateDir, SELF).info(GROUP)).size, records.length + 1);
    assert.deepEqual(await readFile(path), good);
    assert.equal((await createGroupStore(stateDir, SELF).readTexts(GROUP)).messages.at(-1).text, '断电', '再次重启不丢最后一条有效记录');
  }
});

test('重放严格：中间行不是 JSON、或是合法 JSON 但语义损坏的完整行，都报带行号的损坏错误', async () => {
  const stateDir = await fresh(), { records, a } = chain();
  await createGroupStore(stateDir, SELF).ingest(GROUP, items(records));
  const path = join(groupDir(stateDir), 'events.ndjson'), good = await readFile(path, 'utf8'), lines = good.trimEnd().split('\n');
  const otherGroup = actor(KA, a.machine, deriveGroupId(KB, MB, NONCE)).draft('create', { nonce: NONCE, title: 't' });
  const notMine = a.draft('leave', {}, { term: eventHash(records[2]) });
  const cases = [
    [`${lines[0]}\n{oops\n${lines.slice(1).join('\n')}\n`, /第 2 行损坏/],
    [`${good}${JSON.stringify(notMine)}\n`, new RegExp(`第 ${lines.length + 1} 行损坏：引用的不是签发者本人`)],
    [`${lines.slice(0, 3).join('\n')}\n${JSON.stringify({ ...JSON.parse(lines[3]), body: { ...JSON.parse(lines[3]).body, group: otherGroup.body.group } })}\n`, /第 4 行损坏/],
    // 正文改了、记录 ID 没跟着改。
    [`${good}${JSON.stringify({ ...records.at(-1), body: { ...records.at(-1).body, text: '换了' } })}\n`, new RegExp(`第 ${lines.length + 1} 行损坏：记录 ID 与内容哈希不符`)],
    // 缺前置：少了邀请 B 的那一行。跳过的重复行照样占行号。
    [`${lines.toSpliced(1, 1).join('\n')}\n`, /第 2 行损坏：pending/],
    [`${lines[0]}\n${lines[0]}\n{oops\n${lines.slice(1).join('\n')}\n`, /第 3 行损坏/],
    [`${good}5\n`, new RegExp(`第 ${lines.length + 1} 行损坏`)],
  ];
  for (const [content, message] of cases) {
    await writeFile(path, content);
    await assert.rejects(createGroupStore(stateDir, SELF).info(GROUP), { message });
  }
});

// 带撤回、回应与退群重入的一段对话。
function conversation() {
  const { records, a, b } = chain(), a1 = records.find(one => one.body.type === 'text');
  const change = (kind, more) => ({ text: '兜底', about: { message: `${KA}/${a1.id.slice(GROUP.length + 1)}`, change: kind, ...more } });
  records.push(b.sign('text', change('reaction', { value: '👍' })), a.sign('text', change('recall')));
  const leave = b.sign('leave'), again = a.sign('admit', { invitee: KB });
  records.push(leave, again, b.sign('join', { admitHash: eventHash(again) }), b.sign('text', { text: 'b2' }));
  return { a, records };
}

test('日志里同一原件写了两遍：跳过后面那行，读出来与没有重复时一致，文件不改写，之后照常收、照常重启', async () => {
  const stateDir = await fresh(), { records, a } = conversation();
  const path = join(groupDir(stateDir), 'events.ndjson'), statePath = join(groupDir(stateDir), 'state.json');
  await createGroupStore(stateDir, SELF).ingest(GROUP, items(records));
  const good = await readFile(path, 'utf8'), state = await readFile(statePath), lines = good.trimEnd().split('\n');
  const clean = createGroupStore(stateDir, SELF), before = await snapshot(clean), next = a.sign('text', { text: '之后' });
  await clean.ingest(GROUP, items([next]));
  const later = await snapshot(createGroupStore(stateDir, SELF));
  const only = keep => [...lines, ...lines.filter(line => keep(JSON.parse(line).body))];
  const cases = {
    相邻重复: lines.flatMap(line => [line, line]),
    隔几条才重复: lines.flatMap((line, i) => (i < 3 ? [line] : [line, lines[i - 3]])),
    最后几条全部重复: [...lines, ...lines.slice(-5)],
    资格事件重复: only(body => ['create', 'admit', 'join', 'leave'].includes(body.type)),
    撤回与回应重复: only(body => body.about),
  };
  for (const [name, doubled] of Object.entries(cases)) {
    const content = `${doubled.join('\n')}\n`;
    await writeFile(path, content);
    await writeFile(statePath, state);
    const store = createGroupStore(stateDir, SELF);
    assert.deepEqual(await snapshot(store), before, name);
    assert.equal(await readFile(path, 'utf8'), content, name);
    assert.deepEqual((await store.ingest(GROUP, items([next]))).map(r => r.status), ['accepted'], name);
    const grown = await readFile(path, 'utf8');
    assert.ok(grown.startsWith(content), name);
    assert.deepEqual(JSON.parse(grown.slice(content.length)), next, name);
    assert.deepEqual(await snapshot(createGroupStore(stateDir, SELF)), later, name);
  }
});

test('旧群目录不读也不删：0.11.0 及更早写在 groups/ 下的群不出现，文件原样', async () => {
  const stateDir = await fresh(), old = join(stateDir, 'roots', digest(SELF), 'groups', digest(GROUP));
  await mkdir(old, { recursive: true });
  await writeFile(join(old, 'state.json'), JSON.stringify({ v: 1, group: GROUP }));
  const store = createGroupStore(stateDir, SELF);
  assert.deepEqual(await store.groups(), []);
  await store.ingest(GROUP, items(chain().records));
  assert.deepEqual(await store.groups(), [GROUP]);
  assert.equal(await readFile(join(old, 'state.json'), 'utf8'), JSON.stringify({ v: 1, group: GROUP }));
});

test('一批里先收资格事件，再按签名时间收内容；结果仍与送来的逐条对应', async () => {
  const store = createGroupStore(await fresh(), SELF), { records, a } = chain(), [x, y] = [a.sign('text', { text: '先' }), a.sign('text', { text: '后' })];
  const batch = [y, a.draft('text', { text: '没有这一期' }, { term: 'e'.repeat(64) }), x, ...records.toReversed()];
  const results = (await store.ingest(GROUP, items(batch))).map(one => one.status);
  assert.deepEqual([results[0], results[1], results[2]], ['accepted', 'pending', 'accepted']);
  assert.deepEqual((await store.readTexts(GROUP)).messages.map(one => one.text), ['a1', 'b1', 'c1', 'd1', '先', '后']);
});

test('落盘失败：日志写不进时内存回滚，重试时同一事件照常入账', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF), { records, a } = chain();
  await store.ingest(GROUP, items(records));
  const path = join(groupDir(stateDir), 'events.ndjson'), text = a.sign('text', { text: '没写进去' });
  await rename(path, `${path}.bak`);
  await mkdir(path);
  await assert.rejects(store.ingest(GROUP, items([text])), { code: 'EISDIR' });
  await rm(path, { recursive: true });
  await rename(`${path}.bak`, path);
  assert.equal((await store.info(GROUP)).size, records.length, '内存里不留没落盘的事件');
  assert.deepEqual((await store.ingest(GROUP, items([text]))).map(r => r.status), ['accepted']);
  assert.equal((await store.head(GROUP)), '5');
});

test('落盘失败：日志已追加但 state.json 写不进，日志截回这批之前，重新加载看不到这批', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF), { records, a } = chain();
  await store.ingest(GROUP, items(records));
  const path = join(groupDir(stateDir), 'events.ndjson'), statePath = join(groupDir(stateDir), 'state.json'), before = await readFile(path);
  await rm(statePath);
  await mkdir(join(statePath, 'blocker'), { recursive: true });
  const batch = [a.sign('text', { text: '这批' }), a.sign('text', { text: '都不留' }), a.neighbors([{ author: KB, machine: MB }])];
  await assert.rejects(store.ingest(GROUP, items(batch)));
  assert.deepEqual(await readFile(path), before, '日志截回这批之前');
  await rm(statePath, { recursive: true });
  for (const one of [store, createGroupStore(stateDir, SELF)]) {
    assert.equal((await one.info(GROUP)).size, records.length);
    assert.deepEqual((await one.info(GROUP)).neighbors, []);
  }
  assert.deepEqual((await store.ingest(GROUP, items(batch))).map(r => r.status), ['accepted', 'accepted', 'accepted']);
});

test('落盘失败：放出到点的扣留事件时 state.json 写不进，日志不变，重新加载看不到这批；恢复后再放照常生效', async () => {
  let time = T0;
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF, { now: () => time }), { records, a } = chain();
  await store.ingest(GROUP, items(records));
  // profile 不推进 head，放出时只有扣留表变了。
  assert.deepEqual((await store.ingest(GROUP, items([a.sign('profile', { title: '新名' }, { at: T0 + 3_600_000 })]))).map(r => r.status), ['held']);
  const path = join(groupDir(stateDir), 'events.ndjson'), statePath = join(groupDir(stateDir), 'state.json');
  const before = await readFile(path), saved = await readFile(statePath);
  await rm(statePath);
  await mkdir(join(statePath, 'blocker'), { recursive: true });
  time = T0 + 3_600_000;
  await assert.rejects(store.releaseHeld(GROUP));
  assert.deepEqual(await readFile(path), before, '日志与调用前逐字节一致');
  await rm(statePath, { recursive: true });
  await writeFile(statePath, saved);
  for (const one of [store, createGroupStore(stateDir, SELF, { now: () => time })]) assert.equal((await one.info(GROUP)).title, '小组');
  assert.equal(await store.releaseHeld(GROUP), true);
  assert.equal((await store.info(GROUP)).title, '新名');
});

test('落盘失败：追加写到一半出错，日志截回这批之前，重新加载看不到这批', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF), { records, a } = chain();
  await store.ingest(GROUP, items(records));
  const path = join(groupDir(stateDir), 'events.ndjson'), before = await readFile(path), real = fsp.appendFile;
  mock.method(fsp, 'appendFile', async (file, data, options) => {
    await real(file, data.subarray(0, Math.floor(data.length / 2)), options);
    throw Object.assign(new Error('磁盘满'), { code: 'ENOSPC' });
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(store.ingest(GROUP, items([a.sign('text', { text: '一' }), a.sign('text', { text: '二' })])), { code: 'ENOSPC' });
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readFile(path), before);
  for (const one of [store, createGroupStore(stateDir, SELF)]) assert.equal((await one.info(GROUP)).size, records.length);
});

test('串行：同一群并发的写入按调用顺序入账', async () => {
  const store = createGroupStore(await fresh(), SELF), { records, a } = chain();
  const more = Array.from({ length: 10 }, (_, i) => a.sign('text', { text: `t${i}` }));
  await Promise.all([store.ingest(GROUP, items(records)), ...more.map(record => store.ingest(GROUP, items([record])))]);
  assert.deepEqual((await store.readTexts(GROUP, { limit: 100 })).messages.slice(4).map(m => m.text), more.map(r => r.body.text));
});

test('拉黑只影响读：存储里保留被拉黑者的事件，读与导出按 blocked 过滤', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF), { records, b } = chain();
  await store.ingest(GROUP, items([...records, b.sign('text', { text: 'b2' })]));
  const blocked = new Set([KB]);
  assert.deepEqual((await store.readTexts(GROUP, { blocked })).messages.map(m => m.text), ['a1', 'c1', 'd1']);
  const exported = await store.exportEvents(GROUP, { blocked, limit: 100 });
  assert.ok(exported.events.some(e => e.author === KB && e.body.type === 'admit'));
  assert.ok(!exported.events.some(e => e.author === KB && e.body.type === 'text'));
  assert.equal(exported.nextCursor, String(records.length + 1));
});

test('群 ID 不合法抛 invalid_input；群目录与单聊会话文件并存，不影响 storedRoots', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF);
  await assert.rejects(store.info('grp:demo'), { code: 'invalid_input' });
  await assert.rejects(store.ingest(`dm:${'0'.repeat(32)}`, []), { code: 'invalid_input' });
  assert.throws(() => createGroupStore(stateDir, 'nope'), TypeError);
  await store.ingest(GROUP, items(chain().records));
  assert.deepEqual(await storedRoots(stateDir), []);
  const { recordId, body } = buildMessageEvent({ conv: dmConversationId(SELF, KB), id: 'm1', sentAt: 1, text: 'hi' });
  await createStore(stateDir, SELF).ingest({ author: KB, id: recordId, version: 1, body }, KB);
  assert.deepEqual(await storedRoots(stateDir), [SELF]);
});

test('会话 head 落盘且只增不减：被拉黑者的新消息不推进，拉黑历史发言者不让它退，重启不变', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF), { records, a, b } = chain();
  assert.equal(await store.head(GROUP), null);
  await store.ingest(GROUP, items(records), { blocked: new Set([KD]) });
  assert.equal(await store.head(GROUP), '3', 'd1（localSeq 4）作者被拉黑，不推进');
  await store.ingest(GROUP, items([b.sign('text', { text: 'b2' })]), { blocked: new Set([KB]) });
  assert.equal(await store.head(GROUP), '3');
  await store.ingest(GROUP, items([a.sign('text', { text: 'a2' })]), { blocked: new Set([KB]) });
  assert.equal(await store.head(GROUP), '6');
  assert.equal((await store.readTexts(GROUP, { blocked: new Set([KA]) })).messages.length, 4, '拉黑只影响读');
  const again = createGroupStore(stateDir, SELF);
  assert.equal(await again.head(GROUP), '6');
  assert.equal((await again.info(GROUP)).texts, 6);
});

test('加好友私密状态：独立 0600 文件、懒建收件密钥并重启复用、可轮换；申请结案后私钥从磁盘消失；不进事件日志与 state.json', async () => {
  let clock = 1000;
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF, { now: () => clock });
  const path = join(stateDir, 'roots', digest(SELF), 'friend-add-secrets.json');
  const key = await store.inboxKey();
  assert.equal(publicKeyOf(key.privateKey), key.publicKey);
  assert.deepEqual(await store.inboxKey(), key);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const once = generateX25519KeyPair(), requestId = 'aaaaaaaa-2222-4333-8444-555555555555';
  await store.saveOutgoingRequest({ requestId, group: GROUP, targetAuthor: KB, targetMachineKey: MB, recipientPublicKey: once.publicKey, recipientPrivateKey: once.privateKey, expires: 9e12, status: 'sent' });
  clock = 2000;
  const saved = await store.saveOutgoingRequest({ requestId, linkId: 'link-1' });
  assert.equal(saved.createdAt, 1000);
  assert.equal(saved.updatedAt, 2000);
  assert.equal(saved.recipientPrivateKey, once.privateKey);
  await store.saveIncomingRequest({ requestId, group: GROUP, requester: KB, requesterMachineKey: MB, requestRecord: { id: requestId }, expires: 9e12, status: 'pending' });
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.ok((await readFile(path, 'utf8')).includes(once.privateKey));
  assert.deepEqual((await readdir(join(stateDir, 'roots', digest(SELF)))).sort(), ['friend-add-secrets.json'], '没有残留的临时文件，也没建群目录');

  // 重启：收件密钥与两类申请原样恢复。
  const reopened = createGroupStore(stateDir, SELF, { now: () => clock });
  assert.deepEqual(await reopened.inboxKey(), key);
  assert.deepEqual(await reopened.outgoingRequests(), await store.outgoingRequests());
  assert.deepEqual((await reopened.incomingRequests())[requestId], { requestId, group: GROUP, requester: KB, requesterMachineKey: MB, requestRecord: { id: requestId }, expires: 9e12, status: 'pending', receivedAt: 2000, updatedAt: 2000 });

  // 结案：私钥立即销毁并落盘，磁盘上不留痕。
  clock = 3000;
  const closed = await reopened.closeOutgoingRequest(requestId, 'accepted');
  assert.equal(closed.status, 'accepted');
  assert.equal(closed.updatedAt, 3000);
  assert.ok(!('recipientPrivateKey' in closed));
  const text = await readFile(path, 'utf8');
  assert.ok(!text.includes(once.privateKey));
  assert.ok(!('recipientPrivateKey' in JSON.parse(text).outgoingRequests[requestId]));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal(await reopened.closeOutgoingRequest('aaaaaaaa-2222-4333-8444-666666666666', 'expired'), null);

  // 结案后重试原来的保存：报 invalid_state，私钥与活动状态都回不来，内存与磁盘都一样。
  const original = { requestId, group: GROUP, targetAuthor: KB, targetMachineKey: MB, recipientPublicKey: once.publicKey, recipientPrivateKey: once.privateKey, expires: 9e12, status: 'sent' };
  await assert.rejects(reopened.saveOutgoingRequest(original), { code: 'invalid_state' });
  await assert.rejects(reopened.saveOutgoingRequest({ requestId, status: 'sent' }), { code: 'invalid_state' });
  assert.deepEqual((await reopened.outgoingRequests())[requestId], closed);
  assert.ok(!(await readFile(path, 'utf8')).includes(once.privateKey));

  // 上次写入中断遗留的临时副本（含已销毁的私钥）：重启后第一次读私密状态即删掉，结案照常，磁盘上再无私钥。
  const stale = join(stateDir, 'roots', digest(SELF), 'friend-add-secrets.json.99999.7.tmp');
  await writeFile(stale, JSON.stringify({ outgoingRequests: { [requestId]: original } }), { mode: 0o600 });
  const restarted = createGroupStore(stateDir, SELF, { now: () => clock });
  assert.equal((await restarted.closeOutgoingRequest(requestId, 'canceled')).status, 'canceled');
  assert.deepEqual(await readdir(join(stateDir, 'roots', digest(SELF))), ['friend-add-secrets.json']);
  assert.ok(!(await readFile(path, 'utf8')).includes(once.privateKey));
  await assert.rejects(restarted.saveOutgoingRequest(original), { code: 'invalid_state' });

  // 轮换：换新密钥并落盘，重启后是新的。
  const rotated = await reopened.rotateInboxKey();
  assert.notEqual(rotated.publicKey, key.publicKey);
  assert.deepEqual(await createGroupStore(stateDir, SELF).inboxKey(), rotated);
  await assert.rejects(reopened.saveIncomingRequest({}), { code: 'invalid_input' });

  clock = T0 + 1e9;
  // 群事件照常落盘，私密状态不进 events.ndjson 与 state.json。
  const { records, b } = chain();
  await reopened.ingest(GROUP, items([...records, { ...b.neighbors([A1]), body: { ...b.neighbors([A1]).body, inboxPublicKey: rotated.publicKey } }]));
  for (const name of ['events.ndjson', 'state.json']) {
    const content = await readFile(join(groupDir(stateDir), name), 'utf8');
    assert.ok(!content.includes(rotated.privateKey) && !content.includes(key.privateKey), name);
  }
});

test('加好友事件经存储：入账落盘、重启重放后只读索引与收件公钥一致，消息页、head 与 text 计数不受影响', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF), { records, a, b } = chain(), inbox = generateX25519KeyPair();
  await store.ingest(GROUP, items(records));
  const before = { texts: await store.readTexts(GROUP, { limit: 100 }), head: await store.head(GROUP), count: (await store.info(GROUP)).texts };
  const requestId = 'aaaaaaaa-2222-4333-8444-555555555555', expires = T0 + 86_400_000;
  const request = b.sign('friend-request', { to: KA, toMachineKey: a.machine, requestId, expires,
    sealedRequest: sealFriendRequest({ id: requestId, author: KB }, { group: GROUP, termHash: b.term, requester: KB, target: KA, requestId, inboxPublicKey: inbox.publicKey }) });
  const invite = a.sign('friend-invite', { to: KB, requestId, expires, envelope: sealFriendInviteEnvelope({ control: 'c', authKey: 'k', scope: 's', peerNode: 'p', bindingToken: 't' },
    { requestId, expectedAuthor: KB, issuerAuthor: KA, issuerMachine: 'm', scope: 's', expires, recipientPublicKey: generateX25519KeyPair().publicKey }) });
  const neighbors = b.neighbors([A1]);
  neighbors.body.inboxPublicKey = inbox.publicKey;
  assert.deepEqual((await store.ingest(GROUP, items([request, invite, neighbors]))).map(r => r.status), ['accepted', 'accepted', 'accepted']);
  const check = async one => {
    assert.deepEqual((await one.friendEvents(GROUP)).map(e => e.record), [request, invite]);
    assert.equal((await one.info(GROUP)).neighbors[0].body.inboxPublicKey, inbox.publicKey);
    assert.deepEqual(await one.readTexts(GROUP, { limit: 100 }), before.texts);
    assert.equal(await one.head(GROUP), before.head);
    assert.equal((await one.info(GROUP)).texts, before.count);
    assert.deepEqual((await one.friendEvents(GROUP, { blocked: new Set([KB]) })).map(e => e.record), [invite]);
  };
  await check(store);
  await check(createGroupStore(stateDir, SELF));
});

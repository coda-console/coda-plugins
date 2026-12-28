import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsp, { appendFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { eventHash, signerOf } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { GROUP, KA, KB, KX, MA, MB, MX, NONCE, T0, chain } from './group-fixtures.mjs';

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

test('新事件超前超过五分钟就拒收，时钟调慢后仍能重放已入账的原件', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF, { now: () => T0 }), { records, a } = chain();
  const minute = 60_000;
  const futureCreate = a.draft('create', { nonce: NONCE, title: '将来的群' }, { at: T0 + 5 * minute + 1 });
  assert.deepEqual(await store.ingest(GROUP, items([futureCreate])), [{ status: 'rejected', reason: '签名时间超前本机 6 分钟' }]);
  await assert.rejects(stat(groupDir(stateDir)), { code: 'ENOENT' });

  const boundary = a.draft('text', { text: '恰好快五分钟' }, { at: T0 + 5 * minute });
  const futureNeighbors = a.neighbors([{ author: KB, machine: MB }], { at: T0 + 6 * minute + 1 });
  await store.ingest(GROUP, items(records));
  assert.deepEqual(await store.ingest(GROUP, items([futureNeighbors, boundary])), [
    { status: 'rejected', reason: '签名时间超前本机 7 分钟' }, { status: 'accepted' },
  ]);
  const saved = await snapshot(store);
  assert.equal(saved.exported.events.some(record => record.id === futureCreate.id), false);
  assert.deepEqual(saved.info.neighbors, []);
  assert.deepEqual(await snapshot(createGroupStore(stateDir, SELF, { now: () => T0 - 10 * minute })), saved);
});

test('申请结案后重启：清掉中断写入的私钥副本，旧申请不能把私钥写回', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF);
  const path = join(stateDir, 'roots', digest(SELF), 'friend-add-secrets.json');
  const request = { requestId: 'once', status: 'sent', recipientPrivateKey: 'one-time-secret' };
  await store.saveOutgoingRequest(request);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  const pending = await readFile(path, 'utf8');
  assert.ok(pending.includes(request.recipientPrivateKey));
  await store.closeOutgoingRequest(request.requestId, 'canceled');

  // 模拟崩溃时遗留的旧副本，必须在首次读取时清除，不能等下一次写入。
  const stale = `${path}.99999.7.tmp`;
  await fsp.writeFile(stale, pending, { mode: 0o600 });
  const reopened = createGroupStore(stateDir, SELF);
  assert.equal((await reopened.outgoingRequests())[request.requestId].status, 'canceled');
  await assert.rejects(stat(stale), { code: 'ENOENT' });
  await assert.rejects(reopened.saveOutgoingRequest(request), { code: 'invalid_state' });
  assert.ok(!(await readFile(path, 'utf8')).includes(request.recipientPrivateKey));
});

test('重放遇到完整的损坏行必须报错，保留后面的历史供恢复', async () => {
  const stateDir = await fresh(), { records } = chain();
  await createGroupStore(stateDir, SELF).ingest(GROUP, items(records));
  const path = join(groupDir(stateDir), 'events.ndjson'), lines = (await readFile(path, 'utf8')).split('\n');
  for (const broken of ['{oops', JSON.stringify({ ...records[0], body: { ...records[0].body, title: '篡改' } })]) {
    const damaged = lines.toSpliced(1, 0, broken).join('\n');
    await fsp.writeFile(path, damaged);
    await assert.rejects(createGroupStore(stateDir, SELF).info(GROUP), /第 2 行损坏/);
    assert.equal(await readFile(path, 'utf8'), damaged);
  }
});

test('旧群目录不读也不删：0.11.0 及更早写在 groups/ 下的群不出现，文件原样', async () => {
  const stateDir = await fresh(), old = join(stateDir, 'roots', digest(SELF), 'groups', digest(GROUP));
  await mkdir(old, { recursive: true });
  await fsp.writeFile(join(old, 'state.json'), JSON.stringify({ v: 1, group: GROUP }));
  const store = createGroupStore(stateDir, SELF);
  assert.deepEqual(await store.groups(), []);
  await store.ingest(GROUP, items(chain().records));
  assert.deepEqual(await store.groups(), [GROUP]);
  assert.equal(await readFile(join(old, 'state.json'), 'utf8'), JSON.stringify({ v: 1, group: GROUP }));
});

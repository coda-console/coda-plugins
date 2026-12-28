import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fsp, { appendFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, mock, test } from 'node:test';
import { eventHash, signerOf } from '../../../plugins/friend-chat/lib/group-events.mjs';
import { createGroupStore } from '../../../plugins/friend-chat/lib/group-store.mjs';
import { GROUP, KA, KB, KX, MA, MB, MX, T0, chain } from './group-fixtures.mjs';
import { oldModules } from './old-modules.mjs';

const SELF = KA, A1 = { author: KA, machine: MA };
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 24);
let dir;
before(async () => { dir = await mkdtemp(join(tmpdir(), 'friend-chat-group-store-')); });
after(() => rm(dir, { recursive: true, force: true }));

const fresh = () => mkdtemp(join(dir, 's-'));
const groupDir = stateDir => join(stateDir, 'roots', digest(SELF), 'groups-v2', digest(GROUP));
// 重建代次文件在身份账本根下，不在 groups-v2 里。
const markPath = stateDir => join(stateDir, 'roots', digest(SELF), `${digest(GROUP)}.rebuild.json`);
const markOf = async stateDir => JSON.parse(await readFile(markPath(stateDir), 'utf8'));
const items = records => records.map(record => ({ record, signer: signerOf(record) }));
// 落盘后能看到的全部：概况、消息页、同步页、head。
const snapshot = async store => ({
  info: await store.info(GROUP), texts: await store.readTexts(GROUP, { limit: 100 }),
  exported: await store.exportEvents(GROUP, { limit: 100 }), head: await store.head(GROUP), meta: await store.meta(GROUP),
});

test('重启恢复：重放 events.ndjson 与 state.json 后消息游标、成员、群名、邻居、同步页完全一致', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF), { records, b, c, admitD } = chain();
  // 乱序喂入：入账顺序（logSeq）由级联决定，重启后必须一模一样。
  await store.ingest(GROUP, items(records.toReversed()));
  await store.ingest(GROUP, items([b.neighbors([A1]), c.sign('profile', { title: '新名' }), c.sign('text', { text: 'c2' })]));
  await store.setMeta(GROUP, { peerCursors: { [KB]: '7' }, pendingInvites: { [KX]: { machine: MX } } });
  const before = await snapshot(store);
  assert.equal(before.info.title, '新名');
  assert.deepEqual(before.info.neighbors.map(one => one.author), [KB]);
  assert.deepEqual(before.meta, { peerCursors: { [KB]: '7' }, peerGenerations: {}, pendingInvites: { [KX]: { machine: MX } }, pendingLeavePeers: [] });
  const reopened = createGroupStore(stateDir, SELF);
  assert.deepEqual(await snapshot(reopened), before);
  // 重启后接着收：消息按签名排序，已有的不重复。
  assert.deepEqual((await reopened.ingest(GROUP, items([records[0], c.sign('text', { text: 'c3' })]))).map(r => r.status), ['duplicate', 'accepted']);
  assert.deepEqual((await reopened.readTexts(GROUP, { limit: 1 })).messages.map(m => [m.text, m.cursor]), [['c3', await reopened.head(GROUP)]]);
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
  await rm(statePath, { force: true });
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

test('接收时间只在本机日志留底，重启后仍能发现群并原样导出', async () => {
  const stateDir = await fresh(), store = createGroupStore(stateDir, SELF, { now: () => T0 }), { records, a } = chain();
  const future = a.draft('text', { text: '以后' }, { at: T0 + 600_000 });
  await store.ingest(GROUP, items([...records, future]));
  const path = join(groupDir(stateDir), 'events.ndjson'), lines = (await readFile(path, 'utf8')).trim().split('\n');
  assert.deepEqual(JSON.parse(lines.at(-1)), { receivedAt: T0, record: future });
  await rm(join(groupDir(stateDir), 'state.json'), { force: true });
  const reopened = createGroupStore(stateDir, SELF);
  assert.deepEqual(await reopened.groups(), [GROUP]);
  assert.deepEqual((await reopened.exportEvents(GROUP)).events, [...records, future]);
  assert.deepEqual(await snapshot(reopened), await snapshot(store));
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

test('重放遇到完整的损坏行：整目录原样移进隔离处、不再列出，原群路径从空状态重来，别的群不受影响', async () => {
  const stateDir = await fresh(), { records } = chain(), other = `grp:${'e'.repeat(32)}`, isolated = join(stateDir, 'roots', digest(SELF), 'groups-v2-isolated');
  await createGroupStore(stateDir, SELF).ingest(GROUP, items(records));
  const path = join(groupDir(stateDir), 'events.ndjson'), lines = (await readFile(path, 'utf8')).split('\n');
  await createGroupStore(stateDir, SELF).setMeta(other, { peerCursors: { [KB]: '1' } });
  const silent = mock.method(console, 'error', () => {});
  try {
    for (const broken of ['{oops', JSON.stringify(records[0]), JSON.stringify({ receivedAt: T0 }), JSON.stringify({ receivedAt: -1, record: records[0] }), JSON.stringify({ receivedAt: T0, record: { ...records[0], body: { ...records[0].body, title: '篡改' } } })]) {
      const damaged = lines.toSpliced(1, 0, broken).join('\n');
      await mkdir(groupDir(stateDir), { recursive: true });
      await fsp.writeFile(path, damaged);
      const before = new Set(await fsp.readdir(isolated).catch(() => [])), store = createGroupStore(stateDir, SELF);
      assert.deepEqual(await store.groups(), [other]);
      const [copy] = (await fsp.readdir(isolated)).filter(name => !before.has(name));
      assert.ok(copy.startsWith(`${digest(GROUP)}.`));
      assert.equal(await readFile(join(isolated, copy, 'events.ndjson'), 'utf8'), damaged, '原件逐字节保留');
      assert.match(String(silent.mock.calls.at(-1).arguments[0]), /第 2 行损坏/);
      await assert.rejects(stat(groupDir(stateDir)), { code: 'ENOENT' });
      assert.deepEqual([(await store.info(GROUP)).size, (await store.info(GROUP)).members], [0, []]);
      assert.deepEqual(await store.meta(other), { peerCursors: { [KB]: '1' }, peerGenerations: {}, pendingInvites: {}, pendingLeavePeers: [] });
    }
    assert.equal((await fsp.readdir(isolated)).length, 5, '每次隔离各占一个目录，不覆盖以前的');
    // 补齐后落在干净的原群路径，重启照常列出。
    const store = createGroupStore(stateDir, SELF);
    assert.ok((await store.ingest(GROUP, items(records))).every(result => result.status === 'accepted'));
    assert.deepEqual((await createGroupStore(stateDir, SELF).groups()).sort(), [GROUP, other].sort());
  } finally { silent.mock.restore(); }
});

test('隔离 rename 失败：原文件不动，该群报损坏、不列出，别的群照常，下次再试；读盘出错照常抛出、不隔离', async () => {
  const stateDir = await fresh(), { records } = chain(), other = `grp:${'e'.repeat(32)}`, isolated = join(stateDir, 'roots', digest(SELF), 'groups-v2-isolated');
  await createGroupStore(stateDir, SELF).setMeta(other, {});
  const path = join(groupDir(stateDir), 'events.ndjson'), damaged = `${JSON.stringify({ receivedAt: T0, record: records.at(-1) })}\n`;
  await mkdir(groupDir(stateDir), { recursive: true });
  await fsp.writeFile(path, damaged);
  await fsp.writeFile(isolated, '占位');
  const silent = mock.method(console, 'error', () => {});
  try {
    const store = createGroupStore(stateDir, SELF);
    assert.deepEqual(await store.groups(), [other]);
    await assert.rejects(store.info(GROUP), /第 1 行损坏：pending/);
    assert.equal(await readFile(path, 'utf8'), damaged);
    assert.match(String(silent.mock.calls.at(-1).arguments[0]), /已确立第 1 代，隔离到 .* 失败，原文件未动/);
    // 已确立的代次留着；再失败一次也沿用它，不白涨。
    await assert.rejects(store.info(GROUP), /第 1 行损坏：pending/);
    assert.deepEqual(await markOf(stateDir), { v: 1, generation: 1, used: false });
    await rm(isolated);
    assert.deepEqual((await store.info(GROUP)).size, 0, '下次访问再隔离成功');
    assert.deepEqual(await markOf(stateDir), { v: 1, generation: 1, used: false });
    await store.ingest(GROUP, items(records.slice(0, 1)));
    assert.deepEqual(await markOf(stateDir), { v: 1, generation: 1, used: true }, '这一代写事件前记为已用');
    assert.equal(await readFile(join(isolated, (await fsp.readdir(isolated))[0], 'events.ndjson'), 'utf8'), damaged);
  } finally { silent.mock.restore(); }

  await createGroupStore(stateDir, SELF).ingest(GROUP, items(records));
  const real = fsp.readFile, intact = await readFile(path);
  mock.method(fsp, 'readFile', async (file, ...rest) => {
    if (String(file) === path) throw Object.assign(new Error('读盘出错'), { code: 'EIO' });
    return real(file, ...rest);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(createGroupStore(stateDir, SELF).info(GROUP), { code: 'EIO' });
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readFile(path), intact);
  assert.equal((await fsp.readdir(isolated)).length, 1);
});

test('隔离重建换一代同步游标：坏文件只剩一条 text，旧代游标从重建日志开头给，当代多页前进、游标仍是日志位置；再次重建、隔离副本移走后重启都不把旧位置当新位置', async () => {
  const stateDir = await fresh(), { records } = chain(), path = join(groupDir(stateDir), 'events.ndjson');
  const isolated = join(stateDir, 'roots', digest(SELF), 'groups-v2-isolated'), other = `grp:${'e'.repeat(32)}`;
  await createGroupStore(stateDir, SELF).setMeta(other, {});
  const silent = mock.method(console, 'error', () => {});
  // 坏文件只剩最后一条 text（缺前置）。
  const breakLog = async () => {
    await mkdir(groupDir(stateDir), { recursive: true });
    await fsp.writeFile(path, `${JSON.stringify({ receivedAt: T0, record: records.at(-1) })}\n`);
  };
  // 对端持游标 `after`（属第 `generation` 代）分页，每页带上一页的代次。
  const pages = async (store, after, generation) => {
    const seen = [];
    for (let cursor = after, page; ; cursor = page.nextCursor, generation = page.generation) {
      page = await store.exportEvents(GROUP, { after: cursor, generation, limit: 2 });
      seen.push(...page.events);
      if (!page.more) return { seen, last: page.nextCursor, generation: page.generation };
    }
  };
  try {
    await createGroupStore(stateDir, SELF).ingest(GROUP, items(records));
    const old = (await createGroupStore(stateDir, SELF).exportEvents(GROUP, { limit: 100 })).nextCursor;
    assert.equal(old, String(records.length));
    await breakLog();
    const store = createGroupStore(stateDir, SELF);
    assert.equal((await store.info(GROUP)).size, 0);
    await store.ingest(GROUP, items(records.slice(0, 3)));
    let first;
    for (const one of [store, createGroupStore(stateDir, SELF)]) {
      for (const cursor of [undefined, '1', '6', old, '999999']) assert.deepEqual((await pages(one, cursor, 0)).seen, records.slice(0, 3), `旧游标 ${cursor}`);
      const { last, generation } = await pages(one);
      first ??= last;
      assert.equal(last, first, '重启后同一代');
      assert.equal(last, '3', '游标仍是重建日志的位置');
      assert.equal(generation, 1, '代次另给');
      assert.deepEqual((await one.exportEvents(GROUP, { after: last, generation: 1 })).events, []);
    }
    // 隔离副本移走、再重启：代次不靠它们。
    await rm(isolated, { recursive: true });
    assert.equal((await pages(createGroupStore(stateDir, SELF), first, 1)).seen.length, 0);
    // 再次重建：上一代的游标也从头给。
    await breakLog();
    const again = createGroupStore(stateDir, SELF);
    assert.equal((await again.info(GROUP)).size, 0);
    await again.ingest(GROUP, items(records.slice(0, 2)));
    for (const [cursor, generation] of [[first, 1], [old, 0]]) assert.deepEqual((await pages(again, cursor, generation)).seen, records.slice(0, 2));
    assert.equal((await pages(again)).generation, 2);
    // 代次认不出：只扣住这一群，不隔离、不改，别的群照常。
    const marker = markPath(stateDir), skipped = new Set();
    await fsp.writeFile(marker, '{oops');
    const held = createGroupStore(stateDir, SELF);
    assert.deepEqual(await held.groups({ held: skipped }), [other]);
    assert.deepEqual([...skipped], [GROUP], '只因代次没列的群报给调用方');
    await assert.rejects(held.info(GROUP), /代次/);
    assert.equal(await readFile(marker, 'utf8'), '{oops');
  } finally { silent.mock.restore(); }
});

// 0.12.0 的 groups() 原样：groups-v2 每一项都当群目录，读 `<项>/state.json`（只忽略 ENOENT），没有就读日志首行。
async function groupsOf0120(stateDir) {
  const base = join(stateDir, 'roots', digest(SELF), 'groups-v2'), found = [];
  const readOrNull = async path => { try { return await readFile(path); } catch (e) { if (e?.code === 'ENOENT') return null; throw e; } };
  for (const dir of await fsp.readdir(base)) {
    let group = JSON.parse((await readOrNull(join(base, dir, 'state.json'))) ?? 'null')?.group;
    if (group === undefined) {
      const bytes = await readOrNull(join(base, dir, 'events.ndjson')), end = bytes?.indexOf(0x0a) ?? -1;
      try { group = end > 0 ? JSON.parse(bytes.subarray(0, end).toString('utf8')).record?.body?.group : undefined; } catch {}
    }
    if (typeof group === 'string' && digest(group) === dir) found.push(group);
  }
  return found;
}

test('隔离重建后回退 0.12.0：groups-v2 里只有群目录，代次文件与临时文件都在账本根下，旧版枚举列出健康群与重建的群', async () => {
  const stateDir = await fresh(), { records } = chain(), other = `grp:${'e'.repeat(32)}`, base = join(stateDir, 'roots', digest(SELF), 'groups-v2');
  await createGroupStore(stateDir, SELF).setMeta(other, { peerCursors: { [KB]: '1' } });
  await createGroupStore(stateDir, SELF).ingest(GROUP, items(records));
  await fsp.writeFile(join(groupDir(stateDir), 'events.ndjson'), `${JSON.stringify({ receivedAt: T0, record: records.at(-1) })}\n`);
  const silent = mock.method(console, 'error', () => {});
  try {
    const store = createGroupStore(stateDir, SELF);
    assert.equal((await store.info(GROUP)).size, 0, '隔离了');
    await store.ingest(GROUP, items(records));
  } finally { silent.mock.restore(); }
  assert.deepEqual((await groupsOf0120(stateDir)).sort(), [GROUP, other].sort());
  for (const name of await fsp.readdir(base)) assert.ok((await stat(join(base, name))).isDirectory(), `${name} 是群目录`);
  assert.deepEqual((await fsp.readdir(join(stateDir, 'roots', digest(SELF)))).filter(name => name.endsWith('.tmp')), [], '没留下临时文件');
  assert.deepEqual(await markOf(stateDir), { v: 1, generation: 1, used: true });
});

test('隔离 rename 刚完成进程就中断：重启后照样是新一代，旧游标 6 分页补回重建的第 4～6 条，坏日志字节留在隔离副本', async () => {
  const stateDir = await fresh(), { records } = chain(), path = join(groupDir(stateDir), 'events.ndjson');
  const isolated = join(stateDir, 'roots', digest(SELF), 'groups-v2-isolated');
  await createGroupStore(stateDir, SELF).ingest(GROUP, items(records));
  assert.equal((await createGroupStore(stateDir, SELF).exportEvents(GROUP, { limit: 6 })).nextCursor, '6', '对端持有旧游标 6');
  const bad = `${JSON.stringify({ receivedAt: T0, record: records.at(-1) })}\n`;
  await fsp.writeFile(path, bad);
  const silent = mock.method(console, 'error', () => {}), real = fsp.rename;
  let moved = false;
  // 进程中断：搬进隔离处的 rename 完成后，这个进程不再往下执行任何一步。
  mock.method(fsp, 'rename', async (from, to) => {
    if (!String(to).startsWith(isolated)) return real(from, to);
    await real(from, to);
    moved = true;
    return new Promise(() => {});
  });
  syncBuiltinESMExports();
  try {
    createGroupStore(stateDir, SELF).info(GROUP);
    while (!moved) await new Promise(resolve => setTimeout(resolve, 1));
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  try {
    const restarted = createGroupStore(stateDir, SELF);
    assert.equal((await restarted.info(GROUP)).size, 0);
    await restarted.ingest(GROUP, items(records.slice(0, 3)));
    await restarted.ingest(GROUP, items(records.slice(3, 6)));
    for (const one of [restarted, createGroupStore(stateDir, SELF)]) {
      const seen = [];
      for (let cursor = '6', generation = 0, page; ; cursor = page.nextCursor, generation = page.generation) {
        page = await one.exportEvents(GROUP, { after: cursor, generation, limit: 2 });
        seen.push(...page.events);
        if (!page.more) break;
      }
      assert.deepEqual(seen, records.slice(0, 6), '旧游标 6 从重建日志开头分页，第 4～6 条都在');
    }
    const [copy] = await fsp.readdir(isolated);
    assert.equal(await readFile(join(isolated, copy, 'events.ndjson'), 'utf8'), bad);
  } finally { silent.mock.restore(); }
});

test('写不进新一代代次：坏目录不动、只扣住这一群，下次再确立并隔离', async () => {
  const stateDir = await fresh(), { records } = chain(), path = join(groupDir(stateDir), 'events.ndjson');
  const damaged = `${JSON.stringify({ receivedAt: T0, record: records.at(-1) })}\n`, real = fsp.writeFile;
  await mkdir(groupDir(stateDir), { recursive: true });
  await fsp.writeFile(path, damaged);
  const silent = mock.method(console, 'error', () => {});
  mock.method(fsp, 'writeFile', async (file, ...rest) => {
    if (String(file).includes('.rebuild.json')) throw Object.assign(new Error('磁盘满'), { code: 'ENOSPC' });
    return real(file, ...rest);
  });
  syncBuiltinESMExports();
  try {
    const store = createGroupStore(stateDir, SELF);
    assert.deepEqual(await store.groups(), []);
    await assert.rejects(store.info(GROUP), /第 1 行损坏/);
    assert.deepEqual([await readFile(path, 'utf8'), await fsp.readdir(groupDir(stateDir))], [damaged, ['events.ndjson']], '坏目录不动');
    assert.match(String(silent.mock.calls.at(-1).arguments[0]), /没能确立新一代重建代次，原文件未动/);
  } finally {
    mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal((await createGroupStore(stateDir, SELF).info(GROUP)).size, 0, '下次隔离成功');
  assert.deepEqual(await markOf(stateDir), { v: 1, generation: 1, used: false });
});

test('隔离后旧版 0.12.0 填回日志、不写代次：本版只读导出前先把这一代记为用过，再隔离换更高一代，旧游标从新日志开头读；记不下只扣住这一群、不隔离，下次再试', async () => {
  const stateDir = await fresh(), { records } = chain(), path = join(groupDir(stateDir), 'events.ndjson'), old = await oldModules('0.12.0');
  const isolated = join(stateDir, 'roots', digest(SELF), 'groups-v2-isolated'), damaged = `${JSON.stringify({ receivedAt: T0, record: records.at(-1) })}\n`;
  const breakLog = async () => {
    await mkdir(groupDir(stateDir), { recursive: true });
    await fsp.writeFile(path, damaged);
  };
  const silent = mock.method(console, 'error', () => {}), real = fsp.writeFile;
  try {
    await createGroupStore(stateDir, SELF).ingest(GROUP, items(records));
    await breakLog();
    assert.equal((await createGroupStore(stateDir, SELF).info(GROUP)).size, 0, '隔离了');
    assert.deepEqual(await markOf(stateDir), { v: 1, generation: 1, used: false });
    // 退回 0.12.0：从搬运把这群填回来，只写日志。
    await old.createGroupStore(stateDir, SELF).ingest(GROUP, items(records));
    const filled = await readFile(path, 'utf8');
    assert.deepEqual(await markOf(stateDir), { v: 1, generation: 1, used: false }, '旧版不写代次');

    // 升回本版、标记写不进：这一群这一轮扣住，不给游标、不隔离，日志原样；别的群照常。
    mock.method(fsp, 'writeFile', async (file, ...rest) => {
      if (String(file).includes('.rebuild.json')) throw Object.assign(new Error('磁盘满'), { code: 'ENOSPC' });
      return real(file, ...rest);
    });
    syncBuiltinESMExports();
    const failing = createGroupStore(stateDir, SELF), skipped = new Set();
    try {
      assert.deepEqual(await failing.groups({ held: skipped }), []);
      assert.deepEqual([...skipped], [GROUP], '报给调用方等下次再读');
      await assert.rejects(failing.exportEvents(GROUP, { limit: 100 }), /没能记为已用/);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.equal(await readFile(path, 'utf8'), filled, '可重放的日志不动');
    assert.equal((await fsp.readdir(isolated)).length, 1, '没有误隔离');
    assert.deepEqual(await markOf(stateDir), { v: 1, generation: 1, used: false });

    // 下次再试（同一份账本）：只读导出、不追加，给出第 1 代游标之前已记为用过。
    const page = await failing.exportEvents(GROUP, { limit: 100 });
    assert.deepEqual([page.events.length, page.generation], [records.length, 1]);
    assert.deepEqual(await markOf(stateDir), { v: 1, generation: 1, used: true });
    const cursor = page.nextCursor;

    // 再坏一次：换第 2 代，持第 1 代游标的对端从新日志开头读。
    await breakLog();
    const again = createGroupStore(stateDir, SELF);
    assert.equal((await again.info(GROUP)).size, 0);
    assert.deepEqual(await markOf(stateDir), { v: 1, generation: 2, used: false });
    await again.ingest(GROUP, items(records.slice(0, 3)));
    const reread = await again.exportEvents(GROUP, { after: cursor, generation: 1, limit: 100 });
    assert.deepEqual([reread.events, reread.generation], [records.slice(0, 3), 2]);
    assert.equal((await fsp.readdir(isolated)).length, 2);
  } finally { silent.mock.restore(); }
});

test('重放边界：create 的证书公钥不合法按第 1 行损坏隔离；没有 state.json、完整首行认不出群的目录按目录名隔离，不读旧裸行，只有半截首行的不动', async () => {
  const silent = mock.method(console, 'error', () => {});
  try {
    const stateDir = await fresh(), { records } = chain(), path = join(groupDir(stateDir), 'events.ndjson');
    const isolated = join(stateDir, 'roots', digest(SELF), 'groups-v2-isolated');
    await createGroupStore(stateDir, SELF).ingest(GROUP, items(records));
    const lines = (await readFile(path, 'utf8')).split('\n'), create = JSON.parse(lines[0]);
    const damaged = lines.toSpliced(0, 1, JSON.stringify({ ...create, record: { ...create.record, cert: { key: 'bad' } } })).join('\n');
    await fsp.writeFile(path, damaged);
    assert.deepEqual(await createGroupStore(stateDir, SELF).groups(), []);
    assert.match(String(silent.mock.calls.at(-1).arguments[0]), /第 1 行损坏/);
    assert.equal(await readFile(join(isolated, (await fsp.readdir(isolated))[0], 'events.ndjson'), 'utf8'), damaged);

    const other = await fresh(), base = join(other, 'roots', digest(SELF), 'groups-v2'), half = join(base, '0'.repeat(24));
    const bare = `${records.map(record => JSON.stringify(record)).join('\n')}\n`, partial = JSON.stringify({ receivedAt: T0, record: records[0] }).slice(0, 40);
    await mkdir(groupDir(other), { recursive: true });
    await fsp.writeFile(join(groupDir(other), 'events.ndjson'), bare);
    await mkdir(half, { recursive: true });
    await fsp.writeFile(join(half, 'events.ndjson'), partial);
    assert.deepEqual(await createGroupStore(other, SELF).groups(), []);
    const moved = join(other, 'roots', digest(SELF), 'groups-v2-isolated'), [copy] = await fsp.readdir(moved);
    assert.ok(copy.startsWith(`${digest(GROUP)}.`));
    assert.equal(await readFile(join(moved, copy, 'events.ndjson'), 'utf8'), bare, '旧裸行原样隔离');
    assert.match(String(silent.mock.calls.at(-1).arguments[0]), new RegExp(`目录 ${digest(GROUP)}.*第 1 行损坏`));
    assert.equal(await readFile(join(half, 'events.ndjson'), 'utf8'), partial, '半截首行不隔离、不改');
  } finally { silent.mock.restore(); }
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

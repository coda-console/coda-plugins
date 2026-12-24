// 好友事实（coda/friend-claim、coda/friend-close）对着与客户端 CodaCore 共用的 friend-graph-v1.json 逐条校验：
// 签名字节、9 个折叠用例，以及独立 SQLite 事实库的配额、关轮预留、重启持久化与 scan / fetch / push 同步。
import assert from 'node:assert/strict';
import { createHash, createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { test } from 'node:test';
import { checkFriendRecord, foldFriendGraph, foldFriendPair, latestRecords, signingBytes } from '../../../plugins/friends/lib/friend-graph.mjs';
import { openFriendFactsStore } from '../../../plugins/friends/lib/friend-facts-store.mjs';

const v = JSON.parse(readFileSync(new URL('./fixtures/friend-graph-v1.json', import.meta.url), 'utf8'));
const { authors, rounds, records } = v;
const { A, B, C } = authors;
const laneOf = record => (record.kind === 'coda/friend-close' ? 'close' : 'claim');

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'friend-facts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function openStore(t, quota, dir = tempDir(t)) {
  const store = openFriendFactsStore(join(dir, 'friend-facts.sqlite'), { servedRoots: [A], quota });
  t.after(() => store.close());
  return store;
}
const pushOne = (store, name, source) =>
  store.push({ servedRoot: A, items: [{ lane: laneOf(records[name]), record: records[name] }], source }).results[0];

function expectFold(c, result) {
  assert.equal(result.state, c.state, c.id);
  if (c.state === 'active') assert.equal(result.roundId, rounds[c.round], c.id);
  if (c.state === 'pending') assert.deepEqual(result.candidateRound, { roundId: rounds[c.round], initiator: authors[c.init] }, c.id);
  if (c.closed) assert.deepEqual(result.closed, c.closed.map(r => rounds[r]), c.id);
}

// 从 source 把 A 看得见的全部 Head 扫出、取回，按 replica 推进 target。
function syncInto(target, source) {
  let cursor = null;
  do {
    const page = source.scan({ servedRoot: A, cursor, limit: 2 });
    assert.equal(page.reset, false);
    if (!page.heads.length) break;
    const { items } = source.fetch({ servedRoot: A, epoch: page.epoch, heads: page.heads });
    assert.ok(items.every(Boolean));
    target.push({ servedRoot: A, items, source: 'replica' });
    cursor = page.nextCursor;
  } while (cursor);
}

for (const phase of ['begin', 'apply']) test('upgrade pending ' + phase + ' preserves heads and accepts the batch exactly once', t => {
  const dir = tempDir(t), store = openStore(t, undefined, dir);
  assert.equal(pushOne(store, 'a', 'author'), 'stored');
  // 旧版 begin 只有对端名单。apply 和关轮墓碑在同一事务里落盘。
  const committed = phase === 'apply';
  if (committed) assert.equal(pushOne(store, 'd', 'author'), 'stored');
  const before = store.scan({ servedRoot: A, limit: 32 });
  store.close();
  const db = new DatabaseSync(join(dir, 'friend-facts.sqlite'));
  t.after(() => db.close());
  const pending = { v: 1, phase, ownerRoot: A, epoch: before.epoch, seq: 2, tx: randomUUID(),
    ...(committed ? { items: [{ lane: 'close', record: records.d }] } : { peerKeys: [B] }) };
  db.prepare("INSERT OR REPLACE INTO meta VALUES ('seq', ?), ('pending', ?)").run(committed ? '2' : '1', JSON.stringify(pending));
  const rev = () => db.prepare("SELECT value FROM meta WHERE key = 'rev'").get().value;
  const reopened = openStore(t, undefined, dir);
  assert.equal(db.prepare("SELECT 1 FROM meta WHERE key = 'pending'").get(), undefined);
  assert.deepEqual(reopened.scan({ servedRoot: A, limit: 32 }), before);
  assert.equal(rev(), committed ? '2' : '1');
  assert.equal(pushOne(reopened, 'd', 'author'), committed ? 'known' : 'stored');
  reopened.close();
  const again = openStore(t, undefined, dir);
  assert.equal(pushOne(again, 'd', 'author'), 'known');
  assert.deepEqual(again.foldPair(A, B).closed, [rounds.x]);
  assert.equal(rev(), '2');
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
});

test('seeds derive the vector authors', () => {
  for (const [name, seed] of Object.entries(v.seeds)) {
    const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed, 'hex')]), format: 'der', type: 'pkcs8' });
    const raw = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
    assert.equal(`ed25519:${raw}`, authors[name]);
  }
});

test('signing bytes of h hash to the vector', () => {
  assert.equal(createHash('sha256').update(signingBytes(records.h)).digest('hex'), v.hSigningBytesSha256);
});

for (const c of v.cases) {
  test(`friend-graph case ${c.id}`, t => {
    if (c.reject) {
      for (const name of c.in) assert.equal(checkFriendRecord(records[name]), c.reject[name], name);
      return;
    }
    if (c.in) {
      for (const name of c.in) assert.equal(checkFriendRecord(records[name]), null, name);
      const input = c.in.map(name => records[name]);
      expectFold(c, foldFriendPair(input, authors[c.pair[0]], authors[c.pair[1]]));
      expectFold(c, foldFriendPair(input, authors[c.pair[1]], authors[c.pair[0]]));
      if (c.claimB) assert.equal(latestRecords(input).get(`${B}\ncoda/friend-claim\n${A}`), records[c.claimB]);
      // 存进库里再按库折叠，结果一样。
      const store = openStore(t);
      for (const name of c.in) assert.ok(['stored', 'known'].includes(pushOne(store, name, 'replica')), name);
      expectFold(c, store.foldPair(authors[c.pair[0]], authors[c.pair[1]]));
      return;
    }
    if (c.steps) {
      const store = openStore(t, c.quota);
      for (const [name, source, outcome, used] of c.steps) {
        assert.equal(pushOne(store, name, source), outcome, `${name} ${source}`);
        assert.equal(store.used(A), used, `${name} used`);
      }
      expectFold(c, store.foldPair(authors[c.pair[0]], authors[c.pair[1]]));
      return;
    }
    // partition-merge：两个分区各自按本人提交，再正反两种顺序合并，结果一致。
    for (const [into, from] of [[0, 1], [1, 0]]) {
      const parts = c.partitions.map(names => {
        const store = openStore(t, c.quota);
        for (const name of names) assert.equal(pushOne(store, name, 'author'), 'stored', name);
        return store;
      });
      syncInto(parts[into], parts[from]);
      assert.equal(parts[into].used(A), c.usedA, `merge ${from} into ${into}`);
      for (const [name, source, outcome, used] of c.extra) {
        assert.equal(pushOne(parts[into], name, source), outcome, name);
        assert.equal(parts[into].used(A), used, name);
      }
      expectFold(c, parts[into].foldPair(authors[c.pair[0]], authors[c.pair[1]]));
    }
  });
}

test('foldFriendGraph folds every pair seen', () => {
  const graph = foldFriendGraph([records.a, records.b, records.g]);
  assert.deepEqual(graph.map(one => [one.pair, one.state]), [[[B, A], 'active'], [[A, C], 'pending']]);
});

test('shape is exact', () => {
  const bad = [
    { ...records.a, audience: ['public'] },
    { ...records.a, extra: 1 },
    { ...records.a, body: { ...records.a.body, endpoints: null } },
    { ...records.a, body: { roundId: rounds.x } },
    { ...records.a, id: A },
    { ...records.a, version: -1 },
    { ...records.a, version: 2 ** 53 },
    { ...records.h, body: { ...records.h.body, endpoints: [{ root: B, machine: C }] } },
    { ...records.h, body: { ...records.h.body, endpoints: [records.h.body.endpoints[0], records.h.body.endpoints[0]] } },
    { ...records.d, body: { roundId: rounds.y } },
    { ...records.d, id: `${A}/${rounds.x}` },
  ];
  for (const record of bad) assert.equal(checkFriendRecord(record), 'bad_record', JSON.stringify(record).slice(0, 120));
  assert.equal(checkFriendRecord({ ...records.a, cert: null }), 'cert_forbidden');
  assert.equal(checkFriendRecord({ ...records.a, version: 9 }), 'bad_signature');
});

test('facts survive a restart and keep the epoch', t => {
  const dir = tempDir(t);
  const first = openFriendFactsStore(join(dir, 'friend-facts.sqlite'), { servedRoots: [A] });
  assert.equal(pushOne(first, 'a', 'author'), 'stored');
  assert.equal(pushOne(first, 'd', 'author'), 'stored');
  const { epoch } = first;
  assert.match(epoch, /^[0-9a-f]{32}$/);
  first.close();
  const again = openStore(t, undefined, dir);
  assert.equal(again.epoch, epoch);
  assert.equal(again.used(A), 2);
  assert.equal(pushOne(again, 'd', 'author'), 'known');
  assert.deepEqual(again.foldPair(A, B), { state: 'none', closed: [rounds.x] });
});

test('scan pages in (lane, author, id) order and resets on a stale cursor', t => {
  const store = openStore(t);
  for (const name of ['a', 'g', 'b', 'd']) assert.equal(pushOne(store, name, 'replica'), 'stored', name);
  const all = [];
  let page = store.scan({ servedRoot: A, cursor: null, limit: 1 });
  const first = page;
  for (;;) {
    assert.equal(page.reset, false);
    assert.ok(page.heads.length <= 1);
    all.push(...page.heads);
    if (!page.nextCursor) break;
    assert.ok(page.nextCursor.length >= 1 && page.nextCursor.length <= 512);
    page = store.scan({ servedRoot: A, cursor: page.nextCursor, limit: 1 });
  }
  const keys = all.map(head => [head.lane, head.author, head.id].join('\n'));
  assert.deepEqual(keys, [...keys].sort());
  // B 的公钥 ASCII 小于 A；d 关轮消去 A→B/x 的 reserve，B→A/x 的不动。
  assert.deepEqual(all.map(head => `${head.lane}:${head.author === A ? 'A' : 'B'}`), ['claim:B', 'claim:A', 'claim:A', 'close:A', 'reserve:B', 'reserve:A']);
  assert.deepEqual(all[3], { lane: 'close', author: A, id: records.d.id, version: 2, sig: records.d.sig });

  assert.deepEqual(store.scan({ servedRoot: A, peer: B, cursor: first.nextCursor, limit: 1 }), { reset: true });
  assert.deepEqual(store.scan({ servedRoot: A, cursor: 'not-a-cursor', limit: 1 }), { reset: true });
  const other = openStore(t);
  pushOne(other, 'a', 'author');
  assert.deepEqual(other.scan({ servedRoot: A, cursor: first.nextCursor, limit: 1 }), { reset: true });
  assert.throws(() => store.scan({ servedRoot: A, cursor: null, limit: 33 }), { code: 'invalid_input' });
  assert.throws(() => store.scan({ servedRoot: A, cursor: null, limit: 0 }), { code: 'invalid_input' });
  assert.throws(() => store.scan({ servedRoot: B, cursor: null, limit: 1 }), { code: 'out_of_scope' });
});

test('peer scope keeps other pairs out of scan, fetch and push', t => {
  const store = openStore(t);
  for (const name of ['a', 'g', 'b']) pushOne(store, name, 'replica');
  const pair = store.scan({ servedRoot: A, peer: B, cursor: null, limit: 32 });
  assert.ok(pair.heads.every(head => head.id.startsWith(head.author === A ? B : A)));
  assert.equal(pair.heads.length, 4); // 两边各一条 claim 与 x 轮的 reserve
  const toC = store.scan({ servedRoot: A, peer: C, cursor: null, limit: 32 }).heads;
  assert.deepEqual(toC.map(head => head.lane), ['claim', 'reserve']);

  const { items } = store.fetch({ servedRoot: A, peer: B, epoch: store.epoch, heads: [...toC, pair.heads[0], { ...pair.heads[0], version: 9 }] });
  assert.deepEqual(items, [null, null, { lane: 'claim', record: records.b }, null]);
  assert.deepEqual(store.fetch({ servedRoot: A, peer: B, epoch: '0'.repeat(32), heads: pair.heads }), { reset: true });
  assert.throws(() => store.fetch({ servedRoot: A, epoch: store.epoch, heads: [] }), { code: 'invalid_input' });

  assert.deepEqual(store.push({ servedRoot: A, peer: B, items: [{ lane: 'claim', record: records.g }], source: 'replica' }).results, ['out_of_scope']);
  assert.deepEqual(store.push({ servedRoot: A, items: [{ lane: 'claim', record: records.c }], source: 'author' }).results, ['out_of_scope']);
  assert.deepEqual(store.push({ servedRoot: A, items: [{ lane: 'reserve', record: records.h }], source: 'author' }).results, ['bad_record']);
  assert.deepEqual(store.push({ servedRoot: A, items: [{ lane: 'close', record: records.h }], source: 'replica' }).results, ['bad_record']);
  assert.deepEqual(store.push({ servedRoot: A, items: [{ lane: 'claim', record: records.i }, { lane: 'claim', record: records.j }, { lane: 'reserve', record: records.h }], source: 'replica' }).results,
    ['cert_forbidden', 'bad_signature', 'stored']);
  // 不在本节点服务范围内的一对（B 与 C）：记录只要两头都不是 A 就越界。
  const outsider = openFriendFactsStore(join(tempDir(t), 'friend-facts.sqlite'), { servedRoots: [C] });
  t.after(() => outsider.close());
  assert.deepEqual(outsider.push({ servedRoot: C, items: [{ lane: 'claim', record: records.b }], source: 'replica' }).results, ['out_of_scope']);
});

test('a stored write between pages resets the scan, so a fact sorted before the cursor is not skipped', t => {
  const store = openStore(t);
  assert.equal(pushOne(store, 'g', 'replica'), 'stored');
  const first = store.scan({ servedRoot: A, cursor: null, limit: 1 });
  assert.deepEqual(first.heads.map(head => [head.lane, head.author, head.id]), [['claim', A, C]]);
  const { epoch } = store;
  // B 的公钥 ASCII 小于 A：claim B→A 排在第 1 页的游标之前。
  assert.equal(pushOne(store, 'b', 'replica'), 'stored');
  assert.equal(store.epoch, epoch);
  assert.deepEqual(store.scan({ servedRoot: A, cursor: first.nextCursor, limit: 1 }), { reset: true });
  const again = store.scan({ servedRoot: A, cursor: null, limit: 32 });
  assert.ok(again.heads.some(head => head.lane === 'claim' && head.author === B));
  assert.equal(again.epoch, epoch);
});

test('a push that only gets known keeps the cursor valid', t => {
  const store = openStore(t);
  assert.equal(pushOne(store, 'g', 'replica'), 'stored');
  const first = store.scan({ servedRoot: A, cursor: null, limit: 1 });
  assert.equal(pushOne(store, 'g', 'replica'), 'known');
  assert.equal(pushOne(store, 'g', 'author'), 'known');
  const second = store.scan({ servedRoot: A, cursor: first.nextCursor, limit: 1 });
  assert.equal(second.reset, false);
  assert.deepEqual(second.heads.map(head => [head.lane, head.author, head.id]), [['reserve', A, `${C}/${rounds.y}`]]);
  assert.equal(second.nextCursor, null);
});

// 两条连接同一个库：另一条连接在 scan 读 rev 之后、或查完这一页之后写入一条排在游标之前的 claim B→A，
// 这一页与游标里的 rev 仍出自同一个读快照，续扫答 reset。
for (const [hook, sql] of [['get', "key = 'rev'"], ['all', 'ORDER BY lane']]) {
  test(`scan keeps the page and its rev in one snapshot when another connection writes after ${hook}`, t => {
    const dir = tempDir(t);
    const reader = openStore(t, undefined, dir), writer = openStore(t, undefined, dir);
    assert.equal(pushOne(reader, 'g', 'replica'), 'stored');
    const original = StatementSync.prototype[hook];
    t.after(() => { StatementSync.prototype[hook] = original; });
    let wrote = false;
    StatementSync.prototype[hook] = function (...args) {
      const result = original.apply(this, args);
      if (!wrote && this.sourceSQL.includes(sql)) {
        wrote = true;
        assert.equal(pushOne(writer, 'b', 'replica'), 'stored');
      }
      return result;
    };
    const first = reader.scan({ servedRoot: A, cursor: null, limit: 1 });
    StatementSync.prototype[hook] = original;
    assert.ok(wrote);
    assert.deepEqual(first.heads.map(head => [head.lane, head.author, head.id]), [['claim', A, C]]);
    assert.deepEqual(reader.scan({ servedRoot: A, cursor: first.nextCursor, limit: 1 }), { reset: true });
    assert.deepEqual(reader.scan({ servedRoot: A, cursor: null, limit: 1 }).heads.map(head => [head.lane, head.author]), [['claim', B]]);
  });
}

test('a newer friend facts database is closed before corrupt reaches the caller', t => {
  const path = join(tempDir(t), 'friend-facts.sqlite');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA user_version = 2');
  db.close();
  const exec = t.mock.method(DatabaseSync.prototype, 'exec');
  assert.throws(() => openFriendFactsStore(path, { servedRoots: [A] }), { code: 'corrupt' });
  assert.equal(exec.mock.calls[0].this.isOpen, false);
});

test('a friend facts database that fails to open reports its own error even when closing fails too', t => {
  const path = join(tempDir(t), 'friend-facts.sqlite');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA user_version = 2');
  db.close();
  const { close } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'close', function () { close.call(this); throw new Error('关不掉'); });
  assert.throws(() => openFriendFactsStore(path, { servedRoots: [A] }), { code: 'corrupt' });
});

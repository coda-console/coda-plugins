import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import Ajv from 'ajv/dist/2020.js';
import schema from '@coda-console/protocol/schemas/accord/friend-graph-v1.json' with { type: 'json' };
import vectors from './fixtures/friend-graph-v1.json' with { type: 'json' };
import { checkFriendRecord, foldFriendPair, signingBytes } from '../../../plugins/friends/lib/friend-graph.mjs';
import { openFriendFactsStore, FRIEND_FACTS_DB } from '../../../plugins/friends/lib/friend-facts-store.mjs';
import { createGraphSync } from '../../../plugins/friends/lib/graph-sync.mjs';

const ajv = new Ajv().addSchema(schema);
const inputOk = ajv.getSchema(schema.$id + '#/$defs/CommitInput');
const resultOk = ajv.getSchema(schema.$id + '#/$defs/CommitResult');
const { A, B, C } = vectors.authors, { x, y } = vectors.rounds;
const keys = new Map(Object.entries(vectors.seeds).map(([name, seed]) => [vectors.authors[name], createPrivateKey({
  key: Buffer.from('302e020100300506032b657004220420' + seed, 'hex'), format: 'der', type: 'pkcs8',
})]));
function fact(version, roundId = x, author = A, lane = 'claim') {
  const peer = author === A ? B : A;
  const close = lane === 'close';
  const record = { author, version, kind: close ? 'coda/friend-close' : 'coda/friend-claim', id: close ? peer + '/' + roundId : peer,
    body: close || !roundId ? { roundId } : { roundId, role: author === A ? 'init' : 'accept' } };
  return { lane, record: { ...record, sig: sign(null, signingBytes(record), keys.get(author)).toString('hex') } };
}

const error = (code, message, options) => Object.assign(new Error(message), { code, ...options });
function kernel() {
  const seen = new Map(), calls = [], records = [];
  let seq, pending, part, ready = false, revoked = false;
  return {
    calls, records,
    canOpen: () => ready && !revoked && foldFriendPair(records, A, B).state === 'active',
    async call(target, op, input, { id }) {
      assert.deepEqual(target, { kind: 'coda/accord@1', id: 'local' });
      assert.equal(op, 'commit-friend-facts');
      assert.ok(inputOk(input), ajv.errorsText(inputOk.errors));
      calls.push(input);
      const { tx, phase, items, last } = input;
      assert.equal(id, [input.epoch, tx, phase, input.part ?? 0].join('/'));
      if (seen.has(id)) {
        const previous = seen.get(id);
        assert.deepEqual(input, previous.input);
        return previous.result;
      }
      if (phase === 'begin') {
        assert.equal(input.seq, seq + 1);
        assert.equal(pending, undefined);
        pending = tx;
        ready = false;
      } else {
        if (phase === 'recover') {
          if (input.part === 0) { records.length = 0; part = 0; seq = input.seq; }
          assert.equal(input.part, part++);
        } else {
          assert.equal(tx, pending);
          assert.equal(input.seq, ++seq);
          pending = undefined;
        }
        for (const { lane, record } of items) {
          assert.equal(checkFriendRecord(record), null);
          if (lane === 'reserve') continue;
          const before = foldFriendPair(records, A, B);
          records.push(record);
          if (phase === 'apply' && before.state === 'active' && foldFriendPair(records, A, B).roundId !== before.roundId) revoked = true;
        }
        ready = phase === 'apply' || last;
      }
      const result = { tx, seq: input.seq, state: ready ? 'ready' : 'blocked' };
      assert.ok(resultOk(result), ajv.errorsText(resultOk.errors));
      seen.set(id, { input, result });
      return result;
    },
  };
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'graph-commit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const core = kernel();
  async function start(call = core.call, root = A) {
    let service;
    const handlers = new Map();
    const sync = createGraphSync({
      error, call, handle: (_, op, fn) => { handlers.set(op, fn); }, serve: (_, fn) => { service = fn; },
      serveTunnel() {}, watch() {}, put() {},
    }, { dir, debounceMs: 3600000 });
    t.after(() => sync.stop());
    const bind = root => sync.onAccord({ entry: { spec: { author: root }, status: { certificate: { root } } } });
    bind(root);
    await sync.start();
    return {
      sync, bind,
      replica: items => handlers.get('push')({ peer: null, items }, { caller: { plugin: 'friends' } }),
      owner: async items => (await service(new Request('http://local/v1', { method: 'POST',
        body: JSON.stringify({ v: 1, id: 'req', op: 'push', input: { peer: null, items } }) }),
      { caller: { principal: { owner: true, subject: root } } })).json(),
    };
  }
  return { core, start, path: join(dir, FRIEND_FACTS_DB) };
}

test('v1 库原地升级，启动按实际 Head 分页，末页 ACK 前不 ready', async t => {
  const { core, start, path } = setup(t);
  const store = openFriendFactsStore(path, { servedRoots: [A] });
  const items = Array.from({ length: 32 }, (_, i) => fact(i, i.toString(16).padStart(32, '0')));
  store.push({ servedRoot: A, items, source: 'author' });
  const epoch = store.epoch;
  store.close();
  const db = new DatabaseSync(path);
  db.exec("DELETE FROM meta WHERE key='seq'");
  db.close();
  const { sync } = await start();
  await sync.settled();
  assert.equal(sync.graphReady(), true);
  assert.deepEqual(core.calls.map(p => [p.epoch, p.seq, p.phase, p.part, p.last, p.items.length]),
    [[epoch, 0, 'recover', 0, false, 32], [epoch, 0, 'recover', 1, true, 1]]);
  assert.equal(core.calls[0].tx, core.calls[1].tx);
  assert.deepEqual(core.calls.flatMap(p => p.items), [items.at(-1), ...items.map(({ record }) => ({ lane: 'reserve', record }))]);
});

test('同批跳轮再转回永久撤权，等待 apply 才回本人，副本写串行，拒收和已知不触发 begin', async t => {
  const { core, start } = setup(t);
  const entered = Promise.withResolvers(), ack = Promise.withResolvers();
  const { replica, owner, sync } = await start(async (...args) => {
    if (args[2].phase === 'apply' && args[2].seq === 2) { entered.resolve(); await ack.promise; }
    return core.call(...args);
  });
  await replica([fact(1), fact(1, x, B)]);
  assert.ok(core.canOpen());
  const change = [fact(2, y), fact(3), fact(2, y)];
  let answered = false;
  const response = owner(change).then(r => { answered = true; return r; });
  await entered.promise;
  const next = replica([fact(4, null)]);
  assert.equal(answered, false);
  assert.equal(sync.graphReady(), false);
  assert.equal(core.canOpen(), false);
  assert.deepEqual(core.calls.at(-1).peerKeys, [B]);
  ack.resolve();
  assert.deepEqual((await response).result.results, ['stored', 'stored', 'known']);
  assert.deepEqual(core.calls[4].items, change.slice(0, 2));
  assert.equal(core.canOpen(), false);
  await next;
  const bad = fact(5);
  bad.record.sig = '0'.repeat(128);
  assert.deepEqual((await owner([fact(4, null), bad, fact(5, x, B)])).result.results, ['known', 'bad_signature', 'out_of_scope']);
  assert.deepEqual(core.calls.map(p => p.phase), ['recover', 'begin', 'apply', 'begin', 'apply', 'begin', 'apply']);
});

test('begin 的 peerKeys 按 ASCII 去重升序，apply 保留事实顺序', async t => {
  const { core, start } = setup(t);
  const { replica } = await start();
  const items = [fact(1, x, C), fact(1, x, B), fact(2, y, C)];
  await replica(items);
  assert.deepEqual(core.calls[1].peerKeys, [B, C]);
  assert.deepEqual(core.calls[2].items, items);
});

test('存量非规范 pending begin 换 tx 后交空批再全扫', async t => {
  const { core, start, path } = setup(t);
  (await start()).sync.stop();
  const store = openFriendFactsStore(path, { servedRoots: [A] });
  const { begin } = store.prepare({ servedRoot: A, items: [fact(1, x, C), fact(1, x, B)], source: 'replica' });
  store.close();
  const db = new DatabaseSync(path);
  db.prepare("UPDATE meta SET value = ? WHERE key = 'pending'").run(JSON.stringify({ ...begin, peerKeys: [C, B, C] }));
  db.close();
  const { sync } = await start();
  await sync.settled();
  assert.equal(sync.graphReady(), true);
  const [, replay, apply, recover] = core.calls;
  assert.notEqual(replay.tx, begin.tx);
  assert.deepEqual(replay, { ...begin, tx: replay.tx, peerKeys: [B, C] });
  assert.equal(apply.tx, replay.tx);
  assert.deepEqual(apply.items, []);
  assert.equal(recover.phase, 'recover');
  assert.equal(recover.seq, 1);
});

for (const code of ['invalid_input', 'idempotency_conflict']) test('begin 被永久拒绝后全扫再开新批，不消耗序号 / ' + code, async t => {
  const { core, start } = setup(t);
  let rejected;
  const { replica, sync } = await start(async (...args) => {
    const input = args[2];
    if (input.phase === 'begin') {
      rejected ??= input.tx;
      if (input.tx === rejected) throw error(code, '拒绝本批', { effects: 'none' });
    }
    return core.call(...args);
  });
  await assert.rejects(replica([fact(1)]), { code, effects: 'none' });
  assert.equal(sync.graphReady(), false);
  assert.deepEqual((await replica([fact(2)])).results, ['stored']);
  assert.deepEqual(core.calls.map(p => [p.phase, p.seq]), [['recover', 0], ['recover', 0], ['begin', 1], ['apply', 1]]);
  assert.deepEqual(core.records, [fact(2).record]);
  assert.equal(sync.graphReady(), true);
});

for (const point of ['begin', 'SQLite', 'ACK']) test('退出后重开原库，原 tx 恢复一次再全扫 / ' + point, async t => {
  const { core, start } = setup(t);
  const barrier = Promise.withResolvers(), release = Promise.withResolvers();
  const first = await start(async (...args) => {
    if (args[2].phase !== (point === 'begin' ? 'begin' : 'apply')) return core.call(...args);
    const result = point === 'SQLite' ? null : await core.call(...args);
    barrier.resolve(args[2]);
    await release.promise;
    return result;
  });
  const pushing = first.owner([fact(1)]);
  const held = await barrier.promise;
  first.sync.stop();
  release.resolve();
  assert.equal((await pushing).ok, false);
  const second = await start();
  await second.sync.settled();
  assert.equal(second.sync.graphReady(), true);
  const applied = core.calls.filter(p => p.phase === 'apply');
  assert.equal(applied.length, point === 'ACK' ? 2 : 1);
  assert.equal(applied[0].tx, held.tx);
  assert.deepEqual(applied[0].items, point === 'begin' ? [] : [fact(1)]);
  assert.equal(core.calls.at(-1).phase, 'recover');
  assert.equal(core.calls.at(-1).seq, 1);
  assert.deepEqual(core.records, point === 'begin' ? [] : [fact(1).record]);
  assert.deepEqual((await second.owner([fact(1)])).result.results, [point === 'begin' ? 'stored' : 'known']);
});

test('apply 失败不答成功，下次即使只推已知项也须先重放原批', async t => {
  const { core, start } = setup(t);
  let failed;
  const { owner, sync } = await start(async (...args) => {
    if (!failed && args[2].phase === 'apply') {
      failed = args[2];
      throw error('unsupported', '已接过 begin，不能降级', { effects: 'none' });
    }
    return core.call(...args);
  });
  assert.deepEqual((await owner([fact(1), fact(2, y), fact(3)])).error, { code: 'unavailable', effects: 'unknown' });
  assert.equal(sync.graphReady(), false);
  assert.deepEqual((await owner([fact(3)])).result.results, ['known']);
  assert.deepEqual(core.calls[2], failed);
  assert.equal(sync.graphReady(), true);
});

for (const fault of ['seq', 'tx', 'state']) test('拒绝不匹配的 begin 确认 / ' + fault, async t => {
  const { core, start } = setup(t);
  let bad = true;
  const { sync, owner } = await start(async (...args) => {
    const result = await core.call(...args);
    if (!bad || args[2].phase !== 'begin') return result;
    const altered = { ...result, [fault]: { seq: 0, tx: core.calls[0].tx, state: 'ready' }[fault] };
    assert.ok(resultOk(altered));
    return altered;
  });
  assert.equal((await owner([fact(1)])).ok, false);
  assert.equal(sync.graphReady(), false);
  bad = false;
  assert.deepEqual((await owner([fact(1)])).result.results, ['stored']);
  assert.deepEqual(core.calls[3].items, []);
  assert.equal(core.calls[5].seq, 2);
});

test('换根使迟到的 ACK 和排队中的写失效，不向新根重放', async t => {
  const { core, start } = setup(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { sync, bind, replica } = await start(async (...args) => {
    const result = await core.call(...args);
    if (args[2].phase === 'apply') { entered.resolve(); await release.promise; }
    return result;
  });
  const old = replica([fact(1)]);
  await entered.promise;
  const queued = replica([fact(2)]);
  bind(C);
  assert.equal(sync.graphReady(), false);
  release.resolve();
  await Promise.all([assert.rejects(old), assert.rejects(queued)]);
  await sync.settled();
  assert.deepEqual(core.calls.map(p => p.ownerRoot), [A, A, A, C]);
  assert.deepEqual(core.calls.at(-1).items, []);
  assert.equal(sync.graphReady(), true);
});

test('启动未 ready 禁止交接新批，拒权不降级，无根不交接', async t => {
  const { start, core } = setup(t);
  const { sync, owner, bind } = await start(async () => { throw error('forbidden', '未获准'); });
  assert.equal(sync.graphReady(), false);
  assert.equal((await owner([fact(1)])).ok, false);
  bind(null);
  assert.equal(sync.graphReady(), false);
  assert.equal((await owner([fact(1)])).ok, false);
  assert.equal(core.canOpen(), false);
});

test('旧宿主没有操作时仍可同步，升级全扫后才可使用工作台', async t => {
  const { start, core } = setup(t);
  const old = await start(async () => { throw error('not_found', '旧宿主没有这项操作'); });
  assert.deepEqual((await old.owner([fact(1)])).result.results, ['stored']);
  assert.deepEqual((await old.replica([fact(1, x, B)])).results, ['stored']);
  assert.equal(old.sync.graphReady(), false);
  assert.equal(core.canOpen(), false);
  old.sync.stop();
  const { sync, replica } = await start();
  await sync.settled();
  assert.equal(sync.graphReady(), true);
  assert.equal(core.canOpen(), true);
  await replica([fact(2, x, B, 'close'), fact(3, x, B)]);
  assert.equal(core.canOpen(), false);
});

test('首轮交接不阻塞启动，超时后保持未就绪，重放同一页成功才 ready', async t => {
  const { start, core } = setup(t);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let first;
  const { sync } = await start(async (...args) => {
    if (!first) {
      first = { input: args[2], timeout: args[3].timeout };
      return new Promise(() => {});
    }
    return core.call(...args);
  });
  assert.equal(first.timeout, 15_000);
  assert.equal(sync.graphReady(), false);
  t.mock.timers.tick(15_000);
  await sync.settled();
  assert.equal(sync.graphReady(), false);
  t.mock.timers.tick(10 * 60_000);
  await sync.settled();
  assert.deepEqual(core.calls, [first.input]);
  assert.equal(sync.graphReady(), true);
});

test('宿主先报 begin 超时也按结果未知处理，保留原批等待恢复', async t => {
  const { start, core } = setup(t);
  let timedOut;
  const { sync, owner } = await start(async (...args) => {
    if (!timedOut && args[2].phase === 'begin') {
      timedOut = args[2];
      throw error('timeout', '交接超时', { effects: 'none' });
    }
    return core.call(...args);
  });
  assert.deepEqual((await owner([fact(1)])).error, { code: 'unavailable', effects: 'unknown' });
  assert.equal(sync.graphReady(), false);
  assert.deepEqual((await owner([fact(1)])).result.results, ['stored']);
  assert.deepEqual(core.calls[1], timedOut);
  assert.equal(sync.graphReady(), true);
});

test('全扫末页没有 ready 时不接新写，按相同 tx 和 part 重试', async t => {
  const { start, core } = setup(t);
  let retry = false;
  const { sync, owner } = await start(async (...args) => {
    const result = await core.call(...args);
    return retry ? result : { ...result, state: 'blocked' };
  });
  assert.equal(sync.graphReady(), false);
  assert.equal((await owner([fact(1)])).ok, false);
  assert.deepEqual(core.calls, [core.calls[0], core.calls[0]]);
  retry = true;
  assert.deepEqual((await owner([fact(1)])).result.results, ['stored']);
  assert.deepEqual(core.calls[2], core.calls[0]);
  assert.equal(sync.graphReady(), true);
});

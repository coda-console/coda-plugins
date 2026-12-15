import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import Ajv from 'ajv/dist/2020.js';
import schema from '@coda-console/protocol/schemas/accord/friend-graph-v1.json' with { type: 'json' };
import vectors from './fixtures/friend-graph-v1.json' with { type: 'json' };
import { checkFriendRecord, foldFriendPair, signingBytes } from '../../../plugins/friends/lib/friend-graph.mjs';
import { openFriendFactsStore, FRIEND_FACTS_DB } from '../../../plugins/friends/lib/friend-facts-store.mjs';
import { GRAPH_SYNC, TUNNEL_CONTEXT, createGraphSync } from '../../../plugins/friends/lib/graph-sync.mjs';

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
  async function start(call = core.call, root = A, query) {
    let service, tunnel, watcher;
    const handlers = new Map();
    const sync = createGraphSync({
      error, call, query, handle: (_, op, fn) => { handlers.set(op, fn); }, serve: (_, fn) => { service = fn; },
      serveTunnel: ({ endpoints }) => { tunnel = endpoints['graph-sync']; }, watch: (_, fn) => { watcher = fn; }, put() {},
    }, { dir, debounceMs: 3600000 });
    t.after(() => sync.stop());
    const bind = (root, friends) => sync.onAccord({ entry: { spec: { author: root }, status: { certificate: { root }, friends } } });
    bind(root);
    await sync.start();
    return {
      sync, bind, replicaEntry: entry => watcher({ type: 'ADDED', id: entry.id, entry }),
      // 好友隧道上的一问一答：返回应答帧。
      async tunnelAsk(peer, op, input) {
        assert.equal(await tunnel.authorize({ ...peer, context: TUNNEL_CONTEXT }), true);
        const [client, server] = duplexPair(), chunks = [];
        tunnel.handle(peer, server, { signal: new AbortController().signal });
        client.write(JSON.stringify({ v: 1, id: 'req', op, input }) + '\n');
        client.end();
        for await (const chunk of client) chunks.push(chunk);
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      },
      heads: async () => (await (await service(new Request('http://local/v1', { method: 'POST',
        body: JSON.stringify({ v: 1, id: 'req', op: 'scan', input: { peer: null, cursor: null, limit: 32 } }) }),
      { caller: { principal: { owner: true, subject: root } } })).json()).result.heads,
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

// 好友隧道 push 与同空间副本拉回也走同一个写口：宿主 commit-friend-facts 生效时，begin、apply 完成后才答复、才继续。
const M = 'ed25519:' + 'b'.repeat(64);
const friend = { mode: 'node', bound: true, certified: true, author: B, machine: M, node: 'n1' };
const tunnelPeer = { author: B, machine: M };

function logged(core, log, onApply) {
  return async (...args) => {
    const { phase } = args[2];
    if (phase === 'begin' && args[2].peerKeys) log.push('begin');
    if (phase === 'apply') await onApply?.();
    const result = await core.call(...args);
    if (phase === 'apply') log.push('apply');
    return result;
  };
}

test('好友隧道 push 先完成 begin、apply 才答复，并在事实库落下', async t => {
  const { core, start } = setup(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), log = [];
  const { bind, tunnelAsk } = await start(logged(core, log, async () => { entered.resolve(); await release.promise; }));
  bind(A, [friend]);
  let answered = false;
  const reply = tunnelAsk(tunnelPeer, 'push', { peer: A, items: [fact(1, x, B)] }).then(r => { answered = true; return r; });
  await Promise.race([entered.promise, reply]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(log, ['begin']);
  assert.equal(answered, false);
  release.resolve();
  assert.deepEqual((await reply).result, { results: ['stored'] });
  assert.deepEqual(log, ['begin', 'apply']);
  assert.deepEqual(core.calls.filter(call => call.phase === 'apply').flatMap(call => call.items), [fact(1, x, B)]);
});

test('好友隧道 push 的 begin 被内核拒绝时不推进水位，不答成功，也不落库', async t => {
  const { core, start } = setup(t);
  const log = [];
  let refuse = true;
  const { bind, tunnelAsk, heads } = await start(async (...args) => {
    if (refuse && args[2].phase === 'begin') { log.push('begin'); throw error('invalid_input', '拒绝', { effects: 'none' }); }
    return core.call(...args);
  });
  bind(A, [friend]);
  const rejected = await tunnelAsk(tunnelPeer, 'push', { peer: A, items: [fact(1, x, B)] });
  assert.deepEqual(rejected, { v: 1, id: 'req', ok: false, error: { code: 'invalid_input', effects: 'none' } });
  assert.deepEqual(log, ['begin']);
  assert.deepEqual(core.calls.filter(call => call.phase === 'apply'), []);
  assert.deepEqual(await heads(), []);
  refuse = false;
  assert.deepEqual((await tunnelAsk(tunnelPeer, 'push', { peer: A, items: [fact(1, x, B)] })).result, { results: ['stored'] });
  assert.equal(core.calls.at(-1).seq, 1);
});

test('好友隧道 push 的 apply 失败不答成功', async t => {
  const { core, start } = setup(t);
  const { bind, tunnelAsk } = await start(async (...args) => {
    if (args[2].phase === 'apply') throw error('unavailable', '确认丢失', { effects: 'unknown' });
    return core.call(...args);
  });
  bind(A, [friend]);
  const reply = await tunnelAsk(tunnelPeer, 'push', { peer: A, items: [fact(1, x, B)] });
  assert.deepEqual(reply, { v: 1, id: 'req', ok: false, error: { code: 'unavailable', effects: 'unknown' } });
});

// 副本是另一台同空间的 friends：scan、fetch 读它自己的事实库，push 也落进去。
function replicaPeer(t) {
  const dir = mkdtempSync(join(tmpdir(), 'graph-commit-replica-'));
  const remote = openFriendFactsStore(join(dir, FRIEND_FACTS_DB), { servedRoots: [A] });
  t.after(() => { remote.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.deepEqual(remote.push({ servedRoot: A, source: 'replica', items: [fact(1, x, B)] }).results, ['stored']);
  const pushes = [];
  return {
    remote, pushes,
    query: (target, op, { peer, cursor, limit, epoch, heads }) => {
      assert.deepEqual(target, { kind: GRAPH_SYNC, id: 'r1' });
      return op === 'scan' ? remote.scan({ servedRoot: A, peer, cursor, limit }) : remote.fetch({ servedRoot: A, peer, epoch, heads });
    },
    push(target, op, { peer, items }) {
      assert.deepEqual(target, { kind: GRAPH_SYNC, id: 'r1' });
      pushes.push(items);
      return remote.push({ servedRoot: A, peer, source: 'replica', items });
    },
  };
}
const replicaEntry = { id: 'r1', plugin: 'friends', spec: { wire: 1, author: A } };

test('同空间副本拉回的事实先完成 begin、apply，才继续向副本推本机事实', async t => {
  const { core, start } = setup(t);
  const peer = replicaPeer(t), entered = Promise.withResolvers(), release = Promise.withResolvers(), log = [];
  let armed = false;
  const hostCall = logged(core, log, async () => { if (armed) { entered.resolve(); await release.promise; } });
  const { replica, replicaEntry: join, sync } = await start((target, ...args) => target.kind === GRAPH_SYNC ? peer.push(target, ...args) : hostCall(target, ...args), A, peer.query);
  // 本机已有的 A 声明，副本没有；副本有的 B 声明，本机没有。
  assert.deepEqual((await replica([fact(1)])).results, ['stored']);
  log.length = 0;
  armed = true;
  join(replicaEntry);
  const done = sync.sync();
  await Promise.race([entered.promise, done]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(log, ['begin']);
  assert.deepEqual(peer.pushes, []);
  release.resolve();
  await done;
  assert.deepEqual(log, ['begin', 'apply']);
  assert.deepEqual(peer.pushes.flat().map(({ lane, record }) => [lane, record.author]), [['claim', A], ['reserve', A]]);
  assert.deepEqual(core.calls.filter(call => call.phase === 'apply').at(-1).items, [fact(1, x, B)]);
});

test('同空间副本拉回的 begin 被内核拒绝时，不落库、不继续推，不推进水位', async t => {
  const { core, start } = setup(t);
  const peer = replicaPeer(t), rejected = [];
  let refuse = false;
  const { replica, replicaEntry: join, sync, heads } = await start((target, ...args) => {
    if (target.kind === GRAPH_SYNC) return peer.push(target, ...args);
    if (refuse && args[1].phase === 'begin') { rejected.push(args[1]); throw error('invalid_input', '拒绝', { effects: 'none' }); }
    return core.call(target, ...args);
  }, A, peer.query);
  await replica([fact(1)]);
  const before = core.calls.length;
  refuse = true;
  join(replicaEntry);
  await sync.sync();
  // 被拒的 begin 确实发出过；被拒期间内核没有收到 apply，只剩恢复用的全扫。
  assert.ok(rejected.length >= 1);
  assert.ok(core.calls.slice(before).every(call => call.phase === 'recover'));
  assert.equal(core.calls.slice(before).some(call => call.phase === 'apply'), false);
  assert.deepEqual(peer.pushes, []);
  assert.deepEqual((await heads()).map(head => head.author), [A, A]);
  refuse = false;
  await sync.sync();
  assert.equal(core.calls.at(-1).phase, 'apply');
  assert.equal(core.calls.at(-1).seq, 2);
  assert.deepEqual((await heads()).map(head => head.author), [B, A, B, A]);
});

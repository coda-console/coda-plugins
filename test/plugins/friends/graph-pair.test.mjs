import assert from 'node:assert/strict';
import { createPrivateKey, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Ajv from 'ajv/dist/2020.js';
import schema from '@coda-console/protocol/schemas/accord/friend-graph-v1.json' with { type: 'json' };
import vectors from './fixtures/friend-graph-v1.json' with { type: 'json' };
import { signingBytes } from '../../../plugins/friends/lib/friend-graph.mjs';
import { FRIEND_FACTS_DB, openFriendFactsStore } from '../../../plugins/friends/lib/friend-facts-store.mjs';
import { createGraphSync } from '../../../plugins/friends/lib/graph-sync.mjs';

const ajv = new Ajv().addSchema(schema);
const { A, B, C } = vectors.authors, { x, y } = vectors.rounds;
const keys = new Map(Object.entries(vectors.seeds).map(([name, seed]) => [vectors.authors[name], createPrivateKey({
  key: Buffer.from('302e020100300506032b657004220420' + seed, 'hex'), format: 'der', type: 'pkcs8',
})]));
function fact(author, peer, role, version = 1, roundId = x) {
  const close = role === 'close';
  const record = { author, version, kind: close ? 'coda/friend-close' : 'coda/friend-claim', id: close ? peer + '/' + roundId : peer,
    body: close || !roundId ? { roundId } : { roundId, role } };
  return { lane: close ? 'close' : 'claim', record: { ...record, sig: sign(null, signingBytes(record), keys.get(author)).toString('hex') } };
}
const init = fact(A, B, 'init'), accept = fact(B, A, 'accept'), close = fact(B, A, 'close');
const hosted = (subject = B, clientNode = 'n') => ({
  local: true, control: 'https://control.example', clientNode, roundId: x, principal: { subject, hosted: true, owner: false },
});
const page = { cursor: null, limit: 32 };
const error = (code, message, options) => Object.assign(new Error(message), { code, ...options });

async function setup(t, seed = [init], onCommit) {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const dir = mkdtempSync(join(tmpdir(), 'graph-pair-'));
  const store = openFriendFactsStore(join(dir, FRIEND_FACTS_DB), { servedRoots: [A] });
  for (let i = 0; i < seed.length; i += 32) {
    const { results } = store.push({ servedRoot: A, source: 'replica', items: seed.slice(i, i + 32) });
    assert.ok(results.every(result => result === 'stored'));
  }
  let service, replica;
  const applied = [];
  const sync = createGraphSync({
    error, handle(_, op, fn) { if (op === 'push') replica = items => fn({ peer: null, items }, { caller: { plugin: 'friends' } }); },
    serve(_, fn) { service = fn; }, serveTunnel() {}, watch() {}, put() {},
    async call(_, op, input) {
      assert.equal(op, 'commit-friend-facts');
      await onCommit?.(input);
      if (input.phase === 'apply') applied.push(...input.items);
      return { tx: input.tx, seq: input.seq, state: input.phase === 'begin' || input.last === false ? 'blocked' : 'ready' };
    },
  }, { dir });
  t.after(() => { sync.stop(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const bind = root => sync.onAccord({ entry: { spec: { author: root }, status: { certificate: { root } } } });
  bind(A);
  await sync.start();
  await sync.settled();
  async function call(op, fields, caller = hosted(), path = '/pair') {
    const input = { expectedRoot: A, peer: B, ...fields };
    const response = await service(new Request('http://local' + path, { method: 'POST', body: JSON.stringify({ v: 1, id: 'req', op, input }) }), { caller });
    const reply = await response.json();
    assert.equal(reply.id, 'req');
    assert.equal(response.status, reply.error?.code === 'rate_limited' ? 429 : 200);
    if (reply.error?.code === 'rate_limited') assert.equal(reply.error.effects, 'none');
    return reply;
  }
  return { call, bind, replica, applied, store, settled: sync.settled, scan: caller => call('scan', page, caller), push: (items, caller) => call('push', { items }, caller) };
}

test('纯端从本轮 init 到接受、查回、关轮，只能同步本对，关闭后只能查回同轮墓碑', async t => {
  const { call, scan, push, applied, store } = await setup(t, [init, fact(A, C, 'init')]);
  async function valid(op, fields) {
    const check = ajv.getSchema(schema.$id + '#/$defs/Hosted' + op + 'Input');
    assert.ok(check({ expectedRoot: A, peer: B, ...fields }), ajv.errorsText(check.errors));
    const reply = await call(op.toLowerCase(), fields);
    assert.ok(reply.ok);
    return reply.result;
  }
  const { heads, epoch } = await valid('Scan', page);
  assert.deepEqual(heads.map(h => [h.author, h.lane]), [[A, 'claim'], [A, 'reserve']]);
  assert.deepEqual((await valid('Fetch', { heads, epoch })).items, [init, { ...init, lane: 'reserve' }]);
  assert.deepEqual((await valid('Push', { items: [accept] })).results, ['stored']);
  assert.equal(store.foldPair(A, B).state, 'active');
  assert.equal((await scan()).result.heads.length, 4);
  assert.deepEqual((await push([close])).result.results, ['stored']);
  assert.deepEqual((await push([close])).result.results, ['known']);
  assert.deepEqual(applied, [accept, close]);
  assert.deepEqual(store.foldPair(A, B), { state: 'none', closed: [x] });
  const after = (await scan()).result.heads;
  assert.deepEqual(after.map(h => h.lane), ['close']);
  assert.deepEqual((await valid('Fetch', { heads: after, epoch })).items, [close]);
  assert.equal((await call('fetch', { heads, epoch })).error.code, 'forbidden');
  assert.deepEqual((await push([fact(B, A, 'accept', 5)])).result.results, ['out_of_scope']);
});

test('寄宿只能来自宿主内部分发，拒普通好友、机主、副本、冒名、跨根、全图与 legacy', async t => {
  const { call, scan, store } = await setup(t, [init, fact(A, C, 'init')]);
  for (const overrides of [{ principal: undefined }, { principal: { subject: B, owner: false } }, { principal: { subject: A, owner: true } },
    { principal: hosted(C).principal }, { plugin: 'friends' }, { source: 'replica' }, { friend: {} }, { local: false }, { role: 'backend' }, { control: undefined },
    { clientNode: undefined }, { roundId: y }]) {
    assert.equal((await scan({ ...hosted(), ...overrides })).error.code, 'forbidden');
  }
  for (const fields of [{ expectedRoot: C }, { peer: null }, { peer: C }]) assert.equal((await call('scan', { ...page, ...fields })).error.code, 'forbidden');
  assert.equal((await call('legacy-candidates', { after: null, limit: 1 })).error.code, 'forbidden');
  assert.equal((await call('scan', { ...page, principal: hosted().principal })).error.code, 'invalid_input');
  assert.equal((await call('push', { items: [accept], source: 'replica' })).error.code, 'invalid_input');
  assert.equal((await call('scan', page, hosted(), '/v1')).error.code, 'forbidden');
  const { heads, epoch } = store.scan({ servedRoot: A, peer: C, ...page });
  assert.equal((await call('fetch', { heads, epoch })).error.code, 'forbidden');
  assert.equal((await call('scan', { ...page, cursor: '?' })).error.code, 'invalid_input');
});

test('没有机主邀请、只有预留或对方单向发起均不能进，已有反向互认可以进', async t => {
  const { scan, push, replica, bind } = await setup(t, []);
  assert.equal((await push([accept])).error.code, 'forbidden');
  await replica([{ ...init, lane: 'reserve' }, fact(B, A, 'init')]);
  assert.equal((await scan()).error.code, 'forbidden');
  await replica([fact(A, B, 'accept')]);
  assert.ok((await scan()).ok);
  bind(null);
  assert.equal((await scan()).error.code, 'unavailable');
});

test('逐项拒越权、错轮、同角色、代签、坏签名、首推超额，旧版不新增预留，允许撤回', async t => {
  const { push, store, applied } = await setup(t);
  const forged = { ...accept, record: { ...accept.record, version: 7 } };
  const cert = { ...accept, record: { ...accept.record, cert: {} } };
  const reply = await push([init, fact(C, A, 'accept'), fact(B, C, 'accept'), fact(B, A, 'accept', 2, y), fact(B, A, 'init'),
    fact(B, A, 'close', 1, y), { ...accept, lane: 'reserve' }, cert, forged, accept, accept, fact(B, A, 'accept', 2)]);
  assert.deepEqual(reply.result.results, [...Array(6).fill('out_of_scope'), 'bad_record', 'cert_forbidden', 'bad_signature', 'stored', 'known', 'quota']);
  assert.deepEqual(applied, [accept]);
  assert.equal(store.used(B), 2);
  assert.deepEqual((await push([fact(B, A, 'accept', 3, null), accept])).result.results, ['stored', 'known']);
  assert.equal(store.foldPair(A, B).state, 'pending');
});

test('交接失败后只靠 /pair 扫描触发恢复，本次不等恢复，下一次可用', async t => {
  const release = Promise.withResolvers();
  let attempts = 0;
  const { scan, settled } = await setup(t, [init], async () => {
    if (++attempts === 1) throw error('unavailable', '确认丢失', { effects: 'unknown' });
    await release.promise;
  });
  assert.equal((await scan()).error.code, 'unavailable');
  assert.equal(attempts, 2);
  release.resolve();
  await settled();
  assert.ok((await scan()).ok);
});

test('并发 /pair 只触发一轮恢复，恢复失败后限流请求不重试', async t => {
  const release = Promise.withResolvers();
  let attempts = 0;
  const { scan, settled } = await setup(t, [init], async () => {
    if (++attempts > 1) await release.promise;
    throw error('unavailable', '确认丢失', { effects: 'unknown' });
  });
  const replies = await Promise.all(Array.from({ length: 7 }, () => scan()));
  for (const reply of replies) assert.equal(reply.error.code, 'unavailable');
  assert.equal((await scan()).error.code, 'unavailable');
  release.resolve();
  await settled();
  assert.equal(attempts, 2);
  assert.equal((await scan()).error.code, 'rate_limited');
  await settled();
  assert.equal(attempts, 2);
});

test('begin 在途换根再切回，旧任期不能落库', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { push, bind, store } = await setup(t, [init], async ({ phase }) => {
    if (phase === 'begin') { entered.resolve(); await release.promise; }
  });
  const writing = push([accept]);
  await entered.promise;
  bind(C);
  bind(A);
  release.resolve();
  assert.equal((await writing).error.code, 'unavailable');
  assert.equal(store.used(B), 0);
});

test('来源按 control 和节点合桶，作者跨节点合桶，拒绝不扣其他桶，按秒补充', async t => {
  const { call, scan, push, store } = await setup(t, [init, fact(A, C, 'init')]);
  for (let i = 0; i < 8; i++) assert.ok((await scan()).ok);
  assert.equal((await push([accept], hosted(B, 'other'))).error.code, 'rate_limited');
  assert.equal(store.used(B), 0);
  assert.equal((await call('scan', { ...page, peer: C }, hosted(C))).error.code, 'rate_limited');
  assert.ok((await call('scan', { ...page, peer: C }, { ...hosted(C), control: 'https://other.example' })).ok);
  t.mock.timers.tick(999);
  assert.equal((await scan()).error.code, 'rate_limited');
  t.mock.timers.tick(1);
  assert.ok((await scan()).ok);
});

test('整机突发 64，三桶耗尽仍能关轮、查重，独立优先窗口每对每分钟 8 次', async t => {
  const peers = Array.from({ length: 8 }, (_, i) => 'ed25519:' + String(i).repeat(64));
  const { call, push, applied } = await setup(t, [init, accept, ...peers.map(peer => fact(A, peer, 'init'))]);
  for (const peer of [B, ...peers.slice(0, 7)]) {
    for (let i = 0; i < 8; i++) assert.ok((await call('scan', { ...page, peer }, hosted(peer, peer))).ok);
  }
  const peer = peers.at(-1);
  assert.equal((await call('scan', { ...page, peer }, hosted(peer, peer))).error.code, 'rate_limited');
  assert.equal((await push([accept, close], hosted(B, B))).error.code, 'rate_limited');
  for (let i = 0; i < 8; i++) assert.deepEqual((await push([close], hosted(B, B))).result.results, [i ? 'known' : 'stored']);
  assert.equal((await push([close])).error.code, 'rate_limited');
  t.mock.timers.tick(60_000);
  assert.deepEqual((await push([close])).result.results, ['known']);
  assert.deepEqual(applied, [close]);
});

test('作者净增 1024 槽边界，关闭永久保留且不占新 claim 预算', async t => {
  const reserves = Array.from({ length: 1023 }, (_, i) =>
    ({ ...fact(B, A, 'accept', 1, i.toString(16).padStart(32, '0')), lane: 'reserve' }));
  const { push, replica, store } = await setup(t, [init, ...reserves]);
  assert.deepEqual((await push([accept])).result.results, ['quota']);
  assert.deepEqual((await push([close])).result.results, ['stored']);
  await replica([fact(B, A, 'close', 1, reserves[0].record.body.roundId), fact(A, B, 'init', 2, y)]);
  assert.deepEqual((await push([fact(B, A, 'accept', 2, y)], { ...hosted(), roundId: y })).result.results, ['stored']);
  assert.equal(store.used(B), 1026);
  assert.equal(store.foldPair(A, B).closed.length, 2);
});

test('每来源最多两项在途，交接中途换寄宿身份不能写入', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { push, store } = await setup(t, [init], async ({ phase }) => {
    if (phase === 'begin') { entered.resolve(); await release.promise; }
  });
  const caller = hosted();
  const writes = Promise.all([push([accept], caller), push([accept], caller), push([accept], caller)]);
  await entered.promise;
  caller.principal = hosted(C).principal;
  release.resolve();
  const replies = await writes;
  assert.deepEqual(replies.map(reply => reply.error.code), ['forbidden', 'forbidden', 'rate_limited']);
  assert.equal(store.used(B), 0);
});

test('交接完成后调用方身份再变，已生效的写入不会被报成失败', async t => {
  const caller = hosted();
  const { push, store, applied } = await setup(t, [init], ({ phase }) => {
    if (phase === 'apply') caller.principal = hosted(C).principal;
  });
  assert.deepEqual((await push([accept], caller)).result.results, ['stored']);
  assert.deepEqual(applied, [accept]);
  assert.equal(store.foldPair(A, B).state, 'active');
});

test('旧绑定不能跨轮写，新轮以本机已签邀请为准，较旧确认不补建预留', async t => {
  const { push, scan, replica, store } = await setup(t, [init, fact(B, A, 'accept', 3, null)]);
  assert.deepEqual((await push([accept])).result.results, ['known']);
  assert.equal(store.used(B), 1);
  await replica([fact(A, B, 'init', 2, y)]);
  assert.equal((await scan()).error.code, 'forbidden');
  assert.equal((await push([close])).error.code, 'forbidden');
  assert.deepEqual((await push([fact(B, A, 'accept', 4, y)], { ...hosted(), roundId: y })).result.results, ['stored']);
  assert.equal(store.foldPair(A, B).roundId, y);
});

test('普通同步占满两个在途名额时关轮仍能进，关轮自己也只有两个名额；空批不走关轮', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { push, call } = await setup(t, [init], async ({ phase }) => {
    if (phase === 'begin') { entered.resolve(); await release.promise; }
  });
  entered.promise.then(release.resolve);
  const caller = hosted();
  // 同一刻发出：交接一开始，后到的请求就会被「交接未就绪」挡掉，限流的名额只在这之前占着。
  const replies = await Promise.all([accept, accept, accept, close, close, close].map(one => push([one], caller)));
  assert.deepEqual(replies.map(reply => reply.result?.results[0] ?? reply.error.code),
    ['stored', 'known', 'rate_limited', 'stored', 'known', 'rate_limited']);
  assert.equal((await call('push', { items: [] }, caller)).error.code, 'invalid_input');
});

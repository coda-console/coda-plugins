// 好友模块的收尾（plugins/friends/main.mjs）：启动中途失败、停下、某一步出错、结算还在等 Core 回执时，自建的定时器都停、两个库都关，
// 再激活照常；一次激活的收尾不碰另一次的。清理照宿主的约定由 test/helpers/lifecycle.mjs 执行。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { PACKET_DB, openPacketStore } from '../../../plugins/friends/lib/packet-store.mjs';
import { STOP_WAIT_MS } from '../../../plugins/friends/lib/packet-settlement.mjs';
import { disposals, load } from '../../helpers/lifecycle.mjs';

// 社交网关的 start() 自己吞掉了全部失败，从宿主这一侧造不出它抛错：在 main.mjs 引它的地方包一层，启动完照测试的要求抛。
const gatewayStart = { hook() {} };
globalThis[Symbol.for('friends-test.gateway-start')] = gatewayStart;
const gatewayUrl = new URL('../../../plugins/friends/lib/gateway.mjs', import.meta.url).href;
const wrapped = 'data:text/javascript,' + encodeURIComponent(`import { createGateway as create } from ${JSON.stringify(gatewayUrl)};
  export function createGateway(...args) {
    const gateway = create(...args);
    return { ...gateway, async start() { await gateway.start(); globalThis[Symbol.for('friends-test.gateway-start')].hook(); } };
  }`);
registerHooks({ resolve: (specifier, context, next) =>
  specifier === './lib/gateway.mjs' && context.parentURL?.endsWith('/plugins/friends/main.mjs') ? { url: wrapped, shortCircuit: true } : next(specifier, context) });
const main = await import('../../../plugins/friends/main.mjs');

const SHARE = 'friends/session-share@1', PACKAGED = 'friends/packaged-access@1', USAGE = 'coda/usage@1', GATEWAY = 'coda/agent-runtime-gateway@1';
const key = c => `ed25519:${c.repeat(64)}`;
// 走完眼下排着的异步步骤；不靠定时器，也就不真等。
const ticks = async () => { for (let i = 0; i < 100; i++) await new Promise(resolve => setImmediate(resolve)); };
// 一次激活启动完自建的定时器：好友事实同步、Agent 网关、出借、远程执行的调用方与持有方、借用对照各一个。
const STARTED = 6;
// 启动里有几样是不等的后台启动，中间要读写文件，ticks() 的固定轮数在慢机器上等不到：这类要等到事实成立（10 秒只是失败的上限）。
async function until(met) {
  const deadline = performance.now() + 10_000;
  while (!met() && performance.now() < deadline) await new Promise(resolve => setImmediate(resolve));
}
async function startup(timers, count = STARTED) {
  await until(() => timers.size === count);
  assert.equal(timers.size, count, '启动完的定时器数');
}

function stateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'friends-lifecycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// 还没到点也没撤掉的定时器。
function trackTimers(t) {
  const live = new Set(), { setTimeout: later, clearTimeout: drop, setInterval: every, clearInterval: halt } = globalThis;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => { const timer = later(() => { live.delete(timer); fn(...args); }, ms); live.add(timer); return timer; });
  t.mock.method(globalThis, 'setInterval', (fn, ms) => { const timer = every(fn, ms); live.add(timer); return timer; });
  t.mock.method(globalThis, 'clearTimeout', timer => { live.delete(timer); drop(timer); });
  t.mock.method(globalThis, 'clearInterval', timer => { live.delete(timer); halt(timer); });
  return live;
}
// 开过的库（好友事实库、红包库）的连接。
function trackDatabases(t) {
  const opened = [], { exec } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) { if (sql.includes('journal_mode')) opened.push(this); return exec.call(this, sql); });
  return { opened, open: () => opened.filter(db => db.isOpen).length };
}

// 宿主：`fail` 里的登记或写记录抛错一次，`disposed` 是撤掉的登记，`stuck` 里的撤登记抛错。
function host(dir) {
  const h = { fail: new Set(), stuck: new Set(), disposed: [], listeners: new Set(), confirms: [], pending: [], settlement: false };
  const hit = name => { if (h.fail.delete(name)) throw new Error(`宿主没有收 ${name}`); };
  const handle = name => ({ dispose() { if (h.stuck.has(name)) throw new Error(`${name} 撤不下`); h.disposed.push(name); } });
  const rows = new Map();
  h.coda = {
    plugin: { id: 'friends', path: '/x', state: dir },
    error: (code, message, options) => Object.assign(new Error(message), { code, ...options }),
    async get({ kind }) { return kind === USAGE && h.settlement ? { spec: { capabilities: { grantSettlement: true } }, status: { settlementSeq: 1 } } : null; },
    async list(kind) { return [...rows.values()].filter(row => row.kind === kind); },
    async put({ kind, key }) {
      hit(`put ${kind}`);
      if (h.putting) await h.putting(kind);
      const row = { kind, key, id: randomUUID(), owner: randomUUID(), plugin: 'friends', local: true, spec: {}, status: {} };
      rows.set(`${kind}\0${key}`, row);
      return row;
    },
    async replace() {},
    async delete({ kind, key }) { if (h.deleting) await h.deleting(kind); rows.delete(`${kind}\0${key}`); },
    async query({ kind }, operation) {
      if (kind === USAGE && operation === 'pending-settlements') return { settlements: h.pending, more: false };
      return { records: [], truncated: false };
    },
    call({ kind }, operation, input) {
      assert.deepEqual([kind, operation], [USAGE, 'confirm-settlement']);
      const receipt = Promise.withResolvers();
      h.confirms.push({ input, ...receipt });
      return receipt.promise;
    },
    async watch(kind, notify) {
      const one = { kind, notify };
      h.listeners.add(one);
      for (const row of rows.values()) if (row.kind === kind) notify({ type: 'ADDED', id: row.id, entry: row });
      return { dispose: () => h.listeners.delete(one) };
    },
    handle: (kind, operation) => handle(`${kind}/${operation}`),
    protocols: { register: (kind, name) => handle(`${kind}/${name}`) },
    async stream(kind, name) { hit(`stream ${kind}/${name}`); return handle(`stream ${kind}/${name}`); },
    serve: async name => handle(`service ${name}`),
    serveTunnel: async () => handle('tunnel'),
    self: { handle: name => handle(name) },
    views: { register(_id, provider) { h.view = provider; return { dispose() {} }; } },
  };
  return h;
}

for (const [where, broken] of [
  ['gateway.start()', { arm() { gatewayStart.hook = () => { gatewayStart.hook = () => {}; throw new Error('网关没启动'); }; }, error: /网关没启动/, databases: 1 }],
  [`coda.stream（${SHARE}）`, { arm: h => h.fail.add(`stream ${SHARE}/share`), error: /宿主没有收 stream/, databases: 1 }],
  [`coda.put（${SHARE}）`, { arm: h => h.fail.add(`put ${SHARE}`), error: /宿主没有收 put/, databases: 1 }],
  ['openPacketStore', {
    arm(h, dir) { const db = new DatabaseSync(join(dir, PACKET_DB)); db.exec('PRAGMA user_version = 99'); db.close(); },
    mend: dir => rmSync(join(dir, PACKET_DB)), error: { code: 'corrupt' }, databases: 2 }],
]) {
  test(`启动在 ${where} 处失败：不留定时器，开过的库都关了；再激活能成功，停下后同样干净`, async t => {
    const dir = stateDir(t), h = host(dir), timers = trackTimers(t), databases = trackDatabases(t);
    broken.arm(h, dir);
    await assert.rejects(load(main, h.coda), broken.error);
    await ticks();
    assert.equal(timers.size, 0);
    assert.deepEqual(databases.opened.map(db => db.isOpen), Array(broken.databases).fill(false));
    assert.equal(main.friendRounds(), undefined);

    broken.mend?.(dir);
    const plugin = await load(main, h.coda);
    await startup(timers);
    assert.equal(databases.open(), 2);
    assert.ok(main.friendRounds());
    await plugin.stop();
    await ticks();
    assert.equal(timers.size, 0);
    assert.equal(databases.open(), 0);
    assert.equal(h.listeners.size, 0);
    assert.equal(main.friendRounds(), undefined);
  });
}

test('收尾有一步抛错：记日志，后面的照做，红包库仍关，记录与订阅都撤下', async t => {
  const h = host(stateDir(t)), timers = trackTimers(t), databases = trackDatabases(t), errors = t.mock.method(console, 'error', () => {});
  const plugin = await load(main, h.coda);
  await startup(timers);
  assert.equal((await h.coda.list(PACKAGED)).length, 1);
  // 好友事实同步、Agent 网关与远程执行调用方的 stop() 都会因为这一样登记撤不下而抛错。
  h.stuck = new Set(['service graph-sync', `${GATEWAY}/catalog`, 'remote-exec/machine@1/exec']);
  await plugin.stop().catch(() => {});
  await ticks();
  assert.equal(databases.open(), 0);
  assert.equal(timers.size, 0);
  // 只剩好友事实同步自己排在那一样后面的订阅（经 SDK 登记的由宿主收回），最后停的社交网关的订阅已撤。
  assert.deepEqual([...h.listeners].map(one => one.kind), ['friends/graph-sync@1']);
  assert.deepEqual(await h.coda.list(PACKAGED), []);
  assert.ok(h.disposed.includes('friends/social@1/publish'));
  for (const name of h.stuck) assert.ok(errors.mock.calls.some(({ arguments: [text] }) => text.includes(`${name} 撤不下`)), name);
});

test('封装助手网关的记录撤不下来（宿主一直不答）：不拖住关库', async t => {
  const h = host(stateDir(t)), databases = trackDatabases(t), deleting = Promise.withResolvers();
  const plugin = await load(main, h.coda);
  await ticks();
  h.deleting = kind => (kind === PACKAGED ? deleting.promise : undefined);
  const stopped = plugin.stop();
  await ticks();
  assert.equal(databases.open(), 0);
  deleting.resolve();
  await stopped;
  assert.deepEqual(await h.coda.list(PACKAGED), []);
});

test('一次激活的收尾只收自己的：后来那次的定时器、库、订阅与图谱轮次都不动', async t => {
  t.mock.method(console, 'error', () => {});   // 前一次的封装助手网关还登记着，后一次的会报冲突。
  const first = host(stateDir(t)), second = host(stateDir(t)), timers = trackTimers(t), databases = trackDatabases(t);
  const old = await load(main, first.coda);
  await startup(timers);
  const mine = new Set(timers), current = await load(main, second.coda);
  await startup(timers, 2 * STARTED);
  const theirs = [...timers].filter(timer => !mine.has(timer));
  const rounds = main.friendRounds(), listening = second.listeners.size;
  assert.equal(databases.open(), 4);
  await old.stop();
  await ticks();
  // 按是谁建的比：后一次的一个没撤，前一次的一个不剩。
  assert.deepEqual([theirs.filter(timer => timers.has(timer)).length, timers.size, databases.open(), first.listeners.size, second.listeners.size],
    [STARTED, STARTED, 2, 0, listening]);
  assert.equal(main.friendRounds(), rounds);
  await current.stop();
  await ticks();
  assert.deepEqual([timers.size, databases.open(), second.listeners.size], [0, 0, 0]);
  assert.equal(main.friendRounds(), undefined);
});

for (const held of [SHARE, PACKAGED]) {
  test(`启动还停在写 ${held} 就收尾了：写回来之后不再往下建，什么也不留`, async t => {
    const h = host(stateDir(t)), timers = trackTimers(t), databases = trackDatabases(t), writing = Promise.withResolvers(), { onDispose, dispose } = disposals();
    const reached = Promise.withResolvers();
    h.putting = kind => { if (kind !== held) return; reached.resolve(); return writing.promise; };
    h.coda.onDispose = onDispose;
    const started = main.activate(h.coda);
    await reached.promise;
    // 写到封装助手网关时后台启动都已发出：等它们建完再收尾，下面的「什么也不留」才验得到它们。
    if (held === PACKAGED) await startup(timers);
    await dispose();
    writing.resolve();
    await started;
    await ticks();
    assert.deepEqual([timers.size, databases.open(), h.listeners.size], [0, 0, 0]);
    assert.deepEqual(await h.coda.list(PACKAGED), []);
  });
}

// 一笔红包结算正等 Core 回执的插件。
async function settling(t) {
  const dir = stateDir(t), store = openPacketStore(dir), packetId = randomUUID();
  store.createPacket({ packetId, issuerRoot: key('a'), issuerMachine: key('b'), sourceId: 'agent-1', agentName: 'Claude', perShareMicroUsd: 500_000,
    shares: 1, issuedAt: Date.now(), expiresAt: Date.now() + 3_600_000, code: 'x' });
  const { grantId } = store.claim({ packetId, rootAuthor: key('1'), granteeMachine: key('9'), providerId: 'runtime-1' }).grant;
  store.close();
  const h = host(dir), databases = trackDatabases(t), errors = t.mock.method(console, 'error', () => {});
  h.settlement = true;
  h.pending = [{ providerId: 'runtime-1', executionId: 'e1', authorizationId: grantId, state: 'not_started' }];
  let recorded = false;
  h.coda.replace = async () => { recorded = true; };
  const intervals = t.mock.method(globalThis, 'setInterval');
  const plugin = await load(main, h.coda);
  // 启动里的读写拖到关库之后会记一笔错：等出借建好定时器（第三个，前两个是图谱同步与 Agent 网关的）、借用对照写完第一次。
  await until(() => intervals.mock.callCount() === 3 && recorded);
  assert.deepEqual([intervals.mock.callCount(), recorded], [3, true]);
  assert.equal(h.confirms.length, 1, '正等 Core 的回执');
  errors.mock.resetCalls();
  // 从这里起的定时器由测试拨。
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const charge = () => {
    const again = openPacketStore(dir);
    try { return again.charge(grantId, 'runtime-1', 'e1'); } finally { again.close(); }
  };
  return { h, databases, plugin, charge, complaints: () => errors.mock.calls.map(({ arguments: [text] }) => text) };
}

test('停下时一笔结算正等 Core 回执：回执在上限内到，落了账才关库', async t => {
  const { h, databases, plugin, charge, complaints } = await settling(t);
  const stopped = plugin.stop();
  await ticks();
  t.mock.timers.tick(STOP_WAIT_MS - 1);
  await ticks();
  assert.equal(databases.open(), 1, '好友事实库关了，红包库还等着');
  h.confirms[0].resolve({ revision: 7 });
  await stopped;
  assert.equal(databases.open(), 0);
  assert.equal(charge().confirmed, true);
  assert.deepEqual(complaints(), []);
});

test('回执一直不到：到上限就关库、走完收尾；之后回执再到，没有未处理的异常也不记错，留给下次启动补', async t => {
  const { h, databases, plugin, charge, complaints } = await settling(t);
  const stopped = plugin.stop();
  await ticks();
  assert.equal(databases.open(), 1);
  t.mock.timers.tick(STOP_WAIT_MS);
  await stopped;
  assert.equal(databases.open(), 0);
  assert.equal(h.listeners.size, 0);
  h.confirms[0].resolve({ revision: 7 });
  await ticks();
  assert.equal(h.confirms.length, 1);
  assert.deepEqual([charge().state, charge().confirmed], ['zero_not_started', false]);
  assert.deepEqual(complaints(), []);
});

test('等结算落账的这段时间里，还开着的好友页发来的操作不再执行', async t => {
  const { h, plugin } = await settling(t), replies = [];
  let tell;
  h.view.open({ postMessage: message => replies.push(message), onMessage: fn => { tell = fn; }, onClose() {} });
  const stopped = plugin.stop();
  await ticks();
  tell({ type: 'packets.list', rid: 'r' });
  await ticks();
  assert.deepEqual(replies.map(({ rid, ok, error }) => [rid, ok, error]), [['r', false, '好友插件已停下']]);
  h.confirms[0].resolve({ revision: 7 });
  await stopped;
});

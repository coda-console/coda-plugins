// 好友对话服务（lib/service.mjs）与插件入口：会话记录怎么写、证书窗口与失败重试、头像服务、谁能调、激活与停止。
// 一台真实的 startGroupEngine + startService（group-network-host.mjs）；服务用自己的时钟，断言得到它排的每个定时器。
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { activate, deactivate } from '../../../plugins/friend-chat/main.mjs';
import { renderIdenticonPng } from '../../../plugins/friend-chat/lib/identity.mjs';
import { SAKURA, titleOf, XS_A, XS_B } from '../../helpers/accord-keys.mjs';
import { TEST_OWNER } from '../../helpers/mock-coda.mjs';
import { groupNetwork } from './group-network-host.mjs';
import { manualClock, SESSION, START } from './host.mjs';

const LONG = 2 ** 40, EXPIRED = '本机签名证书已过期，打开客户端后自动续期', INACTIVE = '本机签名证书已过期或未生效，打开客户端后自动续期';
const avatar = who => ({ owner: TEST_OWNER, path: `plugins/friend-chat/services/avatar/ed25519/${who.slice(8)}.png`, mime: 'image/png' });
const rejects = (promise, code, effects = 'none') => assert.rejects(promise, error => error.code === code && error.effects === effects);

/** 一台机器和它建好的一个群。`writes` 记写过的会话记录，`onWrite` 在每次写之前调；`cert` 换证书的起止并让服务看到。 */
async function machine(t, options = {}) {
  const net = groupNetwork(t), clock = manualClock(), node = await net.node('A', { sessions: true, serviceClock: clock, ...options });
  node.cert.until = START + LONG;
  await node.stop();
  const me = { net, clock, node, writes: [], onWrite: null, delays: () => [...clock.timers.values()].map(timer => timer.ms) }, { put, delete: remove, replace, get } = node.coda;
  Object.assign(node.coda, {
    put: async (ref, value) => { if (ref.kind === SESSION) { me.writes.push(['put', ref.key]); await me.onWrite?.(); } return put(ref, value); },
    delete: async ref => { if (ref.kind === SESSION) me.writes.push(['delete', ref.key]); return remove(ref); },
    replace: async (kind, items) => { me.writes.push(['replace', items.map(item => item.key)]); await me.onWrite?.(); return replace(kind, items); },
    get: async ref => { if (ref.kind !== SESSION && me.unreadable > 0) { me.unreadable--; throw new Error('暂时读不到'); } return get(ref); },
  });
  await node.start();
  const { group } = await node.engine.membership.createGroup({ title: '小组' });
  await node.service.settled();
  me.key = `${node.root}:${group}`;
  me.group = group;
  me.status = async () => (await node.sessions())[me.key]?.status;
  me.standing = async () => { const { state, reason } = await me.status(); return reason ?? state; };
  /** 换掉投影看到的群概况，下一轮就有东西要写。 */
  const { listGroups } = node.engine.membership;
  me.shown = change => { node.engine.membership.listGroups = async () => (await listGroups()).map(info => ({ ...info, ...change(info) })); };
  me.settled = async () => { await node.settled(); await node.service.settled(); };
  me.cert = async next => { Object.assign(node.cert, Object.fromEntries(Object.entries(next).map(([key, at]) => [key, START + at]))); net.touch(node); await me.settled(); };
  /** 网络时钟（宿主判证书用）与服务的时钟一起走。 */
  me.advance = async ms => { net.clock.pass(ms); await clock.advance(ms); await node.service.settled(); };
  return me;
}

test('会话记录：首次整份 replace 清掉上次留下的，之后只写变了的、撤下没了的', async t => {
  const stale = { kind: SESSION, owner: TEST_OWNER, plugin: 'friend-chat', id: 'stale', spec: { title: '旧', container: { id: 'x', title: '好友对话' } }, status: { participants: [] } };
  const { net, node, writes, key, settled } = await machine(t, { records: [stale] });
  assert.deepEqual(writes, [['replace', []], ['put', key]]);
  const sessions = await node.sessions();
  assert.deepEqual(Object.keys(sessions), [key]);
  assert.deepEqual([sessions[key].spec, sessions[key].status], [{ title: '小组', container: { id: `${node.root}:groups`, title: '群聊' } },
    { participants: [{ id: node.root, kind: 'person', name: titleOf(node.root), self: true, avatar: avatar(node.root) }], notify: true, state: 'active', accepts: { audio: { maxDuration: 60 } } }]);
  net.touch(node);
  await settled();
  assert.equal(writes.length, 2, '没有变化不写');
  const { group } = await node.engine.membership.createGroup();
  await settled();
  await node.engine.membership.leaveGroup(group);
  await settled();
  assert.deepEqual(writes.slice(2), [['put', `${node.root}:${group}`], ['delete', `${node.root}:${group}`]]);
});

test('没有群名的标题：成员的名字与新来的好友撞号、向左加位后随之更新', async t => {
  const { net, node, key, shown, settled } = await machine(t);
  shown(({ members }) => ({ title: null, members: [...members, { author: XS_A }, { author: SAKURA }] }));
  const title = async () => { net.touch(node); await settled(); return (await node.sessions())[key].spec.title; };
  assert.equal(await title(), `${titleOf(SAKURA)}、${titleOf(XS_A)}`);
  node.extraFriends.push({ node: 'link:x', mode: 'link', author: XS_B, bound: true, machine: XS_B, certified: true });
  assert.equal(await title(), `${titleOf(SAKURA)}、xs #04084`);
});

test('换了个人身份：原身份的会话撤下，拿旧的 key 读写都是 not_found', async t => {
  const { net, node, key, settled } = await machine(t);
  node.rebind();
  net.touch(node);
  await settled();
  assert.deepEqual(await node.sessions(), {});
  for (const bad of [key, `${node.root}:${node.root}`, 'nope']) {
    await rejects((async () => node.handlers.get('read')({}, { record: { kind: SESSION, id: 'x', key: bad } }))(), 'not_found');
    await rejects(node.post(bad, { text: 'x' }), 'not_found');
  }
});

// 每一步：[推进多少毫秒, 之后的状态（可用为 active，否则原因）, 排着的定时器]。`cert` 是相对 START 的起止，`during` 在写这轮记录时走过这么多毫秒。
for (const [name, { cert, during, steps }] of Object.entries({
  '到期后越过 until 的那一刻重算': { cert: { until: 1000 }, steps: [[0, 'active', [1001]], [1000, 'active', [1001]], [1, INACTIVE, []]] },
  '未到 from：到 from 时重读并开放，再排 until': { cert: { from: 1000, until: 5000 }, steps: [[0, INACTIVE, [1000]], [1000, 'active', [4001]]] },
  '写记录期间跨过 until：写完立即重读收紧': { cert: { until: 1000 }, during: 1001, steps: [[0, INACTIVE, []]] },
  '写记录期间跨过 from：写完立即重读开放，改排 until': { cert: { from: 1000, until: 5000 }, during: 1000, steps: [[0, 'active', [4001]]] },
  '有效期很长时按 setTimeout 上限钳制，到点重读后再排': { cert: { until: 2 ** 31 + 500 }, steps: [[0, 'active', [2 ** 31 - 1]], [2 ** 31 - 1, 'active', [502]]] },
})) {
  test(`证书窗口：${name}`, async t => {
    const me = await machine(t);
    if (during) {
      me.shown(() => ({ title: '改过' }));
      me.onWrite = () => { me.onWrite = null; me.net.clock.pass(during); me.clock.pass(during); };
    }
    await me.cert(cert);
    for (const [ms, state, delays] of steps) {
      if (ms) await me.advance(ms);
      assert.deepEqual([await me.standing(), me.delays()], [state, delays], `推进 ${ms}`);
    }
  });
}

test('证书窗口：写完后读时钟恰好越过 until，要么立即补跑、要么排上定时器，不留没有定时器的 active', async t => {
  // until 当刻仍有效。写完后接下来几次读时钟给出的时刻：先在 until 再越过（两次读之间跨过），或第一次读就越过。
  for (const script of [[START + 1000, START + 1001], [START + 1001]]) {
    const me = await machine(t), { clock, node } = me;
    await node.stop();
    node.cert.until = START + 1000;
    me.onWrite = () => { me.onWrite = null; clock.script.push(...script); };
    await node.start();
    assert.ok(await me.standing() === EXPIRED || clock.timers.size === 1, String(script));
    await me.advance(START + 1001 - clock.now());
    assert.deepEqual([await me.standing(), clock.timers.size], [EXPIRED, 0], String(script));
  }
});

for (const [name, { cert, before, failed, delays, after }] of Object.entries({
  '到 from 时读不到：照旧不可用，重读成功后开放': { cert: { from: 1000, until: 60_000 }, before: 1000, failed: INACTIVE, delays: [59_001, 5000], after: ['active', [54_001]] },
  '越过 until 时读不到：当轮按缓存的快照收紧，重读后仍是': { cert: { until: 1000 }, before: 1001, failed: EXPIRED, delays: [5000], after: [INACTIVE, []] },
})) {
  test(`重读 Accord 暂时失败：${name}`, async t => {
    t.mock.method(console, 'error', () => {});
    const me = await machine(t);
    await me.cert(cert);
    me.unreadable = 1;
    await me.advance(before);
    assert.deepEqual([await me.standing(), me.delays()], [failed, delays]);
    await me.advance(5000);
    assert.deepEqual([me.unreadable, await me.standing(), me.delays()], [0, ...after]);
  });
}

test('写记录暂时失败：退避重试（5 秒起翻倍），恢复后整份对齐并清掉重试；停止时清掉排着的', async t => {
  t.mock.method(console, 'error', () => {});
  const me = await machine(t), { net, node, clock, key, settled } = me, title = async () => (await node.sessions())[key].spec.title, retries = () => me.delays().filter(ms => ms <= 60_000);
  let failures = 2;
  me.onWrite = () => { if (failures-- > 0) throw new Error('暂时写不进'); };
  const retitle = async text => { me.shown(() => ({ title: text })); net.touch(node); await settled(); };
  await retitle('改过');
  assert.deepEqual([retries(), await title()], [[5000], '小组']);
  await me.advance(5000);
  assert.deepEqual(retries(), [10_000]);
  await me.advance(10_000);
  assert.deepEqual([retries(), await title(), me.writes.at(-1)[0]], [[], '改过', 'replace']);
  failures = 1;
  await retitle('又改');
  assert.deepEqual(retries(), [5000]);
  await node.stop();
  assert.equal(clock.timers.size, 0);
});

test('post：取消、不收的片段、空文字都不签；签名被拒照原码失败，结果不明的是 unknown', async t => {
  const { node, key, status } = await machine(t), signed = node.signs.length, aborted = AbortSignal.abort();
  await assert.rejects(node.post(key, { text: 'x' }, { signal: aborted }), error => error === aborted.reason);
  await rejects(node.post(key, { text: 'x', parts: [{ type: 'tool', text: 'x' }] }), 'unsupported');
  for (const text of ['', undefined, 'a\ud800']) await rejects(node.post(key, { text }), 'invalid_input');
  assert.equal(node.signs.length, signed);
  for (const [effects, code, after] of [['none', 'invalid_state', 'none'], ['unknown', 'unknown', 'unknown'], [undefined, 'unknown', 'unknown']]) {
    node.faults.sign.push(Object.assign(new Error('没签成'), { code: 'invalid_state', effects }));
    await rejects(node.post(key, { text: 'x' }), code, after);
  }
  assert.equal((await status()).head, undefined);
});

test('别的插件调 read、post、draft 一律 forbidden；本机客户端（没有 caller.plugin）照常', async t => {
  const { node, key, status } = await machine(t);
  const ctx = caller => ({ id: `call-${Math.random()}`, record: { kind: SESSION, id: 'rec', key }, caller, signal: new AbortController().signal, call: node.coda.call });
  const call = (operation, input, caller) => (async () => node.handlers.get(operation)(input, ctx(caller)))();
  const native = { machine: node.machine }, sent = await call('post', { text: '客户端发的' }, native);
  assert.deepEqual((await call('read', {}, native)).messages.map(message => message.text), ['客户端发的']);
  assert.deepEqual(await call('draft', {}, native), {});
  for (const operation of ['read', 'post', 'draft']) await rejects(call(operation, { text: '偷发' }, { ...native, plugin: 'other-plugin' }), 'forbidden');
  assert.equal((await status()).head, sent.message.cursor);
});

test('avatar 流服务：GET 给确定性 PNG，HEAD 无体，别的方法 405，路径或查询串不对 404', async t => {
  const { node } = await machine(t), serve = (url, init) => node.host.serve('avatar', new Request(url, init)), url = `http://service/ed25519/${SAKURA.slice(8)}.png`;
  const got = await serve(url), bytes = Buffer.from(await got.arrayBuffer());
  assert.deepEqual([got.status, got.headers.get('content-type'), got.headers.get('content-length'), got.headers.get('cache-control')],
    [200, 'image/png', String(bytes.length), 'private, max-age=31536000, immutable']);
  assert.deepEqual(bytes, renderIdenticonPng(SAKURA));
  const head = await serve(url, { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers.get('content-length'), (await head.arrayBuffer()).byteLength], [200, String(bytes.length), 0]);
  const post = await serve(url, { method: 'POST', body: 'x' });
  assert.deepEqual([post.status, post.headers.get('allow')], [405, 'GET, HEAD']);
  for (const bad of [`${url}?size=1`, 'http://service/ed25519/abc.png', `http://service/ed25519/${SAKURA.slice(8).toUpperCase()}.png`, `http://service/x/${SAKURA.slice(8)}.png`]) assert.equal((await serve(bad)).status, 404, bad);
});

// ---- 插件入口 ----
/** 引擎和服务都停着、数据还在的一台，交给 activate。 */
async function idle(t, options) {
  const me = await machine(t, options);
  await me.node.stop();
  return me;
}
const gone = async ({ node }) => {
  assert.equal(node.listeners.size, 0);
  await assert.rejects(node.host.serve('avatar', new Request(`http://service/ed25519/${SAKURA.slice(8)}.png`)), { code: 'not_found' });
};
// 让 `coda[name]` 登记出来的句柄撤回时照常撤回、随后拒绝。
function rejectingDispose(coda, name, error, when = () => true) {
  const register = coda[name];
  coda[name] = async (...args) => {
    const handle = await register(...args);
    return when(...args) ? { dispose: async () => { await handle.dispose(); throw error; } } : handle;
  };
}

test('main：activate 登记处理函数、服务与 watch，deactivate 全部撤下', async t => {
  const me = await idle(t), { node, key } = me;
  await activate(node.coda);
  assert.deepEqual((await node.read(key)).messages, []);
  assert.equal(node.listeners.size, 2, '会话服务与群引擎各监听一个');
  assert.equal((await node.host.self('groupSnapshot')).groups.length, 1);
  await deactivate();
  await gone(me);
  await assert.rejects(node.read(key), { code: 'not_found' });
});

test('deactivate：会话服务和群引擎停止时各有一步拒绝，群引擎仍然停完（附件存储已关、定时器已清），抛第一个失败', async t => {
  const me = await idle(t), { node } = me, broken = new Error('撤下头像服务失败');
  // 定时器只记下、不触发，慢机上也不会自己到期。
  const timers = new Set();
  t.mock.method(globalThis, 'setTimeout', fn => { const timer = { fn }; timers.add(timer); return timer; });
  t.mock.method(globalThis, 'clearTimeout', timer => timers.delete(timer));
  // 名片发不出去：群引擎挂着一个重发定时器。
  node.holdCard = true;
  rejectingDispose(node.coda, 'serve', broken);
  rejectingDispose(node.coda, 'stream', new Error('撤下邀请流失败'), (kind, name) => name === 'invite');
  await activate(node.coda);
  const incoming = join(node.dir, 'group-attachments', 'incoming');
  await mkdir(incoming, { recursive: true });
  assert.ok(timers.size > 0);
  await assert.rejects(deactivate(), error => error === broken);
  assert.equal(node.listeners.size, 0);
  assert.equal(existsSync(incoming), false, '附件存储已关');
  assert.equal(timers.size, 0);
});

for (const failing of ['会话服务首次同步失败', '群引擎起不来']) {
  test(`激活失败：${failing}，抛出原来的错误并撤下已登记的一切，回收也失败时不改口`, async t => {
    t.mock.method(console, 'error', () => {});
    const me = await idle(t), { node } = me, broken = new Error('原来的激活错误');
    if (failing === '群引擎起不来') node.coda.watch = async () => { throw broken; };
    else me.onWrite = () => { throw broken; };
    rejectingDispose(node.coda, 'serve', new Error('撤下服务失败'));
    rejectingDispose(node.coda, 'stream', new Error('撤下流失败'));
    await assert.rejects(activate(node.coda), error => error === broken);
    await gone(me);
  });
}

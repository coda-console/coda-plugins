// 实时榜单的连接：有人看才接，走了全关；谁看得到什么；断了退避重开。几台机器用真的 LiveHub 在内存里互相开流，后端的流 `live` 由测试来写。
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { readFrames, writeFrames } from '@coda-console/protocol/frames';
import { LiveHub, MAX_FRIEND_SOURCES } from '../../../plugins/token-board/lib/live-hub.mjs';
import { applyFrame, sourceKey } from '../../../plugins/token-board/lib/live-source.mjs';
import { A, B, C } from './boards.mjs';

const KIND = 'token-board/usage@1', TODAY = 'coda/token-today', SLOT = 1_800_000;
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(done, what = '等不到') { for (const end = Date.now() + 8000; !done();) { if (Date.now() > end) throw new Error(what); await wait(10); } }
const slotNow = () => Math.floor(Date.now() / 600_000) * 600_000;
const cell = (input, over = {}) => ({ start: slotNow(), person: '', agent: 'claude', service: null, asked: 'opus', served: null, model: null, input, output: 0, cacheRead: 0, cacheWrite: 0, turns: 1, reportedTurns: 1, ...over });
const session = (key, over = {}) => ({ key, person: '', agent: 'claude', model: 'opus', running: true, said: null, ...over });
const said = input => ({ at: Date.now(), usage: { asked: 'opus', inputTokens: input } });

// 一台机器：board 只给 LiveHub 要的那几样；`backend.send` 往它后端的 `live` 里写帧。`open` 是它此刻开着的上游连接。
function machine(id, author, world, { friends = [], backend = true } = {}) {
  const open = new Set(), feeds = new Set(), prices = [];
  const one = { id, author, open, prices, dialed: [], lists: 0, snapshot: { buckets: [], sessions: [] }, failing: false,
    send(frame) { for (const feed of feeds) feed(frame); } };
  const board = one.board = { identified: true, person: author, currentAuthor: author, sourceId: id, friends, mirror: new Map(),
    liveLabels: async () => ({ same: [], recovery: null }), labelled: rows => rows, priceModels: names => prices.push(...names) };
  const coda = {
    frames: { read: readFrames, write: writeFrames },
    list: async kind => { one.lists++; assert.equal(kind, KIND); return [...world.values()].filter(other => other.author === author).map(other => ({ id: `state-${other.id}`, local: other === one, spec: { record: 'state' } })); },
    get: async () => ({ status: { friends: [...world.values()].filter(other => other.author !== author).map(other => ({ node: `node:${other.id}`, scope: 's', author: other.author, machine: `key-${other.id}` })) } }),
    async openStream(ref, name, { suffix, search, signal }) {
      one.dialed.push(suffix ?? `${ref.id}${search ?? ''}`);
      if (one.failing) throw Object.assign(new Error('offline'), { code: 'unavailable' });
      const gone = new AbortController();
      let response;
      if (ref.kind === 'coda/usage@1') {
        if (!backend) throw Object.assign(new Error('没有 live'), { code: 'not_found' });
        response = new Response(new ReadableStream({ start(controller) {
          const feed = frame => controller.enqueue(new TextEncoder().encode(`${JSON.stringify(frame)}\n`));
          feeds.add(feed);
          gone.signal.addEventListener('abort', () => feeds.delete(feed));
          feed({ type: 'snapshot', at: Date.now(), ...one.snapshot });
        } }));
      } else if (suffix) {
        const [node, , , record] = suffix.slice(1).split('/').map(decodeURIComponent), target = [...world.values()].find(other => `node:${other.id}` === node && `state-${other.id}` === record);
        response = target?.hub && target.board.friends.includes(author) ? target.hub.serve('shared', gone.signal, () => target.board.friends.includes(author)) : new Response('{}', { status: 403 });
      } else response = world.get(ref.id.slice(6)).hub.serve(new URLSearchParams(search).get('scope'), gone.signal);
      const held = { gone, name: suffix ? 'friend' : ref.kind };
      open.add(held);
      gone.signal.addEventListener('abort', () => open.delete(held));
      signal.addEventListener('abort', () => gone.abort());
      one.cut = () => { for (const { gone } of open) gone.abort(); };
      return new Response(response.body.pipeThrough(new TransformStream({ transform: (chunk, controller) => controller.enqueue(chunk) }), { signal: AbortSignal.any([signal, gone.signal]) }), { status: response.status });
    },
  };
  one.hub = new LiveHub(coda, KIND, board);
  one.hub.run();
  world.set(id, one);
  return one;
}
// 在 one 上看：`sources` 是看到的各份来源，`counts` 是每次发来时的总数。
function watch(t, one, scope = 'all') {
  const ctrl = new AbortController(), sources = new Map(), frames = [], times = [];
  const total = () => [...sources.values()].flatMap(source => Object.values(source.body.slots)).flatMap(agents => Object.values(agents).flat()).reduce((sum, row) => sum + row.n[0], 0);
  (async () => { for await (const frame of readFrames(one.hub.serve(scope, ctrl.signal).body)) {
    frames.push(frame); times.push(Date.now());
    if (frame.type === 'gone') sources.delete(sourceKey(frame)); else sources.set(sourceKey(frame), applyFrame(sources.get(sourceKey(frame)), frame));
  } })().catch(() => {});
  t.after(() => ctrl.abort());
  return { sources, frames, times, total, leave: () => ctrl.abort(), of: (author, id) => sources.get(JSON.stringify([author, id])) };
}
const befriend = (one, other) => { one.board.friends.push(other.author); one.board.mirror.set(`${other.author}\0${TODAY}`, [{ author: other.author, id: other.id, body: { live: { id: `state-${other.id}`, machine: `key-${other.id}` } } }]); };
function setup(t) {
  const world = new Map(), a = machine('a', A, world), b = machine('b', A, world), f = machine('f', B, world);
  befriend(a, f); befriend(f, a); befriend(b, f);
  t.after(() => { for (const { hub } of world.values()) hub.stop(); });
  return { world, a, b, f };
}
const connections = (...machines) => machines.map(({ open }) => open.size);

// 各用例各有一套机器，同时跑。
describe('连接', { concurrency: true }, () => {
test('没人看时不接、不查；有人看时接上本机、自己别的机器和好友；最后一个人走了，各处的连接都回到 0', async t => {
  const { a, b, f } = setup(t);
  a.snapshot = { buckets: [cell(100)], sessions: [session(1, { said: said(10) })] };
  b.snapshot = { buckets: [cell(200)], sessions: [] };
  f.snapshot = { buckets: [cell(3000)], sessions: [session(1), session(2)] };
  await wait(50);
  assert.deepEqual([a, b, f].map(one => [one.dialed.length, one.lists]), [[0, 0], [0, 0], [0, 0]]);
  const first = watch(t, a), second = watch(t, a);
  await until(() => first.total() === 3310 && second.total() === 3310, `只到了 ${first.total()}`);
  assert.deepEqual([first.of(A, 'a').running, first.of(A, 'b').running, first.of(B, 'f').running], [{ opus: 1 }, {}, { opus: 2 }]);
  assert.deepEqual([first.of(A, 'b').own, first.of(B, 'f').own], [true, false]);
  assert.deepEqual(connections(a, b, f), [3, 1, 1], 'a 接自己的后端、b、好友；b 与好友都只接自己的后端，不再往回接');
  first.leave();
  await wait(50);
  assert.equal(a.open.size, 3, '还有人在看');
  second.leave();
  await until(() => connections(a, b, f).every(n => n === 0), `还开着 ${connections(a, b, f)}`);
  assert.deepEqual([a, b, f].map(({ hub }) => [hub.viewers.size, hub.links.size, hub.sources.size]), [[0, 0, 0], [0, 0, 0], [0, 0, 0]]);
});

test('用量一动就发：空闲后的第一笔立刻发，接着的隔 1 秒合起来发，只发变了的槽；说完、入账、补报都不掉数', async t => {
  const { a } = setup(t);
  a.snapshot = { buckets: [cell(100), cell(7, { start: slotNow() - 2 * SLOT })], sessions: [session(1)] };
  const view = watch(t, a), totals = [];
  await until(() => view.sources.size === 3);
  await wait(1200);
  const from = view.frames.length, began = Date.now();
  a.send({ type: 'session', at: Date.now(), ...session(1, { said: said(10) }) });
  await until(() => view.frames.length > from);
  assert.ok(view.times.at(-1) - began < 400, `第一笔等了 ${view.times.at(-1) - began} 毫秒`);
  const steps = [() => a.send({ type: 'session', at: Date.now(), ...session(1, { said: said(25) }) }),
    () => a.send({ type: 'counted', at: Date.now(), key: 1, usage: { asked: 'opus', inputTokens: 25 }, buckets: [cell(125)] }),
    () => a.send({ type: 'session', at: Date.now(), ...session(1, { said: said(5) }) }),
    () => a.send({ type: 'session', at: Date.now(), ...session(1, { running: false, said: null }) }) && 0];
  for (const step of steps.slice(0, 3)) { step(); totals.push(view.total()); await wait(150); }
  await until(() => view.total() === 137, `只到了 ${view.total()}`);
  assert.ok(totals.every((n, i) => n >= 117 && (!i || n >= totals[i - 1])), String(totals));
  const sent = view.frames.slice(from), gaps = view.times.slice(from).map((at, i, all) => at - (all[i - 1] ?? at)).slice(1);
  assert.ok(gaps.every(gap => gap >= 950), `两次隔了 ${gaps} 毫秒`);
  assert.ok(sent.every(frame => !frame.body && Object.keys(frame.slots).length === 1), '两个钟头前那一槽没变，不再发');
});

test('好友看到的：自己各台里在当前好友身份名下的，没有别的好友的，也没有访客的；不再是好友了就断', async t => {
  const { world, a, b, f } = setup(t), c = machine('c', C, world);
  befriend(a, c); befriend(c, a);
  c.snapshot = { buckets: [cell(9)], sessions: [] };
  a.snapshot = { buckets: [cell(100), cell(5, { person: C })], sessions: [session(1), session(2, { person: C, said: said(40) })] };
  b.snapshot = { buckets: [cell(200)], sessions: [] };
  const mine = watch(t, a), theirs = watch(t, f);
  await until(() => mine.sources.size === 4 && theirs.sources.size === 3, `${mine.sources.size} ${theirs.sources.size}`);
  assert.deepEqual([...theirs.sources.values()].map(source => [source.own, source.author, source.sourceId]).sort(), [[false, A, 'a'], [false, A, 'b'], [true, B, 'f']]);
  assert.equal(theirs.total(), 300, '访客 C 的 5 与 40 不在里面');
  assert.deepEqual(theirs.of(A, 'a').running, { opus: 1 }, '访客的会话不算');
  assert.ok(!JSON.stringify(theirs.frames).includes(C));
  b.board.currentAuthor = b.board.person = C;   // 这台换成了别的身份
  b.hub.local.labeling = null;
  b.send({ type: 'session', at: Date.now(), ...session(7) });
  await until(() => !theirs.of(A, 'b'), 'b 换了身份，好友还看得到它');
  a.board.friends.splice(a.board.friends.indexOf(B), 1);
  a.hub.refresh();
  await until(() => !theirs.of(A, 'a'), '不是好友了还看得到');
});

test('断了：那一份来源没了，5 秒后重开，期间别的照常；后端没有这条流的机器当作没有实时', async t => {
  const { world, a, b } = setup(t), old = machine('old', A, world, { backend: false });
  a.snapshot = { buckets: [cell(1)], sessions: [] };
  b.snapshot = { buckets: [cell(2)], sessions: [] };
  const view = watch(t, a);
  await until(() => view.of(A, 'a') && view.of(A, 'b'));
  assert.equal(view.of(A, 'old'), undefined);
  assert.equal(old.hub.viewers.size, 1, '接得上它的模块，只是没有东西给');
  const at = Date.now();
  b.cut();
  await until(() => b.open.size === 0);
  await wait(1100);
  b.snapshot = { buckets: [cell(20)], sessions: [] };
  assert.ok(view.of(A, 'a'));
  assert.equal(view.of(A, 'b'), undefined);
  await until(() => view.total() === 21, `只到了 ${view.total()}`);
  assert.ok(Date.now() - at >= 5000, '没到 5 秒就重开了');
});

test('后台循环里出了错：记一行、不往外抛，来看的流不断，下一次照样重看', async t => {
  const { a } = setup(t), said = [];
  a.snapshot = { buckets: [cell(100)], sessions: [] };
  const { friends } = a.board;
  Object.defineProperty(a.board, 'friends', { configurable: true, get() { throw new Error('名单坏了'); } });
  const log = console.error;
  console.error = (...parts) => { if (parts.join('').includes('名单坏了')) said.push(parts.join('')); else log(...parts); };
  t.after(() => { console.error = log; });
  const view = watch(t, a);
  for (let i = 0; i < 3; i++) { await wait(50); a.hub.refresh(); }
  await until(() => said.length);
  assert.deepEqual([said.length, view.sources.size, a.hub.viewers.size], [1, 0, 1]);
  Object.defineProperty(a.board, 'friends', { value: friends });
  a.hub.refresh();
  await until(() => view.of(A, 'a') && view.of(B, 'f'), '出错一次以后就不再重看了');
});

test('一位好友最多给 32 份来源：满了还能更新已有的，再多一份就断开、全丢掉，5 秒后重试；别的来源照常', async t => {
  const { a, f } = setup(t);
  a.snapshot = { buckets: [cell(100)], sessions: [] };
  let feed, opened = 0;
  f.hub.serve = (scope, signal) => { opened++; return new Response(new ReadableStream({ start(controller) {
    feed = (id, over) => controller.enqueue(new TextEncoder().encode(`${JSON.stringify({ type: 'source', own: true, author: B, sourceId: `s${id}`, body: view.of(A, 'a').body, running: {}, ...over })}\n`));
  } })); };
  const view = watch(t, a), theirs = () => [...a.hub.sources.values()].filter(({ source }) => !source.own).length;
  await until(() => feed && view.of(A, 'a'));
  for (let i = 0; i < MAX_FRIEND_SOURCES; i++) feed(i);
  await until(() => theirs() === 32, `只有 ${theirs()} 份`);
  feed(0, { running: { opus: 1 } });
  await until(() => view.of(B, 's0')?.running.opus === 1, '满了以后，已有的那份不更新了');
  const at = Date.now();
  feed(32);
  await until(() => theirs() === 0, '超了还留着');
  await until(() => view.total() === 100, `还剩 ${view.total()}`);
  await until(() => opened === 2, '没有重试');
  assert.ok(Date.now() - at >= 4900, '没退避就重开了');
});
});

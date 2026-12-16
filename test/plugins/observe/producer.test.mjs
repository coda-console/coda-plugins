// 生产方辅助库（plugins/observe/producer/observe-producer.mjs）：静态目录与预绑定句柄、自然分钟封窗、完整性清单、
// 发现与上报（没有 observe、forbidden、中途装上与卸载）、结果未知后同一份报文重试、队列上限、accepted 之后等 written。
// 用假时钟、假的宿主（list / call）；一个用例接真的收件与账本，核对报文能被判为完整。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCatalog } from '../../../plugins/observe/lib/inbox.mjs';
import { createProducer, INBOX, MINUTE, QUEUE_MAX } from '../../../plugins/observe/producer/observe-producer.mjs';
import { caller, manifestOf, rig } from './fake-vm.mjs';
import { fakeClock, stateDir, until } from './fakes.mjs';

// 一分钟的整数倍，再偏 25 秒：进程在一分钟中间启动。
const T = 600 * MINUTE;
const catalog = (from = 0) => ({
  version: 1, from,
  metrics: [
    { name: 'requests_total', type: 'counter', unit: '1', help: '请求数', labels: { route: ['list', 'read', 'other'] } },
    { name: 'queue_depth', type: 'gauge', unit: '1', help: '队列长度' },
    { name: 'latency_seconds', type: 'histogram', unit: 'seconds', help: '耗时', buckets: [0.1, 1] },
  ],
});
const err = (code, extra) => Object.assign(new Error(`${code} 测试错误`), { code, ...extra });
// 假时钟，定时器只在 fire 时触发，并且由测试决定那一刻的时间：模拟事件循环被占住、定时器晚到。
const lateClock = at => {
  let timer = null;
  const clock = { now: () => at, setTimeout(fn) { timer = fn; return 1; }, clearTimeout() { timer = null; },
    fire(time) { clock.now = () => time; const fn = timer; timer = null; fn(); } };
  return clock;
};
const settle = () => new Promise(resolve => setImmediate(resolve));

// 假宿主：list 回 entries（或抛 listError），call 按 script 里排着的一次一个（函数，返回回执或抛错），排空后回 written。
// bodies 是调用当时序列化的报文，之后对象再被改也不影响，用来核对逐字节相同。
function host(entries = [{ id: 'inbox-1' }]) {
  const h = {
    entries, listError: null, script: [], lists: [], calls: [], bodies: [],
    async list(kind, filter) {
      h.lists.push([kind, filter]);
      if (h.listError) throw h.listError;
      return h.entries;
    },
    async call(ref, operation, body, options) {
      h.calls.push({ ref, operation, options });
      h.bodies.push(JSON.stringify(body));
      return (h.script.shift() ?? (() => ({ state: 'written', rejected: [] })))(body);
    },
  };
  return h;
}

async function setup({ entries, listError = null, from = 0, at = T + 25_000 } = {}) {
  const clock = fakeClock(at), coda = host(entries);
  coda.listError = listError;
  const producer = createProducer({ coda, catalog: catalog(from), clock });
  const hits = Object.fromEntries(['list', 'read', 'other'].map(route => [route, producer.bind('requests_total', { route })]));
  const depth = producer.bind('queue_depth'), latency = producer.bind('latency_seconds');
  producer.start();
  await settle();
  const minute = async (n = 1) => { for (let i = 0; i < n; i++) { clock.advance(MINUTE); await settle(); } };
  return { clock, coda, producer, hits, depth, latency, minute };
}

test('a window is sealed at the natural minute: counter and histogram increments, the last gauge reading, explicit zeros, and a complete manifest', async () => {
  const { clock, coda, hits, depth, latency, minute, producer } = await setup();
  assert.equal(clock.pending(), 1, 'one timer per process');
  assert.deepEqual(coda.lists, [[INBOX, { scope: 'local' }]]);
  hits.list.inc();
  hits.list.inc(2);
  hits.read.inc();
  depth.set(5);
  depth.set(7);
  latency.observe(0.05);
  latency.observe(0.1);
  latency.observe(0.5);
  latency.observe(30);
  clock.advance(34_000);
  assert.equal(coda.calls.length, 0, 'nothing is sealed before the minute is up');
  clock.advance(1_000);
  await settle();
  assert.equal(clock.pending(), 1);
  assert.deepEqual(coda.calls.map(c => [c.ref, c.operation]), [[{ kind: INBOX, id: 'inbox-1' }, 'report']]);
  const body = JSON.parse(coda.bodies[0]);
  assert.deepEqual(body.window, { start: T, end: T + MINUTE });
  assert.deepEqual(body.catalog, catalog());
  assert.deepEqual(body.samples, [
    { metric: 'requests_total', labels: { route: 'list' }, value: 3 },
    { metric: 'requests_total', labels: { route: 'read' }, value: 1 },
    { metric: 'requests_total', labels: { route: 'other' }, value: 0 },
    { metric: 'queue_depth', value: 7, observedAt: T + MINUTE },
    { metric: 'latency_seconds', buckets: [0.1, 1], counts: [2, 1, 1] },
  ]);
  assert.deepEqual(body.manifest, manifestOf(body.samples));
  assert.equal(producer.stats().sent, 1);

  // 下一分钟什么都没发生：计数器与直方图显式报 0，读数沿用最后一次读数；窗口紧接着上一个。
  await minute();
  const quiet = JSON.parse(coda.bodies[1]);
  assert.deepEqual(quiet.window, { start: T + MINUTE, end: T + 2 * MINUTE });
  assert.deepEqual(quiet.samples.map(s => s.value ?? s.counts), [0, 0, 0, 7, [0, 0, 0]]);
  assert.deepEqual(quiet.manifest, [
    { metric: 'requests_total', labels: { route: 'list' }, value: 0 }, { metric: 'requests_total', labels: { route: 'read' }, value: 0 },
    { metric: 'requests_total', labels: { route: 'other' }, value: 0 }, { metric: 'queue_depth', value: 7, observedAt: T + 2 * MINUTE },
    { metric: 'latency_seconds', count: 0 },
  ]);
});

test('a gauge nobody has set is not reported, and a window with nothing to report is not queued', async () => {
  const clock = fakeClock(T + 5_000), coda = host();
  const producer = createProducer({ coda, catalog: catalog(), clock });
  producer.bind('queue_depth');
  producer.start();
  await settle();
  clock.advance(MINUTE);
  await settle();
  assert.deepEqual([coda.calls.length, producer.stats().pending], [0, 0]);
});

test('a window earlier than the catalog from is not reported', async () => {
  const { coda, hits, minute } = await setup({ from: T + MINUTE });
  hits.list.inc();
  await minute(2);
  assert.deepEqual(coda.bodies.map(body => JSON.parse(body).window.start), [T + MINUTE]);
});

test('the report is the fixed, versioned catalog: mutating the declared object later changes nothing', async () => {
  const declared = catalog();
  const clock = fakeClock(T + 25_000), coda = host();
  const producer = createProducer({ coda, catalog: declared, clock });
  const hit = producer.bind('requests_total', { route: 'list' });
  producer.start();
  declared.metrics[0].labels.route.push('other2');
  declared.from = 99;
  hit.inc();
  clock.advance(35_000);
  await settle();
  assert.deepEqual(JSON.parse(coda.bodies[0]).catalog, catalog());
});

test('binding rejects values outside the enum, missing or extra label keys, and unknown metrics; the same labels give the same handle', () => {
  const producer = createProducer({ coda: host(), catalog: catalog(), clock: fakeClock(T) });
  assert.throws(() => producer.bind('requests_total', { route: 'delete' }), /不在声明的枚举里/);
  assert.throws(() => producer.bind('requests_total'), /标签须恰好是 route/);
  assert.throws(() => producer.bind('requests_total', { route: 'list', extra: 'x' }), /标签须恰好是 route/);
  assert.throws(() => producer.bind('queue_depth', { route: 'list' }), /（无）/);
  assert.throws(() => producer.bind('nope'), /没有指标 nope/);
  assert.equal(producer.bind('requests_total', { route: 'list' }), producer.bind('requests_total', { route: 'list' }));
  assert.notEqual(producer.bind('requests_total', { route: 'list' }), producer.bind('requests_total', { route: 'read' }));
  const all = producer.bindAll('requests_total');
  assert.deepEqual(all.map(entry => entry.labels), [{ route: 'list' }, { route: 'read' }, { route: 'other' }]);
  assert.equal(all[0].handle, producer.bind('requests_total', { route: 'list' }));
});

test('a catalog that observe would refuse is refused at declaration', () => {
  const make = metric => () => createProducer({ coda: host(), catalog: { version: 1, from: 0, metrics: [{ unit: '1', help: 'x', ...metric }] } });
  assert.throws(make({ name: 'requests', type: 'counter' }), /_total 结尾/);
  assert.throws(make({ name: 'Requests_total', type: 'counter' }), /snake_case/);
  assert.throws(make({ name: 'depth', type: 'meter' }), /类型/);
  assert.throws(make({ name: 'depth', type: 'gauge', labels: { kind: [] } }), /枚举值/);
  assert.throws(make({ name: 'latency_seconds', type: 'histogram', buckets: [1, 1] }), /严格递增/);
  assert.throws(() => createProducer({ coda: host(), catalog: { version: 1, metrics: [] } }), /from/);
});

test('when the protocol does not exist or there is no record, nothing is reported and nothing is piled up; it keeps looking each minute', async () => {
  const { coda, hits, minute, producer } = await setup({ entries: [] });
  assert.equal(producer.stats().state, 'absent');
  hits.list.inc();
  await minute(3);
  assert.deepEqual([coda.calls.length, producer.stats().pending], [0, 0]);
  assert.equal(coda.lists.length, 4);

  coda.listError = err('not_found');
  await minute(2);
  assert.deepEqual([producer.stats().state, coda.calls.length, producer.stats().pending], ['absent', 0, 0]);
  assert.equal(coda.lists.length, 6);
});

test('forbidden keeps a diagnostic and reports nothing; it recovers when the permission is granted', async () => {
  const { coda, hits, minute, producer } = await setup({ listError: err('forbidden', { message: '没有 submit 权限' }) });
  assert.equal(producer.stats().state, 'forbidden');
  assert.equal(producer.stats().diagnostic.code, 'forbidden');
  assert.match(producer.stats().diagnostic.message, /没有 submit 权限/);
  hits.list.inc();
  await minute(2);
  assert.deepEqual([coda.calls.length, producer.stats().pending], [0, 0]);

  coda.listError = null;
  await minute();
  assert.equal(producer.stats().state, 'ready');
  hits.list.inc();
  await minute();
  assert.deepEqual([coda.calls.length, producer.stats().pending, producer.stats().sent], [1, 0, 1]);
});

test('forbidden on the report call is the same: diagnostic kept, later windows are not piled up, and it asks again each minute', async () => {
  const { coda, hits, minute, producer } = await setup();
  coda.script.push(...Array(3).fill(() => { throw err('forbidden', { message: '宿主拒绝' }); }));
  hits.list.inc();
  await minute();
  assert.equal(producer.stats().state, 'forbidden');
  assert.equal(producer.stats().diagnostic.code, 'forbidden');
  await minute(2);
  assert.equal(producer.stats().pending, 1, 'only the window that was already sealed waits');
  assert.equal(new Set(coda.bodies).size, 1, 'the same window, the same bytes');
  // 权限给了：攒着的那一个窗口照样报出去。
  coda.script.length = 0;
  await minute();
  assert.deepEqual([producer.stats().state, producer.stats().pending, producer.stats().sent], ['ready', 0, 1]);
});

test('observe installed midway: it is found on the next minute, only windows from then on are reported', async () => {
  const { coda, hits, minute, producer } = await setup({ entries: [] });
  hits.list.inc();
  await minute(2);
  coda.entries = [{ id: 'inbox-9' }];
  hits.read.inc(4);
  await minute();
  assert.deepEqual([producer.stats().state, coda.calls.length], ['ready', 0]);
  hits.read.inc(2);
  await minute();
  assert.deepEqual(coda.calls.map(c => c.ref), [{ kind: INBOX, id: 'inbox-9' }]);
  const body = JSON.parse(coda.bodies[0]);
  assert.deepEqual(body.window, { start: T + 3 * MINUTE, end: T + 4 * MINUTE });
  assert.equal(body.samples.find(s => s.labels?.route === 'read').value, 2);
});

test('observe uninstalled midway: reporting stops without piling up, and resumes when it is back', async () => {
  const { coda, hits, minute, producer } = await setup();
  hits.list.inc();
  await minute();
  assert.equal(producer.stats().sent, 1);
  coda.script.push(() => { throw err('not_found'); });
  coda.entries = [];
  await minute();
  assert.equal(producer.stats().state, 'absent');
  const during = coda.calls.length;
  await minute(3);
  assert.deepEqual([coda.calls.length, producer.stats().pending], [during, 1]);

  coda.entries = [{ id: 'inbox-1' }];
  await minute();
  assert.equal(producer.stats().state, 'ready');
  assert.deepEqual([producer.stats().pending, producer.stats().sent], [0, 2]);
});

test('after a failure or an unknown outcome the same window is sent again, byte for byte, with backoff of 1, 2 and 4 minutes', async () => {
  const { coda, hits, minute, producer } = await setup();
  coda.script.push(() => { throw err('timeout', { effects: 'unknown' }); }, () => { throw err('service_unavailable', { retryAfterMs: 10_000 }); }, () => { throw err('storage_error'); });
  hits.list.inc(3);
  await minute(); // 第 1 个窗口：结果未知
  assert.equal(coda.calls.length, 1);
  await minute(); // 1 分钟后重发，observe 暂时不可用
  assert.equal(coda.calls.length, 2);
  await minute(2); // 退避 2 分钟：中间那一分钟不发，到点重发，账本写入失败
  assert.equal(coda.calls.length, 3);
  await minute(3); // 退避 4 分钟：还没到
  assert.equal(coda.calls.length, 3);
  await minute(); // 到点：第 1 个成功，攒着的 7 个窗口接着发
  assert.equal(coda.calls.length, 11);
  assert.deepEqual(coda.bodies.slice(0, 4), Array(4).fill(coda.bodies[0]), 'the same window four times, the same bytes');
  assert.deepEqual(coda.bodies.slice(3).map(body => JSON.parse(body).window.start), Array.from({ length: 8 }, (_, i) => T + i * MINUTE));
  assert.deepEqual([producer.stats().pending, producer.stats().dropped], [0, 0]);
});

test('retries after a failure pass the very same object: counts hit after the seal never change it', async () => {
  const { coda, hits, minute } = await setup();
  const seen = [];
  coda.script.push(body => { seen.push(body); throw err('timeout', { effects: 'unknown' }); }, body => { seen.push(body); return { state: 'written', rejected: [] }; });
  hits.list.inc();
  await minute();
  hits.list.inc(100);
  await minute();
  assert.equal(seen[0], seen[1]);
  assert.equal(coda.bodies[0], coda.bodies[1]);
  assert.equal(seen[0].samples[0].value, 1);
});

test('the queue is capped: past the limit the oldest window is dropped and counted', async () => {
  const { coda, hits, minute, producer } = await setup();
  coda.script = Array.from({ length: 200 }, () => () => { throw err('service_unavailable'); });
  hits.list.inc();
  await minute(QUEUE_MAX + 5);
  const stats = producer.stats();
  assert.deepEqual([stats.pending, stats.dropped, stats.sent], [QUEUE_MAX, 5, 0]);
  assert.equal(stats.diagnostic.code, 'dropped');
  coda.script = [];
  coda.calls.length = coda.bodies.length = 0;
  await minute(8);
  // 恢复后按先后报，丢掉的都是最旧的：第一个报出去的窗口前面正好有 dropped 个。
  const { dropped } = producer.stats(), starts = coda.bodies.map(body => JSON.parse(body).window.start);
  assert.ok(dropped >= 5);
  assert.equal(starts[0], T + dropped * MINUTE);
  assert.deepEqual(starts, [...starts].sort((a, b) => a - b));
  assert.equal(producer.stats().pending, 0);
});

test('accepted is not the end: the same window is confirmed until observe says written', async () => {
  const { coda, hits, minute, producer } = await setup();
  coda.script.push(() => ({ state: 'accepted', rejected: [] }), () => ({ state: 'accepted', rejected: [] }));
  hits.list.inc();
  await minute();
  assert.deepEqual([producer.stats().pending, producer.stats().sent], [1, 0]);
  await minute(); // 重发，还是 accepted；退避 2 分钟
  assert.deepEqual([producer.stats().pending, producer.stats().sent], [2, 0]);
  await minute(2);
  assert.deepEqual([producer.stats().pending, producer.stats().sent], [0, 4]);
  assert.equal(coda.bodies[0], coda.bodies[1]);
  assert.equal(coda.bodies[1], coda.bodies[2]);
});

test('a conflict in the receipt is settled by the receipt and not sent again; a whole-report refusal drops the window with a diagnostic', async () => {
  const { coda, hits, minute, producer } = await setup();
  coda.script.push(
    () => ({ state: 'accepted', rejected: [{ index: 0, reason: 'conflict', message: '同键异值' }] }),
    () => { throw err('invalid_input', { message: '窗口终点太晚' }); },
  );
  hits.list.inc();
  await minute();
  assert.deepEqual([producer.stats().pending, producer.stats().sent], [0, 1]);
  assert.match(producer.stats().diagnostic.message, /conflict/);
  await minute();
  assert.deepEqual([producer.stats().pending, coda.calls.length], [0, 2]);
  assert.equal(producer.stats().diagnostic.code, 'invalid_input');
  await minute();
  assert.equal(coda.calls.length, 3, 'the next window goes on as usual');
});

test('a receipt belongs to the window it was sent for: when the queue overflowed and pushed that window out, its late receipt is ignored and no window is skipped', async () => {
  const { coda, hits, minute, producer } = await setup();
  let release;
  coda.script.push(() => new Promise(resolve => { release = () => resolve({ state: 'written', rejected: [] }); }));
  hits.list.inc();
  await minute(QUEUE_MAX + 1); // 第 1 个窗口的请求一直在途，队列在它后面攒到 61 个，把它挤掉
  assert.deepEqual([producer.stats().pending, producer.stats().dropped], [QUEUE_MAX, 1]);
  release();
  await settle();
  const starts = coda.bodies.map(body => JSON.parse(body).window.start);
  assert.deepEqual(starts, Array.from({ length: QUEUE_MAX + 1 }, (_, i) => T + i * MINUTE), 'consecutive windows, none skipped');
  assert.deepEqual([producer.stats().pending, producer.stats().dropped, producer.stats().sent], [0, 1, QUEUE_MAX]);
});

test('a window sealed late is not reported as complete: the event loop blocked from 12:00:59 to 12:01:05 with a hit in between, then the next window that lost its first seconds is skipped too', async () => {
  const clock = lateClock(T + 30_000), coda = host();
  const producer = createProducer({ coda, catalog: catalog(), clock });
  const hit = producer.bind('requests_total', { route: 'list' });
  producer.start();
  await settle();
  hit.inc(2);
  // 12:00:59 起事件循环被占住：到 12:01:03 先有一次打点（它属于下一分钟），12:01:05 才轮到定时器。
  clock.now = () => T + 63_000;
  hit.inc(5);
  clock.fire(T + 65_000); // 12:01:05 定时器才触发
  await settle();
  assert.deepEqual([coda.calls.length, producer.stats().pending, producer.stats().late], [0, 0, 1]);
  assert.equal(producer.stats().diagnostic.code, 'late');

  // 下一个窗口准时封，但它开头 5 秒的打点已被上一次封窗清掉，也不报。
  hit.inc(1);
  clock.fire(T + 2 * MINUTE);
  await settle();
  assert.deepEqual([coda.calls.length, producer.stats().late], [0, 2]);

  // 再往后恢复，窗口是完整的一分钟。
  hit.inc(4);
  clock.fire(T + 3 * MINUTE);
  await settle();
  const body = JSON.parse(coda.bodies[0]);
  assert.deepEqual(body.window, { start: T + 2 * MINUTE, end: T + 3 * MINUTE });
  assert.equal(body.samples[0].value, 4);
  assert.deepEqual(body.manifest, manifestOf(body.samples));
});

test('missing a boundary drops the window that cannot be attributed to one minute, but a callback that lands exactly on a boundary eats nothing: the next window is whole and reported', async () => {
  const clock = lateClock(T + 30_000), coda = host();
  const producer = createProducer({ coda, catalog: catalog(), clock });
  const hit = producer.bind('requests_total', { route: 'list' });
  producer.start();
  await settle();
  hit.inc();
  clock.fire(T + MINUTE + 800); // 晚 0.8 秒：在容差内，照常报
  await settle();
  assert.deepEqual([coda.calls.length, producer.stats().late], [1, 0]);

  // 时钟跳变、回调错过了两个边界，恰好在 12:04:00 执行：累计的是三分钟的打点，这个窗口不报；清槽落在边界上，没吃掉下一个窗口的打点。
  hit.inc(7);
  clock.fire(T + 4 * MINUTE);
  await settle();
  assert.deepEqual([coda.calls.length, producer.stats().late], [1, 1]);
  assert.equal(producer.stats().diagnostic.code, 'late');
  for (let i = 0; i < 11; i++) hit.inc();
  clock.fire(T + 5 * MINUTE);
  await settle();
  const body = JSON.parse(coda.bodies[1]);
  assert.deepEqual(body.window, { start: T + 4 * MINUTE, end: T + 5 * MINUTE });
  assert.equal(body.samples[0].value, 11, 'all 11 hits of the whole window are reported');
  assert.deepEqual(body.manifest, manifestOf(body.samples));
  assert.deepEqual([producer.stats().late, producer.stats().sent], [1, 2]);

  // 这一次回调晚了 5 秒又错过边界：清槽吃掉了下一个窗口开头的打点，下一个窗口也不报。
  clock.fire(T + 8 * MINUTE + 5_000);
  await settle();
  assert.equal(producer.stats().late, 2);
  clock.fire(T + 9 * MINUTE);
  await settle();
  assert.deepEqual([coda.calls.length, producer.stats().late], [2, 3]);
  clock.fire(T + 10 * MINUTE);
  await settle();
  assert.equal(coda.calls.length, 3);
});

test('the event loop blocked for over a minute and the catch-up seal lands within tolerance: the hits between the boundary and the clearing are never in a complete window', async () => {
  const clock = lateClock(T + 30_000), coda = host();
  const producer = createProducer({ coda, catalog: catalog(), clock });
  const hit = producer.bind('requests_total', { route: 'list' });
  producer.start();
  await settle();
  hit.inc(3);
  // 事件循环从 12:00:30 卡到 12:02:00.5：错过 12:01 与 12:02 两个边界，补封在 12:02 的容差内，这个窗口累计了两分钟的打点，不报；
  // 12:02:00 到 12:02:00.5 之间的 4 次打点属于下一个窗口，被这次清槽带走。
  clock.now = () => T + 2 * MINUTE + 200;
  hit.inc(4);
  clock.fire(T + 2 * MINUTE + 500);
  await settle();
  assert.deepEqual([coda.calls.length, producer.stats().late], [0, 1]);

  // 下一个窗口准时封，但它开头的打点已被清掉：不能报成完整的窗口。
  hit.inc(5);
  clock.fire(T + 3 * MINUTE);
  await settle();
  assert.deepEqual([coda.calls.length, producer.stats().late], [0, 2]);

  hit.inc(6);
  clock.fire(T + 4 * MINUTE);
  await settle();
  const body = JSON.parse(coda.bodies[0]);
  assert.deepEqual(body.window, { start: T + 3 * MINUTE, end: T + 4 * MINUTE });
  assert.equal(body.samples[0].value, 6);
  assert.deepEqual(producer.stats().late, 2);
});

test('stop: the timer and the call in flight are cancelled', async () => {
  const { clock, coda, hits, minute, producer } = await setup();
  let signal;
  coda.script.push(() => new Promise(() => {}));
  const call = coda.call.bind(coda);
  coda.call = (ref, operation, body, options) => { signal = options.signal; return call(ref, operation, body, options); };
  hits.list.inc();
  await minute();
  assert.equal(signal.aborted, false);
  producer.stop();
  assert.equal(signal.aborted, true);
  assert.equal(clock.pending(), 0);
});

test('a real inbox takes the window as complete and written', async t => {
  const clock = fakeClock(T + 25_000);
  const { inbox, vm, engine } = await rig(t, { dir: stateDir(t), clock });
  await engine.ready('clean');
  const receipts = [];
  const producer = createProducer({
    catalog: catalog(), clock,
    transport: { discover: async () => ({}), report: async (_, body) => { receipts.push(await inbox.report(body, caller('producer-a'))); return receipts.at(-1); } },
  });
  const hit = producer.bind('requests_total', { route: 'list' });
  producer.bindAll('requests_total');
  const latency = producer.bind('latency_seconds');
  producer.bind('queue_depth').set(4);
  producer.start();
  await settle();
  hit.inc(2);
  latency.observe(0.5);
  clock.advance(35_000);
  await until(() => receipts.length > 0, clock);
  const [receipt] = receipts;
  assert.deepEqual([receipt.state, receipt.complete, receipt.rejected], ['written', true, []]);
  assert.deepEqual(vm.find('requests_total', { producer: 'producer-a', route: 'list' }).map(s => [s.value, s.ts]), [[2, T + MINUTE]]);
  assert.deepEqual(vm.find('requests_total', { route: 'read' }).map(s => s.value), [0]);
  assert.deepEqual(vm.find('observe_window_complete').map(s => s.value), [1]);
  assert.equal(producer.stats().sent, 1);
});

// 辅助库声明时拒绝的目录，和 observe 收件拒收的目录是同一批、同一句话（两边用同一份 producer/observe-catalog.mjs）。
const metric = extra => ({ name: 'things_total', type: 'counter', unit: '1', help: '个数', ...extra });
const wrap = metrics => ({ version: 1, from: 0, metrics });
const BAD = {
  'a gauge named like a counter': wrap([metric({ name: 'depth_total', type: 'gauge' })]),
  'a histogram named _count': wrap([metric({ name: 'latency_count', type: 'histogram', buckets: [1] })]),
  'a counter without _total': wrap([metric({ name: 'things' })]),
  'reserved label producer': wrap([metric({ labels: { producer: ['a'] } })]),
  'reserved label node': wrap([metric({ labels: { node: ['a'] } })]),
  'reserved label le': wrap([metric({ labels: { le: ['a'] } })]),
  'label values that are not text': wrap([metric({ labels: { kind: [1, 2] } })]),
  'an empty label value': wrap([metric({ labels: { kind: ['a', ''] } })]),
  'duplicate label values': wrap([metric({ labels: { kind: ['a', 'a'] } })]),
  'a label value that is too long': wrap([metric({ labels: { kind: ['a'.repeat(129)] } })]),
  'labels that are not an object': wrap([metric({ labels: ['kind'] })]),
  'too many label values': wrap([metric({ labels: { kind: Array.from({ length: 1001 }, (_, i) => `v${i}`) } })]),
  'a name in the observe_window_ prefix': wrap([metric({ name: 'observe_window_x_total' })]),
  'a name that is not snake_case': wrap([metric({ name: 'Things_total' })]),
  'a unit that is too long': wrap([metric({ unit: 'u'.repeat(33) })]),
  'help that is not text': wrap([metric({ help: 7 })]),
  'a counter with buckets': wrap([metric({ buckets: [1] })]),
  'buckets that do not increase': wrap([metric({ name: 'latency_seconds', type: 'histogram', buckets: [1, 1] })]),
  'a histogram without buckets': wrap([metric({ name: 'latency_seconds', type: 'histogram' })]),
  'sparse bucket bounds': wrap([metric({ name: 'latency_seconds', type: 'histogram', buckets: [, 1] })]),
  'bucket bounds with undefined': wrap([metric({ name: 'latency_seconds', type: 'histogram', buckets: [undefined, 1] })]),
  'the same metric twice': wrap([metric(), metric()]),
  'an unknown field': wrap([metric({ owner: 'me' })]),
  'no metrics': wrap([]),
  'version 0': { version: 0, from: 0, metrics: [metric()] },
  'a from that is not a time': { version: 1, from: -1, metrics: [metric()] },
  'a catalog that is not an object': null,
};
const GOOD = [wrap([metric()]), wrap([metric({ labels: { kind: ['a', 'b'] } }), metric({ name: 'depth', type: 'gauge' }), metric({ name: 'latency_seconds', type: 'histogram', buckets: [0.1, 1] })])];

test('the producer refuses the same catalogs, with the same words, that the observe inbox refuses', () => {
  for (const [name, catalog] of Object.entries(BAD)) {
    const refused = fn => { try { fn(); } catch (error) { return error; } assert.fail(`${name}：应当被拒`); };
    const declared = refused(() => createProducer({ coda: host(), catalog, clock: fakeClock(T) }));
    // observe 收到的是序列化之后的样子。
    const received = refused(() => parseCatalog(JSON.parse(JSON.stringify(catalog))));
    assert.equal(received.code, 'invalid_input', name);
    assert.equal(declared.message, received.message, name);
  }
  for (const catalog of GOOD) {
    createProducer({ coda: host(), catalog, clock: fakeClock(T) });
    assert.ok(parseCatalog(JSON.parse(JSON.stringify(catalog))).hash);
  }
});

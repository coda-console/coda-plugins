// 取件调度本身（fetcher.mjs）：假时钟、假取件，不起插件。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createFetcher } from '../../../plugins/friend-chat/lib/fetcher.mjs';
import { manualClock, START } from './host.mjs';

const MB = 1024 * 1024;
const settled = () => new Promise(resolve => setImmediate(resolve));
const failure = code => Object.assign(new Error(code), { code });
/** 同一段对话里 `author` 发的一份；`run` 是假的取件。 */
const file = (key, run, { size = 1000, after, author = 'A' } = {}) => ({ key, sha256: key, size, author, source: author, after, fetch: run });
/** 不自己结束的假取件：`calls` 按开始的先后记着，`fail(code)` 让那一次以这个错结束。 */
function held() {
  const calls = [];
  const run = key => ({ signal }) => new Promise((resolve, reject) => {
    calls.push({ key, fail: code => reject(failure(code)) });
    signal.addEventListener('abort', () => reject(signal.reason));
  });
  return { calls, keys: () => calls.map(call => call.key), file: (key, options) => file(key, run(key), options) };
}
async function start(list) {
  const clock = manualClock(), fetcher = createFetcher({ wanted: async () => list, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  await fetcher.refresh();
  await settled();
  return { clock, fetcher };
}
/** 一步 100 毫秒地走 `ms`，每步之后让取件收完尾再 `check()`。 */
async function walk(clock, ms, check) {
  for (let passed = 0; passed < ms; passed += 100) {
    await clock.advance(100);
    await settled();
    check();
  }
}

test('宿主限速答 busy（连开 8 条、之后每秒 4 条）：18 个文件 4 秒内取完，期间一直是「正在取回」', async () => {
  let tokens = 8, filled = START, clock = null, refused = 0;
  const done = new Set();
  const limited = key => async () => {
    const at = clock?.now() ?? START;
    tokens = Math.min(8, tokens + (at - filled) * 4 / 1000);
    filled = at;
    if (tokens < 1) { refused++; throw failure('busy'); }
    tokens--;
    done.add(key);
  };
  // 9 张图：预览图加原件，原件等自己的预览图。
  const list = Array.from({ length: 9 }, (_, i) => [file(`p${i}`, limited(`p${i}`)), file(`o${i}`, limited(`o${i}`), { size: MB, after: `p${i}` })]).flat();
  const all = [...list];
  const started = await start(list);
  clock = started.clock;
  const soon = () => { for (const one of all) if (!done.has(one.key)) assert.equal(started.fetcher.state(one), 'soon', one.key); };
  soon();
  assert.ok(refused > 0, '撞到过限速');
  await walk(clock, 4000, soon);
  assert.equal(done.size, 18);
  assert.equal(clock.timers.size, 0);
});

test('一直 busy：0.5 秒起翻倍、封顶 5 秒；换成连不上，仍从 5 秒退避起，变「等对方上线」', async () => {
  let code = 'busy', clock = null;
  const tries = [];
  const one = file('k', async () => { tries.push(clock?.now() ?? START); throw failure(code); });
  const started = await start([one]);
  clock = started.clock;
  await walk(clock, 17_500, () => assert.equal(started.fetcher.state(one), 'soon'));
  const gaps = () => tries.slice(1).map((at, i) => at - tries[i]);
  assert.deepEqual(gaps(), [500, 1000, 2000, 4000, 5000, 5000]);
  code = 'unavailable';
  await walk(clock, 5000 + 5000 + 10_000, () => {});
  assert.deepEqual(gaps().slice(6), [5000, 5000, 10_000], '先是最后一次 busy 的 5 秒，再是连不上的 5 秒、10 秒');
  assert.equal(started.fetcher.state(one), 'away');
});

test('大文件在取时，同一个人 2 MB 以内的原件马上开始，另一个大文件要等', async () => {
  const slow = held();
  const { fetcher } = await start([slow.file('big1', { size: 2 * MB + 1 }), slow.file('big2', { size: 100 * MB }), slow.file('voice', { size: 2 * MB })]);
  assert.deepEqual(slow.keys(), ['big1', 'voice']);
  await fetcher.stop();
});

test('同一个人的小件最多同时 2 个；几个人都在等时每人先各占一个', async () => {
  const one = held();
  const alone = await start(['a1', 'a2', 'a3'].map(key => one.file(key)));
  assert.deepEqual(one.keys(), ['a1', 'a2']);
  await alone.fetcher.stop();
  const three = held();
  const shared = await start(['A', 'B', 'C'].flatMap(author => [1, 2].map(n => three.file(`${author}${n}`, { author }))));
  assert.deepEqual(three.keys(), ['A1', 'B1', 'C1', 'A2']);
  await shared.fetcher.stop();
});

for (const [name, first, second] of [['busy 还在等时另一个连不上：改按连不上退避', 'busy', 'unavailable'],
  ['连不上还在等时另一个回 busy：等待不变', 'unavailable', 'busy']]) {
  test(`同一来源并行没取成，${name}`, async () => {
    const both = held(), list = [both.file('a'), both.file('b', { size: 3 * MB })];
    const { clock, fetcher } = await start(list);
    both.calls[0].fail(first);
    await settled();
    both.calls[1].fail(second);
    await settled();
    assert.equal(fetcher.state(list[0]), 'away');
    await clock.advance(4999);
    await settled();
    assert.equal(both.calls.length, 2, '5 秒内不再试');
    await clock.advance(1);
    await settled();
    assert.equal(both.calls.length, 4);
    await fetcher.stop();
  });
}

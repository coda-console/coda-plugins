// 账本的宿主内存有界：几万个已释放的窗口从账本读回之后，索引是紧凑的一份。断言按数据结构算出的确定字节数，
// 再加一个宽松的 heapUsed + arrayBuffers 上界（改紧凑之前实测约 4.6 KB/窗口）；不做计时断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Journal, seriesKey } from '../../../plugins/observe/lib/journal.mjs';
import { fakeClock, stateDir } from './fakes.mjs';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc');
const used = () => { gc(); gc(); const m = process.memoryUsage(); return m.heapUsed + m.arrayBuffers; };

const PRODUCERS = 80, SERIES = 18, PER_PRODUCER = 500, WINDOWS = PRODUCERS * PER_PRODUCER, MINUTE = 60_000, T0 = 1_000 * MINUTE;
const metricOf = (p, i) => ({ __name__: 'requests_total', route: `r${i}`, producer: `producer-${p}`, node: 'n1' });

// 写一份压缩后的账本：每个窗口都已写入、已释放（只剩索引）、带清单。生成的文本不留在调用方手里，量基线时已可回收。
function writeJournal(dir) {
  const lines = [JSON.stringify({ t: 'journal', format: 2 })];
  for (let p = 0; p < PRODUCERS; p++) for (let i = 0; i < SERIES; i++) lines.push(JSON.stringify({ t: 'series', id: p * SERIES + i, key: seriesKey(metricOf(p, i)) }));
  for (let p = 0; p < PRODUCERS; p++) lines.push(JSON.stringify({ t: 'catalog', producer: `producer-${p}`, version: 1, from: 0, hash: 'h', metrics: [] }));
  for (let k = 0; k < PER_PRODUCER; k++) for (let p = 0; p < PRODUCERS; p++) {
    const at = { producer: `producer-${p}`, node: 'n1', start: T0 + k * MINUTE };
    const values = Array.from({ length: SERIES }, (_, i) => [p * SERIES + i, 0, (k * 7 + i) % 31]);
    lines.push(JSON.stringify({ t: 'window', ...at, end: at.start + MINUTE, version: 1, rejected: false, released: true }),
      JSON.stringify({ t: 'manifest', ...at, manifest: values }), JSON.stringify({ t: 'index', ...at, values }),
      JSON.stringify({ t: 'state', ...at, state: 'written', published: 1, intent: null }));
  }
  writeFileSync(join(dir, 'journal.jsonl'), lines.join('\n') + '\n');
}

// 读回压缩后的账本，查剩下的一半；放在单独的函数里，读回的那份在调用方的异步帧里不留引用，量内存时已可回收。
async function reopenHalf(dir, clock) {
  const reopened = new Journal({ dir, clock, engine: { status: () => ({ state: 'stopped', generation: 0 }), access: () => null }, writer: { write: async () => {} }, gate: () => ({ ok: false }) });
  await reopened.open();
  const later = reopened.windows.get(JSON.stringify(['n1', 'producer-3', T0 + 400 * MINUTE]));
  assert.deepEqual([reopened.status().windows, reopened.status().retained], [WINDOWS / 2, 0]);
  assert.deepEqual(await reopened.manifestOf(later), Array.from({ length: SERIES }, (_, i) => [seriesKey(metricOf(3, i)), later.end, (400 * 7 + i) % 31]).sort(([a], [b]) => (a < b ? -1 : 1)));
  assert.equal(reopened.valueOf(later, seriesKey(metricOf(3, 17)), later.end), (400 * 7 + 17) % 31);
  await reopened.stop();
}

test('tens of thousands of released windows reopen into a compact index whose memory stays within a fixed bound, and is given back once they expire', async t => {
  const dir = stateDir(t), clock = fakeClock(T0 + (PER_PRODUCER + 1) * MINUTE);
  writeJournal(dir);
  const before = used();
  const journal = new Journal({ dir, clock, engine: { status: () => ({ state: 'stopped', generation: 0 }), access: () => null }, writer: { write: async () => {} }, gate: () => ({ ok: false }) });
  t.after(() => journal.stop());
  await journal.open();
  const grown = used() - before;
  assert.deepEqual([journal.status().windows, journal.status().retained, journal.status().pending], [WINDOWS, 0, 0]);
  // 序列键全局驻留：每条序列一份，不随窗口数增长。
  assert.equal(journal.keys.length, PRODUCERS * SERIES);
  // 清单不常驻：只记位置。样本键值只在共用索引区里：每条样本一个 Float64 键加一个 Float64 值，容量至多留 1.5 倍。
  assert.ok([...journal.windows.values()].every(w => w.manifest === null && w.manifestAt !== null && w.lines === null));
  assert.equal(journal.used, WINDOWS * SERIES * 2);
  assert.ok(journal.arena.byteLength <= 1.5 * 16 * WINDOWS * SERIES, `索引区 ${journal.arena.byteLength} 字节`);
  // 宽松的上界：窗口对象、两张表的表项与索引区合计每窗口不到 1 KB。
  assert.ok(grown / WINDOWS < 1024, `每窗口 ${(grown / WINDOWS).toFixed(0)} 字节`);
  t.diagnostic(`每窗口 ${(grown / WINDOWS).toFixed(0)} 字节（heapUsed + arrayBuffers），索引区 ${journal.arena.byteLength} 字节`);
  // 读回的索引仍是精确的：同键查得到先收的值，别的时间戳查不到。
  const w = journal.windows.get(JSON.stringify(['n1', 'producer-3', T0 + 7 * MINUTE]));
  assert.equal(journal.valueOf(w, seriesKey(metricOf(3, 5)), w.end), (7 * 7 + 5) % 31);
  assert.equal(journal.valueOf(w, seriesKey(metricOf(3, 5)), w.end - 1), undefined);
  assert.deepEqual((await journal.manifestOf(w)).find(([series]) => series === seriesKey(metricOf(3, 5))), [seriesKey(metricOf(3, 5)), w.end, (7 * 7 + 5) % 31]);
  // 前一半窗口过了补报期限：回收后压缩，不常驻的清单跨好几块从原账本拷过去；读回的账本里剩下的一半照样精确。
  clock.advance(24 * 60 * MINUTE - 250 * MINUTE);
  await journal.tick();
  assert.equal(journal.status().windows, WINDOWS / 2);
  assert.equal(journal.status().deadBytes, 0);
  await reopenHalf(dir, clock);
  // 过了补报期限：窗口全部回收，索引区缩回最小容量，内存还回去。
  clock.advance(25 * 60 * MINUTE);
  await journal.tick();
  assert.deepEqual([journal.status().windows, journal.used, journal.arena.length], [0, 0, 4096]);
  assert.ok(used() - before < grown / 4, `回收后仍多占 ${used() - before} 字节`);
});

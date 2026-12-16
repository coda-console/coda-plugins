// 生产方辅助库热路径的微基准：只打印结果，不做断言，也不在 npm test 里跑（文件名不是 *.test.mjs）。
//   node test/plugins/observe/producer.bench.mjs
import { createProducer } from '../../../plugins/observe/producer/observe-producer.mjs';

const catalog = {
  version: 1, from: 0,
  metrics: [
    { name: 'requests_total', type: 'counter', unit: '1', help: '请求数', labels: { route: ['list', 'read', 'other'] } },
    { name: 'queue_depth', type: 'gauge', unit: '1', help: '队列长度' },
    { name: 'latency_seconds', type: 'histogram', unit: 'seconds', help: '耗时', buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5] },
  ],
};
const producer = createProducer({ transport: { discover: async () => null, report: async () => ({}) }, catalog });
const counter = producer.bind('requests_total', { route: 'list' }), gauge = producer.bind('queue_depth'), histogram = producer.bind('latency_seconds');

const N = 50_000_000, ROUNDS = 7;
function measure(name, fn) {
  for (let i = 0; i < 1_000_000; i++) fn(i); // 预热
  const times = [];
  for (let r = 0; r < ROUNDS; r++) {
    const start = process.hrtime.bigint();
    for (let i = 0; i < N; i++) fn(i);
    times.push(Number(process.hrtime.bigint() - start) / N);
  }
  times.sort((a, b) => a - b);
  console.log(`${name.padEnd(34)} 中位数 ${times[ROUNDS >> 1].toFixed(2)} ns/次（最快 ${times[0].toFixed(2)}，最慢 ${times.at(-1).toFixed(2)}）`);
}

// 直接在循环里调 inc()，不经过传进来的闭包：没有间接调用，更接近热路径上真实的一次 inc()。
function direct() {
  for (let i = 0; i < 1_000_000; i++) counter.inc();
  const times = [];
  for (let r = 0; r < ROUNDS; r++) {
    const start = process.hrtime.bigint();
    for (let i = 0; i < N; i++) counter.inc();
    times.push(Number(process.hrtime.bigint() - start) / N);
  }
  times.sort((a, b) => a - b);
  console.log(`${'counter.inc()，循环里直接调'.padEnd(30)} 中位数 ${times[ROUNDS >> 1].toFixed(2)} ns/次（最快 ${times[0].toFixed(2)}，最慢 ${times.at(-1).toFixed(2)}）`);
}

console.log(`node ${process.version} ${process.platform}-${process.arch}，每轮 ${N} 次，共 ${ROUNDS} 轮`);
let sink = 0;
measure('空循环（对照，累加一个数）', i => { sink += i; });
measure('counter.inc()', () => counter.inc());
measure('counter.inc(3)', () => counter.inc(3));
measure('gauge.set(i)', i => gauge.set(i));
measure('histogram.observe(0.07)（10 个桶）', () => histogram.observe(0.07));
measure('histogram.observe(i % 7)（落点不定）', i => histogram.observe((i % 7) * 0.9));
direct();
if (sink < 0) console.log(sink);

// 最小的生产方：用 observe 的辅助库（lib/observe-producer.mjs，正本在 plugins/observe/producer/）声明三个指标并打点。
// 每 2 秒模拟一次请求；也可以对本机记录调 hit 手动打点。找不到观测插件、没装或没权限时什么都不报，打点本身照常。
import { createProducer } from './lib/observe-producer.mjs';

const DEMO = 'observe-producer-example/demo@1';
const ROUTES = ['list', 'read', 'other'];

// 指标目录：写死在代码里。from 是这份目录生效的起点，写死一个毫秒时间戳，不能取 Date.now()（重启后会变，observe 会拒收）；
// 改目录（加指标、改枚举、改桶界）要同时升 version。
export const CATALOG = {
  version: 1,
  from: 1767225600000, // 2026-01-01T00:00:00Z
  metrics: [
    { name: 'example_requests_total', type: 'counter', unit: '1', help: '示例请求数', labels: { route: ROUTES } },
    { name: 'example_request_seconds', type: 'histogram', unit: 'seconds', help: '示例请求耗时', buckets: [0.05, 0.25, 1] },
    { name: 'example_queue_depth', type: 'gauge', unit: '1', help: '示例队列长度' },
  ],
};

let producer, simulation, handler;

export async function activate(coda) {
  producer = createProducer({ coda, catalog: CATALOG });
  // 声明时就把用得到的句柄都绑好：标签值不在枚举里，这里就抛错。热路径只做 inc / observe / set。
  // 句柄表没有原型：请求里的 route 是 'constructor'、'__proto__' 这类名字时查不到，归入 other。
  const requests = Object.assign(Object.create(null), Object.fromEntries(producer.bindAll('example_requests_total').map(({ labels, handle }) => [labels.route, handle])));
  const seconds = producer.bind('example_request_seconds');
  const depth = producer.bind('example_queue_depth');
  let queued = 0;

  // 动态值（请求的 route）先在这里映射到枚举值，再用对应的句柄；不能把动态值直接当标签。
  const serve = (route, count, took) => {
    const label = requests[route] ? route : 'other';
    requests[label].inc(count);
    for (let i = 0; i < count; i++) seconds.observe(took);
    depth.set(queued = Math.max(0, queued + count - 3));
    return { route: label, count };
  };

  handler = coda.handle(DEMO, 'hit', input => serve(input.route ?? 'other', input.count ?? 1, input.seconds ?? 0.1));
  await coda.put({ kind: DEMO, key: 'local' }, { spec: {} });
  simulation = setInterval(() => serve(ROUTES[Math.floor(Math.random() * ROUTES.length)], 1 + Math.floor(Math.random() * 5), Math.random() * 0.4), 2_000);
  simulation.unref();
  producer.start();
}

export function deactivate() {
  clearInterval(simulation);
  handler?.dispose();
  producer?.stop();
}

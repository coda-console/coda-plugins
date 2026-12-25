// 「正在输入」测试共用：照 App 那样写草稿流（长开的一条，或每帧单独一条的快照），看对方那条会话记录的 status.activity。时间只由注入的时钟走。
import { setImmediate as turn } from 'node:timers/promises';
import { SESSION, START } from './host.mjs';
import { keyOf } from './attachment-fixtures.mjs';
import { until } from './group-network-host.mjs';

let version = START;
const line = frame => new TextEncoder().encode(`${typeof frame === 'string' ? frame : JSON.stringify(frame)}\n`);
/** 刚按过键的一帧；`more` 覆写（不带 `steps` 给 `{ steps: undefined }`）。 */
export const typed = (text, more) => ({ text, version: ++version, steps: [{ text, delayMs: 0 }], ...more });
const request = body => new Request('http://stream/', { method: 'POST', body, duplex: 'half' });
const recordOf = async (node, key) => ({ kind: SESSION, id: (await node.sessions())[key].id });

/** 在 `node` 上给会话 `key` 开一条草稿流：`write(帧或原样的一行)`、`end()` 正常结束、`cut()` 断掉，`answer` 是应答。 */
export async function draftOn(node, key, options) {
  let controller;
  const body = new ReadableStream({ start(given) { controller = given; } });
  const answer = node.host.stream(await recordOf(node, key), 'draft', request(body), options);
  answer.catch(() => {});
  return { answer, write: frame => controller.enqueue(line(frame)), async end() { controller.close(); return answer; }, async cut() { controller.error(new Error('断了')); return answer; } };
}
/** 每帧单独一条流、写完就关。 */
export const snapshot = async (node, key, frame) => node.host.stream(await recordOf(node, key), 'draft', request(line(frame)));

export const activity = async (node, other) => (await node.sessions())[keyOf(node, other)]?.status.activity;
export const shows = (node, other, what = '显示正在输入') => until(async () => Boolean(await activity(node, other)), what);
export const hides = (node, other, what = '不再显示') => until(async () => !await activity(node, other), what);
/** 让已经在路上的都到：测「没有发生」之前用。 */
export async function calm(...nodes) {
  for (let i = 0; i < 30; i++) await turn();
  for (const node of nodes) await node.service?.settled();
}
/** 走 `ms`，一秒一步，每步让在路上的都到。 */
export async function pass(net, ms, ...nodes) {
  for (let left = ms; left > 0; left -= 1000) { await net.clock.advance(Math.min(left, 1000)); await calm(...nodes); }
}
/** `from` 拨 typing 的次数与结果：`[目标名, 结果]`。 */
export const dials = (net, from) => net.tunnels.filter(one => one.from === from.name).map(({ route, result }) => [route.at(-1), result]);

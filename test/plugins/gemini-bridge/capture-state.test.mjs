import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidate, extract, failed, frame, payload, prefix } from './stream-fixture.mjs';

const createCapture = extract('createCapture', { Date, maxStream: 1e7, maxText: 1e5, streamParser: extract('streamParser', { TextDecoder }) });
const body = (text, ids, done = true) => prefix + frame(payload([candidate('rc', text, { done })], ids));

// 不经浏览器核对控制侧怎样归类。steps 是探针依次发来的消息。
function capture(steps, previous) {
  const item = createCapture('k', previous);
  for (const step of steps) item.receive({ key: 'k', ...step });
  return item;
}
const request = { type: 'request', via: 'fetch', known: true };
const ok = { type: 'response', http: 200 };
const chunk = data => ({ type: 'chunk', data, bytes: data.length });
const end = reason => ({ type: 'end', end: reason });
const whole = (text, ids) => [request, ok, chunk(body(text, ids)), end('eof')];

test('只有响应收完且带完成标记才是完整捕获，其他结束方式分开记', () => {
  for (const [steps, status, reason, completed] of [
    [whole('答', ['c', 'r1']), 'captured', undefined, true],
    // DOM 先判定完成：流还开着，不论有没有完成标记。
    [[request, ok, chunk(body('答', ['c', 'r1'], false))], 'truncated', 'still_open', false],
    [[request, ok, chunk(body('答', ['c', 'r1']))], 'truncated', 'still_open', true],
    [[request], 'truncated', 'still_open', false],
    // 恰在帧边界结束，却始终没有完成标记。
    [[request, ok, chunk(body('答', ['c', 'r1'], false)), end('eof')], 'truncated', 'not_completed', false],
    [[request, ok, chunk(body('答', ['c', 'r1'], false) + frame(failed(1013))), end('eof')], 'truncated', 'not_completed', false],
    [[request, ok, chunk(body('答', ['c', 'r1']) + '9'), end('eof')], 'truncated', 'partial_frame', true],
    ...['limit', 'error', 'abort', 'timeout'].map(name =>
      [[request, ok, chunk(body('答', ['c', 'r1'])), end(name)], 'truncated', name, true]),
    // 明确的错误回应收完即完整，没有正文可比。
    [[request, ok, chunk(prefix + frame(failed(1037))), end('eof')], 'captured', undefined, false],
    [[request, { type: 'response', http: 429 }], 'captured', undefined, false],
  ]) {
    const summary = capture(steps).summary();
    assert.deepEqual([summary.status, summary.reason, summary.completed, summary.truncated], [status, reason, completed, status !== 'captured']);
  }
});

test('只有唯一、有效且完整的捕获更新跨轮锚点，歧义或无效时保留之前的，下一轮正常捕获', () => {
  const first = capture(whole('一', ['c', 'r1'])).anchor();
  assert.deepEqual({ ...first }, { cid: 'c', rid: 'r1' });
  for (const steps of [
    // 先读到另一个会话的响应，随后才见到真正的请求。
    [request, ok, chunk(body('别的', ['other', 'r9'])), request],
    whole('别的会话', ['other', 'r9']),
    [request, ok, chunk(body('别的', ['other', 'r9']) + frame('变形')), end('eof')],
    [request, ok, chunk(body('半截', ['other', 'r9'], false)), end('eof')],
    [request, ok, { type: 'fault', text: '故障' }], [],
  ]) {
    const kept = capture(steps, first).anchor();
    assert.equal(kept, first);
    const next = capture(whole('二', ['c', 'r2']), kept);
    assert.deepEqual([next.summary().status, next.summary().text], ['captured', '二']);
    assert.deepEqual({ ...next.anchor() }, { cid: 'c', rid: 'r2' });
  }
  assert.equal(capture(whole('重放', ['c', 'r1']), first).summary().reason, 'stale_response');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidate, extract, failed, frame, payload, prefix } from './stream-fixture.mjs';

const createCapture = extract('createCapture', { Date, maxStream: 1e7, maxText: 1e5, citations: extract('citations', {}),
  streamParser: extract('streamParser', { TextDecoder }) });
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

test('整轮选源：只有唯一、有效、完成且没有错误码的纯文本用网络，其余各记原因', () => {
  const text = '- 甲\n  - 乙\n\n```js\nx\n```\n';
  assert.deepEqual({ ...capture(whole(text, ['c', 'r1'])).choose() }, { source: 'network', text });
  // 超过记录上限的正文仍整段交付。
  const long = '长'.repeat(1e5 + 1);
  assert.equal(capture(whole(long, ['c', 'r1'])).choose().text, long);
  const card = Object.assign(candidate('rc', '见卡片', { done: true }), { 22: ['卡片'] });
  const partial = [request, ok, chunk(body('答', ['c', 'r1']))];
  for (const [steps, reason, detail] of [
    [[], 'unavailable', 'no_request'],
    [[request, ok, { type: 'fault', text: '故障' }], 'unavailable', '故障'],
    [[...whole('答', ['c', 'r1']), request], 'ambiguous', 'multiple_requests'],
    [whole('答', ['c', 'r0']), 'ambiguous', 'stale_response'],
    // 归属不符优先于探针故障，否则里面的错误码会被当成本轮的。
    [[request, ok, chunk(body('答', ['d', 'r1']) + frame(failed(1037))), { type: 'fault', text: '故障' }], 'ambiguous', 'other_conversation'],
    // 上一轮的完整候选之后来了本轮编号，不能把旧正文算到本轮。
    [[request, ok, chunk(body('上一轮的正文', ['c', 'r0']) + frame(payload([], ['c', 'r1']))), end('eof')], 'ambiguous', 'mixed_ids'],
    [[request, ok, chunk(body('答', ['c', 'r1']) + frame(payload([], ['d', 'r1']))), end('eof')], 'ambiguous', 'mixed_ids'],
    [[request, ok, chunk(prefix + frame(payload([candidate('a', '甲', { done: true }), candidate('b', '乙', { done: true })], ['c', 'r1']))), end('eof')],
      'ambiguous', 'multiple_candidates'],
    [[request, ok, chunk(body('答', ['c', 'r1']) + frame('变形')), end('eof')], 'unparsable', 'part'],
    [[request, ok, chunk(body('答', ['c', 'r1'], false)), end('eof')], 'incomplete', 'not_completed'],
    [partial, 'incomplete', 'still_open'],
    [whole(' \n', ['c', 'r1']), 'incomplete', 'empty_text'],
    [[...partial, end('error')], 'truncated', 'error'], [[...partial, end('limit')], 'truncated', 'limit'],
    [[request, ok, chunk(body('答', ['c', 'r1']) + '9'), end('eof')], 'truncated', 'partial_frame'],
    // 先有完整候选，随后又报错，也不能用。
    [[request, ok, chunk(body('答', ['c', 'r1']) + frame(failed(1013))), end('eof')], 'error_code', '1013'],
    [[request, { type: 'response', http: 429 }], 'error_code', 'http_429'],
    [[request, ok, chunk(prefix + frame(payload([card], ['c', 'r1']))), end('eof')], 'rich_content', '22 array(1){0:string(2)}'],
  ]) {
    const { heardAt, ...choice } = capture(steps, { cid: 'c', rid: 'r0' }).choose();
    assert.deepEqual(choice, { source: 'dom', reason, detail });
  }
});

test('只有唯一、有效且完整的捕获更新跨轮锚点，歧义或无效时保留之前的，下一轮正常捕获', () => {
  const first = capture(whole('一', ['c', 'r1'])).anchor();
  assert.deepEqual({ ...first }, { cid: 'c', rid: 'r1' });
  for (const steps of [
    // 先读到另一个会话的响应，随后才见到真正的请求。
    [request, ok, chunk(body('别的', ['other', 'r9'])), request],
    whole('别的会话', ['other', 'r9']),
    [request, ok, chunk(body('一', ['c', 'r1']) + frame(payload([], ['c', 'r2']))), end('eof')],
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

test('禁止重试的错误码一出现就保留，后来的错误码不能覆盖，临时故障可以被覆盖', () => {
  const code = (...codes) => capture([request, ok, chunk(prefix + codes.map(item => frame(failed(item))).join('')), end('eof')]).summary().errorCode;
  for (const fatal of [1037, 1050, 1052, 1060]) {
    assert.equal(code(fatal, 1013), fatal);
    assert.equal(code(1013, fatal), fatal);
    assert.equal(code(1013, fatal, 1013), fatal);
  }
});

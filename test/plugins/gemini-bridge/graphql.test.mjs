import assert from 'node:assert/strict';
import { test } from 'node:test';
import { channelFrame, rework, round, start, uplink } from './graphql-fixture.mjs';
import { extract } from './stream-fixture.mjs';

const graphqlParser = extract('graphqlParser', {});
const createCapture = extract('createCapture', { Date, maxStream: 1e7, maxText: 512 * 1024, graphqlParser, citations: extract('citations', {}),
  streamParser: extract('streamParser', { TextDecoder }) });
const googleVerdict = extract('googleVerdict', {});
const rounds = [round(1), round(2)];
const [seven, rich] = rounds;
const claimOf = ({ start }) => ({ subscription: start.subscriptionId, turn: start.clientTurnId });

const request = claim => ({ type: 'request', via: 'xhr', known: true, claim });
const ok = { type: 'response', http: 200 };
const end = reason => ({ type: 'end', end: reason });
// 依次交给控制侧，被拒收后与探针一样不再发。
function capture(pieces, { claim = claimOf(seven), after = [], previous } = {}) {
  const item = createCapture('k', previous);
  let bytes = 0;
  const steps = [request(claim), ok, ...pieces.map(data => ({ type: 'chunk', data, bytes: bytes += data.length })), ...after];
  steps.every(step => item.receive({ key: 'k', ...step }));
  return item;
}
const plain = value => JSON.parse(JSON.stringify(value));
const text = '甲😀乙 👩‍👩‍👧\n\n```js\nx\n```';
const withText = (sample, text) => rework(sample.response, ({ data }) => {
  for (const item of data.generate.turn.response.modelResponses) item.textResponse.text = text;
});

test('两份真实采样按原来的分块重放，正文逐字等于 Markdown 原文，来源是网络', () => {
  for (const sample of rounds) {
    const item = capture(sample.pieces, { claim: claimOf(sample) });
    assert.deepEqual(plain(item.choose()), { source: 'network', text: sample.text });
    const { status, completed, end, cid, rid, truncated, transport, frames, claim, bytes } = item.summary();
    assert.deepEqual([status, completed, end, truncated, transport, bytes], ['captured', true, 'eof', false, 'graphql', sample.response.length]);
    assert.equal(frames, sample.response);
    assert.deepEqual(claim, claimOf(sample));
    assert.deepEqual(plain(item.anchor()), { cid, rid });
  }
  assert.match(rich.text, /^\* \*\*数学属性[\s\S]*```text\n[\s\S]*\| :--- \| :--- \|/);
});

test('任意切分结果相同：切在长度数字、帧中间和代理对中间，长度按 UTF-16 码元计', () => {
  const response = withText(seven, text);
  assert.ok(response.includes('😀'));
  const surrogate = response.indexOf('😀') + 1;
  for (const pieces of [response.split(''), [response], [response.slice(0, 1), response.slice(1)],
    [response.slice(0, surrogate), response.slice(surrogate)], rich.response.match(/[\s\S]{1,777}/g)]) {
    const sample = pieces.join('') === rich.response ? rich : { ...seven, text };
    assert.deepEqual(plain(capture(pieces, { claim: claimOf(sample) }).choose()), { source: 'network', text: sample.text });
  }
});

test('两个正文字段都支持，textResponse 优先，为空字符串时取 markdownResponse', () => {
  for (const [textResponse, markdownResponse, expected] of [[null, '* 甲', '* 甲'], [{ text: '乙' }, '* 甲', '乙'], [{ text: '' }, '* 甲', '* 甲']]) {
    const response = rework(seven.response, ({ data }) => {
      for (const item of data.generate.turn.response.modelResponses) Object.assign(item, { textResponse, markdownResponse });
    });
    assert.equal(capture([response]).choose().text, expected);
  }
});

test('同一通道里别的订阅、同名订阅的旧轮次都不算本轮', () => {
  const others = channelFrame([0, [{ subscriptionId: 'T', event: { payloadJson: '坏的' } }, { subscriptionId: 'T', complete: {} }]]);
  assert.equal(capture([others + seven.response]).choose().text, '7');
  assert.deepEqual(plain(capture([rich.response]).choose()), { source: 'dom', reason: 'ambiguous', detail: 'other_turn' });
});

test('下行断开后同一通道重连，从新的帧边界接着读，重发的数组不重复处理', () => {
  const cut = seven.pieces.slice(0, 5).join('').length;
  const early = seven.response.slice(0, cut + 40), late = seven.pieces.slice(4).join('');
  const item = capture([early], { after: [end('eof')] });
  assert.deepEqual(plain(item.choose()), { source: 'dom', reason: 'truncated', detail: 'partial_frame' });
  for (const step of [ok, { type: 'chunk', data: late }]) item.receive({ key: 'k', ...step });
  assert.deepEqual(plain(item.choose()), { source: 'network', text: '7' });
});

// 每一种退回 DOM 的情形和它的原因码。
const edit = change => rework(seven.response, ({ data, ...rest }, i) => change(data.generate, i, rest));
const errors = rework(seven.response, (payload, i) => { if (i === 6) payload.errors = [{ message: 'x', extensions: { status: 'INTERNAL' } }]; });
const candidates = (generate, change) => generate.turn.response.modelResponses.forEach(change);
for (const [name, reason, detail, pieces, options] of [
  ['发送窗口内有两个 start', 'ambiguous', 'multiple_requests', [], { after: [request(claimOf(rich))] }],
  ['完整收完后又来一个 start', 'ambiguous', 'multiple_requests', seven.pieces, 'second'],
  ['拿不到订阅编号', 'ambiguous', 'no_subscription', [], { claim: {} }],
  ['拿不到轮次编号', 'ambiguous', 'no_turn', [], { claim: { subscription: 'S' } }],
  ['会话或请求编号中途变了', 'ambiguous', 'mixed_ids', [edit((generate, i) => { if (i === 3) generate.requestId = 'REQ_9'; })]],
  ['断在半帧', 'truncated', 'partial_frame', [seven.response.slice(0, -9)], { after: [end('eof')] }],
  ['下行中途出错', 'truncated', 'error', seven.pieces.slice(0, 4), { after: [end('error')] }],
  ['长度不是数字', 'unparsable', 'length', [seven.pieces[0], 'abc\n[]']],
  ['长度对不上', 'unparsable', 'frame', [seven.pieces[0], '4\n[1,2]']],
  ['数组形状变了', 'unparsable', 'part', [channelFrame({ id: 1 })]],
  ['订阅消息形状变了', 'unparsable', 'event', [rework(seven.response, () => {}, [{ closed: {} }])]],
  ['GraphQL 结果读不懂', 'unparsable', 'payload', [channelFrame([3, [{ subscriptionId: 'S', event: { payloadJson: '{' } }]])]],
  ['GraphQL 结果没有 generate', 'unparsable', 'payload', [rework(seven.response, payload => { payload.data = {}; })]],
  ['选中编号对不上候选', 'unparsable', 'candidate_mismatch', [edit(generate => { candidates(generate, item => { item.responseId = 'CAN_9'; }); })]],
  ['有候选却没有选中编号', 'unparsable', 'candidate_mismatch', [edit(generate => { generate.turn.response.selectedResponseId = null; })]],
  ['正文不是文字', 'unparsable', 'candidate', [edit(generate => { candidates(generate, item => { item.textResponse = { text: ['7'] }; }); })]],
  ['缺少 complete，下行已断', 'incomplete', 'not_completed', [rework(seven.response, () => {}, [])], { after: [end('eof')] }],
  ['缺少 complete，下行还开着', 'incomplete', 'still_open', [rework(seven.response, () => {}, [])]],
  ['没有 COMPLETED 阶段', 'incomplete', 'not_completed', [edit((generate, i) => i < 6)]],
  ['STREAMING 阶段没有标完成', 'incomplete', 'not_completed', [edit((generate, i) => i < 3 || i === 6)]],
  ['候选始终没有 STATE_COMPLETE', 'incomplete', 'not_completed',
    [edit(generate => { candidates(generate, item => { item.completeness.state = 'STATE_PARTIAL'; }); })]],
  ['始终没有 finalResponse', 'incomplete', 'not_completed', [edit(generate => { generate.turn.response.finalResponse = false; })]],
  ['终态换成没有自己完成标记的候选', 'incomplete', 'not_completed', [edit((generate, i) => {
    if (i < 6) return;
    const { response } = generate.turn;
    response.modelResponses.push({ ...response.modelResponses[0], responseId: 'CAN_9', textResponse: { text: '另一个候选' } });
    response.selectedResponseId = 'CAN_9';
  })]],
  ['两个正文字段都是空字符串', 'incomplete', 'empty_text',
    [edit(generate => { candidates(generate, item => { Object.assign(item, { textResponse: { text: '' }, markdownResponse: '' }); }); })]],
  ['正文为空', 'incomplete', 'empty_text', [withText(seven, ' \n')]],
  ['generate.error 非空', 'error_code', 'generate_error', [edit((generate, i) => { if (i === 6) generate.error = { code: 13, bardErrorCode: 1013 }; })]],
  ['generate.error 非空且不带轮次编号', 'error_code', 'generate_error',
    [edit((generate, i) => { if (i === 6) Object.assign(generate, { error: { code: 13 }, clientTurnId: null, turn: null }); })]],
  ['GraphQL 有 errors', 'error_code', 'graphql_errors', [errors]],
  ['网页判为失败的阶段', 'error_code', 'response_failed', [edit((generate, i) => { if (i === 6) generate.phase = 'FAILED'; })]],
  ['回答被中止', 'error_code', 'response_failed', [edit(generate => { generate.turn.response.responseAborted = true; })]],
  ['下行被拒', 'error_code', 'http_400', [], { after: [{ type: 'response', http: 400 }] }],
  ['候选带未知内容', 'rich_content', 'attachments.miniApps; hotlineCardContent', [edit(generate => {
    candidates(generate, item => { item.attachments.miniApps = [{ 机密: '值' }]; item.hotlineCardContent = { a: 1 }; });
  })]],
]) test('退回 DOM：' + name, () => {
  const item = capture(pieces, options === 'second' ? {} : options);
  if (options === 'second') item.receive({ key: 'k', ...request(claimOf(seven)) });
  const { heardAt, ...choice } = item.choose();
  assert.deepEqual(choice, { source: 'dom', reason, detail });
  const { completed, errorCode } = item.summary();
  assert.ok(['incomplete', 'rich_content', 'error_code'].includes(reason) || !completed);
  assert.equal(errorCode, undefined);
});

test('题文证据只认本轮唯一的 start，不进结果；还没看到请求时先不下结论', () => {
  const asked = (steps, text = '题文') => {
    const item = createCapture('k');
    for (const step of steps) item.receive({ key: 'k', ...step });
    assert.doesNotMatch(JSON.stringify(item.summary()), /题文/);
    return item.asked(text);
  };
  const mine = { ...request(claimOf(seven)), question: '题文' };
  assert.equal(asked([]), undefined);
  assert.equal(asked([mine]), true);
  assert.equal(asked([mine], '题'), false);
  assert.equal(asked([request(claimOf(seven))]), false);
  assert.equal(asked([mine, mine]), false);
  assert.equal(asked([{ ...mine, known: false }]), false);
  assert.equal(asked([{ ...mine, claim: { subscription: 'S' } }]), false);
  assert.equal(asked([{ type: 'request', via: 'fetch', known: true, question: '题文' }]), false);
  assert.equal(asked([mine, ok, { type: 'chunk', data: rich.response }]), false);
});

// 以下错误帧都是在真实采样上改出来的合成帧，不是真实错误样本，字段位置和含义取自页面代码。
const status = value => ({ __sm__: { status: [[value]] } });
const read = (change, tail) => {
  const { errors, matched } = capture([rework(seven.response, change, tail)]).summary();
  return { errors: plain(errors), matched };
};
const last = change => (payload, i) => { if (i === 5) change(payload, payload.data.generate); return i < 6; };
const generated = error => last((_, generate) => Object.assign(generate, { phase: 'FAILED', error }));
const refused = extensions => last(payload => { payload.errors = [{ message: '合成', extensions }]; });
const bardInfo = code => [{ '@type': 'type.googleapis.com/assistant.boq.bard.application.BardErrorInfo', code }];

test('合成错误帧：各层错误码分开记，写法统一，不合并成一个数字', () => {
  const quota = { reason: 'X', domain: 'assistant.boq.bard.application.BardErrorCode', '@type': 'type.googleapis.com/google.rpc.ErrorInfo' };
  for (const [change, tail, expected] of [
    [generated({ code: 14, bardErrorCode: 1014, message: '合成' }), [], [{ layer: 'generate', codes: ['UNAVAILABLE'], bardErrorCodes: [1014] }]],
    [generated({ code: 'unavailable', bardErrorCode: 1000 }), [], [{ layer: 'generate', codes: ['UNAVAILABLE'], bardErrorCodes: [] }]],
    [generated({ code: null, bardErrorCode: '1037' }), [], [{ layer: 'generate', codes: [], bardErrorCodes: [1037] }]],
    [generated({ message: '合成' }), [], [{ layer: 'generate', codes: [], bardErrorCodes: [] }]],
    [refused({ status: 'UNAVAILABLE' }), [], [{ layer: 'graphql', codes: ['UNAVAILABLE'], bardErrorCodes: [] }]],
    [refused({ status: { code: 8, details: bardInfo('USER_OUT_OF_QUERIES_QUOTA') } }), [],
      [{ layer: 'graphql', codes: ['RESOURCE_EXHAUSTED'], bardErrorCodes: ['USER_OUT_OF_QUERIES_QUOTA'] }]],
    [refused({ status: { status: 'INTERNAL', details: [{ ...quota, metadata: { bard_error_code: '1060' } }] } }), [],
      [{ layer: 'graphql', codes: ['INTERNAL'], bardErrorCodes: [1060, 'X'] }]],
    [() => {}, [status({ error: { code: 14, status: 'UNAVAILABLE', details: bardInfo(1155) } })],
      [{ layer: 'channel', codes: ['UNAVAILABLE'], bardErrorCodes: [1155], late: true }]],
    [last(() => {}), [status([14, '合成'])], [{ layer: 'channel', codes: ['UNAVAILABLE'], bardErrorCodes: [] }]],
    [last(() => {}), [status([14, '合成', [['type', '字节']]])], [{ layer: 'channel', codes: ['UNAVAILABLE'], bardErrorCodes: ['UNDECODED'] }]],
    [last(() => {}), [status([0]), status([]), status({ error: { code: 0 } }), status({ error: { status: 'OK' } })], []],
    // 同一处有几个值就记几个，互相矛盾的也留着。
    [last(() => {}), [status({ error: { code: 14, status: 'INTERNAL', details: [...bardInfo(1014), ...bardInfo(1037)] } })],
      [{ layer: 'channel', codes: ['UNAVAILABLE', 'INTERNAL'], bardErrorCodes: [1014, 1037] }]],
    [last(() => {}), [status({ error: { code: 0, status: 'UNAVAILABLE' } })], [{ layer: 'channel', codes: ['OK', 'UNAVAILABLE'], bardErrorCodes: [] }]],
    [refused({ code: 1037, bardErrorCode: 1014, status: { code: 14, status: 'INTERNAL', details: bardInfo(1060) } }), [],
      [{ layer: 'graphql', codes: ['UNAVAILABLE', 'INTERNAL', 1037], bardErrorCodes: [1060, 1014] }]],
    // 几层各报各的，重复的只记一次。
    [last((payload, generate) => {
      payload.errors = [{ extensions: { status: 'INTERNAL' } }, { extensions: { status: 'INTERNAL' } }];
      generate.error = { code: 14 };
    }), [status([13])], [{ layer: 'graphql', codes: ['INTERNAL'], bardErrorCodes: [] }, { layer: 'generate', codes: ['UNAVAILABLE'], bardErrorCodes: [] }, { layer: 'channel', codes: ['INTERNAL'], bardErrorCodes: [] }]],
  ]) assert.deepEqual(read(change, tail), { errors: expected, matched: true });
});

test('合成错误帧：别的订阅的错误不记，别的轮次的错误按归属不明处理，也不记', () => {
  const event = generate => ({ event: { payloadJson: JSON.stringify({ data: { generate }, errors: [{ extensions: { status: 'UNAVAILABLE' } }] }) } });
  const other = event({ clientTurnId: '别的轮次', error: { code: 14, bardErrorCode: 1037 } });
  assert.deepEqual(read(last(() => {}), [{ subscriptionId: 'T', ...other }]).errors, []);
  const item = capture([rework(seven.response, last(() => {}), [other])]).summary();
  assert.deepEqual([item.status, item.reason, plain(item.errors)], ['ambiguous', 'other_turn', []]);
  // 只有不带轮次编号的报错时，不能证明本轮已送达。
  assert.equal(capture([rework(seven.response, () => false, [event({ error: { code: 14 } })])]).summary().matched, undefined);
});

test('新传输的错误映射：临时故障、禁止重试和未确认', () => {
  const list = value => [value ?? []].flat();
  const verdict = (...errors) => googleVerdict(errors.map(([codes, bardErrorCodes, late]) => ({ codes: list(codes), bardErrorCodes: list(bardErrorCodes), late })));
  for (const [expected, ...cases] of [
    [undefined, []],
    ['temporary', [['UNAVAILABLE']], [['DEADLINE_EXCEEDED']], [[undefined, 1014]], [[undefined, 1004]], [['UNAVAILABLE', 1014]], [['UNAVAILABLE'], ['DEADLINE_EXCEEDED']]],
    ['thinking', [['RESOURCE_EXHAUSTED', 1037]], [[undefined, 'USER_OUT_OF_THINKING_PROMPT_QUOTA']], [['UNAVAILABLE'], ['UNAVAILABLE', 1037]], [['INTERNAL', 1037], ['UNAVAILABLE']],
      [[undefined, 1037], [undefined, 1060]], [['INTERNAL', 1037, true]]],
    ['quota', [[undefined, 1030]], [[undefined, 'USER_OUT_OF_QUERIES_QUOTA']]],
    ['storage', [[undefined, 1031]]],
    ['mode', [['INVALID_ARGUMENT', 1050]], [[undefined, 'MISMATCHED_BARD_MODE']]],
    ['region', [['FAILED_PRECONDITION', 1060]], [[undefined, 'NOT_AVAILABLE_IN_LOCATION']]],
    ['account', [[undefined, 1033]], [[undefined, 1061]], [[undefined, 'REQUIRES_ACTIVITY_ON']]],
    // 与对象自带属性同名的未知码也不能认成临时故障。
    ['unconfirmed', [[undefined, 'constructor']], [['UNAVAILABLE', 'toString']]],
    // 1052 在页面代码里没有。1013 只是通用 INTERNAL。1155 是过载，页面自己也不重试。
    ['unconfirmed', [[undefined, 1052]], [['INTERNAL']], [['INTERNAL', 1013]], [[undefined, 1013]], [['UNAVAILABLE', 1155]], [['UNAVAILABLE', 'UNDECODED']], [[]],
      [['INTERNAL'], ['UNAVAILABLE']], [['UNAVAILABLE'], ['INTERNAL']], [['CANCELLED']], [['UNKNOWN']], [['ABORTED']], [['RESOURCE_EXHAUSTED']], [['UNAUTHENTICATED']]],
    // 同一条错误里有几个值：有禁止码就按最先出现的，否则只要不是同一种临时故障就不确认。
    ['thinking', [[['UNAVAILABLE', 'INTERNAL'], [1014, 1037]]], [[undefined, [1037, 1060]]]],
    ['unconfirmed', [[['UNAVAILABLE', 'INTERNAL']]], [[['OK', 'UNAVAILABLE']]], [['UNAVAILABLE', [1014, 1155]]], [['UNAVAILABLE', 1004]]],
    [undefined, [['INTERNAL', 1013, true]], [['UNAVAILABLE', undefined, true]]],
  ]) for (const errors of cases) assert.equal(verdict(...errors), expected, JSON.stringify(errors));
});

test('合成错误帧：错误原因和捕获是否完整分开记，收到订阅结束、没有半帧和缺口才算收完整', () => {
  const temporary = generated({ code: 14 });
  const banned = status({ error: { code: 8, details: bardInfo(1037) } }), done = { complete: {} };
  const whole = rework(seven.response, temporary, [done]);
  const more = rework(seven.response, temporary, [done, banned]), half = more.slice(0, -20);
  const frames = text => text.split(/(?=\b\d+\n\[\[)/);
  const again = [ok, { type: 'chunk', data: frames(more).at(-1) }];
  for (const [name, pieces, after, expected, verdict = 'temporary'] of [
    ['收完整', [whole], [], ['truncated', 'not_completed', true]],
    ['没有结束', [rework(seven.response, temporary, [])], [], ['truncated', 'still_open', false]],
    ['没有结束，下行已断', [rework(seven.response, temporary, [])], [end('eof')], ['truncated', 'not_completed', false]],
    ['结束后断在半帧', [half], [end('eof')], ['truncated', 'partial_frame', false]],
    ['结束后还有半帧', [half], [], ['truncated', 'still_open', false]],
    ['半帧补齐', [half, more.slice(-20)], [], ['truncated', 'not_completed', true], 'thinking'],
    ['半帧丢在重连里', [half], [end('error'), ok], ['truncated', 'still_open', false]],
    ['重连补发了半帧', [half], [end('error'), ...again], ['truncated', 'not_completed', true], 'thinking'],
    ['中间少一个数组', [frames(whole).toSpliced(3, 1).join('')], [], ['truncated', 'not_completed', false]],
    ['中间有一条事件读不懂', [rework(seven.response, temporary, [{ event: { payloadJson: '{"data":{"unknownResult":{}}}' } }, done])], [], ['unparsable', 'payload', false]],
    ['中间有一条只带 errors 的事件', [rework(seven.response, temporary, [{ event: { payloadJson: '{"data":null,"errors":[{"extensions":{"status":"UNAVAILABLE"}}]}' } }, done])], [],
      ['truncated', 'not_completed', true]],
    ['后面读不懂', [frames(whole).slice(0, -1).join('') + 'abc'], [], ['unparsable', 'length', false]],
  ]) {
    const item = capture(pieces, { after }), { status, reason, settled, failure, errors } = item.summary();
    assert.deepEqual([status, reason, settled], expected, name);
    assert.deepEqual([failure, googleVerdict(errors)], ['generate_error', verdict], name);
    assert.deepEqual(plain(item.choose()), { source: 'dom', reason: 'error_code', detail: failure }, name);
  }
});

test('原始帧超过上限时留最近的，每轮读取量仍受同一上限', () => {
  const noise = channelFrame([1, ['噪'.repeat(600_000)]]);
  const item = capture([noise, seven.response]);
  assert.equal(item.summary().frames.length, 512 * 1024);
  assert.ok(item.summary().frames.endsWith(seven.response));
  const over = capture(Array(20).fill(noise));
  assert.deepEqual(plain(over.choose()), { source: 'dom', reason: 'truncated', detail: 'limit' });
});

// 探针：假 XHR 不联网，只核对认领和读取。
const base = 'https://geminiweb-pa.clients6.google.com/v1/executeGraphqlStream?VER=8';
function setup(t) {
  class XMLHttpRequest extends EventTarget {
    text = '';
    code = 200;
    get responseText() { return this.text; }
    get status() { return this.code; }
    open() {}
    send(...args) { this.sent = args; return 'sent'; }
    fire(type, text = '', code = 200) {
      Object.assign(this, { text: code ? this.text + text : '', code });
      this.dispatchEvent(new Event(type));
    }
  }
  const page = { fetch: async () => new Response('x'), XMLHttpRequest, EventTarget, Promise, Response, Request, URL, setTimeout, clearTimeout,
    document: { baseURI: 'https://gemini.google.com/app' }, location: { origin: 'https://gemini.google.com' } };
  const messages = [];
  const probe = extract('installProbe', { URL, URLSearchParams })(page, 60_000, message => { messages.push(plain(message)); return true; });
  t.after(() => probe.disarm());
  const call = (method, channel, body, url = base) => {
    const xhr = new page.XMLHttpRequest();
    xhr.open(method, url + (channel ? '&SID=' + channel : ''));
    assert.equal(xhr.send(body), 'sent');
    assert.deepEqual(xhr.sent, [body]);
    return xhr;
  };
  return { page, probe, call, messages, take: () => messages.splice(0),
    heard: () => messages.filter(message => message.type === 'chunk').map(message => message.data).join('') };
}
const ids = { subscriptionId: 'S', clientTurnId: '轮&次=1' };

test('点击前打开的下行由本轮 start 按通道接管，别的通道和别的操作不读', t => {
  const { probe, call, messages, heard, take } = setup(t);
  const mine = call('GET', 'A'), other = call('GET', 'B');
  mine.fire('progress', '先到');
  assert.deepEqual(messages, []);
  probe.arm('k');
  call('POST', undefined, 'count=0');
  call('POST', 'A', uplink({ sessionRequest: { initialRequest: {} } }));
  call('POST', 'A', uplink(start(ids, { operationName: '别的订阅' })));
  mine.fire('progress', '仍不读');
  assert.deepEqual(messages, []);
  call('POST', 'A', uplink({ sessionRequest: {} }, start(ids)));
  assert.deepEqual(take(), [{ key: 'k', type: 'request', via: 'xhr', known: true, claim: { subscription: 'S', turn: '轮&次=1' } }]);
  call('POST', 'A', uplink({ sessionRequest: { disconnect: {} } }));
  other.fire('progress', '别的通道');
  mine.fire('readystatechange', '😀正文');
  assert.equal(heard(), '先到仍不读😀正文');
  // 网页中止请求时先有状态码为 0 的 readystatechange。
  mine.fire('readystatechange', '', 0);
  mine.fire('abort', '', 0);
  assert.deepEqual(messages.slice(2), [{ key: 'k', type: 'end', end: 'abort' }]);
  take();
  const again = call('GET', 'A');
  again.fire('load', '重连');
  assert.deepEqual(messages.map(({ type, http, data, end }) => http ?? data ?? end ?? type), [200, '重连', 'eof']);
  probe.disarm();
  call('GET', 'A').fire('load', '本轮之后');
  assert.equal(heard(), '重连');
});

test('一次上行里两个 start、读不懂的 start 和没有通道的 start 都如实上报，只报两个编号和用户消息', async t => {
  const { page, probe, call, take } = setup(t);
  probe.arm('k');
  const claims = () => take().map(message => message.claim);
  call('POST', 'A', uplink(start(ids), start({ ...ids, subscriptionId: 'T' })));
  assert.deepEqual(claims().map(claim => claim.subscription), ['S', 'T']);
  call('POST', 'A', 'req0___data__=' + encodeURIComponent('{"start":机密'));
  call('POST', undefined, uplink(start(ids)));
  assert.deepEqual(claims(), [{}, { turn: ids.clientTurnId }]);
  call('POST', 'A', uplink(start(ids, { variablesJson: '{"input":{"request":{"query":{"text":"题文"},"botguardResponse":"机密"}}}' })));
  assert.deepEqual(take(), [{ key: 'k', type: 'request', via: 'xhr', known: true, claim: { subscription: 'S' }, question: '题文' }]);
  // 主机、路径不符的不看，fetch 和普通页面请求也不看。
  call('POST', undefined, uplink(start(ids)), 'https://gemini.google.com/v1/executeGraphqlStream?SID=A');
  call('POST', undefined, uplink(start(ids)), 'https://geminiweb-pa.clients6.google.com/v1/executeGraphqlStreamX?SID=A');
  await page.fetch(base + '&SID=A', { method: 'POST', body: uplink(start(ids)) });
  assert.deepEqual(claims(), []);
});

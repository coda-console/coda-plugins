import assert from 'node:assert/strict';
import { test } from 'node:test';
import { candidate, extract, failed, frame, payload, prefix } from './stream-fixture.mjs';

const streamParser = extract('streamParser', { TextDecoder });
const encode = text => new TextEncoder().encode(text);

// 按给定大小切字节，1 就是每个字节一个 chunk。
function parse(text, size = Infinity, limit = 1e7) {
  const parser = streamParser(limit), bytes = typeof text === 'string' ? encode(text) : text;
  for (let i = 0; i < bytes.length; i += size) if (!parser.push(bytes.subarray(i, i + size))) break;
  parser.finish();
  const { candidates, ...rest } = parser.result;
  return { ...rest, candidates: [...candidates].map(([rcid, item]) => ({ rcid, ...item })) };
}

const rich = '# 标题 😀\n\n- 列表 👩‍👩‍👧\n\n```js\nconst 甲 = "\\u0022";\n```\n';
const stream = prefix + frame(['di', 58], ['af.httprm', 58, '-7212', 14]) +
  frame(payload([candidate('rc_1', '# 标')])) +
  frame(payload([candidate('rc_1', rich, { done: true, thoughts: '思考 🤔' })])) + frame(['e', 4, null, null, 131]);
const answer = { rcid: 'rc_1', text: rich, thoughts: '思考 🤔', completed: true };

test('任意切分都得到同样的结果：多字节字符跨 chunk、半帧、一个 chunk 多帧、emoji 和汉字按 UTF-16 计长', () => {
  for (const size of [1, 2, 3, 7, 64, Infinity])
    assert.deepEqual(parse(stream, size), { cid: 'c_1', rid: 'r_1', candidates: [answer] }, String(size));
  // XHR 交来的是已解码的文字，按码元切开代理对也一样。
  const parser = streamParser(1e7);
  for (const unit of stream.split('')) assert.ok(parser.push(unit));
  parser.finish();
  assert.deepEqual({ ...parser.result.candidates.get('rc_1') }, { text: rich, thoughts: '思考 🤔', completed: true });
  assert.equal(parse(stream.slice(prefix.length)).candidates[0].text, rich);
});

test('半帧到齐之前不产生结果', () => {
  const parser = streamParser(1e7);
  const first = frame(payload([candidate('rc_1', '完整')]));
  parser.push(first.slice(0, -5));
  assert.equal(parser.result.candidates.size, 0);
  parser.push(first.slice(-5));
  assert.equal(parser.result.candidates.get('rc_1').text, '完整');
});

test('按候选保存全文快照，后帧改写或缩短前文时以后帧为准，不拼接', () => {
  const texts = ['第一段 \\*', '第一段 *重点*\n```', '第一段'];
  const { candidates } = parse(texts.map((text, i) => frame(payload([candidate('rc_1', text, { done: i === 2 })]))).join(''), 5);
  assert.deepEqual(candidates, [{ rcid: 'rc_1', text: '第一段', thoughts: undefined, completed: true }]);
  // 正文出现前的思考帧可以没有正文，之后没带思考时保留已有思考。
  const thinking = candidate('rc_1', null, { thoughts: '想' });
  thinking[1] = null;
  assert.deepEqual(parse(frame(payload([thinking])) + frame(payload([candidate('rc_1', '正文', { done: true })]))).candidates,
    [{ rcid: 'rc_1', text: '正文', thoughts: '想', completed: true }]);
});

test('多个候选分开保存，不互相补尾', () => {
  const { candidates } = parse(frame(payload([candidate('rc_1', '甲'), candidate('rc_2', '乙')])) +
    frame(payload([candidate('rc_2', '乙二', { done: true })])), 9);
  assert.deepEqual(candidates.map(({ rcid, text, completed }) => [rcid, text, completed]), [['rc_1', '甲', false], ['rc_2', '乙二', true]]);
});

test('卡片正文取后备位置，未知字段忽略', () => {
  const card = 'http://googleusercontent.com/card_content/0';
  assert.equal(parse(frame(payload([candidate('rc_1', card, { card: '卡片正文' })]))).candidates[0].text, '卡片正文');
  assert.equal(parse(frame(payload([candidate('rc_1', card)]))).candidates[0].text, card);
  const extra = candidate('rc_1', '正文');
  extra[90] = { 新字段: [1, { a: null }] };
  const part = ['wrb.fr', null, JSON.stringify([{ x: 1 }, ['c', 'r'], 7, 'y', [extra], { 26: 'z' }]), 'more', { b: 2 }];
  assert.equal(parse(frame(part)).candidates[0].text, '正文');
  // 稀疏字段包可以落在候选列表的位置上，它的键是更靠后的字段号。
  const sparse = ['wrb.fr', null, JSON.stringify([null, ['c', 'r'], null, null, { 26: '标记' }])];
  // 不带候选的帧各带一种已知控制字段：会话编号、工具名、保存标记、状态码。
  const tool = ['wrb.fr', null, JSON.stringify([null, null, null, null, null, null, [null, ['data_analysis_tool']]])];
  const saved = ['wrb.fr', null, JSON.stringify([...Array(25).fill(null), '标记'])];
  assert.equal(parse(frame(part) + frame(sparse) + frame(tool) + frame(saved) + frame(['wrb.fr', null, null, null, null, [8]])).issue, undefined);
});

for (const code of [1013, 1037, 1050, 1052, 1060]) test('流内错误码 ' + code, () => {
  const result = parse(prefix + frame(payload([], ['c_1', 'r_1'])) + frame(failed(code)), 11);
  assert.equal(result.errorCode, code);
  assert.equal(result.issue, undefined);
});

test('未知形状停止解析，保留原因和原始片段，不猜正文', () => {
  const good = frame(payload([candidate('rc_1', '已读')]));
  const inner = data => frame(['wrb.fr', null, typeof data === 'string' ? data : JSON.stringify(data)]);
  for (const [issue, text, sample] of [
    ['length', '<!doctype html><p>', '<!doctype'], ['length', good + 'abc\n[]', 'abc'],
    ['frame', '5\n[1,2]', '[1,2'], ['frame', frame().replace('[]', '{}'), '{}'],
    ['part', frame('text'), 'text'], ['payload', inner('[1,'), '[1,'],
    ['candidates', inner([null, null, null, null, 'x']), 'x'],
    ['candidate', inner([null, null, null, null, [[5, ['a']]]]), '[5'],
    ['candidate', inner([null, null, null, null, [['rc_1', [{ text: 'a' }]]]]), 'rc_1'],
    ['empty', prefix + frame(['di', 1]), ")]}'"], ['empty', '', ''],
  ]) {
    const result = parse(text);
    assert.equal(result.issue, issue, text);
    assert.ok(result.fragment.includes(sample), text);
    assert.ok(result.fragment.length <= 2048);
  }
});

test('先有可识别的完整候选，后面的正文帧变形或缺字段时是无法解析，不拿旧快照当最终正文', () => {
  const good = frame(payload([candidate('rc_1', '旧快照', { done: true })]));
  const inner = data => frame(['wrb.fr', null, JSON.stringify(data)]);
  const list = (...items) => inner([null, ['c_1', 'r_1'], null, null, items]);
  for (const [issue, later] of [
    ['candidate', list({ id: 'rc_1', text: '变形' })], ['candidate', list(null)], ['candidate', list([null, ['变形']])],
    ['candidate', list(['rc_1', null, null, null, null, null, null, null, [2]])], ['candidate', list(['rc_1', { 0: '变形' }])],
    ['candidate', list(['rc_1', []])], ['candidate', list(['rc_1', ['正文'], null, null, null, null, null, null, 2])],
    ['candidate', list(candidate('rc_2', '正文'), ['rc_1', null])],
    ['candidates', inner([null, ['c_1', 'r_1'], null, null, { 0: '变形' }])], ['ids', inner([null, { cid: '变形' }, null, null, []])],
    ['payload', inner({ text: '变形' })], ['payload', inner([null, null, null, null, null, ['变形']])],
    ['payload', inner([null, [], null, null, []])], ['payload', inner([null, ['', null], null, null, []])],
    ['payload', inner([null, null, null, null, null, null, []])], ['payload', inner(Array(25).fill(null).concat([['变形']]))],
    ['payload', frame(['wrb.fr', null, [JSON.stringify([null, ['c_1', 'r_1'], null, null, [candidate('rc_1', '变形', { done: true })]])]])],
    ['payload', frame(['wrb.fr', null, null, null, null, []])], ['payload', frame(['wrb.fr', null, null, null, null, ['变形']])],
    ['payload', frame(['wrb.fr', null, null])], ['payload', frame(['wrb.fr', null, { text: '变形' }])], ['payload', frame(['新类型', { text: '变形' }])],
  ]) {
    const result = parse(good + later);
    assert.equal(result.issue, issue, later);
    assert.ok(result.fragment && later.includes(result.fragment.trim()), later);
  }
});

test('带 "0" 键的对象不能当成数组：状态、错误码、编号、完成标记和正文都按无法解析处理', () => {
  const good = frame(payload([candidate('rc_1', '正文', { done: true })]));
  const status = value => frame(['wrb.fr', null, null, null, null, value]);
  const list = item => frame(['wrb.fr', null, JSON.stringify([null, ['c_1', 'r_1'], null, null, [item]])]);
  for (const [issue, later] of [
    ['status', status({ 0: 8 })], ['status', status({ 0: 13, 2: [[0, [1013]]] })], ['status', status([13, null, { 0: [0, [1013]] }])],
    ['status', status([13, null, [{ 1: [1013] }]])], ['status', status([13, null, [['type', { 0: 1013 }]]])],
    ['status', status([13, null, [['type', ['1013']]]])],
    ['ids', frame(['wrb.fr', null, JSON.stringify([null, { 0: 'c_1', 1: 'r_1' }, null, null, []])])],
    ['candidate', list(['rc_1', { 0: '正文' }])], ['candidate', list({ 0: 'rc_1', 1: ['正文'] })],
    ['candidate', list(['rc_1', ['正文'], null, null, null, null, null, null, { 0: 2 }])],
    ['candidate', list(Object.assign(candidate('rc_1', '正文', { done: true }), { 37: [{ 0: '思考' }] }))],
  ]) {
    const result = parse(good + later);
    assert.equal(result.issue, issue, later);
    assert.equal(result.errorCode, undefined);
  }
});

test('候选里只有白名单字段且形状相符才算纯文本，其余非空字段都记下字段号和形状，不记内容', () => {
  const rich = (fields, text = '正文') => {
    const item = Object.assign(candidate('rc_1', text, { done: true, thoughts: '想 https://example.test/' }), fields);
    return parse(frame(payload([item]))).candidates[0].rich;
  };
  const block = (index, value) => Object.assign(Array(index).fill(null), { [index]: value });
  for (const fields of [{}, { 9: '', 21: [], 24: {} }, { 12: [null, [], [['']], { 87: [null] }] }, { 1: ['正文', null, []] }])
    assert.equal(rich(fields), undefined, JSON.stringify(fields));
  for (const [fields, detail] of [
    [{ 50: ['猫'] }, '50 array(1){0:string(1)}'], [{ 50: 7 }, '50 number'], [{ 50: [0] }, '50 array(1){0:number}'],
    [{ 9: 'zh', 21: [true, false] }, '9 string(2); 21 array(2){0:boolean,1:boolean}'],
    [{ 12: block(7, [[1]]) }, '12 array(8){7:array(1){0:array(1){0:number}}}'], [{ 12: [null, { 87: ['音频'] }] }, '12 array(2){86:array(1){0:string(2)}}'],
    [{ 12: { 0: 1 } }, '12 object(1){number}'], [{ 50: { 机密: '值' } }, '50 object(1){string(1)}'], [{ 22: ['卡片'] }, '22 array(1){0:string(2)}'],
    // 白名单字段的形状也要相符。
    [{ 1: ['正文', '第二段'] }, '1 array(2){0:string(2),1:string(3)}'], [{ 8: [2, 1] }, '8 array(2){0:number,1:number}'], [{ 8: ['2'] }, '8 array(1){0:string(1)}'],
    [{ 37: [['想'], ['另一段']] }, '37 array(2){0:array(1){0:string(1)},1:array(1){0:string(3)}}'],
  ]) assert.equal(rich(fields), detail, JSON.stringify(fields));
  for (const text of ['见图 http://googleusercontent.com/image_generation_content/0', '据报道 [cite: 1]', '[cite_start]据报道'])
    assert.equal(rich({}, text), 'text');
  assert.equal(rich({ 50: Array(2000).fill(1) }).length, 2048);
  // 稀疏字段包里的字段，以及后帧没再带上的，同样算数。
  const sparse = ['rc_1', ['正文'], null, null, null, null, null, null, [2], { 13: block(1, [['图']]) }];
  assert.equal(parse(frame(payload([sparse])) + frame(payload([candidate('rc_1', '正文', { done: true })]))).candidates[0].rich,
    '12 array(2){1:array(1){0:array(1){0:string(1)}}}');
});

test('会话和回答编号以第一次出现的非空值为准，后帧换了编号就标明', () => {
  const ids = (...list) => {
    const { cid, rid, mixed } = parse(list.map(ids => frame(payload([], ids))).join(''));
    return [cid, rid, mixed];
  };
  assert.deepEqual(ids(['c', ''], ['', 'r0'], ['c', 'r0'], ['c']), ['c', 'r0', undefined]);
  assert.deepEqual(ids(['c', 'r0'], ['c', 'r1']), ['c', 'r0', true]);
  assert.deepEqual(ids(['c', 'r0'], ['d', 'r0'], ['c', 'r0']), ['c', 'r0', true]);
});

test('流在帧中间断开时标明并留下片段，已收到的快照不当作完成', () => {
  const cut = stream.indexOf('rc_1', stream.indexOf('rc_1') + 5);
  const result = parse(stream.slice(0, cut));
  assert.equal(result.cut, true);
  assert.ok(result.fragment.includes('wrb.fr'));
  assert.deepEqual(result.candidates.map(({ text, completed }) => [text, completed]), [['# 标', false]]);
});

test('超过上限即停止接收，之后的内容不再解析', () => {
  const first = frame(payload([candidate('rc_1', '上限内')]));
  const parser = streamParser(encode(first).length + 10);
  assert.equal(parser.push(encode(first)), true);
  assert.equal(parser.push(encode(frame(payload([candidate('rc_1', '上限外')])))), false);
  assert.equal(parser.push(encode('1')), false);
  parser.finish();
  assert.equal(parser.result.truncated, true);
  assert.equal(parser.result.candidates.get('rc_1').text, '上限内');
});

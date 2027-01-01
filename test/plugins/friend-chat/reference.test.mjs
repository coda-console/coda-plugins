// 消息里的引用片段（coda/session@1 的 `reference`）的发、收、读。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SESSION_PROTOCOL } from '@coda-console/protocol/protocol';
import { pointProblem } from '@coda-console/protocol/validate';
import { until } from './group-network-host.mjs';
import { talk } from './interaction-fixtures.mjs';

const ACCEPT = { accept: ['reference'] };
const TARGET = { kind: 'remote-browser/browser@1', id: '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b', holder: '9f0c0a9e-6d0b-4a4c-9a36-0c4b8ae7e0d1' };
const BROWSER = { type: 'reference', kindTitle: '远程浏览器', symbol: 'globe', title: '远程浏览器', machine: 'dickda1' };
const GIVEN = { ...BROWSER, target: TARGET };
const text = value => ({ type: 'text', text: value });
const WRITTEN = '给你用 @远程浏览器 · dickda1';
// 读结果须通过没有引用片段的 6.93.0 格式。
const OLD_RESULT = structuredClone(SESSION_PROTOCOL.operations.read.result);
OLD_RESULT.$defs.part.oneOf = OLD_RESULT.$defs.part.oneOf.filter(one => one.properties.type.const !== 'reference');
const oldReadable = page => assert.equal(pointProblem(OLD_RESULT, page, '结果'), null);
const shown = page => page.messages.map(message => [message.text, message.parts]);
// 不合格的引用：都要整段丢掉。
const BAD = [
  { ...GIVEN, grant: 'g1' },
  { ...GIVEN, target: { ...TARGET, extra: 1 } },
  { ...GIVEN, target: { kind: TARGET.kind, id: TARGET.id } },
  { ...GIVEN, target: { ...TARGET, kind: '不是协议名' } },
  { ...GIVEN, target: { ...TARGET, kind: 'openai-completions', id: 'm1' } },
  { ...BROWSER, title: 'x'.repeat(201) },
  { ...BROWSER, machine: '' },
  { ...BROWSER, symbol: '\ud800' },
  { type: 'reference' },
];

test('引用写成 @<title> · <machine>：群友读得到原样，带 accept 才给片段，不带只给文字；对不上或不合格的签名前拒绝', async t => {
  const { a, b, group, key, say } = await talk(t);
  const model = { type: 'reference', kindTitle: '模型', symbol: 'cpu', title: 'ds-flash', machine: 'mac-mini' };
  const written = `${WRITTEN}，还有 @ds-flash · mac-mini`, parts = [text('给你用 '), GIVEN, text('，还有 '), model];
  const refused = (input, what) => assert.rejects(a.post(key(a), input), { code: 'invalid_input', effects: 'none' }, what);
  for (const bad of BAD) await refused({ text: WRITTEN, parts: [text('给你用 '), bad] }, JSON.stringify(bad));
  for (const other of [WRITTEN, `看 ${written}`, '给你用 @远程浏览器 · 远程浏览器 · dickda1，还有 @ds-flash · mac-mini']) await refused({ text: other, parts }, other);
  assert.deepEqual(await a.engine.messages.readMessages(group), { messages: [], cursor: null, more: false });

  await say(a, { text: written, parts });
  assert.deepEqual(shown(await b.read(key(b), ACCEPT)), [[written, parts]]);
  const plain = await b.read(key(b));
  assert.deepEqual(shown(plain), [[written, [text(written)]]]);
  for (const page of [plain, await b.read(key(b), { accept: [] })]) oldReadable(page);
  // 只有引用的消息不带 accept 时给整段文字；没带引用的消息带不带 accept 一样。
  await say(b, { text: '@远程浏览器 · dickda1', parts: [BROWSER] });
  await say(b, { text: '好的' });
  assert.deepEqual(shown(await a.read(key(a), { after: plain.cursor })), [['@远程浏览器 · dickda1', [text('@远程浏览器 · dickda1')]], ['好的', [text('好的')]]]);
  assert.deepEqual(shown(await a.read(key(a), { after: plain.cursor, ...ACCEPT })), [['@远程浏览器 · dickda1', [BROWSER]], ['好的', [text('好的')]]]);
});

test('绕过发送检查的签名原件：不合格的引用丢掉，剩下的与正文对得上才给片段，对不上的只给文字，整页照读', async t => {
  const { a, b, group, key } = await talk(t), forged = [
    [WRITTEN, [text('给你用 '), BROWSER], [text('给你用 '), BROWSER]],
    [WRITTEN, [text('给你用 '), ...BAD, null, GIVEN], [text('给你用 '), GIVEN]],
    [WRITTEN, [text('给你用 '), { ...GIVEN, expiresAt: 1 }], [text(WRITTEN)]],
    ['乱写', [text('给你用 '), BROWSER], [text('乱写')]],
    ['不是数组', { type: 'reference' }, [text('不是数组')]],
  ];
  for (const [body, pieces] of forged) await a.engine.messages.sendText(group, body, pieces);
  await until(async () => (await b.texts(group)).length === forged.length, 'B 收到');
  assert.deepEqual(shown(await b.read(key(b), ACCEPT)), forged.map(([body, , given]) => [body, given]));
  const plain = await b.read(key(b));
  assert.deepEqual(shown(plain), forged.map(([body]) => [body, [text(body)]]));
  oldReadable(plain);
});

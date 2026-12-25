// 引用、@、撤回、回应的读写照新版 coda/session@1（协议包 6.99.0 起，read 的 accept 收 interactions）校验。
// 装的协议包还不认识时整份跳过；换到新包后自动放开，不用改这里。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SESSION_PROTOCOL } from '@coda-console/protocol/protocol';
import { pointProblem } from '@coda-console/protocol/validate';
import { ALL, KINDS, over, react, recall, talk } from './interaction-fixtures.mjs';

const { read: { input: READ, result: RESULT }, post: { input: POST } } = SESSION_PROTOCOL.operations;
const skip = READ.properties.accept.items.enum.includes('interactions') ? false : '装的协议包还没有 interactions';
const valid = (schema, value, where) => assert.equal(pointProblem(schema, value, where), null);

for (const kind of KINDS) {
  test(`${kind}：四样的 post 输入、要了 interactions 的 read 输入与结果都合新版协议`, { skip }, async t => {
    const chat = await talk(t, kind), { a, b, group, say } = chat, send = input => { valid(POST, input, '输入'); return say(a, input); };
    const target = await say(b, '一行\n又一行\u2028'.repeat(80)), wrong = await send({ text: '错的' });
    await send({ text: '答', replyTo: target.id, ...(group ? { mentions: [b.root] } : {}) });
    await send({ text: '自己接着说', replyTo: wrong.id });
    await send(react(target, '👍'));
    await send(react(target, '👍', true));
    await send(react(target, '❤️'));
    await send(recall(wrong));
    for (const node of [a, b]) for (const accept of [ALL, ['reference', 'attachments', 'interactions'], ['attachments'], undefined]) {
      const input = { limit: 100, ...(accept ? { accept } : {}) };
      valid(READ, input, '输入');
      const key = over(group, [a, b]).key(node), result = await node.read(key, input);
      valid(RESULT, result, '结果');
      assert.equal(result.messages.length, 8);
      assert.equal('interactions' in result, Boolean(accept?.includes('interactions')));
    }
  });
}

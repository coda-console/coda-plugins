import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';
import * as session from '../../../plugins/gemini-bridge/scripts/session.mjs';
import { runTurn } from '../../../plugins/gemini-bridge/scripts/turn.mjs';

// 最小上游接口。保留冷建时的预记账和结束时的计数，直接测试托管适配后的行为。
const fixture = `
  const ghostSession = {
    cumulativeChars: prompt.length + contextFileContent.length,
    needsRefresh: false, clientSessionId: null
  };
  const recordSessionChars = n => {
    ghostSession.cumulativeChars += n;
    if (ghostSession.cumulativeChars >= 100000) ghostSession.needsRefresh = true;
  };
  return {
    state: ghostSession,
    reuse(messages, clientSessionId = null, sameTab = true, body = {}) {
      const needsRefresh = ghostSession.needsRefresh;
      return !needsRefresh && sameTab;
    },
    complete(promptText, finalText, fullCleanText = finalText) {
      recordSessionChars((promptText || "").length + fullCleanText.length);
    }
  };
`;
const start = compileFunction(session.adapt(fixture), ['session', 'prompt', 'contextFileContent']);
const history = [{ role: 'system', content: '规则' }, { role: 'user', content: '问'.repeat(2501) }];
const operation = { name: 'lookup', arguments: { id: 42 } };

function results(messages, calls) {
  return [...messages, { role: 'assistant', content: null, tool_calls: calls },
    ...calls.map(call => ({ role: 'tool', tool_call_id: call.id, content: '值'.repeat(13242) }))];
}

async function exchange(chat, messages, size, ask = true) {
  const schema = 'lookup ' + 'x'.repeat(size);
  const previous = chat.state.previous;
  let sent;
  const { toolCalls, cleanText } = await runTurn(async ({ promptText, files, maxRetries }) => {
    assert.deepEqual(files, []);
    assert.equal(maxRetries, 0);
    assert.equal(promptText.includes(history[1].content), !previous);
    const id = promptText.match(/"pi_request":"(\w+)"/)[1];
    const reply = ask ? JSON.stringify({ pi_request: id, calls: [operation] }) : '完成';
    sent = promptText.length + reply.length;
    chat.complete(promptText, reply);
    return reply;
  }, { messages: messages.slice(previous?.length), schema, abortState: {}, emitContent() {} });
  chat.state.previous = session.previousTurn(messages, toolCalls, cleanText);
  return { sent, toolCalls };
}

test('冷建只计网页实际输入及一次回复，原始上下文不重复计入', async () => {
  const chat = start(session, 'p'.repeat(2570), 'c'.repeat(52702));
  const { sent, toolCalls } = await exchange(chat, history, 52000);
  assert.ok(sent > 50000 && sent < 100000);
  assert.equal(chat.state.cumulativeChars, sent);
  assert.equal(chat.state.needsRefresh, false);
  assert.equal(chat.reuse(results(history, toolCalls)), true);
});

test('真实超限后连续两次工具回传仍走增量，下一次独立提问必须换页', async () => {
  const chat = start(session, 'task', 'schema');
  const first = await exchange(chat, history, 100000);
  assert.ok(first.sent >= 100000);
  assert.equal(chat.state.needsRefresh, true);
  const secondInput = results(history, first.toolCalls);
  assert.equal(chat.reuse(secondInput), true);
  const second = await exchange(chat, secondInput, 100000);
  const thirdInput = results(secondInput, second.toolCalls);
  assert.equal(chat.reuse(secondInput), false);
  assert.equal(chat.reuse(thirdInput), true);
  const third = await exchange(chat, thirdInput, 100000, false);
  assert.equal(chat.state.cumulativeChars, first.sent + second.sent + third.sent);
  assert.equal(chat.state.needsRefresh, true);
  assert.equal(chat.reuse([...thirdInput, { role: 'assistant', content: '完成' },
    { role: 'user', content: '下一题' }]), false);
});

test('只接受原会话、标签、历史和完整调用组，不能跨取消或重建复用', () => {
  const calls = ['a', 'b'].map(id => ({ id, type: 'function', function: { name: 'lookup', arguments: '{}' } }));
  const chat = start(session, '', '');
  chat.state.previous = session.previousTurn(history, calls, '');
  chat.state.needsRefresh = true;
  const valid = results(history, calls);
  assert.equal(chat.reuse(valid), true);
  assert.equal(chat.reuse(valid, null, true, { codaOwner: true }), false);
  chat.state.codaOwner = true;
  assert.equal(chat.reuse(valid), false);
  assert.equal(chat.reuse(valid, null, true, { codaOwner: true }), true);
  chat.state.codaOwner = false;
  assert.equal(chat.reuse(valid, 'another'), false);
  assert.equal(chat.reuse(valid, null, false), false);
  for (const invalid of [
    valid.slice(0, -1), [...valid.slice(0, -1), valid.at(-2)],
    results(history, [{ ...calls[0], id: 'other' }, calls[1]]),
    results(history, [{ ...calls[0], function: { name: 'other', arguments: '{}' } }, calls[1]]),
    [{ role: 'system', content: '不同规则' }, ...valid.slice(1)],
    [...valid, { role: 'user', content: '新问题' }],
  ]) assert.equal(chat.reuse(invalid), false);
  assert.equal(start(session, '', '').reuse(valid), false);
});

test('普通追问仅在完整历史、机主与会话一致时使用增量，变更过的系统指令和助手消息不能丢', () => {
  const chat = start(session, '', '');
  const past = [...history, { role: 'assistant', content: [{ type: 'text', text: '答' }] }];
  const user = { role: 'user', content: '追问' };
  chat.state.previous = session.previousTurn(history, [], '答');
  assert.equal(chat.reuse([...past, user]), true);
  assert.equal(chat.reuse([...past, user, user]), true);
  assert.equal(chat.reuse([...past, user], null, true, { codaOwner: true }), false);
  assert.equal(chat.reuse([...past, user], 'other'), false);
  for (const changed of [
    past, [...history, user],
    [{ role: 'system', content: '新规则' }, ...past.slice(1), user],
    [...history, { role: 'assistant', content: '新答' }, user],
    [...past, { role: 'developer', content: '新规则' }, user],
    [...past, { role: 'tool', tool_call_id: 'stale', content: '值' }],
  ]) assert.equal(chat.reuse(changed), false);
});

test('普通轮按换行规范化后的实际输入计数，达到十万时换页', () => {
  const chat = start(session, 'unused', 'unused');
  const text = '[SYSTEM]:\n甲\n乙\n\n[USER]:\n问题';
  chat.complete(text.replaceAll('\n', '\r\n'), '答', '不同的转换文本');
  assert.equal(chat.state.cumulativeChars, text.length + 1);
  chat.state.previous = session.previousTurn(history, [], '答');
  const followup = [...history, { role: 'assistant', content: '答' }, { role: 'user', content: '追问' }];
  chat.complete('x'.repeat(99999 - chat.state.cumulativeChars), '');
  assert.equal(chat.reuse(followup), true);
  chat.complete('', '答');
  assert.equal(chat.reuse(followup), false);
});

test('固定网关的会话适配点缺失或重复时拒绝启动', () => {
  assert.throws(() => session.adapt(fixture.replace('!needsRefresh &&', '')), /版本不匹配/);
  assert.throws(() => session.adapt(fixture + fixture), /版本不匹配/);
});

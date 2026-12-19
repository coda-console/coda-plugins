import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';
import * as session from '../../../plugins/gemini-bridge/scripts/session.mjs';
import { runTurn, Turns } from '../../../plugins/gemini-bridge/scripts/turn.mjs';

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
    formatIncomingMessages(body) {
      const isTitleGenRequest =
        !body.tools?.length && body.messages.some(m => /generate a title/i.test(m.content));
      if (isTitleGenRequest) return { localTitleResponse: body.messages.at(-1).content.slice(0, 30) };
      return session.turnInput(body);
    },
    reuse(messages, clientSessionId = null, sameTab = true, body = {}) {
      const toolsSchema = formatToolsSchema(body.tools);
      const needsRefresh = ghostSession.needsRefresh;
      return !needsRefresh && sameTab;
    },
    complete(promptText, finalText, fullCleanText = finalText, abortState = { attachmentChars: 0 }) {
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

test('机主网页入口的英文标题关键词不短路普通问题、长问题或系统上下文，直连保留原判定', async () => {
  const { formatIncomingMessages } = start(session, '', '');
  const question = 'How do I generate a title in this program?';
  const user = content => ({ role: 'user', content });
  for (const messages of [
    [user(question)], [user(question.padEnd(32000, 'x'))], [user(question.padEnd(94058, '多行\n'))],
    [{ role: 'system', content: question }, user('Explain.')],
  ]) {
    const body = { messages, model: 'gemini-web-carbon', reasoning_effort: 'high', codaOwner: true };
    assert.ok(formatIncomingMessages({ messages }).localTitleResponse);
    const input = formatIncomingMessages(body);
    assert.equal(input.localTitleResponse, undefined);
    const expected = messages.length === 1 ? messages[0].content : '[SYSTEM]:\n' + question + '\n\n[USER]:\nExplain.';
    let sends = 0;
    await runTurn(async ({ promptText, attachment }) => {
      sends++;
      if (expected.length > 32000) {
        assert.equal(attachment.content, '[USER]:\n' + expected);
        assert.ok(promptText.includes('coda-' + attachment.id + '.txt'));
      } else {
        assert.equal(attachment, undefined);
        assert.equal(promptText, expected);
      }
      return '完整回答';
    }, { ...input, abortState: {}, emitContent() {} });
    assert.equal(sends, 1);
  }
});

async function exchange(chat, messages, size, ask = true) {
  const previous = chat.state.previous;
  const schema = previous ? '' : 'lookup ' + 'x'.repeat(size);
  let sent;
  const { toolCalls, cleanText } = await runTurn(async input => {
    const { promptText, attachment, files, maxRetries } = input;
    assert.deepEqual(files, []);
    assert.equal(maxRetries, 0);
    assert.equal(promptText.includes(history[1].content), !previous);
    const id = promptText.match(/"pi_request":"(\w+)"/)[1];
    const reply = ask ? JSON.stringify({ pi_request: id, calls: [operation] }) : '完成';
    const attachmentChars = attachment?.content.length ?? 0;
    sent = promptText.length + attachmentChars + reply.length;
    const estimated = [];
    const tokens = new Turns().prepare(input, {}, text => { estimated.push(text); return text.length; });
    assert.deepEqual(estimated, attachment ? [promptText, attachment.content] : [promptText]);
    assert.equal(tokens, sent - reply.length);
    chat.complete(promptText, reply, reply, input.abortState);
    return reply;
  }, { messages: messages.slice(previous?.length), schema, hasTools: true, abortState: {}, emitContent() {} });
  chat.state.previous = session.previousTurn({ messages }, toolCalls, cleanText, 2);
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
  chat.state.needsRefresh = true;
  const valid = results(history, calls);
  chat.state.previous = session.previousTurn({ messages: history }, calls, '');
  assert.equal(chat.reuse(valid), false);
  chat.state.previous = session.previousTurn({ messages: history }, calls, '', 2);
  assert.equal(chat.reuse(valid), true);
  assert.equal(chat.reuse(valid, null, true, { codaOwner: true }), false);
  chat.state.previous = session.previousTurn({ messages: history, codaOwner: true }, calls, '', 2);
  assert.equal(chat.reuse(valid), false);
  assert.equal(chat.reuse(valid, null, true, { codaOwner: true }), true);
  chat.state.previous = session.previousTurn({ messages: history }, calls, '', 2);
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
  assert.throws(() => session.turnInput({ messages: [...valid, { role: 'user', content: '新问题' }] }), /未重发/);
});

test('普通追问仅在完整历史、机主与会话一致时使用增量，变更过的系统指令和助手消息不能丢', () => {
  const chat = start(session, '', '');
  const past = [...history, { role: 'assistant', content: [{ type: 'text', text: '答' }] }];
  const user = { role: 'user', content: '追问' };
  chat.state.previous = session.previousTurn({ messages: history }, [], '答', 2);
  assert.equal(chat.reuse([...past, user]), false);
  chat.state.clientSessionId = 'current';
  const reuse = (messages, id = 'current', owner) => chat.reuse(messages, id, true, { codaOwner: owner });
  assert.equal(reuse([...past, user]), true);
  assert.equal(reuse([...past, user, user]), true);
  assert.equal(reuse([...past, user], 'current', true), false);
  assert.equal(reuse([...past, user], 'other'), false);
  for (const changed of [
    past, [...history, user],
    [{ role: 'system', content: '新规则' }, ...past.slice(1), user],
    [...history, { role: 'assistant', content: '新答' }, user],
    [...past, { role: 'developer', content: '新规则' }, user],
    [...past, { role: 'tool', tool_call_id: 'stale', content: '值' }],
  ]) assert.equal(reuse(changed), false);
});

test('普通轮按换行规范化后的实际输入计数，达到十万时换页', () => {
  const chat = start(session, 'unused', 'unused');
  const text = '[SYSTEM]:\n甲\n乙\n\n[USER]:\n问题';
  chat.complete(text.replaceAll('\n', '\r\n'), '答', '不同的转换文本');
  assert.equal(chat.state.cumulativeChars, text.length + 1);
  chat.state.previous = session.previousTurn({ messages: history }, [], '答', 2);
  const followup = [...history, { role: 'assistant', content: '答' }, { role: 'user', content: '追问' }];
  chat.state.clientSessionId = 'current';
  chat.complete('x'.repeat(99999 - chat.state.cumulativeChars), '');
  assert.equal(chat.reuse(followup, 'current'), true);
  chat.complete('', '答');
  assert.equal(chat.reuse(followup, 'current'), false);
});

test('固定网关的会话适配点缺失或重复时拒绝启动', () => {
  assert.throws(() => session.adapt(fixture.replace('!needsRefresh &&', '')), /版本不匹配/);
  assert.throws(() => session.adapt(fixture + fixture), /版本不匹配/);
});

const declaration = { type: 'function', function: {
  name: 'lookup', description: '  第一行\n\n    第二行  ', parameters: {
    type: 'object', properties: { id: { type: 'integer' } }, required: ['id'],
  },
} };
const request = { model: 'gemini-web-neon', reasoning_effort: 'high', codaOwner: true,
  messages: history, tools: [declaration], tool_choice: 'auto' };

test('50 个工具仅在首轮展开，追问及整组工具回传保留新协议和逐字原文', async () => {
  const tools = Array.from({ length: 50 }, (_, i) => ({ ...declaration, function: {
    ...declaration.function, name: i ? 'lookup_' + i : 'lookup',
    description: declaration.function.description + '长'.repeat(740),
  } }));
  const body = { ...request, tools };
  tools[49].function.description += '末'.repeat(69947 - session.turnInput(body).schema.length);
  const chat = start(session, '', '');
  chat.state.clientSessionId = 'same';
  const ids = new Set();
  const send = async (messages, reply) => {
    const previous = chat.state.previous;
    const current = { ...body, messages };
    assert.equal(chat.reuse(messages, 'same', true, current), !!previous);
    const input = session.turnInput(current, previous);
    assert.equal(input.schema.length, previous ? 0 : 69947);
    let emitted = '';
    const result = await runTurn(async ({ promptText, attachment, onCleanDelta, maxRetries }) => {
      assert.equal(maxRetries, 0);
      assert.equal(promptText.includes('[TOOLS]'), false);
      assert.equal(Boolean(attachment), !previous);
      assert.equal(promptText.includes(history[1].content), !previous);
      assert.match(promptText, /\\u005c/);
      const id = promptText.match(/"pi_request":"(\w+)"/)[1];
      assert.ok(!ids.has(id));
      ids.add(id);
      if (!previous) {
        for (const { function: fn } of tools) {
          assert.ok(attachment.content.includes(fn.name + ': ' + fn.description));
          assert.ok(attachment.content.includes(JSON.stringify(fn.parameters)));
        }
      } else {
        assert.doesNotMatch(promptText, /第一行|lookup_49|规则/);
        for (const message of input.messages) {
          assert.ok(promptText.includes(message.content));
          if (message.role === 'tool') assert.ok(promptText.includes(message.tool_call_id));
        }
      }
      const text = reply(id);
      onCleanDelta(text);
      return text;
    }, { ...input, abortState: {}, emitContent(chunk) { emitted += chunk; } });
    assert.equal(emitted, result.cleanText);
    chat.state.previous = session.previousTurn(current, result.toolCalls, result.cleanText, ids.size);
    return result;
  };
  await send(history, () => '答');
  const follow = [...history, { role: 'assistant', content: '答' }, { role: 'user', content: '追问\n  原文' }];
  const ask = id => JSON.stringify({ pi_request: id, calls: [operation, operation] });
  const { toolCalls } = await send(follow, ask);
  assert.equal(new Set(toolCalls.map(call => call.id)).size, 2);
  const next = results(follow, toolCalls);
  const again = await send(next, ask);
  assert.equal(again.toolCalls.length, 2);
  const stale = ask([...ids][1]);
  assert.equal((await send(results(next, again.toolCalls), () => stale)).cleanText, stale);
});

test('声明、策略、机主、档位或历史任一变化都要换页，已执行结果拒绝转送', () => {
  const chat = start(session, '', '');
  chat.state.clientSessionId = 'same';
  const call = { id: 'call_one', type: 'function', function: { name: 'lookup', arguments: '{"id":42}' } };
  const change = patch => [{ ...declaration, function: { ...declaration.function, ...patch } }];
  for (const calls of [[], [call]]) {
    chat.state.previous = session.previousTurn(request, calls, '答', 2);
    const messages = calls.length ? results(history, calls)
      : [...history, { role: 'assistant', content: '答' }, { role: 'user', content: '追问' }];
    assert.ok(chat.reuse(messages, 'same', true, request));
    for (const patch of [
      { model: 'gemini-web-carbon' }, { reasoning_effort: 'low' }, { codaOwner: undefined },
      { tools: change({ description: declaration.function.description.trim() }) },
      { tools: change({ parameters: { type: 'object' } }) }, { tools: change({ name: 'other' }) },
      { tools: [] }, { tools: undefined }, { tool_choice: 'none' }, { tool_choice: 'required' },
      { tool_choice: { type: 'function', function: { name: 'lookup' } } },
      { messages: [{ ...history[0], name: 'other' }, ...messages.slice(1)] },
    ]) {
      const body = { ...request, messages, ...patch };
      assert.equal(chat.reuse(body.messages, 'same', true, body), false);
      if (calls.length) assert.throws(() => session.turnInput(body), /未重发/);
      else assert.deepEqual(session.turnInput(body).messages, body.messages);
    }
  }
});

test('无工具或禁止调用时首轮与增量直接作答，旧协议没有权限', async () => {
  for (const patch of [{ tools: [] }, { tool_choice: 'none' }]) {
    const body = { ...request, ...patch };
    const previous = session.previousTurn(body, [], '答', 2);
    const messages = [...history, { role: 'assistant', content: '答' }, { role: 'user', content: '再问' }];
    for (const input of [session.turnInput(body), session.turnInput({ ...body, messages }, previous)]) {
      const reply = '{"pi_request":"abcd1234","calls":[]}';
      const result = await runTurn(async ({ promptText }) => {
        assert.doesNotMatch(promptText, /pi_request|TOOLS|lookup/);
        if (input.messages.length === 1) assert.equal(promptText, '再问');
        return reply;
      }, { ...input, abortState: {}, emitContent() {} });
      assert.deepEqual(result, { toolCalls: [], cleanText: reply });
    }
  }
});

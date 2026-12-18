import assert from 'node:assert/strict';
import { test } from 'node:test';
import { listModels } from '../../../plugins/pi/agent/providers.mjs';
import { done, frame, setup } from '../gemini-bridge/fixture.mjs';

// Pi 组安装了插件锁定的 Pi 客户端。由它实际编码两轮消息和解析 SSE，模拟网页桥只监听回环。
test('Pi 通过 Gemini Bridge 发现文本模型，工具结果保留原 ID、换行和标签字面值', async t => {
  const { stream } = await import('../../../plugins/pi/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js');
  const { normalizeContext } = await import('../../../plugins/pi/node_modules/@earendil-works/pi-ai/dist/utils/transcript.js');
  const text = '中文\n\n\n<sample> &amp; <br> 😀';
  const tool = { name: 'lookup', description: 'read fixture', parameters: { type: 'object', properties: {} } };
  const call = { index: 0, id: 'call_sample', type: 'function', function: { name: tool.name, arguments: '{}' } };
  const app = await setup(t, (res, body) => {
    const followup = body.messages.at(-1).role === 'tool';
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant' }) +
      (followup ? frame({ content: text }) + frame({}, 'stop')
        : frame({ tool_calls: [call] }) + frame({}, 'tool_calls')) + done);
  });
  const [listed] = await listModels({ url: app.url, reasoning: false });
  assert.equal(listed.id, 'gemini-web');
  assert.deepEqual(listed.input, ['text']);
  const model = { ...listed, api: 'openai-completions', provider: 'web', baseUrl: app.url };
  const messages = [{ role: 'user', content: 'lookup', timestamp: Date.now() }];
  const ask = () => stream(model, normalizeContext({ messages, tools: [tool] }),
    { apiKey: 'placeholder', maxRetries: 0, timeoutMs: 5000 }).result();
  const first = await ask();
  assert.equal(first.stopReason, 'toolUse', first.errorMessage);
  const [request] = first.content.filter(block => block.type === 'toolCall');
  assert.equal(request.id, call.id);
  assert.equal(request.name, tool.name);
  messages.push(first, { role: 'toolResult', toolCallId: request.id, toolName: request.name,
    content: [{ type: 'text', text }], isError: false, timestamp: Date.now() });
  const second = await ask();
  assert.equal(second.stopReason, 'stop', second.errorMessage);
  assert.equal(second.content[0].text, text);
  const sent = app.calls.filter(item => item.body);
  assert.equal(sent.length, 2);
  assert.equal(sent[0].body.tools[0].function.name, tool.name);
  const result = sent[1].body.messages.at(-1);
  assert.equal(result.tool_call_id, call.id);
  assert.equal(result.content, text);
});

test('Pi 收到网页的拒绝说明时只显示原文，工具声明不会让普通文本变成调用', async t => {
  const { stream } = await import('../../../plugins/pi/node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js');
  const { normalizeContext } = await import('../../../plugins/pi/node_modules/@earendil-works/pi-ai/dist/utils/transcript.js');
  const answer = '我无法直接执行 lookup。示例：【TOOL_CALL name="lookup"】{"slot":"sample"}【/TOOL_CALL】';
  const app = await setup(t, res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ content: answer }) + frame({}, 'stop') + done);
  });
  const [listed] = await listModels({ url: app.url, reasoning: false });
  const model = { ...listed, api: 'openai-completions', provider: 'web', baseUrl: app.url };
  const result = await stream(model, normalizeContext({
    messages: [{ role: 'user', content: 'lookup', timestamp: Date.now() }],
    tools: [{ name: 'lookup', description: 'read fixture', parameters: { type: 'object' } }],
  }), { apiKey: 'placeholder', maxRetries: 0, timeoutMs: 5000 }).result();
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  assert.deepEqual(result.content.map(c => c.type), ['text']);
  assert.equal(result.content[0].text, answer);
  assert.equal(app.calls.filter(c => c.body).length, 1);
});

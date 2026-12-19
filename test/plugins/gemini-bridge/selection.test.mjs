import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { handler } from '../../../plugins/gemini-bridge/bridge.mjs';
import { done, frame, prompt } from './fixture.mjs';

for (const [code, fixed] of [
  ['selection_failed_before_send', '本次网页消息未发送，请核对档位后重新连接'],
  ['input_truncated_before_send', '网页输入被截断'],
  ['input_mismatch_before_send', '输入框文字或换行不一致'],
  ['tool_input_truncated_before_send', '网页输入被截断'],
  ['tool_input_mismatch_before_send', '输入框文字或换行不一致'],
]) test(code + ' 仅托管的发送前错误在 SSE 和非流式中显示固定提示，正文之后、外置和同名文本保持保守', async t => {
  async function listen(serve) {
    const server = createServer(serve).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return server.address().port;
  }
  let calls = 0, stream, partial, error;
  const port = await listen((req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: prompt.model, owned_by: 'google-web-bridge' }] }));
    calls++;
    const body = JSON.stringify({ error });
    if (!stream) return res.writeHead(502, { 'content-type': 'application/json' }).end(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant', content: '' }) + partial + 'data: ' + body + '\n\n' + done);
  });
  let requests = 0;
  for (const managed of [true, false]) {
    const api = await listen(handler('/v1', port, managed ? { prefix: '/managed' } : undefined));
    for (stream of [true, false]) {
      for (const mode of ['known', 'text', 'unknown', ...(stream ? ['late'] : [])]) {
        partial = mode === 'late' ? frame({ content: '正文' }) : '';
        error = { type: 'bridge_error', code: mode === 'text' ? undefined : mode === 'unknown' ? code + '2' : code,
          message: 'private start_completion: ' + code + fixed };
        const reply = await fetch('http://127.0.0.1:' + api + '/v1/chat/completions', {
          method: 'POST', body: JSON.stringify({ ...prompt, stream }),
        });
        const text = await reply.text();
        assert.doesNotMatch(text, /private|_before_send|\[DONE\]/);
        assert.equal(calls, ++requests);
        if (managed && mode === 'known') {
          assert.ok(text.includes(fixed));
          if (code.includes('input_')) {
            assert.match(text, /本次网页消息未发送.*请勿手动发送残留内容.*空白临时对话/);
            assert.equal(text.includes('缩短输入或减少上下文'), code.includes('truncated'));
            assert.equal(text.includes('工具已执行，结果未送达网页，请勿重复执行'), code.startsWith('tool_'));
          }
          assert.doesNotMatch(text, /额度|未确认|工具未执行/);
          assert.equal(reply.status, stream ? 200 : 422);
          if (!stream) assert.equal(reply.headers.get('x-should-retry'), 'false');
        } else {
          assert.doesNotMatch(text, /本次网页消息未发送/);
          if (managed) assert.match(text, /本轮结果未确认/);
        }
      }
    }
  }
});

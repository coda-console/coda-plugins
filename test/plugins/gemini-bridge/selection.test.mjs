import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { handler } from '../../../plugins/gemini-bridge/bridge.mjs';
import { Turns, uploadMark } from '../../../plugins/gemini-bridge/scripts/turn.mjs';
import { done, frame, prompt } from './fixture.mjs';

for (const [code, fixed, reason, blocked] of [
  ['response_failed', '网页报告失败，未获得可靠答复'],
  ['response_failed', '网页持续标记回答失败', 'status'],
  ['response_failed', '网页只返回英文错误提示', 'notice'],
  ['response_failed', 'Gemini 报告临时故障，未获得可靠答复。已自动重新生成一次，仍然失败。', 'temporary', 'repeated'],
  ['response_failed', 'Gemini 临时限制了当前 IP', 'ip', 'code'],
  ['tool_context_before_send', '工具已执行，结果未发送，请勿重复执行'],
  ['attachment_failed_before_send', '网页附件或输入核验失败'],
  ['tool_attachment_failed_before_send', '网页附件或输入核验失败'],
  ['selection_failed_before_send', '本次网页消息未发送，请核对档位后重新连接'],
  ['input_truncated_before_send', '网页输入被截断'],
  ['input_mismatch_before_send', '输入框文字或换行不一致'],
  ['tool_input_truncated_before_send', '网页输入被截断'],
  ['tool_input_mismatch_before_send', '输入框文字或换行不一致'],
]) test([reason ?? code, blocked].filter(Boolean).join(' · ') + ' 仅托管的已知错误在 SSE 和非流式中显示固定提示，外置和同名文本保持保守', async t => {
  async function listen(serve) {
    const server = createServer(serve).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return server.address().port;
  }
  const failed = code === 'response_failed';
  const context = code === 'tool_context_before_send';
  const call = { type: 'function', id: 'call_1', function: { name: 'read', arguments: '{}' } };
  const results = [...prompt.messages, { role: 'assistant', content: null, tool_calls: [call] },
    { role: 'tool', content: '合成结果', tool_call_id: call.id }];
  let calls = 0, stream, partial, error, offline;
  const port = await listen((req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: prompt.model, owned_by: 'google-web-bridge' }] }));
    calls++;
    const body = JSON.stringify({ error });
    if (!stream || offline) return res.writeHead(502, { 'content-type': 'application/json' }).end(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ role: 'assistant', content: '' }) + partial + 'data: ' + body + '\n\n' + done);
  });
  let requests = 0;
  for (const managed of [true, false]) {
    const api = await listen(handler('/v1', port, managed ? { prefix: '/managed' } : undefined));
    for (stream of [true, false]) {
      for (const mode of ['known', 'text', 'unknown', ...(stream ? ['late'] : []),
        ...(failed ? ['tools', 'offline', 'extra', 'badReason', 'badBlocked'] : context ? ['ordinary', 'offline'] : code.includes('attachment_') ? ['offline'] : [])]) {
        offline = mode === 'offline';
        partial = mode === 'late' ? frame({ content: '正文' }) : '';
        error = { type: 'bridge_error', reason: mode === 'badReason' ? 'private' : reason, blocked: mode === 'badBlocked' ? 'private' : blocked,
          ...(mode === 'extra' && { extra: 'private' }), code: mode === 'text' ? undefined : mode === 'unknown' ? code + '2' : code,
          message: 'private start_completion: ' + code + fixed };
        const reply = await fetch('http://127.0.0.1:' + api + '/v1/chat/completions', {
          method: 'POST', body: JSON.stringify({ ...prompt, stream, messages: (context && mode !== 'ordinary') || mode === 'tools' ? results : prompt.messages }),
        });
        const text = await reply.text();
        assert.doesNotMatch(text, /private|_before_send|\[DONE\]/);
        assert.equal(calls, ++requests);
        if (managed && (mode === 'known' || offline || (failed && ['tools', 'late'].includes(mode)))) {
          if (failed) {
            assert.doesNotMatch(text, /未发送|未送达|finish_reason":"stop"/);
            assert.equal(text.includes('工具已执行，请勿重复执行'), mode === 'tools');
            assert.match(text, /另开一个空白 Gemini 临时对话恢复连接/);
          }
          assert.ok(text.includes(fixed));
          if (code.includes('attachment_')) {
            assert.match(text, /本次网页消息未发送.*文件可能已上传.*请勿手动发送残留内容/);
            assert.equal(text.includes('工具已执行，结果未发送，请勿重复执行'), code.startsWith('tool_'));
          }
          if (code.includes('input_')) {
            assert.match(text, /本次网页消息未发送.*请勿手动发送残留内容.*空白临时对话/);
            assert.equal(text.includes('缩短输入或减少上下文'), code.includes('truncated'));
            assert.equal(text.includes('工具已执行，结果未送达网页，请勿重复执行'), code.startsWith('tool_'));
          }
          assert.doesNotMatch(text, /额度|未确认|工具未执行/);
          assert.equal(reply.status, stream ? 200 : 422);
          if (!stream) assert.equal(reply.headers.get('x-should-retry'), 'false');
        } else {
          assert.doesNotMatch(text, /本次网页消息未发送|工具已执行，结果未发送/);
          if (managed) {
            assert.match(text, /未获得可靠答复.*本轮结果未确认.*请勿重复发送或执行工具/);
            assert.doesNotMatch(text, /额度|网页报告失败|持续标记回答失败|只返回英文错误提示|报告临时故障|当前 IP|未送达/);
            assert.equal(text.includes('工具已执行'), context && mode !== 'ordinary');
          }
        }
      }
    }
  }
});

test('本轮中断的已知原因写进提示，结果仍按未确认处理，未知原因不外传', async t => {
  const listen = async serve => {
    const server = createServer(serve).listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    return server.address().port;
  };
  let reason;
  const port = await listen((req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: prompt.model, owned_by: 'google-web-bridge' }] }));
    res.writeHead(200, { 'content-type': 'text/event-stream', [uploadMark]: '0' });
    res.end(frame({ role: 'assistant', content: '' }) +
      'data: ' + JSON.stringify({ error: { type: 'bridge_error', code: 'response_interrupted', reason, message: 'private' } }) + '\n\n');
  });
  const api = await listen(handler('/v1', port, { prefix: '/managed' }));
  for (const [cause, text] of [['question', /题文变了/], ['folded', /网页把长问题折叠了，只剩开头，无法核实题文/], ['session', /账号或会话变了/], ['user', /用户自己操作/], ['page', /没能确认具体原因/], ['stalled', /长时间没有进展/],
    ['unclear', /已点击一次重新生成，但无法确认结果，没有再次点击/], ['private', /网页桥生成失败/]]) {
    reason = cause;
    const reply = await fetch('http://127.0.0.1:' + api + '/v1/chat/completions', { method: 'POST', body: JSON.stringify(prompt) });
    const body = await reply.text();
    assert.match(body, text);
    assert.match(body, /本轮结果未确认.*请勿重复发送或执行工具.*另开一个空白 Gemini 临时对话恢复连接，先核对上次结果再继续/);
    assert.doesNotMatch(body, /private|上传|自动重连/);
  }
});

// 都不给运行记录（box）。网关侧用真实的 Turns，一直走到准许粘贴，再让本轮中断。外置的上游原版网关不发标记。
for (const [mode, gateway] of [['外置', undefined], ['托管', { prefix: '/managed' }]])
  test(mode + '模式没有运行记录时，中断后只有确知没上传才不提附件', async t => {
    const listen = async serve => {
      const server = createServer(serve).listen(0, '127.0.0.1');
      await once(server, 'listening');
      t.after(() => { server.close(); server.closeAllConnections(); });
      return server.address().port;
    };
    let steps, crash;
    const port = await listen((req, res) => {
      if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: prompt.model, owned_by: 'google-web-bridge' }] }));
      req.resume();
      const turns = new Turns(), tab = { id: 'tab', href: 'https://gemini.google.com/app' };
      if (gateway) {
        res.setHeader(uploadMark, '0');
        turns.begin(undefined, res);
      }
      if (stream) res.writeHead(200, { 'content-type': 'text/event-stream' }).write(frame({ role: 'assistant', content: '' }));
      turns.prepare({ promptText: '合成', attachment: steps && { id: 'plan', content: '附件内容' }, abortState: {} }, tab, text => text.length);
      turns.command('start_completion', 2, tab);
      for (const stage of steps ?? []) assert.equal(turns.accept({ body: { behaviour: 'text_plan', id: 2, tabId: tab.id, href: tab.href, plan: 'plan', stage } },
        { status: code => ({ json: () => code }) }, assert.fail, tab, new Map([[2, {}]])), 200);
      // 网关中途退出时没有错误帧。非流式连响应头也没有。
      if (crash) return setTimeout(() => res.destroy(), 50);
      const error = JSON.stringify({ error: turns.errorFrame(Error('private'), false) });
      if (stream) res.end('data: ' + error + '\n\n');
      else res.writeHead(502, { 'content-type': 'application/json' }).end(error);
    });
    let stream;
    const api = await listen(handler('/v1', port, gateway));
    for ([stream, crash] of [[true, false], [true, true], [false, false], [false, true]])
      for (steps of [['claim', 'paste', 'write', 'send'], ['claim', 'paste'], ['claim'], undefined]) {
        const reply = await fetch('http://127.0.0.1:' + api + '/v1/chat/completions', { method: 'POST', body: JSON.stringify({ ...prompt, stream }) });
        const body = await reply.text(), name = JSON.stringify({ stream, crash, steps });
        assert.match(body, /"error"/, name);
        assert.equal(body.includes('。长文本文件可能已上传给 Google，请勿手动发送残留内容。'), !gateway || crash || !!steps?.includes('paste'), name + body);
        assert.doesNotMatch(body, /private|x-coda-uploaded/);
      }
  });

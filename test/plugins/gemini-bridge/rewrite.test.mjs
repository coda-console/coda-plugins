import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { handler } from '../../../plugins/gemini-bridge/bridge.mjs';
import { blackbox } from '../../../plugins/gemini-bridge/scripts/blackbox.mjs';
import { poll } from '../../../plugins/gemini-bridge/scripts/connection.mjs';
import { canReuse, isToolReturn, previousTurn, turnInput } from '../../../plugins/gemini-bridge/scripts/session.mjs';
import { toolContract } from '../../../plugins/gemini-bridge/scripts/tools.mjs';
import { runTurn, Turns } from '../../../plugins/gemini-bridge/scripts/turn.mjs';
import { done, frame as sse } from './fixture.mjs';
import { candidate, frame, payload, prefix, source } from './stream-fixture.mjs';

const origin = 'https://gemini.google.com';
const endpoint = '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate';
const tools = [{ type: 'function', function: { name: 'lookup', parameters: {
  type: 'object', properties: { slot: { type: 'string' } }, required: ['slot'], additionalProperties: false } } }];
const order = (id, call = '{"name":"lookup","arguments":{"slot":"sample"}}') => '{"pi_request":"' + id + '","calls":[' + call + ']}';
const requestIds = text => [...text.matchAll(/"pi_request":"([a-f0-9]{8})"/g)].map(match => match[1]);

const faults = {
  未转义引号: ['syntax', /第 1 个调用的 arguments 不是合法 JSON：第 \d+ 个字符处引号未转义/, id => order(id, '{"name":"lookup","arguments":{"slot":"坏"参数"原文"}}')],
  空调用: ['empty_calls', /calls 为空：要么直接回答，要么给出非空 calls/, id => order(id, '')],
  重复键: ['duplicate_key', /第 1 个调用的 arguments 有重复字段：第 \d+ 个字符处/, id => order(id, '{"name":"lookup","arguments":{"slot":"坏","slot":"参数"}}')],
  未声明工具: ['undeclared_tool', /第 2 个调用的 name 不是本轮可用的工具/, id => order(id, '{"name":"lookup","arguments":{"slot":"a"}},{"name":"other","arguments":{}}')],
  参数不符: ['schema', /第 1 个调用的 arguments 不符合 Schema：\/slot must be string/, id => order(id, '{"name":"lookup","arguments":{"slot":1}}')],
};

// 合成 Gemini 页。回答由测试给出，网络来源时另发 StreamGenerate，网页显示的正文故意与原文不同。
function gemini() {
  const state = window.fixture = { sent: [] };
  document.querySelector('#new').onclick = () => document.querySelector('main').replaceChildren();
  document.querySelector('#send').onclick = async () => {
    const editor = document.querySelector('[contenteditable]'), text = editor.innerText;
    editor.replaceChildren();
    state.sent.push(text);
    const query = document.createElement('user-query'), reply = document.createElement('model-response');
    query.textContent = text;
    query.style.whiteSpace = 'pre-wrap';
    reply.setAttribute('data-turn-status', 'generating');
    document.querySelector('main').append(query, reply);
    const stop = Object.assign(document.createElement('button'), { type: 'button', ariaLabel: '停止生成', textContent: '停' });
    let stopped = false;
    stop.onclick = () => { stopped = state.stopped = true; stop.remove(); };
    document.querySelector('form').append(stop);
    const answer = await window.model(text);
    if (answer.network) await (await fetch(window.endpoint, { method: 'POST', body: answer.key })).text();
    if (stopped) return;
    stop.remove();
    reply.append(Object.assign(document.createElement('p'), { textContent: answer.shown }), document.createElement('message-actions'));
    reply.setAttribute('data-turn-status', 'settled');
  };
}

test('Chromium · 工具请求不合格时同页重写一次，合格后只交付一批，仍不合格就停', {
  skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL, concurrency: true,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rewrite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_SHELL });
  t.after(() => browser.close());

  // 网页脚本、登记、Turns、runTurn、续轮判定、插件入口和黑匣子都是真的，只有上游网关的收发由这里代替。
  async function open(network) {
    const root = await mkdtemp(join(dir, 'state-'));
    const box = blackbox(root), turns = new Turns(event => box.add(event.turn, event));
    const pending = new Map(), streams = new Map(), replies = [];
    let outbox = [], id = 0, busy = false, page, session, finish;
    const bridge = { tab: () => page, busy: () => busy, take: () => turns.take(outbox.splice(0)),
      touch(next, claim) { page = next; if (claim) Object.assign(page, { registration: {}, generation: 1 }); } };
    const enqueue = (command, fields) => {
      turns.command(command, ++id, page);
      outbox.push({ command, id, ...fields });
      return id;
    };
    const perform = (command, fields) => new Promise((resolve, reject) => pending.set(enqueue(command, fields), { resolve, reject }));
    async function converse(req, res) {
      const body = await json(req), abortState = { aborted: false };
      res.on('close', () => {
        if (res.writableFinished) return;
        abortState.aborted = true;
        enqueue('stop_response');
        finish?.reject(Error('Cancelled'));
      });
      turns.begin(req.headers['x-coda-turn']);
      busy = true;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sse({ role: 'assistant', content: '' }));
      const owner = req.headers['x-session-id'];
      const previous = session && canReuse(session, body.messages, owner, body) ? session.previous : null;
      try {
        const input = turnInput(body, previous);
        if (!previous) await perform('new_chat');
        const { toolCalls = [], cleanText } = await runTurn(async plan => {
          turns.prepare(plan, page, text => text.length);
          await perform('prompt', { text: plan.promptText });
          finish = Promise.withResolvers();
          perform('start_completion', { previousId: previous?.id, returningTools: isToolReturn(body.messages) }).catch(finish.reject);
          return finish.promise;
        }, { ...input, abortState, fromNetwork: () => turns.fromNetwork, checkTools: toolContract(body).mismatch,
          emitContent: content => res.write(sse({ content })) });
        if (abortState.aborted) return;
        session = { clientSessionId: owner, previous: previousTurn(body, toolCalls, cleanText, turns.completedId) };
        if (toolCalls.length) res.write(sse({ tool_calls: toolCalls.map((call, index) => ({ index, ...call })) }));
        res.end(sse({}, toolCalls.length ? 'tool_calls' : 'stop') + done);
      } catch (error) {
        session = null;
        res.end('data: ' + JSON.stringify({ error: turns.errorFrame(error, isToolReturn(body.messages)) }) + '\n\n');
      } finally {
        turns.release();
        busy = false;
      }
    }
    const listen = async server => {
      t.after(() => { server.close(); server.closeAllConnections(); });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return server.address().port;
    };
    const port = await listen(createServer((req, res) => req.method === 'GET'
      ? res.end(JSON.stringify({ data: [{ id: 'gemini-web', owned_by: 'google-web-bridge' }] })) : converse(req, res)));
    const front = await listen(createServer(handler('/v1', port, { prefix: '/managed', revision: 'r' }, '/owner/v1', box)));

    const context = await browser.newContext({ serviceWorkers: 'block' });
    await context.exposeFunction('transport', ({ url, data }) => {
      const { pathname, searchParams } = new URL(url);
      let status = 204, value = {};
      if (pathname === '/bridge/poll') value = poll(bridge, searchParams);
      else {
        const body = JSON.parse(data);
        turns.accept({ body }, { sendStatus: code => { status = code; }, status: code => ({ json: reply => { status = code; value = reply; } }) }, () => {
          const action = pending.get(body.id);
          if (body.behaviour === 'ack') { pending.delete(body.id); action?.resolve(); }
          if (body.behaviour === 'message_completed') finish.resolve(body.finalText);
          if (body.behaviour === 'error') (action ?? finish).reject(Error(body.message));
        }, page, pending);
      }
      if (Object.keys(value).length && status === 204) status = 200;
      return { status, responseText: JSON.stringify(value) };
    });
    await context.exposeFunction('model', async question => {
      const text = await replies.shift()(requestIds(question).at(-1), question);
      const key = randomUUID(), n = streams.size + 1;
      streams.set(key, prefix + frame(payload([candidate('rc_' + n, text, { done: true })], ['c_1', 'r_' + n])));
      return { key, network, shown: network ? '网页显示：' + text : text };
    });
    await context.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === endpoint) return route.fulfill({ contentType: 'application/json; charset=utf-8', body: streams.get(route.request().postData()) });
      if (pathname !== '/app') return route.abort();
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<button data-test-id="google-account-button" aria-label="Google Account: Test (owner@example.test)"></button>
        <button aria-label="关闭临时对话">临时对话</button><button id="new" aria-label="新建对话"></button><main></main>
        <form><rich-textarea><div contenteditable="true" style="white-space:pre-wrap"></div></rich-textarea>
        <button type="button" aria-label="已选模型：Neon 高"></button><button type="button" aria-label="发送消息" id="send"></button></form>
        <script>window.endpoint = ${JSON.stringify(endpoint)}; (${gemini})()</script>` });
    });
    await context.addInitScript(`(() => {
      const unsafeWindow = window, GM_info = { script: { version: 'test' } };
      const GM_xmlhttpRequest = request => window.transport({ url: request.url, data: request.data }).then(request.onload);
      ${source}
    })()`);
    const tab = await context.newPage();
    await tab.goto(origin + '/app');
    await tab.getByRole('button', { name: /连接 Coda/ }).click();
    await tab.getByRole('button', { name: /Bridge active/ }).waitFor();

    // 代替 Pi：执行收到的整批工具，把结果接进历史再问，直到得到正文或报错。
    const pi = { messages: [], executed: [], ids: [], streams: [] };
    async function chat(signal) {
      const response = await fetch('http://127.0.0.1:' + front + '/v1/chat/completions', { method: 'POST', signal,
        headers: { 'x-session-id': 'pi' }, body: JSON.stringify({ model: 'gemini-web', messages: pi.messages, tools }) });
      const text = await response.text();
      pi.streams.push(text);
      const events = text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
      const deltas = events.flatMap(event => event.choices?.[0]?.delta ?? []);
      return { error: events.find(event => event.error)?.error.message, calls: deltas.flatMap(delta => delta.tool_calls ?? []),
        content: deltas.map(delta => delta.content ?? '').join('') };
    }
    return {
      root, tab, pi, chat,
      sent: () => tab.evaluate(() => window.fixture.sent),
      records: () => readdirSync(join(root, 'blackbox')).sort().map(name => JSON.parse(readFileSync(join(root, 'blackbox', name, 'record.json'), 'utf8'))),
      async ask(question, ...answers) {
        replies.push(...answers);
        pi.messages.push({ role: 'user', content: question });
        for (;;) {
          const { error, calls, content } = await chat();
          if (error) return { error };
          if (!calls.length) {
            pi.messages.push({ role: 'assistant', content });
            return { content };
          }
          pi.messages.push({ role: 'assistant', content: null, tool_calls: calls.map(({ index, ...call }) => call) });
          for (const call of calls) {
            pi.executed.push(call.function);
            pi.ids.push(call.id);
            pi.messages.push({ role: 'tool', tool_call_id: call.id, content: '工具结果' });
          }
        }
      },
      replies,
    };
  }
  const scenarios = [];
  const verdicts = record => record.events.filter(event => event.stage === 'verdict');

  for (const network of [true, false]) for (const [name, [code, detail, broken]] of Object.entries(faults)) {
    scenarios.push(t.test((network ? '网络 · ' : 'DOM · ') + name, async () => {
      const app = await open(network);
      const seen = [];
      const answer = build => (id, question) => {
        seen.push({ id, question, executed: app.pi.executed.length });
        return build(id);
      };
      const result = await app.ask('原题原文', answer(broken), answer(id => order(id)), answer(() => '完成'));
      assert.deepEqual(result, { content: '完成' });
      // 纠错前后都没有执行，最终批次恰好执行一次，调用 ID 只发布一次。
      assert.deepEqual(seen.map(item => item.executed), [0, 0, 1]);
      assert.deepEqual(app.pi.executed, [{ name: 'lookup', arguments: '{"slot":"sample"}' }]);
      assert.equal(app.pi.streams.join('').match(/"id":"call_/g).length, 1);
      const [first, rewrite, results] = seen;
      assert.notEqual(rewrite.id, first.id);
      assert.deepEqual(requestIds(rewrite.question), [rewrite.id]);
      assert.match(rewrite.question, detail);
      assert.doesNotMatch(rewrite.question, /原题原文|\[TOOLS\]|坏|参数"原文|工具结果/);
      assert.ok(rewrite.question.length < 1000);
      assert.match(results.question, /工具结果/);

      // 网页多出的那一对算进页面历史，续问仍在同页，只有四条消息，Pi 的历史里没有它。
      assert.deepEqual(await app.ask('追问', answer(() => '再答')), { content: '再答' });
      assert.equal((await app.sent()).length, 4);
      assert.equal(await app.tab.locator('main > user-query').count(), 4);
      assert.deepEqual(app.pi.messages.map(message => message.role), ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant']);
      assert.doesNotMatch(JSON.stringify(app.pi), new RegExp('重写|' + first.id + '|' + rewrite.id));
      assert.doesNotMatch(seen[3].question, /重写|原题原文/);

      // 第二次仍不合格时停下，不再追问。
      const failure = await app.ask('再来', answer(broken), answer(broken));
      assert.match(failure.error, /已请模型重写一次，仍不合格，工具未执行/);
      await app.tab.waitForTimeout(500);
      assert.equal((await app.sent()).length, 6);
      assert.equal(app.pi.executed.length, 1);

      const records = app.records();
      assert.equal(records.length, 4);
      const [bad, good] = verdicts(records[0]);
      assert.deepEqual([bad.result, bad.code, bad.rewriteId, good.result, good.rewriteId], ['invalid', code, rewrite.id, 'tools', undefined]);
      assert.match(bad.detail, detail);
      assert.deepEqual(records[0].outcome, { result: 'completed', toolsDelivered: true });
      assert.equal(records[0].delivery.source, network ? 'network' : 'dom');
      assert.deepEqual(verdicts(records[3]).map(event => [event.result, event.code, !!event.rewriteId]), [['invalid', code, true], ['invalid', code, false]]);
      assert.deepEqual([records[3].outcome.result, records[3].outcome.toolsDelivered], ['failed', false]);
    }));
  }

  for (const network of [true, false]) scenarios.push(t.test((network ? '网络' : 'DOM') + ' · 普通回答、旧轮编号和正文示例不触发重写，重写后也可以直接回答', async () => {
    const app = await open(network);
    for (const build of [() => '普通回答', () => order('0badc0de', ''), id => '示例：' + order(id, ''), id => order(id) + ' 只是示例',
      id => '{"calls":[],"example":{"pi_request":"' + id + '",}}']) {
      let text;
      assert.deepEqual(await app.ask('问', id => (text = build(id))), { content: text });
    }
    assert.equal((await app.sent()).length, 5);
    assert.deepEqual(app.records().flatMap(verdicts).map(event => event.result), Array(5).fill('text'));
    assert.deepEqual(await app.ask('问', id => order(id, ''), () => '直接回答'), { content: '直接回答' });
    assert.equal(app.pi.executed.length, 0);
  }));

  scenarios.push(t.test('重写生成中取消立即停止，不执行工具，下一问换页后正常', async () => {
    const app = await open(true);
    const held = Promise.withResolvers(), controller = new AbortController();
    app.replies.push(id => order(id, ''), async id => { held.resolve(); await new Promise(resolve => setTimeout(resolve, 3000)); return order(id); });
    app.pi.messages.push({ role: 'user', content: '问' });
    const turn = app.chat(controller.signal);
    await held.promise;
    controller.abort();
    await assert.rejects(turn, { name: 'AbortError' });
    await app.tab.waitForFunction(() => window.fixture.stopped);
    app.pi.messages.length = 0;
    await app.tab.waitForTimeout(3000);
    assert.deepEqual(await app.ask('下一问', () => '新答'), { content: '新答' });
    assert.equal((await app.sent()).length, 3);
    assert.equal(app.pi.executed.length, 0);
    const [record] = app.records();
    assert.deepEqual([record.outcome.result, record.outcome.toolsDelivered, record.delivery], ['cancelled', false, null]);
    assert.deepEqual(verdicts(record).map(event => event.code), ['empty_calls']);
  }));
  await Promise.all(scenarios);
});

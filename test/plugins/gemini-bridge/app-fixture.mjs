import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { handler } from '../../../plugins/gemini-bridge/bridge.mjs';
import { blackbox } from '../../../plugins/gemini-bridge/scripts/blackbox.mjs';
import { poll } from '../../../plugins/gemini-bridge/scripts/connection.mjs';
import { canReuse, isToolReturn, previousTurn, turnInput } from '../../../plugins/gemini-bridge/scripts/session.mjs';
import { toolContract } from '../../../plugins/gemini-bridge/scripts/tools.mjs';
import { runTurn, Turns, uploadMark } from '../../../plugins/gemini-bridge/scripts/turn.mjs';
import { done, frame as sse } from './fixture.mjs';
import { source } from './stream-fixture.mjs';

const origin = 'https://gemini.google.com';
const endpoint = '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate';
const channelHost = 'geminiweb-pa.clients6.google.com';
const tools = [{ type: 'function', function: { name: 'lookup', parameters: {
  type: 'object', properties: { slot: { type: 'string' } }, required: ['slot'], additionalProperties: false } } }];
export const order = (id, call = '{"name":"lookup","arguments":{"slot":"sample"}}') => '{"pi_request":"' + id + '","calls":[' + call + ']}';
export const requestIds = text => [...text.matchAll(/"pi_request":"([a-f0-9]{8})"/g)].map(match => match[1]);

// 启动一个浏览器，返回打开整套合成应用的函数。gemini 是在页面里运行的合成 Gemini，
// respond 把测试给出的回答换成网络响应 body（undefined 表示请求失败）和交给页面的 view。
export async function launch(t, gemini, respond) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-app-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_SHELL });
  t.after(() => browser.close());

  // 网页脚本、登记、Turns、runTurn、续轮判定、插件入口和黑匣子都是真的，只有上游网关的收发由这里代替。
  return async function open(options) {
    const root = await mkdtemp(join(dir, 'state-'));
    const box = blackbox(root), turns = new Turns(event => box.add(event.turn, event));
    const pending = new Map(), streams = new Map(), downlinks = new Map(), replies = [];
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
      res.setHeader(uploadMark, '0');
      turns.begin(req.headers['x-coda-turn'], res);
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
          perform('start_completion', { plan: abortState.plan, previousId: previous?.id, returningTools: isToolReturn(body.messages) }).catch(finish.reject);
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
          if (body.behaviour === 'disconnect') finish?.reject(Error('网页连接已断开'));
        }, page, pending);
      }
      if (Object.keys(value).length && status === 204) status = 200;
      return { status, responseText: JSON.stringify(value) };
    });
    await context.exposeFunction('model', async question => {
      const answer = await replies.shift()(requestIds(question).at(-1), question);
      const key = randomUUID(), { body, view } = respond(answer, streams.size + 1, options);
      streams.set(key, body);
      return { key, ...view };
    });
    // 新传输的下行 GET 先挂起，等同一通道的 start 带来回答的 key 才应答。
    const channel = async (request, sid) => {
      if (request.method() === 'GET') return new Promise(resolve => downlinks.set(sid, resolve));
      const { start } = JSON.parse(new URLSearchParams(request.postData()).get('req0___data__'));
      downlinks.get(sid)(streams.get(start.persistedQueryId));
      return '10\n[1,2,7]';
    };
    await context.route('**/*', async route => {
      const { host, pathname, searchParams } = new URL(route.request().url());
      if (host === channelHost) {
        const body = await channel(route.request(), searchParams.get('SID'));
        return route.fulfill({ status: body.http ?? 200, headers: { 'access-control-allow-origin': origin }, contentType: 'text/plain; charset=utf-8', body: body.http ? '' : body });
      }
      if (host === 'content-push.googleapis.com') return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, body: '' });
      if (pathname === endpoint && streams.get(route.request().postData()) === undefined) return route.abort();
      if (pathname === endpoint) return route.fulfill({ contentType: 'application/json; charset=utf-8', body: streams.get(route.request().postData()) });
      if (pathname !== '/app') return route.abort();
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<button data-test-id="google-account-button" aria-label="Google Account: Test (owner@example.test)"></button>
        <button aria-label="关闭临时对话">临时对话</button><button id="new" aria-label="新建对话"></button><main></main>
        <form><rich-textarea><div contenteditable="true" style="white-space:pre-wrap"></div></rich-textarea>
        <button type="button" aria-label="已选模型：Neon 高"></button><button type="button" aria-label="发送消息" id="send"></button></form>
        <script>window.endpoint = ${JSON.stringify(endpoint)}; window.channel = 'https://${channelHost}/v1/executeGraphqlStream?VER=8&SID='; (${gemini})(${JSON.stringify(options)})</script>` });
    });
    await context.addInitScript(`(() => {
      const unsafeWindow = window, GM_info = { script: { version: 'test' } };
      // 要扣住请求的测试设 window.hold。不能替换 window.transport：Playwright 按这个全局变量找回调，换掉后在途请求永远收不到回执。
      const GM_xmlhttpRequest = async request => {
        await window.hold?.(request);
        request.onload(await window.transport({ url: request.url, data: request.data }));
      };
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
      root, tab, pi, chat, turns,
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
            pi.messages.push({ role: 'tool', tool_call_id: call.id, content: options?.result ?? '工具结果' });
          }
        }
      },
      replies,
    };
  };
}

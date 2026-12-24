import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { blackbox } from '../../../plugins/gemini-bridge/scripts/blackbox.mjs';
import { poll } from '../../../plugins/gemini-bridge/scripts/connection.mjs';
import { Turns } from '../../../plugins/gemini-bridge/scripts/turn.mjs';
import { channelFrame, operationName, rework, round, uplink } from './graphql-fixture.mjs';
import { candidate, failed, frame, payload, prefix, source } from './stream-fixture.mjs';

const origin = 'https://gemini.google.com';
const endpoint = '/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate';
const channelHost = 'geminiweb-pa.clients6.google.com';
const end = '【END_RESPONSE】';

// 合成 Gemini 页。点发送后向同源 StreamGenerate 请求，把收到的字节原样留给测试核对，再按服务端给的正文渲染回答。
function gemini({ via }) {
  const state = window.fixture = { consumed: [], failures: [], sent: 0, violations: [] };
  document.addEventListener('securitypolicyviolation', event => state.violations.push(event.violatedDirective));
  const read = (path, body) => via === 'fetch' ? fetch(path, { method: 'POST', body }).then(async response => {
    const reader = response.body.getReader(), bytes = [];
    for (let part; !(part = await reader.read()).done;) bytes.push(...part.value);
    return new TextDecoder().decode(new Uint8Array(bytes));
  }) : new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', path);
    if (via === 'binary') xhr.responseType = 'arraybuffer';
    xhr.onload = () => resolve(via === 'binary' ? new TextDecoder().decode(xhr.response) : xhr.responseText);
    xhr.onerror = () => reject(new TypeError('XHR'));
    xhr.send(body);
  });
  // 新传输：点击前就打开通道的下行 GET，发送时在同一通道 POST start，回答从下行回来。
  const url = window.channel + '/v1/executeGraphqlStream?VER=8';
  const channels = {};
  function downlink(sid) {
    const channel = channels[sid] ??= { text: '' };
    const xhr = new XMLHttpRequest();
    // 与 WebChannel 一样先挂处理函数再 open。读到订阅结束后发断开，断开有回执才中止。
    xhr.onreadystatechange = () => {
      if (channel.closing || !/"complete":\s*\{\}/.test(xhr.responseText)) return;
      channel.closing = true;
      channel.done(channel.text + xhr.responseText);
      uplink(sid, 'count=1&ofs=9&req0___data__=' + encodeURIComponent('{"sessionRequest":{"disconnect":{"reason":"DONE"}}}'), () => xhr.abort());
    };
    xhr.onload = () => {
      channel.text += xhr.responseText;
      if (channel.reconnect) downlink(sid);
      else channel.done(channel.text);
    };
    xhr.open('GET', url + '&SID=' + sid);
    xhr.send();
  }
  function uplink(sid, body, done) {
    const xhr = new XMLHttpRequest();
    xhr.onload = done;
    xhr.open('POST', url + '&SID=' + sid);
    xhr.send(body);
  }
  async function overChannel(name) {
    const sid = state.sid, { uplinks, reconnect } = await (await fetch('/view?' + encodeURIComponent(name))).json();
    const text = await new Promise(done => {
      Object.assign(channels[sid], { done, reconnect });
      for (const body of uplinks) uplink(sid, body);
    });
    connect();
    return text;
  }
  function connect() {
    state.sid = 'CHA_' + Math.random();
    downlink(state.sid);
  }
  if (via === 'graphql') connect();
  window.request = (path, name) => (via === 'graphql' ? overChannel(name) : read(path, name)).then(
    text => state.consumed.push([name, text]), error => state.failures.push([name, error.name]));
  document.querySelector('#new').onclick = () => document.querySelector('main').replaceChildren();
  document.querySelector('#send').onclick = async () => {
    const editor = document.querySelector('[contenteditable]');
    const name = editor.innerText;
    editor.replaceChildren();
    state.sent++;
    const query = document.createElement('user-query'), reply = document.createElement('model-response');
    query.textContent = name;
    reply.setAttribute('data-turn-status', 'generating');
    document.querySelector('main').append(query, reply);
    const names = name.includes('重复') ? ['旧帧', name] : [name];
    const requests = Promise.all(names.map(item => window.request(window.endpoint, item)));
    // 网页可以在响应收完之前就显示完整回答。
    if (!name.includes('先显示') && !window.early) await requests;
    if (!reply.isConnected) return;
    const view = await (await fetch('/view?' + encodeURIComponent(name))).json();
    if (view.retry) reply.append(Object.assign(document.createElement('button'), { textContent: '重新生成', onclick() { state.retried = true; } }));
    if (view.failed) return reply.setAttribute('data-turn-status', 'failed');
    reply.replaceChildren(...view.blocks.map(([tag, text]) => {
      const el = document.createElement(tag);
      if (tag === 'ul') el.append(Object.assign(document.createElement('li'), { textContent: text }));
      else el.textContent = text;
      return el;
    }), document.createElement('message-actions'));
    reply.setAttribute('data-turn-status', 'settled');
  };
}

const reply = (text, ids, extra) => prefix + frame(payload([candidate('rc_' + ids[1], text.slice(0, 2))], ids)) +
  frame(payload([candidate('rc_' + ids[1], text, { done: true, ...extra })], ids)) + frame(['e', 4, null, null, 99]);

// DOM 还原会弄丢或改写的写法：嵌套列表、代码围栏和表格。
const markdown = ['## 步骤', '', '1. 甲', '   * 子项', '     * 孙项', '', '~~~~js', 'const a = `x`;\t// ```', '~~~~', '', '| 列 | 值 |', '| :-- | --: |', '| a\\|b | 1 |', '', ''].join('\n');

// 题目决定服务端怎样分块回应、网页怎样渲染。slow 等测试放行后才继续。
const answers = {
  问一: { body: reply('你好 😀 世界' + end, ['c_1', 'r_1'], { thoughts: '先想想' }), blocks: [['p', '你好 😀 世界' + end]] },
  问二: { body: reply('第二轮' + end, ['c_1', 'r_2']), blocks: [['p', '第二轮' + end]] },
  列表: { body: reply('说明\n\n* 甲' + end, ['c_2', 'r_3'], { thoughts: '列一项' }), blocks: [['p', '说明'], ['ul', '甲' + end]] },
  引用: { body: reply('[cite_start]说明 [cite: 1, 2]。' + end, ['c_2', 'r_3']), blocks: [['p', '说明。' + end]] },
  富文本: { body: reply(markdown, ['c_2', 'r_3']), blocks: [['p', '步骤'], ['ul', '甲 子项 孙项'], ['p', '列 值 a|b 1']] },
  富文本追问: { body: reply(markdown + '再答', ['c_2', 'r_4']), blocks: [['p', '再答的网页写法']] },
  附图: { body: reply('见图', ['c_2', 'r_5'], { card: '卡片' }), blocks: [['p', '见图和卡片']] },
  答后报错: { body: reply('半真半假', ['c_2', 'r_6']) + frame(failed(1013)), blocks: [['p', '网页上的回答']] },
  答后额度用完: { body: reply('半真半假', ['c_2', 'r_6']) + frame(failed(1037)), blocks: [['p', '网页上的回答']] },
  旧帧: { body: reply('旧回答' + end, ['c_1', 'r_1']), blocks: [['p', '旧回答' + end]] },
  混帧: { body: reply('上一轮的正文', ['c_1', 'r_1']) + frame(payload([], ['c_1', 'r_2'])), blocks: [['p', '网页上的新回答']] },
  报错: { body: prefix + frame(failed(1013)), failed: true },
  变形: { body: prefix + frame(['wrb.fr', null, JSON.stringify([null, null, null, null, { 0: '新形状' }])]), blocks: [['p', '仍可读' + end]] },
  断开: { body: reply('断开前' + end, ['c_3', 'r_4']).slice(0, -60), cut: true, blocks: [['p', '断开前' + end]] },
  重复: { body: reply('两次' + end, ['c_4', 'r_5']), blocks: [['p', '两次' + end]] },
  先显示: { body: reply('先显示' + end, ['c_7', 'r_8']), slow: true, blocks: [['p', '先显示' + end]] },
  无标记: { body: prefix + frame(payload([candidate('rc', '无标记' + end)])), blocks: [['p', '无标记' + end]] },
  慢: { body: reply('慢回答' + end, ['c_5', 'r_6']), slow: true, blocks: [['p', '慢回答' + end]] },
  旧请求: { body: reply('页面早先的请求' + end, ['c_9', 'r_9']), slow: true },
  别的标签: { body: reply('另一标签的回答' + end, ['c_8', 'r_8']) },
};
// 走新传输的题目：uplinks 是发出的上行，pieces 是下行依次收到的各段，close 表示随后由服务端断开。
const samples = [round(1), round(2)];
// 合成帧：先报临时故障，再来一个禁止码状态帧，最后订阅结束。null 处停住，等测试放行。
const statusOf = error => ({ __sm__: { status: [[{ error }]] } });
const halved = rework(samples[0].response, ({ data: { generate } }, i) => {
  if (i === 5) Object.assign(generate, { phase: 'FAILED', error: { code: 14, bardErrorCode: 1014 } });
  return i < 6;
}, [statusOf({ code: 8, status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/assistant.boq.bard.application.BardErrorInfo', code: 1037 }] }),
  { complete: {} }]);
const middle = halved.indexOf('RESOURCE_EXHAUSTED');
const halves = [halved.slice(0, middle), null, halved.slice(middle)];
const startOf = ({ start: { clientTurnId, subscriptionId } }, question) => ({ start: { subscriptionId, persistedQueryId: 'q', operationName,
  variablesJson: JSON.stringify({ input: { clientTurnId, request: { query: { text: question } } } }) } });
const channelled = (question, sample, fields) => ({ [question]: { uplinks: [uplink(startOf(sample, question))], pieces: sample.pieces,
  blocks: [['p', '网页写法：' + question]], ...fields } });
Object.assign(answers, ...samples.map(sample => channelled(sample.question, sample)),
  channelled('两个 start', samples[0], { uplinks: [uplink(startOf(samples[0], '两个 start')), uplink(startOf(samples[1], '两个 start'))] }),
  // 第一条下行在半帧处断开，重连后从下一个未确认的数组发起。
  channelled('重连', samples[0], { reconnect: true, pieces: [...samples[0].pieces.slice(0, 5), samples[0].pieces[5].slice(0, 99)], rest: samples[0].pieces.slice(5) }),
  channelled('少了结束', samples[0], { close: true, pieces: [rework(samples[0].response, () => {}, [])] }),
  channelled('生成报错', samples[0], { failed: true, retry: true, pieces: [rework(samples[0].response, ({ data: { generate } }, i) => {
    if (i === 6) generate.error = { code: 13, bardErrorCode: 1013 };
  })] }),
  ...['先显示，禁止码补齐', '先显示，禁止码不补'].map(name => channelled(name, samples[0], { failed: true, retry: true, pieces: halves })));

test('Chromium · 网络捕获选源交付、整轮退回 DOM，写入黑匣子并与 DOM 对比', {
  skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL, concurrency: true,
}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'capture-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [key, cert] = [join(dir, 'key'), join(dir, 'cert')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=gemini.google.com',
    '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const held = new Map();
  const release = name => { held.get(name)?.(); held.delete(name); };
  const downlinks = new Map();
  // 合成的 WebChannel 服务端。下行按题目写出各段，每段单独到达。
  async function relay(url, req, res) {
    const sid = url.searchParams.get('SID'), cors = { 'access-control-allow-origin': origin };
    if (req.method === 'GET') {
      res.writeHead(200, { ...cors, 'content-type': 'text/plain; charset=utf-8' });
      const { rest } = downlinks.get(sid) ?? {};
      downlinks.set(sid, { res });
      return rest ? send(sid, rest) : res.write(channelFrame([0, ['noop']]));
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    res.writeHead(200, cors).end('10\n[1,2,7]');
    const { start } = JSON.parse(new URLSearchParams(body).get('req0___data__'));
    if (!start) return;
    const name = JSON.parse(start.variablesJson).input.request.query.text, answer = answers[name];
    await send(sid, answer.pieces, name);
    if (!answer.rest && !answer.close) return;
    downlinks.get(sid).rest = answer.rest;
    downlinks.get(sid).res.end();
  }
  async function send(sid, pieces, name) {
    for (const piece of pieces) {
      if (piece === null) await new Promise(resolve => held.set(name, resolve));
      else downlinks.get(sid).res.write(piece);
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  }
  const server = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    const url = new URL(req.url, origin);
    if (req.headers.host === channelHost) return relay(url, req, res);
    if (url.pathname === '/app') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy':
        "default-src 'none'; connect-src 'self' https://" + channelHost + "; script-src 'self'; style-src 'unsafe-inline'; require-trusted-types-for 'script'; trusted-types 'none'" });
      return res.end(`<button data-test-id="google-account-button" aria-label="Google Account: Test (owner@example.test)"></button>
        <button aria-label="关闭临时对话">临时对话</button><button id="new" aria-label="新建对话"></button><main></main>
        <form><rich-textarea><div contenteditable="true" style="white-space:pre-wrap"></div></rich-textarea>
        <button type="button" aria-label="已选模型：Neon 高"></button><button type="button" aria-label="发送消息" id="send"></button></form>
        <script src="/app.js?${url.searchParams}"></script>`);
    }
    if (url.pathname === '/app.js') return res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' })
      .end(`window.endpoint = ${JSON.stringify(endpoint)}; window.channel = 'https://${channelHost}'; (${gemini})({ via: ${JSON.stringify(url.searchParams.get('via'))} });`);
    if (url.pathname === '/view') return res.end(JSON.stringify(answers[decodeURIComponent(url.search.slice(1))]));
    if (url.pathname !== endpoint) return res.writeHead(404).end();
    let name = '';
    for await (const chunk of req) name += chunk;
    const answer = answers[name], bytes = Buffer.from(answer.body);
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    // 三次写出，切点落在多字节字符或半帧中间。
    const cuts = [0, bytes.indexOf(Buffer.from('😀')) + 2 || 40, bytes.length - 25, bytes.length].sort((a, b) => a - b);
    for (let i = 1; i < cuts.length; i++) {
      if (answer.slow && i === 2) await new Promise(resolve => held.set(name, resolve));
      res.write(bytes.subarray(cuts[i - 1], cuts[i]));
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    if (answer.cut) res.destroy();
    else res.end();
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE);
  // 除合成服务外所有域名都不可达。
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_SHELL, args: [
    '--host-resolver-rules=' + ['gemini.google.com', channelHost].map(host => 'MAP ' + host + ':443 127.0.0.1:' + server.address().port).join(', ') + ', MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
  t.after(() => browser.close());

  // 每个场景各有独立的浏览器环境、网关登记和黑匣子。指令和回报走真实的 poll、Turns 和 blackbox。
  async function open({ via = 'fetch', legacy = false, script = source, before = '' } = {}) {
    const root = await mkdtemp(join(dir, 'state-'));
    const box = blackbox(root);
    const turns = new Turns(event => box.add(event.turn, event));
    const messages = [], pending = new Map(), errors = [];
    let outbox = [], id = 0, waiting;
    const bridge = { tab() { return this.page; }, busy: () => false, take: () => turns.take(outbox.splice(0)),
      touch(page, claim) { this.page = page; if (claim) Object.assign(page, { registration: {}, generation: 7 }); } };
    const context = await browser.newContext({ ignoreHTTPSErrors: true, serviceWorkers: 'block' });
    await context.exposeFunction('transport', ({ url, data }) => {
      const { pathname, searchParams } = new URL(url);
      if (pathname === '/bridge/poll') {
        const batch = poll(bridge, searchParams);
        if (legacy) delete batch.diagnostics;
        return { status: Object.keys(batch).length ? 200 : 204, responseText: JSON.stringify(batch) };
      }
      const body = JSON.parse(data);
      messages.push(JSON.parse(data));
      let status = 204;
      turns.accept({ body }, { sendStatus: code => { status = code; }, status: code => ({ json: () => { status = code; } }) },
        () => { if (body.behaviour === 'ack') pending.delete(body.id); }, bridge.page, pending);
      if (['message_completed', 'error'].includes(body.behaviour)) waiting?.resolve(body);
      return { status, responseText: '' };
    });
    // 与脚本管理器一样在文档开始时注入，先于网页脚本。
    if (script) await context.addInitScript(`(() => {
      const unsafeWindow = window, GM_info = { script: { version: 'test' } };
      const GM_xmlhttpRequest = request => window.transport({ url: request.url, data: request.data }).then(request.onload);
      ${before}
      ${script}
    })()`);
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/app?via=' + via);
    if (script) {
      await page.getByRole('button', { name: /连接 Coda/ }).click();
      await page.getByRole('button', { name: /Bridge active/ }).waitFor();
    }
    let previousId;
    const command = (name, fields = {}) => {
      turns.command(name, ++id, bridge.page);
      pending.set(id, { reject() {} });
      outbox.push({ command: name, id, ...fields });
      return id;
    };
    return {
      page, messages, errors, context,
      delivered: () => messages.filter(message => message.behaviour === 'message_completed').map(message => [message.finalText, message.source]),
      state: () => page.evaluate(() => window.fixture),
      // 返回后本轮已在途，result 等到完成、失败或取消。
      ask(text, fresh = false) {
        const turn = box.open({});
        turns.release();
        turns.begin(turn);
        waiting = Promise.withResolvers();
        if (fresh) {
          command('new_chat');
          previousId = undefined;
        }
        command('prompt', { text });
        const start = command('start_completion', { previousId });
        const { promise } = waiting;
        const record = async result => {
          box.finish(turn, { result });
          const name = readdirSync(join(root, 'blackbox')).find(item => item.endsWith(turn));
          return JSON.parse(readFileSync(join(root, 'blackbox', name, 'record.json'), 'utf8'));
        };
        return {
          async result() {
            const body = await promise;
            if (body.behaviour === 'message_completed') previousId = start;
            return record(body.behaviour === 'error' ? 'failed' : 'completed');
          },
          async cancel() {
            command('stop_response');
            while (!messages.some(message => message.behaviour === 'trace')) await new Promise(resolve => setTimeout(resolve, 20));
            return record('cancelled');
          },
        };
      },
    };
  }
  const until = async condition => { while (!await condition()) await new Promise(resolve => setTimeout(resolve, 20)); };
  const network = record => record.networkResponse.body;
  const consumed = name => [name, answers[name].body];

  const scenarios = {
    async '两种请求方式：连续两轮都捕获，网页收到的内容与服务端逐字节一致'() {
      await Promise.all(['fetch', 'xhr'].map(async via => {
        const app = await open({ via }), bare = await open({ via, script: '' });
        const first = await app.ask('问一').result();
        const body = network(first);
        assert.deepEqual({ ...body, ms: 0 }, { status: 'captured', requests: 1, via, http: 200, cid: 'c_1', rid: 'r_1', rcid: 'rc_r_1',
          candidates: 1, completed: true, end: 'eof', bytes: Buffer.byteLength(answers.问一.body), ms: 0, truncated: false,
          text: '你好 😀 世界' + end, thoughts: '先想想' });
        assert.ok(body.ms > 0);
        assert.deepEqual(first.networkComparison, { type: 'network-dom-comparison', sensitive: true, same: true,
          lengths: { network: body.text.length, dom: body.text.length } });
        assert.equal(first.answer.text, body.text);
        assert.equal(first.events.find(event => event.stage === 'send').network, undefined);
        assert.equal(network(await app.ask('问二').result()).text, '第二轮' + end);
        await bare.page.evaluate(() => Promise.all(['问一', '问二'].map(name => window.request(window.endpoint, name))));
        const state = await app.state(), plain = await bare.state();
        assert.deepEqual(state.consumed, [consumed('问一'), consumed('问二')]);
        assert.deepEqual(plain.consumed.sort(), state.consumed.sort());
        assert.deepEqual([state.violations, state.failures, app.errors], [[], [], []]);
        assert.deepEqual(app.delivered(), [['你好 😀 世界' + end, 'network'], ['第二轮' + end, 'network']]);
        assert.deepEqual(first.delivery, { source: 'network' });
      }));
    },
    async '交付的正文与网络原文逐字一致，网页还原不同时同页续轮不被误拒'() {
      const app = await open();
      const records = [await app.ask('富文本').result(), await app.ask('富文本追问').result(), await app.ask('列表').result()];
      assert.deepEqual(app.delivered(), [[markdown, 'network'], [markdown + '再答', 'network'], ['说明\n\n* 甲' + end, 'network']]);
      assert.deepEqual(records.map(record => [record.outcome.result, record.networkComparison.same, record.answer.text]), [
        ['completed', false, '步骤\n\n- 甲 子项 孙项\n\n列 值 a|b 1'], ['completed', false, '再答的网页写法'], ['completed', false, '说明\n\n- 甲' + end]]);
      assert.equal((await app.state()).sent, 3);
      assert.ok(app.messages.every(message => !message.delta));
    },
    async '有富内容、带错误码时整轮用 DOM，之后的轮次照常用网络'() {
      const app = await open();
      const records = [await app.ask('附图').result(), await app.ask('答后报错').result(), await app.ask('富文本追问').result()];
      assert.deepEqual(records.map(record => record.delivery), [{ source: 'dom', reason: 'rich_content', detail: '22 array(1){0:string(2)}' },
        { source: 'dom', reason: 'error_code', detail: '1013' }, { source: 'network' }]);
      assert.deepEqual(app.delivered(), [['见图和卡片', undefined], ['网页上的回答', undefined], [markdown + '再答', 'network']]);
    },
    async '完整候选之后出现禁止重试的错误码时，网页正文照常稳定也不交付'() {
      const app = await open();
      const record = await app.ask('答后额度用完').result();
      assert.deepEqual([record.outcome.result, app.delivered()], ['failed', []]);
      const { reason, blocked } = app.messages.find(message => message.behaviour === 'error');
      assert.deepEqual([reason, blocked], ['quota', 'code']);
    },
    async '上一轮的完整候选后面跟着本轮编号时，不交旧正文，整轮用 DOM'() {
      const app = await open();
      await app.ask('问一').result();
      const record = await app.ask('混帧').result();
      assert.deepEqual(record.delivery, { source: 'dom', reason: 'ambiguous', detail: 'mixed_ids' });
      assert.deepEqual(app.delivered().at(-1), ['网页上的新回答', undefined]);
    },
    async '网络正文与 DOM 还原不同时，记第一个不同的位置和两边上下文'() {
      const record = await (await open()).ask('列表').result();
      const [web, dom] = ['说明\n\n* 甲' + end, '说明\n\n- 甲' + end];
      assert.equal(record.answer.text, dom);
      assert.deepEqual(record.networkComparison, { type: 'network-dom-comparison', sensitive: true, same: false,
        lengths: { network: web.length, dom: dom.length }, at: 4, network: web, dom });
    },
    async '引用标记去掉后交付网络正文，黑匣子记下次数，并用去掉后的正文与 DOM 对比'() {
      const app = await open(), record = await app.ask('引用').result(), text = '说明。' + end;
      assert.deepEqual(app.delivered(), [[text, 'network']]);
      assert.deepEqual(record.delivery, { source: 'network',
        marks: { citeStart: 1, cite: 1, other: 0, placeholder: 0, before: text.length + 25, after: text.length } });
      assert.deepEqual([record.networkComparison.same, record.networkComparison.lengths.network], [true, text.length]);
    },
    async '流内错误码、协议变形和中途断开分别记下，轮次结局仍只由网页决定'() {
      const [broken, changed, cut] = await Promise.all(['报错', '变形', '断开'].map(async name => {
        const app = await open();
        const record = await app.ask(name).result();
        return { record, body: network(record), state: await app.state(), delivered: app.delivered() };
      }));
      // 两边都确认不了时照旧报失败，留下网络这边的原因。
      assert.equal(broken.record.outcome.result, 'failed');
      assert.deepEqual([broken, changed, cut].map(({ record, delivered }) => [record.delivery, delivered]), [
        [{ source: 'dom', reason: 'error_code', detail: '1013' }, []],
        [{ source: 'dom', reason: 'unparsable', detail: 'candidates' }, [['仍可读' + end, undefined]]],
        [{ source: 'dom', reason: 'truncated', detail: 'error' }, [['断开前' + end, undefined]]]]);
      assert.deepEqual([broken.body.status, broken.body.http, broken.body.errorCode], ['captured', 200, 1013]);
      assert.deepEqual([changed.record.outcome.result, changed.body.status, changed.body.reason], ['completed', 'unparsable', 'candidates']);
      assert.match(changed.body.fragment, /新形状/);
      assert.equal(changed.record.networkComparison, null);
      assert.deepEqual(changed.state.consumed, [consumed('变形')]);
      assert.deepEqual([cut.record.outcome.result, cut.body.status, cut.body.end, cut.body.truncated], ['completed', 'truncated', 'error', true]);
      assert.deepEqual(cut.state.failures, [['断开', 'TypeError']]);
    },
    async '网页显示完整回答后响应迟迟不结束、流收完却没有完成标记时，退回 DOM 并分开记，不生成对比'() {
      const records = await Promise.all(['先显示', '无标记'].map(async name => (await open()).ask(name).result()));
      release('先显示');
      assert.deepEqual(records.map(record => [record.outcome.result, network(record).status, network(record).reason, record.networkComparison]),
        [['completed', 'truncated', 'still_open', null], ['completed', 'truncated', 'not_completed', null]]);
      assert.deepEqual(records.map(record => record.delivery), ['still_open', 'not_completed'].map(detail => ({ source: 'dom', reason: 'incomplete', detail })));
    },
    async '网页先显示完整回答，响应稍后收完时仍交付网络正文'() {
      answers.稍后收完 = { ...answers.先显示, body: reply('* 稍后' + end, ['c_7', 'r_9']), blocks: [['ul', '稍后' + end]] };
      const app = await open();
      await app.page.evaluate(() => { window.early = true; });
      const turn = app.ask('稍后收完');
      await until(async () => held.has('稍后收完') && await app.page.evaluate(() => document.querySelector('message-actions')));
      await new Promise(resolve => setTimeout(resolve, 1200));
      assert.deepEqual(app.delivered(), []);
      release('稍后收完');
      assert.deepEqual((await turn.result()).delivery, { source: 'network' });
      assert.deepEqual(app.delivered(), [['* 稍后' + end, 'network']]);
    },
    async '网页没处理的请求失败照常触发一次未处理拒绝'() {
      const app = await open();
      await app.page.evaluate(() => {
        window.unhandled = [];
        addEventListener('unhandledrejection', event => { window.unhandled.push(event.reason.name); event.preventDefault(); });
        document.querySelector('#send').addEventListener('click', () => { fetch('/broken/StreamGenerate', { method: 'POST' }); });
      });
      await app.page.route('**/broken/StreamGenerate', route => route.abort());
      const record = await app.ask('问一').result();
      assert.deepEqual([record.outcome.result, network(record).reason], ['completed', 'multiple_requests']);
      assert.deepEqual(await app.page.evaluate(() => window.unhandled), ['TypeError']);
    },
    async '探针内部抛错或读不到响应时网页照常，记为捕获不可用'() {
      const cases = [
        [{ before: 'Response.prototype.clone = () => { throw Error("克隆失败"); };' }, /克隆失败/],
        [{ via: 'binary' }, /responseText/],
        [{ before: 'delete window.EventTarget;' }, /./],
        [{ before: 'Object.freeze(XMLHttpRequest.prototype);' }, /./],
      ];
      await Promise.all(cases.map(async ([options, reason]) => {
        const app = await open(options);
        const record = await app.ask('问一').result();
        assert.equal(record.outcome.result, 'completed');
        assert.equal(network(record).status, 'unavailable');
        assert.match(network(record).reason, reason);
        assert.deepEqual([record.delivery.source, record.delivery.reason], ['dom', 'unavailable']);
        assert.deepEqual(app.delivered(), [['你好 😀 世界' + end, undefined]]);
        assert.deepEqual((await app.state()).consumed, [consumed('问一')]);
        assert.deepEqual(app.errors, []);
      }));
    },
    async '同轮两个生成请求、晚到的旧回答记为有歧义，不关联正文'() {
      const twice = await open(), stale = await open();
      assert.equal(network(await twice.ask('问一').result()).status, 'captured');
      const body = network(await twice.ask('重复').result());
      assert.deepEqual([body.status, body.reason, body.requests, body.text], ['ambiguous', 'multiple_requests', 2, undefined]);
      // 歧义轮不动锚点，紧跟着的正常轮照常捕获并对比。
      const next = await twice.ask('问二').result();
      assert.deepEqual([network(next).status, next.networkComparison.same], ['captured', true]);
      await stale.ask('问一').result();
      const old = await stale.ask('旧帧').result();
      assert.deepEqual([network(old).status, network(old).reason, network(old).text], ['ambiguous', 'stale_response', undefined]);
      assert.equal(old.networkComparison, null);
      assert.deepEqual([body, network(old)].map(item => item.reason), ['multiple_requests', 'stale_response']);
      assert.deepEqual(old.delivery, { source: 'dom', reason: 'ambiguous', detail: 'stale_response' });
      assert.deepEqual(twice.delivered().map(([, from]) => from), ['network', undefined, 'network']);
    },
    async '发送前已在途的旧请求和另一标签页的请求都不进入本轮'() {
      const app = await open();
      await app.page.evaluate(() => { window.request(window.endpoint, '旧请求'); });
      await until(() => held.has('旧请求'));
      const other = await app.context.newPage();
      await other.goto(origin + '/app?via=fetch');
      const turn = app.ask('慢');
      await until(() => held.has('慢'));
      release('旧请求');
      await other.evaluate(() => window.request(window.endpoint, '别的标签'));
      await until(async () => (await app.state()).consumed.length === 1);
      release('慢');
      const record = await turn.result();
      assert.deepEqual([network(record).status, network(record).requests, network(record).text], ['captured', 1, '慢回答' + end]);
      assert.doesNotMatch(JSON.stringify(record), /早先的请求|另一标签/);
      assert.deepEqual(app.delivered(), [['慢回答' + end, 'network']]);
    },
    async '取消时留下已收到的部分，之后到达的响应不写进原轮，也不串到下一轮'() {
      answers.取消 = { ...answers.慢, body: reply('取消后才到的正文' + end, ['c_6', 'r_7']) };
      const app = await open();
      const turn = app.ask('取消');
      await until(() => held.has('取消'));
      const cancelled = await turn.cancel();
      assert.equal(network(cancelled).end, 'open');
      const next = app.ask('问一', true);
      await until(async () => (await app.state()).sent === 2);
      release('取消');
      const record = await next.result();
      assert.deepEqual([network(record).status, network(record).requests, network(record).rid], ['captured', 1, 'r_1']);
      assert.doesNotMatch(JSON.stringify([cancelled, record]), /取消后才到/);
      assert.deepEqual(app.delivered(), [['你好 😀 世界' + end, 'network']]);
      assert.ok((await app.state()).consumed.some(([name, text]) => name === '取消' && text === answers.取消.body));
    },
    async '新传输：真实采样连续两轮按原分块重放，正文逐字交付，来源是网络'() {
      const app = await open({ via: 'graphql' });
      for (const sample of samples) {
        const record = await app.ask(sample.question).result(), body = network(record);
        assert.deepEqual(app.delivered().at(-1), [sample.text, 'network']);
        assert.deepEqual([record.delivery, record.networkComparison.same], [{ source: 'network' }, false]);
        assert.deepEqual([body.transport, body.status, body.end, body.requests, body.http], ['graphql', 'captured', 'eof', 1, 200]);
        assert.ok(body.frames.endsWith(sample.response));
        // 认领依据只留摘要。
        for (const value of Object.values(body.claim)) assert.match(value, /^[a-f0-9]{16}$/);
        assert.deepEqual(Object.keys(body.claim), ['subscription', 'turn']);
      }
      const state = await app.state();
      assert.ok(samples.every((sample, i) => state.consumed[i][1].endsWith(sample.response)));
      assert.deepEqual([state.violations, state.failures, app.errors], [[], [], []]);
    },
    async '新传输：下行在半帧处断开又重连时仍交付网络正文'() {
      const app = await open({ via: 'graphql' });
      const record = await app.ask('重连').result();
      assert.deepEqual([record.delivery, app.delivered()], [{ source: 'network' }, [['7', 'network']]]);
    },
    async '新传输：两个 start 分不清、没有结束标记时整轮用 DOM，原因写进黑匣子'() {
      await Promise.all([['两个 start', 'ambiguous', 'multiple_requests'], ['少了结束', 'incomplete', 'not_completed']].map(async ([name, reason, detail]) => {
        const app = await open({ via: 'graphql' });
        const record = await app.ask(name).result();
        assert.deepEqual([record.delivery, app.delivered()], [{ source: 'dom', reason, detail }, [['网页写法：' + name, undefined]]]);
      }));
    },
    async '新传输：只报通用 INTERNAL 时不交付，也不点重新生成'() {
      const app = await open({ via: 'graphql' });
      const record = await app.ask('生成报错').result();
      assert.deepEqual([record.outcome.result, record.delivery, app.delivered()],
        ['failed', { source: 'dom', reason: 'error_code', detail: 'generate_error' }, []]);
      assert.deepEqual([network(record).status, network(record).failure, (await app.state()).retried], ['captured', 'generate_error', undefined]);
      assert.ok(network(record).frames.includes('bardErrorCode'));
      const stop = record.events.find(event => event.stage === 'regenerate');
      assert.deepEqual([stop.blocked, stop.errors], ['unconfirmed', network(record).errors]);
      assert.deepEqual(stop.errors, [{ layer: 'generate', codes: ['INTERNAL'], bardErrorCodes: [1013] }]);
    },
    async '新传输：临时错误后面的禁止码只到一半时不点重新生成，补齐后按禁止码停下'() {
      const app = await open({ via: 'graphql' }), name = '先显示，禁止码补齐';
      const turn = app.ask(name);
      await app.page.getByRole('button', { name: '重新生成' }).waitFor();
      // 网页标错满 1.5 秒就会判定失败，等过这个时间再补齐。
      await app.page.waitForTimeout(3000);
      assert.equal((await app.state()).retried, undefined);
      assert.ok(!app.messages.some(message => message.behaviour === 'error'));
      release(name);
      const record = await turn.result(), stops = record.events.filter(event => event.stage === 'regenerate');
      assert.deepEqual([record.outcome.result, (await app.state()).retried], ['failed', undefined]);
      const { reason, blocked } = app.messages.find(message => message.behaviour === 'error');
      assert.deepEqual([reason, blocked], ['thinking', 'code']);
      assert.deepEqual(stops.map(event => [event.step, event.blocked, event.errors]), [['stop', 'code', [
        { layer: 'generate', codes: ['UNAVAILABLE'], bardErrorCodes: [1014] },
        { layer: 'channel', codes: ['RESOURCE_EXHAUSTED'], bardErrorCodes: [1037] }]]]);
    },
    async '新传输：临时错误后面的半帧一直不补齐时停下，不点重新生成'() {
      const app = await open({ via: 'graphql' });
      const record = await app.ask('先显示，禁止码不补').result(), body = network(record);
      assert.deepEqual([record.outcome.result, (await app.state()).retried], ['failed', undefined]);
      const { reason, blocked } = app.messages.find(message => message.behaviour === 'error');
      assert.deepEqual([reason, blocked], ['temporary', 'incomplete']);
      assert.deepEqual([body.status, body.reason, body.failure, body.settled], ['truncated', 'still_open', 'generate_error', false]);
      assert.deepEqual(record.events.filter(event => event.stage === 'regenerate').map(event => [event.step, event.blocked]), [['stop', 'incomplete']]);
    },
    async '新脚本配旧网关时照常完成，不捎记录，也不克隆响应'() {
      const app = await open({ legacy: true, before: 'const clone = Response.prototype.clone; Response.prototype.clone = function () { window.cloned = true; return clone.call(this); };' });
      const record = await app.ask('问一').result();
      assert.equal(record.outcome.result, 'completed');
      assert.equal(network(record), null);
      assert.ok(app.messages.every(message => !('trace' in message) && !('source' in message)));
      assert.equal(app.delivered()[0][0], '你好 😀 世界' + end);
      assert.equal(await app.page.evaluate(() => window.cloned), undefined);
    },
    async '旧脚本配新网关时照常完成，网络两项留空'() {
      // 旧脚本的回报里没有网络捕获。CAPTURE_OLD_SCRIPT 可指向真正的旧版脚本。
      const old = process.env.CAPTURE_OLD_SCRIPT ? readFileSync(process.env.CAPTURE_OLD_SCRIPT, 'utf8')
        : source.replace(/network: stage === .*?summary\(\), /, '');
      assert.notEqual(old, source);
      const wrapped = `document.addEventListener('DOMContentLoaded', () => { ${old} });`;
      const record = await (await open({ script: wrapped })).ask('问一').result();
      assert.equal(record.outcome.result, 'completed');
      assert.deepEqual([record.answer.text, network(record), record.networkComparison], ['你好 😀 世界' + end, null, null]);
    },
  };
  // 场景互不共用状态，同时运行。
  await Promise.all(Object.entries(scenarios).map(([name, run]) => t.test(name, { timeout: 30_000 }, run)));
});

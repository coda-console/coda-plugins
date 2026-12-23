import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { extract } from './stream-fixture.mjs';

const url = 'https://gemini.google.com/u/2/_/BardChatUi/data/assistant.lamda.BardFrontendService/StreamGenerate?rt=c';
const encode = text => new TextEncoder().encode(text);
const settle = () => new Promise(resolve => setTimeout(resolve, 5));

// 不经浏览器核对探针本身：网页拿到的返回值原样，消息只在武装期间发出，任何故障都不外泄。
function setup({ fetch, accept = () => true, maxTime = 60_000, Response = globalThis.Response } = {}) {
  class XMLHttpRequest extends EventTarget {
    text = '';
    code = 200;
    get responseText() { return this.text; }
    get status() { return this.code; }
    open(...args) { this.opened = args; return 'opened'; }
    send(...args) { this.sent = args; return 'sent'; }
    fire(type, text = '') {
      this.text += text;
      this.dispatchEvent(Object.assign(new Event(type), { loaded: this.text.length }));
    }
  }
  const page = { fetch, XMLHttpRequest, EventTarget, Promise, Response, Request, URL, setTimeout, clearTimeout,
    document: { baseURI: 'https://gemini.google.com/app' }, location: { origin: 'https://gemini.google.com' } };
  const messages = [];
  const probe = extract('installProbe', { URL })(page, maxTime, message => { messages.push(message); return accept(message); });
  return { page, probe, messages, types: () => messages.map(message => message.type) };
}
const text = messages => messages.filter(m => m.type === 'chunk').map(m => typeof m.data === 'string' ? m.data : new TextDecoder().decode(m.data)).join('');

test('fetch 未旁读时返回原 Promise，旁读时交回同一响应，参数与 this 不变，只读副本', async () => {
  const response = new Response('网页内容');
  const promise = Promise.resolve(response);
  let call;
  const { page, probe, messages, types } = setup({ fetch(...args) { call = [this, ...args]; return promise; } });
  const init = { method: 'POST', body: '不外传' };
  assert.equal(page.fetch(url, init), promise);
  await settle();
  assert.deepEqual(messages, []);
  probe.arm('k');
  assert.equal(page.fetch('/other', init), promise);
  const observed = page.fetch(url, init);
  assert.deepEqual([call[0] === page, call[1], call[2] === init, call.length], [true, url, true, 3]);
  assert.equal(await observed, response);
  assert.equal(await response.text(), '网页内容');
  await settle();
  assert.deepEqual(types(), ['request', 'response', 'chunk', 'end']);
  assert.equal(text(messages), '网页内容');
  assert.ok(messages.every(message => message.key === 'k'));
  assert.ok(!JSON.stringify(messages).includes('不外传'));
});

test('只认同源 POST StreamGenerate，字符串、URL 和 Request 都识别', async () => {
  const { page, probe, messages } = setup({ fetch: async () => new Response('x') });
  probe.arm('k');
  for (const [input, init] of [[url], [url, { method: 'GET' }], [url.replace('gemini.', 'other.'), { method: 'POST' }],
    [url.replace('StreamGenerate', 'StreamGenerateOther'), { method: 'POST' }], ['/log?next=/StreamGenerate', { method: 'POST' }], [undefined], [{}, null]])
    await page.fetch(input, init);
  await settle();
  assert.deepEqual(messages, []);
  for (const [input, init] of [[url.slice(25), { method: 'post' }], [new URL(url), { method: 'POST' }], [new Request(url, { method: 'POST' })]]) {
    messages.length = 0;
    await page.fetch(input, init);
    await settle();
    assert.equal(messages[0]?.type, 'request');
  }
});

test('克隆、读取和回报出错时网页照常拿到响应，故障另记', async () => {
  class Broken extends Response { clone() { throw Error('克隆失败'); } }
  for (const options of [
    { fetch: async () => new Broken('正文'), Response: Broken },
    { fetch: async () => new Response('正文'), accept(message) { if (message.type === 'chunk') throw Error('回报失败'); return true; } },
  ]) {
    const { page, probe, messages } = setup(options);
    probe.arm('k');
    assert.equal(await (await page.fetch(url, { method: 'POST' })).text(), '正文');
    await settle();
    assert.match(messages.at(-1).text, /失败/);
    assert.equal(messages.at(-1).type, 'fault');
  }
  const rejected = Error('网络错误');
  const { page, probe, messages } = setup({ fetch: () => Promise.reject(rejected) });
  probe.arm('k');
  await assert.rejects(page.fetch(url, { method: 'POST' }), error => error === rejected);
  await settle();
  assert.deepEqual(messages.map(message => [message.type, message.end]), [['request', undefined], ['end', 'error']]);
  probe.disarm();
});

test('网页参数里的 getter 和 toString 只由原生调用触发一次，识别不了就不观察', async () => {
  const reads = {};
  const counted = (name, value) => { reads[name] = (reads[name] ?? 0) + 1; return value; };
  const { page, probe, messages } = setup({
    // 与浏览器一样，每个参数各读一次。
    fetch: async (input, init) => { String(input); void init?.method; return new Response('x'); },
  });
  probe.arm('k');
  await page.fetch(url, { get method() { return counted('method', 'POST'); } });
  await page.fetch(url, Object.create({ get method() { return counted('inherited', 'POST'); } }));
  await page.fetch({ toString: () => counted('text', url), get url() { return counted('url', url); }, get href() { return counted('href', url); } }, { method: 'POST' });
  await page.fetch(url, { method: { toString: () => counted('object', 'POST') } });
  assert.deepEqual(reads, { method: 1, inherited: 1, text: 1 });
  assert.deepEqual(messages, []);
  // XHR 的假原生 open 不读参数，读到就是探针读的。
  const xhr = new page.XMLHttpRequest();
  xhr.open({ toString: () => counted('xhr') }, { toString: () => counted('xhr'), get href() { return counted('xhr', url); } });
  xhr.open('POST', { get href() { return counted('xhr', url); } });
  xhr.send();
  assert.equal(reads.xhr, undefined);
  assert.deepEqual(messages, []);
  xhr.open('POST', new URL(url));
  xhr.send();
  assert.equal(messages[0].type, 'request');
  probe.disarm();
});

test('网页没处理的拒绝照常触发一次未处理拒绝，处理了的不触发', () => {
  // 测试运行器自己会接管未处理拒绝，所以放到子进程里数。
  const run = armed => execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { extract } from ${JSON.stringify(new URL('./stream-fixture.mjs', import.meta.url).href)};
    class XMLHttpRequest { open() {} send() {} get responseText() {} get status() {} }
    const page = { fetch: name => Promise.reject(Error('断网')), XMLHttpRequest, EventTarget, Promise, Response, Request, URL, setTimeout, clearTimeout,
      document: { baseURI: 'https://gemini.google.com/app' }, location: { origin: 'https://gemini.google.com' } };
    const seen = [], types = [];
    process.on('unhandledRejection', error => seen.push(error.message));
    const probe = extract('installProbe', { URL })(page, 60_000, message => types.push(message.type) > 0);
    if (${armed}) probe.arm('k');
    page.fetch(${JSON.stringify(url)}, { method: 'POST' });
    page.fetch(${JSON.stringify(url)}, { method: 'POST' }).catch(error => seen.push('已处理 ' + error.message));
    setTimeout(() => { console.log(JSON.stringify({ seen, types })); process.exit(); }, 20);
  `], { encoding: 'utf8' });
  const seen = ['已处理 断网', '断网'];
  assert.deepEqual(JSON.parse(run(false)), { seen, types: [] });
  assert.deepEqual(JSON.parse(run(true)), { seen, types: ['request', 'request', 'end'] });
});

test('控制侧拒收、超时和解除武装都取消观察支路，网页那一支继续读完', async () => {
  for (const mode of ['拒收', '超时', '解除']) {
    let source;
    const { page, probe, messages } = setup({ maxTime: mode === '超时' ? 15 : 60_000,
      accept: message => mode !== '拒收' || message.type !== 'chunk',
      fetch: async () => new Response(new ReadableStream({ start(controller) { source = controller; } })) });
    probe.arm('k');
    const reply = await page.fetch(url, { method: 'POST' });
    source.enqueue(encode('一'));
    await new Promise(resolve => setTimeout(resolve, 30));
    if (mode === '解除') probe.disarm();
    const count = messages.length;
    source.enqueue(encode('二'));
    source.close();
    assert.equal(await reply.text(), '一二', mode);
    await settle();
    assert.equal(messages.length, count, mode);
    assert.equal(text(messages), '一', mode);
    if (mode === '超时') assert.equal(messages.at(-1).end, 'limit');
  }
});

test('XHR 增量读取并在 load 时补尾，error、abort、timeout 分别记下，返回值不变', () => {
  const { page, probe, messages } = setup();
  probe.arm('k');
  for (const last of ['load', 'error', 'abort', 'timeout']) {
    messages.length = 0;
    const xhr = new page.XMLHttpRequest();
    assert.equal(xhr.open('POST', url, true), 'opened');
    assert.equal(xhr.send('正文'), 'sent');
    assert.deepEqual([xhr.opened, xhr.sent], [['POST', url, true], ['正文']]);
    xhr.fire('progress', '开');
    xhr.fire('progress', '头');
    xhr.fire(last, '尾');
    xhr.fire('progress', '之后');
    assert.equal(text(messages), last === 'load' ? '开头尾' : '开头');
    assert.equal(messages.at(-1).end, last === 'load' ? 'eof' : last);
  }
  // 非文本模式读不到 responseText，只记故障。
  const binary = new page.XMLHttpRequest();
  Object.defineProperty(page.XMLHttpRequest.prototype, 'responseText', { get() { return this.text; } });
  binary.open('POST', url);
  binary.send();
  Object.defineProperty(binary, 'text', { get() { throw Error('不是文本模式'); }, set() {} });
  binary.dispatchEvent(new Event('progress'));
  assert.equal(messages.at(-1).text, '不是文本模式');
});

test('武装前打开的 XHR 标为来源不明，旧实例重开后不再读，同轮第二个请求也上报', () => {
  const { page, probe, messages } = setup();
  const early = new page.XMLHttpRequest();
  early.open('POST', url);
  probe.arm('k');
  early.send();
  assert.equal(messages.at(-1).known, false);
  early.open('GET', '/other');
  early.fire('progress', '别的响应');
  assert.equal(text(messages), '');
  const next = new page.XMLHttpRequest();
  next.open('POST', url);
  next.send();
  assert.deepEqual(messages.filter(m => m.type === 'request').map(m => m.known), [false, true]);
  probe.disarm();
  next.fire('load', '晚到');
  assert.equal(text(messages), '');
});

test('武装期间只计 POST 上传请求的次数，不旁读，其他地址不计', async () => {
  const { page, probe, messages } = setup({ fetch: async () => new Response('x') });
  const upload = 'https://content-push.googleapis.com/upload/';
  await page.fetch(upload, { method: 'POST' });
  probe.arm('k');
  await page.fetch(upload, { method: 'POST', body: '不外传' });
  await page.fetch(upload, { method: 'GET' });
  await page.fetch('/uploads', { method: 'POST' });
  await page.fetch('/log?next=/upload', { method: 'POST' });
  const xhr = new page.XMLHttpRequest();
  xhr.open('POST', upload);
  assert.equal(xhr.send('不外传'), 'sent');
  xhr.fire('load', '上传结果');
  await settle();
  assert.deepEqual(messages.map(message => ({ ...message })), [{ key: 'k', type: 'upload' }, { key: 'k', type: 'upload' }]);
});

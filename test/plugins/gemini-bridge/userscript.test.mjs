import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { scriptURL } from '../../../plugins/gemini-bridge/scripts/status.mjs';

const source = await readFile(new URL('../../../plugins/gemini-bridge/scripts/gemini-bridge.user.js', import.meta.url), 'utf8');
const marker = '{"pi_request":"db387ec0","calls":[{"name":"lookup","arguments":{"slot":"sample"}}]}';

test('托管安装链接锁定到随包发布的脚本，外置配置保留旧版', () => {
  const url = scriptURL({ 'gemini-bridge.managed': true, 'gemini-bridge.enabled': true });
  assert.ok(url.endsWith('@' + source.match(/@version\s+(\S+)/)[1] + '/scripts/gemini-bridge.user.js'));
  assert.match(scriptURL({ 'gemini-bridge.enabled': true }), /ChuTM\/gemini-bridge\/[a-f0-9]{40}\//);
});

// 运行完整用户脚本。虚拟时间推进轮询和流式观察，所有请求均在内存内回执。
function page({ english = false, reject, conflict, reuse = false, quill = false, auto, legacy = false } = {}) {
  let now = 0;
  // 新网关在指令批次里声明收得下黑匣子记录，0.2.18 网关没有这一项。
  const batch = () => ({ commands: commands.splice(0), ...(!legacy && { diagnostics: true }) });
  const timers = [], commands = [], events = [], sent = [], traces = [];
  const element = (name, extra = {}) => ({
    isConnected: true, childNodes: [], innerText: '', closest: () => null, getClientRects: () => [1],
    hasAttribute: () => false, getAttribute: key => key === 'aria-label' ? name : null,
    querySelectorAll: () => [], querySelector: () => null,
    matches: () => false, ...extra,
  });
  const editor = element('', {
    matches: selector => quill && selector === '.ql-editor',
    firstElementChild: quill ? { localName: 'p' } : null,
    contains(node) { return node === this; },
    focus() {},
    replaceChildren(content) {
      this.childNodes = quill ? content.childNodes : [content];
      this.rendered = quill ? this.childNodes.map(p => p.textContent).join('\n\n')
        : content.style.whiteSpace === 'pre-wrap' ? content.textContent : content.textContent.replace(/\s+/g, ' ');
    },
    dispatchEvent(event) { page.inputs.push(event); },
  });
  // 模拟直接输入或清空时浏览器对编辑器子节点的同步更新。
  Object.defineProperty(editor, 'innerText', {
    configurable: true,
    get() { return this.rendered ?? ''; },
    set(value) {
      this.rendered = value;
      this.childNodes = value ? [{ nodeType: 3, nodeValue: value }] : [];
    },
  });
  const temp = element(english ? 'Turn off temporary chat' : '关闭临时对话');
  const model = element('', {
    getAttribute: key => key === 'aria-label' ? (english ? 'Selected model: ' : '已选模型：') + page.model : null,
    click() { assert.fail('不得代选模型'); },
  });
  const unrelated = element('Cancel', { click() { assert.fail('不能取消无关操作'); } });
  const parent = element('');
  const history = [];
  const next = element('新建对话', { click() {
    history.length = 0;
    page.hasReply = false;
    page.query = null;
    reply = newReply();
    page.model = '自动';
  } });
  const actions = element('Response actions');
  function newReply() {
    return element('', {
      parentElement: parent, matches: selector => selector.includes('model-response'),
      getAttribute(key) { return key === 'data-turn-status' ? this.status ?? null : null; },
      querySelector(selector) { return this.tree?.querySelector(selector) ?? null; },
      querySelectorAll(selector) {
        const children = this.tree?.querySelectorAll(selector) ?? [];
        return page.done ? [...children, actions] : children;
      },
    });
  }
  let reply = newReply();
  const send = element(english ? 'Send message' : '发送消息', {
    click() {
      page.sentNodeCount = editor.childNodes.length;
      sent.push(quill ? editor.childNodes.map(p => p.textContent).join('\n') : editor.innerText);
      editor.innerText = '';
      page.generating = true;
      page.done = false;
      if (page.hasReply) {
        history.push(page.query, reply);
        reply = newReply();
      }
      page.hasReply = true;
      page.query = element('', { parentElement: parent, innerText: sent.at(-1),
        matches: selector => selector.split(', ').includes('user-query') });
      Object.defineProperty(page.query, 'childNodes', {
        get() { return [{ nodeType: 3, nodeValue: this.innerText }]; },
      });
    },
  });
  const stop = element(english ? 'Stop response' : '停止生成', {
    click() { page.stops++; page.generating = false; },
  });
  const profile = element('', { getAttribute: () => auto ? auto.profile : page.profile });
  const page = {
    events, sent, traces, editor, profile: 'Google Account: Test (manual@example.test)', inputs: [], stops: 0, hasReply: false, model: 'Neon 高', modelButtons: [model],
    clock: () => now,
    set status(value) { reply.status = value; },
    nextNode() { reply = newReply(); },
    reply(text, done = true, children = []) {
      reply.tree = tag('div', ...children);
      reply.childNodes = reply.tree.childNodes;
      reply.innerText = text;
      this.done = done;
      this.generating = !done;
    },
    enqueue(command, id, fields = {}) { commands.push({ command, id, ...fields }); },
    connect(trusted = true) { this.button.click({ isTrusted: trusted }); },
    toggle(trusted = true) { this.autoButton.click({ isTrusted: trusted }); },
    // 生成中不回传内容，只能按时间等脚本读到页面。
    pass(ms) {
      const at = now + ms;
      return this.until(() => now >= at, 5 + ms / 50);
    },
    async until(condition, steps = 125) {
      for (let i = 0; i < steps; i++) {
        await new Promise(resolve => setImmediate(resolve));
        if (condition()) return;
        timers.sort((a, b) => a.at - b.at);
        const timer = timers.shift();
        if (!timer && auto) { await new Promise(resolve => setTimeout(resolve, 1)); continue; }
        if (!timer) break;
        now = timer.at;
        timer.resolve();
      }
      assert.ok(condition(), '未达预期状态 ' + this.button.textContent + ' ' + events.map(e => e.behaviour));
    },
  };
  const document = {
    body: { append(el) {
      if (!page.button) page.button = el; else page.autoButton = el;
    } },
    addEventListener(name, cb) {
      if (name === 'beforeinput') page.edit = () => cb({ isTrusted: true, target: editor });
    },
    createElement(tag) {
      if (tag === 'br') return { localName: 'br', nodeValue: null };
      if (tag === 'span') return { ...element(''), localName: 'span', style: {},
        get childNodes() { return [{ nodeType: 3, nodeValue: this.textContent }]; } };
      if (tag === 'p') return { ...element(''), localName: 'p', append(node) {
        this.firstChild = node;
        this.childNodes = [node];
        this.textContent = node.nodeValue ?? '';
      } };
      assert.equal(tag, 'button');
      return { style: {}, addEventListener(name, cb) { if (name === 'click') this.click = cb; } };
    },
    createDocumentFragment() {
      return {
        childNodes: [],
        append(node) { this.childNodes.push(node); },
      };
    },
    createTextNode(nodeValue) { return { nodeType: 3, nodeValue }; },
    querySelectorAll(selector) {
      if (selector.startsWith('a[href^="https://accounts.google.com')) return auto?.accounts ?? [profile];
      if (selector.startsWith('user-query') && auto?.conversation) return [reply];
      if (selector.startsWith('user-query')) return [...history, ...(page.query ? [page.query] : []),
        ...(page.hasReply || reuse ? [reply] : [])];
      if (selector === '[role="menu"]') return page.menus ?? [];
      if (selector.startsWith('button[aria-label],')) return page.modelButtons;
      if (selector.startsWith('rich-textarea')) return [page.editor];
      if (selector.startsWith('button,')) return [temp, next, unrelated, ...(page.generating ? [stop] : editor.childNodes.length ? [send] : [])];
      return [];
    },
    execCommand(command) {
      if (command === 'insertHTML') throw new TypeError("This document requires 'TrustedHTML' assignment.");
      assert.fail('意外的编辑命令 ' + command);
    },
  };
  const window = { addEventListener() {} };
  window.top = window;
  if (auto?.draft) editor.innerText = auto.draft;
  if (auto?.attachment) editor.closest = selector => selector.startsWith('input-area') ? {
    contains: () => false, querySelector: () => element('attachment'),
  } : null;
  runInNewContext(source, {
    document, window, crypto, TextEncoder, navigator: {}, URLSearchParams, getComputedStyle: () => ({}),
    ...(auto && {
      GM_getValue: () => auto.saved,
      GM_setValue(_key, value) { auto.saved = value; },
      GM_addValueChangeListener(_key, listener) { page.change = listener; },
    }),
    KeyboardEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    InputEvent: class { constructor(type, init) { this.type = type; Object.assign(this, init); } },
    location: new URL('https://gemini.google.com/u/2/app?hl=en'),
    Date: { now: () => now },
    setTimeout: (resolve, delay) => timers.push({ resolve, at: now + delay }),
    GM_xmlhttpRequest(options) {
      const url = new URL(options.url);
      assert.equal(url.origin, 'http://127.0.0.1:3182');
      assert.equal(options.anonymous, true);
      assert.equal(options.redirect, 'error');
      if (url.pathname === '/bridge/poll') assert.equal(url.searchParams.get('context'), '2');
      if (auto && options.method === 'GET') {
        const reply = body => options.onload({ status: 200, responseText: JSON.stringify(body) });
        auto.requests.push(options.url);
        if (auto.offline) return options.onerror();
        if (url.pathname === '/health') {
          assert.equal(options.headers['X-Coda-Bridge'], '2');
          if (auto.onProbe) auto.onProbe();
          return reply({ codaManaged: true, connected: false, busy: false, auto: { site: auto.site, epoch: auto.epoch } });
        }
        assert.equal(url.searchParams.get('coda'), '2');
        if (url.searchParams.get('epoch') !== auto.epoch) return reply({ reconnect: true });
        if (url.searchParams.get('claim') === '1') {
          auto.claims.push(url.searchParams.get('tab'));
          auto.onClaim?.();
          return reply(auto.claim ?? { connected: true, site: auto.site });
        }
        return reply({ ...batch(), site: auto.site });
      }
      if (options.method === 'GET') {
        assert.equal(url.searchParams.get('coda'), '1');
        assert.equal(url.searchParams.get('models'), '1');
        assert.equal(url.searchParams.get('reply'), '2');
        assert.equal(url.searchParams.get('href'), 'https://gemini.google.com/u/2/app');
        if (page.holdPoll) return page.holdPoll(options);
        if (commands.length) return options.onload({ status: 200, responseText: JSON.stringify(batch()) });
      } else {
        const event = JSON.parse(options.data);
        // 新网关先取下捎带的黑匣子记录再看原消息，旧网关原样核对。
        if (!legacy) {
          traces.push(...event.trace ?? []);
          delete event.trace;
          if (event.behaviour === 'trace') return options.onload({ status: 204 });
        }
        events.push(event);
        if (event.behaviour === 'error' && page.holdError) return page.holdError(options);
        if (event.id === 4 && event.behaviour === conflict?.event)
          return options.onload({ status: 409, responseText: JSON.stringify({ cancelledId: conflict.id }) });
        if (event.behaviour === 'message_completed' && page.rewrites?.length)
          return options.onload({ status: 200, responseText: JSON.stringify({ id: event.id, rewrite: page.rewrites.shift() }) });
        if (event.behaviour === reject) return options.onload({ status: 403 });
      }
      options.onload({ status: 204 });
    },
  });
  return page;
}

function pairing() {
  return { saved: '', profile: 'Google Account: Test (owner@example.test)',
    site: crypto.randomUUID(), epoch: crypto.randomUUID(), requests: [], claims: [] };
}

async function enroll(auto) {
  const p = page({ auto });
  p.toggle(false);
  assert.deepEqual(auto.requests, []);
  p.toggle();
  await p.until(() => p.button.textContent.includes('Bridge active'));
  assert.match(auto.saved, /^[a-f0-9-]{36}\.[a-f0-9]{64}$/);
  assert.ok(auto.requests.every(url => !url.includes('owner') && !url.includes('example.test')));
  return p;
}

test('明确开启才连接，空闲短断线不取旧命令，网关换代后重新登记，主动断开后不自动连接', async () => {
  const auto = pairing();
  const p = await enroll(auto);
  auto.offline = true;
  await p.until(() => p.button.textContent.includes('等待本机网关'));
  auto.offline = false;
  await p.until(() => auto.claims.length === 2);
  assert.equal(auto.claims[1], auto.claims[0]);
  auto.epoch = crypto.randomUUID();
  await p.until(() => auto.claims.length === 3);
  assert.notEqual(auto.claims[2], auto.claims[0]);
  assert.deepEqual(p.inputs, []);
  assert.deepEqual(p.events, []);
  p.connect();
  assert.equal(auto.saved, '');
  assert.deepEqual(p.events.map(e => e.behaviour), ['disconnect']);
  auto.requests.length = 0;
  page({ auto });
  assert.deepEqual(auto.requests, []);
});

test('账号和安装均须匹配，已有对话、草稿、附件和账号不明的页面不探测网关', async () => {
  const paired = pairing();
  await enroll(paired);
  for (const patch of [{ conversation: true }, { draft: ' ' }, { attachment: true }, { accounts: [] },
    { profile: 'owner@example.test' }, { profile: 'Google 账号：a@example.test b@example.test' }]) {
    const auto = { ...paired, ...patch, requests: [] };
    const p = page({ auto });
    Object.defineProperty(p.editor, 'innerText', { get: () => assert.fail('不得读取草稿') });
    await p.until(() => p.clock() > 2000);
    assert.deepEqual(auto.requests, []);
    assert.deepEqual(p.inputs, []);
  }
  for (const patch of [{ site: crypto.randomUUID() }, { profile: 'Google 账号：另一人 (other@example.test)' }]) {
    const auto = { ...paired, ...patch, claims: [] };
    const p = page({ auto });
    await p.until(() => p.button.textContent.includes('不匹配'));
    assert.deepEqual(auto.claims, []);
    assert.equal(auto.saved, paired.saved);
  }
});

test('同账号的新空白页自动连接，跨标签撤销和等待期间取消均不能重新开启', async () => {
  const auto = pairing();
  const p = await enroll(auto);
  const q = page({ auto });
  await q.until(() => auto.claims.length === 2);
  const old = auto.saved;
  p.toggle();
  q.change('coda-auto-v1', old, auto.saved, true);
  assert.match(q.button.textContent, /授权已更改/);
  assert.equal(auto.saved, '');
  assert.equal(q.events[0].behaviour, 'disconnect');
  const r = page({ auto });
  auto.onProbe = () => r.connect();
  r.toggle();
  await r.until(() => r.button.textContent.includes('已断开'));
  assert.equal(auto.saved, '');
  assert.equal(auto.claims.length, 2);
});

test('重连响应夹带命令、归属变化或上一轮不明，均拒绝写入且不重试', async () => {
  for (const claim of [{ connected: true, commands: [{ command: 'prompt', id: 1, text: '不要发送' }] },
    { connected: true, site: crypto.randomUUID() }, { interrupted: true }, { replaced: true }]) {
    const auto = pairing();
    auto.claim = { site: auto.site, ...claim };
    const p = page({ auto });
    p.toggle();
    await p.until(() => p.button.textContent.includes('点击连接'));
    assert.equal(auto.claims.length, 1);
    assert.deepEqual(p.inputs, []);
    assert.deepEqual(p.sent, []);
  }
});

test('本人在登记尚未返回时关闭，登记完成后立即释放，迟到的回执不激活自动连接', async () => {
  const auto = pairing();
  const p = page({ auto });
  let released;
  auto.onClaim = () => { p.connect(); released = p.events.length; };
  p.toggle();
  await p.until(() => p.events.length > 0);
  assert.equal(released, 0);
  assert.equal(auto.saved, '');
  assert.deepEqual(p.events.map(e => e.behaviour), ['disconnect']);
  assert.match(p.button.textContent, /已断开/);
});

test('完成后空闲短断线，同页重登后仅凭原完成编号发送一次工具结果', async () => {
  for (const state of ['原轮', '错号', '发送后掉线']) {
    const auto = pairing();
    const p = await enroll(auto);
    p.enqueue('prompt', 1, { text: '合成请求' });
    p.enqueue('start_completion', 2);
    await p.until(() => p.sent.length === 1);
    p.reply(marker);
    await p.until(() => p.events.at(-1)?.behaviour === 'message_completed');
    auto.offline = true;
    await p.until(() => p.button.textContent.includes('等待本机网关'));
    auto.offline = false;
    await p.until(() => auto.claims.length === 2);
    assert.equal(auto.claims[1], auto.claims[0]);
    assert.deepEqual(p.sent, ['合成请求']);
    p.enqueue('prompt', 3, { text: '合成工具结果' });
    p.enqueue('start_completion', 4, { previousId: state === '错号' ? 1 : 2, returningTools: true });
    if (state === '发送后掉线') {
      await p.until(() => p.sent.length === 2);
      auto.offline = true;
      await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
      assert.equal(auto.claims.length, 2);
      assert.match(p.button.textContent, /结果未确认/);
      assert.doesNotMatch(p.button.textContent, /结果未发送/);
      assert.deepEqual(p.sent, ['合成请求', '合成工具结果']);
    } else if (state === '原轮') {
      await p.until(() => p.sent.length === 2);
      p.reply('完成');
      await p.until(() => p.events.at(-1)?.finalText === '完成');
      assert.deepEqual(p.sent, ['合成请求', '合成工具结果']);
    } else {
      await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
      assert.equal(p.events.at(-2).code, 'tool_context_before_send');
      assert.match(p.button.textContent, /工具已执行，结果未发送，请勿重复执行/);
      assert.deepEqual(p.sent, ['合成请求']);
    }
  }
});

test('回答后原页可以恢复，网址相同但回答节点已换时不再登记或发送工具结果', async () => {
  const auto = pairing();
  const p = await enroll(auto);
  p.enqueue('prompt', 1, { text: '合成请求' });
  p.enqueue('start_completion', 2);
  await p.until(() => p.sent.length === 1);
  p.reply('合成回答');
  await p.until(() => p.events.at(-1)?.behaviour === 'message_completed');
  auto.epoch = crypto.randomUUID();
  await p.until(() => auto.claims.length === 2);
  assert.deepEqual(p.sent, ['合成请求']);
  auto.offline = true;
  await p.until(() => p.button.textContent.includes('等待本机网关'));
  p.nextNode();
  auto.offline = false;
  p.enqueue('prompt', 1, { text: '另一对话不得收到这段' });
  p.enqueue('start_completion', 2, { toolContinuation: true });
  await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
  assert.equal(auto.claims.length, 2);
  assert.deepEqual(p.sent, ['合成请求']);
});

test('在途失联、换号或有草稿立即停止，不重新生成，不能点击其他账号的停止按钮', async () => {
  for (const condition of ['掉线', '换号', '草稿']) {
    const auto = pairing();
    const p = await enroll(auto);
    if (condition === '草稿') {
      p.editor.innerText = '留在原处';
      await p.until(() => p.button.textContent.includes('草稿'));
      assert.equal(p.editor.innerText, '留在原处');
      assert.equal(p.sent.length, 0);
    } else {
      p.enqueue('prompt', 1, { text: '合成请求' });
      p.enqueue('start_completion', 2);
      await p.until(() => p.sent.length === 1);
      if (condition === '换号') auto.profile = 'Google Account: Other (other@example.test)';
      else auto.offline = true;
      await p.until(() => p.button.textContent.includes('本轮结果未确认'));
      assert.equal(p.stops, condition === '换号' ? 0 : 1);
      assert.equal(p.sent.length, 1);
    }
    assert.equal(auto.claims.length, 1);
    assert.equal(p.events.at(-1).behaviour, 'disconnect');
  }
});

function ask(p) {
  p.enqueue('new_chat', 1);
  p.enqueue('prompt', 3, { text: 'test tools\n\ncall lookup' });
  p.enqueue('start_completion', 4);
  p.connect();
}

test('Trusted Types 限制下以纯文本写入，保留空行和字面标签，只通知编辑器一次', async () => {
  const p = page();
  const text = '\r\n  中文😀  \n\n\n<img src=x onerror="alert(1)"> &amp; <br>\r结束\n';
  p.enqueue('prompt', 1, { text });
  p.enqueue('start_completion', 2);
  p.enqueue('start_completion', 2);
  p.connect();
  await p.until(() => p.sent.length > 0);
  assert.deepEqual(p.sent, [text.replace(/\r\n?/g, '\n')]);
  assert.equal(p.inputs.length, 1);
  assert.deepEqual({ ...p.inputs[0] }, { type: 'input', bubbles: true, inputType: 'insertText', data: p.sent[0] });
});

test('Quill 沿用段落结构，首尾和中间空行各占一段', async () => {
  const p = page({ quill: true });
  const text = '\n\n中文 <br> &amp;\n\n\n结束\n';
  p.enqueue('prompt', 1, { text });
  p.enqueue('start_completion', 2);
  p.connect();
  await p.until(() => p.sent.length > 0);
  assert.deepEqual(p.sent, [text]);
  assert.equal(p.sentNodeCount, text.split('\n').length);
});

test('编辑器改写了连续换行时不发送，也不尝试再次写入', async () => {
  const p = page();
  p.editor.dispatchEvent = function(event) {
    p.inputs.push(event);
    this.innerText = this.innerText.replace('\n\n', '\n');
  };
  ask(p);
  await p.until(() => p.events.some(e => e.behaviour === 'error'));
  assert.equal(p.inputs.length, 1);
  assert.deepEqual(p.sent, []);
  assert.match(p.button.textContent, /文字或换行/);
});

const sample = '  甲😀\t\n\n  https://example.test/?a=1&b=2\n{"path":"C:\\\\tmp","arg":"  x"}  \n';

function submit(p, text) {
  p.enqueue('prompt', 1, { text });
  p.enqueue('start_completion', 2);
  p.connect();
}

test('发送已可用，普通编辑器先显示空段再异步提交，普通和 Quill 均可完整发送长文本', async () => {
  for (const quill of [false, true]) {
    const p = page({ quill });
    const text = sample + '长'.repeat(94058 - sample.length);
    if (!quill) p.editor.dispatchEvent = function(event) {
      p.inputs.push(event);
      this.childNodes = [tag('p', tag('br'))];
      this.rendered = '\n';
      queueMicrotask(() => { this.innerText = text; });
    };
    submit(p, text);
    await p.until(() => p.sent.length);
    assert.deepEqual(p.sent, [text]);
    assert.equal(p.inputs.length, 1);
  }
});

test('首轮和同页工具回传先完整后截断，残留短前缀不重写、不发送，只报告固定码', async () => {
  for (const tool of [false, true]) {
    const p = page();
    const text = sample + '长'.repeat(94058 - sample.length);
    if (tool) {
      submit(p, '调用工具');
      await p.until(() => p.sent.length);
      p.reply(marker);
      await p.until(() => p.events.some(e => e.behaviour === 'message_completed'));
      p.enqueue('prompt', 3, { text });
      p.enqueue('start_completion', 4, { previousId: 2, toolContinuation: true });
    } else submit(p, text);
    await p.until(() => p.inputs.at(-1)?.data === text);
    const at = p.clock();
    await p.until(() => p.clock() >= at + 200);
    const prefix = text.slice(0, tool ? 73 : 32000);
    p.editor.innerText = prefix;
    await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
    assert.deepEqual(p.sent, tool ? ['调用工具'] : []);
    assert.equal(p.inputs.length, tool ? 2 : 1);
    assert.equal(p.editor.innerText, prefix);
    const error = p.events.at(-2);
    assert.equal(error.code, 'input_truncated_before_send');
    assert.deepEqual(Object.keys(error).sort(), ['behaviour', 'code', 'command', 'href', 'id', 'message', 'tabId']);
    assert.equal(error.message, 'Coda browser action failed');
    assert.match(p.button.textContent, /截断.*本次网页消息未发送.*勿手动发送残留内容.*缩短输入或减少上下文/);
    assert.doesNotMatch(p.button.textContent, /未确认|工具未执行/);
    assert.equal(p.button.textContent.includes('工具已执行，结果未送达网页，请勿重复执行'), tool);
  }
});

test('真实差异即使随后恢复也不能放行，空占位超时和嵌入同样拒发', async () => {
  for (const change of [
    el => { el.innerText = sample.slice(0, 7); },
    el => { el.innerText = sample.replace('  ', ' '); },
    el => { el.innerText = sample.replace('\n\n', '\n'); },
    el => { el.innerText = sample.replace('b=2', 'b=3'); },
    el => { el.innerText = sample.replace('  x', '  y'); },
    el => el.childNodes.push(tag('img')),
    el => { el.innerText = ''; },
  ]) {
    const p = page();
    p.editor.dispatchEvent = function(event) {
      p.inputs.push(event);
      change(this);
      if (this.childNodes.length) queueMicrotask(() => { this.innerText = sample; });
    };
    submit(p, sample);
    await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
    assert.equal(p.events.at(-2).code, 'input_mismatch_before_send');
    assert.equal(p.inputs.length, 1);
    assert.deepEqual(p.sent, []);
    assert.match(p.button.textContent, /文字或换行.*本次网页消息未发送/);
  }
});

test('Quill 不能把空 p、段内换行或嵌入当作原来的空行和文字', async () => {
  for (const change of [
    nodes => { nodes[1].childNodes = []; },
    nodes => { nodes[0].childNodes.push(tag('img')); },
    nodes => { nodes[0].textContent = 'a\n'; nodes.splice(1, 1); },
  ]) {
    const p = page({ quill: true });
    p.editor.dispatchEvent = function(event) {
      p.inputs.push(event);
      change(this.childNodes);
    };
    submit(p, 'a\n\nb');
    await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
    assert.equal(p.events.at(-2).code, 'input_mismatch_before_send');
    assert.deepEqual(p.sent, []);
    assert.equal(p.inputs.length, 1);
  }
});

test('稳定期间取消、手动编辑、换框、换页、换档或新增附件都阻止发送', async () => {
  for (const change of [
    p => p.enqueue('stop_response', 3),
    p => p.edit(),
    p => { p.editor = { ...p.editor }; },
    p => { p.hasReply = true; },
    p => { p.model = '自动'; },
    p => { p.editor.closest = () => ({ contains: () => false, querySelector: () => ({}) }); },
  ]) {
    const p = page();
    submit(p, sample);
    await p.until(() => p.inputs.length);
    change(p);
    await p.until(() => p.clock() >= 900 || p.events.at(-1)?.behaviour === 'disconnect');
    assert.equal(p.inputs.length, 1);
    assert.deepEqual(p.sent, []);
    assert.ok(!p.events.some(e => e.code?.startsWith('input_')));
  }
});

test('回读异常上报丢失时仍按结果未确认断开', async () => {
  const p = page({ reject: 'error' });
  p.editor.dispatchEvent = () => { p.editor.innerText = '不同'; };
  submit(p, sample);
  await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
  assert.match(p.button.textContent, /本轮结果未确认/);
  assert.doesNotMatch(p.button.textContent, /本次网页消息未发送/);
  assert.deepEqual(p.sent, []);
});

test('模型选择不明确时不连接，不依赖按钮可见的简称', () => {
  for (const count of [0, 2]) {
    const p = page();
    p.modelButtons = Array(count).fill(p.modelButtons[0]);
    p.connect();
    assert.match(p.button.textContent, /无法确认网页模型档位/);
    assert.deepEqual(p.events, []);
  }
});

test('首轮聚焦后档位变化、写入后选择器消失均拒发，保留已有输入', async () => {
  for (const onFocus of [true, false]) {
    const p = page();
    if (onFocus) p.editor.focus = () => { p.model = 'Neon 低'; };
    else p.editor.dispatchEvent = () => { p.modelButtons = []; };
    ask(p);
    await p.until(() => p.events.some(e => e.behaviour === 'error'));
    assert.match(p.button.textContent, onFocus ? /档位已改变/ : /无法确认网页模型档位/);
    assert.equal(p.editor.innerText, onFocus ? '' : 'test tools\n\ncall lookup');
    assert.deepEqual(p.sent, []);
    assert.ok(!p.events.some(e => e.behaviour === 'ack' && e.id === 4));
  }
});

test('没有已核验的工具接续标记或已换页时，原入口不代选', async () => {
  for (const fresh of [false, true]) {
    const p = page();
    ask(p);
    await p.until(() => p.sent.length === 1);
    p.reply(marker);
    await p.until(() => p.events.some(e => e.behaviour === 'message_completed'));
    if (fresh) p.enqueue('new_chat', 5);
    else p.model = '自动';
    p.enqueue('prompt', 6, { text: 'tool result' });
    p.enqueue('start_completion', 7, fresh ? {} : { previousId: 4 });
    await p.until(() => p.events.some(e => e.behaviour === 'error'));
    assert.equal(p.model, '自动');
    assert.match(p.button.textContent, /档位已改变/);
    assert.equal(p.button.textContent.includes('点击新建对话后'), fresh);
    assert.equal(p.events.at(-2).command, fresh ? 'new_chat' : 'start_completion');
    assert.equal(p.events.at(-2).code, 'selection_failed_before_send');
    assert.equal(p.inputs.length, 1);
    assert.equal(p.sent.length, 1);
    assert.ok(!p.events.some(e => e.behaviour === 'ack' && e.id === 7));
  }
});

test('聚焦时恢复的草稿不会被覆盖或发送', async () => {
  const p = page();
  p.editor.focus = () => { p.editor.innerText = 'existing'; };
  ask(p);
  await p.until(() => p.events.some(e => e.behaviour === 'error'));
  assert.equal(p.editor.innerText, 'existing');
  assert.deepEqual(p.inputs, []);
  assert.deepEqual(p.sent, []);
});

test('中文单次写入，复用空节点，单行工具在无关 Cancel 存在时完成，续轮只发送新内容', async () => {
  const p = page({ reuse: true });
  ask(p);
  await p.until(() => p.sent.length > 0);
  assert.deepEqual(p.sent, ['test tools\n\ncall lookup']);
  p.reply(marker);
  const completed = () => p.events.filter(e => e.behaviour === 'message_completed');
  await p.until(() => completed().length === 1);
  p.enqueue('prompt', 5, { text: 'result 42' });
  p.enqueue('start_completion', 6, { previousId: 4 });
  await p.until(() => p.sent.length === 2);
  p.reply('42');
  await p.until(() => completed().length === 2);
  assert.equal(p.sent[1], 'result 42');
  assert.deepEqual(completed().map(e => [e.id, e.finalText]), [[4, marker], [6, '42']]);
  assert.ok(!p.events.some(e => e.behaviour === 'message_stream'));
});

for (const english of [false, true]) test((english ? '英文' : '中文') + '生成中停止，不提交迟到的完成帧', async () => {
  const p = page({ english });
  ask(p);
  await p.until(() => p.sent.length > 0);
  p.reply('first\nsecond', false);
  await p.pass(500);
  p.enqueue('stop_response', 5);
  await p.until(() => p.stops === 1);
  p.reply('late');
  p.enqueue('prompt', 6, { text: 'next' });
  await p.until(() => p.events.some(e => e.id === 6));
  assert.equal(p.events.some(e => e.behaviour === 'message_completed'), false);
});

test('脚本点击无权连接，用户草稿不被覆盖，重复的 prompt 不被拼接', async () => {
  const p = page();
  p.connect(false);
  assert.ok(!p.button.textContent.includes('active'));
  p.editor.innerText = 'unsent';
  p.connect();
  assert.match(p.button.textContent, /空白/);
  p.editor.innerText = '';
  p.enqueue('prompt', 1, { text: 'initial' });
  p.enqueue('prompt', 2, { text: 'second' });
  p.connect();
  await p.until(() => p.events.some(e => e.behaviour === 'error'));
  assert.deepEqual(p.sent, []);
});

test('网关拒绝正文时在网页显示 HTTP 错误，不报告成功', async () => {
  const p = page({ reject: 'message_completed' });
  ask(p);
  await p.until(() => p.sent.length > 0);
  p.reply('answer');
  await p.until(() => p.button.textContent.includes('403'));
  assert.equal(p.events.at(-2).code, undefined);
  assert.match(p.button.textContent, /本轮结果未确认/);
  assert.doesNotMatch(p.button.textContent, /本次网页消息未发送/);
  assert.equal(p.events.filter(e => e.behaviour === 'message_completed').length, 1);
});

test('英文纯文本生成中不回传片段，完成后整段交付一次，重复投递不再次点击', async () => {
  const p = page({ english: true });
  ask(p);
  await p.until(() => p.sent.length === 1);
  p.enqueue('start_completion', 4);
  p.reply('alpha\nb', false);
  await p.pass(500);
  await p.pass(4000);
  p.reply('alpha\nbeta【END_RESPONSE】');
  await p.until(() => p.events.some(e => e.behaviour === 'message_completed'));
  assert.ok(!p.events.some(e => e.delta));
  assert.deepEqual(p.events.filter(e => e.finalText).map(e => e.finalText), ['alpha\nbeta【END_RESPONSE】']);
  assert.equal(p.sent.length, 1);
});

test('连接后出现用户草稿时不拼接、不代发，保留草稿', async () => {
  const p = page();
  p.enqueue('prompt', 1, { text: 'request' });
  p.connect();
  await p.until(() => p.events.some(e => e.id === 1));
  p.editor.innerText = 'personal draft';
  p.enqueue('start_completion', 2);
  await p.until(() => p.events.some(e => e.behaviour === 'error'));
  assert.equal(p.editor.innerText, 'personal draft');
  assert.deepEqual(p.sent, []);
});

test('新节点的相同工具调用按新轮次交付，连续空行和字面标签保持原样', async () => {
  const p = page();
  const text = '第一行\n\n<test>&lt;\n结束';
  p.connect();
  for (const id of [1, 3]) {
    p.enqueue('prompt', id, { text });
    p.enqueue('start_completion', id + 1, id === 3 ? { previousId: 2 } : {});
    await p.until(() => p.sent.length === (id + 1) / 2);
    p.reply(marker);
    await p.until(() => p.events.some(e => e.id === id + 1 && e.finalText === marker));
  }
  assert.deepEqual(p.sent, [text, text]);
  assert.deepEqual(p.events.filter(e => e.finalText).map(e => e.id), [2, 4]);
});

test('操作栏先出现时等待正文稳定，不能把首段当成最终回复', async () => {
  const p = page();
  ask(p);
  await p.until(() => p.sent.length === 1);
  p.reply('开头');
  const at = p.clock();
  await p.until(() => p.clock() >= at + 750);
  assert.equal(p.events.some(e => e.finalText), false);
  p.reply('开头和结尾');
  await p.until(() => p.events.some(e => e.finalText));
  assert.equal(p.events.at(-1).finalText, '开头和结尾');
});

test('取消先于停止命令到达，保活信号或完成帧的 409 不断连，下一轮只发送新内容', async () => {
  for (const event of ['message_stream', 'message_completed']) {
    const p = page({ conflict: { event, id: 4 } });
    p.model = '自动';
    ask(p);
    await p.until(() => p.sent.length === 1);
    p.reply('旧内容\n未完', event === 'message_completed');
    await p.until(() => p.events.some(e => e.behaviour === event), 300);
    p.enqueue('stop_response', 5);
    p.enqueue('new_chat', 6);
    p.enqueue('prompt', 7, { text: '恢复' });
    p.enqueue('start_completion', 8);
    await p.until(() => p.sent.length === 2);
    assert.equal(p.model, '自动');
    assert.match(p.button.textContent, /Bridge active.*自动.*核对模型/);
    assert.equal(p.stops, event === 'message_stream' ? 1 : 0);
    p.reply('新回复');
    await p.until(() => p.events.some(e => e.id === 8 && e.finalText === '新回复'));
    assert.ok(!p.events.some(e => e.delta));
    assert.equal(p.sent[1], '恢复');
    assert.ok(!p.events.some(e => ['error', 'disconnect'].includes(e.behaviour)));
  }
});

test('长时间思考没有正文时按时发空增量，超过网关 3 分钟和脚本 2 分钟的停滞时限仍能交付', async () => {
  for (const legacy of [false, true]) {
    const p = page({ legacy });
    ask(p);
    await p.until(() => p.sent.length === 1);
    p.reply('', false);
    const start = p.clock();
    const beats = [];
    while (p.clock() < start + 10 * 60_000) {
      const count = p.events.length;
      await p.until(() => p.events.length > count, 300);
      beats.push(p.clock());
    }
    // 间隔远小于网关的停滞时限，内容始终为空。
    assert.ok(beats.every((at, i) => at - (beats[i - 1] ?? start) <= 16_000));
    assert.ok(p.events.slice(2).every(e => e.behaviour === 'ack' || (e.behaviour === 'message_stream' && e.id === 4 && e.delta === '')));
    p.reply('想完了');
    await p.until(() => p.events.some(e => e.finalText));
    assert.equal(p.events.at(-1).finalText, '想完了');
    assert.equal(p.sent.length, 1);
  }
});

test('长时间思考期间取消照常停止网页，下一轮正常', async () => {
  const p = page();
  p.model = '自动';
  ask(p);
  await p.until(() => p.sent.length === 1);
  p.reply('', false);
  await p.pass(200_000);
  p.enqueue('stop_response', 5);
  await p.until(() => p.stops === 1);
  p.enqueue('new_chat', 6);
  p.enqueue('prompt', 7, { text: '下一轮' });
  p.enqueue('start_completion', 8);
  await p.until(() => p.sent.length === 2);
  p.reply('新回复');
  await p.until(() => p.events.some(e => e.finalText));
  assert.deepEqual(p.events.filter(e => e.finalText).map(e => [e.id, e.finalText]), [[8, '新回复']]);
});

test('停止按钮已消失仍没有正文时，两分钟后照旧报告没有进展', async () => {
  const p = page();
  ask(p);
  await p.until(() => p.sent.length === 1);
  p.reply('');
  const start = p.clock();
  await p.until(() => p.events.at(-1)?.behaviour === 'disconnect', 2000);
  assert.ok(p.clock() - start > 120_000 && p.clock() - start < 125_000);
  assert.match(p.button.textContent, /未检测到本轮回复进展.*结果未确认.* · 恢复连接请另开一个空白临时对话$/);
});

test('断开后空白页仍可点击重连，用过的临时对话提示另开', async () => {
  for (const auto of [undefined, pairing()]) {
    const p = auto ? await enroll(auto) : page();
    if (!auto) {
      p.connect();
      await p.until(() => p.button.textContent.includes('Bridge active'));
    }
    p.connect();
    assert.equal(p.button.textContent, '已断开 · 点击连接');
    if (auto) p.toggle(); else p.connect();
    await p.until(() => p.button.textContent.includes('Bridge active'));
    p.enqueue('prompt', 1, { text: '合成请求' });
    p.enqueue('start_completion', 2);
    await p.until(() => p.sent.length === 1);
    p.reply('合成回答');
    await p.until(() => p.events.at(-1)?.behaviour === 'message_completed');
    p.connect();
    assert.equal(p.button.textContent, '已断开 · 恢复连接请另开一个空白临时对话');
  }
});

test('其他轮次的 409 不能作为本轮取消确认', async () => {
  const p = page({ conflict: { event: 'message_completed', id: 3 } });
  ask(p);
  await p.until(() => p.sent.length === 1);
  p.reply('reply');
  await p.until(() => p.button.textContent.includes('HTTP 409'));
  assert.ok(p.events.some(e => e.behaviour === 'disconnect'));
});

test('网页将引用渲染成裸 JSON 时仍保留引用边界', async () => {
  const text = await renderedReply(tag('q', marker));
  assert.ok(text.includes(marker));
  assert.throws(() => JSON.parse(text));
});

// 只构造渲染后的节点。列表序号来自 ol/li，不能靠 innerText 还原。
function tag(localName, ...items) {
  const attrs = items[0]?.constructor === Object && !items[0].localName ? items.shift() : {};
  const childNodes = items.map(node => typeof node === 'string' ? { nodeType: 3, nodeValue: node } : node);
  childNodes.forEach((node, i) => { node.nextSibling = childNodes[i + 1] ?? null; });
  return {
    localName, nodeType: 1, childNodes, children: childNodes.filter(n => n.nodeType === 1),
    innerText: childNodes.map(n => n.nodeValue ?? n.innerText).join(''),
    getClientRects: () => attrs.hidden ? [] : [1], closest: () => null,
    getAttribute: name => attrs[name] ?? null,
    matches: selector => selector.split(',').some(s =>
      s.trim() === localName || attrs.role && s.trim() === '[role="' + attrs.role + '"]'),
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
    querySelectorAll(selector) {
      return this.children.flatMap(n => [...(n.matches(selector) ? [n] : []), ...n.querySelectorAll(selector)]);
    },
  };
}

async function renderedReply(...nodes) {
  const p = page();
  ask(p);
  await p.until(() => p.sent.length > 0);
  p.reply('网页平铺文字', true, nodes);
  await p.until(() => p.events.some(e => e.behaviour === 'message_completed'));
  const result = p.events.find(e => e.behaviour === 'message_completed').finalText;
  assert.ok(!p.events.some(e => e.delta));
  return result;
}

test('网页正文保留标题、段落、嵌套列表、断行和代码，过滤操作栏与思考区', async () => {
  const text = await renderedReply(
    tag('model-thoughts', '私有思考'), tag('h2', '四态'), tag('p', '第一段'), tag('p', '第二段'),
    tag('ol', tag('li', tag('p', '前台'), tag('ul', tag('li', '开始'), tag('li', '结束'))),
      tag('li', '后台 ', tag('code', 'a`b'))),
    tag('h3', '规则'), tag('p', '1.'), tag('p', '消息结束'), tag('p', '2.'), tag('p', '任务结束'),
    tag('p', '第一行', tag('br'), '第二行'),
    tag('code-block', tag('button', '复制'), tag('pre', tag('code', { class: 'language-js' }, '  a();\n```\n\n    b();'))),
    tag('p', { hidden: true }, '不可见'), tag('message-actions', '分享'));
  assert.equal(text, [
    '## 四态', '第一段', '第二段', '1. 前台\n\n   - 开始\n   - 结束\n2. 后台 ``a`b``',
    '### 规则', '1. 消息结束', '2. 任务结束', '第一行  \n第二行', '````js\n  a();\n```\n\n    b();\n````',
  ].join('\n\n'));
});

test('网页已有单独的序号不重复添加，代码保留所有可见行', async () => {
  const text = await renderedReply(
    tag('ol', { start: '10' }, tag('li', tag('div', '10.'), tag('div', '甲')),
      tag('li', { value: '15' }, tag('p', '乙'), tag('p', '补充'))),
    tag('code-block', tag('pre', { hidden: true }, '隐藏示例'),
      tag('pre', tag('code', '  first\n'), tag('code', '    second'))));
  assert.equal(text, '10. 甲\n15. 乙\n\n    补充\n\n```\n  first\n    second\n```');
});

test('代码框的语言栏不进入正文，同名段落、缩进和代码内的语言名保留', async () => {
  const code = 'Plaintext\n  a  \n\n\tb\n';
  const text = await renderedReply(tag('h2', '示例'), tag('p', 'Plaintext'),
    tag('div', tag('div', tag('span', 'Plaintext'), tag('button', { 'aria-label': '下载代码' }),
      tag('button', { 'aria-label': '复制代码' })), '\n  ', tag('pre', { 'aria-label': 'Plaintext' }, tag('code', code))),
    tag('div', tag('header', tag('span', 'C++'), tag('div', tag('span', { role: 'button', title: 'Copy code' }))),
      tag('div', tag('pre', tag('code', { class: 'language-c++' }, '    x();')))), tag('p', 'C++'));
  assert.equal(text, ['## 示例', 'Plaintext', '```\n' + code + '```', '```c++\n    x();\n```', 'C++'].join('\n\n'));
});

test('分开的标签和按钮须与代码区名称吻合，代码框内没有 pre 时保留代码原文', async () => {
  const frame = name => tag('div', tag('span', 'Plaintext'), tag('div', tag('button', '复制代码')),
    tag('pre', { 'aria-label': name }, '  a'));
  assert.equal(await renderedReply(frame('Plaintext')), '```\n  a\n```');
  assert.equal(await renderedReply(frame('另一段')), 'Plaintext\n\n```\n  a\n```');
  const header = tag('div', tag('mat-icon', 'code'), tag('span', 'Plaintext'), tag('button', '下载代码'));
  assert.equal(await renderedReply(tag('code-block', header, tag('code', '  Plaintext\n'))), '```\n  Plaintext\n```');
});

test('按钮附近的正文、无代码框的标签和普通回答操作都不按语言栏过滤', async () => {
  const copy = () => tag('button', { 'aria-label': '复制代码' });
  const pre = () => tag('pre', '  line');
  for (const node of [
    tag('div', tag('div', 'Plaintext'), tag('div', copy()), pre()),
    tag('div', tag('div', 'Plaintext', tag('button', { 'aria-label': '复制回答' })), pre()),
    tag('div', tag('div', tag('p', 'Plaintext'), copy()), pre()),
    tag('div', tag('div', 'Plaintext\n这一行也是正文', copy()), pre()),
    tag('div', tag('div', 'Plaintext', tag('span', '和补充内容'), copy()), pre()),
    tag('div', tag('div', 'Plaintext', copy()), tag('div', tag('p', '说明'), pre())),
    tag('div', tag('div', 'Plaintext', copy()), '说明', pre()),
    tag('div', tag('div', 'Plaintext', copy()), tag('pre', { hidden: true }, '隐藏')),
    tag('div', tag('div', 'Plaintext', copy())),
  ]) assert.ok((await renderedReply(node)).startsWith('Plaintext'));
});

test('有语言栏的工具请求示例仍是代码，不能剥成裸工具请求', async () => {
  const text = await renderedReply(tag('div', tag('div', 'JSON', tag('button', 'Download code')),
    tag('pre', tag('code', { class: 'language-json' }, marker))));
  assert.equal(text, '```json\n' + marker + '\n```');
  assert.throws(() => JSON.parse(text));
});

for (const narrow of [false, true]) test((narrow ? '窄屏' : '桌面') + '语言栏和结束标志先出现，等待代码后才整段交付', async () => {
  const p = page();
  ask(p);
  await p.until(() => p.sent.length === 1);
  p.reply('开头\n\nPlaintext', false);
  await p.pass(500);
  const render = (...code) => {
    const title = tag('span', 'Plaintext');
    const control = narrow ? tag('span', { role: 'button', title: 'Copy code' })
      : tag('button', { 'aria-label': '下载代码' });
    const frame = narrow ? tag('div', title, tag('div', control), ...code)
      : tag('div', tag('div', title, control), ...code);
    p.reply('合成回复', true, [tag('p', '开头'), tag('p', 'Plaintext'), frame, tag('p', '结尾【END_RESPONSE】')]);
  };
  render();
  const start = p.clock();
  await p.until(() => p.clock() >= start + 850);
  assert.ok(!p.events.some(e => e.delta || e.finalText));
  render(tag('pre', { 'aria-label': 'Plaintext' }, tag('code', '  Plaintext\n\n    x')));
  await p.until(() => p.events.some(e => e.finalText));
  const expected = '开头\n\nPlaintext\n\n```\n  Plaintext\n\n    x\n```\n\n结尾【END_RESPONSE】';
  assert.deepEqual(p.events.filter(e => e.finalText).map(e => e.finalText), [expected]);
  assert.equal(p.sent.length, 1);
});

test('复制代码控件在重绘时消失，最终没有代码框则保留同名正文，下一轮照常完成', async () => {
  const p = page();
  ask(p);
  await p.until(() => p.sent.length === 1);
  for (const controls of [[tag('button', 'Copy code')], []]) {
    p.reply('重绘', false, [tag('div', 'Plaintext', ...controls), tag('p', '正文')]);
    const start = p.clock();
    await p.until(() => p.clock() >= start + 550);
    assert.ok(!p.events.some(e => e.delta || e.finalText));
  }
  p.reply('Plaintext\n\n正文');
  await p.until(() => p.events.some(e => e.finalText));
  assert.equal(p.events.at(-1).finalText, 'Plaintext\n\n正文');
  p.enqueue('prompt', 5, { text: '下一轮' });
  p.enqueue('start_completion', 6, { previousId: 4 });
  await p.until(() => p.sent.length === 2);
  p.reply('普通回复', true, [tag('p', 'Plaintext'), tag('button', '复制回答'),
    tag('button', { hidden: true }, '复制代码'), tag('p', '继续')]);
  await p.until(() => p.events.some(e => e.id === 6 && e.finalText === 'Plaintext\n\n继续'));
});

test('正文未变但代码操作刚出现，不能把控件出现前的时间计入稳定期', async () => {
  const p = page();
  ask(p);
  await p.until(() => p.sent.length === 1);
  p.reply('Plaintext', false);
  const start = p.clock();
  await p.until(() => p.clock() >= start + 1200);
  const bar = tag('div', 'Plaintext', tag('button', '复制代码'));
  p.reply('Plaintext', true, [bar]);
  await p.until(() => p.clock() >= start + 2000);
  assert.ok(!p.events.some(e => e.delta || e.finalText));
  p.reply('已有代码', true, [bar, tag('pre', '  Plaintext')]);
  await p.until(() => p.events.some(e => e.finalText));
  assert.equal(p.events.at(-1).finalText, '```\n  Plaintext\n```');
});

test('等待代码区期间取消，迟到的代码和暂存的后文都不能发出', async () => {
  const p = page();
  ask(p);
  await p.until(() => p.sent.length === 1);
  const bar = tag('div', 'Plaintext', tag('button', '复制代码'));
  p.reply('代码未就绪', false, [bar, tag('p', '后文')]);
  const start = p.clock();
  await p.until(() => p.clock() >= start + 700);
  p.enqueue('stop_response', 5);
  await p.until(() => p.stops === 1);
  p.reply('迟到的回复', true, [bar, tag('pre', '迟到的代码'), tag('p', '后文')]);
  p.enqueue('prompt', 6, { text: '恢复' });
  await p.until(() => p.events.some(e => e.id === 6));
  assert.ok(!p.events.some(e => e.delta || e.finalText));
  assert.equal(p.sent.length, 1);
});

test('生成中正文被网页改写时照常等待，只交付稳定后的全文', async () => {
  const p = page();
  ask(p);
  await p.until(() => p.sent.length === 1);
  p.reply('原文\n后续', false);
  await p.pass(500);
  p.reply('改写', false, [tag('p', '改写')]);
  await p.pass(1000);
  p.reply('改写', true, [tag('p', '改写'), tag('p', '结尾')]);
  await p.until(() => p.events.some(e => e.finalText));
  assert.deepEqual(p.events.filter(e => e.delta || e.finalText).map(e => e.finalText), ['改写\n\n结尾']);
  assert.equal(p.sent.length, 1);
});

test('保留纯文本参数的空格，列表、引用、代码和格式化片段不能变成裸工具请求', async () => {
  const request = marker.replace('sample', 'a  b');
  assert.equal(await renderedReply(tag('p', request), tag('button', '复制')), request);
  for (const node of [tag('pre', tag('code', request)), tag('blockquote', tag('p', request)),
    tag('ol', tag('li', request)), tag('code', request),
    tag('p', request.split('a  b')[0], tag('strong', 'a  b'), request.split('a  b')[1])]) {
    const shown = await renderedReply(node);
    assert.ok(shown.includes('pi_request'));
    assert.throws(() => JSON.parse(shown));
  }
});

// 菜单与思考等级子菜单分别挂在页面浮层上，只通过无障碍名称关联。
function withMenus(p, { duplicate, draft, wrong, cancel } = {}) {
  const [trigger] = p.modelButtons;
  const selections = p.selections = [];
  const menu = (parent, items) => {
    const root = { ...trigger, getAttribute: key => key === 'aria-label' ? parent.getAttribute(key) : null,
      querySelectorAll: () => items };
    for (const item of items) item.closest = sel => sel === '[role="menu"]' ? root : null;
    return root;
  };
  const option = (name, apply) => ({ ...trigger, getAttribute: key => key === 'aria-label' ? name : null,
    focus() {}, click() { selections.push(name); p.menus = []; apply(); } });
  trigger.click = () => {
    const choices = ['Hydrogen', 'Neon', 'Carbon'].map(name => option('4 ' + name, () => { p.model = name; }));
    if (duplicate) choices.push(choices[1]);
    const [family, level = '低'] = p.model.split(' ');
    if (family !== '自动') {
      const submenu = option('思考等级 ' + level, () => assert.fail());
      submenu.dispatchEvent = event => {
        assert.equal(event.key, 'ArrowRight');
        p.menus.push(menu(submenu, ['低', '中', '高'].map(value => option(value, () => {
          p.model = wrong ? '自动' : family + (value === '低' ? '' : ' ' + value);
        }))));
      };
      choices.push(submenu);
    }
    p.menus = cancel ? [] : [menu(trigger, choices)];
    if (draft) p.editor.innerText = '本人草稿  ';
    if (cancel) p.enqueue('stop_response', 10);
  };
  return p;
}

test('机主指定三种模型和三档强度，选定并复核后才写入发送', async () => {
  for (const family of ['Hydrogen', 'Neon', 'Carbon']) {
    for (const [effort, suffix] of [['low', ''], ['medium', ' 中'], ['high', ' 高']]) {
      const p = withMenus(page());
      p.model = '自动';
      const webTarget = { model: 'gemini-web-' + family.toLowerCase(), effort };
      p.enqueue('new_chat', 1, { webTarget });
      p.enqueue('prompt', 2, { text: 'read' });
      p.enqueue('start_completion', 3, { webTarget });
      p.connect();
      await p.until(() => p.sent.length);
      assert.equal(p.model, family + suffix);
      assert.deepEqual(p.sent, ['read']);
      assert.equal(p.inputs.length, 1);
    }
  }
});

// 真实页面把图标名也放在 innerText 中。窄屏展开时移除入口，就地换掉原菜单内容。
function effortMenu({ inline, fault, icons = true, families = [], initial = 'Neon', target = 'neon' }) {
  const p = page();
  p.model = initial;
  p.modelClicks = [];
  const [model] = p.modelButtons;
  const entry = (attrs, ...parts) => ({
    ...model, getAttribute: key => attrs[key] ?? null,
    innerText: parts.join('\n'),
    childNodes: parts.map(text => ({
      ...model, nodeType: 1, childNodes: [{ nodeType: 3, nodeValue: text }],
      closest: sel => sel.includes('aria-hidden') && ['keyboard_arrow_right', 'check_small'].includes(text) ? {} : null,
    })),
  });
  function fill(menu, items) {
    menu.querySelectorAll = () => items;
    for (const item of items) item.closest = sel => sel === '[role="menu"]' ? menu : null;
    return menu;
  }
  model.id = 'model';
  model.click = () => {
    const menu = entry({ 'aria-labelledby': model.id });
    if (p.model === '自动') {
      const items = families.map(label => {
        const item = entry({ role: 'menuitemradio', 'aria-checked': 'false' }, label);
        item.disabled = fault === 'disabled';
        item.click = () => {
          p.modelClicks.push(label);
          p.model = fault === 'family' ? 'Neon' : label.match(/Hydrogen|Neon|Carbon/)?.[0];
          p.menus = [];
        };
        return item;
      });
      p.menus = [fill(menu, [entry({ role: 'menuitemradio', 'aria-checked': 'true' },
        'check_small', '自动', '根据需求调整回答'), ...items])];
      return;
    }
    const trigger = entry({ role: 'menuitem', 'aria-haspopup': 'menu' }, '思考等级', '低',
      ...(icons ? ['keyboard_arrow_right'] : []), ...(fault === 'suffix' ? ['其他'] : []));
    trigger.id = 'effort';
    trigger.focus = () => {};
    trigger.dispatchEvent = event => {
      assert.equal(event.key, 'ArrowRight');
      const levels = ['低', '中', '高'].map((value, i) => {
        const checked = i === (fault === 'stale' ? 1 : 0);
        const item = entry({ role: 'menuitemradio', 'aria-checked': String(checked) },
          ...(icons && checked ? ['check_small'] : []), value, ['快速、高效', '深度适中', '超级详尽'][i]);
        item.click = () => {
          p.chosen = value;
          if (fault !== 'level') p.model += ' ' + value;
          p.menus = [];
        };
        return item;
      });
      if (!inline) p.menus.push(fill(entry({ 'aria-labelledby': trigger.id }), levels));
      else {
        trigger.isConnected = false;
        p.menus = [fill(fault === 'swapped' ? { ...menu } : menu, levels)];
      }
    };
    p.menus = [fill(menu, [trigger])];
  };
  p.enqueue('prompt', 1, { text: 'read' });
  p.enqueue('start_completion', 2, { webTarget: { model: 'gemini-web-' + target, effort: 'high' } });
  p.connect();
  return p;
}

for (const [name, options] of [
  ['桌面子菜单含装饰图标', { inline: false }],
  ['窄屏原菜单换页', { inline: true, icons: false }],
  ['窄屏原菜单换页且含装饰图标', { inline: true }],
]) test(name + '时从 Neon 低选到高并仅发送一次', async () => {
  const p = effortMenu(options);
  await p.until(() => p.sent.length || p.events.some(e => e.behaviour === 'error'));
  assert.equal(p.chosen, '高');
  assert.deepEqual(p.sent, ['read']);
});

test('窄屏菜单被替换、原等级不符或含额外可见文字时，不选档也不写入', async () => {
  for (const fault of ['swapped', 'stale', 'suffix']) {
    const p = effortMenu({ inline: true, fault });
    await p.until(() => p.events.some(e => e.behaviour === 'error'));
    assert.equal(p.chosen, undefined);
    assert.equal(p.inputs.length, 0);
    assert.deepEqual(p.sent, []);
  }
});

const fieldNeon = '更深入的分析 Neon';
const numberedNeon = '更深入的分析 4 Neon';
const fieldCarbon = '代码和复杂工作 Carbon';
const numberedCarbon = '代码和复杂工作 4 Carbon';
const carbonHigh = { model: 'gemini-web-carbon', effort: 'high' };

test('新建对话核对指定或原档位失败时，只回报本次消息未发送', async () => {
  for (const named of [true, false]) {
    const p = page();
    if (named) p.model = '氦';
    p.connect();
    if (!named) p.model = 'Neon 低';
    p.enqueue('new_chat', 1, named ? { webTarget: carbonHigh } : {});
    await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
    assert.deepEqual(p.events.map(e => e.behaviour), ['error', 'disconnect']);
    const [error] = p.events;
    assert.equal(error.command, 'new_chat');
    assert.equal(error.id, 1);
    assert.equal(error.code, 'selection_failed_before_send');
    assert.equal(error.message, 'Coda browser action failed');
    assert.match(p.button.textContent, /本次网页消息未发送，请核对档位后重新连接/);
    assert.doesNotMatch(p.button.textContent, /未确认|额度/);
    assert.deepEqual(p.inputs, []);
    assert.deepEqual(p.sent, []);
  }
});

test('新建对话时页面异常、正在生成或选档回执不明，保留结果未确认提示', async () => {
  for (const fault of ['exception', 'busy', 'receipt']) {
    const p = page({ reject: fault === 'receipt' ? 'error' : undefined });
    p.connect();
    if (fault === 'exception') p.modelButtons[0].getAttribute = () => { throw Error('无法确认网页模型档位'); };
    if (fault === 'busy') p.generating = true;
    p.model = '氦';
    p.enqueue('new_chat', 1, { webTarget: carbonHigh });
    await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
    assert.equal(p.events[0].code, fault === 'receipt' ? 'selection_failed_before_send' : undefined);
    assert.match(p.button.textContent, /本轮结果未确认/);
    assert.doesNotMatch(p.button.textContent, /本次网页消息未发送/);
    assert.deepEqual(p.sent, []);
  }
});

for (const inline of [false, true]) test((inline ? '窄屏' : '桌面') + '完整 Carbon 标签从自动选高，工具续轮在同页重新选高', async () => {
  for (const label of [fieldCarbon, numberedCarbon, '4 Carbon', '4 Carbon 代码和复杂工作']) {
    const p = effortMenu({ inline, initial: '自动', target: 'carbon', families: ['日常帮助 新 氦', fieldNeon, label] });
    await p.until(() => p.sent.length === 1);
    assert.equal(p.model, 'Carbon 高');
    p.reply(marker);
    p.model = '自动';
    await p.until(() => p.events.some(e => e.behaviour === 'message_completed'));
    p.enqueue('prompt', 3, { text: '工具结果' });
    p.enqueue('start_completion', 4, { previousId: 2, webTarget: carbonHigh, toolContinuation: true });
    await p.until(() => p.sent.length === 2);
    assert.deepEqual(p.modelClicks, [label, label]);
    assert.equal(p.model, 'Carbon 高');
    assert.deepEqual(p.sent, ['read', '工具结果']);
    p.reply('最终回复');
    await p.until(() => p.events.some(e => e.behaviour === 'message_completed' && e.finalText === '最终回复'));
  }
});

test('Carbon 禁用、回读型号或强度不符、工具续轮手动改档均停在发送前', async () => {
  for (const fault of ['disabled', 'family', 'level', 'manual']) {
    const p = effortMenu({ inline: true, initial: '自动', families: [fieldCarbon], target: 'carbon', fault });
    if (fault === 'manual') {
      await p.until(() => p.sent.length === 1);
      p.reply(marker);
      await p.until(() => p.events.some(e => e.behaviour === 'message_completed'));
      p.model = 'Neon 高';
      p.enqueue('prompt', 3, { text: '工具结果' });
      p.enqueue('start_completion', 4, { previousId: 2, webTarget: carbonHigh, toolContinuation: true });
    }
    await p.until(() => p.events.some(e => e.behaviour === 'disconnect'));
    assert.equal(p.events.at(-2).code, 'selection_failed_before_send');
    assert.match(p.button.textContent, /本次网页消息未发送，请核对档位后重新连接/);
    assert.doesNotMatch(p.button.textContent, /未确认|工具未执行/);
    assert.deepEqual(p.modelClicks, fault === 'disabled' ? [] : [fieldCarbon]);
    assert.deepEqual(p.sent, fault === 'manual' ? ['read'] : []);
    assert.equal(p.inputs.length, p.sent.length);
  }
});

test('选档超时回执未返回时，在途轮询失败也不能抢先断开', async () => {
  const p = effortMenu({ inline: false, initial: '自动', target: 'carbon' });
  let poll, receipt;
  p.holdPoll = options => { poll = options; };
  p.holdError = options => { receipt = options; };
  await p.until(() => receipt);
  poll.onerror();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(p.events.at(-1).code, 'selection_failed_before_send');
  receipt.onload({ status: 204 });
  await p.until(() => p.events.at(-1).behaviour === 'disconnect');
  assert.match(p.button.textContent, /本次网页消息未发送/);
});

test('页面抛出同名错误时不当作选档回读失败，也不传递页面文字', async () => {
  const p = page();
  p.model = '自动';
  p.modelButtons[0].click = () => { throw Error('无法确认网页模型和强度'); };
  p.enqueue('prompt', 1, { text: 'read' });
  p.enqueue('start_completion', 2, { webTarget: carbonHigh });
  p.connect();
  await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
  assert.equal(p.events.at(-2).code, undefined);
  assert.equal(p.events.at(-2).message, 'Coda browser action failed');
  assert.match(p.button.textContent, /本轮结果未确认/);
  assert.doesNotMatch(p.button.textContent, /本次网页消息未发送/);
});

test('选档错误先等回执再断开，回执被取消时不提示确认未发送', async () => {
  for (const status of [204, 409]) {
    const p = page();
    let receipt;
    p.holdError = options => { receipt = options; };
    p.editor.focus = () => { p.model = 'Neon 低'; };
    ask(p);
    await p.until(() => receipt);
    await p.until(() => p.clock() >= 300);
    const error = p.events.at(-1);
    assert.equal(error.behaviour, 'error');
    assert.equal(error.command, 'start_completion');
    assert.equal(error.id, 4);
    assert.equal(error.code, 'selection_failed_before_send');
    assert.equal(error.message, 'Coda browser action failed');
    receipt.onload({ status, responseText: '{"cancelledId":4}' });
    await p.until(() => p.events.at(-1).behaviour === 'disconnect');
    assert.equal(p.button.textContent.includes('本次网页消息未发送'), status === 204);
    assert.equal(p.button.textContent.includes('本轮结果未确认'), status !== 204);
  }
});

for (const inline of [false, true]) test((inline ? '窄屏' : '桌面') + '首答后退回自动，按明确的 Neon 标签恢复高档并同页回传', async () => {
  for (const label of [fieldNeon, numberedNeon]) {
    const p = effortMenu({ inline, families: ['日常帮助 Helium', label, '代码和复杂工作 Carbon'] });
    await p.until(() => p.sent.length === 1);
    assert.equal(p.model, 'Neon 高');
    p.reply(marker);
    p.model = '自动';
    await p.until(() => p.events.some(e => e.behaviour === 'message_completed'));
    p.enqueue('prompt', 3, { text: '只读结果' });
    p.enqueue('start_completion', 4, { previousId: 2, webTarget: { model: 'gemini-web-neon', effort: 'high' }, toolContinuation: true });
    await p.until(() => p.sent.length === 2 || p.events.some(e => e.behaviour === 'error'));
    assert.deepEqual(p.modelClicks, [label]);
    assert.equal(p.model, 'Neon 高');
    assert.deepEqual(p.sent, ['read', '只读结果']);
    p.reply('最终短码');
    await p.until(() => p.events.some(e => e.behaviour === 'message_completed' && e.finalText === '最终短码'));
  }
});

test('同菜单有两种标签、相似型号或只有氦时不猜选，也不写入', async () => {
  for (const [target, families] of [
    ['neon', [fieldNeon, numberedNeon]],
    ['neon', ['更深入的分析 Neon Pro', '更深入的分析 5 Neon', '其他 Neon']],
    ['carbon', [fieldCarbon, numberedCarbon]],
    ['carbon', ['代码和复杂工作 4 Carbon 代码和复杂工作']],
    ['carbon', ['Carbon', '其他 Carbon', '代码和复杂工作 5 Carbon', '代码和复杂工作 Carbon Pro', '代码和复杂工作Carbon']],
    ['hydrogen', ['日常帮助 新 氦', '日常帮助 Helium', '日常帮助 4 Helium']],
  ]) {
    const p = effortMenu({ inline: true, initial: '自动', families, target });
    await p.until(() => p.events.some(e => e.behaviour === 'error'));
    assert.equal(p.events.at(-2).code, 'selection_failed_before_send');
    assert.deepEqual(p.modelClicks, []);
    assert.equal(p.inputs.length, 0);
    assert.deepEqual(p.sent, []);
  }
});

test('原入口首答后退回自动，只有同页匹配的工具结果可恢复连接时的档位', async () => {
  for (const after of ['自动', 'Carbon 高']) {
    const p = withMenus(page());
    ask(p);
    await p.until(() => p.sent.length);
    p.reply(marker);
    p.model = after;
    await p.until(() => p.events.some(e => e.behaviour === 'message_completed'));
    p.enqueue('prompt', 5, { text: 'patch\n  a\n\ncontext' });
    p.enqueue('start_completion', 6, { previousId: 4, toolContinuation: true });
    await p.until(() => p.sent.length === 2 || p.events.some(e => e.behaviour === 'error'));
    if (after === '自动') {
      assert.deepEqual(p.selections, ['4 Neon', '高']);
      assert.equal(p.model, 'Neon 高');
      assert.equal(p.sent[1], 'patch\n  a\n\ncontext');
      p.reply('最终答复');
      await p.until(() => p.events.some(e => e.behaviour === 'message_completed' && e.finalText === '最终答复'));
    } else {
      assert.deepEqual(p.selections, []);
      assert.equal(p.inputs.length, 1);
    }
  }
});

test('菜单歧义、出现草稿、选档未生效、取消或目标非法时不写入、不点击发送', async () => {
  for (const fault of ['duplicate', 'draft', 'wrong', 'cancel', 'invalid']) {
    const p = withMenus(page(), { [fault]: true });
    p.model = '自动';
    p.enqueue('prompt', 1, { text: 'read' });
    p.enqueue('start_completion', 2, { webTarget: { model: 'gemini-web-neon', effort: fault === 'invalid' ? 'max' : 'high' } });
    p.connect();
    await p.until(() => fault === 'cancel' ? p.clock() >= 8000 : p.events.some(e => e.behaviour === 'error'));
    assert.equal(p.editor.innerText, fault === 'draft' ? '本人草稿  ' : '');
    assert.equal(p.inputs.length, 0);
    assert.deepEqual(p.sent, []);
    if (fault === 'cancel') assert.ok(!p.events.some(e => e.behaviour === 'error'));
    if (fault === 'draft') assert.equal(p.events.at(-2).code, undefined);
    if (fault !== 'wrong') assert.deepEqual(p.selections, []);
    else assert.deepEqual(p.selections, ['4 Neon', '高']);
  }
});

test('手动和自动均拒绝原网址换对话、账号变化、缺失或旧的完成编号', async () => {
  for (const automatic of [false, true]) {
    for (const change of ['回答节点', '提问节点', '原地改答', '原地改问', '换号', '缺失', '旧轮']) {
      const auto = automatic && pairing();
      const p = auto ? await enroll(auto) : page();
      if (!auto) p.connect();
      p.enqueue('prompt', 1, { text: '第一轮' });
      p.enqueue('start_completion', 2);
      await p.until(() => p.sent.length);
      p.reply(marker);
      await p.until(() => p.events.some(e => e.behaviour === 'message_completed'));
      if (change === '回答节点') p.nextNode();
      if (change === '提问节点') p.query = { ...p.query };
      if (change === '原地改答') p.reply('其他回复');
      if (change === '原地改问') p.query.innerText = '其他提问';
      if (change === '换号') (auto || p).profile = 'Google Account: Other (other@example.test)';
      p.enqueue('prompt', 3, { text: '不可转送' });
      p.enqueue('start_completion', 4, {
        previousId: change === '旧轮' ? 1 : change === '缺失' ? undefined : 2, returningTools: true,
      });
      await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
      assert.deepEqual(p.sent, ['第一轮']);
      assert.equal(p.inputs.length, 1);
    }
  }
});

test('手动连接也要求能核对当前账号', () => {
  const p = page();
  p.profile = 'Google';
  p.connect();
  assert.match(p.button.textContent, /无法确认当前 Google 账号/);
  assert.deepEqual(p.events, []);
});

test('不接受外来文件指令、错配或缺失的长文本计划', async () => {
  for (const action of [
    { command: 'add_file', fileName: 'workspace_spec.txt', content: '外来', mimeType: 'text/plain' },
    { command: 'text_plan', plan: 'https://example.invalid/file' },
    { command: 'text_plan', plan: crypto.randomUUID() },
    { command: 'prompt', text: '缺少附件' },
  ]) {
    const p = page();
    p.enqueue(action.command, 1, action);
    p.enqueue('start_completion', 2, { plan: crypto.randomUUID() });
    p.connect();
    await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
    assert.deepEqual(p.inputs, []);
    assert.deepEqual(p.sent, []);
    assert.ok(!p.events.some(event => event.behaviour === 'text_plan'));
  }
});

test('页面记录随回报捎给本机网关：发送、回答状态、完成、网页上显示的核验原文和停止现场', async () => {
  const done = page();
  ask(done);
  await done.until(() => done.sent.length);
  done.reply('合成回答');
  await done.until(() => done.events.some(e => e.finalText));
  const stages = done.traces.map(entry => entry.stage);
  assert.equal(stages[0], 'send');
  assert.ok(stages.includes('answer'));
  assert.equal(stages.at(-1), 'complete');
  // 这里没有页面窗口权限，捕获记为不可用，收发照常。
  for (const { stage, network } of done.traces)
    assert.equal(network?.status, stage === 'answer' ? undefined : 'unavailable', stage);
  const last = done.traces.at(-1);
  assert.equal(last.answer, '合成回答');
  assert.equal(last.id, 4);
  assert.equal(last.dom.model, 'Neon 高');
  assert.deepEqual(Array.from(last.dom.nodes, node => node.role), ['question', 'answer']);
  assert.ok(!JSON.stringify(last.dom).includes('合成回答'));

  const failed = page();
  ask(failed);
  await failed.until(() => failed.inputs.length);
  failed.model = 'Carbon';
  await failed.until(() => failed.events.at(-1)?.behaviour === 'disconnect');
  const error = failed.traces.find(entry => entry.stage === 'error');
  assert.deepEqual([error.text, error.layer, error.during], ['网页模型档位已改变', 'bridge', 'write']);
  assert.match(failed.traces.at(-1).text, /本次网页消息未发送/);

  const stopped = page();
  ask(stopped);
  await stopped.until(() => stopped.sent.length);
  stopped.reply('半截回答', false);
  stopped.enqueue('stop_response', 5);
  await stopped.until(() => stopped.traces.some(entry => entry.stage === 'cancel'));
  assert.equal(stopped.traces.at(-1).answer, '半截回答');
});

test('配 0.2.18 网关时，成功、核验失败和取消的回报都是原格式，不带记录也不另发消息', async () => {
  const base = ['behaviour', 'href', 'id', 'tabId'];
  const formats = { ack: base, message_stream: [...base, 'delta'], message_completed: [...base, 'finalText'],
    error: [...base, 'command', 'message'], disconnect: ['behaviour', 'href', 'tabId'] };
  const keys = p => {
    for (const event of p.events)
      assert.deepEqual(Object.keys(event).sort(), [...formats[event.behaviour]].sort(), event.behaviour);
  };
  const done = page({ legacy: true });
  ask(done);
  await done.until(() => done.sent.length);
  done.reply('合成回答');
  await done.until(() => done.events.some(e => e.finalText));
  keys(done);

  const failed = page({ legacy: true });
  ask(failed);
  await failed.until(() => failed.inputs.length);
  failed.model = 'Carbon';
  await failed.until(() => failed.events.at(-1)?.behaviour === 'disconnect');
  formats.error.push('code');
  keys(failed);

  const stopped = page({ legacy: true });
  ask(stopped);
  await stopped.until(() => stopped.sent.length);
  stopped.reply('半截回答', false);
  stopped.enqueue('stop_response', 5);
  await stopped.until(() => stopped.stops === 1);
  await new Promise(resolve => setImmediate(resolve));
  keys(stopped);
});

test('回执要求重写时在同页另发一条正文，多出的问答计入页面历史，续轮照常', async () => {
  const p = page();
  p.rewrites = ['请重写\n\n新编号'];
  ask(p);
  await p.until(() => p.sent.length === 1);
  p.reply('坏请求');
  await p.until(() => p.sent.length === 2);
  p.reply('好请求');
  await p.until(() => p.events.filter(e => e.finalText).length === 2);
  p.enqueue('prompt', 5, { text: '工具结果' });
  p.enqueue('start_completion', 6, { previousId: 4, returningTools: true });
  await p.until(() => p.sent.length === 3);
  p.reply('完成');
  await p.until(() => p.events.at(-1)?.finalText === '完成');
  assert.deepEqual(p.sent, ['test tools\n\ncall lookup', '请重写\n\n新编号', '工具结果']);
  assert.deepEqual(p.events.filter(e => e.finalText).map(e => [e.id, e.finalText, e.rewrite]),
    [[4, '坏请求', true], [4, '好请求', true], [6, '完成', true]]);
  assert.deepEqual(p.events.filter(e => e.behaviour === 'ack').map(e => e.id), [1, 3, 4, 5, 6]);
  assert.equal(p.traces.filter(entry => entry.stage === 'send' && entry.id === 4).length, 2);
});

test('写入纠错消息期间取消或出现手动编辑时不再发送', async () => {
  for (const action of ['取消', '换档', '编辑']) {
    const p = page();
    p.rewrites = ['请重写'];
    ask(p);
    await p.until(() => p.sent.length === 1);
    p.reply('坏请求');
    await p.until(() => p.inputs.length === 2);
    if (action === '取消') p.enqueue('stop_response', 5);
    if (action === '换档') p.model = 'Carbon 高';
    if (action === '编辑') p.edit();
    if (action === '取消') await p.pass(3000);
    else await p.until(() => p.button.textContent.includes('本轮结果未确认'));
    assert.equal(p.sent.length, 1, action);
    assert.equal(p.events.filter(e => e.finalText).length, 1, action);
  }
});

test('核验失败时记录只带最近一次核验过的回答，不从当前页面另取', async () => {
  const p = page();
  ask(p);
  await p.until(() => p.sent.length);
  p.reply('核验过的半截', false);
  const read = p.clock();
  await p.until(() => p.clock() >= read + 400);
  p.nextNode();
  p.reply('另一段对话的正文', false);
  await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
  const error = p.traces.find(entry => entry.stage === 'error');
  assert.equal(error.answer, '核验过的半截');
  assert.equal(error.dom.nodes.at(-1).role, 'answer');
  assert.ok(!JSON.stringify(p.traces).includes('另一段对话'));
});

const failureText = 'I encountered an error doing what you asked. Could you try again?';

test('完整独立失败提示或本轮明确失败状态只回固定错误，不完成、不重发', async () => {
  for (const status of [null, 'settled', 'failed', 'error']) {
    const p = page();
    ask(p);
    await p.until(() => p.sent.length);
    if (status) {
      p.reply(marker);
      await p.until(() => p.events.some(e => e.finalText));
      p.enqueue('prompt', 5, { text: '工具结果' });
      p.enqueue('start_completion', 6, { previousId: 4, returningTools: true });
      await p.until(() => p.sent.length === 2);
    }
    p.status = status;
    p.reply(!status || status === 'settled' ? failureText : 'private error details');
    await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
    const frames = p.events.filter(e => e.id === (status ? 6 : 4));
    assert.deepEqual(frames.map(e => e.behaviour), ['ack', 'error']);
    assert.equal(frames[1].code, 'response_failed');
    const notice = !status || status === 'settled';
    assert.equal(frames[1].reason, notice ? 'notice' : 'status');
    assert.match(p.button.textContent, notice ? /只返回英文错误提示/ : /持续标记回答失败/);
    assert.doesNotMatch(p.button.textContent, /结果未确认/);
    assert.doesNotMatch(JSON.stringify(frames) + p.button.textContent, /private|encountered|未发送|额度/);
    assert.match(p.button.textContent, /未获得可靠答复/);
    assert.equal(p.button.textContent.includes('工具已执行'), !!status);
    assert.equal(p.sent.length, status ? 2 : 1);
  }
});

test('完整提示仍在生成时不提前失败，有后文、格式或例句保持正文一致', async () => {
  const p = page();
  ask(p);
  await p.until(() => p.sent.length);
  p.status = 'streaming';
  for (const prefix of [failureText.slice(0, 24), failureText]) {
    p.reply(prefix);
    const start = p.clock();
    await p.until(() => p.clock() >= start + 3500);
    assert.ok(p.events.every(e => e.behaviour === 'ack'));
  }
  p.status = 'settled';
  const full = failureText + '\n\n正常解释';
  p.reply(full);
  await p.until(() => p.events.some(e => e.finalText === full));
  assert.ok(!p.events.some(e => e.delta));
  assert.equal(p.sent.length, 1);
  for (const [node, expected] of [
    [tag('q', failureText), failureText],
    [tag('p', '比如 ' + failureText), '比如 ' + failureText],
    [tag('blockquote', failureText), '> ' + failureText],
    [tag('code', failureText), '`' + failureText + '`'],
    [tag('ul', tag('li', failureText)), '- ' + failureText],
    [tag('p', failureText.slice(0, -1)), failureText.slice(0, -1)],
  ]) assert.equal(await renderedReply(node), expected);
});

test('网页将生成中的段落改写成完整失败提示，按网页失败报告', async () => {
  const p = page();
  ask(p);
  await p.until(() => p.sent.length);
  p.reply('开头\n后文', false);
  await p.pass(500);
  p.reply(failureText);
  await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
  assert.match(p.button.textContent, /只返回英文错误提示/);
  assert.equal(p.events.at(-2).reason, 'notice');
  assert.ok(!p.events.some(e => e.delta || e.finalText));
  assert.equal(p.sent.length, 1);
});

test('旧结构短暂失败后重新计时，停止按钮仍在时恢复，原回答重新稳定后才完成', async () => {
  for (const status of ['failed', 'error']) {
    const p = page();
    ask(p);
    await p.until(() => p.sent.length);
    const final = '首段\n尾段';
    p.reply(final);
    await p.pass(500);
    const start = p.clock();
    await p.until(() => p.clock() >= start + 900);
    p.status = status;
    p.reply('首段\nprivate\n错误【END_RESPONSE】', false);
    const at = p.clock();
    await p.until(() => p.clock() >= at + 650);
    p.status = null;
    const cleared = p.clock();
    await p.until(() => p.clock() >= cleared + 350);
    p.reply(final, false);
    const recovered = p.clock();
    await p.until(() => p.clock() >= recovered + 300);
    p.reply(final);
    await p.until(() => p.clock() >= recovered + 950);
    assert.ok(!p.events.some(e => e.delta || e.finalText));
    p.reply(final + '补充');
    await p.until(() => p.events.some(e => e.finalText));
    assert.equal(p.events.at(-1).finalText, final + '补充');
    assert.equal(p.sent.length, 1);
    assert.equal(p.stops, 0);
  }
});

test('停止按钮一直可见，持续失败、空回答和独立提示均有上限，错误文字不外传', async () => {
  for (const status of ['failed', 'error', 'streaming']) {
    const p = page();
    ask(p);
    await p.until(() => p.sent.length);
    p.status = status;
    p.reply(status === 'streaming' ? failureText : status === 'error' ? '' : 'private\n错误', false);
    const start = p.clock();
    await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
    assert.ok(p.clock() - start >= 1500 && p.clock() - start < 5500);
    assert.equal(p.events.at(-2).reason, status === 'streaming' ? 'notice' : 'status');
    assert.doesNotMatch(JSON.stringify(p.events) + p.button.textContent, /private|encountered|delta|finalText/);
    assert.equal(p.sent.length, 1);
  }
});

test('失败等待期间换答或改问仍立即停止，不能确认为网页失败', async () => {
  for (const change of ['换答', '改问']) {
    const p = page();
    ask(p);
    await p.until(() => p.sent.length);
    p.reply('开头\n后文', false);
    await p.pass(500);
    p.status = 'failed';
    const start = p.clock();
    await p.until(() => p.clock() >= start + 350);
    if (change === '换答') p.nextNode();
    if (change === '改问') p.query.innerText = 'private';
    await p.until(() => p.events.at(-1)?.behaviour === 'disconnect');
    assert.ok(p.clock() - start < 1500);
    assert.match(p.button.textContent, /结果未确认/);
    assert.equal(p.events.at(-2).code, undefined);
    assert.ok(!p.events.some(e => e.delta || e.finalText));
    assert.equal(p.sent.length, 1);
  }
});

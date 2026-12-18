import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { scriptURL } from '../../../plugins/gemini-bridge/scripts/status.mjs';

const source = await readFile(new URL('../../../plugins/gemini-bridge/scripts/gemini-bridge.user.js', import.meta.url), 'utf8');
const marker = '【TOOL_CALL name="lookup"】{"slot":"sample"}【/TOOL_CALL】';

test('托管安装链接锁定到随包发布的脚本，外置配置保留旧版', () => {
  const url = scriptURL({ 'gemini-bridge.managed': true, 'gemini-bridge.enabled': true });
  assert.ok(url.endsWith('@' + source.match(/@version\s+(\S+)/)[1] + '/scripts/gemini-bridge.user.js'));
  assert.match(scriptURL({ 'gemini-bridge.enabled': true }), /ChuTM\/gemini-bridge\/[a-f0-9]{40}\//);
});

// 运行完整用户脚本。虚拟时间推进轮询和流式观察，所有请求均在内存内回执。
function page({ english = false, reject, reuse = false } = {}) {
  let now = 0;
  const timers = [], commands = [], events = [], sent = [];
  const element = (name, extra = {}) => ({
    childNodes: [], innerText: '', closest: () => null, getClientRects: () => [1],
    getAttribute: key => key === 'aria-label' ? name : null,
    querySelectorAll: () => [], querySelector: () => null,
    matches: () => false, ...extra,
  });
  const editor = element('', { focus() {} });
  const temp = element(english ? 'Turn off temporary chat' : '关闭临时对话');
  const unrelated = element('Cancel', { click() { assert.fail('不能取消无关操作'); } });
  const body = element('', { matches: selector => selector.includes('.markdown') });
  const actions = element('Response actions');
  const reply = element('', {
    querySelectorAll: selector => selector.includes('.markdown') ? [body] : page.done ? [actions] : [],
  });
  const send = element(english ? 'Send message' : '发送消息', {
    click() {
      sent.push(editor.innerText);
      editor.innerText = '';
      page.generating = true;
      page.done = false;
      page.hasReply = true;
    },
  });
  const stop = element(english ? 'Stop response' : '停止生成', {
    click() { page.stops++; page.generating = false; },
  });
  const page = {
    events, sent, editor, stops: 0, hasReply: false,
    clock: () => now,
    nextNode() { this.newNode = { ...reply }; },
    reply(text, done = true) {
      body.innerText = text;
      this.done = done;
      this.generating = !done;
    },
    enqueue(command, id, fields = {}) { commands.push({ command, id, ...fields }); },
    connect(trusted = true) { this.click({ isTrusted: trusted }); },
    async until(condition) {
      for (let i = 0; i < 125; i++) {
        await new Promise(resolve => setImmediate(resolve));
        if (condition()) return;
        timers.sort((a, b) => a.at - b.at);
        const timer = timers.shift();
        if (!timer) break;
        now = timer.at;
        timer.resolve();
      }
      assert.ok(condition(), '未达预期状态 ' + this.button.textContent + ' ' + events.map(e => e.behaviour));
    },
  };
  const document = {
    body: { append(el) { page.button = el; } },
    createElement() { return { style: {}, addEventListener(name, cb) { if (name === 'click') page.click = cb; } }; },
    querySelectorAll(selector) {
      if (selector.startsWith('rich-textarea')) return [editor];
      if (selector.startsWith('button,')) return [temp, unrelated, ...(page.generating ? [stop] : editor.innerText ? [send] : [])];
      if (selector.startsWith('model-response') && (page.hasReply || reuse))
        return page.newNode ? [reply, page.newNode] : [reply];
      return [];
    },
    execCommand(command, _, value) {
      assert.equal(command, 'insertHTML');
      assert.doesNotMatch(value.replaceAll('<br>', ''), /[<>]/);
      editor.innerText += value.replaceAll('<br>', '\n').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
      return true;
    },
  };
  const window = { addEventListener() {} };
  window.top = window;
  runInNewContext(source, {
    document, window, crypto, URLSearchParams, getComputedStyle: () => ({}),
    location: new URL('https://gemini.google.com/u/2/app?hl=en'),
    Date: { now: () => now },
    setTimeout: (resolve, delay) => timers.push({ resolve, at: now + delay }),
    GM_xmlhttpRequest(options) {
      const url = new URL(options.url);
      assert.equal(url.origin, 'http://127.0.0.1:3182');
      assert.equal(options.anonymous, true);
      assert.equal(options.redirect, 'error');
      if (options.method === 'GET') {
        assert.equal(url.searchParams.get('coda'), '1');
        assert.equal(url.searchParams.get('href'), 'https://gemini.google.com/u/2/app');
        if (commands.length) return options.onload({ status: 200, responseText: JSON.stringify({ commands: commands.splice(0) }) });
      } else {
        const event = JSON.parse(options.data);
        events.push(event);
        if (event.behaviour === reject) return options.onload({ status: 403 });
      }
      options.onload({ status: 204 });
    },
  });
  return page;
}

function ask(p) {
  p.enqueue('new_chat', 1);
  p.enqueue('add_file', 2, { fileName: 'workspace_spec.txt', content: 'test tools', mimeType: 'text/plain' });
  p.enqueue('prompt', 3, { text: 'call lookup' });
  p.enqueue('start_completion', 4);
  p.connect();
}

test('中文单次写入，复用空节点，单行工具在无关 Cancel 存在时完成，续轮只发送新内容', async () => {
  const p = page({ reuse: true });
  ask(p);
  await p.until(() => p.sent.length > 0);
  assert.deepEqual(p.sent, ['<workspace_spec.txt>\ntest tools\n</workspace_spec.txt>\n\ncall lookup']);
  p.reply(marker);
  const completed = () => p.events.filter(e => e.behaviour === 'message_completed');
  await p.until(() => completed().length === 1);
  p.enqueue('prompt', 5, { text: 'result 42' });
  p.enqueue('start_completion', 6);
  await p.until(() => p.sent.length === 2);
  p.reply('42');
  await p.until(() => completed().length === 2);
  assert.equal(p.sent[1], 'result 42');
  assert.deepEqual(completed().map(e => [e.id, e.finalText]), [[4, marker], [6, '42']]);
  assert.deepEqual(p.events.filter(e => e.behaviour === 'message_stream').map(e => e.delta), [marker, '42']);
});

for (const english of [false, true]) test((english ? '英文' : '中文') + '流中停止，不提交迟到的完成帧', async () => {
  const p = page({ english });
  ask(p);
  await p.until(() => p.sent.length > 0);
  p.reply('first\nsecond', false);
  await p.until(() => p.events.some(e => e.delta === 'first\n'));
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
  const p = page({ reject: 'message_stream' });
  ask(p);
  await p.until(() => p.sent.length > 0);
  p.reply('answer');
  await p.until(() => p.button.textContent.includes('403'));
  assert.ok(!p.events.some(e => e.behaviour === 'message_completed'));
});

test('英文纯文本分段回传，结束标志仅发送一次，重复投递不再次点击', async () => {
  const p = page({ english: true });
  ask(p);
  await p.until(() => p.sent.length === 1);
  p.enqueue('start_completion', 4);
  p.reply('alpha\nb', false);
  await p.until(() => p.events.some(e => e.delta === 'alpha\n'));
  p.reply('alpha\nbeta【END_RESPONSE】');
  await p.until(() => p.events.some(e => e.behaviour === 'message_completed'));
  assert.deepEqual(p.events.filter(e => e.delta).map(e => e.delta), ['alpha\n', 'beta【END_RESPONSE】']);
  assert.equal(p.events.at(-1).finalText, 'alpha\nbeta【END_RESPONSE】');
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
    p.enqueue('start_completion', id + 1);
    await p.until(() => p.sent.length === (id + 1) / 2);
    if (id === 3) p.nextNode();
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

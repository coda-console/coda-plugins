import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// 可选离线实测。PLAYWRIGHT_CORE 指向本地 playwright-core，CHROMIUM_SHELL 指向匹配的 Chromium。
// 页面和用户脚本均由拦截器直接返回，GM 请求只进内存，不连接 Google 或本机网关。
for (const quill of [false, true]) test('Chromium Trusted Types 下连续回传代码，档位改变后保留未发内容，' + (quill ? '段落编辑器' : '普通编辑器'), {
  skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_SHELL });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: quill ? 352 : 1200, height: 740 } });
  const url = 'https://gemini.google.com/app';
  const text = '\n中文\n\n\n  <img src=x onerror="alert(1)"> &amp; <br> 😀  \n结束\n';
  const patch = 'diff --git a/lib.js b/lib.js\n@@ -1 +1,2 @@\n-  old();\n+    next();  \n+\tcheck();\n';
  const inputs = [text, 'tool_call_1\n' + patch.repeat(250), 'tool_call_2\n' + text,
    '先有语言栏和后文，后有代码区', '最终没有代码区', '保留未发送的内容'];
  const order = String.raw`{"pi_request":"b40ae338","calls":[{"name":"lookup","arguments":{"slot":"查  \u0022甲\u0022 C:\u005ctmp"}},{"name":"read","arguments":{}}]}`;
  const script = new URL('../../../plugins/gemini-bridge/scripts/gemini-bridge.user.js', import.meta.url);
  await page.route('**/*', route => {
    const request = route.request().url();
    if (request === url + '.js') return route.fulfill({ path: fileURLToPath(script), contentType: 'application/javascript' });
    if (request !== url) return route.abort();
    return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; require-trusted-types-for 'script'; trusted-types 'none'" },
      body: `<button data-test-id="google-account-button" aria-label="Google Account: Test (owner@example.test)">Test</button><button aria-label="关闭临时对话">临时对话</button>
        <form><rich-textarea><div class="${quill ? 'ql-editor' : ''}" contenteditable="true"><p><br></p></div></rich-textarea>
        <button type="button" aria-label="已选模型：Neon 高" id="model">Neon</button>
        <button type="button" aria-label="发送消息" id="send" disabled>发送</button></form>
        <script src="/app.js"></script>`,
    });
  });
  await page.addInitScript(({ values, order }) => {
    const state = window.fixture = { sent: [], violations: [], errors: [], sends: [], replies: [] };
    document.addEventListener('securitypolicyviolation', e => state.violations.push(e.violatedDirective));
    document.addEventListener('input', event => {
      // 上次发送清空了根节点，Quill 在 input 后重新按逻辑行包装段落。
      const editor = event.target;
      if (editor.querySelector('img')) state.violations.push('unexpected image');
      if (!state.sent.length && !editor.matches('.ql-editor')) {
        // 按钮马上可用，输入事件同步只留下一个换行，微任务才提交。
        const content = editor.firstChild;
        editor.replaceChildren(document.createElement('br'));
        queueMicrotask(() => editor.replaceChildren(content));
      }
      if (state.sent.length === 1 && editor.matches('.ql-editor')) {
        const lines = editor.firstElementChild?.localName === 'p'
          ? [...editor.children].map(p => p.textContent) : editor.textContent.split('\n');
        editor.replaceChildren(...lines.map(line => {
          const p = document.createElement('p');
          p.append(line || document.createElement('br'));
          return p;
        }));
      }
      if (state.sent.length === values.length - 1) document.querySelector('#model').setAttribute('aria-label', '已选模型：自动');
      document.querySelector('#send').disabled = false;
    });
    document.addEventListener('click', e => {
      if (!e.target.matches('#send')) return;
      const editor = document.querySelector('[contenteditable]');
      state.sent.push(editor.matches('.ql-editor')
        ? [...editor.querySelectorAll(':scope > p')].map(p => p.textContent).join('\n')
        : editor.innerText);
      document.body.dataset.sent = state.sent.length;
      editor.replaceChildren();
      if (state.sent.length !== 1) editor.append(document.createElement('p'));
      e.target.disabled = true;
      const reply = document.createElement('model-response');
      const body = document.createElement('message-content');
      const tag = (name, ...children) => {
        const el = document.createElement(name);
        el.append(...children);
        return el;
      };
      if (state.sent.length === 1) {
        reply.append(tag('model-thoughts', tag('message-content', '思考区示例')));
        body.append(tag('p', order));
      } else if (state.sent.length === 2) body.append(tag('blockquote', tag('p', order)));
      else {
        const narrow = innerWidth < 500;
        const copy = tag('button', '复制'), download = tag('button', '下载');
        copy.setAttribute('aria-label', '复制代码');
        download.setAttribute('aria-label', '下载代码');
        download.hidden = narrow;
        const label = tag('span', 'Plaintext'), actions = tag('div', download, copy);
        const pre = tag('pre', tag('code', '  a\n\n    b\nPlaintext'));
        pre.setAttribute('aria-label', 'Plaintext');
        const frame = narrow ? tag('div', label, actions) : tag('div', tag('div', label, actions), '\n');
        const showCode = () => frame.append(narrow ? tag('div', pre) : pre);
        if (state.sent.length === 3) showCode();
        if (state.sent.length === 4) setTimeout(showCode, 520);
        body.append(tag('h2', '结果'), tag('p', '第一段'), tag('p', 'Plaintext'),
          tag('ol', tag('li', '甲', tag('ul', tag('li', '子项'))), tag('li', '乙')),
          frame, tag('p', '第二段'), tag('button', '复制'));
      }
      reply.append(body, document.createElement('message-actions'));
      const query = document.createElement('user-query');
      query.textContent = state.sent.at(-1);
      document.body.append(query, reply);
    });
    // 只有网关收到上一轮完成回执后才下发下一条命令。
    let pending = true, stream = '';
    window.GM_xmlhttpRequest = ({ method, data, onload }) => {
      if (method === 'GET') {
        const i = state.sent.length;
        const commands = pending && i < values.length
          ? [{ command: 'prompt', id: 2 * i + 1, text: values[i] }, { command: 'start_completion', id: 2 * i + 2, previousId: i ? 2 * i : undefined }]
          : [];
        pending = false;
        return onload({ status: 200, responseText: JSON.stringify({ commands }) });
      }
      const { behaviour, id, finalText, delta } = JSON.parse(data);
      if (behaviour === 'message_stream') stream += delta;
      if (behaviour === 'message_completed') {
        if (stream !== finalText) state.violations.push('stream mismatch');
        stream = '';
        state.replies.push(finalText);
        pending = true;
      }
      if (behaviour === 'ack' && id % 2 === 0) state.sends.push(id);
      if (behaviour === 'error') {
        state.errors.push(id);
        document.body.dataset.error = id;
      }
      onload({ status: 204 });
    };
  }, { values: inputs, order });
  await page.goto(url);
  await page.getByRole('button', { name: /连接 Coda/ }).click();
  await page.locator('body[data-sent="6"], body[data-error]').waitFor({ timeout: 20000 });
  const intro = '## 结果\n\n第一段\n\nPlaintext\n\n1. 甲\n\n   - 子项\n2. 乙\n\n';
  const withCode = intro + '```\n  a\n\n    b\nPlaintext\n```\n\n第二段';
  assert.deepEqual(await page.evaluate(() => window.fixture), {
    sent: inputs.slice(0, -1), violations: [], errors: [12], sends: [2, 4, 6, 8, 10],
    replies: [order, '> ' + order, withCode, withCode, intro + 'Plaintext\n\n第二段'],
  });
  assert.equal(await page.locator('[contenteditable]').textContent(), inputs.at(-1));
  await page.reload();
  await page.evaluate(() => document.addEventListener('input', event => {
    const editor = event.target;
    // Quill 段内多出换行时 textContent 不变。普通编辑器完整显示后才发生截断。
    if (editor.matches('.ql-editor')) editor.children[1].append(document.createElement('br'));
    else setTimeout(() => { editor.firstChild.textContent = event.data.slice(0, 8); }, 180);
  }, { once: true }));
  await page.getByRole('button', { name: /连接 Coda/ }).click();
  await page.locator('body[data-sent], body[data-error]').waitFor({ timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => window.fixture), {
    sent: [], violations: [], errors: [2], sends: [], replies: [],
  });
  await page.getByText(quill ? /文字或换行不一致/ : /网页输入被截断/).waitFor({ timeout: 5000 });
});

test('Chromium · 普通编辑器同时核对原文与显示文字，Quill 拒绝隐藏段落', {
  skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_SHELL });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const url = 'https://gemini.google.com/app';
  const script = new URL('../../../plugins/gemini-bridge/scripts/gemini-bridge.user.js', import.meta.url);
  await page.route('**/*', route => route.request().url() === url ? route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<button data-test-id="google-account-button" aria-label="Google Account: Test (owner@example.test)">Test</button><button aria-label="关闭临时对话"></button>
      <rich-textarea><div contenteditable="true" style="white-space:pre-wrap"></div></rich-textarea>
      <button aria-label="已选模型：Carbon 高"></button>
      <button aria-label="发送消息" id="send"></button>`,
  }) : route.abort());

  const lines = '  甲  \n\n  乙\n';
  for (const width of [1280, 352]) {
    await page.setViewportSize({ width, height: 740 });
    for (const [mode, text, allowed] of [
      ['折叠空格', 'a b', false], ['隐藏文字', 'a b', false], ['Quill 隐藏段落', lines, false],
      ['同类行块', '甲\n  乙', true], ['混合结构', '甲\n  乙', false],
      ['原始空格', 'a  b', true], ['显式换行', lines, true], ['Quill 空行', lines, true],
    ]) {
      await page.goto(url);
      await page.evaluate(({ mode, text }) => {
        const editor = document.querySelector('[contenteditable]');
        if (mode.startsWith('Quill')) editor.className = 'ql-editor';
        const state = window.fixture = { writes: 0, sends: 0, errors: [] };
        document.querySelector('#send').onclick = () => state.sends++;
        editor.oninput = () => {
          state.writes++;
          if (mode === '折叠空格') {
            editor.firstChild.style.whiteSpace = 'normal';
            editor.firstChild.textContent = 'a  b';
          } else if (mode === '隐藏文字') {
            const extra = document.createElement('span');
            extra.style.display = 'none';
            extra.textContent = '额外内容';
            editor.append(extra);
          } else if (mode === 'Quill 隐藏段落') {
            editor.children[2].style.display = 'none';
          } else if (mode === '同类行块' || mode === '混合结构') {
            const first = document.createElement(mode === '同类行块' ? 'div' : 'span');
            first.textContent = '甲';
            const second = document.createElement('div');
            second.textContent = '  乙';
            editor.replaceChildren(first, second);
          } else if (mode === '显式换行') {
            editor.firstChild.replaceChildren('  甲  ', document.createElement('br'),
              document.createElement('br'), '  乙', document.createElement('br'));
          }
        };
        const commands = [{ command: 'prompt', id: 1, text }, { command: 'start_completion', id: 2 }];
        window.GM_xmlhttpRequest = ({ method, data, onload }) => {
          if (method === 'GET') return onload({ status: 200, responseText: JSON.stringify({ commands: commands.splice(0) }) });
          const frame = JSON.parse(data);
          if (frame.behaviour === 'error') state.errors.push(frame.code);
          onload({ status: 204 });
        };
      }, { mode, text });
      await page.addScriptTag({ path: fileURLToPath(script) });
      await page.getByRole('button', { name: /连接 Coda/ }).click();
      await page.waitForFunction(() => window.fixture.sends || window.fixture.errors.length);
      if (!mode.startsWith('Quill')) assert.equal(await page.locator('[contenteditable]').innerText(), text);
      assert.deepEqual(await page.evaluate(() => window.fixture), {
        writes: 1, sends: allowed ? 1 : 0, errors: allowed ? [] : ['input_mismatch_before_send'],
      }, width + ' ' + mode);
    }
  }
});

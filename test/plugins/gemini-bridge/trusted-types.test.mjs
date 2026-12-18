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
      body: `<button aria-label="关闭临时对话">临时对话</button>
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
      document.body.append(reply);
    });
    // 只有网关收到上一轮完成回执后才下发下一条命令。
    let pending = true, stream = '';
    window.GM_xmlhttpRequest = ({ method, data, onload }) => {
      if (method === 'GET') {
        const i = state.sent.length;
        const commands = pending && i < values.length
          ? [{ command: 'prompt', id: 2 * i + 1, text: values[i] }, { command: 'start_completion', id: 2 * i + 2 }]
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
  if (quill) {
    // 段内多出换行时 textContent 不变，不能仅凭它允许发送。
    await page.reload();
    await page.evaluate(() => document.addEventListener('input', event => {
      event.target.children[1].append(document.createElement('br'));
    }, { once: true }));
    await page.getByRole('button', { name: /连接 Coda/ }).click();
    await page.locator('body[data-sent], body[data-error]').waitFor({ timeout: 5000 });
    assert.deepEqual(await page.evaluate(() => window.fixture), {
      sent: [], violations: [], errors: [2], sends: [], replies: [],
    });
  }
});

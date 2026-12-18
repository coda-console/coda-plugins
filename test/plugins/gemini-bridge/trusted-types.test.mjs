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
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const url = 'https://gemini.google.com/app';
  const text = '\n中文\n\n\n  <img src=x onerror="alert(1)"> &amp; <br> 😀  \n结束\n';
  const patch = 'diff --git a/lib.js b/lib.js\n@@ -1 +1,2 @@\n-  old();\n+    next();  \n+\tcheck();\n';
  const inputs = [text, 'tool_call_1\n' + patch.repeat(250), 'tool_call_2\n' + text, '保留未发送的内容'];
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
  await page.addInitScript(values => {
    const state = window.fixture = { sent: [], violations: [], errors: [], sends: [] };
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
      if (state.sent.length === 3) document.querySelector('#model').setAttribute('aria-label', '已选模型：自动');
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
      body.textContent = '回复 ' + state.sent.length + '【END_RESPONSE】';
      reply.append(body, document.createElement('message-actions'));
      document.body.append(reply);
    });
    // 只有网关收到上一轮完成回执后才下发下一条命令。
    let pending = true;
    window.GM_xmlhttpRequest = ({ method, data, onload }) => {
      if (method === 'GET') {
        const i = state.sent.length;
        const commands = pending && i < values.length
          ? [{ command: 'prompt', id: 2 * i + 1, text: values[i] }, { command: 'start_completion', id: 2 * i + 2 }]
          : [];
        pending = false;
        return onload({ status: 200, responseText: JSON.stringify({ commands }) });
      }
      const { behaviour, id } = JSON.parse(data);
      if (behaviour === 'message_completed') pending = true;
      if (behaviour === 'ack' && id % 2 === 0) state.sends.push(id);
      if (behaviour === 'error') {
        state.errors.push(id);
        document.body.dataset.error = id;
      }
      onload({ status: 204 });
    };
  }, inputs);
  await page.goto(url);
  await page.getByRole('button', { name: /连接 Coda/ }).click();
  await page.locator('body[data-sent="4"], body[data-error]').waitFor({ timeout: 15000 });
  assert.deepEqual(await page.evaluate(() => window.fixture), {
    sent: inputs.slice(0, 3), violations: [], errors: [8], sends: [2, 4, 6],
  });
  assert.equal(await page.locator('[contenteditable]').textContent(), inputs[3]);
  if (quill) {
    // 段内多出换行时 textContent 不变，不能仅凭它允许发送。
    await page.reload();
    await page.evaluate(() => document.addEventListener('input', event => {
      event.target.children[1].append(document.createElement('br'));
    }, { once: true }));
    await page.getByRole('button', { name: /连接 Coda/ }).click();
    await page.locator('body[data-sent], body[data-error]').waitFor({ timeout: 5000 });
    assert.deepEqual(await page.evaluate(() => window.fixture), {
      sent: [], violations: [], errors: [2], sends: [],
    });
  }
});

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

// 可选离线实测。PLAYWRIGHT_CORE 指向本地 playwright-core，CHROMIUM_SHELL 指向匹配的 Chromium。
// 页面和用户脚本均由拦截器直接返回，GM 请求只进内存，不连接 Google 或本机网关。
for (const quill of [false, true]) test('Chromium Trusted Types 下只提交一次原文，' + (quill ? '段落编辑器' : '普通编辑器'), {
  skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_SHELL });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const url = 'https://gemini.google.com/app';
  const text = '\n中文\n\n\n  <img src=x onerror="alert(1)"> &amp; <br> 😀  \n结束\n';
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
        <button type="button" aria-label="发送消息" disabled>发送</button></form>
        <script src="/app.js"></script>`,
    });
  });
  await page.addInitScript(value => {
    const state = window.fixture = { sent: [], violations: [], errors: [] };
    document.addEventListener('securitypolicyviolation', e => state.violations.push(e.violatedDirective));
    document.addEventListener('input', () => { document.querySelector('form button').disabled = false; });
    document.addEventListener('click', e => {
      if (!e.target.matches('form button')) return;
      const editor = document.querySelector('[contenteditable]');
      state.sent.push(editor.matches('.ql-editor')
        ? [...editor.querySelectorAll(':scope > p')].map(p => p.textContent).join('\n')
        : editor.innerText);
    });
    const commands = [{ command: 'prompt', id: 1, text: value }, { command: 'start_completion', id: 2 }];
    window.GM_xmlhttpRequest = ({ method, data, onload }) => {
      if (method === 'GET') return onload({ status: 200, responseText: JSON.stringify({ commands: commands.splice(0) }) });
      if (JSON.parse(data).behaviour === 'error') state.errors.push('error');
      onload({ status: 204 });
    };
  }, text);
  await page.goto(url);
  await page.getByRole('button', { name: /连接 Coda/ }).click();
  await page.waitForFunction(() => fixture.sent.length || fixture.errors.length, null, { timeout: 5000 });
  assert.deepEqual(await page.evaluate(() => window.fixture), { sent: [text], violations: [], errors: [] });
  assert.equal(await page.locator('[contenteditable] img').count(), 0);
});

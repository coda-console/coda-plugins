import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../../plugins/gemini-bridge/scripts/gemini-bridge.user.js', import.meta.url));

// 用真实 DOM 模拟 Lexical 的同步空段、微任务提交、自动链接。所有桥接请求都在页面内回执。
function fixture({ inputs, fault }) {
  const editor = document.querySelector('[data-lexical-editor]');
  const state = window.fixture = { writes: 0, sent: [], errors: [], links: 0 };
  document.addEventListener('click', e => {
    if (e.target.closest('a')) {
      e.preventDefault();
      state.links++;
    }
    if (e.target.id !== 'send') return;
    state.sent.push(editor.innerText);
    editor.replaceChildren();
    const reply = document.createElement('model-response');
    reply.append('完成【END_RESPONSE】', document.createElement('message-actions'));
    const query = document.createElement('user-query');
    query.textContent = state.sent.at(-1);
    document.body.append(query, reply);
  });
  editor.addEventListener('input', event => {
    state.writes++;
    const p = document.createElement('p');
    p.append(document.createElement('br'));
    editor.replaceChildren(p);
    queueMicrotask(() => {
      const value = fault === '截断' && state.writes === inputs.length ? event.data.slice(0, 32000) : event.data;
      const text = str => {
        const span = document.createElement('span');
        span.dataset.lexicalText = 'true';
        span.textContent = str;
        return span;
      };
      p.replaceChildren();
      for (const part of value.split(/(https:\/\/\S+)/)) {
        if (!part) continue;
        if (!part.startsWith('https://')) p.append(text(part));
        else {
          const link = document.createElement('a');
          link.href = 'https://example.invalid/different';
          link.textContent = part;
          p.append(link);
        }
      }
      switch (fault) {
        case '嵌入': p.lastChild.append(document.createElement('img')); break;
        case '不可编辑': p.querySelector('a').contentEditable = 'false'; break;
        case '隐藏文字': p.append(text('隐藏')); p.lastChild.style.display = 'none'; break;
        case '无标记': delete p.firstChild.dataset.lexicalText; break;
        case '可见空白变化': p.style.whiteSpace = 'normal'; break;
        case '原文多空格':
          p.style.whiteSpace = 'normal';
          p.firstChild.textContent = 'a  b';
          break;
        case '工具参数变化': p.lastChild.textContent = p.lastChild.textContent.replace('x', 'y'); break;
        case '链接文字变化': p.querySelector('a').textContent += 'x'; break;
        case '附件': editor.after(document.createElement('attachment-chip')); break;
      }
    });
  });
  let pending = true;
  window.GM_xmlhttpRequest = ({ method, data, onload }) => {
    if (method === 'GET') {
      const i = state.sent.length;
      const commands = pending && i < inputs.length ? [
        { command: 'prompt', id: i * 2 + 1, text: inputs[i] },
        { command: 'start_completion', id: i * 2 + 2, previousId: i ? 2 * i : undefined, toolContinuation: i > 0 },
      ] : [];
      pending = false;
      return onload({ status: 200, responseText: JSON.stringify({ commands }) });
    }
    const frame = JSON.parse(data);
    if (frame.behaviour === 'message_completed') pending = true;
    if (frame.behaviour === 'error') state.errors.push(frame.code);
    onload({ status: 204 });
  };
}

test('Chromium · Lexical 首轮和同页工具回传逐字核对单段文本、链接和截断', {
  skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_SHELL });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const url = 'https://gemini.google.com/app';
  await page.route('**/*', route => route.request().url() === url ? route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<button data-test-id="google-account-button" aria-label="Google Account: Test (owner@example.test)">Test</button><button aria-label="关闭临时对话"></button>
      <form><rich-textarea><div data-lexical-editor="true" contenteditable="true" style="white-space:pre-wrap"><p><br></p></div></rich-textarea>
      <button type="button" aria-label="已选模型：Carbon 高"></button>
      <button type="button" id="send" aria-label="发送消息"></button></form>`,
  }) : route.abort());

  const mixed = '  甲😀\n\n  https://example.test/?a=1&b=2 \n{"arg":"  x"}\t  ';
  const linked = ('  https://example.test/abc \n').repeat(603).padEnd(32000, '长');
  const long = '长'.repeat(94058);
  for (const fault of ['截断', '嵌入', '不可编辑', '隐藏文字', '无标记', '可见空白变化', '原文多空格', '工具参数变化', '链接文字变化', '附件']) {
    const inputs = fault === '截断' ? ['首行\n  缩进', mixed, linked, long] : [fault === '原文多空格' ? 'a b' : mixed];
    await page.goto(url);
    await page.evaluate(fixture, { inputs, fault });
    await page.addScriptTag({ path: script });
    await page.getByRole('button', { name: /连接 Coda/ }).click();
    await page.waitForFunction(n => window.fixture.errors.length || window.fixture.sent.length === n, inputs.length);
    const code = fault === '截断' ? 'input_truncated_before_send' :
      fault === '附件' ? undefined : 'input_mismatch_before_send';
    assert.deepEqual(await page.evaluate(() => window.fixture),
      { writes: inputs.length, sent: inputs.slice(0, -1), errors: [code], links: 0 }, fault);
    if (fault === '截断') {
      assert.equal(await page.locator('[data-lexical-editor]').innerText(), long.slice(0, 32000));
      await page.getByText(/工具已执行，结果未送达网页/).waitFor();
    }
  }
});

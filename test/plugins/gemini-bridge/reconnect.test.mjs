import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { poll } from '../../../plugins/gemini-bridge/scripts/connection.mjs';

const script = fileURLToPath(new URL('../../../plugins/gemini-bridge/scripts/gemini-bridge.user.js', import.meta.url));
const origin = 'https://gemini.google.com';

// 浏览器只访问被拦截的合成页面。模拟 GM 的脚本私有存储和跨页通知，只把请求传给内存中的登记逻辑。
for (const width of [1280, 352]) test('Chromium · ' + width + ' 像素首次授权、网页互斥、重启和跨页撤销', {
  skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_SHELL });
  t.after(() => browser.close());
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width, height: 740 } });
  const errors = [], claims = [], writes = [];
  let epoch = randomUUID(), offline = false;
  const site = randomUUID();
  const bridge = {
    tab() { return this.page; }, busy: () => false, take: () => [],
    touch(page) { this.page = page; },
  };
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === '/bridge.js') return route.fulfill({ path: script, contentType: 'application/javascript' });
    if (url.pathname !== '/app') return route.abort();
    return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      headers: { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; require-trusted-types-for 'script'; trusted-types 'none'" },
      body: '<header><a href="https://accounts.google.com/SignOutOptions" aria-label="Google 账号：甲 (owner@example.test)">甲</a>' +
        '<button aria-label="关闭临时对话">临时对话</button></header>' +
        '<form><rich-textarea><div contenteditable="true" class="ql-editor"><p><br></p></div></rich-textarea>' +
        '<button type="button" aria-label="已选模型：Neon 高">Neon</button></form><script src="/bridge.js"></script>',
    });
  });
  await context.exposeFunction('transport', request => {
    const url = new URL(request.url);
    assert.equal(url.origin, 'http://127.0.0.1:3182');
    assert.equal(request.anonymous, true);
    assert.ok(!JSON.stringify(request).includes('owner@example.test'));
    if (offline) return null;
    let data;
    if (url.pathname === '/health') {
      data = { codaManaged: true, connected: !!bridge.tab(), busy: false, auto: { epoch, site } };
    } else if (url.pathname === '/bridge/poll') {
      data = poll(bridge, url.searchParams, site, epoch);
      if (data?.connected) claims.push(url.searchParams.get('tab'));
    } else {
      const message = JSON.parse(request.data);
      writes.push(message.behaviour);
      if (message.behaviour === 'disconnect' && message.tabId === bridge.page?.id) bridge.page = null;
    }
    return data ? { status: 200, responseText: JSON.stringify(data) } : { status: 204 };
  });
  await context.addInitScript(() => {
    window.GM_getValue = (key, fallback) => localStorage.getItem(key) ?? fallback;
    window.GM_setValue = (key, value) => localStorage.setItem(key, value);
    window.GM_addValueChangeListener = (key, callback) => addEventListener('storage', event => {
      if (event.key === key) callback(key, event.oldValue, event.newValue, true);
    });
    window.GM_xmlhttpRequest = request => {
      window.transport({ url: request.url, anonymous: request.anonymous, data: request.data })
        .then(reply => reply ? request.onload(reply) : request.onerror());
    };
    document.addEventListener('input', () => { throw Error('重连不得编辑输入框'); });
  });
  const open = async () => {
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin + '/app');
    return page;
  };
  const find = (page, name) => page.getByRole('button', { name });
  const first = await open();
  const enable = find(first, '为本账号开启自动连接');
  await enable.evaluate(button => button.click());
  assert.equal(bridge.tab(), undefined);
  await enable.click();
  await find(first, /Bridge active/).waitFor();
  const other = await open();
  await find(other, /另一标签已连接/).waitFor();
  assert.equal(claims.length, 1);
  offline = true;
  await find(first, /等待本机网关/).waitFor();
  bridge.page = null;
  epoch = randomUUID();
  offline = false;
  await find(first, /Bridge active/).waitFor();
  assert.equal(claims.length, 2);
  assert.notEqual(claims[0], claims[1]);
  await find(other, '关闭自动连接').click();
  await find(first, /授权已更改/).waitFor();
  await first.reload();
  await find(first, '为本账号开启自动连接').waitFor();
  assert.equal(claims.length, 2);
  assert.deepEqual(writes, ['disconnect']);
  await enable.click();
  await find(first, /Bridge active/).waitFor();
  await first.reload();
  await find(first, /Bridge active/).waitFor();
  assert.equal(claims.length, 4);
  await first.locator('a').evaluate(el => el.setAttribute('aria-label', 'Google Account: Other (other@example.test)'));
  await find(first, /已更改|已改变/).waitFor();
  assert.deepEqual(errors, []);
  assert.ok(writes.every(value => value === 'disconnect'));
});

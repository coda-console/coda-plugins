import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../../../plugins/gemini-bridge/scripts/gemini-bridge.user.js', import.meta.url));
const url = 'https://gemini.google.com/u/2/app';
const html = `<button data-test-id="google-account-button" aria-label="Google Account: Test (owner@example.test)"></button>
  <article aria-label="对话"><div data-test-id="temporary-chat-header">临时对话</div></article>
  <form><rich-textarea><div contenteditable="true" style="white-space:pre-wrap"></div></rich-textarea>
  <button type="button" aria-label="已选模型：Carbon 高"></button>
  <button type="button" aria-label="发送消息" id="send"></button></form>`;

// 在 /u/2/app 原地追加。只有最新一轮带 latest 标记，提问中的控件、附件和操作栏不能充当页面控件或正文。
const notice = 'Gemini 是一款 AI 工具，其回答未必正确无误。';
const request = JSON.stringify({ pi_request: 'abc12345', calls: ['a', 'b'].map(path => ({ name: 'read', arguments: { path } })) });
function fixture({ fault, notice, request }) {
  const state = window.state = { sent: [], events: [], writes: 0, polls: 0 };
  const now = Date.now, timer = setTimeout;
  Date.now = () => now() * 20;
  window.setTimeout = (fn, ms) => timer(fn, ms / 20);
  if (fault.startsWith('短暂')) {
    // 真实定时器会迟到几十毫秒，足以越过加速后的持续失败时限。这里按到期先后逐个触发，时间只随之前进。
    let clock = now();
    const queue = [];
    Date.now = () => clock;
    window.setTimeout = (fn, ms) => {
      queue.push({ fn, at: clock + ms });
      timer(() => {
        const next = queue.sort((a, b) => a.at - b.at).shift();
        clock = next.at;
        next.fn();
      });
    };
  }
  const article = document.querySelector('article');
  const editor = document.querySelector('[contenteditable]');
  const inputs = ['首轮\n\n  问题', '工具结果  42', '追问'];
  if (fault === '真实空格丢失') inputs[0] = '首轮\n\u00a0\n  问题';
  const latest = '[data-testid="latest-turn-exchange"]';
  let pending = true;
  if (fault === '已有空壳') article.innerHTML += '<div id="prior" data-testid="latest-turn-exchange"><div></div></div>';
  if (fault === '只有问题') article.innerHTML += '<section data-test-id="user-query">已有问题</section>';
  editor.oninput = () => state.writes++;
  document.querySelector('#send').onclick = () => {
    state.sent.push(editor.innerText);
    editor.replaceChildren();
    const previous = article.querySelector(latest);
    if (previous) previous.removeAttribute('data-testid');
    const pair = document.createElement('div');
    pair.dataset.testid = 'latest-turn-exchange';
    pair.innerHTML = `<section aria-label="你" data-test-id="user-query">
      <div data-test-id="attachment-tile">TXT<button aria-label="移除“文件”"></button></div>
      <div data-testid="user-prompt-bubble"><div data-testid="user-prompt-content"><p></p></div></div>
      <div data-testid="user-turn-actions"><button aria-label="停止生成"></button>
      <button aria-label="开启临时对话"></button><button aria-label="已选模型：自动"></button>
      <button data-test-id="google-account-button" aria-label="Google Account: Other (other@example.test)"></button></div>
    </section><section aria-label="Gemini" data-test-id="model-response" data-turn-status="settled">
      <p>回答【END_RESPONSE】</p><div role="toolbar" aria-label="回答操作"></div></section>`;
    const [q, a] = pair.children;
    const text = q.querySelector('p');
    text.textContent = state.sent.at(-1);
    article.append(pair);
    if (fault.startsWith('短暂') || fault === '回传持续失败') {
      const body = document.createElement('div');
      body.dataset.modelResponseTurnId = 't' + state.sent.length;
      a.firstElementChild.replaceWith(body);
      body.textContent = previous ? '回答【END_RESPONSE】' : request;
      if (fault.startsWith('短暂') || state.sent.length === 2) {
        const stop = document.createElement('button');
        stop.type = 'button';
        stop.ariaLabel = '停止生成';
        document.querySelector('form').append(stop);
        a.dataset.turnStatus = previous ? 'error' : 'failed';
        body.innerHTML = '<p>private</p><p>错误【END_RESPONSE】</p>';
        if (fault === '回传持续失败') return;
        setTimeout(() => {
          if (fault === '短暂换号') body.dataset.modelResponseTurnId = 'other';
          if (fault === '短暂换根') body.replaceWith(body.cloneNode(true));
          if (fault === '短暂换页') history.pushState(null, '', '/u/2/app/other');
          if (fault !== '短暂恢复') return;
          a.dataset.turnStatus = 'generating';
          if (!previous) body.textContent = request;
          else body.innerHTML = '<p>开头</p><div><div>JSON<button aria-label="Copy code"></button></div>' +
            '<pre><code class="language-json">{"k":1}</code></pre></div><p>结尾【END_RESPONSE】</p>';
          setTimeout(() => {
            a.dataset.turnStatus = 'settled';
            stop.remove();
          }, 400);
        }, 650);
      }
    }
    if (fault.startsWith('外壳')) {
      pair.id = 'exchange-' + state.sent.length;
      const inner = document.createElement('div');
      inner.className = 'turn';
      inner.append(q, a);
      pair.append(inner);
      if (fault.startsWith('外壳待号') && (previous || fault !== '外壳待号改前轮')) {
        pair.removeAttribute('id');
        queueMicrotask(() => {
          switch (fault) {
            case '外壳待号换文章': {
              const other = article.cloneNode();
              article.replaceWith(other);
              other.append(...article.children);
              break;
            }
            case '外壳待号换内层': {
              const copy = inner.cloneNode();
              inner.replaceWith(copy);
              copy.append(q, a);
              break;
            }
            case '外壳待号换问': q.replaceWith(q.cloneNode(true)); break;
            case '外壳待号换行': text.replaceWith(text.cloneNode(true)); break;
            case '外壳待号换答': a.replaceWith(a.cloneNode(true)); break;
            case '外壳待号改答':
              a.querySelector('p').textContent = '替换已完成回答';
              return; // 不补号，仍须立即识别改写。
            case '外壳待号改前轮': previous.querySelector('[data-test-id="model-response"]').append('改写'); break;
            case '外壳待号切页': history.pushState(null, '', '/u/2/app/other'); break;
            case '外壳待号换账号': document.querySelector('button').ariaLabel = 'Google Account: Other (other@example.test)'; break;
            case '外壳待号多子': pair.append(document.createElement('div')); break;
          }
          pair.id = fault === '外壳待号空白' ? ' ' : '1ace' + state.sent.length;
          if (fault === '外壳待号重号') article.append(pair.cloneNode());
        });
      }
      switch (fault) {
        case '外壳原位补号':
          pair.id = '';
          inner.remove();
          timer(() => { pair.id = '1ace' + state.sent.length; pair.append(inner); }, 18);
          break;
        case '外壳内层先挂':
          pair.removeAttribute('id');
          inner.replaceChildren();
          timer(() => inner.append(q, a), 18);
          timer(() => pair.id = '1ace' + state.sent.length, 50);
          break;
        case '外壳缺编号':
          pair.removeAttribute('id');
          timer(() => { Date.now = () => now() * 20 + 120001; }, 20);
          break;
        case '外壳失号': queueMicrotask(() => pair.removeAttribute('id')); break;
        case '外壳改号': queueMicrotask(() => pair.id = 'another'); break;
        case '外壳无关属性': inner.dataset.other = 'other'; break;
        case '外壳分步挂载': {
          const children = [...q.childNodes];
          pair.replaceChildren();
          q.replaceChildren();
          inner.replaceChildren(q);
          timer(() => pair.append(inner), 15);
          timer(() => q.append(...children), 30);
          timer(() => inner.append(a), 45);
          break;
        }
        case '外壳多层': inner.replaceWith(document.createElement('div')); pair.firstChild.append(inner); break;
        case '外壳多子': pair.append(document.createElement('div')); break;
        case '外壳多标记': article.append(pair.cloneNode(false)); break;
        case '外壳重复编号': article.append(Object.assign(document.createElement('div'), { id: pair.id })); break;
        case '外壳夹杂': q.after(document.createElement('span')); break;
        case '外壳跨层': pair.append(a); break;
        case '外壳空过渡':
        case '外壳空时换外层':
        case '外壳空时换内层':
          inner.replaceChildren();
          timer(() => {
            inner.append(q);
            if (fault === '外壳空时换外层') {
              const other = pair.cloneNode(false);
              pair.replaceWith(other);
              other.append(inner);
            }
            if (fault === '外壳空时换内层') {
              const other = inner.cloneNode(false);
              inner.replaceWith(other);
              other.append(q);
            }
            timer(() => q.after(a), 18);
          }, 18);
          break;
        case '外壳轮间过渡':
          if (previous) {
            pair.remove();
            timer(() => article.append(pair), 18);
          }
          break;
        case '外壳替换前轮':
          if (previous) {
            const other = previous.cloneNode(false);
            previous.replaceWith(other);
            other.append(previous.firstElementChild);
          }
          break;
        case '外壳无回答':
          a.remove();
          timer(() => { Date.now = () => now() * 20 + 120001; }, 20);
          break;
      }
    }
    if (!previous && fault.startsWith('说明')) {
      a.innerHTML = '<div data-model-response-turn-id="t1"><div><div><div><p dir="ltr"><span></span></p></div></div></div></div>' +
        '<div role="toolbar" data-testid="chat-response-action-bar" aria-label="回答操作"></div><p></p>';
      const [body, actions, tail] = a.children;
      const span = body.querySelector('span');
      span.textContent = request;
      tail.textContent = notice;
      switch (fault) {
        case '说明生成中补号': {
          const content = body.firstChild;
          a.dataset.turnStatus = 'generating';
          body.dataset.modelResponseTurnId = '';
          body.replaceChildren();
          a.replaceChildren(body);
          timer(() => { body.dataset.modelResponseTurnId = 't1'; }, 18);
          timer(() => {
            body.append(content);
            a.append(actions, tail);
            a.dataset.turnStatus = 'settled';
          }, 36);
          break;
        }
        case '说明正文同名': span.textContent = notice; break;
        case '说明错误': span.textContent = 'I encountered an error doing what you asked. Could you try again?'; break;
        case '说明代码': span.innerHTML = '<code>' + notice + '</code>'; break;
        case '说明引用': span.innerHTML = '<blockquote>' + notice + '</blockquote>'; break;
        case '说明正文字段换号': queueMicrotask(() => body.dataset.modelResponseTurnId = 'other'); break;
        case '说明操作栏多字': actions.innerHTML = '<p>举例</p>'; break;
        case '说明正文后缀': actions.before('后文'); break;
        case '说明改字': tail.append('！'); break;
        case '说明嵌套': tail.innerHTML = '<span>' + notice + '</span>'; break;
        case '说明多段': tail.after(tail.cloneNode(true)); break;
        case '说明多正文': actions.before(Object.assign(document.createElement('p'), { textContent: '举例' })); break;
        case '说明无编号': body.removeAttribute('data-model-response-turn-id'); break;
        case '说明错栏': actions.dataset.testid = 'other'; break;
        case '说明错序': actions.before(tail); break;
        case '说明晚挂载错误':
          span.textContent = 'I encountered an error doing what you asked. Could you try again?';
          a.dataset.turnStatus = 'streaming';
          tail.remove();
          timer(() => a.append(tail), 15);
          timer(() => a.dataset.turnStatus = 'settled', 40);
          break;
        case '说明晚挂载':
          a.dataset.turnStatus = 'streaming';
          actions.remove();
          timer(() => { tail.before(actions); a.dataset.turnStatus = 'settled'; }, 28);
          break;
        case '说明迟到正文':
          a.dataset.turnStatus = 'streaming';
          timer(() => {
            a.dataset.turnStatus = 'settled';
            timer(() => span.append(' 后文'), 16);
          }, 95);
          break;
      }
    }
    if (!previous) {
      const content = text.parentNode, bubble = content.parentNode;
      const segmented = '<p dir="ltr">首轮</p><p dir="ltr">&nbsp;</p><p dir="ltr">  问题</p>';
      const failure = 'I encountered an error doing what you asked. Could you try again?';
      switch (fault) {
        case '中性包裹': a.innerHTML = '<section><div class="markdown"><p>' + failure + '</p></div></section>'; break;
        case '提示引用': a.innerHTML = '<blockquote><div class="markdown"><p>' + failure + '</p></div></blockquote>'; break;
        case '正文和控件':
          a.innerHTML = '<model-thoughts><code>思考</code></model-thoughts><section><div class="markdown"><p>{"a":1}</p></div></section><div role="toolbar">操作</div>';
          break;
        case '隐藏正文标记': a.innerHTML = '<section><div class="markdown" hidden>隐藏</div><p>{"a":1}</p></section>'; break;
        case '工具示例': a.innerHTML = '<p>举例</p><div class="markdown"><p>{"a":1}</p></div>'; break;
        case '回执加正文': a.innerHTML = '<div class="markdown"><p>回答【END_RESPONSE】</p></div>'; break;
        case '提问角色冲突': q.ariaLabel = 'Gemini'; break;
        case '回答角色冲突': a.ariaLabel = '你'; break;
        case '气泡多正文': content.insertAdjacentHTML('afterend', '<div>extra</div>'); break;
        case '旧版多正文': {
          const legacy = document.createElement('user-query');
          legacy.append(text, Object.assign(document.createElement('div'), { textContent: 'extra' }));
          q.replaceWith(legacy);
          break;
        }
        case '网页空行': content.innerHTML = segmented; break;
        case '真实空格丢失': content.innerHTML = segmented.replace('&nbsp;', '<br>'); break;
        case '错行占位': content.innerHTML = segmented; content.prepend(content.children[1]); break;
        case '双占位': content.innerHTML = segmented.replace('&nbsp;', '&nbsp;&nbsp;'); break;
        case '嵌套占位': content.innerHTML = segmented.replace('&nbsp;', '<span>&nbsp;</span>'); break;
        case '丢段': content.innerHTML = segmented; content.children[1].remove(); break;
        case '前缀空白': content.innerHTML = segmented.replace('  问题', '&nbsp; 问题'); break;
        case '内部空白': content.innerHTML = segmented.replace('首轮', '首&nbsp;轮'); break;
        case '尾部空白': content.innerHTML = segmented.replace('问题', '问题 '); break;
        case '旧版占位': {
          const legacy = document.createElement('user-query');
          legacy.innerHTML = segmented;
          q.replaceWith(legacy);
          break;
        }
        case '无计划查看文件': q.insertAdjacentHTML('afterbegin', '<button aria-label="查看文件“coda-other.txt”">TXT</button>'); break;
        case '段落空行': content.innerHTML = '<p>首轮</p><p><br></p><p>  问题</p>'; break;
        case '显式换行': text.innerHTML = '首轮<br><br>  问题'; break;
        case '空格变少': text.innerHTML = '首轮<br><br> 问题'; break;
        case '正文后挂载':
        case '空壳换问':
        case '空壳换答':
        case '空壳换气泡':
          content.remove();
          timer(() => {
            bubble.append(content);
            if (fault === '空壳换问') q.replaceWith(q.cloneNode(true));
            if (fault === '空壳换答') a.replaceWith(a.cloneNode(true));
            if (fault === '空壳换气泡') bubble.replaceWith(bubble.cloneNode(true));
          }, 14);
          break;
        case '正文消失': queueMicrotask(() => content.remove()); break;
        case '身份冲突': a.dataset.messageAuthorRole = 'user'; break;
        case '倒序': pair.prepend(a); break;
        case '跨容器': article.append(a); break;
        case '双问': pair.prepend(q.cloneNode(true)); break;
        case '双答': pair.append(a.cloneNode(true)); break;
        case '嵌套': a.append(q); break;
        case '伪正文': q.append(text.parentNode.cloneNode(true)); break;
        case '问非所发': text.textContent += 'x'; break;
        case '错属性': pair.dataset.testId = pair.dataset.testid; delete pair.dataset.testid; break;
        case '生成中换答': queueMicrotask(() => a.replaceWith(a.cloneNode(true))); break;
        case '生成中改问': queueMicrotask(() => text.textContent += 'x'); break;
        case '独立提示': a.innerHTML = '<div class="markdown"><p>' + failure + '</p></div>'; break;
        case '明确失败': a.dataset.turnStatus = 'failed'; a.textContent = 'private'; break;
      }
    } else if (state.sent.length === 2) {
      switch (fault) {
        case '旧问新答': q.remove(); break;
        case '覆盖前轮': previous.remove(); break;
        case '改写前答': previous.lastElementChild.textContent = '改写'; break;
        case '换页': history.pushState(null, '', '/u/2/app/other'); break;
      }
    }
  };
  window.GM_xmlhttpRequest = ({ method, data, onload, onerror }) => {
    if (method === 'GET') {
      state.polls++;
      if (!pending) return onload({ status: 204 });
      pending = false;
      const i = state.sent.length, id = 2 * i + 2;
      return onload({ status: 200, responseText: JSON.stringify({ diagnostics: true, commands: [
        { command: 'prompt', id: id - 1, text: inputs[i] },
        { command: 'start_completion', id, previousId: i ? id - 2 : undefined, returningTools: i === 1 },
      ] }) });
    }
    // 和网关一样，先取下捎带的黑匣子记录。
    const { trace, ...event } = JSON.parse(data);
    state.events.push(event);
    if (event.behaviour === 'message_completed') {
      pending = state.sent.length < inputs.length;
      const pair = article.querySelector(latest);
      if (fault === '外壳回执换外层') {
        const other = pair.cloneNode(false);
        pair.replaceWith(other);
        other.append(pair.firstElementChild);
      }
      if (fault === '外壳回执换内层') {
        const inner = pair.firstElementChild, other = inner.cloneNode(false);
        inner.replaceWith(other);
        other.append(...inner.children);
      }
      if (fault === '说明回执换正文') {
        const body = pair.lastElementChild.firstElementChild;
        body.replaceWith(body.cloneNode(true));
      }
      if (fault === '说明回执改写') pair.lastElementChild.lastElementChild.append('改写');
      if (fault === '回执加正文') pair.lastElementChild.insertAdjacentHTML('beforeend', '<p>changed</p>');
      if (fault === '回执换问') pair.firstElementChild.replaceWith(pair.firstElementChild.cloneNode(true));
      if (fault === '换号') document.querySelector('button').ariaLabel = 'Google Account: Other (other@example.test)';
      if (fault === '断线') return onerror();
    }
    onload({ status: 204 });
  };
}

for (const width of [1280, 352]) test('Chromium · ' + width + ' 像素新版同页工具回传、追问与归属异常', {
  skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_SHELL });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width, height: 740 } });
  const extra = [];
  await page.route('**/*', route => {
    if (route.request().url() === url && route.request().isNavigationRequest())
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html });
    extra.push(route.request().resourceType());
    return route.abort();
  });
  const preserved = ['说明操作栏多字', '说明正文后缀', '说明改字', '说明嵌套', '说明多段', '说明多正文', '说明无编号', '说明错栏', '说明错序'];
  const second = ['回传持续失败', '外壳替换前轮', '外壳待号改前轮', '旧问新答', '覆盖前轮', '改写前答', '换页'];
  const success = ['短暂恢复', '说明独立', '外壳原位补号', '外壳内层先挂', '说明生成中补号', '外壳正常', '外壳分步挂载', '外壳空过渡', '外壳轮间过渡', '外壳待号换行', '说明正文同名', '说明代码', '说明引用',
    '说明晚挂载', '说明迟到正文', ...preserved, '网页空行', '正常', '段落空行', '显式换行', '正文后挂载', '工具示例', '隐藏正文标记', '正文和控件', '提示引用'];
  const after = ['说明回执换正文', '外壳回执换外层', '外壳回执换内层', '说明回执改写', '回执加正文', '回执换问', '换号', '断线'];
  for (const fault of [...success, '短暂换号', '短暂换根', '短暂换页', '说明错误', '说明晚挂载错误', '说明正文字段换号', '已有空壳', '外壳缺编号', '外壳无关属性',
    '外壳待号换文章', '外壳待号换内层', '外壳待号换问', '外壳待号换答', '外壳待号改答',
    '外壳待号切页', '外壳待号换账号', '外壳待号多子', '外壳待号重号', '外壳待号空白', '外壳失号', '外壳改号',
    '外壳多层', '外壳多子', '外壳多标记', '外壳重复编号', '外壳夹杂',
    '外壳跨层', '外壳空时换外层', '外壳空时换内层', '外壳无回答', '真实空格丢失', '错行占位', '双占位', '嵌套占位', '丢段', '前缀空白', '内部空白', '尾部空白',
    '旧版占位', '无计划查看文件', '中性包裹', '空壳换问', '空壳换答', '空壳换气泡', '正文消失', '空格变少',
    '提问角色冲突', '回答角色冲突', '气泡多正文', '旧版多正文', '只有问题', '身份冲突', '倒序', '跨容器', '双问', '双答', '嵌套', '伪正文', '问非所发',
    '错属性', '生成中换答', '生成中改问', '独立提示', '明确失败', ...second, ...after]) {
    await page.goto(url);
    await page.evaluate(fixture, { fault, notice, request });
    await page.addScriptTag({ path: script });
    await page.getByRole('button', { name: /连接 Coda/ }).click();
    if (fault === '只有问题' || fault === '已有空壳') {
      assert.equal(await page.evaluate(() => window.state.polls), 0);
      continue;
    }
    await page.waitForFunction(() => window.state.events.some(e => e.behaviour === 'disconnect' || e.finalText && e.id === 6));
    const { events, writes, sent } = await page.evaluate(() => window.state);
    if (fault === '外壳缺编号') assert.ok(await page.getByText(/未检测到本轮回复进展/).count());
    if (fault === '外壳待号改答') assert.ok(await page.getByText(/回答节点或编号不符/).count());
    if (fault === '外壳失号' || fault === '外壳改号') assert.ok(await page.getByText(/问答外层或编号不符/).count());
    if (fault === '外壳待号改前轮') assert.ok(await page.getByText(/前轮问答已变化/).count());
    const count = success.includes(fault) ? 3 : second.includes(fault) ? 2 : 1;
    const question = fault === '真实空格丢失' ? '首轮\n\u00a0\n  问题' : '首轮\n\n  问题';
    assert.deepEqual(sent, [question, '工具结果  42', '追问'].slice(0, count), fault);
    assert.equal(writes, count, fault);
    const completed = success.includes(fault) ? [2, 4, 6] : second.includes(fault) || after.includes(fault) ? [2] : [];
    assert.deepEqual(events.filter(e => e.finalText).map(e => e.id), completed, fault);
    assert.ok(!events.some(e => e.delta), fault);
    const first = events.find(e => e.finalText)?.finalText;
    if (['说明独立', '说明生成中补号', '说明晚挂载', '说明回执改写'].includes(fault)) assert.equal(first, request, fault);
    if (fault === '说明迟到正文') assert.equal(first, request + ' 后文');
    if (fault === '说明正文同名') assert.equal(first, notice);
    if (fault === '说明引用') assert.equal(first, '> ' + notice);
    if (fault === '说明代码') assert.equal(first, '`' + notice + '`');
    if (preserved.includes(fault)) assert.ok(first.includes(request) && first.includes(notice), fault);
    if (fault.startsWith('短暂') || fault === '回传持续失败') {
      assert.deepEqual(extra, []);
      assert.doesNotMatch(JSON.stringify(events), /private|错误/);
      if (fault === '短暂恢复') {
        assert.equal(first, request);
        assert.deepEqual(events.filter(e => e.finalText && e.id > 2).map(e => e.finalText),
          Array(2).fill('开头\n\n```json\n{"k":1}\n```\n\n结尾【END_RESPONSE】'));
      } else if (fault === '回传持续失败') {
        assert.equal(events.at(-2).reason, 'status');
        assert.ok(await page.getByText(/持续标记回答失败.*工具已执行，请勿重复执行/).count());
      } else {
        assert.equal(events.at(-2).code, undefined);
        assert.ok(await page.getByText(/结果未确认/).count());
      }
    }
    if (fault === '正文和控件') assert.equal(first, '{"a":1}');
    if (fault === '隐藏正文标记') assert.equal(first, '```\n{"a":1}\n```');
    if (fault === '工具示例') assert.equal(first, '举例\n\n{"a":1}');
    if (fault === '提示引用') assert.match(first, /^> I encountered/);
    if (['明确失败', '独立提示', '中性包裹', '说明错误', '说明晚挂载错误'].includes(fault)) {
      assert.equal(events.at(-2).code, 'response_failed');
      assert.equal(events.at(-2).reason, fault === '明确失败' ? 'status' : 'notice');
      assert.doesNotMatch(JSON.stringify(events), /private|encountered/);
    }
  }
});

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { launch, order } from './app-fixture.mjs';
import { operationName, rework, round } from './graphql-fixture.mjs';
import { source } from './stream-fixture.mjs';

const chromium = { skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL };

// 合成新版 Gemini 临时页，题文的写法照 2026-12 页面代码里的问题气泡：每行一个 p，空行是单个不换行空格，
// 超过五行时气泡里多一个「展开」按钮，外面包一层 div。fold 是第二轮（工具结果）发出后题文的变化，past 表示变的是第一轮的题文，leave 表示同时换了地址。
// at 是在第几轮发出后变，late 表示问题晚一点才渲染，一出现就已经变了。
function gemini({ fold, legacy, asked, starts = 1, early, past, leave, at = 2, late }) {
  const state = window.fixture = { sent: [] };
  const main = document.querySelector('main');
  const make = (tag, attributes = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    node.append(...children);
    return node;
  };
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const call = (method, sid, body) => new Promise(resolve => {
    const xhr = new XMLHttpRequest();
    xhr.onloadend = resolve;
    xhr.open(method, window.channel + sid);
    xhr.send(body);
  });
  let sid = 0, downlink;
  const connect = () => { downlink = call('GET', ++sid); };
  if (!legacy) connect();
  document.querySelector('#new').onclick = () => main.replaceChildren();

  const expand = () => make('div', {}, make('button', { type: 'button', 'aria-label': '展开', 'aria-expanded': 'false', 'data-testid': 'user-prompt-collapse-toggle' }));
  const folds = {
    // 页面代码的写法：段落全在，只由样式裁掉。
    样式折叠(content) { content.style.cssText = 'overflow:hidden;max-height:120px'; },
    段落隐藏(content) { [...content.children].slice(5).forEach(p => { p.style.display = 'none'; }); },
    截断(content) {
      [...content.children].slice(5).forEach(p => p.remove());
      content.lastChild.textContent = content.lastChild.textContent.slice(0, 3) + '…';
    },
    整行截断(content) { [...content.children].slice(5).forEach(p => p.remove()); },
    重挂段落(content) { content.replaceChildren(...[...content.children].map(p => p.cloneNode(true))); },
    重挂容器(content) { content.replaceWith(content.cloneNode(true)); },
    重挂后截断(content) {
      folds.重挂段落(content);
      folds.截断(content);
    },
    改中段(content) { content.children[7].textContent = '换掉的一段'; },
    重挂改字(content) {
      const copy = content.cloneNode(true);
      copy.children[7].textContent += 'x';
      content.replaceWith(copy);
    },
    截断改字(content) {
      folds.截断(content);
      content.children[2].textContent = '换掉的一段';
    },
  };

  const target = past ? 1 : 2;
  // 测试也在两轮之间直接调用。
  const change = window.change = () => {
    const content = document.querySelectorAll('[data-testid="user-prompt-content"]')[target - 1];
    const bubble = content.parentElement;
    folds[fold](content);
    if (leave) history.pushState(null, '', '/app/other');
    if (!fold.startsWith('重挂') && fold !== '改中段') bubble.append(expand());
  };
  const editor = document.querySelector('[contenteditable]');
  document.querySelector('#send').onclick = async () => {
    const text = editor.innerText;
    editor.replaceChildren();
    const n = state.sent.push(text);
    const content = make('div', { 'data-testid': 'user-prompt-content' },
      ...text.split('\n').map(line => make('p', { dir: 'ltr', style: 'white-space:pre-wrap' }, line || '\u00a0')));
    const bubble = make('div', { 'data-testid': 'user-prompt-bubble' }, content);
    const body = make('div', { 'data-model-response-turn-id': 't' + n });
    const reply = make('section', { 'aria-label': 'Gemini', 'data-test-id': 'model-response', 'data-turn-status': 'generating' }, body);
    if (late) await wait(50);
    main.querySelector('[data-testid="latest-turn-exchange"]')?.removeAttribute('data-testid');
    const article = main.querySelector('article') ?? main.appendChild(make('article'));
    article.append(make('div', { 'data-testid': 'latest-turn-exchange', id: 'x' + n },
      make('section', { 'aria-label': '你', 'data-test-id': 'user-query' }, bubble), reply));
    if (late) change();
    if (early) {
      await wait(300);
      if (n === at) change();
      await wait(300);
    }
    const { key, shown, ids } = await window.model(text);
    if (legacy) await fetch(window.endpoint, { method: 'POST', body: key }).then(response => response.text());
    else {
      const { subscriptionId, clientTurnId } = ids;
      const start = { subscriptionId, persistedQueryId: key, operationName: ids.operationName, variablesJson: JSON.stringify({
        input: { clientTurnId, request: { query: { text: asked === undefined || n !== target ? text : asked ?? undefined } } } }) };
      for (let i = 0; i < (n === 2 ? starts : 1); i++)
        call('POST', sid, new URLSearchParams([['count', 1], ['ofs', 1], ['req0___data__', JSON.stringify({ start })]]).toString());
      await downlink;
      connect();
    }
    if (!early && !late) {
      await wait(400);
      if (n === at) change();
    }
    await wait(400);
    body.append(make('p', {}, shown));
    reply.append(make('div', { role: 'toolbar', 'aria-label': '回答操作', 'data-testid': 'chat-response-action-bar' }));
    reply.setAttribute('data-turn-status', 'settled');
  };
}

const sample = round(1);
const respond = (text, n) => ({
  body: rework(sample.response, ({ data: { generate } }) => {
    generate.requestId = 'REQ_' + n;
    for (const item of generate.turn.response.modelResponses ?? []) item.textResponse = { text };
  }),
  view: { shown: text, ids: { ...sample.start, operationName } },
});

const marker = '合成机密行';
const result = Array.from({ length: 1080 }, (_, i) => i % 9 ? marker + ' ' + i + ' 的内容' : '').join('\n');
// 交给 Pi 的原因按诊断码分开：折叠后无法核实，不说成题文变了。
const reasons = { question_mismatch: '题文变了：页面上的问题文字和发出的不一致',
  question_collapsed_unverified: '网页把长问题折叠了，只剩开头，无法核实题文' };
const question = '第一行问题\n\n  第三行\n' + '说明文字'.repeat(300);

test('Chromium · 工具结果发出后题文折叠、重挂或改写', { ...chromium, concurrency: true }, async t => {
  const open = await launch(t, gemini, respond);
  const run = async options => {
    const app = await open({ result, ...options });
    // 记下脚本发往本机网关的全部内容。
    await app.tab.evaluate(() => { window.posted = []; window.hold = ({ data }) => { window.posted.push(data); }; });
    const answer = await app.ask(question, id => order(id), () => '完成');
    const [, record] = app.records();
    const sent = await app.sent();
    // 第二轮是一条约 1.5 万码元的正文，只发一次，工具只执行一次。
    assert.equal(record.events.find(event => event.stage === 'plan').route, 'body');
    assert.ok(sent[1].length > 14_000 && sent[1].length < 17_000, String(sent[1].length));
    assert.deepEqual([sent.length, app.pi.executed.length], [2, 1]);
    // start 里的题文只在页面内存里比对，不发给网关，也不进记录。
    assert.doesNotMatch(JSON.stringify([record, await app.tab.evaluate(() => window.posted)]), new RegExp(marker));
    return { app, answer, record, codes: record.events.filter(event => event.code?.startsWith('question_')).map(event => [event.stage, event.code]) };
  };
  const scenarios = [];
  const scenario = (name, work) => scenarios.push(t.test(name, { timeout: 60_000 }, work));

  for (const [name, options, code] of [
    ['折叠只裁样式，全文还在', { fold: '样式折叠' }, 'question_collapsed'],
    ['折叠把后面的段落藏起来，没有网络证据也能核对全文', { fold: '段落隐藏', asked: null }, 'question_collapsed'],
    ['折叠后只剩开头，由 start 请求核实', { fold: '截断' }, 'question_collapsed_sent'],
    ['折叠后停在整行，由 start 请求核实', { fold: '整行截断' }, 'question_collapsed_sent'],
    ['重挂的同时折叠，由 start 请求核实', { fold: '重挂后截断' }, 'question_collapsed_sent'],
    ['先折叠，start 请求晚到', { fold: '截断', early: true }, 'question_collapsed_sent'],
    ['段落换成同文新节点', { fold: '重挂段落', asked: null }, 'question_remounted'],
    ['正文容器换成同文新节点', { fold: '重挂容器', asked: null }, 'question_remounted'],
  ]) scenario('照常交付 · ' + name, async () => {
    const { app, answer, codes } = await run(options);
    assert.deepEqual(answer, { content: '完成' });
    assert.equal(codes.at(-1)?.[1], code);
    assert.ok(codes.every(([stage]) => stage === 'answer'));
    // 下一轮仍要核对这段变过样子的历史。
    assert.deepEqual(await app.ask('追问', () => '再答'), { content: '再答' });
    assert.equal((await app.sent()).length, 3);
  });

  for (const [name, options, code] of [
    ['折叠后只剩开头，start 里没有题文', { fold: '截断', asked: null }, 'question_collapsed_unverified'],
    ['折叠后只剩开头，start 里是别的题文', { fold: '截断', asked: '别的问题' }, 'question_collapsed_unverified'],
    ['折叠后只剩开头，有两个 start', { fold: '截断', starts: 2 }, 'question_collapsed_unverified'],
    ['折叠后只剩开头，走的是旧传输', { fold: '截断', legacy: true }, 'question_collapsed_unverified'],
    ['折叠后停在整行，start 里没有题文', { fold: '整行截断', asked: null }, 'question_collapsed_unverified'],
    ['中间换了一段', { fold: '改中段' }, 'question_mismatch'],
    ['重挂后多了字', { fold: '重挂改字' }, 'question_mismatch'],
    ['折叠后剩下的开头也被改过', { fold: '截断改字' }, 'question_mismatch'],
  ]) scenario('停止，不重发 · ' + name, async () => {
    const { app, answer, record, codes } = await run(options);
    // 交给 Pi 的提示全文。正文轮没有上传过文件，不提上传。
    assert.equal(answer.error, reasons[code] + '。未获得可靠答复，本轮结果未确认。工具已执行，请勿重复发送或执行工具。' +
      '网页若已断开，请在本机另开一个空白 Gemini 临时对话恢复连接，先核对上次结果再继续。');
    assert.deepEqual(codes.at(-1), ['error', code]);
    assert.equal(record.events.find(event => event.stage === 'error' && event.source === 'page').text, '问题文字或分段不符');
    await app.tab.getByText(/问题文字或分段不符 · 本轮结果未确认，未自动重发 · 工具已执行，请勿重复执行 · 恢复连接请另开一个空白临时对话$/).waitFor();
    await app.tab.waitForTimeout(1000);
    assert.equal((await app.sent()).length, 2);
  });

  // 前轮题文出问题时，提示原文不变，诊断码照样带到 error 事件。
  const failure = record => record.events.filter(event => event.stage === 'error' && event.source === 'page').map(event => [event.text, event.code]);
  for (const [name, options, code] of [
    ['中间换了一段', { fold: '改中段' }, 'question_mismatch'],
    ['只剩开头，前轮的 start 里没有题文', { fold: '截断', asked: null }, 'question_collapsed_unverified'],
  ]) {
    scenario('前轮题文 · 生成期间 · ' + name, async () => {
      const { answer, record, app } = await run({ ...options, past: true });
      assert.ok(answer.error.startsWith(reasons[code] + '。'), answer.error);
      assert.match(answer.error, /工具已执行/);
      assert.deepEqual(failure(record), [['前轮问答已变化', code]]);
      await app.tab.getByText(/前轮问答已变化 · 本轮结果未确认/).waitFor();
    });
    scenario('前轮题文 · 完成回执后 · ' + name, async () => {
      const app = await open({ ...options, past: true });
      await app.tab.evaluate(() => { window.hold = ({ data }) => { if (data?.includes('"message_completed"')) window.change(); }; });
      assert.deepEqual(await app.ask(question, () => '完成'), { content: '完成' });
      await app.tab.getByText(/完成回执后页面核验失败/).waitFor();
      assert.deepEqual(failure(app.records()[0]), [['完成回执后页面核验失败', code]]);
    });
    scenario('前轮题文 · 续轮发送前 · ' + name, async () => {
      const app = await open({ ...options, past: true });
      assert.deepEqual(await app.ask(question, () => '完成'), { content: '完成' });
      await app.tab.evaluate(() => window.change());
      assert.ok((await app.ask('追问', assert.fail)).error);
      assert.deepEqual(failure(app.records()[1]), [['临时对话已切换', code]]);
      assert.equal((await app.sent()).length, 1);
    });
  }
  // 停止另有原因时不带题文码，哪怕前轮题文确实变了，途中也核验到过。
  scenario('前轮题文 · 粘贴时被改，但停在网页未接收附件 · 不带诊断码', async () => {
    const app = await open({ fold: '改中段', past: true });
    assert.deepEqual(await app.ask(question, () => '完成'), { content: '完成' });
    await app.tab.evaluate(() => document.querySelector('[contenteditable]').addEventListener('paste', () => {
      window.change();
      // 编辑区有变动，脚本的观察器随即再核验一次页面。
      document.querySelector('form').append(document.createElement('span'));
    }));
    assert.ok((await app.ask('长'.repeat(33_000), assert.fail)).error);
    assert.deepEqual(failure(app.records()[1]), [['网页未接收附件', undefined]]);
    assert.equal((await app.sent()).length, 1);
  });
  for (const past of [true, false]) scenario((past ? '前轮' : '本轮') + '题文 · 生成期间被改，同时换了地址 · 不带诊断码', async () => {
    const { answer, record } = await run({ fold: '改中段', past, leave: true });
    assert.match(answer.error, /^账号或会话变了.*工具已执行/);
    assert.deepEqual(failure(record), [[past ? '前轮问答已变化' : '问题文字或分段不符', undefined]]);
  });
  // 首轮由 /app 换成 /app/<id> 是网页的正常更新，同一时刻的题文冲突不能丢码。
  for (const [name, options, code] of [
    ['中间换了一段', { fold: '改中段' }, 'question_mismatch'],
    ['只剩开头，start 里没有题文', { fold: '截断', asked: null }, 'question_collapsed_unverified'],
    ['刚渲染出来就换了一段', { fold: '改中段', late: true }, 'question_mismatch'],
  ]) scenario('首轮题文 · 换成 /app/<id> 的同时 · ' + name, async () => {
    const app = await open({ ...options, past: true, at: 1, leave: true });
    const { error } = await app.ask(question, () => '完成');
    assert.ok(error.startsWith(reasons[code] + '。'), error);
    assert.deepEqual(failure(app.records()[0]), [['问题文字或分段不符', code]]);
    assert.equal((await app.sent()).length, 1);
  });
  // 题文一出现就停在整行，既没核实过也没有证据，一直等到停滞。
  scenario('停滞 · 折叠后停在整行，从未核实过题文 · 说无法核实', async () => {
    const app = await open({ fold: '整行截断', asked: null, past: true, at: 1, late: true });
    const turn = app.ask(question.replaceAll('\n', '\n行\n'), () => '完成');
    await app.tab.waitForSelector('[data-turn-status="settled"]');
    await app.tab.evaluate(() => { const now = Date.now; Date.now = () => now() + 121_000; });
    const { error } = await turn;
    assert.ok(error.startsWith(reasons.question_collapsed_unverified + '。'), error);
    assert.deepEqual(failure(app.records()[0]), [['未检测到本轮回复进展', 'question_collapsed_unverified']]);
  });
  scenario('前轮题文 · 被改的同时离开临时页 · 不带诊断码', async () => {
    const app = await open({ fold: '改中段', past: true });
    await app.tab.evaluate(() => { window.hold = ({ data }) => {
      if (!data?.includes('"message_completed"')) return;
      window.change();
      document.querySelector('[aria-label="关闭临时对话"]').ariaLabel = '开启临时对话';
    }; });
    assert.deepEqual(await app.ask(question, () => '完成'), { content: '完成' });
    await app.tab.getByText(/完成回执后页面核验失败/).waitFor();
    assert.deepEqual(failure(app.records()[0]), [['完成回执后页面核验失败', undefined]]);
  });
  await Promise.all(scenarios);
});

// 现场离线复现（同文替换节点、缩短可见文本）改走现在的核验函数。
test('Chromium · 单独运行核验函数：同文重挂继续，缩短的文字要有证据', chromium, async t => {
  const browser = await createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE).chromium.launch({ executablePath: process.env.CHROMIUM_SHELL });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const code = source.slice(source.indexOf("  const account = () =>"), source.indexOf('  let session;\n'));
  const results = await page.evaluate(code => {
    const { questionState } = Function(code + '; return { questionState };')();
    const question = '首行\n\n' + '第三行文字'.repeat(20) + '\n末行';
    const run = (change, asked) => {
      document.body.innerHTML = '<div data-testid="user-prompt-bubble"><div data-testid="user-prompt-content"></div></div>';
      const body = document.body.firstChild.firstChild;
      body.append(...question.split('\n').map(line => Object.assign(document.createElement('p'), { dir: 'ltr', textContent: line || '\u00a0' })));
      const pair = { question, asked };
      const first = questionState(body, pair);
      pair.questionReady = true;
      change(body);
      return [first, questionState(body, pair) ?? 'mismatch'];
    };
    const remount = body => body.replaceChildren(...[...body.children].map(p => p.cloneNode(true)));
    const shorten = body => { body.lastChild.remove(); body.lastChild.textContent = body.lastChild.textContent.slice(0, 9); };
    return { unchanged: run(() => {}, false), remount: run(remount, false), shorten: run(shorten, false), waiting: run(shorten), proven: run(shorten, true),
      altered: run(body => { body.firstChild.textContent = '改过'; }, true), emptied: run(body => { body.replaceChildren(); }, true) };
  }, code);
  assert.deepEqual(results, { unchanged: ['ready', 'ready'], remount: ['ready', 'ready'], shorten: ['ready', 'folded'], waiting: ['ready', 'pending'],
    proven: ['ready', 'ready'], altered: ['ready', 'mismatch'], emptied: ['ready', 'waiting'] });
});

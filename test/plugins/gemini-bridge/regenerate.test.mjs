import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launch, order } from './app-fixture.mjs';
import { rework, round, start, uplink } from './graphql-fixture.mjs';
import { candidate, failed, frame, payload, prefix } from './stream-fixture.mjs';

const failureText = 'I encountered an error doing what you asked. Could you try again?';

// 合成新版 Gemini 临时页。每次生成（首次、重写、重新生成）都向测试要一份回答，再按它的 state 和 retry 渲染。
function gemini(options) {
  const state = window.fixture = { sent: [], clicks: 0 };
  const main = document.querySelector('main');
  const make = (tag, attributes = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    node.append(...children);
    return node;
  };
  let turns = 0;
  const answerBody = (...children) => make('div', { 'data-model-response-turn-id': 't' + ++turns }, ...children);
  document.querySelector('#new').onclick = () => main.replaceChildren();
  // 上传：粘贴文件后放出附件卡片，并向 Google 的上传域名发一次请求。
  const upload = () => fetch('https://content-push.googleapis.com/upload/', { method: 'POST', body: '合成文件' });
  const editor = document.querySelector('[contenteditable]');
  editor.addEventListener('paste', event => {
    const [file] = event.clipboardData.files;
    event.preventDefault();
    upload();
    const tile = make('div', { 'data-test-id': 'attachment-tile' }, make('button', { type: 'button', 'aria-label': '移除“' + file.name + '”' }, '×'),
      make('div', {}, make('span', {}, 'TXT')));
    document.querySelector('form').prepend(make('ul', {}, make('li', {}, tile)));
  });

  // 新传输：点击前先打开通道的下行，发送时在同一通道 POST start，收完后换一条通道。
  const call = (method, sid, body) => new Promise(resolve => {
    const xhr = new XMLHttpRequest();
    xhr.onloadend = resolve;
    xhr.open(method, window.channel + sid);
    xhr.send(body);
  });
  let sid = 0, downlink;
  const connect = () => { downlink = call('GET', ++sid); };
  async function overChannel(body) {
    call('POST', sid, body);
    await downlink;
    connect();
  }
  if (options?.graphql) connect();

  async function generate(exchange, text, reply, versions) {
    const stop = make('button', { type: 'button', 'aria-label': '停止生成' }, '停');
    let stopped = false;
    stop.onclick = () => { stopped = state.stopped = true; stop.remove(); };
    document.querySelector('form').append(stop);
    const answer = await window.model(text);
    if (answer.reupload) await upload();
    if (options?.graphql) await overChannel(answer.uplink.replace('KEY', answer.key));
    else await Promise.all(Array.from({ length: answer.requests ?? 1 }, () =>
      fetch(window.endpoint, { method: 'POST', body: answer.key }).then(response => response.text()).catch(() => {})));
    if (stopped) return;
    // 停止按钮可以留到失败界面出现之后，由测试代替本人去点。
    if (!answer.lingering) stop.remove();
    reply.setAttribute('data-turn-status', answer.state === 'failed' ? 'failed' : 'settled');
    const body = [...reply.querySelectorAll('[data-model-response-turn-id]')].at(-1);
    body.replaceChildren(make('p', {}, answer.shown));
    reply.querySelector('[role="toolbar"]')?.remove();
    reply.querySelector('.versions')?.remove();
    const bar = make('div', { role: 'toolbar', 'aria-label': '回答操作', 'data-testid': 'chat-response-action-bar' });
    for (const name of answer.buttons ?? ['重新生成']) {
      const button = make('button', { type: 'button', 'aria-label': name, 'data-test-id': 'regenerate-button' });
      button.onclick = () => {
        state.clicks++;
        if (!state.dead) regenerate(exchange, text, reply, answer.retry, versions + 1);
      };
      bar.append(button);
    }
    reply.append(bar);
    if (versions > 1) reply.append(make('div', { class: 'versions' }, make('button', { 'aria-label': '上一版' }, '‹'),
      make('span', {}, versions + ' / ' + versions), make('button', { 'aria-label': '下一版' }, '›')));
  }

  // retry 是网页安置新一版回答的方式：原节点清空重写、换掉节点、藏起旧版节点，或只藏起旧版正文。
  async function regenerate(exchange, text, reply, retry = '原节点', versions) {
    let next = reply;
    if (retry === '原节点') reply.querySelector('[data-model-response-turn-id]').replaceWith(answerBody());
    // 旧的失败界面先留着，等响应收完才换。
    if (retry === '迟换') return generate(exchange, text, reply, versions);
    if (retry === '藏正文') {
      const old = reply.querySelector('[data-model-response-turn-id]');
      old.hidden = true;
      old.after(answerBody());
    }
    if (retry === '换节点' || retry === '藏旧版') {
      next = make('section', { 'aria-label': 'Gemini', 'data-test-id': 'model-response' }, answerBody());
      if (retry === '换节点') {
        // 旧回答先撤掉，过一会儿才挂新的。
        reply.remove();
        await new Promise(resolve => setTimeout(resolve, 250));
        exchange.append(next);
      } else {
        reply.hidden = true;
        reply.after(next);
      }
    }
    next.querySelector('[role="toolbar"]')?.remove();
    next.setAttribute('data-turn-status', 'generating');
    return generate(exchange, text, next, versions);
  }

  document.querySelector('#send').onclick = () => {
    const text = editor.innerText;
    editor.replaceChildren();
    document.querySelector('form ul')?.remove();
    state.sent.push(text);
    const lines = text.split('\n').map(line => make('p', { dir: 'ltr', style: 'white-space:pre-wrap' }, line || make('br')));
    const query = make('section', { 'aria-label': '你', 'data-test-id': 'user-query' },
      make('div', { 'data-testid': 'user-prompt-bubble' }, make('div', { 'data-testid': 'user-prompt-content' }, ...lines)));
    const reply = make('section', { 'aria-label': 'Gemini', 'data-test-id': 'model-response', 'data-turn-status': 'generating' }, answerBody());
    main.querySelector('[data-testid="latest-turn-exchange"]')?.removeAttribute('data-testid');
    const article = main.querySelector('article') ?? main.appendChild(make('article'));
    const exchange = article.appendChild(make('div', { 'data-testid': 'latest-turn-exchange', id: 'x' + state.sent.length }, query, reply));
    generate(exchange, text, reply, 1);
  };
}

// 测试给出的回答：字符串是正常正文；对象里 code 是流内错误码（可以依次多个），tail 是接在后面的帧，
// stream 为 false 表示请求没有得到响应，state 为 partial 表示响应收完却没有完成标记。
function respond(answer, n) {
  const { text = '', code, tail = '', stream = true, rich, state, shown, ...view } = typeof answer === 'string' ? { text: answer } : answer;
  const item = candidate('rc_' + n, text, { done: true, ...(rich && { card: '卡片' }) });
  return {
    body: stream ? prefix + (code ? [code].flat().map(item => frame(failed(item))).join('') + tail : state ? frame(payload([candidate('rc_' + n, '半截')], ['c_1', 'r_' + n]))
      : frame(payload([item], ['c_1', 'r_' + n]))) : undefined,
    view: { state, shown: shown ?? (state === 'failed' ? '出了点问题' : text), ...view },
  };
}
const broken = fields => () => ({ state: 'failed', ...fields });
const regenerations = record => record.events.filter(event => event.stage === 'regenerate');

test('Chromium · Google 端报错时只点一次网页自带的重新生成，其余情形零点击并说明原因', {
  skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL, concurrency: true,
}, async t => {
  const open = await launch(t, gemini, respond);
  const clicks = app => app.tab.evaluate(() => window.fixture.clicks);
  const scenarios = [];
  const scenario = (name, run) => scenarios.push(t.test(name, { timeout: 50_000 }, run));

  const recoverable = {
    网页持续标错: [{}, 'status', undefined],
    独立英文错误: [{ state: 'notice', shown: failureText }, 'notice', undefined],
    错误码1013: [{ code: 1013, state: undefined, shown: '出了点问题，请重试' }, 'temporary', 1013],
    标错且带1013: [{ code: 1013 }, /status|temporary/, 1013],
  };
  for (const [name, [fields, basis, code]] of Object.entries(recoverable)) for (const retry of ['原节点', '换节点', '藏旧版', '藏正文', '迟换'])
    scenario(name + ' · ' + retry + ' · 点一次后正常交付，同页续轮不被误拒', async () => {
      const app = await open();
      assert.deepEqual(await app.ask('原题', broken({ ...fields, retry }), () => '新回答'), { content: '新回答' });
      assert.deepEqual(await app.ask('追问', () => '再答'), { content: '再答' });
      assert.equal(await clicks(app), 1);
      assert.equal((await app.sent()).length, 2);
      assert.deepEqual(app.pi.messages.map(message => message.content), ['原题', '新回答', '追问', '再答']);

      const [record, next] = app.records();
      assert.deepEqual(regenerations(record).map(event => event.step), ['click', 'clicked']);
      const [decision, clicked] = regenerations(record);
      assert.match(decision.basis, basis instanceof RegExp ? basis : new RegExp(basis));
      assert.equal(decision.errorCode, code);
      assert.deepEqual(decision.buttons, [{ label: '重新生成', testId: 'regenerate-button', enabled: true, matched: true, within: 'div' }]);
      assert.equal(decision.dom.nodes.at(-1).role, 'answer');
      assert.ok(clicked.dom);
      const complete = record.events.find(event => event.stage === 'complete');
      assert.equal(complete.uploads, 0);
      assert.deepEqual([record.outcome.result, record.delivery.source, record.networkResponse.body.text], ['completed', 'network', '新回答']);
      assert.deepEqual([next.outcome.result, regenerations(next)], ['completed', []]);
    });

  scenario('重新生成的回答改用 DOM 时，版本切换条「2 / 2」不进入正文', async () => {
    for (const retry of ['原节点', '藏旧版']) {
      const app = await open();
      assert.deepEqual(await app.ask('原题', broken({ retry }), () => ({ text: '网页写法', rich: true })), { content: '网页写法' });
      assert.equal(app.records()[0].delivery.source, 'dom');
      assert.deepEqual(await app.ask('追问', () => '再答'), { content: '再答' });
    }
  });

  for (const [name, second, message] of [
    ['再次标错', broken(), /网页持续标记回答失败.*已自动重新生成一次，仍然失败/],
    ['再次英文错误', broken({ state: 'notice', shown: failureText }), /只返回英文错误提示.*已自动重新生成一次，仍然失败/],
    ['再次1013', broken({ code: 1013 }), /Gemini 报告临时故障.*已自动重新生成一次，仍然失败/],
    ['随后额度用完', broken({ code: 1037 }), /Gemini 网页额度已用完.*已自动重新生成一次，仍然失败/],
  ]) for (const retry of ['原节点', '换节点', '迟换']) scenario('重新生成后' + name + ' · ' + retry + ' · 停下，不点第二次', async () => {
    const app = await open();
    const { error } = await app.ask('原题', broken({ retry }), second);
    assert.match(error, message);
    await app.tab.waitForTimeout(1500);
    assert.deepEqual([await clicks(app), (await app.sent()).length], [1, 1]);
    const [record] = app.records();
    assert.deepEqual(regenerations(record).map(event => [event.step, event.blocked]), [['click', undefined], ['clicked', undefined], ['stop', 'repeated']]);
    assert.deepEqual([record.outcome.result, record.outcome.message], ['failed', error]);
  });

  scenario('点了没有反应时按结果未确认停下，不点第二次', async () => {
    const app = await open();
    await app.tab.evaluate(() => { window.fixture.dead = true; });
    const { error } = await app.ask('原题', broken());
    assert.match(error, /已点击一次重新生成，但无法确认结果，没有再次点击.*结果未确认/);
    assert.equal(await clicks(app), 1);
  });

  // 点击前的回答标错但已有正文。点击后网页仍显示它，或换了节点再显示它，都不能当作新回答。
  for (const [name, second] of [
    ['请求没有响应', { stream: false }],
    ['响应没有完成标记', { state: 'partial' }],
    ['响应完整但含富内容', { text: '新回答', rich: true }],
  ]) for (const retry of ['迟换', '换节点']) scenario('重新生成后' + name + '，网页仍是旧版正文 · ' + retry + ' · 不交付，按结果未确认停下', async () => {
    const app = await open();
    const { error, content } = await app.ask('原题', broken({ shown: '旧版正文', retry }), () => ({ ...second, shown: '旧版正文' }));
    assert.equal(content, undefined);
    assert.match(error, /已点击一次重新生成，但无法确认结果，没有再次点击.*结果未确认/);
    assert.doesNotMatch(app.pi.streams.join(''), /旧版正文/);
    assert.deepEqual([await clicks(app), (await app.sent()).length, app.records()[0].outcome.result], [1, 1, 'failed']);
  });

  scenario('新回答与旧版逐字相同时，凭完整的网络原文交付，续轮照常', async () => {
    const app = await open();
    assert.deepEqual(await app.ask('原题', broken({ shown: '同样的话' }), () => '同样的话'), { content: '同样的话' });
    assert.deepEqual(await app.ask('追问', () => '再答'), { content: '再答' });
    assert.equal(await clicks(app), 1);
  });

  // 每一项都有一个能点的按钮（除非场景就是缺按钮），所以零点击只能来自判定。
  const stopped = {
    额度用完: [broken({ code: 1037 }), /Gemini 网页额度已用完.*重新生成解决不了/, 'code'],
    IP受限: [broken({ code: 1060 }), /临时限制了当前 IP/, 'code'],
    协议过时: [broken({ code: 1052 }), /网页协议已过时/, 'code'],
    历史不一致: [broken({ code: 1050 }), /模型与对话历史不一致/, 'code'],
    额度用完后又报临时故障: [broken({ code: [1037, 1013] }), /Gemini 网页额度已用完.*重新生成解决不了/, 'code'],
    只有先后两个错误码: [() => ({ code: [1037, 1013], shown: '今天到此为止' }), /Gemini 网页额度已用完/, 'code'],
    额度用完后协议变形: [broken({ code: 1037, tail: frame('变形') }), /Gemini 网页额度已用完.*重新生成解决不了/, 'code'],
    额度用完后协议变形而网页正文正常: [() => ({ code: 1037, tail: frame('变形'), shown: '看上去正常的正文' }), /Gemini 网页额度已用完.*重新生成解决不了/, 'code'],
    只有额度错误码: [() => ({ code: 1037, shown: '今天到此为止' }), /Gemini 网页额度已用完/, 'code'],
    请求没有响应: [broken({ stream: false }), /网页持续标记回答失败.*无法从网络确认本轮消息已送达/, 'undelivered'],
    两个生成请求: [broken({ requests: 2 }), /网络响应无法唯一对应本轮/, 'ambiguous'],
    两个按钮: [broken({ buttons: ['重新生成', '重试'] }), /重新生成按钮不止一个/, 'multiple'],
    没有按钮: [broken({ buttons: ['复制'] }), /没有找到可用的重新生成按钮/, 'missing'],
    换档: [broken(), /网页模型档位已改变/, 'model', () => { document.querySelector('[aria-label^="已选模型"]').ariaLabel = '已选模型：Carbon 高'; }],
    同意页: [broken(), /弹窗、登录或同意提示/, 'attention', () => { document.body.append(Object.assign(document.createElement('div'), { role: 'dialog', textContent: '请同意条款' })); }],
  };
  for (const [name, [answer, message, blocked, act]] of Object.entries(stopped)) scenario('不恢复 · ' + name, async () => {
    const app = await open();
    // 换档和弹窗发生在发送之后、失败出现之前。
    const { error } = await app.ask('原题', async () => {
      if (act) await app.tab.evaluate(act);
      return answer();
    });
    assert.match(error, message);
    assert.doesNotMatch(error, /工具已执行/);
    await app.tab.waitForTimeout(500);
    assert.deepEqual([await clicks(app), (await app.sent()).length], [0, 1]);
    const [stop, ...rest] = regenerations(app.records()[0]);
    assert.deepEqual([stop.step, stop.blocked, rest.length], ['stop', blocked, 0]);
    assert.ok(!app.records()[0].events.some(event => event.stage === 'completed'));
    if (name === '没有按钮') assert.deepEqual(stop.buttons.map(button => [button.label, button.matched]), [['复制', false]]);
  });

  scenario('不恢复 · 别的会话的响应带着额度错误码，按归属不明处理，不说额度用完', async () => {
    const app = await open();
    assert.deepEqual(await app.ask('原题', () => '首答'), { content: '首答' });
    const { error } = await app.ask('追问', broken({ code: 1037, tail: frame(payload([], ['c_other', 'r_other'])) }));
    assert.match(error, /网页持续标记回答失败.*网络响应无法唯一对应本轮/);
    assert.doesNotMatch(error, /额度/);
    assert.equal(await clicks(app), 0);
    const [stop] = regenerations(app.records()[1]);
    assert.deepEqual([stop.basis, stop.errorCode, stop.blocked], ['status', undefined, 'ambiguous']);
  });

  // 标错之后、满 1.5 秒之前发生的变化。网页给出回答前先停住 Date.now，窗口就一直开着，机器再慢也不会错过；定时器照常运行。
  const frozen = (app, answer) => async () => {
    await app.tab.evaluate(() => {
      const now = Date.now, timer = window.setTimeout;
      window.clock = now();
      Date.now = () => window.clock;
      // 脚本每核对完一遍网页就等 150 毫秒，一遍之内不会让出，所以这时失败必已读到。
      window.setTimeout = (fn, ms) => {
        if (ms === 150 && document.querySelector('[data-turn-status="failed"]')) window.sawFailure = true;
        return timer(fn, ms);
      };
      window.thaw = () => { Date.now = now; window.setTimeout = timer; };
    });
    return answer();
  };
  const failing = async app => {
    await app.tab.evaluate(() => { window.sawFailure = false; });
    await app.tab.waitForFunction(() => window.sawFailure);
  };
  const thaw = app => app.tab.evaluate(() => window.thaw());
  for (const [name, message, act] of [
    ['换页', /账号或会话变了/, app => app.tab.evaluate(() => history.pushState(null, '', '/app/other'))],
    ['换账号', /账号或会话变了/, app => app.tab.evaluate(() => {
      document.querySelector('[data-test-id="google-account-button"]').ariaLabel = 'Google Account: Other (other@example.test)'; })],
    ['手动编辑', /用户自己操作/, async app => { await app.tab.locator('[contenteditable]').click(); await app.tab.keyboard.type('x'); }],
  ]) scenario('不恢复 · 标错后' + name, async () => {
    const app = await open();
    const turn = app.ask('原题', frozen(app, broken()));
    await failing(app);
    await act(app);
    await thaw(app);
    const { error } = await turn;
    assert.match(error, message);
    assert.match(error, /结果未确认/);
    assert.deepEqual([await clicks(app), (await app.sent()).length], [0, 1]);
  });

  // 工具结果发出后、回答还没来时中断。每种原因各说各的，都说明工具已执行和怎么恢复。
  const away = () => { document.querySelector('[aria-label="关闭临时对话"]').ariaLabel = '开启临时对话'; };
  const leave = () => history.pushState(null, '', '/app/other');
  const guide = /工具已执行，请勿重复发送或执行工具。网页若已断开，请在本机另开一个空白 Gemini 临时对话恢复连接，先核对上次结果再继续。/;
  const interrupted = async (act, { size = 0, prepare } = {}) => {
    const app = await open({ result: '结果'.repeat(size) });
    await prepare?.(app);
    const { error } = await app.ask('原题', id => order(id), async () => {
      await act(app);
      return '迟到的回答';
    });
    assert.match(error, guide);
    assert.deepEqual([app.pi.executed.length, (await app.sent()).length], [1, 2]);
    await app.tab.getByText(/ · 恢复连接请另开一个空白临时对话$/).waitFor();
    return error;
  };
  const cut = app => app.tab.getByRole('button', { name: /Bridge active/ }).click();
  for (const [name, message, act] of [
    ['换了账号', /^账号或会话变了/, app => app.tab.evaluate(() => {
      document.querySelector('[data-test-id="google-account-button"]').ariaLabel = 'Google Account: Other (other@example.test)'; })],
    ['离开临时页', /^账号或会话变了/, app => app.tab.evaluate(away)],
    ['换了会话地址', /^账号或会话变了/, app => app.tab.evaluate(leave)],
    ['本人点断开', /^用户自己操作了网页/, cut],
    ['本人点停止后网页对不上', /^用户自己操作了网页/, async app => {
      await app.tab.getByRole('button', { name: '停止生成' }).click();
      await app.tab.evaluate(leave);
    }],
    ['回答节点没了', /^网页现状和本轮对不上，没能确认具体原因/, app => app.tab.evaluate(() => {
      document.querySelector('[data-testid="latest-turn-exchange"] [data-test-id="model-response"]').remove(); })],
  ]) scenario('中断原因 · ' + name, async () => {
    const error = await interrupted(act);
    assert.match(error, message);
    assert.doesNotMatch(error, /上传/);
  });
  scenario('中断原因 · 结果走了附件时才提上传', async () => {
    assert.match(await interrupted(cut, { size: 20_000 }), /^用户自己操作了网页.*长文本文件可能已上传给 Google，请勿手动发送残留内容。$/);
  });
  // 改写脚本回报里的原因，代替别的版本的脚本；删掉则和不认识新原因的旧网关一样。
  for (const [name, blocked, message] of [
    ['旧脚本只会说 page', 'page', /^网页现状和本轮对不上，没能确认具体原因/],
    ['脚本带来不认识的原因', 'future', /^网页现状和本轮对不上，没能确认具体原因/],
    ['网关没采用原因', undefined, /^网页桥生成失败。未获得可靠答复/],
  ]) scenario('中断原因 · 新旧混用 · ' + name, async () => {
    const error = await interrupted(app => app.tab.evaluate(leave), { prepare: app => app.tab.evaluate(blocked => {
      window.hold = request => {
        const body = request.data && JSON.parse(request.data);
        if (body?.blocked) request.data = JSON.stringify({ ...body, blocked });
      };
    }, blocked) });
    assert.match(error, message);
    assert.doesNotMatch(error, /future|账号或会话/);
  });
  scenario('中断原因 · 已点过重新生成后离开临时页，仍说会话变了', async () => {
    const app = await open();
    const { error } = await app.ask('原题', broken(), async () => {
      await app.tab.evaluate(away);
      return '迟到的回答';
    });
    assert.match(error, /^账号或会话变了/);
    assert.equal(await clicks(app), 1);
  });

  // 失败界面和重试按钮都还在，零点击只能来自对本人操作的识别。
  for (const [name, asking] of [['1.5 秒判定窗口内', false], ['点击前向网关确认期间', true]])
    scenario('不恢复 · ' + name + '本人点了停止', async () => {
      const app = await open();
      if (asking) await app.tab.evaluate(() => {
        window.hold = request => request.data?.includes('"message_stream"') && new Promise(resolve => { window.confirm = resolve; });
      });
      const turn = app.ask('原题', asking ? broken() : frozen(app, broken({ lingering: true })));
      if (asking) {
        await app.tab.waitForFunction(() => window.confirm.name === '');
        // 停止按钮在确认期间出现，本人点掉。
        await app.tab.evaluate(() => {
          const stop = Object.assign(document.createElement('button'), { type: 'button', ariaLabel: '停止生成', textContent: '停' });
          stop.onclick = () => stop.remove();
          document.querySelector('form').append(stop);
        });
      } else await failing(app);
      await app.tab.getByRole('button', { name: '停止生成' }).click();
      if (asking) await app.tab.evaluate(() => window.confirm());
      else await thaw(app);
      const { error } = await turn;
      assert.match(error, /网页持续标记回答失败.*检测到本人操作了停止或重试按钮，没有自动点击/);
      assert.equal(await app.tab.getByRole('button', { name: '重新生成' }).count(), 1);
      await app.tab.waitForTimeout(500);
      assert.equal(await clicks(app), 0);
      assert.deepEqual(regenerations(app.records()[0]).map(event => [event.step, event.blocked]), [['stop', 'user']]);
    });

  scenario('不恢复 · 本人已点过重试，脚本不再点', async () => {
    const app = await open();
    await app.tab.evaluate(() => { window.fixture.dead = true; });
    const turn = app.ask('原题', frozen(app, broken()));
    await failing(app);
    await app.tab.getByRole('button', { name: '重新生成' }).click();
    await thaw(app);
    assert.match((await turn).error, /检测到本人操作了停止或重试按钮/);
    assert.equal(await clicks(app), 1);
  });

  for (const fetched of [true, false]) scenario('不恢复 · 标错后取消，' + (fetched ? '停止指令已送达' : '停止指令还没被网页取走'), async () => {
    const app = await open(), controller = new AbortController();
    app.replies.push(frozen(app, broken()));
    app.pi.messages.push({ role: 'user', content: '原题' });
    const aborted = assert.rejects(app.chat(controller.signal), { name: 'AbortError' });
    await failing(app);
    // 只让网关记下取消、不发指令时，只有点击前的确认能拦住。
    if (fetched) {
      controller.abort();
      while (!app.records()[0].events.some(event => event.stage === 'claim' && event.command === 'stop_response')) await app.tab.waitForTimeout(50);
    } else app.turns.command('stop_response', 1000);
    await thaw(app);
    await app.tab.waitForTimeout(3000);
    if (!fetched) controller.abort();
    await aborted;
    assert.equal(await clicks(app), 0);
    assert.deepEqual(regenerations(app.records()[0]), []);
  });

  scenario('不恢复 · 已交付正文后网页才标错', async () => {
    const app = await open();
    assert.deepEqual(await app.ask('原题', () => '已交付'), { content: '已交付' });
    await app.tab.evaluate(() => document.querySelector('[data-test-id="model-response"]').setAttribute('data-turn-status', 'failed'));
    await app.tab.waitForTimeout(3000);
    assert.equal(await clicks(app), 0);
    assert.equal(app.records()[0].outcome.result, 'completed');
  });

  scenario('短暂标错后自行恢复时不点', async () => {
    const app = await open();
    const turn = app.ask('原题', frozen(app, () => ({ text: '恢复后的回答', state: undefined })));
    const mark = (from, to) => app.tab.evaluate(([from, to]) =>
      document.querySelector('[data-turn-status="' + from + '"]').setAttribute('data-turn-status', to), [from, to]);
    await app.tab.waitForFunction(() => document.querySelector('[data-turn-status="settled"]'));
    await mark('settled', 'failed');
    await failing(app);
    await app.tab.evaluate(() => { window.clock += 900; });
    await failing(app);
    await mark('failed', 'settled');
    await thaw(app);
    assert.deepEqual(await turn, { content: '恢复后的回答' });
    assert.equal(await clicks(app), 0);
  });

  scenario('工具结果轮重新生成后工具仍只执行一次，再失败时提醒已执行', async () => {
    const app = await open();
    assert.deepEqual(await app.ask('原题', id => order(id), broken(), () => '完成'), { content: '完成' });
    assert.deepEqual([app.pi.executed.length, await clicks(app), (await app.sent()).length], [1, 1, 2]);
    const { error } = await app.ask('再来', id => order(id), broken(), broken());
    assert.match(error, /已自动重新生成一次，仍然失败。工具已执行，请勿重复执行/);
    assert.deepEqual([app.pi.executed.length, await clicks(app), (await app.sent()).length], [2, 2, 4]);
  });

  scenario('TXT 轮重新生成不经 Bridge 重传，黑匣子记下网页自己发出的上传次数', async () => {
    for (const reupload of [false, true]) {
      const app = await open();
      const pastes = () => app.tab.evaluate(() => window.pastes);
      await app.tab.evaluate(() => {
        window.pastes = 0;
        document.addEventListener('paste', () => { window.pastes++; }, true);
      });
      assert.deepEqual(await app.ask('长'.repeat(40_000), broken(), () => ({ text: '读完了', reupload })), { content: '读完了' });
      assert.deepEqual([await pastes(), await clicks(app), (await app.sent()).length], [1, 1, 1]);
      const [record] = app.records();
      assert.ok(record.events.find(event => event.stage === 'plan').attachmentBytes > 0);
      assert.equal(record.events.find(event => event.stage === 'complete').uploads, reupload ? 1 : 0);
      assert.equal(record.events.find(event => event.stage === 'send').uploads, undefined);
    }
  });

  scenario('重新生成和工具格式纠错各算各的，先后顺序不限，都用过后再失败就停', async () => {
    const app = await open();
    assert.deepEqual(await app.ask('先报错', broken(), id => order(id, ''), id => order(id), () => '完成'), { content: '完成' });
    assert.deepEqual([app.pi.executed.length, await clicks(app), (await app.sent()).length], [1, 1, 3]);
    assert.deepEqual(await app.ask('先写错', id => order(id, ''), broken(), id => order(id), () => '完成'), { content: '完成' });
    assert.deepEqual([app.pi.executed.length, await clicks(app), (await app.sent()).length], [2, 2, 6]);
    const { error } = await app.ask('都用过', broken(), id => order(id, ''), broken());
    assert.match(error, /已自动重新生成一次，仍然失败/);
    assert.deepEqual([app.pi.executed.length, await clicks(app), (await app.sent()).length], [2, 3, 8]);
  });
  await Promise.all(scenarios);
});

// 新传输的回答：以真实采样为底稿改出来，错误帧都是合成的，不是真实错误样本。
// fail 改动最后一个事件，此前的事件照旧，extra 是末尾另加的消息，http 是下行 GET 的状态码。
const sample = round(1);
function respondOverChannel(answer, n) {
  const { text = '', fail, extra = [], http, state, shown, ...view } = typeof answer === 'string' ? { text: answer } : answer;
  const body = rework(sample.response, (payload, i) => {
    const { generate } = payload.data;
    generate.requestId = 'REQ_' + n;
    for (const item of generate.turn.response.modelResponses ?? []) item.textResponse = { text };
    if (fail && i === 5) fail(payload, generate);
    return !fail || i < 6;
  }, [...extra, { complete: {} }]);
  return { body: http ? { http } : body,
    view: { state, shown: shown ?? (state === 'failed' ? '出了点问题' : text), uplink: uplink(start(sample.start, { persistedQueryId: 'KEY' })), ...view } };
}
const generated = (code, bardErrorCode) => (_, generate) => Object.assign(generate, { phase: 'FAILED', error: { code, bardErrorCode, message: '合成' } });
const refused = status => payload => { payload.errors = [{ message: '合成', extensions: { status } }]; };
const statusFrame = code => ({ __sm__: { status: [[{ error: { code } }]] } });
const unreadable = { event: { payloadJson: '{"data":{"unknownResult":{}}}' } };
const elsewhere = (subscriptionId, clientTurnId) => ({ subscriptionId, event: { payloadJson: JSON.stringify({ data: { generate: {
  clientTurnId, phase: 'FAILED', error: { code: 8, bardErrorCode: 1037 } } } }) } });

test('Chromium · 新传输的合成错误：确认临时故障才点一次重新生成，禁止码和未确认的直接停下', {
  skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL, concurrency: true,
}, async t => {
  const launched = await launch(t, gemini, respondOverChannel);
  const open = () => launched({ graphql: true });
  const clicks = app => app.tab.evaluate(() => window.fixture.clicks);
  const scenarios = [];
  const scenario = (name, run) => scenarios.push(t.test(name, { timeout: 50_000 }, run));

  for (const [name, fields, errors] of [
    ['生成层 UNAVAILABLE', { fail: generated(14) }, [{ layer: 'generate', codes: ['UNAVAILABLE'], bardErrorCodes: [] }]],
    ['生成层 Bard 1014', { fail: generated(undefined, 1014), retry: '换节点' }, [{ layer: 'generate', codes: [], bardErrorCodes: [1014] }]],
    ['GraphQL 层 UNAVAILABLE', { fail: refused('UNAVAILABLE'), retry: '迟换' }, [{ layer: 'graphql', codes: ['UNAVAILABLE'], bardErrorCodes: [] }]],
    ['通道状态 UNAVAILABLE', { fail() {}, extra: [statusFrame(14)] }, [{ layer: 'channel', codes: ['UNAVAILABLE'], bardErrorCodes: [] }]],
  ]) scenario('临时故障 · ' + name + ' · 点一次后正常交付，同页续轮照常', async () => {
    const app = await open();
    assert.deepEqual(await app.ask('原题', broken(fields), () => '新回答'), { content: '新回答' });
    assert.deepEqual(await app.ask('追问', () => '再答'), { content: '再答' });
    assert.deepEqual([await clicks(app), (await app.sent()).length], [1, 2]);
    const [record] = app.records();
    const [click, clicked, ...rest] = regenerations(record);
    assert.deepEqual([click.step, click.basis, click.errors, click.errorCode, clicked.step, rest], ['click', 'status', errors, undefined, 'clicked', []]);
    assert.deepEqual([record.outcome.result, record.delivery.source, record.networkResponse.body.text], ['completed', 'network', '新回答']);
  });

  scenario('重新生成后再次临时故障 · 停下，不点第二次', async () => {
    const app = await open();
    const { error } = await app.ask('原题', broken({ fail: generated(14) }), broken({ fail: generated(4) }));
    assert.match(error, /Gemini 报告临时故障.*已自动重新生成一次，仍然失败/);
    await app.tab.waitForTimeout(1500);
    assert.deepEqual([await clicks(app), (await app.sent()).length], [1, 1]);
    assert.deepEqual(regenerations(app.records()[0]).map(event => [event.step, event.blocked]), [['click', undefined], ['clicked', undefined], ['stop', 'repeated']]);
  });

  scenario('临时故障但网页没有标错 · 不点，用网页上的回答', async () => {
    const app = await open();
    assert.deepEqual(await app.ask('原题', () => ({ fail: generated(14), shown: '网页自己恢复了' })), { content: '网页自己恢复了' });
    assert.equal(await clicks(app), 0);
    assert.deepEqual(app.records()[0].delivery, { source: 'dom', reason: 'error_code', detail: 'generate_error' });
  });

  // 每一项的网页都有一个能点的按钮，零点击只能来自判定。
  const normal = fields => () => ({ shown: '看似正常的正文', ...fields });
  const hopeless = /重新生成解决不了/, unsure = /未确认的 Google 错误.*无法确认是临时故障，没有自动重新生成/;
  for (const [name, answer, message, blocked] of [
    ['思考额度 1037', broken({ fail: generated(8, 1037) }), /Gemini 思考额度已用完.*重新生成解决不了/, 'code'],
    ['模式不匹配 1050', broken({ fail: generated(3, 1050) }), /Gemini 报告模型模式不匹配/, 'code'],
    ['地区不可用 1060', broken({ fail: generated(9, 1060) }), /Gemini 在当前地区不可用/, 'code'],
    ['账号不可用 1061', broken({ fail: generated(7, 1061) }), /当前账号不符合使用条件/, 'code'],
    ['额度用完后又报临时故障', broken({ fail: generated(8, 1037), extra: [statusFrame(14)] }), hopeless, 'code'],
    ['额度用完而网页正文正常', normal({ fail: generated(8, 1037) }), /Gemini 思考额度已用完/, 'code'],
    ['未知码 1052', broken({ fail: generated(undefined, 1052) }), unsure, 'unconfirmed'],
    ['未知的字符串码 constructor', broken({ fail: generated(undefined, 'constructor') }), unsure, 'unconfirmed'],
    ['临时故障后又来一条读不懂的事件', broken({ fail: generated(14), extra: [unreadable] }), unsure, 'unconfirmed'],
    ['没有错误码，但有一条读不懂的事件', broken({ fail() {}, extra: [unreadable] }), /未确认的 Google 错误.*没有自动重新生成/, 'undelivered'],
    ['只有通用 INTERNAL', broken({ fail: generated(13, 1013) }), unsure, 'unconfirmed'],
    ['通道状态里码和名称矛盾', broken({ fail() {}, extra: [{ __sm__: { status: [[{ error: { code: 14, status: 'INTERNAL' } }]] } }] }), unsure, 'unconfirmed'],
    ['GraphQL 状态里码和名称矛盾', broken({ fail: refused({ code: 14, status: 'INTERNAL' }) }), unsure, 'unconfirmed'],
    ['GraphQL 状态报临时故障，旁边另有禁止码', broken({ fail(payload) {
      payload.errors = [{ message: '合成', extensions: { status: { code: 14, status: 'UNAVAILABLE' }, bardErrorCode: 1037 } }];
    } }), hopeless, 'code'],
    ['两层互相矛盾', broken({ fail: generated(14), extra: [statusFrame(13)] }), unsure, 'unconfirmed'],
    ['未知码而网页正文正常', normal({ fail: generated(13) }), unsure, 'unconfirmed'],
    ['别的订阅报额度，本轮没有错误码', broken({ fail() {}, extra: [elsewhere('T', sample.start.clientTurnId)] }), /网页持续标记回答失败.*无法确认是临时故障/, 'unconfirmed'],
    ['同一订阅里别的轮次报额度', broken({ fail() {}, extra: [elsewhere('S', '别的轮次')] }), /网页持续标记回答失败.*网络响应无法唯一对应本轮/, 'ambiguous'],
    ['下行 HTTP 503', broken({ http: 503 }), /网页持续标记回答失败.*无法从网络确认本轮消息已送达/, 'undelivered'],
  ]) scenario('不恢复 · ' + name, async () => {
    const app = await open();
    const { error } = await app.ask('原题', answer);
    assert.match(error, message);
    await app.tab.waitForTimeout(500);
    assert.deepEqual([await clicks(app), (await app.sent()).length], [0, 1]);
    const [record] = app.records();
    assert.deepEqual(regenerations(record).map(event => [event.step, event.blocked]), [['stop', blocked]]);
    assert.ok(!record.events.some(event => event.stage === 'completed'));
    if (name.includes('503')) assert.equal(record.networkResponse.body.http, 503);
  });

  scenario('别的订阅的错误不影响本轮，网络正文照常交付', async () => {
    const app = await open();
    assert.deepEqual(await app.ask('原题', () => ({ text: '本轮回答', extra: [elsewhere('T', sample.start.clientTurnId)] })), { content: '本轮回答' });
    assert.deepEqual([app.records()[0].delivery.source, await clicks(app)], ['network', 0]);
  });
  await Promise.all(scenarios);
});

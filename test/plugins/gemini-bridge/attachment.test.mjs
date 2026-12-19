import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runTurn, Turns, attachmentCode } from '../../../plugins/gemini-bridge/scripts/turn.mjs';
import { turnInput } from '../../../plugins/gemini-bridge/scripts/session.mjs';

const sample = '\ufeff  😀\r\n\r\n  [TOOLS]:\nhttps://example.test/?x=&y=2\t<test>\\\n';
const question = n => ({ role: 'user', content: sample.padEnd(n + 2, '长') });
const results = n => ['a', 'b'].map(id => ({ role: 'tool', tool_call_id: id, content: id + sample.repeat(n) }));
const cold = turnInput({
  messages: [{ role: 'developer', content: '  规则\n\n  原文' }, { role: 'user', content: '提问' }],
  tools: Array.from({ length: 50 }, (_, i) => ({ function: { name: 'tool_' + i, description: '长'.repeat(1400) } })),
});
async function plan(messages, options = {}) {
  let input;
  await runTurn(async value => {
    assert.equal(input, undefined);
    input = value;
    return '';
  }, { messages, ...options, abortState: {}, emitContent: assert.fail });
  const { promptText, attachment, files } = input;
  assert.deepEqual(files, []);
  assert.ok(promptText.length <= 32000 && promptText.trim());
  if (attachment) assert.ok(promptText.includes('coda-' + attachment.id + '.txt'));
  return input;
}

test('换行规范化后按 UTF-16 计入协议和角色，长历史保留参数及分隔符原文', async () => {
  for (const n of [31999, 32000, 32001]) {
    const msg = question(n);
    const expected = msg.content.replaceAll('\r\n', '\n');
    assert.equal(expected.length, n);
    const { promptText, attachment } = await plan([msg]);
    if (n <= 32000) {
      assert.equal(attachment, undefined);
      assert.equal(promptText, expected);
    } else assert.equal(attachment.content, '[USER]:\n' + expected);
  }
  const args = JSON.stringify({ value: sample });
  const history = [
    { role: 'developer', content: '  原文\r\n\r\n[USER]:\nabc' },
    { role: 'assistant', tool_calls: [{ id: 'a', function: { name: 'read', arguments: args } }] },
    { role: 'tool', tool_call_id: 'a', content: '值'.repeat(94058) },
    { role: 'user', content: '现在' },
  ];
  const { attachment, promptText } = await plan(history);
  assert.equal(attachment.content, '[DEVELOPER]:\n  原文\n\n[USER]:\nabc\n\n[ASSISTANT]:\n\n\n[TOOL_CALLS]:\n' +
    JSON.stringify([{ id: 'a', name: 'read', arguments: args }]) + '\n\n[TOOL_RESULT (a)]:\n' + history[2].content);
  assert.ok(promptText.endsWith('[USER]:\n现在'));
  const options = { schema: '工具' };
  const overhead = (await plan([question(100)], options)).promptText.length - 100;
  for (const size of [31999, 32000, 32001]) {
    const input = await plan([question(size - overhead)], options);
    assert.equal(!!input.attachment, size > 32000);
    assert.match(input.promptText, /pi_request/);
  }
  const group = results(500);
  const large = await plan(group, { hasTools: true });
  assert.match(large.promptText, /tool results.*\n\nAnswer.*pi_request/);
  assert.equal(large.attachment.content, group.map(m =>
    '[TOOL_RESULT (' + m.tool_call_id + ')]:\n' + m.content.replaceAll('\r\n', '\n')).join('\n\n'));
});

test('仅当前标签和待回执 start 按顺序领取本轮计划，拒绝重放、冒领、取消及晚到错误', async () => {
  const tab = { id: crypto.randomUUID(), href: 'https://gemini.google.com/app' };
  const input = await plan([question(32001)]);
  const turns = new Turns();
  const pending = new Map();
  const key = input.attachment.id;
  const post = (stage, patch = {}, page = tab) => {
    const body = { behaviour: 'text_plan', id: 2, tabId: tab.id, href: tab.href, plan: key, stage, ...patch };
    return turns.accept({ body }, { sendStatus: code => code, status: () => ({ json: data => data }) }, assert.fail, page, pending);
  };
  const failure = { behaviour: 'error', command: 'start_completion', code: attachmentCode };
  turns.command('start_completion', 2, tab);
  assert.equal(post('claim', failure), 409);
  turns.prepare(input, tab, text => text.length);
  assert.deepEqual(turns.take([{ command: 'prompt', text: '不能直接发', id: 1 }]), [{ command: 'text_plan', id: 1, plan: key }]);
  assert.equal(post('claim'), 409);
  let error;
  pending.set(2, { reject: e => { error = e; } });
  assert.equal(post('claim', {}, { ...tab }), 409);
  for (const patch of [{ id: 3 }, { plan: crypto.randomUUID() }, { stage: 'paste' }]) assert.equal(post('claim', patch), 409);
  assert.equal(post('claim', { content: '外来文件' }).content, input.attachment.content);
  assert.equal(post('claim'), 409);
  assert.equal(post('paste').content, undefined);
  input.abortState.aborted = true;
  assert.equal(post('write'), 409);
  assert.equal(post('write', failure), 409);
  turns.release();
  const next = await plan([question(32001)]);
  turns.prepare(next, tab, text => text.length);
  turns.command('start_completion', 3, tab);
  pending.set(3, pending.get(2));
  assert.equal(post('claim', failure), 409);
  assert.equal(post('claim', { ...failure, id: 3 }), 204);
  assert.equal(turns.errorFrame(error, true).code, 'tool_' + attachmentCode);
  assert.equal(post('claim', { ...failure, id: 3 }), 409);
  assert.equal(post('claim', { id: 3, plan: next.attachment.id }), 409);
});

// 真实 DOM、File 和 paste。拦截所有网络，只加快合成页内的轮询时钟。
function fixture({ inputs, fault, auto }) {
  const site = crypto.randomUUID(), epoch = crypto.randomUUID();
  let grant = '';
  if (auto) {
    window.GM_getValue = () => grant;
    window.GM_setValue = (_, value) => { grant = value; };
    window.GM_addValueChangeListener = () => {};
  }
  const state = window.state = { sent: [], files: [], errors: [], writes: 0, pastes: 0, created: 0, completed: 0 };
  const now = Date.now, timer = setTimeout;
  Date.now = () => now() * 10;
  window.setTimeout = (fn, ms) => timer(fn, ms / 10);
  window.File = class extends File { constructor(...args) { super(...args); state.created++; } };
  const editor = document.querySelector('[contenteditable]');
  const area = document.querySelector('form');
  const list = area.querySelector('ul');
  let pending = true, cancel = false, ready = true;
  const el = tag => document.createElement(tag);
  editor.addEventListener('paste', event => {
    state.pastes++;
    if (fault === '拒收') return;
    event.preventDefault();
    const dt = event.clipboardData;
    const file = dt.files[0];
    const input = inputs[state.completed];
    if (!event.composed || !event.bubbles || event.isTrusted || dt.items.length !== 1 ||
        file.type !== 'text/plain' || file.name !== 'coda-' + input.attachment.id + '.txt') state.bad = true;
    file.arrayBuffer().then(bytes => {
      const expected = new TextEncoder().encode(input.attachment.content);
      const actual = new Uint8Array(bytes);
      if (actual.length !== expected.length || !expected.every((b, i) => b === actual[i])) state.bad = true;
    });
    file.text().then(text => state.files.push(text));
    const li = el('li'), tile = el('div'), remove = el('button'), bar = el('div'), span = el('span');
    tile.dataset.testId = 'attachment-tile';
    remove.type = 'button';
    remove.ariaLabel = '移除“' + (fault === '错名' ? file.name + 'x' : file.name) + '”';
    bar.role = 'progressbar';
    bar.textContent = file.name;
    span.textContent = fault === '无标识' ? 'TXT…' : 'TXT';
    tile.append(remove, bar, span);
    li.append(tile);
    list.append(li);
    ready = false;
    if (fault === '多附件') list.append(li.cloneNode(true));
    if (fault === '取消') cancel = true;
    setTimeout(() => {
      bar.remove();
      if (fault === '失败') tile.append('上传失败');
      if (fault === '撤销') grant = '';
      if (fault === '换号') document.querySelector('header button').ariaLabel = 'Google Account: Test (other@example.test)';
      if (fault === '换页') history.pushState(null, '', '/app/other');
      if (fault === '换档') document.querySelector('#model').ariaLabel = '已选模型：Neon 高';
      if (fault === '草稿') editor.textContent = '保留';
      if (fault === '替换') tile.replaceWith(tile.cloneNode(true));
      ready = true;
    }, 900);
  });
  editor.addEventListener('input', () => {
    if (!ready) state.bad = true;
    state.writes++;
    if (fault === '写后替换') list.replaceChildren(list.firstChild.cloneNode(true));
    if (fault === '改写') editor.textContent += 'x';
  });
  document.getElementById('send').onclick = () => {
    if (!ready) state.bad = true;
    state.sent.push(editor.innerText);
    editor.replaceChildren();
    const query = el('user-query'), reply = el('model-response');
    reply.append('完成【END_RESPONSE】', el('message-actions'));
    document.body.append(query, reply);
    if (fault === '发后替换') list.replaceChildren(list.firstChild.cloneNode(true));
    else if (list.firstChild) setTimeout(() => query.append(list.firstChild), 300);
  };
  window.GM_xmlhttpRequest = ({ method, data, onload, onerror, url }) => {
    const json = value => onload({ status: 200, responseText: JSON.stringify(value) });
    const i = state.completed, id = 2 * i + 2;
    if (method === 'GET') {
      if (auto && url.endsWith('/health')) return json({ codaManaged: true, auto: { site, epoch }, connected: false, busy: false });
      if (auto && new URL(url).searchParams.get('claim') === '1') return json({ site, connected: true });
      if (cancel) { cancel = false; return json({ commands: [{ command: 'stop_response', id: id + 1 }] }); }
      if (!pending || i === inputs.length) return onload({ status: 204 });
      pending = false;
      const plan = inputs[i].attachment?.id;
      return json({ site, commands: [
        plan ? { command: 'text_plan', id: id - 1, plan } : { command: 'prompt', id: id - 1, text: inputs[i].promptText },
        { command: 'start_completion', id, plan, previousId: i ? id - 2 : undefined, returningTools: auto && i >= 2 },
      ] });
    }
    const frame = JSON.parse(data);
    if (frame.behaviour === 'text_plan') {
      if (fault === '断线' && frame.stage === 'write') return onerror();
      const { promptText, attachment } = inputs[i];
      return json({ id, plan: attachment.id, stage: frame.stage,
        ...(frame.stage === 'claim' && { text: promptText, content: attachment.content }) });
    }
    if (frame.behaviour === 'ack' && frame.id === id && fault === '丢回执') return onerror();
    if (frame.behaviour === 'error') state.errors.push(frame);
    if (frame.behaviour === 'message_completed') { state.completed++; pending = true; }
    if (frame.behaviour === 'disconnect') state.disconnected = true;
    onload({ status: 204 });
  };
}

for (const width of [1280, 352]) test('Chromium · ' + width + ' 像素长输入单文件投放、同页复用与停发', {
  skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL,
}, async t => {
  const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_SHELL });
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width, height: 740 } });
  const url = 'https://gemini.google.com/app';
  await page.route('**/*', route => route.request().url() === url ? route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<header><button data-test-id="google-account-button" aria-label="Google Account: Test (owner@example.test)">Test</button></header>
      <button aria-label="关闭临时对话"></button>
      <form><ul></ul><rich-textarea><div contenteditable="true" style="white-space:pre-wrap"><p><br></p></div></rich-textarea>
      <button type="button" id="model" aria-label="已选模型：Carbon 高"></button>
      <button type="button" id="send" aria-label="发送消息"></button></form>`,
  }) : route.abort());
  const run = async (plans, fault) => {
    const inputs = plans.map(({ promptText, attachment }) => ({ promptText, attachment }));
    await page.goto(url);
    const auto = fault === '撤销' || (!fault && plans.length === 4);
    await page.evaluate(fixture, { inputs, fault, auto });
    await page.addScriptTag({ path: fileURLToPath(new URL('../../../plugins/gemini-bridge/scripts/gemini-bridge.user.js', import.meta.url)) });
    await page.getByRole('button', { name: auto ? /为本账号开启自动连接/ : /连接 Coda/ }).click();
    await page.waitForFunction(n => window.state.completed === n || window.state.disconnected, inputs.length);
    const state = await page.evaluate(() => window.state);
    assert.ok(!state.bad, fault);
    assert.equal(state.created, state.pastes + Number(fault === '代理项'), fault);
    if (!fault) {
      assert.equal(state.completed, inputs.length, JSON.stringify(state.errors));
      assert.equal(state.writes, inputs.length);
      assert.deepEqual(state.sent, inputs.map(input => input.promptText));
      assert.deepEqual(state.files, inputs.flatMap(input => input.attachment ? [input.attachment.content] : []));
      assert.equal(state.pastes, state.files.length);
      return;
    }
    const sent = ['丢回执', '发后替换'].includes(fault);
    assert.equal(state.sent.length, Number(sent), fault);
    assert.equal(state.writes, Number(sent || ['写后替换', '改写'].includes(fault)), fault);
    assert.equal(state.created, 1, fault);
    assert.equal(state.completed, 0, fault);
    if (fault === '草稿') assert.equal(await page.locator('[contenteditable]').textContent(), '保留');
    if (sent) {
      assert.equal(state.errors[0]?.code, undefined);
      await page.getByText(/结果未确认.*可能已上传/).waitFor();
    } else if (!['换号', '取消', '撤销'].includes(fault)) {
      assert.equal(state.errors[0]?.code, attachmentCode, fault);
      assert.doesNotMatch(JSON.stringify(state.errors), /原文|coda-|长长/);
    }
  };
  const large = await plan(cold.messages, cold);
  await run([large, await plan([{ role: 'user', content: '追问' }], { hasTools: true }),
    await plan(results(1), { hasTools: true }), await plan(results(500), { hasTools: true })]);
  await run(await Promise.all([31999, 32000, 32001].map(n => plan([question(n)]))));
  for (const fault of ['拒收', '错名', '无标识', '失败', '多附件', '替换', '写后替换', '改写', '换号', '换页', '换档',
    '草稿', '断线', '撤销', '取消', '丢回执', '发后替换']) await run([large], fault);
  await run([await plan([{ role: 'user', content: '长'.repeat(32000) + '\ud800' }])], '代理项');
});

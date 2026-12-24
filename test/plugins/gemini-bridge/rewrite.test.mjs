import assert from 'node:assert/strict';
import { test } from 'node:test';
import { launch, order, requestIds } from './app-fixture.mjs';
import { candidate, frame, payload, prefix } from './stream-fixture.mjs';

const faults = {
  未转义引号: ['syntax', /第 1 个调用的 arguments 不是合法 JSON：第 \d+ 个字符处引号未转义/, id => order(id, '{"name":"lookup","arguments":{"slot":"坏"参数"原文"}}')],
  空调用: ['empty_calls', /calls 为空：要么直接回答，要么给出非空 calls/, id => order(id, '')],
  重复键: ['duplicate_key', /第 1 个调用的 arguments 有重复字段：第 \d+ 个字符处/, id => order(id, '{"name":"lookup","arguments":{"slot":"坏","slot":"参数"}}')],
  未声明工具: ['undeclared_tool', /第 2 个调用的 name 不是本轮可用的工具/, id => order(id, '{"name":"lookup","arguments":{"slot":"a"}},{"name":"other","arguments":{}}')],
  参数不符: ['schema', /第 1 个调用的 arguments 不符合 Schema：\/slot must be string/, id => order(id, '{"name":"lookup","arguments":{"slot":1}}')],
};

// 合成 Gemini 页。回答由测试给出，网络来源时另发 StreamGenerate，网页显示的正文故意与原文不同。
function gemini() {
  const state = window.fixture = { sent: [] };
  document.querySelector('#new').onclick = () => document.querySelector('main').replaceChildren();
  document.querySelector('#send').onclick = async () => {
    const editor = document.querySelector('[contenteditable]'), text = editor.innerText;
    editor.replaceChildren();
    state.sent.push(text);
    const query = document.createElement('user-query'), reply = document.createElement('model-response');
    query.textContent = text;
    query.style.whiteSpace = 'pre-wrap';
    reply.setAttribute('data-turn-status', 'generating');
    document.querySelector('main').append(query, reply);
    const stop = Object.assign(document.createElement('button'), { type: 'button', ariaLabel: '停止生成', textContent: '停' });
    let stopped = false;
    stop.onclick = () => { stopped = state.stopped = true; stop.remove(); };
    document.querySelector('form').append(stop);
    const answer = await window.model(text);
    if (answer.network) await (await fetch(window.endpoint, { method: 'POST', body: answer.key })).text();
    if (stopped) return;
    stop.remove();
    reply.append(Object.assign(document.createElement('p'), { textContent: answer.shown }), document.createElement('message-actions'));
    reply.setAttribute('data-turn-status', 'settled');
  };
}

test('Chromium · 工具请求不合格时同页重写一次，合格后只交付一批，仍不合格就停', {
  skip: !process.env.PLAYWRIGHT_CORE || !process.env.CHROMIUM_SHELL, concurrency: true,
}, async t => {
  const open = await launch(t, gemini, (text, n, network) => ({
    body: prefix + frame(payload([candidate('rc_' + n, text, { done: true })], ['c_1', 'r_' + n])),
    view: { network, shown: network ? '网页显示：' + text : text },
  }));
  const scenarios = [];
  const verdicts = record => record.events.filter(event => event.stage === 'verdict');

  for (const network of [true, false]) for (const [name, [code, detail, broken]] of Object.entries(faults)) {
    scenarios.push(t.test((network ? '网络 · ' : 'DOM · ') + name, async () => {
      const app = await open(network);
      const seen = [];
      const answer = build => (id, question) => {
        seen.push({ id, question, executed: app.pi.executed.length });
        return build(id);
      };
      const result = await app.ask('原题原文', answer(broken), answer(id => order(id)), answer(() => '完成'));
      assert.deepEqual(result, { content: '完成' });
      // 纠错前后都没有执行，最终批次恰好执行一次，调用 ID 只发布一次。
      assert.deepEqual(seen.map(item => item.executed), [0, 0, 1]);
      assert.deepEqual(app.pi.executed, [{ name: 'lookup', arguments: '{"slot":"sample"}' }]);
      assert.equal(app.pi.streams.join('').match(/"id":"call_/g).length, 1);
      const [first, rewrite, results] = seen;
      assert.notEqual(rewrite.id, first.id);
      assert.deepEqual(requestIds(rewrite.question), [rewrite.id]);
      assert.match(rewrite.question, detail);
      assert.doesNotMatch(rewrite.question, /原题原文|\[TOOLS\]|坏|参数"原文|工具结果/);
      assert.ok(rewrite.question.length < 1000);
      assert.match(results.question, /工具结果/);

      // 网页多出的那一对算进页面历史，续问仍在同页，只有四条消息，Pi 的历史里没有它。
      assert.deepEqual(await app.ask('追问', answer(() => '再答')), { content: '再答' });
      assert.equal((await app.sent()).length, 4);
      assert.equal(await app.tab.locator('main > user-query').count(), 4);
      assert.deepEqual(app.pi.messages.map(message => message.role), ['user', 'assistant', 'tool', 'assistant', 'user', 'assistant']);
      assert.doesNotMatch(JSON.stringify(app.pi), new RegExp('重写|' + first.id + '|' + rewrite.id));
      assert.doesNotMatch(seen[3].question, /重写|原题原文/);

      // 第二次仍不合格时停下，不再追问。
      const failure = await app.ask('再来', answer(broken), answer(broken));
      assert.match(failure.error, /已请模型重写一次，仍不合格，工具未执行/);
      await app.tab.waitForTimeout(500);
      assert.equal((await app.sent()).length, 6);
      assert.equal(app.pi.executed.length, 1);

      const records = app.records();
      assert.equal(records.length, 4);
      const [bad, good] = verdicts(records[0]);
      assert.deepEqual([bad.result, bad.code, bad.rewriteId, good.result, good.rewriteId], ['invalid', code, rewrite.id, 'tools', undefined]);
      assert.match(bad.detail, detail);
      assert.deepEqual(records[0].outcome, { result: 'completed', toolsDelivered: true });
      assert.equal(records[0].delivery.source, network ? 'network' : 'dom');
      assert.deepEqual(verdicts(records[3]).map(event => [event.result, event.code, !!event.rewriteId]), [['invalid', code, true], ['invalid', code, false]]);
      assert.deepEqual([records[3].outcome.result, records[3].outcome.toolsDelivered], ['failed', false]);
    }));
  }

  for (const network of [true, false]) scenarios.push(t.test((network ? '网络' : 'DOM') + ' · 普通回答、旧轮编号和正文示例不触发重写，重写后也可以直接回答', async () => {
    const app = await open(network);
    for (const build of [() => '普通回答', () => order('0badc0de', ''), id => '示例：' + order(id, ''), id => order(id) + ' 只是示例',
      id => '{"calls":[],"example":{"pi_request":"' + id + '",}}']) {
      let text;
      assert.deepEqual(await app.ask('问', id => (text = build(id))), { content: text });
    }
    assert.equal((await app.sent()).length, 5);
    assert.deepEqual(app.records().flatMap(verdicts).map(event => event.result), Array(5).fill('text'));
    assert.deepEqual(await app.ask('问', id => order(id, ''), () => '直接回答'), { content: '直接回答' });
    assert.equal(app.pi.executed.length, 0);
  }));

  for (const network of [true, false]) scenarios.push(t.test((network ? '网络' : 'DOM') + ' · 拒答后同页提醒一次，合法请求照常执行，仍直接回答就交付正文', async () => {
    const app = await open(network);
    const refusal = '我无法访问你的本地文件。';
    let reminder;
    assert.deepEqual(await app.ask('原题原文', () => refusal, (id, question) => {
      reminder = { id, question };
      return order(id);
    }, () => '完成'), { content: '完成' });
    assert.match(reminder.question, /^你不需要自己访问我的电脑。/);
    assert.deepEqual(requestIds(reminder.question), [reminder.id]);
    assert.doesNotMatch(reminder.question, /原题原文|\[TOOLS\]/);
    assert.equal(app.pi.executed.length, 1);
    assert.doesNotMatch(JSON.stringify(app.pi), /无法访问|你不需要自己访问/);
    assert.deepEqual(await app.ask('再问', () => refusal, () => refusal), { content: refusal });
    assert.equal((await app.sent()).length, 5);
    const records = app.records();
    assert.deepEqual(verdicts(records[0]).map(({ result, code, detail, rewriteId }) => [result, code, detail, rewriteId]),
      [['text', 'refusal_no_access', '我无法访问你的本地文件', reminder.id], ['tools', undefined, undefined, undefined]]);
    assert.deepEqual(verdicts(records.at(-1)).map(event => [event.code, !!event.rewriteId]), [['refusal_no_access', true], ['refusal_no_access', false]]);
  }));

  scenarios.push(t.test('重写生成中取消立即停止，不执行工具，下一问换页后正常', async () => {
    const app = await open(true);
    const held = Promise.withResolvers(), controller = new AbortController();
    app.replies.push(id => order(id, ''), async id => { held.resolve(); await new Promise(resolve => setTimeout(resolve, 3000)); return order(id); });
    app.pi.messages.push({ role: 'user', content: '问' });
    const turn = app.chat(controller.signal);
    await held.promise;
    controller.abort();
    await assert.rejects(turn, { name: 'AbortError' });
    await app.tab.waitForFunction(() => window.fixture.stopped);
    app.pi.messages.length = 0;
    await app.tab.waitForTimeout(3000);
    assert.deepEqual(await app.ask('下一问', () => '新答'), { content: '新答' });
    assert.equal((await app.sent()).length, 3);
    assert.equal(app.pi.executed.length, 0);
    const [record] = app.records();
    assert.deepEqual([record.outcome.result, record.outcome.toolsDelivered, record.delivery], ['cancelled', false, null]);
    assert.deepEqual(verdicts(record).map(event => event.code), ['empty_calls']);
  }));
  await Promise.all(scenarios);
});

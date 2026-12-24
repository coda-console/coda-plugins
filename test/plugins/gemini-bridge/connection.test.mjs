import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { forgetInstallation, installation, poll } from '../../../plugins/gemini-bridge/scripts/connection.mjs';
import { canReuse, previousTurn, turnInput, toolRejection } from '../../../plugins/gemini-bridge/scripts/session.mjs';
import { Turns } from '../../../plugins/gemini-bridge/scripts/turn.mjs';

test('重启保留本机安装标识，显式关闭托管后作废，损坏时不能默认为已配对', async t => {
  const root = await mkdtemp(join(tmpdir(), 'managed-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const initial = await installation(root);
  const file = join(root, 'auto-connect-id');
  assert.ok(initial);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(await installation(root), initial);
  await forgetInstallation(root);
  assert.notEqual(await installation(root), initial);
  await writeFile(file, '-'.repeat(36));
  assert.equal(await installation(root), undefined);
});

function fixture() {
  const site = randomUUID(), epoch = randomUUID(), tab = randomUUID();
  const params = { tab, top: '1', href: 'https://gemini.google.com/u/2/app',
    coda: '2', models: '1', reply: '2', context: '2', claim: '1', epoch };
  const bridge = {
    commands: [], tab() { return this.page; }, busy() { return !!this.processing; },
    touch(page, claim) {
      if (page !== this.page) this.session = null;
      if (claim) this.commands = [];
      this.page = page;
    },
    take() { return this.commands.splice(0); },
  };
  const get = patch => poll(bridge, new URLSearchParams({ ...params, ...patch }), site, epoch);
  return { bridge, site, get, params };
}

test('同一时刻只允许一个页面，旧手动脚本、不同账号、未登记的轮询都不能顶掉连接或领取指令', () => {
  const { bridge, site, get, params } = fixture();
  const next = randomUUID();
  assert.deepEqual(get(), { connected: true, site });
  bridge.commands.push({ id: 1 });
  const original = bridge.tab();
  for (const patch of [{ tab: next }, { href: 'https://gemini.google.com/app' }, { coda: '1' },
    { tab: next, coda: '1' }, { tab: next, claim: '0' }]) {
    assert.deepEqual(get(patch), { replaced: true });
    assert.equal(bridge.tab(), original);
  }
  assert.deepEqual(get({ claim: '0' }), { commands: [{ id: 1 }], diagnostics: true, site });
  assert.deepEqual(get({ claim: '0' }), {});
  assert.equal(bridge.tab(), original);
  assert.deepEqual(get(), { connected: true, site });
  assert.equal(bridge.tab(), original);
  const accept = (tabId, href) => {
    let status = 0;
    new Turns().accept({ body: { behaviour: 'disconnect', tabId, href } },
      { sendStatus(code) { status = code; } }, () => { status = 204; }, original);
    return status;
  };
  assert.equal(accept(next, params.href), 403);
  assert.equal(accept(params.tab, 'https://gemini.google.com/app'), 403);
  assert.equal(accept(params.tab, params.href), 204);
});

test('原标签空闲重登只保留已完成的调用组，不领旧命令，过期、断开或换代后拒绝回传', () => {
  const body = { model: 'gemini-web', messages: [{ role: 'user', content: '查两个值' }],
    tools: [{ type: 'function', function: { name: 'read' } }] };
  const calls = ['a', 'b'].map(id => ({ id, type: 'function', function: { name: 'read', arguments: '{}' } }));
  const results = calls.map(call => ({ role: 'tool', tool_call_id: call.id, content: '结果' }));
  const messages = [...body.messages, { role: 'assistant', content: null, tool_calls: calls }, ...results];
  for (const change of ['短断线', '过期', '手动断开', '换代', '换安装']) {
    const { bridge, get, params, site } = fixture();
    if (change === '手动断开') params.coda = '1';
    get();
    const page = bridge.tab();
    bridge.session = { clientSessionId: null, previous: previousTurn(body, calls, '', 42) };
    bridge.commands.push({ command: 'prompt', text: '旧指令' });
    if (change === '过期' || change === '手动断开') bridge.page = null;
    if (change === '换代') params.epoch = randomUUID();
    const currentSite = change === '换安装' ? randomUUID() : site;
    const claim = poll(bridge, new URLSearchParams(params), currentSite, params.epoch);
    assert.deepEqual(claim, params.coda === '1' ? {} : { connected: true, site: currentSite });
    assert.deepEqual(poll(bridge, new URLSearchParams({ ...params, claim: '0' }), currentSite, params.epoch), {});
    const reuse = bridge.session && canReuse(bridge.session, messages, null, body);
    const input = () => turnInput({ ...body, messages }, reuse && bridge.session.previous);
    if (change === '短断线') {
      assert.equal(bridge.tab(), page);
      assert.ok(reuse);
      assert.deepEqual(input(), { question: messages.findLast(message => message.role === 'user').content,
        messages: results, hasTools: true, schema: '' });
    } else {
      assert.notEqual(bridge.tab(), page);
      assert.equal(bridge.session, null);
      assert.throws(input, /未重发/);
    }
  }
});

test('仅开始前或收到本轮明确未发送回执时确认工具结果未发，不能从断线或取消推断', () => {
  const turns = new Turns();
  const tab = { id: randomUUID(), href: 'https://gemini.google.com/app' };
  const error = Error('private');
  assert.equal(turns.errorFrame(error, true), toolRejection);
  assert.equal(turns.errorFrame(error, false).code, undefined);
  turns.command('prompt', 1, tab);
  assert.equal(turns.errorFrame(error, true), toolRejection);
  turns.command('start_completion', 2, tab);
  assert.equal(turns.errorFrame(error, true).code, undefined);
  const body = { behaviour: 'error', command: 'start_completion', code: toolRejection.code,
    tabId: tab.id, href: tab.href, id: 2 };
  const res = { sendStatus: code => code };
  const pending = new Map([[2, { reject: e => {
    assert.equal(turns.errorFrame(e, true), toolRejection);
    assert.equal(turns.errorFrame(e, false).code, undefined);
  } }]]);
  assert.equal(turns.accept({ body }, res, assert.fail, tab, new Map()), 409);
  assert.equal(turns.accept({ body }, res, assert.fail, tab, pending), 204);
  turns.command('stop_response', 3, tab);
  assert.equal(turns.errorFrame(error, true).code, undefined);
});

test('新进程、过期和在途失联都不能凭旧轮询取得下一条命令，手动连接也必须显式登记', () => {
  const { bridge, get } = fixture();
  for (const patch of [{ context: '' }, { context: '0' }, { context: '1' }, { top: '0' }, { tab: '' }, { claim: '' }, { models: '0' }, { reply: '0' }, { reply: '1' },
    { href: 'https://gemini.google.com/app/old' }, { href: 'https://example.test/app' }])
    assert.equal(get(patch), undefined);
  bridge.commands.push({ id: 1 });
  assert.deepEqual(get({ epoch: randomUUID() }), { reconnect: true });
  assert.deepEqual(get({ claim: '0' }), { reconnect: true });
  bridge.processing = true;
  assert.deepEqual(get(), { interrupted: true });
  assert.deepEqual(get({ coda: '1' }), { replaced: true });
  assert.equal(bridge.tab(), undefined);
  assert.equal(bridge.commands.length, 1);
  bridge.processing = false;
  bridge.commands.length = 0;
  assert.deepEqual(get({ coda: '1', claim: '0' }), { replaced: true });
  assert.deepEqual(get({ coda: '1' }), {});
  assert.deepEqual(get(), { replaced: true });
});

for (const [command, code, message] of [
  ['new_chat', 'selection_failed_before_send', '网页选档失败'],
  ['start_completion', 'selection_failed_before_send', '网页选档失败'],
  ['start_completion', 'input_truncated_before_send', '网页输入被截断'],
  ['start_completion', 'input_mismatch_before_send', '网页输入不一致'],
]) test(command + ' 仅原页面当前未确认指令能回报' + message, () => {
  const tab = { id: randomUUID(), href: 'https://gemini.google.com/app' };
  const turns = new Turns();
  const pending = new Map();
  const rejected = [];
  const start = id => {
    turns.command(command, id, tab);
    pending.set(id, { reject: error => rejected.push(turns.errorFrame(error)) });
  };
  const post = (patch, page = tab) => {
    const body = { behaviour: 'error', command, id: 10, code, message: 'private',
      tabId: tab.id, href: tab.href, ...patch };
    const res = { sendStatus: status => status, status: status => ({ json: () => status }) };
    return turns.accept({ body }, res, () => {
      if (body.behaviour === 'ack') pending.delete(body.id);
      if (body.behaviour === 'error') assert.equal(body.message, 'Coda browser action failed');
    }, page, pending);
  };
  start(9);
  start(10);
  assert.equal(post({ tabId: randomUUID() }), 403);
  assert.equal(post({ href: 'https://gemini.google.com/u/1/app' }), 403);
  assert.equal(post({}, { ...tab }), 409);
  assert.equal(post({ command: 'prompt' }), 409);
  assert.equal(post({ command: command === 'new_chat' ? 'start_completion' : 'new_chat' }), 409);
  assert.equal(post({ id: 9 }), 409);
  if (command === 'new_chat') assert.equal(post({ code: 'input_mismatch_before_send' }), 409);
  assert.deepEqual(rejected, []);
  assert.equal(post({ returningTools: true }), 204);
  assert.deepEqual([...pending.keys()], [9]);
  assert.equal(post({}), 409);
  assert.deepEqual(rejected, [{ type: 'bridge_error', message, code }]);
  assert.equal(turns.errorFrame(Error(message)).code, undefined);
  if (code.startsWith('input_')) {
    start(15);
    pending.set(15, { reject: error => assert.equal(turns.errorFrame(error, true).code, 'tool_' + code) });
    assert.equal(post({ id: 15 }), 204);
  }
  start(11);
  turns.take([{ command, id: 11 }]);
  turns.accept({ body: { id: 11, behaviour: 'ack', tabId: tab.id, href: tab.href } },
    { sendStatus: assert.fail }, () => pending.delete(11), tab, pending);
  assert.equal(post({ id: 11 }), 409);
  for (const behaviour of ['message_stream', 'message_completed']) {
    start(12);
    const result = post({ id: 12, behaviour });
    if (command === 'new_chat') assert.equal(result, 409);
    else assert.equal(post({ id: 12 }), 409);
  }
  start(12);
  turns.command('stop_response', 13);
  assert.equal(post({ id: 12 }), 409);
  start(14);
  post({ id: 14, code: undefined, message: command + ': ' + code });
  assert.equal(rejected.length, 1);
});

for (const reason of [undefined, 'status', 'notice']) test('网页答复失败只认已领取并确认的原页当前轮 · ' + (reason ?? '旧脚本'), () => {
  const turns = new Turns();
  const tab = { id: randomUUID(), href: 'https://gemini.google.com/app', registration: {} };
  const pending = new Map([[2, {}]]);
  const abortState = { aborted: false };
  turns.prepare({ promptText: '合成', abortState }, tab, text => text.length);
  const post = (patch, page = tab) => {
    const body = { tabId: tab.id, href: tab.href, id: 2, ...patch };
    let accepted = false;
    const result = turns.accept({ body }, { sendStatus: code => code, status: code => ({ json: () => code }) }, () => {
      if (body.behaviour === 'ack') pending.delete(body.id);
      accepted = true;
    }, page, pending);
    return accepted ? 204 : result;
  };
  const ack = { behaviour: 'ack' };
  const failure = { behaviour: 'error', command: 'start_completion', code: 'response_failed',
    message: 'Coda browser action failed', ...(reason && { reason }) };
  turns.command('start_completion', 2, tab);
  assert.equal(post(ack), 409);
  turns.take([{ command: 'start_completion', id: 2 }]);
  assert.equal(post(failure), 409);
  assert.equal(post(ack, { ...tab }), 409);
  assert.equal(post({ ...ack, extra: true }), 409);
  assert.equal(post({ ...failure, behaviour: 'ack' }), 409);
  assert.equal(post(ack), 204);
  assert.equal(post(ack), 409);
  assert.equal(post({ ...failure, tabId: randomUUID() }), 403);
  assert.equal(post(failure, { ...tab }), 409);
  const registration = tab.registration;
  tab.registration = {};
  assert.equal(post(failure), 409);
  tab.registration = registration;
  abortState.aborted = true;
  assert.equal(post(failure), 409);
  abortState.aborted = false;
  for (const patch of [{ id: 1 }, { command: 'prompt' }, { reason: 'other' }, { reason: null },
    { returningTools: true }, { message: 'private' }, { extra: 'private' }, { blocked: 'other' }, { blocked: null }])
    assert.equal(post({ ...failure, ...patch }), 409);
  assert.equal(turns.errorFrame(Error('private'), true).code, undefined);
  assert.equal(post({ behaviour: 'message_stream', delta: '开头' }), 204);
  assert.equal(post(failure), 204);
  assert.equal(post(failure), 409);
  assert.equal(post({ behaviour: 'message_completed' }), 409);
  assert.equal(turns.completedId, undefined);
  for (const tool of [true, false]) {
    const frame = turns.errorFrame(Error('private'), tool);
    assert.equal(frame.code, 'response_failed');
    assert.equal(frame.reason, reason);
    assert.match(frame.message, reason === 'notice' ? /只返回英文错误提示/ : reason === 'status' ? /持续标记回答失败/ : /网页报告失败/);
    assert.equal(frame.message.includes('工具已执行'), tool);
    assert.doesNotMatch(frame.message, /private|未发送|额度/);
  }
  turns.release();
  assert.equal(turns.errorFrame(Error('private'), false).code, undefined);
  turns.command('start_completion', 3, tab);
  turns.take([{ command: 'start_completion', id: 3 }]);
  pending.set(3, {});
  assert.equal(post({ behaviour: 'message_stream', id: 3, delta: '伪造' }), 204);
  assert.equal(post({ ...failure, id: 3 }), 409);
  turns.command('start_completion', 4, tab);
  turns.take([{ command: 'start_completion', id: 4 }]);
  pending.set(4, {});
  assert.equal(post({ ...ack, id: 4 }), 204);
  turns.command('stop_response', 5, tab);
  assert.equal(post({ ...failure, id: 4 }), 409);
});

test('失败附带的未重新生成原因、中断原因只认当前已确认的轮，换成固定提示', () => {
  const tab = { id: randomUUID(), href: 'https://gemini.google.com/app', registration: {} };
  function open(ack = true) {
    const turns = new Turns(), pending = new Map([[2, {}]]);
    const post = patch => {
      const body = { tabId: tab.id, href: tab.href, ...patch };
      return turns.accept({ body }, { sendStatus: code => code }, () => { if (body.behaviour === 'ack') pending.delete(2); }, tab, pending) ?? 204;
    };
    turns.command('start_completion', 2, tab);
    turns.take([{ command: 'start_completion', id: 2 }]);
    if (ack) assert.equal(post({ behaviour: 'ack', id: 2 }), 204);
    return { turns, post };
  }
  const failure = { behaviour: 'error', command: 'start_completion', id: 2, message: 'Coda browser action failed' };
  const failed = open();
  assert.equal(failed.post({ ...failure, code: 'response_failed', reason: 'quota', blocked: 'code' }), 204);
  assert.match(failed.turns.errorFrame(Error('x'), true).message, /^Gemini 网页额度已用完，未获得可靠答复。重新生成解决不了这类错误.*工具已执行，请勿重复执行。$/);
  const frame = (body, ack) => {
    const { turns, post } = open(ack);
    post(body);
    const { code, reason } = turns.errorFrame(Error('x'), false);
    turns.release();
    assert.equal(turns.errorFrame(Error('x'), false).code, undefined);
    return [code, reason];
  };
  const left = { behaviour: 'disconnect', blocked: 'user' }, stalled = { ...failure, blocked: 'stalled' };
  assert.deepEqual(frame(stalled), ['response_interrupted', 'stalled']);
  assert.deepEqual(frame(left), ['response_interrupted', 'user']);
  for (const blocked of ['question', 'folded', 'session']) assert.deepEqual(frame({ ...stalled, blocked }), ['response_interrupted', blocked]);
  // 别的版本的脚本可能带来不认识的原因，退回通用说法，原词不外传。
  for (const body of [stalled, left]) assert.deepEqual(frame({ ...body, blocked: 'private' }), ['response_interrupted', 'page']);
  // 没有发送回执、编号不符或没说原因时不采用。
  for (const [body, ack] of [[stalled, false], [left, false], [{ ...stalled, id: 1 }], [{ ...stalled, blocked: undefined }], [{ ...left, blocked: null }]])
    assert.deepEqual(frame(body, ack), [undefined, undefined]);
});

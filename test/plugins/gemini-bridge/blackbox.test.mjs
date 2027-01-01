import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import manifest from '../../../plugins/gemini-bridge/package.json' with { type: 'json' };
import { handler } from '../../../plugins/gemini-bridge/bridge.mjs';
import { blackbox, clearBlackbox, summary } from '../../../plugins/gemini-bridge/scripts/blackbox.mjs';
import { Turns } from '../../../plugins/gemini-bridge/scripts/turn.mjs';
import { activate, deactivate } from '../../../plugins/gemini-bridge/main.mjs';
import { supervise } from '../../../plugins/gemini-bridge/supervise.mjs';
import { done, frame } from './fixture.mjs';

const script = name => fileURLToPath(new URL('../../../plugins/gemini-bridge/scripts/' + name, import.meta.url));

async function state(t) {
  const root = await mkdtemp(join(tmpdir(), 'blackbox-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const folders = root => readdirSync(join(root, 'blackbox')).sort();
const records = root => folders(root).map(name =>
  JSON.parse(readFileSync(join(root, 'blackbox', name, 'record.json'), 'utf8')));

async function listen(t, server) {
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

// 插件模块侧用真实的 handler 和黑匣子，网关侧用真实的 Turns，网页回报由 play 合成。
async function bridge(t, root, play) {
  const box = blackbox(root);
  const turns = new Turns(event => box.add(event.turn, event));
  const tab = { id: randomUUID(), href: 'https://gemini.google.com/app', registration: {}, generation: 3 };
  const pending = new Map();
  const post = body => turns.accept({ body: { tabId: tab.id, href: tab.href, ...body } },
    { sendStatus: code => code, status: code => ({ json: () => code }) },
    () => { if (body.behaviour === 'ack') pending.delete(body.id); }, tab, pending);
  // 领取开始指令，和用户脚本一样随回执捎上发送现场。
  const send = id => {
    turns.command('start_completion', id, tab);
    pending.set(id, {});
    turns.take([{ command: 'start_completion', id }]);
    post({ behaviour: 'ack', id, trace: [{ at: Date.now(), stage: 'send', id, version: '9.9.9',
      dom: { model: 'Neon 高', count: 1 } }] });
  };
  const gateway = createServer(async (req, res) => {
    if (req.method === 'GET') return res.end(JSON.stringify({ data: [{ id: 'gemini-web', owned_by: 'google-web-bridge' }] }));
    const body = await json(req);
    turns.release();
    turns.begin(req.headers['x-coda-turn'], res);
    await play({ body, res, turns, tab, pending, post, send });
  });
  const port = await listen(t, gateway);
  const front = await listen(t, createServer(handler('/v1', port,
    { prefix: '/managed', revision: 'upstream-revision' }, '/owner/v1', box)));
  const chat = (messages = [{ role: 'user', content: '不该记下的问题' }], extra = {}, signal, base = '/v1') =>
    fetch('http://127.0.0.1:' + front + base + '/chat/completions', { method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-session-id': 'private-session', authorization: 'Bearer private-key' },
      body: JSON.stringify({ model: 'gemini-web', messages, ...extra }) });
  return { box, chat };
}

const stream = res => res.writeHead(200, { 'content-type': 'text/event-stream' });

function check(record, result) {
  assert.equal(record.v, 1);
  assert.match(record.turn, /^[a-f0-9-]{36}$/);
  assert.match(record.session, /^[a-f0-9]{16}$/);
  assert.equal(record.outcome.result, result);
  assert.equal(record.truncated, false);
  assert.deepEqual(record.networkResponse, { type: 'google-network-response', sensitive: true, body: null });
  assert.equal(record.tab.length, 36);
  assert.equal(record.generation, 3);
  assert.equal(record.versions.plugin, manifest.version);
  assert.equal(record.versions.gateway, 'upstream-revision');
  assert.deepEqual([...record.events].sort((a, b) => a.at.localeCompare(b.at)), record.events);
  assert.doesNotMatch(JSON.stringify(record), /不该记下|private-session|private-key/);
}
const stages = record => record.events.map(event => event.stage);

test('正常完成：阶段顺序、长输入计划、版本、回答全文和工具批次', async t => {
  const root = await state(t);
  const call = { index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } };
  const app = await bridge(t, root, ({ body, res, turns, tab, post, send }) => {
    turns.prepare({ promptText: '合成正文', attachment: { id: randomUUID(), content: '附件内容不记' },
      abortState: {} }, tab, text => text.length);
    turns.command('start_completion', 11, tab);
    turns.take([{ command: 'start_completion', id: 11 }]);
    turns.release();
    turns.begin(turns.turn);
    send(11);
    post({ behaviour: 'message_completed', id: 11, finalText: '合成回答',
      trace: [{ at: Date.now(), stage: 'complete', id: 11, answer: '合成回答' }] });
    stream(res);
    res.end((body.tools ? frame({ tool_calls: [call] }) + frame({}, 'tool_calls')
      : frame({ content: '合成回答' }) + frame({}, 'stop')) + done);
  });
  assert.match(await (await app.chat()).text(), /合成回答/);
  await (await app.chat(undefined, { tools: [{ type: 'function', function: { name: 'lookup' } }] })).text();
  const [plain, tools] = records(root);
  assert.deepEqual(plain.answer, { sensitive: true, text: '合成回答' });
  assert.equal(plain.versions.script, '9.9.9');
  assert.deepEqual(plain.outcome, { result: 'completed', toolsDelivered: false });
  assert.deepEqual(tools.outcome, { result: 'completed', toolsDelivered: true });
});

test('发送前失败：领取、附件各步、页面原文和交给 Pi 的提示', async t => {
  const root = await state(t);
  const app = await bridge(t, root, ({ res, turns, tab, pending, post }) => {
    const id = randomUUID(), abortState = {};
    turns.prepare({ promptText: '合成', attachment: { id, content: '附件内容' }, abortState }, tab, text => text.length);
    turns.command('start_completion', 21, tab);
    turns.take([{ command: 'start_completion', id: 21 }]);
    pending.set(21, { reject: error => {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: turns.errorFrame(error, false) }));
    } });
    for (const stage of ['claim', 'paste', 'write'])
      post({ behaviour: 'text_plan', id: 21, plan: id, stage });
    post({ behaviour: 'error', command: 'start_completion', id: 21, code: 'input_mismatch_before_send',
      message: 'Coda browser action failed', trace: [{ at: Date.now(), stage: 'error', id: 21,
        text: '输入框文字或换行不一致', layer: 'bridge', during: 'write' }] });
  });
  assert.equal((await app.chat()).status, 422);
  const [record] = records(root);
  check(record, 'failed');
  assert.deepEqual(stages(record),
    ['request', 'plan', 'command', 'claim', 'attachment', 'attachment', 'attachment', 'error', 'error', 'error', 'end']);
  assert.deepEqual(record.events.filter(e => e.stage === 'attachment').map(e => e.step), ['claim', 'paste', 'write']);
  const { at, ...plan } = record.events[1];
  assert.deepEqual(plan, { stage: 'plan', route: 'attachment', promptChars: 2, attachmentBytes: Buffer.byteLength('附件内容'), restated: false });
  const [page, gateway, module] = record.events.filter(e => e.stage === 'error');
  assert.deepEqual([page.source, page.text, page.layer, page.during], ['page', '输入框文字或换行不一致', 'bridge', 'write']);
  assert.deepEqual([gateway.text, gateway.layer, gateway.during], ['网页输入不一致', 'bridge', 'attachment']);
  assert.equal(module.status, 422);
  assert.equal(record.outcome.toolsDelivered, false);
  assert.match(record.outcome.message, /本次网页消息未发送/);
});

test('生成中失败：回执之后的回答状态、部分回答和结果未确认的提示原文', async t => {
  const root = await state(t);
  const app = await bridge(t, root, ({ res, turns, post, send }) => {
    send(31);
    post({ behaviour: 'message_stream', id: 31, delta: '半',
      trace: [{ at: Date.now(), stage: 'answer', id: 31, state: { generating: true }, answer: '半截回答' }] });
    post({ behaviour: 'error', command: 'start_completion', id: 31, message: 'private',
      trace: [{ at: Date.now(), stage: 'error', id: 31, text: '已输出的内容被网页改写', layer: 'bridge' }] });
    stream(res);
    res.write(frame({ content: '半' }));
    res.end('data: ' + JSON.stringify({ error: turns.errorFrame(Error('Gemini response stalled for 180s.'), false) }) + '\n\n');
  });
  await (await app.chat()).text();
  const [record] = records(root);
  check(record, 'failed');
  assert.deepEqual(stages(record), ['request', 'command', 'claim', 'send', 'ack', 'answer', 'error', 'error', 'error', 'end']);
  assert.equal(record.answer.text, '半截回答');
  const errors = record.events.filter(e => e.stage === 'error');
  assert.deepEqual(errors.map(e => e.layer), ['bridge', 'google', 'http']);
  assert.equal(errors[1].text, 'Gemini response stalled for 180s.');
  assert.match(record.outcome.message, /本轮结果未确认/);
});

test('取消：结局记为取消，随后到达的停止指令和页面现场仍记入原轮', async t => {
  const root = await state(t);
  const stopped = Promise.withResolvers();
  const app = await bridge(t, root, ({ res, turns, tab, post, send }) => {
    send(41);
    res.on('close', () => setTimeout(() => {
      turns.command('stop_response', 42, tab);
      post({ behaviour: 'trace', trace: [{ at: Date.now(), stage: 'cancel', id: 41, answer: '停下前的回答' }] });
      stopped.resolve();
    }, 20));
    stream(res);
    res.write(frame({ content: '开头' }));
  });
  const client = new AbortController();
  const reply = await app.chat(undefined, {}, client.signal);
  await reply.body.getReader().read();
  client.abort();
  await stopped.promise;
  const [record] = records(root);
  check(record, 'cancelled');
  assert.deepEqual(stages(record), ['request', 'command', 'claim', 'send', 'ack', 'end', 'cancel', 'cancel']);
  assert.equal(record.answer.text, '停下前的回答');
});

test('页面记录只收原标签本轮指令的，原消息被拒收也照记', () => {
  const events = [];
  const turns = new Turns(event => events.push(event));
  const tab = { id: 'a', href: 'https://gemini.google.com/app' };
  turns.begin('one');
  turns.command('start_completion', 5, tab);
  const post = (tabId, id) => turns.accept({ body: { tabId, href: tab.href, behaviour: 'trace',
    trace: [{ stage: 'error', id }] } }, { sendStatus: code => code }, assert.fail, null, new Map());
  events.length = 0;
  assert.equal(post('b', 5), 204);
  assert.equal(post('a', 4), 204);
  assert.deepEqual(events, []);
  turns.release();
  turns.begin('two');
  assert.equal(post('a', 5), 204);
  assert.deepEqual(events, [{ stage: 'error', id: 5, turn: 'one', source: 'page' }]);
  const body = { tabId: 'a', href: tab.href, behaviour: 'ack', id: 5, trace: [{ stage: 'send', id: 5 }] };
  assert.equal(turns.accept({ body }, { sendStatus: code => code }, assert.fail, null, new Map()), 403);
  assert.equal(events.at(-1).stage, 'send');
  assert.equal(body.trace, undefined);
});

test('网关子进程就绪行之后的事件交给黑匣子，终止时的半行丢弃', async () => {
  const exit = Promise.withResolvers();
  const child = { exited: exit.promise, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill() { this.stdout.end(); exit.resolve(); } };
  const seen = [];
  const gateway = supervise({ spawn: () => child }, (turn, event) => seen.push([turn, event.stage]));
  const prefix = '/' + randomUUID();
  child.stdout.write(prefix + '\n{"turn":"one","stage":"claim"}\n{"turn":');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gateway.prefix, prefix);
  await gateway.stop();
  assert.deepEqual(seen, [['one', 'claim']]);
});

test('网关就绪时上报的版本记进之后的记录，开轮前就被拒绝的请求也带上', async t => {
  const root = await state(t);
  const box = blackbox(root);
  const child = { exited: new Promise(() => {}), stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), kill() {} };
  const gateway = supervise({ spawn: () => child }, box.add);
  child.stdout.write('/' + randomUUID() + ' upstream-revision\n');
  await new Promise(resolve => setImmediate(resolve));
  // 没有有效标签页时，网关在开轮之前就回 503，不会发出任何事件。
  const port = await listen(t, createServer((req, res) => req.method === 'GET'
    ? res.end(JSON.stringify({ data: [{ id: 'gemini-web', owned_by: 'google-web-bridge' }] }))
    : res.writeHead(503).end()));
  const front = await listen(t, createServer(handler('/v1', port, gateway, '/owner/v1', box)));
  const reply = await fetch('http://127.0.0.1:' + front + '/v1/chat/completions', { method: 'POST',
    body: JSON.stringify({ model: 'gemini-web', messages: [{ role: 'user', content: '问题' }] }) });
  assert.equal(reply.status, 503);
  const [record] = records(root);
  assert.deepEqual(stages(record), ['request', 'error', 'end']);
  assert.equal(record.versions.gateway, 'upstream-revision');
});

test('目录 0700、记录 0600，并发写入的轮次互不串写，也不留临时文件', async t => {
  const root = await state(t);
  const box = blackbox(root), other = blackbox(root);
  const ids = Array.from({ length: 6 }, (_, i) => (i % 2 ? other : box).open({ entry: String(i) }));
  await Promise.all(Array.from({ length: 120 }, async (_, i) => {
    await null;
    (i % 6 % 2 ? other : box).add(ids[i % 6], { stage: 'answer', id: i });
  }));
  assert.equal(statSync(join(root, 'blackbox')).mode & 0o777, 0o700);
  for (const name of folders(root)) {
    const dir = join(root, 'blackbox', name);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'record.json')).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(dir), ['record.json']);
  }
  for (const record of records(root)) {
    assert.equal(record.events.length, 20);
    assert.ok(record.events.every(event => event.id % 6 === Number(record.entry)));
  }
});

test('单轮超过 1 MiB 时先截回答，再删最早的非错误事件，结局保留', async t => {
  const root = await state(t);
  const box = blackbox(root);
  const id = box.open({});
  box.add(id, { stage: 'answer', answer: '长"\n'.repeat(600_000) });
  const size = () => statSync(join(root, 'blackbox', folders(root)[0], 'record.json')).size;
  assert.ok(size() <= 1024 * 1024);
  let [record] = records(root);
  assert.equal(record.truncated, true);
  assert.ok(record.answer.text.length > 100_000);
  box.add(id, { stage: 'error', text: '保留' });
  for (let i = 0; i < 5; i++) box.add(id, { stage: 'disconnect', text: 'x'.repeat(300_000), id: i });
  box.finish(id, { result: 'failed', message: '提示' });
  [record] = records(root);
  assert.ok(size() <= 1024 * 1024);
  assert.equal(record.outcome.message, '提示');
  assert.ok(record.events.some(event => event.text === '保留'));
  assert.deepEqual(record.events.filter(event => event.stage === 'disconnect').map(event => event.id), [2, 3, 4]);
});

// 在子进程里写记录，超限处理不结束时超时即失败。
async function oversized(t, write, timeout = 10_000) {
  const root = await state(t);
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { blackbox } from ${JSON.stringify(new URL('file://' + script('blackbox.mjs')).href)};
    const box = blackbox(process.argv[1]);
    ${write}
  `, root], { timeout });
  assert.ok(statSync(join(root, 'blackbox', folders(root)[0], 'record.json')).size <= 1024 * 1024);
  const [record] = records(root);
  assert.equal(record.truncated, true);
  return record;
}

test('新传输的错误超过 1 MiB 时留首项和靠前的错误码，事件不删', async t => {
  const { events, networkResponse: { body } } = await oversized(t, `
    const id = box.open({});
    box.add(id, { stage: 'error', text: '保留' });
    box.add(id, { stage: 'disconnect', network: { status: 'captured', errors: [
      { layer: 'graphql', codes: Array(200_000).fill('INTERNAL') }, { layer: 'generate', codes: [14] }] } });
  `);
  assert.deepEqual(events.map(event => event.stage), ['error', 'disconnect']);
  assert.deepEqual([body.truncated, body.errors.length, body.errors[0].layer], [true, 1, 'graphql']);
  assert.ok(body.errors[0].codes.length > 50_000 && body.errors[0].codes.every(code => code === 'INTERNAL'));
});

test('只剩 error 事件仍超限时不删事件，长字段换成写明原长度的占位', async t => {
  const { events } = await oversized(t, `
    const id = box.open({});
    for (let i = 0; i < 5; i++) box.add(id, { stage: 'error', id: i, layer: 'bridge', text: 'x'.repeat(300_000) });
  `);
  assert.deepEqual(events.map(event => [event.id, event.layer, event.text]),
    Array.from({ length: 5 }, (_, i) => [i, 'bridge', '已截断，原长度 300000']));
});

test('清单以外的字段超限时换占位，换不下只留核心字段和错误码', async t => {
  const write = extra => `
    const id = box.open({ extra: ${extra} });
    box.add(id, { stage: 'error', layer: 'http', code: 'stalled', status: 502, text: '原文' });
    box.finish(id, { result: 'failed' });
  `;
  const long = await oversized(t, write(`'x'.repeat(2_000_000)`));
  assert.equal(long.extra, '已截断，原长度 2000000');
  assert.deepEqual([long.events[0].text, long.outcome.result], ['原文', 'failed']);
  const wide = await oversized(t, write(`Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => ['k' + i, i]))`));
  assert.deepEqual(Object.keys(wide), ['v', 'turn', 'startedAt', 'versions', 'outcome', 'truncated', 'events']);
  assert.equal(wide.versions.plugin, manifest.version);
  const [{ at, ...error }] = wide.events;
  assert.deepEqual(error, { stage: 'error', layer: 'http', code: 'stalled', status: 502, text: '原文' });
});

test('只留核心字段时，放得下的 error 事件一条不少', async t => {
  const { events, omittedErrors } = await oversized(t, `
    const id = box.open({});
    box.add(id, { stage: 'error', code: 'code-0', dom: { nodes: Array(1024).fill({ label: 'x'.repeat(1024) }) } });
    for (let i = 1; i <= 51; i++) box.add(id, { stage: 'error', code: 'code-' + i });
  `);
  assert.deepEqual(events.map(event => event.code), Array.from({ length: 52 }, (_, i) => 'code-' + i));
  assert.equal(omittedErrors, undefined);
});

test('error 摘要放不下时先缩短字段，再省略中间并写明条数', async t => {
  const { events, omittedErrors } = await oversized(t, `
    const id = box.open({});
    const long = '\\u0001'.repeat(60);
    for (let i = 0; i < 1100; i++) box.add(id, { stage: 'error', status: i, code: long, layer: long, during: long, text: long });
  `, 60_000);
  assert.equal(events[0].text.length, 40);
  assert.ok(omittedErrors > 0);
  assert.equal(events.length + omittedErrors, 1100);
  assert.deepEqual([events[0].status, events.at(-1).status], [0, 1099]);
});

test('版本字段是超大对象时记录仍不超过上限', async t => {
  const { versions } = await oversized(t, `
    box.open({}, Object.fromEntries(Array.from({ length: 100_000 }, (_, i) => ['k' + i, i])));
  `);
  assert.deepEqual(versions, { plugin: manifest.version });
});

test('网络捕获只留白名单字段，完成时与 DOM 逐字比较，正文截断过就不比', async t => {
  const root = await state(t);
  const box = blackbox(root);
  // 同一毫秒内开的轮，目录先后不定，按轮次 ID 取。
  const read = id => records(root).find(record => record.turn === id);
  const network = { status: 'captured', http: 200, cid: 'c', completed: true, text: '甲😀乙', thoughts: '想', bytes: 9, truncated: false };
  const id = box.open({});
  box.add(id, { stage: 'send', network: { status: 'armed', requests: 0 } });
  assert.deepEqual(read(id).networkResponse.body, { status: 'armed', requests: 0 });
  box.add(id, { stage: 'complete', answer: '甲😀丙丁', network: { ...network, requestBody: 'private', headers: { cookie: 'private' }, http: '200' } });
  const { http, ...rest } = network;
  assert.deepEqual(read(id).networkResponse, { type: 'google-network-response', sensitive: true, body: rest });
  assert.deepEqual(read(id).networkComparison, { type: 'network-dom-comparison', sensitive: true, same: false,
    lengths: { network: 4, dom: 5 }, at: 3, network: '甲😀乙', dom: '甲😀丙丁' });
  assert.ok(read(id).events.every(event => !('network' in event)));
  assert.doesNotMatch(JSON.stringify(read(id)), /private/);

  const long = box.open({});
  const same = '同'.repeat(100);
  box.add(long, { stage: 'complete', answer: same + '尾', network: { ...network, text: same } });
  const { at, network: web, dom } = read(long).networkComparison;
  assert.deepEqual([at, web, dom], [100, '同'.repeat(40), '同'.repeat(40) + '尾']);
  for (const change of [{ truncated: true }, { status: 'truncated', truncated: true }, { completed: false }, { status: 'ambiguous' },
    { text: undefined }, { text: 7 }, { text: ['数组'] }]) {
    const cut = box.open({});
    box.add(cut, { stage: 'complete', answer: '全文', network: { ...network, ...change } });
    const record = read(cut);
    assert.equal(record.networkComparison, null);
    assert.deepEqual([record.answer.text, stages(record)], ['全文', ['complete']]);
  }
});

test('记下本轮选的来源和退回原因，交付网络正文时回答一栏仍是 DOM 读数', async t => {
  const root = await state(t);
  const box = blackbox(root);
  const tab = { id: 'a', href: 'https://gemini.google.com/app' };
  const run = (complete, delivery) => {
    const turns = new Turns(event => box.add(event.turn, event));
    const id = box.open({});
    assert.equal(records(root).find(record => record.turn === id).delivery, null);
    turns.begin(id);
    turns.command('start_completion', 2, tab);
    turns.accept({ body: { tabId: 'a', href: tab.href, behaviour: 'message_completed', id: 2, ...complete,
      trace: [{ at: Date.now(), stage: 'complete', id: 2, answer: '- 甲', delivery }] } }, {}, () => {}, tab, new Map());
    const { answer, delivery: saved, events } = records(root).find(record => record.turn === id);
    assert.ok(events.every(event => !('delivery' in event)));
    return [answer.text, saved];
  };
  assert.deepEqual(run({ finalText: '* 甲', source: 'network' }, { source: 'network', text: '不该记下' }), ['- 甲', { source: 'network' }]);
  const dom = { source: 'dom', reason: 'incomplete', detail: 'still_open' };
  assert.deepEqual(run({ finalText: '- 甲' }, dom), ['- 甲', dom]);
});

test('单轮超限时先截网络思考和网络正文并标明截断，回答和对比结果保留', async t => {
  const root = await state(t);
  const box = blackbox(root);
  const id = box.open({});
  const text = '文'.repeat(300_000), answer = '答'.repeat(100_000);
  box.add(id, { stage: 'complete', answer, network: { status: 'captured', completed: true, text, thoughts: '想'.repeat(300_000), truncated: false } });
  const [record] = records(root);
  assert.ok(statSync(join(root, 'blackbox', folders(root)[0], 'record.json')).size <= 1024 * 1024);
  const { body } = record.networkResponse;
  assert.deepEqual([record.truncated, body.truncated, body.thoughts], [true, true, '']);
  assert.ok(body.text.length > 200_000 && body.text.length < text.length);
  assert.equal(record.answer.text, answer);
  assert.deepEqual(record.networkComparison.lengths, { network: text.length, dom: answer.length });
});

test('下行原始帧超限时最先截，留最近的，正文完整；认领依据只存摘要', async t => {
  const root = await state(t);
  const box = blackbox(root);
  const id = box.open({});
  const text = '文'.repeat(100_000), frames = '帧'.repeat(500_000) + '尾';
  box.add(id, { stage: 'complete', answer: text, network: { status: 'captured', completed: true, text, truncated: false,
    transport: 'graphql', claim: { subscription: '订阅', turn: '轮次', sid: 'private' }, frames } });
  const [{ truncated, networkResponse: { body }, networkComparison }] = records(root);
  assert.deepEqual([truncated, body.truncated, body.text, networkComparison.same], [true, false, text, true]);
  assert.ok(body.frames.length > 100_000 && body.frames.length < frames.length && body.frames.endsWith('尾'));
  assert.deepEqual(Object.keys(body.claim), ['subscription', 'turn']);
  assert.match(body.claim.turn, /^[a-f0-9]{16}$/);
  assert.doesNotMatch(JSON.stringify(body), /订阅|轮次|private/);
});

test('超过 100 轮、32 MiB 或 7 天时淘汰最旧的', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const root = await state(t);
  let now = Date.now();
  const open = (box, entry) => { t.mock.timers.setTime(++now); return box.open({ entry }); };
  const ended = (box, entry) => box.finish(open(box, entry), { result: 'completed' });
  const entries = () => records(root).map(record => record.entry);
  const box = blackbox(root);
  for (let i = 0; i < 103; i++) ended(box, i);
  assert.deepEqual(entries(), Array.from({ length: 100 }, (_, i) => i + 3));

  clearBlackbox(root);
  for (let i = 0; i < 35; i++) {
    const id = open(box, i);
    box.add(id, { stage: 'answer', answer: 'x'.repeat(1_100_000) });
    box.finish(id, { result: 'completed' });
  }
  const total = folders(root).reduce((sum, name) => sum + statSync(join(root, 'blackbox', name, 'record.json')).size, 0);
  assert.ok(total <= 32 * 1024 * 1024);
  assert.equal(entries().length, 32);
  assert.equal(entries()[0], 3);

  clearBlackbox(root);
  ended(box, 'old');
  now += 6 * 24 * 60 * 60_000;
  ended(box, 'recent');
  now += 24 * 60 * 60_000;
  box.prune();
  assert.deepEqual(entries(), ['old', 'recent']);
  t.mock.timers.setTime(now + 1000);
  box.prune();
  assert.deepEqual(entries(), ['recent']);
});

test('结束后迟到的写入让记录变大时，总量上限照样生效', async t => {
  const root = await state(t);
  const box = blackbox(root);
  const ids = Array.from({ length: 34 }, () => {
    const id = box.open({});
    box.finish(id, { result: 'cancelled' });
    return id;
  });
  // 只靠结束后的事件增长，不再开新轮。缓存里是最后 8 轮。
  const total = () => folders(root).reduce((sum, name) =>
    sum + statSync(join(root, 'blackbox', name, 'record.json')).size, 0);
  for (const id of ids.slice(-8)) box.add(id, { stage: 'cancel', answer: 'x'.repeat(1_100_000) });
  assert.equal(records(root).length, 34);
  const big = blackbox(root);
  for (let i = 0; i < 30; i++) {
    const id = big.open({});
    big.finish(id, { result: 'completed' });
    big.add(id, { stage: 'cancel', answer: 'x'.repeat(1_100_000) });
    assert.ok(total() <= 32 * 1024 * 1024);
  }
});

test('主轮生成中连续来上百个 409，主轮的回答和结局照常写入', async t => {
  const root = await state(t);
  const started = Promise.withResolvers(), finish = Promise.withResolvers();
  const app = await bridge(t, root, async ({ res, post, send }) => {
    send(61);
    started.resolve();
    await finish.promise;
    post({ behaviour: 'message_completed', id: 61, finalText: '主轮回答' });
    stream(res);
    res.end(frame({ content: '主轮回答' }) + frame({}, 'stop') + done);
  });
  const main = app.chat();
  await started.promise;
  for (let i = 0; i < 101; i++) assert.equal((await app.chat()).status, 409);
  finish.resolve();
  await (await main).text();
  const all = records(root);
  assert.equal(all.length, 100);
  const [record] = all.filter(item => item.outcome.result === 'completed');
  check(record, 'completed');
  assert.equal(record.answer.text, '主轮回答');
  assert.ok(stages(record).includes('completed'));
});

test('页面事件按类型投影：只留白名单字段，类型未知、时间无效的整条拒收，原请求照常处理', async t => {
  const root = await state(t);
  const box = blackbox(root);
  const turns = new Turns(event => box.add(event.turn, event));
  const tab = { id: 'a', href: 'https://gemini.google.com/app' };
  turns.begin(box.open({}));
  turns.command('start_completion', 5, tab);
  const bad = [null, 7, { stage: 'send', id: 5, at: '昨天' }, { stage: 'send', id: 5, at: 1e20 },
    { stage: 'request', id: 5 }, { stage: 'toString', id: 5 }, { stage: { toString: null, valueOf: null }, id: 5 }];
  const extra = { stage: 'error', id: 5, at: 1000, text: '原文', layer: 'bridge', cookie: 'private', html: 'private',
    status: 'private', tab: 'private', turn: 'private', version: 3, answer: { text: 'private' },
    dom: { model: 'Neon 高', html: 'private', count: 'private', nodes: [{ role: 'answer', text: 'private' }] } };
  let passed = false;
  turns.accept({ body: { tabId: 'a', href: tab.href, behaviour: 'message_stream', id: 5, delta: '', trace: [...bad, extra] } },
    { sendStatus: assert.fail }, () => { passed = true; }, tab, new Map());
  assert.ok(passed);
  const [record] = records(root);
  assert.deepEqual(stages(record), ['error', 'command']);
  assert.deepEqual(record.events[0], { at: new Date(1000).toISOString(), stage: 'error', id: 5, source: 'page',
    dom: { model: 'Neon 高', nodes: [{ role: 'answer' }] }, text: '原文', layer: 'bridge', during: 'command' });
  assert.equal(record.answer, null);
  assert.doesNotMatch(JSON.stringify(record), /private/);
  // 模块入口自己也拒收。request 是模块自己的事件，页面才不能发。
  for (const event of [...bad.filter(event => event?.stage !== 'request'), { stage: 'error', at: NaN }])
    box.add(record.turn, event);
  assert.equal(records(root)[0].events.length, 2);
});

test('记录回调抛错不影响网关处理请求，也不让模块进程的事件通道中断', async () => {
  const turns = new Turns(() => { throw Error('记录失败'); });
  const tab = { id: 'a', href: 'https://gemini.google.com/app' };
  turns.begin('one');
  turns.command('start_completion', 5, tab);
  turns.take([{ command: 'start_completion', id: 5 }]);
  let passed = false;
  turns.accept({ body: { tabId: 'a', href: tab.href, behaviour: 'message_completed', id: 5,
    trace: [{ stage: 'complete', id: 5 }] } }, { sendStatus: assert.fail }, () => { passed = true; }, tab, new Map());
  assert.ok(passed);
  assert.equal(turns.completedId, 5);
  assert.equal(turns.errorFrame(Error('private'), false).message, '网页桥生成失败');

  const child = { exited: new Promise(() => {}), stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), kill() {} };
  const seen = [];
  supervise({ spawn: () => child }, (turn, event) => {
    seen.push(event.stage);
    throw Error('记录失败');
  });
  child.stdout.write('/' + randomUUID() + '\nnull\n{"stage":"claim"}\n{"stage":"ack"}\n');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, ['claim', 'ack']);
});

test('推理强度只记核对过、实际采用的值', async t => {
  const root = await state(t);
  const app = await bridge(t, root, ({ res }) => {
    stream(res);
    res.end(frame({ content: '答' }) + frame({}, 'stop') + done);
  });
  await (await app.chat(undefined, { reasoning_effort: '不该记下的原始值' })).text();
  await (await app.chat(undefined, { model: 'gemini-web-neon', reasoning_effort: 'high' }, undefined, '/owner/v1')).text();
  assert.equal((await app.chat(undefined, { model: 'gemini-web-neon', reasoning_effort: '不该记下的原始值' },
    undefined, '/owner/v1')).status, 400);
  const all = records(root);
  const efforts = all.map(record => record.events.find(event => event.stage === 'request')?.effort);
  assert.deepEqual(efforts.filter(Boolean), ['high']);
  assert.doesNotMatch(JSON.stringify(all), /不该记下/);
});

test('插件运行期间定时按期限淘汰，关闭托管后照做', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.UTC(2026, 0, 1) });
  const root = await state(t);
  const seed = blackbox(root);
  seed.finish(seed.open({}), { result: 'completed' });
  let change;
  const exit = Promise.withResolvers();
  t.after(deactivate);
  await activate({
    plugin: { state: root },
    spawn: () => ({ exited: exit.promise, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      kill() { this.stdout.end(); exit.resolve(); } }),
    settings: { get: async () => ({ 'gemini-bridge.managed': true }), onChange(cb) { change = cb; return { dispose() {} }; } },
    modelServices: { registerLocal() { return { dispose() {} }; } },
  });
  await change({});
  t.mock.timers.tick(7 * 24 * 60 * 60_000);
  assert.equal(folders(root).length, 1);
  t.mock.timers.tick(60 * 60_000);
  assert.equal(folders(root).length, 0);
});

test('资源记录提供条数和环境设置中的清除按钮，清除只删黑匣子，正在写的旧记录不会复活', async t => {
  const root = await state(t);
  writeFileSync(join(root, 'auto-connect-id'), 'keep');
  const box = blackbox(root);
  const id = box.open({});
  const resource = () => JSON.parse(execFileSync(process.execPath, [script('status.mjs')], { encoding: 'utf8',
    env: { ...process.env, CODA_PLUGIN_STATE: root, CODA_PLUGIN_SETTINGS: '{}' } }))[0].spec.resources[0];
  assert.deepEqual(resource().values.at(-1), { label: '运行记录', value: '1 条' });
  const button = resource().buttons.at(-1);
  assert.equal(button.label, '清除运行记录');
  execFileSync(process.execPath, [script('act.mjs')], { input: JSON.stringify(button),
    env: { ...process.env, CODA_PLUGIN_STATE: root } });
  assert.deepEqual(readdirSync(root), ['auto-connect-id']);
  box.add(id, { stage: 'answer' });
  box.finish(id, { result: 'completed' });
  assert.deepEqual(readdirSync(root), ['auto-connect-id']);
  assert.equal(resource().values.length, 1);
  const next = box.open({});
  box.add(id, { stage: 'answer' });
  assert.deepEqual(records(root).map(record => record.turn), [next]);
});

test('另一线程不停清除时持续写入，不抛错、不留半截文件', async t => {
  const root = await state(t);
  const stop = new Int32Array(new SharedArrayBuffer(4));
  const worker = new Worker(`
    const { workerData, parentPort } = require('node:worker_threads');
    import(workerData.module).then(({ clearBlackbox }) => {
      parentPort.postMessage('ready');
      let count = 0;
      while (!Atomics.load(workerData.stop, 0)) { clearBlackbox(workerData.root); count++; }
      parentPort.postMessage(count);
    });
  `, { eval: true, workerData: { root, stop, module: new URL('file://' + script('blackbox.mjs')).href } });
  await once(worker, 'message');
  const box = blackbox(root);
  for (let i = 0; i < 300; i++) {
    const id = box.open({});
    box.add(id, { stage: 'answer', answer: 'x'.repeat(10_000) });
    box.finish(id, { result: 'completed' });
  }
  Atomics.store(stop, 0, 1);
  const [count] = await once(worker, 'message');
  assert.ok(count > 0);
  if (existsSync(join(root, 'blackbox'))) for (const name of folders(root)) {
    const file = join(root, 'blackbox', name, 'record.json');
    if (existsSync(file)) JSON.parse(readFileSync(file, 'utf8'));
  }
  assert.ok(readdirSync(root).every(name => !name.includes('cleared')));
});

test('写盘失败只在状态里报告，回复和结局不变、不重发', async t => {
  const root = await state(t);
  writeFileSync(join(root, 'blackbox'), '占住目录');
  let sends = 0;
  const app = await bridge(t, root, ({ res, send }) => {
    sends++;
    send(51);
    stream(res);
    res.end(frame({ content: '回答' }) + frame({}, 'stop') + done);
  });
  const reply = await app.chat();
  assert.equal(reply.status, 200);
  assert.equal(await reply.text(), frame({ content: '回答' }) + frame({}, 'stop') + done);
  assert.equal(sends, 1);
  assert.match(summary(root).error, /ENOTDIR|EEXIST/);
});

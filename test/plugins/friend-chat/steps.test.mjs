// 代发能力的步骤脚本（plugins/friend-chat/scripts）：照 Coda 起步骤的方式跑，`coda` 命令行换成记下参数、按配置答复的替身。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hasSendGrant, saveSendGrant } from '../../../plugins/friend-chat/lib/grants.mjs';
import { pluginEnv, run } from '../command.mjs';
import { author } from './host.mjs';

const [ME, PEER, OTHER] = ['a', 'b', 'c'].map(author);
const RECORD = '00000000-0000-4000-8000-000000000001';
const THREAD = 'thread-1';
const view = (extra = {}) => ({ recordId: RECORD, address: `coda://sessions/${RECORD}`, title: '小乙 · 7a7a', machineId: 'm1', machineName: 'Mac mini', state: 'active', reason: null,
  sender: { id: ME, name: '我' }, peer: { id: PEER, name: '小乙' }, ...extra });
const ok = value => ({ stdout: JSON.stringify(value) });
const resolved = (extra) => ({ 'resolve-session': ok({ session: view(extra) }) });
const POSTED = { call: ok({ message: { id: 'evt-1', cursor: 7 } }) };

// 一个步骤的运行现场：状态目录、GITHUB_OUTPUT、替身 coda 的调用记录。
function scene(t) {
  const dir = mkdtempSync(join(tmpdir(), 'friend-chat-step-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin'), state = join(dir, 'state'), output = join(dir, 'output'), log = join(dir, 'calls');
  mkdirSync(bin); writeFileSync(output, ''); writeFileSync(log, '');
  writeFileSync(join(bin, 'coda'), `#!${process.execPath}
const fs = require('fs'), argv = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_CODA_LOG, JSON.stringify(argv) + '\\n');
const conf = JSON.parse(process.env.FAKE_CODA), one = conf[argv[0] === 'self' ? argv[1] : argv[0]];
if (!one) { process.stderr.write('没有配置的调用'); process.exit(3); }
if (one.stdout !== undefined) process.stdout.write(one.stdout);
if (one.stderr) process.stderr.write(one.stderr);
process.exit(one.code ?? 0);
`);
  chmodSync(join(bin, 'coda'), 0o755);
  const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  async function step(name, { coda = {}, ...extra } = {}) {
    const env = pluginEnv('friend-chat', { CODA_PLUGIN_STATE: state, GITHUB_OUTPUT: output, FAKE_CODA: JSON.stringify(coda), FAKE_CODA_LOG: log, CODA_THREAD_ID: THREAD, GITHUB_RUN_ID: 'run-1', ...extra });
    for (const key of Object.keys(extra)) if (extra[key] === undefined) delete env[key];
    env.PATH = `${bin}:${env.PATH}`;
    const before = calls().length;
    writeFileSync(output, '');
    const ended = await run(`node "$CODA_PLUGIN_PATH/scripts/${name}.mjs"`, env);
    return { ...ended, outputs: parseOutputs(readFileSync(output, 'utf8')), calls: calls().slice(before) };
  }
  return { state, step, calls };
}

// 照 GITHUB_OUTPUT 的写法读：`name=value` 与 `name<<边界符` 多行。
function parseOutputs(text) {
  const out = {}, lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const heredoc = /^([^=<]+)<<(.+)$/.exec(lines[i]);
    if (heredoc) {
      const body = [];
      while (++i < lines.length && lines[i] !== heredoc[2]) body.push(lines[i]);
      out[heredoc[1]] = body.join('\n');
    } else if (lines[i]) { const cut = lines[i].indexOf('='); out[lines[i].slice(0, cut)] = lines[i].slice(cut + 1); }
  }
  return out;
}

test('list-sessions：列出全部、按关键词筛选（参数原样交给 coda self）、无匹配时提示先问用户', async t => {
  const { step } = scene(t);
  const two = [view(), view({ recordId: '00000000-0000-4000-8000-000000000002', machineName: 'Mac Studio' })];
  const all = await step('list-sessions', { PAYLOAD: JSON.stringify({ query: '' }), coda: { 'list-sessions': ok({ sessions: two }) } });
  assert.equal(all.code, 0, all.stderr);
  assert.deepEqual(all.calls, [['self', 'list-sessions', '{}']]);
  assert.equal(all.outputs.count, '2');
  assert.deepEqual(JSON.parse(all.outputs.sessions), two);
  assert.match(all.outputs.message, /2 条候选.*先问用户/);

  const one = await step('list-sessions', { PAYLOAD: JSON.stringify({ query: ' 小乙 ' }), coda: { 'list-sessions': ok({ sessions: [two[0]] }) } });
  assert.deepEqual(one.calls, [['self', 'list-sessions', '{"query":"小乙"}']]);
  assert.equal(one.outputs.count, '1');
  assert.match(one.outputs.message, /只有 1 条候选.*00000000-0000-4000-8000-000000000001.*friend-chat-send/);

  const none = await step('list-sessions', { PAYLOAD: JSON.stringify({ query: '没有这人' }), coda: { 'list-sessions': ok({ sessions: [] }) } });
  assert.equal(none.outputs.count, '0');
  assert.equal(none.outputs.sessions, '[]');
  assert.match(none.outputs.message, /没有匹配.*先问用户/);

  const gone = await step('list-sessions', { PAYLOAD: JSON.stringify({ query: '' }), coda: { 'list-sessions': ok({ sessions: [view({ state: 'unreachable', reason: '证书过期' })] }) } });
  assert.match(gone.outputs.message, /不能发.*证书过期/);
});

test('list-sessions：多行与特殊字符的标题经随机边界符的 heredoc 原样写出；查询失败让步骤失败', async t => {
  const { step } = scene(t);
  const nasty = view({ title: '甲\n乙 =x<<EOF\nEOF\nCODA_END' });
  const done = await step('list-sessions', { PAYLOAD: JSON.stringify({ query: null }), coda: { 'list-sessions': ok({ sessions: [nasty] }) } });
  assert.equal(done.code, 0, done.stderr);
  assert.deepEqual(JSON.parse(done.outputs.sessions), [nasty]);
  assert.equal(done.outputs.count, '1');
  assert.match(done.outputs.message, /甲\n乙 =x<<EOF\nEOF\nCODA_END/);

  const failed = await step('list-sessions', { PAYLOAD: JSON.stringify({ query: null }), coda: { 'list-sessions': { code: 1, stderr: 'forbidden: 无权' } } });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /forbidden: 无权/);
  const garbled = await step('list-sessions', { PAYLOAD: JSON.stringify({ query: null }), coda: { 'list-sessions': { stdout: 'not json' } } });
  assert.equal(garbled.code, 1);
});

const preflight = (s, { record = RECORD, text = '你好', ...extra } = {}) => s.step('send-preflight', { PAYLOAD: JSON.stringify({ record, text }), coda: resolved(), ...extra });

test('send-preflight：缺会话 ID、目标不存在或不可用都拒绝（ok=false、不弹卡）', async t => {
  const s = scene(t);
  const noThread = await preflight(s, { CODA_THREAD_ID: undefined });
  assert.equal(noThread.code, 0, noThread.stderr);
  assert.deepEqual([noThread.outputs.ok, noThread.outputs.allowed], ['false', 'false']);
  assert.match(noThread.outputs.reason, /不在会话里/);
  assert.deepEqual(noThread.calls, [], '不去查目标');
  const emptyThread = await preflight(s, { CODA_THREAD_ID: '' });
  assert.equal(emptyThread.outputs.ok, 'false');

  const missing = await preflight(s, { coda: { 'resolve-session': { code: 1, stderr: 'not_found: 没有这个好友对话（effects: none）' } } });
  assert.equal(missing.code, 0);
  assert.equal(missing.outputs.ok, 'false');
  assert.match(missing.outputs.reason, /没有这个好友对话/);
  assert.deepEqual(missing.calls, [['self', 'resolve-session', JSON.stringify({ record: RECORD, requireActive: true })]]);

  const inactive = await preflight(s, { coda: resolved({ state: 'unreachable', reason: '对方已解除好友' }) });
  assert.equal(inactive.outputs.ok, 'false');
  assert.match(inactive.outputs.reason, /对方已解除好友/);

  const noState = await preflight(s, { CODA_PLUGIN_STATE: undefined });
  assert.equal(noState.outputs.ok, 'false');
});

test('send-preflight：空、超长的文本在弹卡前拒绝；确认卡放不下的文本只有免确认时才放行', async t => {
  const s = scene(t);
  for (const text of ['', 'x'.repeat(60_000)]) {
    const refused = await preflight(s, { text });
    assert.equal(refused.code, 0, refused.stderr);
    assert.equal(refused.outputs.ok, 'false', JSON.stringify(text.slice(0, 5)));
    assert.ok(refused.outputs.reason);
  }
  const long = 'x'.repeat(20_000), blank = ' \n ';
  for (const text of [long, blank]) {
    const refused = await preflight(s, { text });
    assert.equal(refused.outputs.ok, 'false');
    assert.match(refused.outputs.reason, /确认卡/);
  }
  await saveSendGrant(s.state, { threadId: THREAD, recordId: RECORD, senderId: ME, peerId: PEER, now: 1 });
  const granted = await preflight(s, { text: long });
  assert.deepEqual([granted.outputs.ok, granted.outputs.allowed], ['true', 'true']);
});

test('send-preflight：无授权要确认；授权只对同一会话、记录、发件身份与对端公钥生效', async t => {
  const s = scene(t);
  const first = await preflight(s);
  assert.equal(first.code, 0, first.stderr);
  assert.deepEqual(first.outputs, { ok: 'true', allowed: 'false', threadId: THREAD, recordId: RECORD, title: '小乙 · 7a7a', machine: 'Mac mini',
    senderId: ME, senderName: '我', peerId: PEER, peerName: '小乙', reason: '' });

  await saveSendGrant(s.state, { threadId: THREAD, recordId: RECORD, senderId: ME, peerId: PEER, now: 1 });
  assert.equal((await preflight(s)).outputs.allowed, 'true');
  assert.equal((await preflight(s, { text: '另一条' })).outputs.allowed, 'true', '授权不绑文本');

  const back = [
    ['换会话', { CODA_THREAD_ID: 'thread-2' }],
    ['换机器（另一条记录）', { coda: resolved({ recordId: '00000000-0000-4000-8000-000000000002' }), record: '00000000-0000-4000-8000-000000000002' }],
    ['换发件身份', { coda: resolved({ sender: { id: OTHER, name: '我' } }) }],
    ['换对端公钥', { coda: resolved({ peer: { id: OTHER, name: '小乙' } }) }],
  ];
  for (const [what, extra] of back) {
    const result = await preflight(s, extra);
    assert.deepEqual([result.outputs.ok, result.outputs.allowed], ['true', 'false'], what);
  }
});

test('send-grant：只用宿主的会话 ID 与预检固化的值写授权，缺会话 ID 报错且不写', async t => {
  const s = scene(t);
  const env = { RECORD_ID: RECORD, SENDER_ID: ME, PEER_ID: PEER, EXPECTED_THREAD_ID: THREAD };
  const noThread = await s.step('send-grant', { ...env, CODA_THREAD_ID: undefined });
  assert.equal(noThread.code, 1);
  assert.match(noThread.stderr, /不在会话里/);
  assert.equal(await hasSendGrant(s.state, { threadId: THREAD, recordId: RECORD, senderId: ME, peerId: PEER }), false);

  // 预检发起会话与当前会话不一致（如被另一会话原地 resume），或没有预检会话，都不落盘授权。
  for (const [what, extra] of [['会话不一致', { CODA_THREAD_ID: 'thread-2' }], ['缺预检会话', { EXPECTED_THREAD_ID: undefined }], ['预检会话为空', { EXPECTED_THREAD_ID: '' }]]) {
    const refused = await s.step('send-grant', { ...env, ...extra });
    assert.equal(refused.code, 1, what);
    assert.match(refused.stderr, /当前会话与预检发起会话不一致，拒绝写入免确认授权，请在当前会话重新发起/, what);
    for (const threadId of [THREAD, 'thread-2']) assert.equal(await hasSendGrant(s.state, { threadId, recordId: RECORD, senderId: ME, peerId: PEER }), false, what);
  }

  const done = await s.step('send-grant', env);
  assert.equal(done.code, 0, done.stderr);
  const key = { threadId: THREAD, recordId: RECORD, senderId: ME, peerId: PEER };
  assert.equal(await hasSendGrant(s.state, key), true);
  assert.equal(await hasSendGrant(s.state, { ...key, threadId: 'thread-2' }), false);
  assert.equal(await hasSendGrant(s.state, { ...key, peerId: OTHER }), false);
});

const execute = (s, { text = '你好', ...extra } = {}) => s.step('send-execute', { RECORD_ID: RECORD, SENDER_ID: ME, PEER_ID: PEER, EXPECTED_THREAD_ID: THREAD, TITLE: '小乙 · 7a7a', MACHINE: 'Mac mini', PAYLOAD: JSON.stringify({ text }), coda: { ...resolved(), ...POSTED }, ...extra });
const callId = runId => { const h = createHash('sha256').update(`friend-chat-send/call\n${runId}`).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`; };

test('send-execute：发出前复核，稳定的 --id 由运行 ID 派生，成功时给出消息 ID 与游标，正文逐字透传', async t => {
  const s = scene(t);
  const text = '第一行\n  "引号" $HOME `x` \\n 末行 😀\n';
  const sent = await execute(s, { text });
  assert.equal(sent.code, 0, sent.stderr);
  assert.deepEqual(sent.calls, [
    ['self', 'resolve-session', JSON.stringify({ record: RECORD, requireActive: true })],
    ['call', 'coda/session@1', RECORD, 'post', JSON.stringify({ text }), '--id', callId('run-1')]]);
  assert.match(callId('run-1'), /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.deepEqual(sent.outputs, { result: 'sent', effects: 'sent', recordId: RECORD, title: '小乙 · 7a7a', machine: 'Mac mini', messageId: 'evt-1', cursor: '7', reason: '', message: sent.outputs.message });
  assert.match(sent.outputs.message, /已发送/);
  assert.deepEqual(JSON.parse(sent.calls[1][4]), { text });

  // 同一次运行再来（resume）调用 ID 不变，换运行才变。
  const again = await execute(s, { text });
  assert.equal(again.calls.at(-1).at(-1), callId('run-1'));
  const other = await execute(s, { GITHUB_RUN_ID: 'run-2' });
  assert.equal(other.calls.at(-1).at(-1), callId('run-2'));
  assert.notEqual(callId('run-1'), callId('run-2'));
});

test('send-execute：缺运行 ID，或发送前复核发现目标失格、换了身份或换了收件人，一律 failed 且不调 post', async t => {
  const s = scene(t);
  const cases = [
    ['缺运行 ID', { GITHUB_RUN_ID: undefined }, /GITHUB_RUN_ID/],
    ['会话不一致', { CODA_THREAD_ID: 'thread-2' }, /当前会话与预检发起会话不一致，未发送，请在当前会话重新发起并确认/],
    ['缺预检会话', { EXPECTED_THREAD_ID: undefined }, /当前会话与预检发起会话不一致/],
    ['预检会话为空', { EXPECTED_THREAD_ID: '' }, /当前会话与预检发起会话不一致/],
    ['缺当前会话', { CODA_THREAD_ID: undefined }, /当前会话与预检发起会话不一致/],
    ['查不到', { coda: { 'resolve-session': { code: 1, stderr: 'not_found: 没有这个好友对话' } } }, /发送前复核失败.*没有这个好友对话/],
    ['不可用', { coda: { 'resolve-session': { code: 1, stderr: 'invalid_state: 证书过期' } } }, /证书过期/],
    ['换发件身份', { coda: resolved({ sender: { id: OTHER, name: '我' } }) }, /发送前复核失败/],
    ['换收件人', { coda: resolved({ peer: { id: OTHER, name: '小乙' } }) }, /发送前复核失败/],
    ['不再 active', { coda: resolved({ state: 'unreachable' }) }, /发送前复核失败/],
  ];
  for (const [what, extra, reason] of cases) {
    const result = await execute(s, extra);
    assert.equal(result.code, 0, `${what}：${result.stderr}`);
    assert.equal(result.outputs.result, 'failed', what);
    assert.equal(result.outputs.effects, 'none', what);
    assert.match(result.outputs.reason, reason, what);
    assert.ok(!result.calls.some(call => call[0] === 'call'), `${what}：不该发`);
    if (/会话/.test(what)) assert.deepEqual(result.calls, [], `${what}：连复核都不查`);
  }
});

test('send-execute：post 明确标了 effects: none 才算 failed；其余失败、缺标记、回包异常都是结果未知', async t => {
  const s = scene(t);
  const post = call => ({ ...resolved(), call });
  const none = await execute(s, { coda: post({ code: 1, stderr: 'invalid_state: 对方不可达（effects: none）' }) });
  assert.deepEqual([none.outputs.result, none.outputs.effects], ['failed', 'none']);
  assert.match(none.outputs.reason, /对方不可达/);

  const unknowns = [
    ['effects: unknown', { code: 1, stderr: 'interrupted: 连接断开（effects: unknown）' }],
    ['没有 effects 标记', { code: 1, stderr: 'timeout: 等待超时' }],
    ['无输出的失败', { code: 1 }],
    ['0 退出但不是 JSON', { stdout: 'ok' }],
    ['缺 message', { stdout: '{}' }],
    ['缺 cursor', { stdout: JSON.stringify({ message: { id: 'e' } }) }],
    ['缺 id', { stdout: JSON.stringify({ message: { cursor: 1 } }) }],
  ];
  for (const [what, reply] of unknowns) {
    const result = await execute(s, { coda: post(reply) });
    assert.equal(result.code, 0, what);
    assert.deepEqual([result.outputs.result, result.outputs.effects], ['unknown', 'unknown'], what);
    assert.match(result.outputs.message, /结果未知.*核对.*不要换新请求盲目重发/, what);
    assert.equal(result.outputs.messageId, '', what);
  }
});

test('含 \\u0000 等控制字符的合法正文经 PAYLOAD 的 JSON 完整透传：预检放行，发出的正文逐字相同', async t => {
  const s = scene(t);
  const text = 'a\u0000b\u0001\n\t"\\末';
  const checked = await preflight(s, { text });
  assert.equal(checked.code, 0, checked.stderr);
  assert.deepEqual([checked.outputs.ok, checked.outputs.allowed], ['true', 'false']);
  const sent = await execute(s, { text });
  assert.equal(sent.outputs.result, 'sent');
  assert.equal(JSON.parse(sent.calls[1][4]).text, text);
});

test('群会话记录（含两人群）的 UUID：resolve-session 答 not_found，预检拒绝、执行 failed 且不调 post', async t => {
  const s = scene(t);
  const group = '00000000-0000-4000-8000-000000000009', notFound = { 'resolve-session': { code: 1, stderr: 'not_found: 没有这个好友对话（effects: none）' } };
  const refused = await preflight(s, { record: group, coda: notFound });
  assert.deepEqual([refused.outputs.ok, refused.outputs.allowed], ['false', 'false']);
  assert.match(refused.outputs.reason, /没有这个好友对话/);
  assert.deepEqual(refused.calls, [['self', 'resolve-session', JSON.stringify({ record: group, requireActive: true })]]);
  const failed = await execute(s, { RECORD_ID: group, coda: { ...notFound, ...POSTED } });
  assert.equal(failed.outputs.result, 'failed');
  assert.match(failed.outputs.reason, /没有这个好友对话/);
  assert.deepEqual(failed.calls.map(call => call[0]), ['self'], '没有调 post');
});

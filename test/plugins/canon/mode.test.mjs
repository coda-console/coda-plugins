// 输入框模式 /canon：提示词的内容，说明什么时候给会话，停用时放掉全部登记；清单里的声明与角色模板对得上。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { contributionProblem, SCHEMAS } from '@coda-console/protocol/validate';
import { activate, deactivate } from '../../../plugins/canon/main.mjs';
import { MODE, OFF, on, rolesOf } from '../../../plugins/canon/mode.mjs';
import { PLUGIN } from './engine.mjs';

const roles = [{ role: 'verify', who: { agent: 'checker', model: 'm1', effort: 'high', mode: 'agent', options: { tier: 'fast' } }, when: '查线上问题' }, { role: 'code', who: { agent: 'coda://agents/one' } }];
const other = [{ role: 'code', who: { agent: 'writer' } }];
afterEach(deactivate);

test('提示词：二十来行，说清分工与何时开流程，两类角色各列一段，没配的写明沿用自己的', () => {
  const full = on(roles);
  for (const text of ['持续生效到收到关闭通知', '用户的明确指示优先', '主会话负责界定问题', '无需启动工作流', '`spawn`', '先结论，后证据', '由执行者按需选择验证手段', '在原会话追问', '重试或换人',
    '发起 `canon` 流程', '`confirm: true`', '意图三段', '留在对话里', '「交上改动」', 'PR 正文', '自动复用 `verify` 角色', '回到同一张卡', '由机主批准合并', '合并策略自动合并']) assert.ok(full.includes(text), text);
  assert.doesNotMatch(full, /develop|deliver|处理卡|登记/);
  assert.match(full, /`code`（写代码）：\n- agent=coda:\/\/agents\/one\n`verify`（调研／核验）：\n- agent=checker model=m1 effort=high mode=agent options=\{"tier":"fast"\}：查线上问题$/);
  assert.match(on([]), /`code`（写代码）：未配置，沿用当前会话自身的 Agent 与模型。\n`verify`（调研／核验）：未配置，沿用/);
  assert.ok(full.split('\n').length <= 30);
  for (const text of [full, OFF]) assert.doesNotMatch(text, /严禁|禁止|不得|绝不|绝对|不要|切勿|undefined/);
  assert.deepEqual([rolesOf(undefined), rolesOf({ roles: 'x' }), rolesOf({ roles: [null, { role: 'code' }, other[0]] })], [[], [], other]);
});

test('清单：/canon 是唯一的模式，角色按模板预填，两处角色的枚举相同，模式说明与开场说明不堆禁令', () => {
  const manifest = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8')), { composerModes, configuration, instructions } = manifest.contributes;
  assert.equal(contributionProblem(SCHEMAS['composer-modes.json'], manifest, 'composerModes', PLUGIN), null);
  assert.deepEqual(composerModes.map(mode => [`${manifest.id}/${mode.id}`, mode.in]), [[MODE, ['session', 'new']]]);
  const { items, presets } = composerModes[0].parameters.properties.roles, table = configuration.properties['canon.templates'];
  assert.deepEqual([presets, table.default, table.items.required, items.required], [{ from: 'canon.templates', by: 'template' }, [], ['template', 'role', 'who'], ['role', 'who']]);
  const columns = ({ properties }) => Object.entries(properties).map(([id, { order, ...column }]) => [id, column]);
  assert.deepEqual(columns(table.items).slice(1), columns(items));
  assert.deepEqual(items.properties.role.enum, ['code', 'verify']);
  assert.ok(manifest.files.includes('mode.mjs'));
  assert.deepEqual(manifest.uses['coda/composer@1'], ['read']);
  assert.doesNotMatch(`${instructions}${composerModes[0].hint}`, /严禁|禁止|不得|绝不/);
});

const event = (id, { sent = 0, compactions = 0, list = roles, open = true, type = 'MODIFIED' } = {}) => ({ type, id, entry: { kind: 'coda/composer@1', id,
  spec: { ...id.startsWith('new:') ? { project: id.slice(4) } : { thread: id }, modes: [...open ? [{ mode: MODE, values: { roles: list } }] : [], { mode: 'composer/shell', values: {} }] },
  status: { compactions, modes: open ? [{ mode: MODE, sent }] : [] } } });
// replay 是 watch 返回前宿主重放的输入框。
async function rig(replay = []) {
  const watchers = {}, told = [], disposed = [], entries = new Map();
  let submit, rejecting = false;
  const handle = name => ({ dispose: () => { disposed.push(name); } });
  const active = await activate({
    self: { handle: name => handle(name) },
    protocols: { register: (kind, id, handler) => { assert.deepEqual([kind, id], ['coda/submission@1', 'canon']); submit = handler; return handle('submission'); } },
    get: async ({ kind, id }) => { assert.equal(kind, 'coda/composer@1'); return entries.get(id) ?? null; },
    watch: async (kind, handler) => {
      watchers[kind] = handler;
      if (kind === 'coda/composer@1') for (const [id, options] of replay) await handler(event(id, { ...options, type: 'ADDED' }));
      return handle(kind);
    },
    tell: async (thread, text) => { if (rejecting) throw new Error('送不到'); told.push([thread, text]); },
  });
  // record 只改记录，不发事件：两个观察的先后不定。
  const record = (id, options) => { const made = event(id, options); entries.set(id, made.entry); return made; };
  const composer = (id, options) => watchers['coda/composer@1'](record(id, options));
  const turn = (id, running) => watchers.threads({ type: 'MODIFIED', id, object: { id, turn: running ? 't' : null } });
  const round = async id => { await turn(id, true); await turn(id, false); };
  // 只到消息参与者为止：宿主收没收下另说。收下由 composer 报 sent 加一。
  const send = (id, { list = roles, kind = 'message', modes = [], text = '接着做' } = {}) => submit({ spec: { thread: kind === 'message' ? id : undefined, text, attachments: [], quotes: [], defaultTarget: { kind },
    modes: [{ mode: MODE, values: { roles: list }, sent: entries.get(id)?.status.modes.find(({ mode }) => mode === MODE)?.sent ?? 0 }, ...modes] } });
  return { active, watchers, disposed, submit, record, composer, turn, round, send, take: () => told.splice(0), reject: value => { rejecting = value; } };
}

const ON = { tell: [on(roles)] }, NEW = { tell: [on(other)] };

test('首入：说明跟着用户下一条消息带上；没有消息就在一轮结束时补，都只给一次', async () => {
  const r = await rig();
  await r.composer('s1', { type: 'ADDED' });
  assert.deepEqual(r.send('s1'), ON);
  await r.composer('s1', { sent: 1 });
  assert.equal(r.send('s1'), null);
  await r.composer('s1', { sent: 2 });
  await r.round('s1');
  await r.composer('s2', { type: 'ADDED' });
  assert.deepEqual(r.take(), []);
  await r.round('s2');
  await r.round('s2');
  assert.deepEqual(r.take(), [['s2', on(roles)]]);
});

test('斜杠命令带不了说明：首条发 /help 不算给过，下一条普通消息或一轮结束时照样给；带附件、引用或 shell 模式的不是斜杠命令', async () => {
  const r = await rig();
  for (const id of ['s1', 's2']) {
    await r.composer(id, { type: 'ADDED' });
    assert.equal(r.send(id, { text: '/help' }), null);
    await r.composer(id, { sent: 1 });
  }
  assert.deepEqual(r.send('s1'), ON);
  await r.composer('s1', { sent: 2 });
  await r.round('s1');
  assert.deepEqual(r.take(), []);
  await r.round('s2');
  assert.deepEqual(r.take(), [['s2', on(roles)]]);
  assert.equal(r.send('s2'), null);

  await r.composer('s3', { type: 'ADDED' });
  assert.deepEqual(r.send('s3', { text: '/ls', modes: [{ mode: 'composer/shell', values: {} }] }), ON);
  const spec = { thread: 's3', text: '/x', defaultTarget: { kind: 'message' }, modes: [{ mode: MODE, values: { roles }, sent: 0 }] };
  for (const more of [{ attachments: [{}] }, { quotes: [{}] }]) assert.deepEqual(r.submit({ spec: { ...spec, ...more } }), ON);
  assert.equal(r.submit({ spec }), null);
});

test('宿主没收下的提交不算给过：改名单后那条被拒，停轮后补，或由重发的普通消息带上最新名单', async () => {
  const r = await rig();
  for (const id of ['s1', 's2', 's3']) {
    await r.composer(id, { type: 'ADDED', sent: 1 });
    await r.turn(id, true);
    await r.composer(id, { sent: 1, list: other });
    assert.deepEqual(r.send(id, { list: other }), NEW, '这一条随后被宿主拒绝，sent 不变');
  }
  await r.turn('s1', false);
  assert.deepEqual(r.take(), [['s1', on(other)]]);
  await r.round('s1');

  assert.deepEqual(r.send('s2', { list: other }), NEW, '重发照样带');
  await r.composer('s2', { sent: 2, list: other });
  await r.turn('s2', false);

  // 被拒之后跟一条斜杠命令：sent 加的一是命令的，不能当成前一条送到了。
  assert.equal(r.send('s3', { list: other, text: '/help' }), null);
  await r.composer('s3', { sent: 2, list: other });
  assert.deepEqual(r.take(), []);
  await r.turn('s3', false);
  await r.round('s3');
  assert.deepEqual(r.take(), [['s3', on(other)]]);
});

test('收下的事件晚于一轮结束：先读一次记录再判断，不重复给；读不到记录就补；已经退出或删掉的不补', async () => {
  const r = await rig();
  for (const id of ['s1', 's2', 's3']) { await r.composer(id, { type: 'ADDED' }); await r.turn(id, true); assert.deepEqual(r.send(id), ON); }
  r.record('s1', { sent: 1 });
  await r.turn('s1', false);
  assert.deepEqual(r.take(), []);
  await r.composer('s1', { sent: 1 });
  await r.round('s1');
  r.record('s2', { open: false });
  await r.turn('s2', false);
  assert.deepEqual(r.take(), []);
  await r.composer('s2', { open: false });
  assert.deepEqual(r.take(), [['s2', OFF]], '说不清收没收下时退出：告知一次');
  const ending = r.turn('s3', false);
  await r.watchers['coda/composer@1']({ type: 'DELETED', id: 's3' });
  await ending;
  assert.deepEqual(r.take(), []);
});

test('这一条开出新会话的（新任务、交接、子会话），说明随首条带去；没开模式的不理会', async () => {
  const r = await rig();
  assert.deepEqual(r.send('new', { kind: 'thread' }), ON);
  await r.composer('s1', { type: 'ADDED', sent: 1 }); // 带着模式新建的会话。
  await r.round('s1');
  assert.deepEqual(r.take(), [], '首条已带上，不再给');
  for (const mode of ['composer/handoff', 'composer/subagent']) assert.deepEqual(r.send('s1', { modes: [{ mode, values: {} }] }), ON, mode);
  assert.equal(r.send('s1'), null);
  assert.equal(r.submit({ spec: { thread: 's1', defaultTarget: { kind: 'thread' }, modes: [{ mode: 'composer/ultra', values: {} }] } }), null);
});

test('新会话的首条是斜杠命令：说明没带上，留给下一条普通消息或这一轮结束；之后新开的会话不受影响', async () => {
  const r = await rig();
  assert.equal(r.send('new', { kind: 'thread', text: '/init' }), null);
  await r.composer('s1', { type: 'ADDED', sent: 1 });
  assert.deepEqual(r.send('s1'), ON);
  await r.composer('s1', { sent: 2 });
  assert.equal(r.send('s1', { text: '/init', modes: [{ mode: 'composer/handoff', values: {} }] }), null);
  await r.composer('s2', { type: 'ADDED', sent: 1 });
  await r.round('s2');
  assert.deepEqual(r.take(), [['s2', on(roles)]]);
  assert.deepEqual(r.send('new', { kind: 'thread' }), ON);
  await r.composer('s3', { type: 'ADDED', sent: 1 });
  await r.round('s3');
  await r.round('s1');
  assert.deepEqual(r.take(), []);
  // 两种同时在开，分不清谁是谁：都补，宁可多一份。
  r.send('new', { kind: 'thread', text: '/init' });
  r.send('new', { kind: 'thread' });
  for (const id of ['s4', 's5']) { await r.composer(id, { type: 'ADDED', sent: 1 }); await r.round(id); }
  assert.deepEqual(r.take().map(([id]) => id), ['s4', 's5']);
});

test('改名单：下一条消息或一轮结束时给一份最新的；对话压缩后立即给，之后不重复', async () => {
  const r = await rig();
  await r.composer('s1', { type: 'ADDED', sent: 1 });
  for (const list of [[], other]) await r.composer('s1', { sent: 1, list });
  assert.deepEqual(r.take(), []);
  assert.deepEqual(r.send('s1', { list: other }), NEW);
  await r.composer('s1', { sent: 1, list: roles }); // 发出去还没收下时又改了。
  await r.composer('s1', { sent: 2, list: roles });
  await r.round('s1');
  assert.deepEqual(r.take(), [['s1', on(roles)]]);
  // 刚改完就发，改名单的事件晚到：收下时带的就是最新的，不再给。
  assert.equal(r.send('s1', { list: roles }), null);
  await r.composer('s1', { sent: 3, list: other });
  assert.deepEqual(r.send('s1', { list: other }), NEW);
  await r.composer('s1', { sent: 0, compactions: 1, list: roles });
  assert.deepEqual(r.take(), [['s1', on(roles)]]);
  await r.composer('s1', { sent: 0, compactions: 1 });
  await r.composer('s1', { compactions: 2, list: other });
  assert.deepEqual(r.take(), [['s1', on(other)]], '压缩时名单也变了：给最新的');
  await r.round('s1');
  assert.deepEqual(r.take(), []);
});

test('送不到就留着，下一轮结束再补', async () => {
  const r = await rig();
  await r.composer('s1', { type: 'ADDED', sent: 1 });
  r.reject(true);
  await assert.rejects(r.composer('s1', { compactions: 1 }), /送不到/);
  r.reject(false);
  await r.round('s1');
  assert.deepEqual(r.take(), [['s1', on(roles)]]);
});

test('退出：给过说明的告知一次关闭；没给过的不多话；插件重启后按发过消息没有判断', async () => {
  const r = await rig([['old', { sent: 3, compactions: 4 }]]);
  await r.composer('old', { sent: 3, compactions: 4 });
  assert.deepEqual(r.take(), [], '重放不算压缩');
  await r.composer('old', { open: false });
  await r.composer('old', { open: false });
  assert.deepEqual(r.take(), [['old', OFF]]);
  await r.composer('s1', { type: 'ADDED' });
  await r.composer('s1', { open: false });
  await r.composer('s2', { type: 'ADDED' });
  r.send('s2');
  await r.composer('s2', { open: false });
  assert.deepEqual(r.take(), [['s2', OFF]]);
  await r.composer('new:p', { type: 'ADDED' });
  await r.round('new:p');
  await r.composer('s3', { type: 'ADDED' });
  await r.watchers['coda/composer@1']({ type: 'DELETED', id: 's3' });
  await r.round('s3');
  assert.deepEqual(r.take(), [], '新任务的输入框、删掉的会话都不提醒');
});

test('停用：activate 返回的 dispose 与 deactivate 都放掉全部登记，各放一次；中途失败也不留下', async () => {
  const all = ['run', 'owner-context', 'pull-request-runs', 'node-history', 'submission', 'threads', 'coda/composer@1'].sort();
  for (const stop of [r => r.active.dispose(), () => deactivate()]) {
    const r = await rig();
    await stop(r);
    await deactivate();
    assert.deepEqual(r.disposed.sort(), all);
  }
  const left = new Set(), handle = name => { left.add(name); return { dispose: () => left.delete(name) }; };
  await assert.rejects(activate({ self: { handle }, protocols: { register: () => handle('submission') }, tell: async () => {}, watch: async kind => { if (kind !== 'threads') throw new Error('没有权限'); return handle(kind); } }), /没有权限/);
  assert.equal(left.size, 0);
});

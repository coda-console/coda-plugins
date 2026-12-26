// 表格只验证插件补充；去向执行、预设解析与模式计数由 Coda 的测试覆盖。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { activate } from '../../../plugins/composer/main.mjs';
import { on } from '../../../plugins/composer/ultra.mjs';

const manifest = JSON.parse(readFileSync(new URL('../../../plugins/composer/package.json', import.meta.url), 'utf8'));
function plugin() {
  const handlers = new Map();
  activate({ self: { handle: () => ({ dispose() {} }) }, protocols: { register(kind, id, handler) {
    assert.equal(kind, 'coda/submission@1');
    assert.ok(!handlers.has(id), `模式 ${id} 不应重复注册`);
    handlers.set(id, handler);
  } }, watch: async () => ({ dispose() {} }), tell: async () => {} });
  return handlers;
}
const chosen = { agent: 'codex', model: 'gpt-6.1-sol', effort: 'ultra', options: { 'service-tier': 'priority' } };
const subagents = [{ who: chosen, when: '调研' }];
function submission(id, { thread = 'child', values = {}, sent = 0, changedSinceSent = false } = {}) {
  return { kind: 'coda/submission@1', id: 'request-1', revision: 1, status: {}, spec: {
    composer: thread ?? 'new:p1', thread, projectId: 'p1', text: '原始正文',
    attachments: ['/tmp/example.txt'], quotes: ['引用'],
    agent: { agent: 'claude-sdk', settings: { model: 'claude-opus-5-5' } },
    // 目标模式不在首项，另有同名的其他插件模式；按完整 mode ID 取快照。
    modes: [{ mode: `other/${id}`, values: { agent: 'wrong' }, sent: 99, changedSinceSent: true },
      { mode: `composer/${id}`, values, sent, changedSinceSent }],
    defaultTarget: thread ? { kind: 'message', thread } : { kind: 'thread', open: true },
  } };
}
const cases = [
  ['交接指定 Agent', 'handoff', { values: { agent: chosen } }, { divert: true,
    targets: [{ kind: 'thread', handoffSource: 'child', agent: chosen, open: true }] }],
  ...[undefined, null].map(agent => [`交接空 Agent ${agent}`, 'handoff', { values: { agent } }, { divert: true,
    targets: [{ kind: 'thread', handoffSource: 'child', open: true }] }]),
  ...['parent', 'sender'].map(replyTo => [`子会话回报 ${replyTo}`, 'subagent', { values: { agent: chosen, replyTo } }, { divert: true,
    targets: [{ kind: 'thread', handoffSource: 'child', parentThreadId: 'child', replyTo, agent: chosen, open: true }] }]),
  ['子会话沿用执行者', 'subagent', { values: { agent: null, replyTo: 'parent' } }, { divert: true,
    targets: [{ kind: 'thread', handoffSource: 'child', parentThreadId: 'child', replyTo: 'parent', open: true }] }],
  ['会话执行命令', 'shell', {}, { divert: true, targets: [{ kind: 'message', thread: 'child', run: true }] }],
  ['新任务执行命令', 'shell', { thread: null }, { divert: true, targets: [{ kind: 'thread', run: true, open: true }] }],
  ...['PT5M', 'PT10M', 'PT15M', 'PT30M', 'PT1H', 'PT2H', 'PT3H', 'PT6H', 'PT12H', 'P1D']
    .map(every => [`循环 ${every}`, 'loop', { values: { every } }, { divert: true, targets: [{ kind: 'loop', thread: 'child', every }] }]),
  // 已有会话的提醒全部由 watch 给（见 ultra.test.mjs），这里的参与者只处理创建新会话。
  ...[0, 1, 10, 11].map(sent => [`Ultra 已有会话 sent=${sent} 不补充`, 'ultra', { values: { subagents }, sent, changedSinceSent: sent === 0 }, null]),
  ['Ultra 新任务空名单', 'ultra', { thread: null }, { tell: [on([])] }],
  ['Ultra 新任务带名单', 'ultra', { thread: null, values: { subagents } }, { tell: [on(subagents)] }],
];
for (const [name, id, input, expected] of cases) test(name, async () => {
  const object = submission(id, input), before = structuredClone(object);
  assert.deepEqual(await plugin().get(id)(object), expected);
  assert.deepEqual(object, before, '不改正文、附件、引用、执行者或模式快照');
});

test('清单的五个模式注册 coda/submission@1 参与者，未开模式不补充', async () => {
  const handlers = plugin();
  assert.deepEqual([...handlers.keys()], manifest.contributes.composerModes.map(mode => mode.id));
  for (const [id, handler] of handlers) {
    const object = submission(id);
    object.spec.modes = [];
    assert.equal(await handler(object), null);
  }
});

test('模式声明：一次性模式、可选执行者、Ultra 预设和命令入口', () => {
  const modes = Object.fromEntries(manifest.contributes.composerModes.map(mode => [mode.id, mode]));
  for (const mode of Object.values(modes)) assert.equal(Object.hasOwn(mode, 'agent'), false);
  for (const id of ['handoff', 'subagent', 'loop']) assert.equal(modes[id].once, true);
  for (const id of ['shell', 'ultra']) assert.notEqual(modes[id].once, true);
  for (const id of ['handoff', 'subagent']) {
    const { parameters } = modes[id];
    assert.equal(parameters.properties.agent.type, 'object');
    assert.equal(parameters.properties.agent.format, 'coda-agent');
    assert.ok(!parameters.required?.includes('agent'));
  }
  assert.equal(modes.shell.trigger, '!');
  assert.deepEqual(modes.shell.in, ['session', 'new']);
  assert.deepEqual(modes.ultra.in, ['session', 'new']);
  assert.equal(Object.hasOwn(modes.ultra.parameters.properties, 'template'), false);
  assert.deepEqual(modes.ultra.parameters.properties.subagents.presets, { from: 'composer.templates', by: 'template' });
  assert.deepEqual(manifest.contributes.configuration.properties['composer.templates'].default, []);
  assert.deepEqual(modes.loop.in, ['session']);
  const every = modes.loop.parameters.properties.every;
  assert.equal(every.format, 'duration');
  assert.equal(every.default, 'PT30M');
  assert.deepEqual(every.enum, ['PT5M', 'PT10M', 'PT15M', 'PT30M', 'PT1H', 'PT2H', 'PT3H', 'PT6H', 'PT12H', 'P1D']);
});

for (const sent of [0, 1, 10, 11]) for (const targets of [
  ['handoff'], ['subagent'], ['handoff', 'subagent'],
]) test(`Ultra 已发 ${sent} 条后组合 ${targets.join('+')}，新会话仍收到完整说明`, async () => {
  const handlers = plugin(), object = submission('ultra', { values: { subagents }, sent });
  object.spec.modes.push(...targets.map(id => ({ mode: `composer/${id}`, values: { replyTo: 'parent' }, sent: 0, changedSinceSent: false })));
  assert.deepEqual(await handlers.get('ultra')(object), { tell: [on(subagents)] });
  for (const id of targets) {
    const contribution = await handlers.get(id)(object);
    assert.equal(contribution.divert, true);
    assert.equal(contribution.targets[0].kind, 'thread');
  }
});

test('默认去向创建新会话时，已有 Ultra 计数不省略完整说明', async () => {
  const object = submission('ultra', { values: { subagents }, sent: 11 });
  object.spec.defaultTarget = { kind: 'thread', open: true };
  assert.deepEqual(await plugin().get('ultra')(object), { tell: [on(subagents)] });
});

// 流程脚本经 `coda self` 问宿主的两件事（plugins/composer/main.mjs）：只读 coda/workflow-run@1 记录，对着一个假的 Coda。
const RUN_URL = 'https://github.com/Acme/App/pull/7';
const record = (id, spec, state = 'running', local = true, status = {}) => ({ id, local, plugin: 'coda', spec: { project: 'p1', name: spec.workflow, commit: null, ref: null, inputs: {}, origin: { by: 'user' }, ...spec }, status: { state, ...status } });
const RECORDS = [
  record('deliver-1', { workflow: 'deliver', plugin: 'composer' }, 'waiting', true, { jobs: { 'member-1': { outputs: { memberReady: '{"v":1}' } } }, current: ['confirm'] }),
  record('pr-plugin', { workflow: 'pull-request', plugin: 'review', key: RUN_URL.toLowerCase() }, 'waiting'),
  record('pr-project', { workflow: 'pull-request', key: RUN_URL.toLowerCase() }, 'cancelling'),
  record('pr-other-session', { workflow: 'pull-request', plugin: 'review', key: RUN_URL.toLowerCase(), origin: { by: 'event', session: 'other' } }),
  record('pr-ended', { workflow: 'pull-request', plugin: 'review', key: RUN_URL.toLowerCase() }, 'succeeded'),
  record('pr-failed', { workflow: 'pull-request', plugin: 'review', key: RUN_URL.toLowerCase() }, 'failed'),
  record('pr-cancelled', { workflow: 'pull-request', plugin: 'review', key: RUN_URL.toLowerCase() }, 'cancelled'),
  record('pr-other-pr', { workflow: 'pull-request', plugin: 'review', key: 'https://github.com/acme/app/pull/8' }),
  record('pr-other-project', { workflow: 'pull-request', plugin: 'review', key: RUN_URL.toLowerCase(), project: 'p2' }),
  record('review-only', { workflow: 'pull-request-review', plugin: 'review', key: RUN_URL.toLowerCase() }),
  record('develop-1', { workflow: 'develop', plugin: 'composer' }),
];
async function peer() {
  const handlers = new Map(), reads = [], disposed = [];
  const coda = {
    self: { handle: (name, handler) => { handlers.set(name, handler); return { dispose() { disposed.push(name); } }; } },
    protocols: { register() {} }, watch: async () => ({ dispose() {} }), tell: async () => {},
    get: async ref => {
      reads.push(['get', ref]);
      if (ref.id === 'unavailable') throw Object.assign(new Error('宿主暂不可用（service_unavailable）'), { code: 'service_unavailable' });
      return RECORDS.find(found => found.id === ref.id && ref.kind === 'coda/workflow-run@1') ?? null;
    },
    list: async (kind, filter) => { reads.push(['list', kind, filter]); return RECORDS; },
    // 宿主把 history 声明为 safe 查询：用 coda.call 调会被拒。
    call: async (ref, operation) => { reads.push(['call', ref, operation]); throw Object.assign(new Error(`invalid_input: coda/workflow-run@1/${operation} 是查询，用 coda.query`), { code: 'invalid_input' }); },
    query: async (ref, operation, input) => { reads.push(['query', ref, operation, input]); return { instances: [{ executionId: 'e1', state: 'failed', error: '「读取环境改动」失败：运行所属的会话没有冻结的环境', called: [] }], retainedInstances: 1, historyPruned: false, next: null }; },
  };
  const handle = await activate(coda);
  return { ask: (name, input) => handlers.get(name)(input), handlers, reads, handle, disposed };
}

test('self run：按运行 ID 读一条 coda/workflow-run@1，带项目、提供者、是不是本机的，以及原样的 spec 与 status（已完成作业的输出、当前节点）', async () => {
  const { ask, reads } = await peer(), deliver = RECORDS[0];
  assert.deepEqual(await ask('run', { run: 'deliver-1' }), { id: 'deliver-1', local: true, project: 'p1', plugin: 'composer', workflow: 'deliver', state: 'waiting', spec: deliver.spec, status: deliver.status });
  assert.deepEqual((await ask('run', { run: 'pr-project' })).plugin, null, '项目自己的流程没有提供者');
  assert.deepEqual(reads, [['get', { kind: 'coda/workflow-run@1', id: 'deliver-1' }], ['get', { kind: 'coda/workflow-run@1', id: 'pr-project' }]]);
  // 运行不存在是答案（登记输错 ID 回到收集卡更正）；宿主暂不可用照样抛错，让步骤失败、可重试。
  assert.deepEqual(await ask('run', { run: 'missing' }), { found: false });
  await assert.rejects(ask('run', { run: 'unavailable' }), /service_unavailable/);
  for (const input of [{ run: '' }, { run: 7 }, {}, undefined]) await assert.rejects(ask('run', input), /需要 run/, JSON.stringify(input));
});

test('self pull-request-runs：项目里还没结束、跟着这个 PR 的运行，不限会话、任一提供者，按小写地址认', async () => {
  const { ask, reads } = await peer();
  const { runs } = await ask('pull-request-runs', { project: 'p1', url: RUN_URL });
  assert.deepEqual(runs, [{ id: 'pr-plugin', plugin: 'review', state: 'waiting' }, { id: 'pr-project', plugin: null, state: 'cancelling' }, { id: 'pr-other-session', plugin: 'review', state: 'running' }]);
  assert.deepEqual(reads, [['list', 'coda/workflow-run@1', { scope: 'local' }]]);
  assert.deepEqual((await ask('pull-request-runs', { project: 'p2', url: RUN_URL.toLowerCase() })).runs.map(r => r.id), ['pr-other-project']);
  assert.deepEqual((await ask('pull-request-runs', { project: 'p1', url: 'https://github.com/acme/app/pull/9' })).runs, []);
  for (const input of [{ project: 'p1' }, { url: RUN_URL }, { project: '', url: RUN_URL }, undefined]) await assert.rejects(ask('pull-request-runs', input), /需要 project 与 url/, JSON.stringify(input));
});

test('self node-history：经 coda/workflow-run@1 的 history 查询（coda.query）读一个节点的实例（含 error 与 called）', async () => {
  const { ask, reads } = await peer();
  assert.deepEqual(await ask('node-history', { run: 'deliver-1', node: 'discover' }),
    { instances: [{ executionId: 'e1', state: 'failed', error: '「读取环境改动」失败：运行所属的会话没有冻结的环境', called: [] }] });
  assert.deepEqual(reads, [['query', { kind: 'coda/workflow-run@1', id: 'deliver-1' }, 'history', { node: 'discover' }]], 'history 是查询，走 coda.query 不走 coda.call');
  for (const input of [{ run: 'deliver-1' }, { node: 'discover' }, { run: '', node: 'x' }, undefined]) await assert.rejects(ask('node-history', input), /需要 run 与 node/, JSON.stringify(input));
});

test('插件的 dispose 一并撤掉 self 的三个回答；清单声明只读 coda/workflow-run@1、插件 API Level 68 与主版本 15，版本与锁文件一致', async () => {
  const { handlers, handle, disposed } = await peer();
  assert.deepEqual([...handlers.keys()].sort(), ['node-history', 'pull-request-runs', 'run']);
  handle.dispose();
  assert.deepEqual(disposed.sort(), ['node-history', 'pull-request-runs', 'run']);
  assert.deepEqual(manifest.uses, { 'coda/composer@1': ['read'], 'coda/thread@1': ['read'], 'coda/workflow-run@1': ['read'] });
  assert.deepEqual(manifest.optionalUses, { 'coda/thread@1': ['workspace'] });
  assert.deepEqual([manifest.engines.coda, manifest.main], [68, 'main.mjs']);
  assert.match(manifest.version, /^15\.\d+\.\d+$/);
  const lock = JSON.parse(readFileSync(new URL('../../../plugins/composer/package-lock.json', import.meta.url), 'utf8'));
  assert.deepEqual([lock.version, lock.packages[''].version], [manifest.version, manifest.version]);
  assert.ok(manifest.files.includes('main.mjs') && manifest.files.includes('scripts') && manifest.activationEvents.includes('onStartupFinished'));
});

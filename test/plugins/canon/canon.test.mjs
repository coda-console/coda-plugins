// canon 的清单、流程定义、只读桥、核验结果的解析与硬过滤、要不要本人批准的汇总、合并策略、目标分支命令与开场说明。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { contributionProblem, manifestProblem, SCHEMAS } from '@coda-console/protocol/validate';
import { readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';
import { activate, deactivate } from '../../../plugins/canon/main.mjs';
import { neverChecked, waitForChecks } from '../../../plugins/canon/scripts/github-checks.mjs';
import { ownerDecisions } from '../../../plugins/canon/scripts/owner-decisions.mjs';
import { currentPolicy, mergePolicy } from '../../../plugins/canon/scripts/policy.mjs';
import { parentProblem } from '../../../plugins/canon/scripts/shared.mjs';
import { isClean, needsWork, pickReviewer, readBlock, recordText, selfReported, settle, usedIds, workText } from '../../../plugins/canon/scripts/verify-lib.mjs';
import { later, PLUGIN, repository, RUN, sha, walk, world } from './engine.mjs';

const manifest = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8')), lock = JSON.parse(readFileSync(join(PLUGIN, 'package-lock.json'), 'utf8'));
// activate 里模式那部分要的宿主接口：只读桥的用例不看它们。
const quiet = { protocols: { register: () => ({ dispose() {} }) }, watch: async () => ({ dispose() {} }), tell: async () => {} };
const bpmn = name => readFileSync(join(PLUGIN, `.coda/workflows/${name}.bpmn`), 'utf8');

test('清单合乎协议，版本与锁文件一致，开场说明不超过 200 字并写明三条流程怎么开', () => {
  assert.equal(manifestProblem(manifest, PLUGIN), null);
  assert.equal(contributionProblem(SCHEMAS['instructions.json'], manifest, 'instructions', PLUGIN), null);
  assert.deepEqual([manifest.name, manifest.id, manifest.version, manifest.engines.coda, manifest.dependencies['@coda-console/protocol']], ['@coda-console/canon', 'canon', '4.1.3', 114, '6.110.0']);
  assert.deepEqual([lock.version, lock.packages[''].version, lock.packages['node_modules/@coda-console/protocol'].version], ['4.1.3', '4.1.3', '6.110.0']);
  const { instructions, configuration } = manifest.contributes;
  assert.ok([...instructions].length <= 200);
  for (const part of ['合入目标分支', 'report', 'confirm: true', 'message', '为什么', '做成什么样（编号，写在哪、看到什么）', '不做不动', '怎么做不写', 'deliver', 'develop', 'title', 'expected', 'intent']) assert.ok(instructions.includes(part), part);
  assert.deepEqual(Object.keys(configuration.properties), ['canon.templates', 'canon.reviewers', 'canon.targetBranch', 'canon.mergeMethod', 'canon.mergePolicy']);
  assert.deepEqual(configuration.properties['canon.reviewers'].default, {}, '核验者由用户自己配，不替他选');
  const { items } = configuration.properties['canon.mergePolicy'];
  assert.deepEqual([Object.keys(items.properties), items.required], [['until'], ['until']]);
});

test('三条流程合乎方言，结束输出照约定，挂点与输入照约定；只有本人能答的卡都带空的 coda:fields', async () => {
  const expected = {
    develop: [['develop'], ['title', 'delivery', 'intent', 'handoffRef', 'handoffHead', 'base', 'reviewer', 'report'], ['reword', 'configure', 'approve'], ['outcome', 'commit', 'result'], ['delivered', 'done', 'stopped']],
    deliver: [['environment-develop'], ['expected', 'reviewer', 'title', 'intent'], ['reword', 'configure', 'approve', 'reconfirm'], ['outcome', 'result'], ['done', 'nothing', 'stopped']],
    intent: [[], ['title'], [], ['outcome', 'intentId', 'startedBy'], ['done']],
  };
  for (const [name, [hooks, inputs, cards, outputs, ends]] of Object.entries(expected)) {
    assert.equal(await workflowProblem(bpmn(name), name), null, name);
    const { root } = await readWorkflow(bpmn(name), name), [process] = root.rootElements.filter(e => e.$type === 'bpmn:Process');
    const values = (node, type) => (node.extensionElements?.values ?? []).filter(v => v.$type === `coda:${type}`), all = list => list.flatMap(e => [e, ...all(e.flowElements ?? [])]);
    assert.deepEqual([process.id, values(process, 'Join').map(join => join.hook), values(process, 'Input').map(input => input.name)], [name, hooks, inputs]);
    const owned = all(process.flowElements).filter(node => node.assignee === 'user');
    assert.deepEqual(owned.map(node => node.id).sort(), cards.toSorted());
    for (const node of owned) assert.deepEqual(values(node, 'Fields').map(field => field.value), ['="[]"'], node.id);
    const ending = process.flowElements.filter(node => node.$type === 'bpmn:EndEvent');
    assert.deepEqual(ending.map(node => node.id).sort(), ends);
    for (const node of ending) assert.deepEqual(values(node, 'Output').map(output => output.name), outputs, `${name}/${node.id}`);
  }
});

test('只读桥：run 只取一次运行记录；owner-context 按所属交付、多棒确认、自己的需求原文取意图，保留分工和确认状态', async t => {
  const threads = {}, runs = {}, composers = {}, requirements = {}, handlers = new Map(), reads = [];
  await activate({
    self: { handle: (name, handler) => { handlers.set(name, handler); return { dispose: () => handlers.delete(name) }; } },
    ...quiet,
    get: async ({ kind, id }) => { reads.push(['get', kind, id]); const found = ({ 'coda/thread@1': threads, 'coda/composer@1': composers }[kind] ?? runs)[id]; if (found instanceof Error) throw found; return found ?? null; },
    query: async ({ kind, id }, name) => { reads.push(['query', kind, id, name]); if (name === 'history') return { instances: [{ executionId: 'e' }], more: 1 }; if (!requirements[id]) throw new Error('读不到'); return requirements[id]; },
    list: async (kind, filter) => { assert.deepEqual([kind, filter], ['coda/workflow-run@2', { scope: 'local' }]); return listed; },
  });
  const listed = [{ id: 'a', spec: { project: 'p', workflow: 'pull-request', key: 'https://github.com/a/b/pull/1' }, status: { state: 'running' } }, { id: 'b', spec: { project: 'p', workflow: 'pull-request', key: 'https://github.com/a/b/pull/1' }, status: { state: 'succeeded' } }];
  t.after(deactivate);
  const context = input => handlers.get('owner-context')({ run: 'run', ...input });
  const make = (id, spec = {}, status = {}) => { runs[id] = { id, local: true, spec: { project: 'p', plugin: 'canon', workflow: 'develop', origin: { by: 'user', session: 'b' }, ...spec }, status: { state: 'running', ...status } }; };
  Object.assign(threads, { a: { spec: { parentThreadId: 'top' } }, b: { spec: { parent: { id: 'middle' } } }, middle: { spec: { handoffSource: 'top' } }, top: { spec: {} }, elsewhere: { spec: {} } });

  // 单独开工：自己的需求原文，是不是机主确认的看是不是他本人开工。
  make('run', { message: '记录里的' });
  assert.deepEqual(await context({}), { intent: { text: '记录里的', confirmed: true, shared: false, items: null }, division: '', partial: false, modeRoles: [] });
  requirements.run = { message: ' 五种都要 ', truncated: { message: true } };
  make('run', { origin: { by: 'agent', session: 'b' } });
  assert.deepEqual((await context({})).intent, { text: '五种都要\n…（需求原文过长，已截断）', confirmed: false, shared: false, items: null });
  requirements.run = { message: '本仓只做 app' };

  // 所属交付：用它此刻公开的意图，最后完成的一份作数；没有完成时间的按步骤先后，读不出来的那份不算。
  const intent = (text, was) => ({ text: '整单', confirmed: true, items: [{ id: 1, text, ...was && { was } }] }), job = (name, value, minute) => ({ job: name, ...minute && { finishedAt: `2026-01-01T00:0${minute}:00.000Z` }, outputs: { intent: value && JSON.stringify(value) } });
  requirements.delivery = { message: '整单' };
  for (const [name, jobs, expected] of [
    ['只开了工', [job('init', intent('一'), 1)], '一'],
    ['机主改过', [job('init', intent('一'), 1), job('reworded', intent('二', '一'), 3), job('register', intent('一'), 2)], '二'],
    ['之后登记又带进来', [job('reworded', intent('二', '一'), 3), job('register', intent('三', '一'), 4), job('init', intent('一'), 1)], '三'],
    ['「核对登记」正在重跑', [job('init', intent('一'), 1), job('register'), job('context', intent('二', '一'), 3)], '二'],
    ['没有完成时间', { reworded: job('reworded', intent('二', '一')), init: job('init', intent('一')) }, '二'],
  ]) {
    make('delivery', { workflow: 'deliver' }, { jobs });
    const found = await context({ delivery: 'delivery' });
    assert.deepEqual([found.intent.items[0].text, found.division, found.partial], [expected, '这个仓：\n本仓只做 app', true], name);
  }
  requirements.delivery = { message: '这一棒改两个仓' };
  assert.equal((await context({ delivery: 'delivery' })).division, '这次交付：\n这一棒改两个仓\n\n这个仓：\n本仓只做 app', '交付自己只是一棒时，发起它的文字也是分工');
  delete requirements.delivery;
  make('delivery', { workflow: 'deliver' }, { jobs: [job('init', intent('一')), { job: 'brief-result', outputs: { goal: '卡上补的分工' } }] });
  assert.match((await context({ delivery: 'delivery' })).division, /^这次交付：\n卡上补的分工/);
  for (const jobs of [undefined, [], [job('init')], [{ job: 'init', outputs: { intent: '{' } }], [job('init', { text: 'x', items: [] })]]) { make('delivery', {}, { jobs }); await assert.rejects(context({ delivery: 'delivery' }), /读不到交付 delivery 的意图/); }
  await assert.rejects(context({ delivery: 'gone' }), /读不到交付 gone 的意图/);

  // 多棒意图：须是同一根会话里机主本人确认过的；原文过长照样写明截断，读不到 requirement 时用记录里的 message。
  make('intent', { workflow: 'intent', message: '整单', origin: { session: 'a' } }, { state: 'succeeded', outputs: { outcome: 'confirmed', startedBy: 'user' } });
  assert.deepEqual(await context({ intent: 'intent' }), { intent: { text: '整单', confirmed: true, shared: true, items: null }, division: '本仓只做 app', partial: true, modeRoles: [] });
  requirements.intent = { message: '整单原文', truncated: { message: true } };
  assert.equal((await context({ intent: 'intent' })).intent.text, '整单原文\n…（需求原文过长，已截断）');
  // 以运行记录里的会话为准，记录里没有才用步骤给的 thread。走不到没有上级的那个会话：两边走到同一个也不算同根。
  const from = (session, thread) => { make('run', { origin: { session } }); return context({ thread, intent: 'intent' }); };
  assert.equal((await from(undefined, 'b')).partial, true);
  await assert.rejects(from('elsewhere', 'b'), /意图确认 intent 不能用：它与这次运行不在同一根会话/);
  Object.assign(threads, { loop: { spec: { parent: { id: 'loop' } } }, lost: new Error('没有权限') });
  for (let i = 0; i < 30; i++) threads[`t${i}`] = { spec: { parent: { id: `t${i + 1}` } } };
  for (const session of ['nowhere', undefined, 'loop', 't0', 'lost']) await assert.rejects(from(session), /会话的上级没有读全/, String(session));
  reads.length = 0;
  await assert.rejects(from('t0'), /没有读全/);
  assert.equal(reads.filter(([op, kind, id]) => op === 'get' && kind === 'coda/thread@1' && /^t\d/.test(id)).length, 16);
  // 恰好 16 层、最上面的确实没有上级：算读全了。
  for (let i = 0; i < 16; i++) threads[`d${i}`] = { spec: i < 15 ? { parent: { id: `d${i + 1}` } } : {} };
  runs.intent.spec.origin = { session: 'd15' };
  assert.equal((await from('d0')).partial, true);
  runs.torn = new Error('断网');
  await assert.rejects(context({ run: 'torn' }), /断网/);
  await assert.rejects(context({ run: 'none' }), /读不到运行 none/);
  await assert.rejects(context({ run: '' }), /需要 run/);

  make('run', { origin: {} });
  reads.length = 0;
  const record = await handlers.get('run')({ run: 'run' });
  assert.deepEqual(reads, [['get', 'coda/workflow-run@2', 'run']]);
  assert.deepEqual(record, { found: true, id: 'run', local: true, project: 'p', plugin: 'canon', workflow: 'develop', state: 'running', spec: runs.run.spec, status: runs.run.status });
  reads.length = 0;
  assert.deepEqual(await handlers.get('run')({ run: 'gone' }), { found: false });
  assert.deepEqual(reads, [['get', 'coda/workflow-run@2', 'gone']]);
  assert.deepEqual((await handlers.get('pull-request-runs')({ project: 'p', url: 'https://github.com/A/b/pull/1' })).runs.map(run => run.id), ['a']);
  assert.deepEqual(await handlers.get('node-history')({ run: 'run', node: 'x' }), { instances: [{ executionId: 'e' }] });
  await deactivate();
  assert.equal(handlers.size, 0);
});

const block = value => `正文\n\`\`\`canon-verify\n${JSON.stringify(value)}\n\`\`\`\n`;
const items = [{ id: 1, text: '列表有五种' }, { id: 2, text: '首页能切换' }], did = (id, over = {}) => ({ id, result: 'done', ran: '打开 app', saw: '看到了', ...over });
const found = (over = {}) => ({ items: [did(1), did(2)], counterexamples: [], recordOnly: [], ...over });
const counter = { title: '丢数据', location: 'a.js:1', trigger: '断网重连', consequence: '草稿没了', baseline: 'base 上还在' };
const read = (value, over = {}) => readBlock(block(value), { items, required: [1, 2], ...over }), close = (value, previous = null, head = sha('a')) => settle(value, { items, head, previous });

test('核验结果：取最后一个代码块，逐项报格式错误；缺触发、后果、基线任何一样都降级为只留档', () => {
  const all = { items, required: [1, 2] };
  assert.equal(readBlock(`${block({ bad: 1 })}${block(found())}`, all).errors.length, 0);
  assert.match(readBlock('没有', all).errors[0], /没有 canon-verify 代码块/);
  assert.match(readBlock('```canon-verify\n{\n```', all).errors[0], /不是合法的 JSON/);
  assert.equal(read({ counterexamples: [{}], recordOnly: null }).errors.length, 4);
  for (const [given, over, why] of [
    [[did(1)], {}, /items 缺第 2 条/], [[did(1), did(2), did(2)], {}, /items\[2\]\.id 的编号 2 重复了/], [[did(1), did(2), did(3)], {}, /items\[2\]\.id 须是意图里的编号，1 到 2/], [[did(1), did('2')], {}, /items\[1\]\.id 须是意图里的编号/],
    [[did(1), did(2, { result: 'pass' })], {}, /items\[1\]\.result 须是 done、missing、unverified、elsewhere 之一/], [[did(1), did(2, { ran: ' ' })], {}, /items\[1\]\.ran 须写/], [[did(1), did(2, { saw: '' })], {}, /items\[1\]\.saw 须写看到什么/],
    [[did(1), did(2, { screenshots: 'a.png' })], {}, /screenshots 须是路径数组/], [[did(1), did(2, { result: 'elsewhere' })], {}, /result 不能是 elsewhere/], [[did(1), { id: 2, result: 'elsewhere' }], { partial: true }, /saw 须写它归哪个仓或哪一棒/],
  ]) assert.match(read(found({ items: given }), over).errors.join(), why, JSON.stringify(given));
  assert.deepEqual(read(found({ items: [did(1), { id: 2, result: 'elsewhere', saw: '归 web 仓' }] }), { partial: true }).errors, []);
  assert.deepEqual(read(found({ items: [did(2)] }), { required: [2] }).errors, [], '不是必答的可以不写');
  for (const key of ['trigger', 'consequence', 'baseline']) for (const value of [undefined, '', '  ']) {
    const { counterexamples, recordOnly } = close(read(found({ counterexamples: [{ ...counter, [key]: value }, counter] })).value);
    assert.deepEqual([counterexamples.map(c => c.id), recordOnly.length], [['C1'], 1], key);
    assert.match(recordOnly[0].note, new RegExp(`缺少 ${key}`));
  }
  const verify = close(found({ counterexamples: [counter], recordOnly: [{ title: '</details> 注入', note: 'x' }] }));
  assert.doesNotMatch(workText({ intent: { items }, verify }), /注入/, '只留档的不进给主 Agent 的文字');
  assert.equal(recordText(verify.recordOnly).match(/<\/details>/g).length, 1, '核验者写的标签不能提前结束折叠块');
});

test('窄复核：没重新回答的条目保留原来的结论与提交；上次没解的反例逐条判，漏判按格式错误，编号接着往下排', () => {
  const first = close(found({ items: [did(1), did(2, { result: 'missing', saw: '不能切换' })], counterexamples: [counter, { ...counter, title: '第二个' }] }));
  assert.deepEqual([first.counterexamples.map(c => c.id), first.numbered], [['C1', 'C2'], { C: 2 }]);
  assert.match(read(found({ resolutions: [{ id: 'C1', status: 'maybe', evidence: 'x' }] }), { earlier: first.counterexamples }).errors.join(), /C1[\s\S]*C2/);
  // 没判 resolved 的留着；新列的每一条都算新的，撞了旧编号也不会被丢掉。
  const second = close(found({ items: [did(2)], counterexamples: [{ ...counter, id: 'C1', title: '新的' }], resolutions: [{ id: 'C1', status: 'resolved', evidence: '好了' }, { id: 'C2', status: 'open', evidence: '还在' }] }), first, sha('b'));
  assert.deepEqual(second.results.map(({ id, result, at }) => [id, result, at]), [[1, 'done', sha('a')], [2, 'done', sha('b')]]);
  assert.deepEqual([second.counterexamples.map(c => [c.id, c.title]), second.numbered], [[['C2', '第二个'], ['C3', '新的']], { C: 3 }]);
  // 一次只回答了一部分、别的从没答过的：不补结论，算过时。
  assert.deepEqual(close(found({ items: [did(1)] })).results.map(({ id }) => id), [1]);
});

test('两个判断：没做到或有反例才要处理；每条都做到或不在范围、没有反例、核验的就是现在的提交才算干净', () => {
  const intent = { items }, of = (second, over = {}) => ({ head: 'a', ...close(found({ items: [did(1), did(2, second)] })), ...over });
  for (const [name, verify, work, clean] of [
    ['都做到', of({}), false, true], ['不在范围', of({ result: 'elsewhere' }), false, true], ['没验到', of({ result: 'unverified' }), false, false], ['没做到', of({ result: 'missing' }), true, false],
    ['有反例', of({}, { counterexamples: [{ id: 'C1', ...counter }] }), true, false], ['说法改过', { ...of({}), results: [{ ...of({}).results[0], text: '旧的' }, of({}).results[1]] }, false, false],
  ]) assert.deepEqual([needsWork({ intent, verify }), isClean({ intent, verify, head: 'a' })], [work, clean], name);
  assert.deepEqual([isClean({ intent, verify: of({}), head: 'b' }), isClean({ intent, verify: null, head: 'a' })], [false, false]);
});

test('新反例不能用以前的编号：没解的、已经解决的都算占用，同一数组里也不能重复', () => {
  assert.deepEqual([usedIds(null), usedIds({ numbered: { C: 2 } })], [[], ['C1', 'C2']]);
  const earlier = [{ id: 'C2' }], resolutions = [{ id: 'C2', status: 'resolved', evidence: '好了' }];
  const errors = (...ids) => read(found({ resolutions, counterexamples: ids.map(id => ({ ...counter, id })) }), { earlier, reservedIds: ['C1', 'C2'] }).errors;
  for (const id of ['C1', 'C2', ' C1 ']) assert.match(errors(id).join(), /counterexamples\[0\]\.id 的编号 C\d 已经被以前的反例占用/, id);
  assert.match(errors('C3', 'C3').join(), /counterexamples\[1\]\.id 的编号 C3 在这个数组里重复了/);
  assert.deepEqual(errors('C3', '', undefined), []);
  assert.deepEqual(read(found({ counterexamples: [{ ...counter, id: 'C1' }] })).errors, [], '首次核验没有占用的编号');
});

test('父交付的代际：第 3 代的收；旧的、不在进行中的、别的流程都说明原因', () => {
  const parent = (outputs, over = {}) => ({ local: true, plugin: 'canon', workflow: 'deliver', state: 'waiting', spec: { inputs: {} }, status: { jobs: [{ job: 'init', outputs: { title: 'x' } }, { job: 'init', outputs }] }, ...over });
  for (const [found, fits] of [
    [parent({ v: '3' }), true], [parent({ v: 3 }, { state: 'running' }), true], [parent({ v: '3' }, { status: { jobs: { init: { outputs: { v: '3' } } } } }), true],
    [parent({ v: '2' }), false], [parent({ v: '' }), false], [parent({ title: 'x' }), false], [parent(undefined, { status: {} }), false],
  ]) assert.match(parentProblem(found, 'd'), fits ? /^$/ : /^交付 d 与现在的 canon\/develop 不是同一代[\s\S]*没有开分支/, JSON.stringify(found));
  for (const found of [null, { found: false }, ...[{ local: false }, { plugin: 'other' }, { workflow: 'develop' }, { state: 'succeeded' }].map(over => parent({ v: '3' }, over))]) assert.match(parentProblem(found, 'd'), /不是本机进行中的 canon\/deliver 运行/);
});

test('只读桥：owner-context 带上会话链上最近一个开着 /canon 模式的角色名单', async t => {
  const composers = {}, runs = {}, handlers = {}, threads = { child: { spec: { parent: { id: 'middle' } } }, middle: { spec: { parent: { id: 'root' } } }, root: { spec: {} } };
  await activate({ ...quiet, self: { handle: (name, handler) => { handlers[name] = handler; return { dispose() {} }; } }, list: async () => [], query: async () => null,
    get: async ({ kind, id }) => { const found = ({ 'coda/thread@1': threads, 'coda/composer@1': composers }[kind] ?? runs)[id]; if (found instanceof Error) throw found; return found ?? null; } });
  t.after(deactivate);
  runs.run = { spec: { origin: { by: 'agent', session: 'child' } }, status: {} };
  const ask = input => handlers['owner-context']({ run: 'run', ...input }), composer = (...modes) => ({ spec: { modes } }), roles = agent => [{ role: 'verify', who: { agent } }];
  assert.deepEqual((await ask({})).modeRoles, []);
  composers.root = composer({ mode: 'canon/canon', values: { roles: roles('top') } });
  composers.child = composer({ mode: 'composer/ultra', values: {} });
  composers.middle = new Error('没有权限');
  assert.deepEqual((await ask({})).modeRoles, roles('top'));
  composers.middle = composer({ mode: 'canon/canon', values: { roles: roles('near') } });
  assert.deepEqual((await ask({})).modeRoles, roles('near'), '从发起会话往上，先遇到的算数');
  composers.child = composer({ mode: 'canon/canon' });
  assert.deepEqual((await ask({})).modeRoles, [], '开着但没有名单');
});

test('只读桥：prior-develop 按会话合并列出，只认同一交付与项目；开过处理卡就算，核验取最近一条，只认第 3 代', async t => {
  const runs = {}, handlers = {}, asked = [];
  // 摘要里没有 inputs；不带标签的快照只有最后结束的那一条。
  const brief = ({ id, spec: { inputs, ...spec }, status: { state } }) => ({ id, spec, status: { state } });
  await activate({ ...quiet, self: { handle: (name, handler) => { handlers[name] = handler; return { dispose() {} }; } }, query: async () => null, get: async ({ id }) => runs[id] ?? null,
    list: async (kind, filter) => { if (kind === 'coda/thread@1') throw new Error('读不到会话'); asked.push(filter); return Object.values(runs).filter(run => filter.labels ? filter.labels[`session:${run.spec.origin.session}`] === 'true' : run.id === 'last').map(brief); } });
  t.after(deactivate);
  const make = (id, day, status = {}, spec = {}) => { runs[id] = { id, spec: { project: 'p', plugin: 'canon', workflow: 'develop', inputs: { delivery: 'd' }, origin: { session: 'member' }, ...spec }, status: { state: 'failed', createdAt: `2026-01-0${day}T00:00:00.000Z`, jobs: [], tasks: [{ step: 'triage', state: 'skipped' }], ...status } }; };
  const prior = () => handlers['prior-develop']({ delivery: 'd', excludeRun: 'now' }), none = { verify: null, reworded: [], triaged: false, reworks: 0 };
  const verify = (head, over = {}) => ({ head, results: [], counterexamples: [], recordOnly: [], numbered: { C: 0 }, ...over });
  const verified = state => ({ jobs: [{ job: 'verified', outputs: { route: 'pr', state: JSON.stringify(state) } }] });
  runs.d = { id: 'd', spec: { project: 'env', plugin: 'canon', workflow: 'deliver', origin: { session: 'parent' } }, status: { state: 'waiting' } };
  make('now', 9, { state: 'running' });
  make('elsewhere', 1, verified({ verify: verify('x'), triaged: true }), { inputs: { delivery: 'other' } });
  make('sibling', 1, verified({ verify: verify('x'), triaged: true }), { project: 'q' });
  make('lane-only', 1);
  assert.deepEqual(await prior(), none, '别的交付、别的项目、还没核验的都不算');
  assert.deepEqual(asked, [{ scope: 'local' }, { scope: 'local', labels: { 'session:parent': 'true' } }, { scope: 'local', labels: { 'session:member': 'true' } }]);

  // 记下核验的输出：时间上最近的一条作数，不看列出的先后。
  make('second', 3, verified({ verify: verify('b', { counterexamples: [{ id: 'C2' }], numbered: { C: 2 } }), triaged: false, reworks: 1 }), { origin: { session: 'parent' } });
  make('first', 2, verified({ verify: verify('a'), triaged: false, reworks: 0 }));
  let found = await prior();
  assert.deepEqual([found.verify.head, found.verify.numbered, found.triaged, found.reworks], ['b', { C: 2 }, false, 1]);
  // 任何一条开过处理卡都算，不必是最近那条。
  for (const [name, status] of Object.entries({
    '状态里写着': verified({ verify: verify('a'), triaged: true }), '卡片开过': { ...verified({ verify: verify('a') }), tasks: [{ step: 'triage', state: 'cancelled', startedAt: '2026-01-02T00:00:00.000Z' }] },
    '凭据写着': { outputs: { result: JSON.stringify({ v: 3, results: [], triaged: true }) } }, '旧代的凭据': { outputs: { result: JSON.stringify({ v: 2, triaged: true, head: 'a', mainPath: {} }) } },
  })) { make('first', 2, status); found = await prior(); assert.deepEqual([found.triaged, found.verify.head], [name !== '旧代的凭据', 'b'], name); }

  // 没有重新核验过的运行只有凭据：从凭据还原，改过的条目也带上。
  const reworded = [{ id: 1, from: '旧的', text: '新的' }], results = [{ id: 1, text: '新的', result: 'done' }];
  make('last', 4, { outputs: { outcome: 'ready', result: JSON.stringify({ v: 3, head: 'c', results, openCounterexamples: [{ id: 'C3' }], numbered: { C: 3 }, reworded, triaged: true, reworks: 1 }) } }, { origin: { session: 'far' } });
  assert.deepEqual(await prior(), { verify: { head: 'c', results, counterexamples: [{ id: 'C3' }], recordOnly: [], numbered: { C: 3 }, who: '以前的运行' }, reworded, triaged: true, reworks: 1 }, '别的会话发起的，快照里有就算');

  // 处理与改意图也写下状态：最后完成的作数，没有完成时间或时间一样的按流程先后；任何一份写着开过处理卡就算开过。
  const job = (name, state, finishedAt) => ({ job: name, finishedAt, outputs: { route: 'pr', state: state && JSON.stringify(state) } }), at = minute => `2026-01-05T00:0${minute}:00.000Z`;
  const before = { verify: verify('e'), reworded: [], triaged: true, reworks: 0 }, agreed = { ...before, reworded }, later = { verify: verify('f'), reworded, triaged: false, reworks: 1 };
  for (const [name, jobs, head, changed] of [
    ['改完意图就取消', [job('reworded', agreed, at(3)), job('triaged', '', at(2)), job('verified', before, at(1))], 'e', 1],
    ['没有完成时间', [job('reworded', agreed), job('verified', before)], 'e', 1],
    ['改意图之后又核验了一轮', [job('verified', later, at(4)), job('reworded', agreed, at(3))], 'f', 1],
    ['改意图的输出读不出来', [job('verified', before, at(1)), job('reworded', { verify: {} }, at(3))], 'e', 0],
  ]) {
    make('last', 5, { state: 'cancelled', jobs });
    found = await prior();
    assert.deepEqual([found.verify.head, found.reworded.length, found.triaged], [head, changed, true], name);
  }
  for (const id of ['first', 'second']) delete runs[id];
  make('last', 5, { jobs: [job('verified', { ...later, reworks: 0 }, at(1))], tasks: [{ step: 'triage', state: 'skipped' }] });
  assert.equal((await prior()).triaged, false, '没走到的处理卡不算开过');
  delete runs.d;
  await assert.rejects(prior(), /读不到运行 d/);
  await assert.rejects(handlers['prior-develop']({ delivery: 'd' }), /需要 delivery 与 excludeRun/);
});

test('只读桥：prior-develop 在交付、旧成员、替换成员分属三个会话、旧成员又被挤出运行列表时，靠会话记录或本机分支的运行 ID 都找得回来', async t => {
  const handlers = {}, runs = {}, asked = [], read = [];
  const time = minute => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString(), ended = run => run.status.state !== 'running';
  let threads = [];
  // 与宿主一样：带会话标签给进行中的全部与最近结束的 32 条；不带标签的快照只有每个项目最后结束的一条。
  await activate({ ...quiet, self: { handle: (name, handler) => { handlers[name] = handler; return { dispose() {} }; } }, query: async () => null,
    get: async ({ id }) => { read.push(id); if (id === 'broken') throw new Error('读坏了'); return runs[id] ?? null; },
    list: async (kind, { labels }) => {
      if (kind === 'coda/thread@1') return threads;
      if (labels) asked.push(Object.keys(labels)[0].slice('session:'.length));
      const all = Object.values(runs), of = labels ? all.filter(run => labels[`session:${run.spec.origin.session}`] === 'true') : all;
      return [...of.filter(run => !ended(run)), ...of.filter(ended).slice(labels ? -32 : -1)].map(({ id, spec: { inputs, ...spec }, status: { state, createdAt } }) => ({ id, spec, status: { state, createdAt } }));
    } });
  t.after(deactivate);
  const make = (id, session, minute, over = {}, status = {}) => { runs[id] = { id, spec: { project: 'p', plugin: 'canon', workflow: 'develop', inputs: { delivery: 'd' }, origin: { session }, ...over }, status: { state: 'cancelled', createdAt: time(minute), jobs: [], tasks: [], ...status } }; };
  make('d', 'parent', 1, { project: 'env', workflow: 'deliver', inputs: {} }, { state: 'running' });
  make('before', 'member', 0);
  make('old', 'member', 2, {}, { jobs: [{ job: 'verified', finishedAt: time(3), outputs: { route: 'triage', state: JSON.stringify({ verify: { head: 'a', results: [], counterexamples: [{ id: 'C1' }], recordOnly: [], numbered: { C: 1 } }, reworded: [], triaged: true, reworks: 0 }) } }] });
  for (let i = 0; i < 40; i++) make(`busy-${i}`, 'parent', 4 + i, { inputs: { delivery: 'x' }, workflow: 'lint' });
  make('now', 'third', 50, {}, { state: 'running' });
  const ask = more => { asked.length = read.length = 0; return handlers['prior-develop']({ delivery: 'd', excludeRun: 'now', ...more }); }, thread = (id, spec, archived = false) => ({ id, spec, status: { archived } });
  const back = ({ verify, triaged }) => [verify?.head, verify?.counterexamples.map(({ id }) => id), triaged];

  assert.deepEqual(back(await ask()), [undefined, undefined, false], '两条路都没有就找不到');
  assert.deepEqual(back(await ask({ candidates: ['old', 'broken', 'gone', 'busy-1', 'now', null, ''] })), ['a', ['C1'], true], '本机分支');
  assert.equal(read.filter(id => id === 'now').length, 1, '自己不当候选');
  for (const [name, member] of Object.entries({ '同一根会话': thread('member', { project: 'q', parent: { kind: 'subagent', id: 'parent' } }), '同一项目，归档了也算': thread('member', { project: 'p' }, true), '交付的项目': thread('member', { project: 'env' }), '没有项目的活跃会话': thread('member', { workEnvironment: 'e' }) })) {
    threads = [thread('parent', { project: 'env' }), thread('third', { project: 'p' }), member];
    assert.deepEqual(back(await ask()), ['a', ['C1'], true], name);
    assert.equal(read.includes('before'), false, '交付开工前的不必读');
  }
  threads = [thread('member', { project: 'q' }), thread('idle', { workEnvironment: 'e' }, true), thread('loop', { project: 'q', parent: { id: 'loop' } })];
  assert.deepEqual(back(await ask()), [undefined, undefined, false]);
  assert.deepEqual(asked, ['parent', 'third'], '无关的会话不问');
});

test('自报一节的读取与核验者的选择', () => {
  assert.equal(selfReported('### 做了什么\nx\n### 自报未做与未验\n- 没验 iPad\n#### 细节\n更多\n'), '- 没验 iPad\n#### 细节\n更多');
  for (const report of ['', '### 自报未做与未验\n\n### 别的\nx', undefined]) assert.equal(selfReported(report), '');
  const reviewers = { '*': { agent: 'x' }, writer: { agent: 'y' }, 'writer|m1|high': { agent: 'z' } };
  assert.deepEqual([{ impl: 'writer', session: { model: 'm1', effort: 'high' } }, { impl: 'writer', session: { model: 'm1', effort: 'low' } }, { impl: 'other' }, { impl: 'other', picked: { agent: 'p' } }].map(input => pickReviewer({ reviewers, ...input }).agent), ['z', 'y', 'x', 'p']);
  assert.equal(pickReviewer({ impl: 'other' }), null);
  assert.equal(pickReviewer({ impl: 'writer', reviewers: { other: { agent: 'x' } } }), null, '没有适用的就是没有，不回退');
  // 依次是发起时选的、/canon 模式的角色、核验组合、角色模板第一套；几行时优先与作者不同的 Agent 或模型。
  const row = (agent, over = {}) => ({ role: 'verify', who: { agent, ...over } }), session = { agent: 'writer', model: 'm1' };
  const templates = [{ role: 'verify', who: { agent: 'unnamed' } }, { template: '甲', role: 'code', who: { agent: 'coder' } }, { template: '乙', ...row('second') }, { template: '甲', ...row('writer', { model: 'm1' }) }, { template: '甲', ...row('first') }];
  const every = { picked: { agent: 'p' }, modeRoles: [{ role: 'code', who: { agent: 'coder' } }, row('writer'), row('mode')], reviewers: { '*': { agent: 'table' } }, templates, impl: 'writer', session };
  const pick = over => pickReviewer({ ...every, ...over })?.agent;
  assert.deepEqual([pick(), pick({ picked: null }), pick({ picked: {}, modeRoles: [] }), pick({ picked: null, modeRoles: undefined, reviewers: {} })], ['p', 'mode', 'table', 'first']);
  assert.equal(pick({ picked: null, modeRoles: [{ role: 'code', who: { agent: 'coder' } }, { role: 'verify', who: {} }] }), 'table', '名单里没有可用的调研／核验就往下找');
  assert.equal(pick({ picked: null, modeRoles: [], reviewers: null, templates: [{ template: '甲', role: 'code', who: { agent: 'coder' } }, { template: '乙', ...row('second') }] }), undefined, '只看第一套模板');
  const among = (rows, over = {}) => pickReviewer({ modeRoles: rows, impl: 'writer', session, ...over });
  assert.deepEqual(among([row('writer', { model: 'm1' }), row('writer', { model: 'm2' })]), { agent: 'writer', model: 'm2' }, '同一 Agent 换个模型也行');
  assert.deepEqual(among([row('writer', { model: 'm1' }), row('writer')]), { agent: 'writer', model: 'm1' }, '都一样就用第一行');
  assert.equal(among([row('writer', { model: 'm1' }), row('other')], { session: { agent: 'coda://agents/x', model: 'm1' } }).agent, 'other', '作者按实例引用记的，也认它的实现 ID');
  assert.equal(among([row('one'), row('two')], { impl: '', session: null }).agent, 'one', '不知道作者是谁就用第一行');
});

test('要不要本人批准：两种写法的理由、说不清的地方、去重保序、200 字与条数上限；核对每条子运行的提交', () => {
  const base = 'main', baseSha = sha('b'), head = sha('a'), records = {};
  const item = (id, commit, outputs = {}, over = {}) => { records[id] = { state: 'succeeded', plugin: null, commit, inputs: { base: baseSha, head }, outputs, ...over }; return { workflow: id, runId: id, state: 'succeeded', outputs }; };
  const ask = (over = {}, read = id => records[id] ?? null) => ownerDecisions({ base, baseSha, head, approval: [item('default-guard', baseSha, { approvalReason: '' })], check: [], premerge: [], ...over }, read);
  assert.deepEqual(ask(), { base: baseSha, head, items: [], unknown: [] });
  const reasons = outputs => { const { items, unknown } = ask({ approval: [item('guard', baseSha, outputs)] }); return [items, unknown.map(text => text.replace('检查 guard（运行 guard）：', ''))]; };
  for (const [outputs, items, unknown = []] of [
    [{ approvalReason: '' }, []], [{ approvalReason: '[]' }, []], [{ ownerDecisions: '[]' }, []], [{ approvalReason: '', ownerDecisions: '[]' }, []],
    [{ ownerDecisions: '' }, [], ['ownerDecisions 不是合法 JSON']], [{ approvalReason: '甲', ownerDecisions: '' }, ['甲'], ['ownerDecisions 不是合法 JSON']], [{ ownerDecisions: '{}' }, [], ['ownerDecisions 不是 JSON 字符串数组']],
    [{ approvalReason: '改了 门禁\n\u0007第二行\u202e' }, ['改了 门禁 第二行']], [{ approvalReason: '{"a":1}' }, ['{"a":1}']], [{ approvalReason: 'null' }, ['null']],
    [{ approvalReason: '["甲","乙","甲"]', ownerDecisions: '["丙","乙"]' }, ['甲', '乙', '丙']],
    [{ approvalReason: ' \n ' }, [], ['approvalReason 只有空白']], [{ approvalReason: 3 }, [], ['approvalReason 不是字符串']], [{ approvalReason: ['甲'] }, [], ['approvalReason 不是字符串']],
    [{ approvalReason: '["甲",3,""]' }, ['甲'], ['approvalReason 第 2 项不是非空文字']], [{ ownerDecisions: '一句话' }, [], ['ownerDecisions 不是合法 JSON']],
  ]) assert.deepEqual(reasons(outputs), [items, unknown], JSON.stringify(outputs));
  const [[long]] = reasons({ approvalReason: '字'.repeat(201) }), [[full]] = reasons({ approvalReason: '字'.repeat(200) });
  assert.deepEqual([[...long].length, long.endsWith('…'), full], [200, true, '字'.repeat(200)]);
  // 按 JS 字符串长度算，与各仓的检查脚本一致；切口落在代理对中间就多退一个，不留半个字。
  for (const [text, expected] of [['😀'.repeat(100), '😀'.repeat(100)], ['😀'.repeat(101), `${'😀'.repeat(99)}…`], [`a${'😀'.repeat(100)}`, `a${'😀'.repeat(99)}…`]]) {
    const [[line]] = reasons({ approvalReason: text });
    assert.deepEqual([line, line.length <= 200, line.isWellFormed()], [expected, true, true]);
  }
  const [many] = reasons({ approvalReason: JSON.stringify(Array.from({ length: 25 }, (_, i) => `第 ${i} 项`)) });
  assert.deepEqual([many.length, many.at(-1)], [20, '另有 6 项，见各检查的运行']);

  // 0 个加入者、没成功、读不到、提交不符：都是说不清；已经给出的理由照收。
  const unknown = (over, read) => ask(over, read).unknown;
  assert.match(unknown({ approval: [] })[0], /目标分支 main（b{12}）没有配置仓内加入 approval 的保护检查流程/);
  assert.match(unknown({ approval: null, approvalError: '超时\n重试过' })[0], /没有成功：超时 重试过$/);
  assert.deepEqual(unknown({ check: null, premerge: null }), ['读不到项目检查（check）的运行', '读不到合并前检查（premerge）的运行']);
  assert.match(unknown({}, () => null)[0], /读不到运行记录/);
  assert.match(unknown({}, () => { throw new Error('断网'); })[0], /读不到运行记录/);
  assert.match(unknown({ approval: [item('guard', head, { approvalReason: '' })] })[0], /不是目标分支的提交/);
  const none = { approvalReason: '' }, guard = over => unknown({ approval: [item('guard', baseSha, none, over)] });
  for (const [inputs, why] of [[{ base: baseSha, head: sha('d') }, /输入 head 不是待合并的提交/], [{ base: baseSha }, /输入 head 不是/], [{ base: sha('d'), head }, /输入 base 不是目标分支的提交/], [{ head }, /输入 base 不是/], [undefined, /输入 base 不是/]]) {
    const found = guard({ inputs });
    assert.deepEqual(found.map(text => why.test(text)), [true], JSON.stringify(inputs));
  }
  // 插件也能加入 approval：只有它们的不算有保护检查，给出的理由照收；仓里自己有一条就够。
  const others = { plugin: 'other' }, foreign = ask({ approval: [item('theirs', baseSha, { approvalReason: '插件给的' }, others)] });
  assert.deepEqual([foreign.items, foreign.unknown.length], [['插件给的'], 1]);
  assert.match(foreign.unknown[0], /没有配置仓内加入 approval/);
  assert.match(guard({ plugin: undefined })[0], /没有配置仓内加入 approval/, '说不清归谁的不当作仓里的');
  assert.deepEqual(unknown({ approval: [item('theirs', baseSha, none, others), item('guard', baseSha, none)] }), []);
  // 没声明结束输出的流程，宿主给的是 {}：approval 必须写出结论，另两批可以不写；两个键写了一个就行。
  assert.deepEqual(unknown({ approval: [item('guard', baseSha)] }), ['检查 guard（运行 guard）：缺少 approvalReason 结束输出']);
  assert.deepEqual(unknown({ approval: [item('guard', baseSha, { ownerDecisions: '[]' })], check: [item('ci', head, {}, { inputs: {} })], premerge: [item('late', head, {}, { inputs: {} })] }), []);
  assert.match(unknown({ check: [item('ci', baseSha)] })[0], /不是待合并的提交/);
  assert.match(unknown({ premerge: [item('late', head, {}, { state: 'failed' })] })[0], /没有成功结束（failed）/);
  // 三批都一样：批次与运行记录里都没有 outputs 这个对象是说不清；有对象、只是没写这两个键的 check 与 premerge 是未上报，不拦。
  for (const [key, commit] of [['approval', baseSha], ['check', head], ['premerge', head]]) for (const missing of [undefined, null, 'x', []]) {
    const lost = { ...item('lost', commit), outputs: missing };
    records.lost.outputs = missing;
    assert.deepEqual(unknown({ [key]: [lost] }), ['检查 lost（运行 lost）：缺少结束输出 outputs'], `${key}：${JSON.stringify(missing)}`);
    records.lost.outputs = key === 'approval' ? none : {};
    assert.deepEqual(unknown({ [key]: [lost] }), [], `${key}：批次没带，记录里有`);
  }
  assert.deepEqual(unknown({ check: [item('ci', head)] }, id => id === 'ci' ? null : records[id]), ['检查 ci（运行 ci）：读不到运行记录，核对不了它查的是哪个提交']);
  // 整批没有成功：成功的那几条给出的理由照收，失败的写明；一条都没发起的只说整批，不说没有配置。
  item('told', baseSha, { approvalReason: '改了门禁' }); item('broke', baseSha, {}, { state: 'failed', outputs: undefined });
  const called = ['told', 'broke'].map(id => ({ workflow: id, runId: id, state: records[id].state })), part = ask({ approval: called, approvalFailed: true, approvalError: '其中一条失败' });
  assert.deepEqual([part.items, part.unknown], [['改了门禁'], ['目标分支的保护检查（approval）没有成功：其中一条失败', '检查 broke（运行 broke）：缺少结束输出 outputs', '检查 broke（运行 broke）：运行没有成功结束（failed）']]);
  assert.deepEqual(unknown({ approval: [], approvalFailed: true }), ['目标分支的保护检查（approval）没有成功']);
  const stale = ask({ approval: [item('guard', sha('d'), { approvalReason: '改了门禁' })] });
  assert.deepEqual([stale.items, stale.unknown.length], [['改了门禁'], 1]);
  // 批次里没带结束输出的，从运行记录里读；记录里也没有就是没给理由，提交仍要对得上。
  const bare = item('guard', baseSha, { approvalReason: '记录里有' });
  delete bare.outputs;
  assert.deepEqual(ask({ approval: [bare] }).items, ['记录里有']);
});

test('合并策略：至多一行、只认 until、带时区、最长 7 天；还要本人开工', () => {
  const now = Date.parse('2026-01-01T00:00:00Z'), until = '2026-01-08T00:00:00Z';
  assert.deepEqual([undefined, null, []].map(value => mergePolicy(value, now)), [null, null, null]);
  assert.deepEqual(mergePolicy([{ until }], now), { until });
  assert.deepEqual(mergePolicy([{ until: '2026-01-01T09:00:00+08:00' }], now), { until: '2026-01-01T09:00:00+08:00' });
  for (const [value, why] of [[[{ until }, { until }], /只能有一行/], [[{ until, overrides: true }], /只有 until/], [{ until }, /只能有一行/], [[{}], /时区/], [[{ until: '2026-01-02T00:00:00' }], /时区/], [[{ until: '2026-02-30T00:00:00Z' }], /时区/],
    [[{ until: [until] }], /时区/], [[{ until: '2026-01-01T00:00:00Z' }], /到期/], [[{ until: '2026-01-08T00:00:01Z' }], /超过现在起 7 天/]]) assert.match(mergePolicy(value, now).problem, why, JSON.stringify(value));
  const before = process.env.CODA_PLUGIN_SETTINGS;
  try {
    process.env.CODA_PLUGIN_SETTINGS = JSON.stringify({ 'canon.mergePolicy': [{ until: later() }] });
    assert.ok(currentPolicy({ CODA_RUN_START: 'user' }).until);
    for (const start of [undefined, 'other', 'agent', 'schedule']) assert.match(currentPolicy({ CODA_RUN_START: start }).problem, /不是你本人开工/);
  } finally { if (before === undefined) delete process.env.CODA_PLUGIN_SETTINGS; else process.env.CODA_PLUGIN_SETTINGS = before; }
});

test('canon-target-branch：设置优先，没填问 origin 的默认分支，都没有就失败', t => {
  const w = world(t), { git } = repository(w), run = settings => spawnSync(process.execPath, [join(PLUGIN, 'scripts/target-branch.mjs')], { cwd: w.at('repo'), env: { ...w.env, CODA_PLUGIN_SETTINGS: settings }, encoding: 'utf8' });
  assert.equal(run('{"canon.targetBranch":" dev "}').stdout.trim(), 'dev');
  assert.equal(run('{}').stdout.trim(), 'main');
  git('remote', 'remove', 'origin');
  const lost = run('{}');
  assert.notEqual(lost.status, 0);
  assert.match(lost.stderr, /读不到仓库默认分支/);
  assert.equal(manifest.contributes.commands[0].name, 'canon-target-branch');
});

test('意图确认：立即结束，交出运行 ID 与开工来历；没有来历的不算本人', async t => {
  for (const [start, startedBy] of [['user', 'user'], ['other', 'other'], ['', 'other']]) {
    const w = world(t);
    w.env.CODA_RUN_START = start;
    const { end, outcome, intentId, startedBy: by, path } = await walk(w, 'intent', { inputs: { title: '三棒的需求' }, message: '整单' });
    assert.deepEqual([end, outcome, intentId, by, path], ['done', 'confirmed', RUN, startedBy, ['start', 'confirm', 'done']]);
  }
});

test('插件里不写任何一家 Agent 或厂商的名字，也没有发包等待、设备与真实环境验证的残留', () => {
  const files = readdirSync(PLUGIN, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => join(e.parentPath, e.name)).filter(path => !path.includes('node_modules') && !/LICENSE$/.test(path));
  assert.ok(files.length > 15);
  for (const path of files) assert.doesNotMatch(readFileSync(path, 'utf8'), /异厂|同厂|claude|codex|kimi|grok|opencode|npm-published|publish-runs|memberReady|release-auto|live-record/i, path);
});

test('脚本不引入宿主没有的东西：流程只用宿主提供的动作，提示词的占位都由脚本填', () => {
  const actions = [...`${bpmn('develop')}${bpmn('deliver')}${bpmn('intent')}`.matchAll(/coda:action="([^"]+)"/g)].map(([, action]) => action);
  assert.deepEqual([...new Set(actions)].sort(), ['fast-forward-repo', 'hook-joiners', 'run-workflows', 'session-environment-changes', 'tell-session']);
  const source = readFileSync(join(PLUGIN, 'scripts/verify.mjs'), 'utf8');
  for (const file of ['verify', 'scope-full', 'scope-narrow', 'scope-reworded']) for (const [, name] of readFileSync(join(PLUGIN, `prompts/${file}.md`), 'utf8').replace(/^<!--[\s\S]*?-->/, '').matchAll(/\{\{(\w+)\}\}/g)) assert.match(source, new RegExp(`\\b${name}(?::|,| })`), name);

});

test('等 GitHub 检查：确认不会有检查就零等待放行；说不准照旧等 120 秒登记，期间登记了就等它跑完；读不到不算通过', async () => {
  const run = async (lists, silent) => {
    let reads = 0, slept = 0, asked = 0;
    const list = await waitForChecks('url', { list: () => lists[Math.min(reads++, lists.length - 1)], silent: () => { asked++; return silent; }, sleep: async ms => { assert.equal(ms, 10_000); slept += ms; } });
    return [list, slept, asked];
  };
  const pass = [{ name: 'CI', bucket: 'pass' }], pending = [{ name: 'CI', bucket: 'pending' }];
  assert.deepEqual(await run([[]], true), [[], 0, 1], '没有 CI：一次都不等');
  assert.deepEqual(await run([[]], false), [[], 120_000, 1], '有工作流但一直没登记：等满窗口，只问一次');
  assert.deepEqual(await run([[], [], pending, pass], false), [pass, 30_000, 1], '有工作流、稍后才登记：等它跑完');
  assert.deepEqual(await run([pass], true), [pass, 0, 0], '已有检查就不用问');
  assert.deepEqual(await run([null, []], true), [[], 10_000, 1], '先读不到，读到没有检查时再问');
  assert.deepEqual(await run([null], true), [null, 40_000, 0], '连续 5 次读不到');
});

test('确认不会有检查：两个分支都没有相关工作流、提交上也没有检查与状态才算；有工作流或查不明白都不算', () => {
  const head = sha('a'), at = (path, ref) => `repos/acme/app/contents/${path}?ref=${ref}`, dir = '.github/workflows', none = { [`repos/acme/app/commits/${head}/status`]: '0', [`repos/acme/app/commits/${head}/check-runs`]: '0' };
  const file = name => ({ name, path: `${dir}/${name}`, type: 'file' });
  const ask = (api, url = 'https://github.com/acme/app/pull/1') => neverChecked(url, (args, env) => {
    assert.equal(env.GH_REPO, 'github.com/acme/app');
    if (args[0] === 'pr') return { status: 0, stdout: JSON.stringify({ headRefOid: head, baseRefName: 'main' }), stderr: '' };
    const found = api[args.find(arg => arg.startsWith('repos/'))];
    if (found === undefined) return { status: 1, stdout: '{}', stderr: 'gh: Not Found (HTTP 404)' };
    return found.stderr ? { status: 1, stdout: '', ...found } : { status: 0, stdout: typeof found === 'string' ? found : JSON.stringify(found), stderr: '' };
  });
  const flow = (name, text, refs = [head, 'main']) => Object.fromEntries(refs.flatMap(ref => [[at(dir, ref), [file(name)]], [at(`${dir}/${name}`, ref), text]]));
  assert.equal(ask(none), true, '没有 .github/workflows');
  assert.equal(ask({ ...none, [at(dir, head)]: [], [at(dir, 'main')]: [file('README.md')] }), true, '目录里没有工作流文件');
  assert.equal(ask({ ...none, ...flow('nightly.yml', 'on:\n  schedule:\n    - cron: 0 0 * * *\n') }), true, '只有定时的工作流');
  for (const [name, api] of Object.entries({
    '有 pull_request 工作流，检查还没登记': flow('ci.yaml', 'on: [pull_request]'),
    '有 push 工作流': flow('ci.yml', 'on:\n  push:\n'),
    '只有目标分支上新加了工作流': flow('ci.yml', 'on: pull_request_target', ['main']),
    '已有外部状态': { [`repos/acme/app/commits/${head}/status`]: '1' },
    '已有检查运行': { [`repos/acme/app/commits/${head}/check-runs`]: '2' },
    '查询出错': { [at(dir, head)]: { stderr: 'gh: Server Error (HTTP 502)' } },
    '引用不在': { [at(dir, 'main')]: { stderr: 'gh: No commit found for the ref main (HTTP 404)' } },
    '工作流内容读不到': { [at(dir, head)]: [file('ci.yml')] },
    '状态读不到': { [`repos/acme/app/commits/${head}/status`]: { stderr: 'gh: Not Found (HTTP 404)' } },
  })) assert.equal(ask({ ...none, ...api }), false, name);
  assert.equal(ask(none, '不是 PR 地址'), false);
});

// 需求交付的流程定义（plugins/composer/.coda/workflows/deliver.bpmn）：静态读 BPMN，网关条件用同版本 FEEL 求值。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fieldsProblem, readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';
import { evaluateTyped } from './feel.mjs';
import { preauthFields, PROTECTED_CATEGORIES } from '../../../plugins/composer/scripts/deliver-lib.mjs';

const xml = readFileSync(new URL('../../../plugins/composer/.coda/workflows/deliver.bpmn', import.meta.url), 'utf8');

async function load() {
  const { root, problem } = await readWorkflow(xml, 'deliver');
  assert.ok(!problem, problem);
  const process = root.rootElements.find(e => e.$type === 'bpmn:Process');
  const collect = list => list.flatMap(e => [e, ...e.flowElements ? collect(e.flowElements) : []]);
  const elements = collect(process.flowElements), nodes = Object.fromEntries(elements.map(e => [e.id, e]));
  const params = id => Object.fromEntries((nodes[id].extensionElements?.values ?? []).filter(v => v.$type === 'coda:Param').map(v => [v.name, v.value]));
  const route = (id, context = {}) => {
    const flows = elements.filter(e => e.sourceRef === nodes[id]);
    return (flows.find(e => e.conditionExpression && evaluateTyped(e.conditionExpression.body.slice(1), context)) ?? nodes[id].default ?? flows[0]).targetRef.id;
  };
  const boundary = id => elements.find(e => e.$type === 'bpmn:BoundaryEvent' && e.attachedToRef === nodes[id]);
  return { nodes, params, route, boundary, elements };
}

test('需求交付流程通过方言校验；发现读环境改动，失败经错误边界降级为非环境收集', async () => {
  assert.equal(await workflowProblem(xml, 'deliver'), null);
  const { nodes, route, boundary } = await load();
  assert.equal(route('init'), 'preauth-choice');
  assert.equal(route('preauth-choice', { inputs: { offerPreauthorization: false, continuous: false } }), 'discover');
  assert.equal(nodes.discover.action, 'session-environment-changes');
  assert.equal(route(boundary('discover').id), 'plain');
  assert.equal(route('discover'), 'environment');
  assert.equal(route('environment'), 'context');
  assert.equal(route('plain'), 'context');
  assert.equal(route('context'), 'collect-gate');
  for (const [continuous, card] of [[false, 'collect'], [true, 'collect-continuous']]) {
    assert.equal(route('collect-gate', { inputs: { continuous } }), card);
    assert.equal(route(card), 'check-scope');
  }
  for (const [value, target] of [['collect', 'context'], ['discover', 'discover'], ['none', 'nothing'], ['done', 'summary'], ['stop', 'stopped'], ['cleanup', 'acceptance-cleanup'], ['acceptance', 'acceptance-heads'], ['sign', 'sign-next']]) {
    assert.equal(route('after-register', { register: { route: value } }), target, value);
  }
  assert.deepEqual(nodes.collect.extensionElements.values.map(v => v.id), ['register', 'scope', 'rescan', 'none', 'stop']);
  assert.deepEqual(nodes['collect-continuous'].extensionElements.values.map(v => v.id), ['register', 'scope', 'rescan', 'none', 'complete', 'stop']);
  // 另一张卡没出过（null）；手动登记的冻结环境只有「完成长程交付」先重读。
  const response = nodes.register.extensionElements.values.find(v => v.name === 'RESPONSE').value.slice(1);
  for (const continuous of [false, true]) for (const environmentMode of ['', 'simple', 'develop']) for (const hasEnvironment of ['true', 'false']) {
    for (const { id: choice } of nodes[continuous ? 'collect-continuous' : 'collect'].extensionElements.values) {
      const refresh = environmentMode ? ['register', 'scope', 'none', 'complete'].includes(choice) : hasEnvironment === 'true' && choice === 'complete';
      const context = { inputs: { environmentMode, continuous }, context: { hasEnvironment }, collect: continuous ? null : { choice }, 'collect-continuous': continuous ? { choice } : null };
      assert.equal(route('check-scope', context), refresh ? 'refresh' : 'register', JSON.stringify(context));
      assert.deepEqual(evaluateTyped(response, context), { choice });
    }
  }
  assert.equal(nodes.refresh.action, 'session-environment-changes');
  assert.equal(route(boundary('refresh').id), 'discover');
  assert.equal(route('refresh'), 'refreshed');
  assert.equal(route('refreshed'), 'register');
  assert.equal(route('acceptance-heads'), 'acceptance');
  assert.equal(route('acceptance-route', { acceptance: { route: 'passed' } }), 'sign-next');
});

test('签署按成员逐个调用 hook-joiners（仓实例或项目、head、merged），不超过 12 项进单张批准卡，超过先逐仓配置', async () => {
  const { nodes, params, route } = await load();
  assert.equal(route('sign-gate', { 'sign-next': { route: 'joiners', instance: '', project: 'p-coda' } }), 'joiners');
  assert.equal(route('sign-gate', { 'sign-next': { route: 'joiners', instance: 'i-coda', project: '' } }), 'joiners-instance');
  assert.equal(route('sign-gate', { 'sign-next': { route: 'card', instance: '' } }), 'sign-card');
  assert.equal(route('sign-gate', { 'sign-next': { route: 'collect', instance: '' } }), 'context');
  assert.equal(nodes.joiners.action, 'hook-joiners');
  assert.deepEqual(params('joiners'), { project: '=sign-next.project', commit: '=sign-next.commit', hook: 'merged' });
  assert.equal(nodes['joiners-instance'].action, 'hook-joiners');
  assert.deepEqual(params('joiners-instance'), { instance: '=sign-next.instance', commit: '=sign-next.commit', hook: 'merged' });
  for (const id of ['joiners', 'joiners-instance']) assert.equal(route(id), 'sign-record');
  // 记的是刚跑过的那一个节点的结果：另一个可能还留着上一个成员的。
  const recorded = instance => ['LIST', 'DIGEST'].map(name => evaluateTyped(envOf(nodes, 'sign-record')[name].slice(1), { 'sign-next': { instance },
    joiners: { list: 'p', optionsDigest: 'p1' }, 'joiners-instance': { list: 'i', optionsDigest: 'i1' } }));
  assert.deepEqual([recorded(''), recorded('i-coda')], [['p', 'p1'], ['i', 'i1']]);
  assert.equal(route('sign-record'), 'sign-next');
  assert.equal(route('card-gate', { 'sign-card': { route: 'approve' } }), 'approve');
  assert.equal(route('card-gate', { 'sign-card': { route: 'configure' } }), 'configure-next');
  assert.equal(route('card-gate', { 'sign-card': { route: 'auto' } }), 'auto-approval');
  assert.equal(route('auto-approval'), 'after-auto-approval');
  for (const [value, target] of [['sign', 'sign-card'], ['merge', 'merge']]) assert.equal(route('after-auto-approval', { 'auto-approval': { route: value } }), target);
  assert.equal(route('configure-gate', { 'configure-next': { route: 'configure' } }), 'configure');
  assert.equal(route('configure-gate', { 'configure-next': { route: 'card' } }), 'approve-list');
  assert.equal(route('configure-result-gate', { 'configure-result': { route: 'configure' } }), 'configure');
  assert.equal(route('configure-result-gate', { 'configure-result': { route: 'next' } }), 'configure-next');
  const choices = id => nodes[id].extensionElements.values.filter(v => v.$type === 'coda:Choice').map(v => [v.id, v.name, v.optionList?.[0]?.value ?? v.optionList?.value ?? null]);
  // 批准卡带空的 coda:fields：卡上不多出字段，宿主据此只交用户本人答复（上层会话的 Agent 不能代答、代勾确认项）。
  for (const id of ['approve', 'approve-list']) {
    assert.equal(nodes[id].assignee, 'user');
    assert.deepEqual(nodes[id].extensionElements.values.filter(v => v.$type === 'coda:Fields').map(v => v.value), ['="[]"'], id);
  }
  assert.deepEqual(choices('approve').map(([id, name]) => [id, name]), [['approve', '批准合并'], ['stop', '暂不合并']]);
  assert.match(xml, /<coda:choice id="approve" name="批准合并" primary="true"><coda:optionList value="=sign-card.options" \/><\/coda:choice>/);
  assert.deepEqual(choices('approve-list').map(([id, name]) => [id, name]), [['approve', '批准此清单'], ['revise', '返回修改'], ['stop', '暂不合并']]);
  // 暂不合并时先收回当前验收环境。
  for (const [value, target] of [['approve', 'approve'], ['collect', 'context'], ['cleanup', 'acceptance-cleanup'], ['merge', 'merge']]) assert.equal(route('after-approval', { approval: { route: value } }), target);
  for (const [value, target] of [['configure', 'configure-next'], ['collect', 'context'], ['cleanup', 'acceptance-cleanup'], ['merge', 'merge']]) assert.equal(route('after-approval-list', { 'approval-list': { route: value } }), target);
  assert.ok(!xml.includes('fill'), '没有批准后补字');
});

test('逐仓合并与合并后流程：run-workflows 带仓实例或项目、真实合并提交、only、expectedOptions、inputs；失败经重列选项判断 binding_conflict', async () => {
  const { nodes, params, route, boundary } = await load();
  for (const [value, target] of [['hooks', 'hook-next'], ['collect', 'context'], ['cleanup', 'acceptance-cleanup'], ['reconcile', 'reconcile'], ['release', 'release-ask']]) assert.equal(route('after-merge', { merge: { route: value } }), target);
  for (const [value, target] of [['merge', 'merge'], ['release', 'release-ask'], ['sign', 'sign-next'], ['acceptance', 'acceptance-heads'], ['done', 'summary'], ['cleanup', 'acceptance-cleanup']]) assert.equal(route('hook-gate', { 'hook-next': { route: value, instance: '' } }), target);
  for (const [instance, target] of [['', 'run-hook'], ['i-coda', 'run-instance-hook']]) assert.equal(route('hook-gate', { 'hook-next': { route: 'run', instance } }), target);
  assert.equal(nodes['run-hook'].action, 'run-workflows');
  assert.deepEqual(params('run-hook'), { project: '=hook-next.project', commit: '=hook-next.commit', hook: 'merged', only: '=hook-next.only', expectedOptions: '=hook-next.expected', inputs: '=hook-next.inputs' });
  const { project, ...same } = params('run-hook');
  assert.equal(nodes['run-instance-hook'].action, 'run-workflows');
  assert.deepEqual(params('run-instance-hook'), { instance: '=hook-next.instance', ...same });
  for (const id of ['run-hook', 'run-instance-hook']) assert.equal(route(id), 'hook-done');
  const picked = (id, name, instance, context) => evaluateTyped(envOf(nodes, id)[name].slice(1), { 'hook-next': { instance }, ...context });
  const runs = { 'run-hook': { runs: 'p' }, 'run-instance-hook': { runs: 'i' } };
  assert.deepEqual([picked('hook-done', 'RUNS', '', runs), picked('hook-done', 'RUNS', 'i-coda', runs)], ['p', 'i']);
  // 失败先记下原始错误与子运行，只有 binding_conflict 才重列选项；重列失败也交回主 Agent。
  for (const id of ['run-hook', 'run-instance-hook']) assert.equal(route(boundary(id).id), 'hook-error');
  for (const [instance, target] of [['', 'hook-check'], ['i-coda', 'hook-check-instance']]) assert.equal(route('hook-error-gate', { 'hook-error': { route: 'rebind' }, 'hook-next': { instance } }), target);
  assert.equal(route('hook-error-gate', { 'hook-error': { route: 'failed' }, 'hook-next': { instance: 'i-coda' } }), 'hook-stuck');
  assert.deepEqual(params('hook-check'), { project: '=hook-next.project', commit: '=hook-next.commit', hook: 'merged' });
  assert.deepEqual(params('hook-check-instance'), { instance: '=hook-next.instance', commit: '=hook-next.commit', hook: 'merged' });
  for (const id of ['hook-check', 'hook-check-instance']) assert.deepEqual([route(id), route(boundary(id).id)], ['hook-failed', 'hook-stuck']);
  const lists = { 'hook-check': { list: 'p', optionsDigest: 'p1' }, 'hook-check-instance': { list: 'i', optionsDigest: 'i1' } };
  for (const [instance, want] of [['', ['p', 'p1']], ['i-coda', ['i', 'i1']]]) assert.deepEqual(['LIST', 'DIGEST'].map(name => picked('hook-failed', name, instance, lists)), want);
  assert.equal(route('hook-failed-gate', { 'hook-failed': { route: 'reapprove' } }), 'rebind-next');
  assert.equal(route('rebind-next-gate', { 'rebind-next': { route: 'page' } }), 'hooks-approval');
  assert.equal(route('rebind-next-gate', { 'rebind-next': { route: 'card' } }), 'hooks-final');
  assert.deepEqual(nodes['hooks-final'].extensionElements.values.map(v => [v.id, v.name]), [['approve', '批准此清单'], ['revise', '返回修改'], ['skip', '都不运行']]);
  assert.equal(route('hooks-final'), 'rebind-final');
  assert.equal(route('after-rebind-final', { 'rebind-final': { route: 'page' } }), 'rebind-next');
  assert.equal(route('after-rebind-final', { 'rebind-final': { route: 'next' } }), 'hook-next');
  // 分页的答复带着准备这一页时定下的页号。
  const env = id => Object.fromEntries(nodes[id].extensionElements.values.filter(v => v.$type === 'coda:Env').map(v => [v.name, v.value]));
  assert.equal(env('rebind').PAGE, '=rebind-next.page');
  assert.equal(env('configure-result').PAGE, '=configure-next.page');
  assert.match(xml, /<coda:optionList value="=rebind-next\.options" \/>/);
  assert.equal(route('after-rebind', { rebind: { route: 'page' } }), 'rebind-next');
  assert.equal(route('hook-failed-gate', { 'hook-failed': { route: 'failed' } }), 'hook-stuck');
  assert.equal(nodes['hooks-approval'].assignee, 'user');
  assert.ok(nodes['hook-stuck'].documentation[0].text.startsWith('{{hook-error.body}}'));
  assert.ok((nodes['hook-next'].extensionElements.values).some(v => v.name === 'DEVICES' && v.value === '=inputs.devices'));
  assert.equal(route('after-rebind', { rebind: { route: 'reapprove' } }), 'hooks-approval');
  assert.equal(route('after-rebind', { rebind: { route: 'next' } }), 'hook-next');
  assert.equal(route('after-hook-stuck', { 'hook-stuck-result': { route: 'next' } }), 'hook-next');
  assert.equal(route('after-reconcile', { 'reconcile-result': { route: 'merge' } }), 'merge');
  assert.equal(route('after-reconcile', { 'reconcile-result': { route: 'collect' } }), 'context');
  assert.equal(route('after-reconcile', { 'reconcile-result': { route: 'cleanup' } }), 'acceptance-cleanup', '退回登记前先回收本轮验收环境');
  // 入队态选「退回登记，重跑检查」但 PR 仍在队列：留在确认卡，任务正文换成处理结果写明的原因。
  assert.equal(route('after-reconcile', { 'reconcile-result': { route: 'reconcile' } }), 'reconcile');
  // 确认卡改用人话：节点、选项 ID 不变，名称与说明换掉，不再出现「人工对账」「交回收集」「重新核对」。
  assert.deepEqual([nodes.reconcile.name, nodes.reconcile.noteLabel, nodes['reconcile-result'].name, nodes['after-reconcile'].name],
    ['确认 PR 合并状态', '处理说明', '记录处理结果', '处理结果']);
  assert.deepEqual(nodes.reconcile.extensionElements.values.map(v => [v.id, v.name]), [['retry', '再查一次'], ['collect', '退回登记，重跑检查']]);
  assert.match(nodes.reconcile.documentation[0].text, /去 GitHub 看这条 PR 现在的真实状态.*「再查一次」.*「退回登记，重跑检查」.*移出队列或关闭自动合并/s);
  assert.ok(!/人工对账|交回收集|重新核对/.test(xml));
  assert.ok(nodes.reconcile.documentation[0].text.startsWith('{{if reconcile-result.problem = null or reconcile-result.problem = "" then merge.problem else reconcile-result.problem}}'));
  // 发布回执按 release-ask 定位的阶段核验，重放认得出已落盘的回执。
  assert.equal(env('release-result').STAGE, '=release-ask.stage');
  // 对账结论按对账卡的序号落盘：答的是哪张卡，看最近一次停下的是对账结论还是合并。
  assert.equal(env('reconcile-result').HOLD, '=if reconcile-result.hold = null or reconcile-result.hold = "" then merge.hold else reconcile-result.hold');
  for (const id of ['merge', 'reconcile-result']) assert.ok(nodes[id].extensionElements.values.some(v => v.$type === 'coda:Output' && v.name === 'hold'), id);
  const hold = context => evaluateTyped(env('reconcile-result').HOLD.slice(1), context);
  assert.equal(hold({ merge: { hold: '1' }, 'reconcile-result': null }), '1');
  assert.equal(hold({ merge: { hold: '1' }, 'reconcile-result': { hold: '2' } }), '2');
  assert.equal(hold({ merge: { hold: '3' }, 'reconcile-result': { hold: '' } }), '3');
  for (const [value, target] of [['release', 'release'], ['done', 'summary'], ['collect', 'context'], ['cleanup', 'acceptance-cleanup']]) assert.equal(route('after-release', { 'release-result': { route: value } }), target);
  assert.ok(!boundary('merge'), '合并失败不走错误边界，脚本自己判定并保留台账');
  assert.ok(!xml.includes('--auto'));
  for (const old of ['integrate', 'release-merged', '放行合并', '最后一个合并提交']) assert.ok(!xml.includes(old), old);
});

test('合并后按成员同步本机托管克隆：hook-next 给出 sync 才走 fast-forward-repo，显式带仓实例或项目、目标分支、合并提交与仓库；正常结束与出错边界都记下结果后回到 hook-next', async () => {
  const { nodes, params, route, boundary, elements } = await load();
  for (const [instance, target] of [['', 'sync-local'], ['i-coda', 'sync-instance']]) assert.equal(route('hook-gate', { 'hook-next': { route: 'sync', instance } }), target);
  assert.equal(nodes['sync-local'].action, 'fast-forward-repo');
  assert.deepEqual(params('sync-local'), { project: '=hook-next.project', branch: '=hook-next.branch', commit: '=hook-next.commit', repo: '=hook-next.repo' });
  assert.equal(nodes['sync-instance'].action, 'fast-forward-repo');
  assert.deepEqual(params('sync-instance'), { instance: '=hook-next.instance', branch: '=hook-next.branch', commit: '=hook-next.commit', repo: '=hook-next.repo' });
  const outputs = nodes['hook-next'].extensionElements.values.filter(v => v.$type === 'coda:Output').map(v => v.name);
  for (const name of ['member', 'instance', 'project', 'branch', 'commit', 'repo']) assert.ok(outputs.includes(name), name);
  for (const id of ['sync-local', 'sync-instance']) {
    assert.deepEqual(elements.filter(e => e.targetRef === nodes[id]).map(e => e.sourceRef.id), ['hook-gate'], '只从 hook-next 进来');
    assert.deepEqual([route(id), route(boundary(id).id)], ['sync-done', 'sync-broke']);
  }
  const env = id => Object.fromEntries(nodes[id].extensionElements.values.filter(v => v.$type === 'coda:Env').map(v => [v.name, v.value]));
  const results = kind => Object.fromEntries(['result', 'reason', 'before', 'after'].map(name => [name, `${kind}-${name}`]));
  for (const [instance, kind] of [['', 'p'], ['i-coda', 'i']]) assert.deepEqual(Object.fromEntries(Object.entries(env('sync-done')).map(([name, value]) => [name, evaluateTyped(value.slice(1), {
    'hook-next': { instance, member: 'run-1' }, 'sync-local': results('p'), 'sync-instance': results('i') })])),
  { MEMBER: 'run-1', RESULT: `${kind}-result`, REASON: `${kind}-reason`, BEFORE: `${kind}-before`, AFTER: `${kind}-after` });
  assert.deepEqual(env('sync-broke'), { MEMBER: '=hook-next.member' }, '出错边界不读 sync-local 留下的旧结果');
  for (const id of ['sync-done', 'sync-broke']) {
    assert.match(nodes[id].script, /deliver\.mjs" sync-done$/);
    assert.equal(route(id), 'hook-next');
  }
});

test('仓实例与项目两个参数互斥：没有哪个节点两个都写，每个 project 节点都有同一动作、其余参数相同的 instance 节点', async () => {
  const { params, elements } = await load();
  const services = elements.filter(e => ['hook-joiners', 'run-workflows', 'fast-forward-repo'].includes(e.action)).map(e => ({ action: e.action, ...params(e.id) }));
  const [byInstance, byProject] = [services.filter(p => 'instance' in p), services.filter(p => 'project' in p)];
  assert.equal(byInstance.length + byProject.length, services.length, '每个节点恰好写一个');
  assert.deepEqual(byInstance.map(({ instance, ...rest }) => rest), byProject.map(({ project, ...rest }) => rest));
  assert.equal(services.length, 8);
});

const values = (nodes, id) => nodes[id].extensionElements?.values ?? [];
const envOf = (nodes, id) => Object.fromEntries(values(nodes, id).filter(v => v.$type === 'coda:Env').map(v => [v.name, v.value]));

test('预授权合并：开关默认关；开了才并行出一张只有本人能答的卡，两支不汇合，拒绝由不带 errorRef 的边界接住，顶层结束都是终止结束', async () => {
  const { nodes, route, boundary, elements } = await load();
  const input = elements[0].$parent.extensionElements.values.find(v => v.name === 'offerPreauthorization');
  assert.deepEqual([input.type, input.default, input.label], ['boolean', 'false', '询问预授权合并']);
  for (const inputs of [{ offerPreauthorization: true, continuous: false }, { offerPreauthorization: false, continuous: true }]) assert.equal(route('preauth-choice', { inputs }), 'preauth-mark');
  // 轮次在出卡之前记好，卡之后不再有步骤。
  assert.equal(route('preauth-mark'), 'preauth-fork');
  assert.equal(nodes['preauth-fork'].$type, 'bpmn:ParallelGateway');
  assert.deepEqual(elements.filter(e => e.sourceRef === nodes['preauth-fork']).map(e => e.targetRef.id).sort(), ['discover', 'preauthorization']);
  assert.equal(nodes.preauthorization.assignee, 'user');
  assert.deepEqual(values(nodes, 'preauthorization').map(v => [v.$type, v.id ?? v.value, v.name]),
    [['coda:Fields', '=init.preauthFields', undefined], ['coda:Choice', 'authorize', '预授权'], ['coda:Choice', 'authorize-overrides', '预授权（允许主 Agent 带问题放行）'], ['coda:Choice', 'decline', '不预授权']]);
  const [, normal, extended] = values(nodes, 'preauthorization');
  assert.equal(normal.primary, true);
  assert.notEqual(extended.primary, true);
  assert.ok(values(nodes, 'init').some(v => v.$type === 'coda:Output' && v.name === 'preauthFields'));
  assert.equal(fieldsProblem(preauthFields), null);
  assert.deepEqual([preauthFields.length, preauthFields[0].id, preauthFields[0].required, preauthFields[0].default, preauthFields[0].options.map(o => o.id)],
    [1, 'allowedScopes', false, [], ['constructionRules', 'checkDecisions', 'dataMigration', 'externalAuth']]);
  assert.deepEqual(values(nodes, 'collect')[0].options.map(o => [o.id, o.shown, o.default]),
    ['noProtectedChanges', ...PROTECTED_CATEGORIES].map(id => [id, '=inputs.offerPreauthorization or inputs.continuous or context.mergePolicy = true', 'false']));
  // 只开了合并策略时登记卡也给勾选项；整理登记信息的 "true" / "false" 由引擎转成布尔值。
  const shown = values(nodes, 'collect')[0].options[0].shown.slice(1);
  for (const [offerPreauthorization, mergePolicy, expected] of [[false, false, false], [false, true, true], [true, false, true]]) {
    assert.equal(evaluateTyped(shown, { inputs: { offerPreauthorization, continuous: false }, context: { mergePolicy: String(mergePolicy) } }), expected);
  }
  assert.ok(values(nodes, 'context').some(v => v.$type === 'coda:Output' && v.name === 'mergePolicy'));
  assert.deepEqual(values(nodes, 'collect-continuous')[0].options.map(o => [o.id, o.name, o.shown, o.default]), values(nodes, 'collect')[0].options.map(o => [o.id, o.name, undefined, 'false']), '长程模式总是给出');
  assert.ok(nodes.preauthorization.documentation[0].text.includes('\n\n任何一条不满足，照常出批准卡等你，卡上会写明原因。\n\n如果主 Agent 核对时遗漏了须你批准的改动，检查也没有报出来，仍可能自动合并。\n\n'));
  assert.ok(nodes.preauthorization.documentation[0].text.includes('\n- 各仓的检查没有报出留给你决定的改动，或者你勾选放行了「骨架与检查报出的本人决定项」。说不清有没有的，勾了也算不满足。\n'));
  assert.match(nodes.preauthorization.documentation[0].text, /协议大版本升级和更新通道变更不在其中：只要涉及，一定出批准卡等你。[\s\S]*原地续跑，已答的授权仍然有效/);
  assert.equal(boundary('preauthorization').eventDefinitions[0].errorRef, undefined);
  assert.equal(route(boundary('preauthorization').id), 'preauth-end');
  assert.equal(route('preauthorization'), 'preauth-end');
  assert.equal(nodes['preauth-mark'].script, 'echo "attempt=$RUN_ATTEMPT" >> "$GITHUB_OUTPUT"');
  const terminates = id => (nodes[id].eventDefinitions ?? []).some(e => e.$type === 'bpmn:TerminateEventDefinition');
  assert.deepEqual(elements.filter(e => e.$type === 'bpmn:EndEvent' && terminates(e.id)).map(e => e.id).sort(), ['done', 'nothing', 'stopped']);
  // 脚本读的预授权与轮次：漏传 merge 的轮次，自动签署都会被当作没签；漏传 approval 的，「暂不合并」认不出是哪张预授权卡。
  const attempt = { RUN_ATTEMPT: '=run.attempt' }, marked = { PREAUTH_ATTEMPT: '=preauth-mark.attempt', ...attempt };
  const preauth = { PREAUTH_OFFERED: '=inputs.offerPreauthorization or inputs.continuous', PREAUTH: '=preauthorization', ...marked };
  assert.deepEqual(envOf(nodes, 'preauth-mark'), attempt);
  assert.deepEqual(envOf(nodes, 'sign-card'), { TITLE: '=init.title', ...preauth });
  assert.deepEqual(envOf(nodes, 'auto-approval'), preauth);
  assert.deepEqual(envOf(nodes, 'merge'), { TITLE: '=init.title', ...marked });
  for (const [id, MODE] of [['approve', 'options'], ['approve-list', 'list']]) assert.deepEqual(envOf(nodes, id.replace('approve', 'approval')), { RESPONSE: `=${id}`, MODE, ...marked });
});

test('长程模式：开关默认关并传给记台账与收尾的步骤；一波做完从三个出口回到读取环境改动；标题写明长程交付', async () => {
  const { nodes, route, elements } = await load();
  const { $parent: process } = elements[0], input = process.extensionElements.values.find(v => v.name === 'continuous');
  assert.deepEqual([input.type, input.default, input.label], ['boolean', 'false', '长程模式']);
  for (const id of ['init', 'context', 'register', 'hook-next', 'release-result']) assert.equal(envOf(nodes, id).CONTINUOUS, '=inputs.continuous', id);
  for (const [gate, step] of [['hook-gate', 'hook-next'], ['after-release', 'release-result'], ['after-cleanup', 'acceptance-cleanup']]) assert.equal(route(gate, { [step]: { route: 'discover', instance: '' } }), 'discover', gate);
  const title = process.title.slice(2, -2);
  for (const [continuous, name, expected] of [[true, '', '长程交付'], [true, '甲', '长程交付：甲'], [false, '', '需求交付'], [false, '甲', '交付：甲']]) assert.equal(evaluateTyped(title, { inputs: { continuous, title: name } }), expected);
});

test('设备验收卡的选项和指引，收回旧轮次后出卡或退回登记', async () => {
  const { nodes, route } = await load();
  for (const [value, target] of [['preview', 'preview'], ['collect', 'acceptance-return'], ['cleanup', 'acceptance-reset'], ['device', 'device-card']]) {
    assert.equal(route('after-preview', { 'preview-result': { route: value } }), target, value);
  }
  // 安装卡三个选项：「已装好」（纯文本）、「提交验收清单」（JSON）、「回到登记」；脚本按所选答复决定怎么解析备注。
  assert.deepEqual(values(nodes, 'preview').filter(v => v.$type === 'coda:Choice').map(v => [v.id, v.name, Boolean(v.primary), v.note ?? null]),
    [['installed', '已装好', true, 'required'], ['manifest', '提交验收清单', false, 'required'], ['back', '回到登记', false, null]]);
  assert.equal(route('acceptance-reset'), 'after-reset');
  assert.equal(route('after-reset', { 'acceptance-reset': { route: 'device' } }), 'device-card');
  assert.equal(route('after-reset', { 'acceptance-reset': { route: 'collect' } }), 'acceptance-return');
  for (const [id, step] of [['acceptance-reset', 'acceptance-cleanup'], ['device-card', 'device-card'], ['device-result', 'device']]) {
    assert.match(nodes[id].script, new RegExp(`deliver\\.mjs" ${step}$`), id);
  }
  assert.equal(route('device-card'), 'device');
  assert.equal(nodes.device.assignee, 'user');
  assert.deepEqual(values(nodes, 'device').filter(v => v.$type === 'coda:Choice').map(v => [v.id, v.name, Boolean(v.primary)]),
    [['yes', '通过', true], ['skip', '跳过', false], ['no', '不行', false]]);
  assert.equal(route('device'), 'device-result');
  const doc = nodes.device.documentation[0].text;
  assert.ok(doc.startsWith('**{{device-card.heading}}**\n'));
  assert.ok(doc.includes('{{device-card.installed}}\n{{device-card.guide}}'));
  assert.ok(!doc.includes('{{preview.note}}'), '不把安装备注原文搬上卡');
  assert.deepEqual(values(nodes, 'device').filter(v => v.$type === 'coda:Fields').map(v => v.value), ['="[]"']);
  assert.deepEqual(envOf(nodes, 'device-result'), { CARD: '=device-card.index', RESPONSE: '=device' });
  for (const [value, target] of [['next', 'device-card'], ['collect', 'acceptance-return'], ['cleanup', 'acceptance-reset'], ['passed', 'acceptance-passed']]) {
    assert.equal(route('after-device', { 'device-result': { route: value } }), target, value);
  }
  const preview = nodes.preview.documentation[0].text;
  for (const text of ['「已装好」：备注是纯文本，每行「仓库 提交」', 'installed、items', '或 constructed 计划时，按对应格式校验', '不再支持 lane 字段', '「提交验收清单」', '3 行以内短指引',
    'coda-console/coda-client', '可选 network 和 egress', '直接选「提交验收清单」']) assert.ok(preview.includes(text), text);
  assert.ok(!preview.includes('以 { 开头也不当 JSON'), '「已装好」识别合法的验收清单');
  assert.ok(!/{{(?!run\.id}}|init\.|acceptance-heads\.|if )/.test(preview), '示例 JSON 不被当成模板');
  const script = readFileSync(new URL('../../../plugins/composer/scripts/deliver.mjs', import.meta.url), 'utf8');
  for (const banned of ['lane-binding-v1', 'planDigest', 'lane-walkthrough', 'LaneBinding']) {
    assert.ok(!xml.includes(banned), banned);
    assert.ok(!script.includes(banned), banned);
  }
});

test('交付流程的段外清理只接收退回与收尾请求，交付结果及放弃卡保留待清理提示', async () => {
  const { nodes, route, elements } = await load();
  assert.deepEqual(elements.filter(e => e.targetRef === nodes['acceptance-cleanup']).map(e => e.sourceRef.id).sort(),
    ['after-approval', 'after-approval-list', 'after-merge', 'after-reconcile', 'after-register', 'after-release', 'hook-gate', 'sign-gate']);
  assert.equal(route('acceptance-cleanup'), 'after-cleanup');
  for (const [value, target] of [['stop', 'stopped'], ['collect', 'context'], ['done', 'summary']]) {
    assert.equal(route('after-cleanup', { 'acceptance-cleanup': { route: value } }), target, value);
  }
  const result = values(nodes, 'stopped').find(v => v.name === 'cleanup').value.slice(1);
  assert.equal(evaluateTyped(result, {}), '');
  assert.equal(evaluateTyped(result, { 'acceptance-cleanup': { route: 'stop', summary: '待卸载' } }), '待卸载');
  // 批准清单卡同样带 0 端实测确认项与打回提示。
  assert.match(xml, /<coda:choice id="approve" name="批准此清单" primary="true"><coda:optionList value="=configure-next\.options" \/><\/coda:choice>/);
  assert.ok(nodes['approve-list'].documentation[0].text.endsWith('{{if approval-list.route = "configure" then approval-list.feedback else ""}}'));
});

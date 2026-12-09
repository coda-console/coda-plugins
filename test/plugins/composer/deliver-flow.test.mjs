// 需求交付的流程定义（plugins/composer/.coda/workflows/deliver.bpmn）：静态读 BPMN，网关条件用同版本 FEEL 求值。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { optionsProblem, readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';
import { evaluateTyped } from './feel.mjs';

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
  assert.equal(route('init'), 'discover');
  assert.equal(nodes.discover.action, 'session-environment-changes');
  assert.equal(route(boundary('discover').id), 'plain');
  assert.equal(route('discover'), 'environment');
  assert.equal(route('environment'), 'context');
  assert.equal(route('plain'), 'context');
  for (const [value, target] of [['collect', 'context'], ['discover', 'discover'], ['none', 'nothing'], ['stop', 'stopped-lanes'], ['acceptance', 'acceptance-heads'], ['sign', 'sign-next']]) {
    assert.equal(route('after-register', { register: { route: value } }), target, value);
  }
  assert.deepEqual(nodes.collect.extensionElements.values.map(v => v.id), ['register', 'rescan', 'none', 'stop']);
  assert.equal(route('acceptance-heads'), 'acceptance-heads-gate');
  assert.equal(route('acceptance-heads-gate', { 'acceptance-heads': { route: 'install' } }), 'acceptance');
  assert.equal(route('acceptance-route', { acceptance: { route: 'passed' } }), 'sign-next');
});

test('签署按成员逐个调用 hook-joiners（项目、head、merged），不超过 12 项进单张批准卡，超过先逐仓配置', async () => {
  const { nodes, params, route } = await load();
  assert.equal(route('sign-gate', { 'sign-next': { route: 'joiners' } }), 'joiners');
  assert.equal(route('sign-gate', { 'sign-next': { route: 'card' } }), 'sign-card');
  assert.equal(route('sign-gate', { 'sign-next': { route: 'collect' } }), 'context');
  assert.equal(nodes.joiners.action, 'hook-joiners');
  assert.deepEqual(params('joiners'), { project: '=sign-next.project', commit: '=sign-next.commit', hook: 'merged' });
  assert.equal(route('joiners'), 'sign-record');
  assert.equal(route('sign-record'), 'sign-next');
  assert.equal(route('card-gate', { 'sign-card': { route: 'approve' } }), 'approve');
  assert.equal(route('card-gate', { 'sign-card': { route: 'configure' } }), 'configure-next');
  assert.equal(route('configure-gate', { 'configure-next': { route: 'configure' } }), 'configure');
  assert.equal(route('configure-gate', { 'configure-next': { route: 'card' } }), 'approve-list');
  assert.equal(route('configure-result-gate', { 'configure-result': { route: 'configure' } }), 'configure');
  assert.equal(route('configure-result-gate', { 'configure-result': { route: 'next' } }), 'configure-next');
  const choices = id => nodes[id].extensionElements.values.map(v => [v.id, v.name, v.optionList?.[0]?.value ?? v.optionList?.value ?? null]);
  assert.deepEqual(choices('approve').map(([id, name]) => [id, name]), [['approve', '批准合并'], ['stop', '暂不合并']]);
  assert.match(xml, /<coda:choice id="approve" name="批准合并" primary="true"><coda:optionList value="=sign-card.options" \/><\/coda:choice>/);
  assert.deepEqual(choices('approve-list').map(([id, name]) => [id, name]), [['approve', '批准此清单'], ['revise', '返回修改'], ['stop', '暂不合并']]);
  for (const [value, target] of [['approve', 'approve'], ['collect', 'context'], ['merge', 'merge']]) assert.equal(route('after-approval', { approval: { route: value } }), target);
  for (const [value, target] of [['configure', 'configure-next'], ['collect', 'context'], ['merge', 'merge']]) assert.equal(route('after-approval-list', { 'approval-list': { route: value } }), target);
  assert.ok(!xml.includes('fill'), '没有批准后补字');
});

test('逐仓合并与合并后流程：run-workflows 带项目、真实合并提交、only、expectedOptions、inputs；失败经重列选项判断 binding_conflict', async () => {
  const { nodes, params, route, boundary } = await load();
  for (const [value, target] of [['hooks', 'hook-next'], ['collect', 'context'], ['reconcile', 'reconcile'], ['release', 'release-ask']]) assert.equal(route('after-merge', { merge: { route: value } }), target);
  for (const [value, target] of [['run', 'run-hook'], ['merge', 'merge'], ['release', 'release-ask'], ['sign', 'sign-next'], ['acceptance', 'acceptance-heads'], ['done', 'summary']]) assert.equal(route('hook-gate', { 'hook-next': { route: value } }), target);
  assert.equal(nodes['run-hook'].action, 'run-workflows');
  assert.deepEqual(params('run-hook'), { project: '=hook-next.project', commit: '=hook-next.commit', hook: 'merged', only: '=hook-next.only', expectedOptions: '=hook-next.expected', inputs: '=hook-next.inputs' });
  assert.equal(route('run-hook'), 'hook-done');
  // 失败先记下原始错误与子运行，只有 binding_conflict 才重列选项；重列失败也交回主 Agent。
  assert.equal(route(boundary('run-hook').id), 'hook-error');
  assert.equal(route('hook-error-gate', { 'hook-error': { route: 'rebind' } }), 'hook-check');
  assert.equal(route('hook-error-gate', { 'hook-error': { route: 'failed' } }), 'hook-stuck');
  assert.deepEqual(params('hook-check'), { project: '=hook-next.project', commit: '=hook-next.commit', hook: 'merged' });
  assert.equal(route(boundary('hook-check').id), 'hook-stuck');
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
  // 入队态选「交回收集」但 PR 仍在队列：留在对账，任务正文换成对账结论写明的原因。
  assert.equal(route('after-reconcile', { 'reconcile-result': { route: 'reconcile' } }), 'reconcile');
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
  for (const [value, target] of [['release', 'release'], ['done', 'summary'], ['collect', 'context']]) assert.equal(route('after-release', { 'release-result': { route: value } }), target);
  assert.ok(!boundary('merge'), '合并失败不走错误边界，脚本自己判定并保留台账');
  assert.ok(!xml.includes('--auto'));
  for (const old of ['integrate', 'release-merged', '放行合并', '最后一个合并提交']) assert.ok(!xml.includes(old), old);
});

test('合并后按成员同步本机托管克隆：hook-next 给出 sync 才走 fast-forward-repo，显式带项目、目标分支、合并提交与仓库；正常结束与出错边界都记下结果后回到 hook-next', async () => {
  const { nodes, params, route, boundary, elements } = await load();
  assert.equal(route('hook-gate', { 'hook-next': { route: 'sync' } }), 'sync-local');
  assert.equal(nodes['sync-local'].action, 'fast-forward-repo');
  assert.deepEqual(params('sync-local'), { project: '=hook-next.project', branch: '=hook-next.branch', commit: '=hook-next.commit', repo: '=hook-next.repo' });
  const outputs = nodes['hook-next'].extensionElements.values.filter(v => v.$type === 'coda:Output').map(v => v.name);
  for (const name of ['member', 'project', 'branch', 'commit', 'repo']) assert.ok(outputs.includes(name), name);
  assert.deepEqual(elements.filter(e => e.targetRef === nodes['sync-local']).map(e => e.sourceRef.id), ['hook-gate'], '只从 hook-next 进来');
  assert.equal(route('sync-local'), 'sync-done');
  assert.equal(route(boundary('sync-local').id), 'sync-broke');
  const env = id => Object.fromEntries(nodes[id].extensionElements.values.filter(v => v.$type === 'coda:Env').map(v => [v.name, v.value]));
  assert.deepEqual(env('sync-done'), { MEMBER: '=hook-next.member', RESULT: '=sync-local.result', REASON: '=sync-local.reason', BEFORE: '=sync-local.before', AFTER: '=sync-local.after' });
  assert.deepEqual(env('sync-broke'), { MEMBER: '=hook-next.member' }, '出错边界不读 sync-local 留下的旧结果');
  for (const id of ['sync-done', 'sync-broke']) {
    assert.match(nodes[id].script, /deliver\.mjs" sync-done$/);
    assert.equal(route(id), 'hook-next');
  }
});

test('受管泳道：安装卡交主 Agent，绑定是「已装好」勾选项的文字输入（不是卡片字段、不进备注）；普通设备验收卡与 main 一致，有入场字段才走读 preview-result.fields 的受管设备卡；各回收点经 lane-next 回收后续接原路线', async () => {
  const { nodes, params, route, boundary, elements } = await load();
  const values = id => nodes[id].extensionElements.values;
  // 安装卡：没有指派给用户、没有 coda:field；文档写出本轮 ownerRunId 与 attemptId 和受管泳道指引。
  assert.equal(nodes.preview.assignee, undefined);
  assert.ok(!values('preview').some(v => v.$type === 'coda:Field' || v.$type === 'coda:Fields'));
  assert.deepEqual(values('preview').map(v => [v.id, v.name, v.note ?? null]), [['installed', '已装好', 'required'], ['collect', '回到登记', null]]);
  // 「已装好」与「回到登记」带同一个可选勾选项（泳道已开再回到登记也要填绑定）。
  const lists = values('preview')[0].options;
  assert.deepEqual(lists.map(o => o.$type), ['coda:OptionList']);
  assert.deepEqual(values('preview')[1].options.map(o => [o.$type, o.value]), [['coda:OptionList', lists[0].value]]);
  const options = evaluateTyped(lists[0].value.slice(1), {});
  assert.equal(optionsProblem(options, 'preview'), null);
  assert.deepEqual(options, [{ id: 'lane', name: '登记受管泳道', detail: '要验收后端或需要泳道时勾上，填 preview-lane-open 给的受管就绪绑定',
    inputs: [{ id: 'laneBinding', label: '受管泳道绑定（LaneBinding v1 JSON）' }] }]);
  const doc = nodes.preview.documentation[0].text;
  for (const text of ['ownerRunId={{run.id}}，attemptId={{acceptance-heads.attempt}}', 'preview-lane-open', 'requirement={{acceptance-heads.attempt}}', 'managed=true', 'backendProjectId 传后端项目的 UUID，不能用默认名', '不会再另发一张「验收完了」卡',
    'backendProjectId 要是后端项目的 UUID，不能用默认名', '只有发起项目或冻结环境里的成员项目能开受管泳道', '已开泳道再回到登记时必须填绑定']) assert.ok(doc.includes(text), text);
  for (const name of ['attempt', 'route']) assert.ok(values('acceptance-heads').some(v => v.$type === 'coda:Output' && v.name === name), name);
  assert.deepEqual(values('preview-result').filter(v => v.$type === 'coda:Output').map(v => v.name), ['route', 'feedback', 'fields']);
  // 普通设备验收卡与 main 一致：交用户、通过/不行，没有卡片字段，文案保留截图提示；没有入场字段的路线一律走它。
  assert.equal(nodes.device.assignee, 'user');
  assert.deepEqual(values('device').map(v => [v.$type, v.id, v.name]), [['coda:Choice', 'yes', '通过'], ['coda:Choice', 'no', '不行']]);
  assert.ok(nodes.device.documentation[0].text.endsWith('请在设备上验收。选「不行」时建议写具体意见或附上截图（不强制），交回主 Agent 修改，改好后重新登记、安装、验收。'));
  assert.equal(route('after-preview', { 'preview-result': { route: 'device' } }), 'device');
  // 受管设备验收卡：只有 route 为 device-lane 时走，字段来自 preview-result，yes/no 与普通卡相同，交用户，不提示附截图；答复交同一个「记录验收意见」。
  assert.equal(route('after-preview', { 'preview-result': { route: 'device-lane' } }), 'device-lane');
  assert.equal(nodes['device-lane'].assignee, 'user');
  assert.deepEqual(values('device-lane').map(v => [v.$type, v.id ?? v.value, v.name]), [['coda:Fields', '=preview-result.fields', undefined], ['coda:Choice', 'yes', '通过'], ['coda:Choice', 'no', '不行']]);
  const laneDoc = nodes['device-lane'].documentation[0].text;
  assert.doesNotMatch(laneDoc, /附上截图/);
  for (const text of ['进入验收', '选「不行」时写具体意见；截图可另发给主 Agent。']) assert.ok(laneDoc.includes(text), text);
  for (const card of ['device', 'device-lane']) assert.equal(route(card), 'device-result');
  for (const card of ['device', 'device-lane']) {
    assert.equal(evaluateTyped(values('device-result').find(v => v.$type === 'coda:Env' && v.name === 'RESPONSE').value.slice(1), { 'preview-result': { route: card }, device: { card: 'device' }, 'device-lane': { card: 'device-lane' } }).card, card);
  }
  assert.ok(!xml.includes('machine.open-view'));
  // 有泳道要回收：设备验收先出验收段（放开设备），各回收点都到 lane-next。
  assert.equal(route('after-device', { 'device-result': { route: 'lanes' } }), 'acceptance-lanes');
  assert.equal(route('after-preview', { 'preview-result': { route: 'lanes' } }), 'acceptance-lanes');
  assert.deepEqual(values('acceptance-lanes').map(v => [v.name, v.value]), [['route', 'lanes']]);
  assert.equal(route('acceptance-route', { acceptance: { route: 'lanes' } }), 'lane-next');
  assert.equal(route('after-register', { register: { route: 'lanes' } }), 'lane-next');
  assert.equal(route('hook-gate', { 'hook-next': { route: 'lanes' } }), 'lane-next');
  assert.equal(route('after-release', { 'release-result': { route: 'lanes' } }), 'lane-next');
  assert.equal(route('acceptance-heads-gate', { 'acceptance-heads': { route: 'lanes' } }), 'lane-next', '换一轮先回收旧泳道');
  assert.equal(route('lane-next'), 'lane-gate');
  for (const [value, target] of [['sign', 'sign-next'], ['collect', 'context'], ['stop', 'stopped-lanes'], ['release', 'release-ask'], ['acceptance', 'acceptance-heads'], ['done', 'summary'], ['reclaim', 'lane-reclaim'],
    ['install', 'acceptance'], ['failed', 'lane-ask']]) {
    assert.equal(route('lane-gate', { 'lane-next': { route: value } }), target, value);
  }
  assert.equal(nodes['lane-reclaim'].action, 'run-workflows');
  assert.deepEqual(params('lane-reclaim'), { project: '=lane-next.project', commit: '=lane-next.commit', hook: 'merged', only: '["preview-lane-reclaim"]', inputs: '=lane-next.inputs' });
  assert.equal(route('lane-reclaim'), 'lane-done');
  assert.equal(route(boundary('lane-reclaim').id), 'lane-error');
  const env = id => Object.fromEntries(values(id).filter(v => v.$type === 'coda:Env').map(v => [v.name, v.value]));
  assert.deepEqual(env('lane-done'), { ATTEMPT: '=lane-next.attempt', RUNS: '=lane-reclaim.runs' });
  for (const id of ['lane-error', 'lane-ask']) assert.deepEqual(env(id), { ATTEMPT: '=lane-next.attempt' }, id);
  assert.equal(route('lane-done-gate', { 'lane-done': { route: 'next' } }), 'lane-next');
  assert.equal(route('lane-done-gate', { 'lane-done': { route: 'failed' } }), 'lane-ask');
  assert.equal(route('lane-error'), 'lane-ask');
  assert.equal(route('lane-ask'), 'lane-stuck');
  // 回收失败交主 Agent：重试，或写明理由先保留。
  assert.equal(nodes['lane-stuck'].assignee, undefined);
  assert.deepEqual(values('lane-stuck').map(v => [v.id, v.name, v.note ?? null]), [['retry', '重试', null], ['keep', '先保留待回收', 'required']]);
  assert.ok(nodes['lane-stuck'].documentation[0].text.startsWith('{{lane-ask.body}}'));
  assert.deepEqual(env('lane-stuck-result'), { RESPONSE: '=lane-stuck', ATTEMPT: '=lane-next.attempt' });
  assert.equal(route('after-lane-stuck', { 'lane-stuck-result': { route: 'stuck' } }), 'lane-stuck');
  assert.equal(route('after-lane-stuck', { 'lane-stuck-result': { route: 'next' } }), 'lane-next');
  // 放弃的两条路（直接放弃、回收循环收完续接放弃）都先整理未收完的泳道再结束，结束输出 lanes。
  assert.match(nodes['stopped-lanes'].script, /deliver\.mjs" stopped$/);
  assert.equal(route('stopped-lanes'), 'stopped');
  assert.deepEqual(elements.filter(e => e.targetRef === nodes['stopped-lanes']).map(e => e.sourceRef.id).sort(), ['after-register', 'lane-gate']);
  assert.deepEqual(elements.filter(e => e.targetRef === nodes.stopped).map(e => e.sourceRef.id), ['stopped-lanes'], '只有整理未收完的泳道能到已放弃');
  assert.deepEqual(values('stopped').map(v => [v.name, v.value]), [['lanes', '=stopped-lanes.lanes']]);
  // lane-next 只从各回收点、回收结果与失败处理进来。
  assert.deepEqual(elements.filter(e => e.targetRef === nodes['lane-next']).map(e => e.sourceRef.id).sort(),
    ['acceptance-heads-gate', 'acceptance-route', 'after-lane-stuck', 'after-register', 'after-release', 'hook-gate', 'lane-done-gate']);
});

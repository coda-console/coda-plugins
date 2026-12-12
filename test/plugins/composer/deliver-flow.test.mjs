// 需求交付的流程定义（plugins/composer/.coda/workflows/deliver.bpmn）：静态读 BPMN，网关条件用同版本 FEEL 求值。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';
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
  for (const [value, target] of [['collect', 'context'], ['discover', 'discover'], ['none', 'nothing'], ['stop', 'stopped-lanes'], ['lanes', 'lane-next'], ['acceptance', 'acceptance-heads'], ['sign', 'sign-next']]) {
    assert.equal(route('after-register', { register: { route: value } }), target, value);
  }
  assert.deepEqual(nodes.collect.extensionElements.values.map(v => v.id), ['register', 'rescan', 'none', 'stop']);
  assert.equal(route('acceptance-heads'), 'acceptance');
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
  const choices = id => nodes[id].extensionElements.values.filter(v => v.$type === 'coda:Choice').map(v => [v.id, v.name, v.optionList?.[0]?.value ?? v.optionList?.value ?? null]);
  // 批准卡带空的 coda:fields：卡上不多出字段，宿主据此只交用户本人答复（上层会话的 Agent 不能代答、代勾确认项）。
  for (const id of ['approve', 'approve-list']) {
    assert.equal(nodes[id].assignee, 'user');
    assert.deepEqual(nodes[id].extensionElements.values.filter(v => v.$type === 'coda:Fields').map(v => v.value), ['="[]"'], id);
  }
  assert.deepEqual(choices('approve').map(([id, name]) => [id, name]), [['approve', '批准合并'], ['stop', '暂不合并']]);
  assert.match(xml, /<coda:choice id="approve" name="批准合并" primary="true"><coda:optionList value="=sign-card.options" \/><\/coda:choice>/);
  assert.deepEqual(choices('approve-list').map(([id, name]) => [id, name]), [['approve', '批准此清单'], ['revise', '返回修改'], ['stop', '暂不合并']]);
  // 「暂不合并」退回登记：还有泳道要收时先进顶层回收循环（lanes），收完回到登记。
  for (const [value, target] of [['approve', 'approve'], ['collect', 'context'], ['lanes', 'lane-next'], ['merge', 'merge']]) assert.equal(route('after-approval', { approval: { route: value } }), target);
  for (const [value, target] of [['configure', 'configure-next'], ['collect', 'context'], ['lanes', 'lane-next'], ['merge', 'merge']]) assert.equal(route('after-approval-list', { 'approval-list': { route: value } }), target);
  assert.ok(!xml.includes('fill'), '没有批准后补字');
});

test('逐仓合并与合并后流程：run-workflows 带项目、真实合并提交、only、expectedOptions、inputs；失败经重列选项判断 binding_conflict', async () => {
  const { nodes, params, route, boundary } = await load();
  for (const [value, target] of [['hooks', 'hook-next'], ['collect', 'context'], ['lanes', 'lane-next'], ['reconcile', 'reconcile'], ['release', 'release-ask']]) assert.equal(route('after-merge', { merge: { route: value } }), target);
  for (const [value, target] of [['run', 'run-hook'], ['merge', 'merge'], ['release', 'release-ask'], ['sign', 'sign-next'], ['acceptance', 'acceptance-heads'], ['done', 'summary'], ['lanes', 'lane-next']]) assert.equal(route('hook-gate', { 'hook-next': { route: value } }), target);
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
  assert.equal(route('after-reconcile', { 'reconcile-result': { route: 'lanes' } }), 'lane-next', '退回登记前先回收泳道');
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
  for (const [value, target] of [['release', 'release'], ['done', 'summary'], ['collect', 'context'], ['lanes', 'lane-next']]) assert.equal(route('after-release', { 'release-result': { route: value } }), target);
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

const values = (nodes, id) => nodes[id].extensionElements?.values ?? [];
const envOf = (nodes, id) => Object.fromEntries(values(nodes, id).filter(v => v.$type === 'coda:Env').map(v => [v.name, v.value]));

test('设备验收段：安装卡三个选项；安装后分端逐张出卡，普通卡只带空字段（不多出字段、只交本人）、受管卡只带 device-card 给的字段，三个本人选项；换新泳道、「不行」先在段内回收再出卡或回到登记；不裸露泳道绑定', async () => {
  const { nodes, params, route, boundary } = await load();
  for (const [value, target] of [['preview', 'preview'], ['collect', 'acceptance-return'], ['lanes', 'swap-next'], ['device', 'device-card']]) {
    assert.equal(route('after-preview', { 'preview-result': { route: value } }), target, value);
  }
  // 安装卡三个选项：「已装好」（纯文本）、「提交验收清单」（JSON）、「回到登记」；脚本按所选答复决定怎么解析备注。
  assert.deepEqual(values(nodes, 'preview').filter(v => v.$type === 'coda:Choice').map(v => [v.id, v.name, Boolean(v.primary), v.note ?? null]),
    [['installed', '已装好', true, 'required'], ['manifest', '提交验收清单', false, 'required'], ['back', '回到登记', false, null]]);
  // 换了新泳道：段内逐条回收旧泳道，结果或出错都记下后接着收，收完出卡。
  assert.equal(route('swap-next'), 'swap-gate');
  assert.equal(route('swap-gate', { 'swap-next': { route: 'reclaim' } }), 'swap-reclaim');
  assert.equal(route('swap-gate', { 'swap-next': { route: 'device' } }), 'device-card');
  // 「不行」、回到登记先在段内收完泳道（续接 collect），再交回登记。
  assert.equal(route('swap-gate', { 'swap-next': { route: 'collect' } }), 'acceptance-return');
  assert.equal(nodes['swap-reclaim'].action, 'run-workflows');
  assert.deepEqual(params('swap-reclaim'), { project: '=swap-next.project', commit: '=swap-next.commit', hook: 'merged', only: '["preview-lane-reclaim"]', inputs: '=swap-next.inputs' });
  assert.equal(route('swap-reclaim'), 'swap-done');
  assert.equal(route(boundary('swap-reclaim').id), 'swap-error');
  assert.deepEqual(envOf(nodes, 'swap-done'), { ATTEMPT: '=swap-next.attempt', RUNS: '=swap-reclaim.runs' });
  assert.deepEqual(envOf(nodes, 'swap-error'), { ATTEMPT: '=swap-next.attempt', NODE: 'swap-reclaim' });
  for (const id of ['swap-done', 'swap-error']) assert.equal(route(id), 'swap-next');
  for (const [id, step] of [['swap-next', 'lane-next'], ['swap-done', 'lane-done'], ['swap-error', 'lane-error'], ['device-card', 'device-card'], ['device-result', 'device']]) {
    assert.match(nodes[id].script, new RegExp(`deliver\\.mjs" ${step}$`), id);
  }
  // 出卡：当前这一端用泳道走受管卡，其余走普通卡；三态结论，有下一端回到出卡。
  assert.equal(route('device-card'), 'device-card-gate');
  assert.equal(route('device-card-gate', { 'device-card': { route: 'device-lane' } }), 'device-lane');
  assert.equal(route('device-card-gate', { 'device-card': { route: 'device' } }), 'device');
  for (const id of ['device', 'device-lane']) {
    assert.equal(nodes[id].assignee, 'user');
    assert.deepEqual(values(nodes, id).filter(v => v.$type === 'coda:Choice').map(v => [v.id, v.name, Boolean(v.primary)]), [['yes', '通过', true], ['skip', '跳过', false], ['no', '不行', false]]);
    assert.equal(route(id), 'device-result');
    const doc = nodes[id].documentation[0].text;
    assert.ok(doc.startsWith('**{{device-card.heading}}**\n'), id);
    assert.ok(doc.includes('{{device-card.installed}}\n{{device-card.guide}}'), id);
    assert.ok(!doc.includes('{{preview.note}}'), '不把安装备注原文（可能是 JSON）搬上卡');
  }
  // 普通卡带空的 coda:fields：不多出字段，但只交用户本人答复。
  assert.deepEqual(values(nodes, 'device').filter(v => v.$type === 'coda:Fields').map(v => v.value), ['="[]"']);
  assert.deepEqual(values(nodes, 'device-lane').filter(v => v.$type === 'coda:Fields').map(v => v.value), ['=device-card.fields']);
  const env = envOf(nodes, 'device-result');
  assert.equal(env.CARD, '=device-card.index');
  for (const card of ['device', 'device-lane']) {
    const answered = evaluateTyped(env.RESPONSE.slice(1), { 'device-card': { route: card }, device: { choice: 'skip', note: '普通卡' }, 'device-lane': { choice: 'yes', note: '受管卡' } });
    assert.equal(answered.note, card === 'device' ? '普通卡' : '受管卡');
  }
  for (const [value, target] of [['next', 'device-card'], ['collect', 'acceptance-return'], ['lanes', 'swap-next'], ['passed', 'acceptance-passed']]) {
    assert.equal(route('after-device', { 'device-result': { route: value } }), target, value);
  }
  // 安装卡写明两种备注写法；不出现被禁止的泳道绑定契约。
  const preview = nodes.preview.documentation[0].text;
  for (const text of ['「已装好」：备注是纯文本，每行「仓库 提交」', '整段是下面的验收清单（顶层键只有 installed、items、lane 的 JSON 对象）时照清单读、同样校验', '其余以 { 开头的也按纯文本读', '「提交验收清单」：备注是整段 JSON', '"items"', '3 行以内短指引', 'lane 可选',
    '必有 attemptId、ownerRunId、host、space、spaceName、network、machine、backendCommit', 'environment、projectId、fixtureCommit 也照填', '不是后端项目',
    'ownerRunId 须是 {{run.id}}', 'coda-console/coda 成员的 head', '不用另填 backendProjectId', '验收选「不行」或回到登记时，先回收还没收的泳道',
    '非环境交付只能接管发起项目的泳道', '列出 attemptId、backendProjectId、host，须自己在后端项目运行 preview-lane-reclaim 收回',
    '验收通过后批准卡选「暂不合并」、合并前核对不符或没有有效签署退回登记、依赖发布后重新登记时，本轮验收与签署作废，也先回收']) assert.ok(preview.includes(text), text);
  assert.ok(!preview.includes('以 { 开头也不当 JSON'), '「已装好」识别合法的验收清单');
  assert.ok(!/{{(?!run\.id}}|init\.|acceptance-heads\.|if )/.test(preview), '示例 JSON 不被当成模板');
  const script = readFileSync(new URL('../../../plugins/composer/scripts/deliver.mjs', import.meta.url), 'utf8');
  for (const banned of ['lane-binding-v1', 'planDigest', 'lane-walkthrough', 'LaneBinding']) {
    assert.ok(!xml.includes(banned), banned);
    assert.ok(!script.includes(banned), banned);
  }
});

test('受管泳道统一回收：合并完成、放弃以及验收通过后退回登记（暂不合并、合并前退回、依赖发布后）时进回收循环，逐条 run-workflows 跑 preview-lane-reclaim，结果或出错都记下后接着收，排空后续接交付结果、放弃（结束输出写回收结果）或回到登记', async () => {
  const { nodes, params, route, boundary, elements } = await load();
  assert.deepEqual(elements.filter(e => e.targetRef === nodes['lane-next']).map(e => e.sourceRef.id).sort(),
    ['after-approval', 'after-approval-list', 'after-merge', 'after-reconcile', 'after-register', 'after-release', 'hook-gate', 'lane-done', 'lane-error', 'sign-gate']);
  for (const [value, target] of [['reclaim', 'lane-reclaim'], ['stop', 'stopped-lanes'], ['collect', 'context'], ['done', 'summary']]) {
    assert.equal(route('lane-gate', { 'lane-next': { route: value } }), target, value);
  }
  assert.equal(nodes['lane-reclaim'].action, 'run-workflows');
  assert.deepEqual(params('lane-reclaim'), { project: '=lane-next.project', commit: '=lane-next.commit', hook: 'merged', only: '["preview-lane-reclaim"]', inputs: '=lane-next.inputs' });
  assert.equal(route('lane-reclaim'), 'lane-done');
  assert.equal(route(boundary('lane-reclaim').id), 'lane-error');
  assert.deepEqual(envOf(nodes, 'lane-done'), { ATTEMPT: '=lane-next.attempt', RUNS: '=lane-reclaim.runs' });
  assert.deepEqual(envOf(nodes, 'lane-error'), { ATTEMPT: '=lane-next.attempt', NODE: 'lane-reclaim' });
  for (const id of ['lane-done', 'lane-error']) assert.equal(route(id), 'lane-next');
  assert.equal(route('stopped-lanes'), 'stopped');
  assert.match(nodes['stopped-lanes'].script, /deliver\.mjs" stopped$/);
  assert.deepEqual(values(nodes, 'stopped').map(v => [v.name, v.value]), [['lanes', '=stopped-lanes.lanes']]);
  // 批准清单卡同样带 0 端实测确认项与打回提示。
  assert.match(xml, /<coda:choice id="approve" name="批准此清单" primary="true"><coda:optionList value="=configure-next\.options" \/><\/coda:choice>/);
  assert.ok(nodes['approve-list'].documentation[0].text.endsWith('{{if approval-list.route = "configure" then approval-list.feedback else ""}}'));
});

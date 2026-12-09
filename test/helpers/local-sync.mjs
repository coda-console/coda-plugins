// 合并后同步本机托管克隆（fast-forward-repo）在 develop、develop-contract、simple、develop-reflect 里的共同接线：
// 用同版本协议包校验整条流程；sync-local 的参数取紧前「合并」步骤的输出；只从「合并了」那条路进来；正常结束与出错边界都回到原来合并后的下一步；
// 两个结束照旧交出 PR、合并提交与 afterMerge，另带 localSync 写明本机同步的 result 与 reason（跳过、失败、出错都不推翻合并）。
import assert from 'node:assert/strict';
import { evaluate } from 'feelin';
import { readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';

export async function checkLocalSync(xml, name, { from, next }) {
  assert.equal(await workflowProblem(xml, name), null);
  const { root } = await readWorkflow(xml, name);
  const collect = list => list.flatMap(e => [e, ...e.flowElements ? collect(e.flowElements) : []]);
  const elements = collect(root.rootElements.find(e => e.$type === 'bpmn:Process').flowElements);
  const nodes = Object.fromEntries(elements.map(e => [e.id, e]));
  const values = node => node.extensionElements?.values ?? [];
  const sync = nodes['sync-local'];
  assert.equal(sync.action, 'fast-forward-repo');
  assert.deepEqual(Object.fromEntries(values(sync).map(v => [v.name, v.value])), { branch: '=merge.branch', commit: '=merge.commit', repo: '=merge.repo' });
  const declared = values(nodes.merge).filter(v => v.$type === 'coda:Output').map(v => v.name);
  for (const output of ['branch', 'commit', 'repo']) assert.ok(declared.includes(output), `合并步骤声明输出 ${output}`);
  assert.deepEqual(elements.filter(e => e.targetRef === sync).map(e => e.sourceRef.id), [from]);
  const broke = elements.find(e => e.$type === 'bpmn:BoundaryEvent' && e.attachedToRef === sync);
  assert.equal(broke.eventDefinitions[0].$type, 'bpmn:ErrorEventDefinition');
  for (const source of [sync, broke]) assert.deepEqual(elements.filter(e => e.sourceRef === source).map(e => e.targetRef.id), [next], source.id);
  for (const end of ['done-none', 'done']) {
    const outputs = Object.fromEntries(values(nodes[end]).filter(v => v.$type === 'coda:Output').map(v => [v.name, v.value]));
    assert.deepEqual([outputs.pr, outputs.commit, Boolean(outputs.afterMerge)], ['=pr.url', '=merge.commit', true], end);
    const say = context => evaluate(outputs.localSync.slice(1), context).value;
    assert.equal(say({ 'sync-local': { result: 'fast-forwarded', reason: null } }), '本机托管克隆：fast-forwarded');
    assert.equal(say({ 'sync-local': { result: 'up-to-date', reason: '' } }), '本机托管克隆：up-to-date');
    assert.equal(say({ 'sync-local': { result: 'skipped', reason: '工作区不干净' } }), '本机托管克隆：skipped（工作区不干净）');
    assert.equal(say({ 'sync-local': { result: 'failed', reason: 'fetch 失败' } }), '本机托管克隆：failed（fetch 失败）');
    assert.match(say({ 'sync-local': null }), /^没有同步本机托管克隆：同步这一步出错.*不影响已完成的合并$/);
  }
  return { nodes, elements };
}

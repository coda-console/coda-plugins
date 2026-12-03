import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { readWorkflow } from '@coda-console/protocol/workflow';
import { savePolicy } from '../../../plugins/model-router/scripts/save-policy.mjs';

const groups = { haiku: { canonicalModel: 'claude-haiku-5-5', paidFallback: false, apis: {} } };
const version = { generation: 2, editor: 'machine-a' };

test('savePolicy 以插件身份提交完整 groups，返回 save 的 version', async () => {
  let call;
  const result = await savePolicy({ groups: JSON.stringify(groups), runId: 'run-1' }, async (command, args, options) => {
    call = { command, args, options };
    return { stdout: JSON.stringify({ version }) };
  });
  assert.equal(call.command, 'coda');
  assert.deepEqual(call.args.slice(0, 4), ['call', 'model-router/policy@1', 'node', 'save']);
  assert.deepEqual(JSON.parse(call.args[4]), { groups });
  assert.deepEqual(call.args.slice(5), ['--id', 'run-1:save']);
  assert.equal(call.options.timeout, 35_000);
  assert.deepEqual(result, { version });
});

test('savePolicy 保留 base（包括 null），没有运行 ID 或 groups 不是对象时不发调用', async () => {
  let call;
  await savePolicy({ groups: JSON.stringify(groups), base: 'null', runId: 'run-2' }, async (command, args) => {
    call = args;
    return { stdout: JSON.stringify({ version }) };
  });
  assert.deepEqual(JSON.parse(call[4]), { groups, base: null });
  const never = async () => { throw new Error('不该发调用'); };
  await assert.rejects(savePolicy({ groups: '[]', runId: 'run-3' }, never), /groups 须是 JSON 对象/);
  await assert.rejects(savePolicy({ groups: JSON.stringify(groups) }, never), /GITHUB_RUN_ID/);
});

test('save-policy 能力把 groups、base 交给插件步骤并返回 version', async () => {
  const { root, problem } = await readWorkflow(readFileSync(new URL('../../../plugins/model-router/.coda/capabilities/save-policy.bpmn', import.meta.url), 'utf8'), 'save-policy');
  assert.ok(!problem, problem);
  const process = root.rootElements.find(element => element.$type === 'bpmn:Process');
  const task = process.flowElements.find(element => element.id === 'save');
  const values = Object.fromEntries(task.extensionElements.values.map(value => [value.name, value.value]));
  assert.equal(values.POLICY_GROUPS, '=inputs.groups');
  assert.equal(values.POLICY_BASE, '=inputs.base');
  const end = process.flowElements.find(element => element.id === 'end');
  assert.deepEqual(end.extensionElements.values.map(value => [value.name, value.value]), [['version', '=save.version']]);
});

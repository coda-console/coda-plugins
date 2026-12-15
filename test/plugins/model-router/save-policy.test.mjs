import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { readWorkflow } from '@coda-console/protocol/workflow';
import { savePolicy } from '../../../plugins/model-router/scripts/save-policy.mjs';

const groups = { haiku: { canonicalModel: 'claude-haiku-5-5', paidFallback: false, apis: {} } };
const version = { generation: 2, editor: 'machine-a' };
const recordId = 'record-uuid';
const native = async (command, args) => {
  if (args[0] === 'self') return { stdout: JSON.stringify({ id: recordId }) };
  if (args[0] === 'call') return { stdout: JSON.stringify({ version }) };
  throw new Error('未知调用');
};

test('savePolicy 先解析本机记录 ID，再提交完整 groups 并返回 save 的 version', async () => {
  const calls = [];
  const result = await savePolicy({ groups: JSON.stringify(groups), runId: 'run-1' }, async (command, args, options) => {
    calls.push({ command, args, options });
    return native(command, args);
  });
  assert.deepEqual(calls[0].args, ['self', 'policy-record', '{}']);
  assert.deepEqual(calls[1].args.slice(0, 4), ['call', 'model-router/policy@1', recordId, 'save']);
  assert.deepEqual(JSON.parse(calls[1].args[4]), { groups });
  assert.deepEqual(calls[1].args.slice(5), ['--id', 'run-1:save']);
  assert.equal(calls[1].options.timeout, 35_000);
  assert.deepEqual(result, { version });
});

test('savePolicy 保留 base（包括 null），没有运行 ID 或 groups 不是对象时不发调用', async () => {
  let call;
  await savePolicy({ groups: JSON.stringify(groups), base: 'null', runId: 'run-2' }, async (command, args) => {
    call = args;
    return native(command, args);
  });
  assert.deepEqual(JSON.parse(call[4]), { groups, base: null });
  const mapping = { defaultGroup: null, models: { 'gemini-x': 'haiku' } };
  await savePolicy({ groups: JSON.stringify(groups), gemini: JSON.stringify(mapping), runId: 'run-2g' }, async (command, args) => { call = args; return native(command, args); });
  assert.deepEqual(JSON.parse(call[4]), { groups, gemini: mapping });
  await savePolicy({ groups: JSON.stringify(groups), gemini: 'null', runId: 'run-2n' }, async (command, args) => { call = args; return native(command, args); });
  assert.deepEqual(JSON.parse(call[4]), { groups, gemini: null });
  const never = async () => { throw new Error('不该发调用'); };
  await assert.rejects(savePolicy({ groups: '[]', runId: 'run-3' }, never), /groups 须是 JSON 对象/);
  await assert.rejects(savePolicy({ groups: JSON.stringify(groups) }, never), /GITHUB_RUN_ID/);
});

test('脚本入口把 version JSON 写入 GITHUB_OUTPUT', t => {
  const root = mkdtempSync(join(tmpdir(), 'save-policy-entry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin'), log = join(root, 'calls'), output = join(root, 'output');
  mkdirSync(bin);
  writeFileSync(join(bin, 'coda'), `#!/usr/bin/env node\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');\nconsole.log(JSON.stringify(args[0] === 'self' ? { id: ${JSON.stringify(recordId)} } : { version: ${JSON.stringify(version)} }));\n`);
  chmodSync(join(bin, 'coda'), 0o755);
  writeFileSync(output, '');
  const result = spawnSync(process.execPath, [join(process.cwd(), 'plugins/model-router/scripts/save-policy.mjs')], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, POLICY_GROUPS: JSON.stringify(groups), POLICY_BASE: 'null', GITHUB_RUN_ID: 'run-entry', GITHUB_OUTPUT: output } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(output, 'utf8'), `version=${JSON.stringify(version)}\n`);
});

test('save-policy 能力把 groups、base、gemini 交给插件步骤并返回 version', async () => {
  const { root, problem } = await readWorkflow(readFileSync(new URL('../../../plugins/model-router/.coda/capabilities/save-policy.bpmn', import.meta.url), 'utf8'), 'save-policy');
  assert.ok(!problem, problem);
  const process = root.rootElements.find(element => element.$type === 'bpmn:Process');
  const task = process.flowElements.find(element => element.id === 'save');
  const values = Object.fromEntries(task.extensionElements.values.map(value => [value.name, value.value]));
  assert.equal(values.POLICY_GROUPS, '=inputs.groups');
  assert.equal(values.POLICY_BASE, '=inputs.base');
  assert.equal(values.POLICY_GEMINI, '=inputs.gemini');
  const end = process.flowElements.find(element => element.id === 'end');
  assert.deepEqual(end.extensionElements.values.map(value => [value.name, value.value]), [['version', '=save.version']]);
});

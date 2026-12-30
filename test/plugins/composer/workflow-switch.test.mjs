// 「启用旧版开发流程」（composer.developmentWorkflows）：开场说明与 6 条开发流程同一个开关。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { manifestProblem } from '@coda-console/protocol/validate';
import { readWorkflow, workflowProblem } from '@coda-console/protocol/workflow';

const plugin = new URL('../../../plugins/composer/', import.meta.url), manifest = JSON.parse(readFileSync(new URL('package.json', plugin), 'utf8'));
const TEXT = '合入默认分支前，每需求 workflow_run 带 confirm: true，message 写需求，开工再改。多仓环境在会话里开 deliver（仓不分主次），inputs 给 title、environmentMode（小修 simple，监督 develop）、expected（相对工作区根的挂载路径，空格分隔）；成员带 delivery 不再确认。单仓用 simple 或 develop（给 title）。\n';

test('开场说明：没给、读不出、true 都照旧输出；false 一个字节都不写', () => {
  assert.equal(manifestProblem(manifest, fileURLToPath(plugin)), null);
  assert.deepEqual(manifest.contributes.instructions, { command: '"$CODA_NODE" "$CODA_PLUGIN_PATH/scripts/instructions.mjs"' });
  const { type, default: on } = manifest.contributes.configuration.properties['composer.developmentWorkflows'];
  assert.deepEqual([type, on], ['boolean', true]);
  const say = settings => spawnSync('sh', ['-c', manifest.contributes.instructions.command], { encoding: 'utf8',
    env: { ...process.env, ENV: undefined, CODA_NODE: process.execPath, CODA_PLUGIN_PATH: fileURLToPath(plugin), CODA_PLUGIN_SETTINGS: settings } });
  for (const settings of [undefined, '', '不是 JSON', 'null', '{}', '{"composer.developmentWorkflows":true}']) {
    const { status, stdout } = say(settings);
    assert.deepEqual([status, stdout], [0, TEXT], String(settings));
  }
  assert.deepEqual([say('{"composer.developmentWorkflows":false}')].map(({ status, stdout, stderr }) => [status, stdout, stderr]), [[0, '', '']]);
});

test('6 条开发流程都按这个设置启用，并合乎方言', async () => {
  const names = readdirSync(new URL('.coda/workflows/', plugin)).map(file => file.replace(/\.bpmn$/, '')).sort();
  assert.deepEqual(names, ['clean-acceptance', 'deliver', 'develop', 'develop-contract', 'merge-log', 'piece']);
  for (const name of names) {
    const xml = readFileSync(new URL(`.coda/workflows/${name}.bpmn`, plugin), 'utf8');
    assert.equal(await workflowProblem(xml, name), null, name);
    const { root } = await readWorkflow(xml, name);
    assert.deepEqual(root.rootElements.filter(e => e.$type === 'bpmn:Process').map(process => process.enabled), ['=vars.composer.developmentWorkflows'], name);
  }
});

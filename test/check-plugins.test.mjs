// 静态校验入口：缺 contributes 的清单、成了普通文件的 .coda/workflows 判失败，合法的最小插件通过。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { contributionProblem, SCHEMAS } from '@coda-console/protocol/validate';
import { coenabledProblems, COPIES, copyProblems, observeVmPlatform, observeVmProblems, pluginProblems } from '../scripts/check-plugins.mjs';
import { LOCK, packageId } from '../scripts/lib/observe-vm.mjs';
import { pluginDir } from './plugins/plugin.mjs';

const manifest = { name: '@coda-console/demo', id: 'demo', displayName: 'Demo', description: 'demo', version: '0.1.0', contributes: { protocolImplementations: ['coda/group@1'] } };

function plugin(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'check-plugins-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [path, text] of Object.entries(files)) { mkdirSync(join(dir, path, '..'), { recursive: true }); writeFileSync(join(dir, path), text); }
  return dir;
}

test('a valid minimal plugin passes', async t => {
  const dir = plugin(t, { 'package.json': JSON.stringify(manifest) });
  assert.deepEqual(await pluginProblems(dir, 'demo'), []);
});

test('a manifest without contributes fails', async t => {
  const { contributes, ...rest } = manifest;
  for (const body of [rest, { ...rest, contributes: {} }]) {
    const dir = plugin(t, { 'package.json': JSON.stringify(body) });
    assert.match((await pluginProblems(dir, 'demo'))[0], /contributes/);
  }
});

test('static instructions use the host length limit', async t => {
  for (const length of [200, 201]) {
    const instructions = '字'.repeat(length);
    const dir = plugin(t, { 'package.json': JSON.stringify({ ...manifest, contributes: { ...manifest.contributes, instructions } }) });
    const problems = await pluginProblems(dir, 'demo');
    if (length === 200) assert.deepEqual(problems, []);
    else assert.match(problems[0], /contributes\.instructions.*200/);
  }
});

test('.coda/workflows being a regular file fails', async t => {
  const dir = plugin(t, { 'package.json': JSON.stringify(manifest), '.coda/workflows': 'x' });
  const problems = await pluginProblems(dir, 'demo');
  assert.equal(problems.length, 1);
  assert.match(problems[0], /\.coda\/workflows/);
});

test('every Agent plugin declares the API Level 21 modes the protocol accepts', async () => {
  const ids = ['antigravity', 'claude', 'codex', 'cursor', 'grok', 'kimi', 'opencode'];
  for (const id of ids) {
    const dir = pluginDir(id);
    assert.deepEqual(await pluginProblems(dir, id), []);
    const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    assert.equal(manifest.engines.coda >= 21, true, id);
    assert.equal(contributionProblem(SCHEMAS['agents.json'], manifest, 'agents', dir), null, id);
  }
});

test('only coenabled plugins must use distinct workflow and capability names', t => {
  const dir = plugin(t, {
    'a/.coda/workflows/run.bpmn': '', 'b/.coda/workflows/run.bpmn': '',
    'a/.coda/capabilities/check.bpmn': '', 'b/.coda/capabilities/check.bpmn': '',
    'a/.coda/workflows/build.bpmn': '', 'b/.coda/capabilities/build.bpmn': '',
    'c/.coda/workflows/other.bpmn': '', 'c/.coda/workflows/run.md': '',
  });
  assert.deepEqual(coenabledProblems(dir, [['a', 'c']]), []);
  assert.deepEqual(coenabledProblems(dir, [['a', 'b']]), [
    'plugins/a/.coda/workflows/run.bpmn 与 plugins/b/.coda/workflows/run.bpmn 共同启用时名称冲突',
    'plugins/a/.coda/workflows/build.bpmn 与 plugins/b/.coda/capabilities/build.bpmn 共同启用时名称冲突',
    'plugins/a/.coda/capabilities/check.bpmn 与 plugins/b/.coda/capabilities/check.bpmn 共同启用时名称冲突',
  ]);
});

test('composer and review can be enabled together', async () => {
  assert.deepEqual(coenabledProblems(), []);
  assert.deepEqual(await pluginProblems(pluginDir('review'), 'review'), []);
});

test('copies shared between plugins must stay identical', t => {
  const dir = plugin(t, { 'a/x.mjs': 'same', 'b/x.mjs': 'same', 'c/x.mjs': 'other' });
  assert.deepEqual(copyProblems(dir, [['a/x.mjs', 'b/x.mjs']]), []);
  assert.deepEqual(copyProblems(dir, [['a/x.mjs', 'c/x.mjs']]), ['plugins/a/x.mjs 与 plugins/c/x.mjs 须逐字相同，改一份要同步另一份']);
  assert.deepEqual(copyProblems(), []);
  assert.ok(COPIES.some(([source, copy]) => source === 'observe/producer/observe-producer.mjs' && copy === '../examples/observe-producer/lib/observe-producer.mjs'));
});

test('constructed acceptance and floating character code must stay identical in their respective plugins', t => {
  const dir = plugin(t, {
    'desktop-pet/view/float.js': 'one', 'space-butler/view/float.js': 'two',
    'composer/scripts/details.mjs': '', 'review/scripts/details.mjs': '',
    'composer/scripts/constructed-acceptance.mjs': 'one',
    'review/scripts/constructed-acceptance.mjs': 'two',
  });
  // 副本在 plugins/ 之外（examples/）的那条不在这个临时目录里。
  assert.deepEqual(copyProblems(dir, COPIES.filter(([, copy]) => !copy.startsWith('../'))), [
    'plugins/desktop-pet/view/float.js 与 plugins/space-butler/view/float.js 须逐字相同，改一份要同步另一份',
    'plugins/composer/scripts/constructed-acceptance.mjs 与 plugins/review/scripts/constructed-acceptance.mjs 须逐字相同，改一份要同步另一份',
  ]);
});

test('observe 的 VictoriaMetrics 平台子包按纯 npm 包校验：不要求 contributes，仓里三个都通过', () => {
  assert.equal(observeVmPlatform('metrics'), undefined);
  const platforms = Object.keys(LOCK.platforms);
  for (const platform of platforms) {
    assert.equal(observeVmPlatform(packageId(platform)), platform);
    const dir = new URL(`../plugins/${packageId(platform)}`, import.meta.url).pathname;
    assert.deepEqual(observeVmProblems(dir, packageId(platform)), []);
  }
});

test('纯 npm 包自己的检查：名字、版本、os / cpu、files、contributes 或缺 README 都报', t => {
  const real = JSON.parse(readFileSync(new URL('../plugins/observe-vm-linux-x64/package.json', import.meta.url), 'utf8'));
  const problems = (over, files = { 'README.md': '# x' }) => observeVmProblems(plugin(t, { 'package.json': JSON.stringify({ ...real, ...over }), ...files }), 'observe-vm-linux-x64', 'linux-x64');
  assert.deepEqual(problems({}), []);
  assert.match(problems({ name: '@coda-console/observe-vm-linux-arm64' })[0], /name 须为 @coda-console\/observe-vm-linux-x64/);
  assert.match(problems({ os: ['darwin'] })[0], /os 须为/);
  assert.match(problems({ cpu: ['arm64'] })[0], /cpu 须为/);
  assert.match(problems({ files: ['bin', 'LICENSE', 'README.md'] })[0], /files 须为/);
  assert.match(problems({ contributes: { configuration: {} } })[0], /不应有 contributes/);
  assert.match(problems({ scripts: { postinstall: 'curl x' } })[0], /不应有 scripts/);
  assert.match(problems({}, {})[0], /缺少说明文件/);
  // npm 版本是独立编号，与上游版本无关；只要是 x.y.z。
  for (const version of ['1.0.0', '1.0.1', '2.3.4']) assert.deepEqual(problems({ version }), []);
  for (const version of [LOCK.version.replace(/\d+$/, 'x'), '1.2', '1.0.0-1']) assert.match(problems({ version })[0], /version 须是 x\.y\.z/);
});

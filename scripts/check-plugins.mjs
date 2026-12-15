#!/usr/bin/env node
// 无宿主的静态校验：plugins/* 各插件的 package.json 对协议 schema，.coda/workflows 与 .coda/capabilities 的 BPMN 对 Coda 的方言。
// Coda 宿主的静态只读预检用 `coda plugin check <dir>`。
// 开发期试跑用 `node scripts/check-plugin-runtime.mjs <dir> [--module] [--resources] [--agent] [--live] [--sealed]`。
// npm test 覆盖净室门禁，--live 手动运行。
// 另核对各插件各带一份、须逐字相同的源码（插件各自发布，没有共享目录）。
//   node scripts/check-plugins.mjs
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contributionProblem, manifestProblem, SCHEMAS } from '@coda-console/protocol/validate';
import { workflowProblem } from '@coda-console/protocol/workflow';
import { LOCK, manifestProblems, packageId } from './lib/observe-vm.mjs';

const PLUGINS = fileURLToPath(new URL('../plugins', import.meta.url));
const COENABLED = [['composer', 'review']];
export const COPIES = [
  ['desktop-pet/view/float.js', 'space-butler/view/float.js'],
  ['composer/scripts/details.mjs', 'review/scripts/details.mjs'],
  ['composer/scripts/constructed-acceptance.mjs', 'review/scripts/constructed-acceptance.mjs'],
  // observe 的生产方辅助库：正本在 observe，示例生产方（examples/，不发布）与别的生产方照抄副本。
  ['observe/producer/observe-producer.mjs', '../examples/observe-producer/lib/observe-producer.mjs'],
  ['observe/producer/observe-catalog.mjs', '../examples/observe-producer/lib/observe-catalog.mjs'],
];

export function copyProblems(root = PLUGINS, copies = COPIES) {
  return copies.filter(([a, b]) => !readFileSync(join(root, a)).equals(readFileSync(join(root, b))))
    .map(([a, b]) => `plugins/${a} 与 plugins/${b} 须逐字相同，改一份要同步另一份`);
}

function bpmnFiles(dir, id, problems) {
  const files = [];
  for (const kind of ['workflows', 'capabilities']) {
    const folder = `.coda/${kind}`;
    try {
      for (const file of readdirSync(join(dir, folder)).sort()) {
        if (file.endsWith('.bpmn')) files.push({ name: file.slice(0, -'.bpmn'.length), path: `${folder}/${file}` });
      }
    } catch (e) {
      if (e.code !== 'ENOENT') problems.push(`plugins/${id}/${folder}：${e.message}`);
    }
  }
  return files;
}

// 按名字发起时，流程与能力共用一个命名空间。
export function coenabledProblems(root = PLUGINS, pairs = COENABLED) {
  const problems = [];
  for (const [a, b] of pairs) {
    const first = new Map(bpmnFiles(join(root, a), a, problems).map(({ name, path }) => [name, path]));
    for (const { name, path } of bpmnFiles(join(root, b), b, problems)) {
      if (first.has(name)) problems.push(`plugins/${a}/${first.get(name)} 与 plugins/${b}/${path} 共同启用时名称冲突`);
    }
  }
  return problems;
}

// observe 托管 VictoriaMetrics 的平台子包是纯 npm 包：没有 contributes，不按插件规则校验，只核对自己的清单约定与说明文件。
export const observeVmPlatform = id => Object.keys(LOCK.platforms).find(platform => packageId(platform) === id);

export function observeVmProblems(dir, id, platform = observeVmPlatform(id)) {
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')); }
  catch (e) { return [`plugins/${id}/package.json：${e.message}`]; }
  const problems = manifestProblems(platform, manifest).map(problem => `plugins/${id}/package.json：${problem}`);
  if (!existsSync(join(dir, 'README.md'))) problems.push(`plugins/${id}/README.md：缺少说明文件`);
  return problems;
}

export async function pluginProblems(dir, id) {
  const problems = [];
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')); }
  catch (e) { return [`plugins/${id}/package.json：${e.message}`]; }
  const problem = manifest?.contributes && typeof manifest.contributes === 'object' && !Array.isArray(manifest.contributes) && Object.keys(manifest.contributes).length
    ? manifestProblem(manifest, dir) : '缺少 contributes（须为非空对象）';
  if (problem) problems.push(`plugins/${id}/package.json：${problem}`);
  // The protocol's instructions schema covers static text; command contributions are validated by the host.
  if (!problem && typeof manifest.contributes.instructions === 'string') {
    const instructionProblem = contributionProblem(SCHEMAS['instructions.json'], manifest, 'instructions', dir);
    if (instructionProblem) problems.push(`plugins/${id}/package.json：${instructionProblem}`);
  }
  for (const { name, path } of bpmnFiles(dir, id, problems)) {
    const found = await workflowProblem(readFileSync(join(dir, path), 'utf8'), name);
    if (found) problems.push(`plugins/${id}/${path}：${found}`);
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const ids = readdirSync(PLUGINS).sort(), problems = [];
  for (const id of ids) problems.push(...observeVmPlatform(id) ? observeVmProblems(join(PLUGINS, id), id) : await pluginProblems(join(PLUGINS, id), id));
  problems.push(...copyProblems(), ...coenabledProblems());
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log(`${ids.length} 个插件与纯 npm 包的清单都通过静态校验`);
}

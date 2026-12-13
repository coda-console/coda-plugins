#!/usr/bin/env node
// 无宿主的静态校验：plugins/* 各插件的 package.json 对协议 schema，.coda/workflows 与 .coda/capabilities 的 BPMN 对 Coda 的方言。
// Coda 宿主的静态只读预检用 `coda plugin check <dir>`。
// 开发期试跑用 `node scripts/check-plugin-runtime.mjs <dir> [--module] [--resources] [--agent] [--live] [--sealed]`。
// npm test 覆盖净室门禁，--live 手动运行。
// 另核对各插件各带一份、须逐字相同的源码（插件各自发布，没有共享目录）。
//   node scripts/check-plugins.mjs
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { contributionProblem, manifestProblem, SCHEMAS } from '@coda-console/protocol/validate';
import { workflowProblem } from '@coda-console/protocol/workflow';

const PLUGINS = fileURLToPath(new URL('../plugins', import.meta.url));
const COPIES = [
  ['desktop-pet/view/float.js', 'space-butler/view/float.js'],
  ['composer/scripts/details.mjs', 'review/scripts/details.mjs'],
  ['composer/scripts/constructed-acceptance.mjs', 'review/scripts/constructed-acceptance.mjs'],
];

export function copyProblems(root = PLUGINS, copies = COPIES) {
  return copies.filter(([a, b]) => !readFileSync(join(root, a)).equals(readFileSync(join(root, b))))
    .map(([a, b]) => `plugins/${a} 与 plugins/${b} 须逐字相同，改一份要同步另一份`);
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
  for (const kind of ['workflows', 'capabilities']) {
    const folder = join(dir, '.coda', kind);
    let files;
    try { files = readdirSync(folder).filter(file => file.endsWith('.bpmn')).sort(); } catch (e) {
      if (e.code !== 'ENOENT') problems.push(`plugins/${id}/.coda/${kind}：${e.message}`);
      continue;
    }
    for (const file of files) {
      const found = await workflowProblem(readFileSync(join(folder, file), 'utf8'), file.slice(0, -'.bpmn'.length));
      if (found) problems.push(`plugins/${id}/.coda/${kind}/${file}：${found}`);
    }
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const ids = readdirSync(PLUGINS).sort(), problems = [];
  for (const id of ids) problems.push(...await pluginProblems(join(PLUGINS, id), id));
  problems.push(...copyProblems());
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log(`${ids.length} 个插件的清单与工作流都通过静态校验`);
}

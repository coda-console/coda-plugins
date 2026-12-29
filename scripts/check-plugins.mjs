#!/usr/bin/env node
// 无宿主的静态校验：plugins/* 各插件的 package.json 对协议 schema，.coda/workflows 与 .coda/capabilities 的 BPMN 对 Coda 的方言。
// Coda 宿主的静态只读预检用 `coda plugin check <dir>`。
// 开发期试跑用 `node scripts/check-plugin-runtime.mjs <dir> [--module] [--resources] [--agent] [--live] [--sealed]`。
// PR CI 全量测试覆盖净室门禁，--live 手动运行。
// 另核对各插件各带一份、须逐字相同的源码（插件各自发布，没有共享目录），以及页面源文件（view/*.page.tsx）的编译产物不过期。
//   node scripts/check-plugins.mjs
import { existsSync, globSync, readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { contributionProblem, manifestProblem, SCHEMAS } from '@coda-console/protocol/validate';
import { workflowProblem } from '@coda-console/protocol/workflow';
import { viewProblems } from './build-views.mjs';
import { newer } from './check-versions.mjs';
import { LOCK, osCpu, packageName } from './lib/observe-vm.mjs';
import { NOCTURNE_PACKAGES, NOCTURNE_RELEASES, manifestProblems, platformPackages } from './lib/platform-package.mjs';
import { inspect } from './publish-npm.mjs';

const PLUGINS = fileURLToPath(new URL('../plugins', import.meta.url));
const COENABLED = [['composer', 'review']];
export const COPIES = [
  ['codex/agent/project-context.mjs', 'pi/agent/project-context.mjs'],
  ['codex/agent/project-context.mjs', 'claude/agent/project-context.mjs'],
  ['antigravity/agent/lend.mjs', 'codex/agent/lend.mjs'],
  ['antigravity/agent/lend.mjs', 'claude/agent/lend.mjs'],
  ['antigravity/agent/lend-file.mjs', 'codex/agent/lend-file.mjs'],
  ['antigravity/agent/lend-file.mjs', 'claude/agent/lend-file.mjs'],
  ['desktop-pet/view/float.js', 'space-butler/view/float.js'],
  ['composer/scripts/details.mjs', 'review/scripts/details.mjs'],
  ['composer/scripts/constructed-acceptance.mjs', 'review/scripts/constructed-acceptance.mjs'],
  ['composer/scripts/details.mjs', 'canon/scripts/details.mjs'],
  ['composer/scripts/owner-decisions.mjs', 'canon/scripts/owner-decisions.mjs'],
  ['composer/scripts/delivery-baseline.mjs', 'canon/scripts/delivery-baseline.mjs'],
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

// 页面源文件与预览假数据只留在仓库里，不进插件的 npm 包。
export function viewPackageProblems(root = PLUGINS) {
  const ids = [...new Set(globSync('*/view/*.{page.tsx,preview.ts}', { cwd: root }).map(file => file.split(sep)[0]))].sort();
  return ids.flatMap(id => {
    const dir = join(root, id), manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    return inspect({ dir, manifest }).files.filter(({ path }) => /\.(page\.tsx|preview\.ts)$/.test(path))
      .map(({ path }) => `plugins/${id} 的 npm 包带上了 ${path}：在它的 package.json 的 files 里加 "!view/*.page.tsx"、"!view/*.preview.ts"`);
  });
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

// 平台子包只核对自己的清单约定与说明文件。
export const platformPackage = id => platformPackages.find(pkg => pkg.id === id);

export function platformProblems(dir, pkg) {
  const { id } = pkg;
  let manifest;
  try { manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')); }
  catch (e) { return [`plugins/${id}/package.json：${e.message}`]; }
  const problems = manifestProblems(pkg, manifest).map(problem => `plugins/${id}/package.json：${problem}`);
  if (!existsSync(join(dir, 'README.md'))) problems.push(`plugins/${id}/README.md：缺少说明文件`);
  return problems;
}

export function nocturneProblems(dir = join(PLUGINS, 'nocturne')) {
  const problems = [];
  let manifest, artifacts;
  try { manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')); }
  catch (e) { return [`plugins/nocturne/package.json：${e.message}`]; }
  try { artifacts = JSON.parse(readFileSync(join(dir, 'artifacts.json'), 'utf8')); }
  catch (e) { return [`plugins/nocturne/artifacts.json：${e.message}`]; }
  const dependencies = manifest.optionalDependencies ?? {}, platforms = artifacts.platforms ?? {};
  if (Object.keys(dependencies).length !== NOCTURNE_PACKAGES.length)
    problems.push('plugins/nocturne/package.json：optionalDependencies 只能是全部 Nocturne 平台包');
  if (artifacts.schema !== 'nocturne-artifacts@1' || Object.keys(platforms).length !== NOCTURNE_PACKAGES.length)
    problems.push('plugins/nocturne/artifacts.json：schema 或平台集合不符');
  for (const { id, name, platform } of NOCTURNE_PACKAGES) {
    const version = dependencies[name], item = platforms[platform.replace('-', '/')];
    // 平台包先发布，主包再改钉。只有同版时仓内 release.json 才对应主包的制品。
    const current = JSON.parse(readFileSync(join(PLUGINS, id, 'package.json'), 'utf8')).version;
    if (typeof version !== 'string' || !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version))
      problems.push(`plugins/nocturne/package.json：optionalDependencies 未精确钉版，${name} 须为 x.y.z`);
    else if (newer(version, current))
      problems.push(`plugins/nocturne/package.json：${name}@${version} 高于平台包当前版本 ${current}`);
    if (item?.package !== name || item.version !== version || typeof item.manifestSha256 !== 'string'
      || !/^[0-9a-f]{64}$/.test(item.manifestSha256)
      || (version === current && item.manifestSha256 !== NOCTURNE_RELEASES[id].files['manifest.json'].sha256))
      problems.push(`plugins/nocturne/artifacts.json：${name} 与主包钉版或制品摘要不符`);
  }
  if (manifest.main !== 'main.mjs' || !manifest.activationEvents?.includes('onStartupFinished'))
    problems.push('plugins/nocturne/package.json：须在启动时激活 main.mjs');
  if (!(manifest.engines?.coda >= 96)) problems.push('plugins/nocturne/package.json：engines.coda 须至少为 96');
  for (const kind of ['coda/resource@1', 'coda/agent-sandbox@1']) {
    if (!manifest.contributes?.protocolImplementations?.includes(kind)) problems.push(`plugins/nocturne/package.json：缺少 ${kind}`);
  }
  for (const file of ['artifacts.json', 'main.mjs', 'npm-shrinkwrap.json', 'scripts']) {
    if (!manifest.files?.includes(file)) problems.push(`plugins/nocturne/package.json：files 须含 ${file}`);
  }
  if (manifest.dependencies !== undefined || ['records', 'commands', 'protocols', 'resolve', 'friendCapabilities']
    .some(field => manifest.contributes?.[field] !== undefined)) problems.push('plugins/nocturne/package.json：带有不允许的插件能力');
  // 纯能力提供方，不带设置。
  if (manifest.contributes?.configuration !== undefined) problems.push('plugins/nocturne/package.json：不得声明 contributes.configuration');

  let packageLock;
  for (const file of ['package-lock.json', 'npm-shrinkwrap.json']) {
    const tag = `plugins/nocturne/${file}`;
    let lock;
    try {
      const bytes = readFileSync(join(dir, file));
      if (file === 'package-lock.json') packageLock = bytes;
      else if (packageLock && !packageLock.equals(bytes))
        problems.push('plugins/nocturne：package-lock.json 与 npm-shrinkwrap.json 须逐字节一致');
      lock = JSON.parse(bytes);
    } catch (e) { problems.push(`${tag}：${e.message}`); continue; }
    const root = lock.packages?.[''];
    if (lock.name !== manifest.name || root?.name !== manifest.name || lock.version !== manifest.version || root?.version !== manifest.version
      || !isDeepStrictEqual(root?.optionalDependencies, dependencies))
      problems.push(`${tag}：根条目的 name、version、optionalDependencies 须与 package.json 一致`);
    if (Object.keys(lock.packages ?? {}).length !== NOCTURNE_PACKAGES.length + 1)
      problems.push(`${tag}：只允许根条目与全部 Nocturne 平台包`);
    for (const { id, name, platform } of NOCTURNE_PACKAGES) {
      const entry = lock.packages?.[`node_modules/${name}`], version = dependencies[name], [os, cpu] = osCpu(platform);
      if (!entry || entry.version !== version || entry.resolved !== `https://registry.npmjs.org/${name}/-/${id}-${version}.tgz`
        || typeof entry.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity) || entry.optional !== true
        || !isDeepStrictEqual(entry.os, [os]) || !isDeepStrictEqual(entry.cpu, [cpu]))
        problems.push(`${tag}：平台条目须与 registry 的 ${name}@${version} 一致`);
    }
  }
  return problems;
}

// observe 主包把三个平台子包钉成精确版本，各带 package-lock.json 与 npm-shrinkwrap.json。install-plugins.mjs 以 package-lock.json 的存在发现要装的插件；两份同在时 npm ci 优先读
// npm-shrinkwrap.json；发到 npm 的包只带 shrinkwrap。两份可能分别在不同路径上生效，所以两份锁里三个平台条目
// 的 version、resolved、integrity、optional、os、cpu 须与清单的钉版本一致、彼此逐字相同。与 registry 的 integrity 比对要联网，在 test/plugins/observe/engine-install.test.mjs。
export const OBSERVE_LOCKS = ['package-lock.json', 'npm-shrinkwrap.json'];
export function observeLockProblems(dir, platforms = Object.keys(LOCK.platforms)) {
  const problems = [], read = file => { try { return JSON.parse(readFileSync(join(dir, file), 'utf8')); } catch (e) { problems.push(`plugins/observe/${file}：${e.message}`); } };
  const manifest = read('package.json');
  if (!manifest) return problems;
  const pins = Object.fromEntries(platforms.map(platform => [packageName(platform), manifest.optionalDependencies?.[packageName(platform)]]));
  for (const [name, version] of Object.entries(pins)) if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) problems.push(`plugins/observe/package.json：optionalDependencies 须把 ${name} 钉成精确版本 x.y.z，实际 ${version}`);
  // npm 只在 files 白名单里列了它才把 npm-shrinkwrap.json 打进包（package-lock.json 从不打入）。
  if (!manifest.files?.includes('npm-shrinkwrap.json')) problems.push('plugins/observe/package.json：files 须含 npm-shrinkwrap.json，否则 npm 包里没有它');
  if (Object.keys(manifest.optionalDependencies ?? {}).length !== platforms.length) problems.push('plugins/observe/package.json：optionalDependencies 只能是三个平台子包');
  const entries = OBSERVE_LOCKS.map(file => {
    const lock = read(file);
    if (!lock) return {};
    const tag = `plugins/observe/${file}`, found = lock.packages ?? {}, root = found[''] ?? {};
    if (lock.name !== manifest.name || root.name !== manifest.name) problems.push(`${tag}：name 与 package.json 不同`);
    if (lock.version !== manifest.version || root.version !== manifest.version) problems.push(`${tag}：version 须与 package.json 的 ${manifest.version} 一致（升版本后重新生成）`);
    if (JSON.stringify(root.optionalDependencies) !== JSON.stringify(manifest.optionalDependencies)) problems.push(`${tag}：根条目的 optionalDependencies 与 package.json 不同`);
    const extra = Object.keys(found).filter(key => key && !platforms.some(platform => key === `node_modules/${packageName(platform)}`));
    if (extra.length) problems.push(`${tag}：多出条目 ${extra.join('、')}`);
    const entries = {};
    for (const platform of platforms) {
      const name = packageName(platform), entry = entries[platform] = found[`node_modules/${name}`], [os, cpu] = osCpu(platform);
      if (!entry) { problems.push(`${tag}：缺少 ${name}`); continue; }
      if (entry.version !== pins[name]) problems.push(`${tag}：${name} 的 version 须为钉住的 ${pins[name]}，实际 ${entry.version}`);
      if (entry.resolved !== `https://registry.npmjs.org/${name}/-/${name.split('/')[1]}-${pins[name]}.tgz`) problems.push(`${tag}：${name} 的 resolved 不是 registry 上 ${pins[name]} 的包：${entry.resolved}`);
      if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(entry.integrity ?? '')) problems.push(`${tag}：${name} 的 integrity 须是 sha512，实际 ${entry.integrity}`);
      if (entry.optional !== true) problems.push(`${tag}：${name} 须标 optional: true`);
      if (JSON.stringify(entry.os) !== JSON.stringify([os]) || JSON.stringify(entry.cpu) !== JSON.stringify([cpu])) problems.push(`${tag}：${name} 的 os / cpu 须为 ["${os}"] / ["${cpu}"]`);
    }
    return entries;
  });
  for (const platform of platforms) {
    if (JSON.stringify(entries[0][platform]) !== JSON.stringify(entries[1][platform])) problems.push(`plugins/observe：${packageName(platform)} 在 ${OBSERVE_LOCKS.join(' 与 ')} 里不一致`);
  }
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
  for (const id of ids) {
    const pkg = platformPackage(id), dir = join(PLUGINS, id);
    problems.push(...pkg ? platformProblems(dir, pkg) : await pluginProblems(dir, id));
    if (id === 'nocturne') problems.push(...nocturneProblems(dir));
  }
  problems.push(...observeLockProblems(join(PLUGINS, 'observe')), ...copyProblems(), ...coenabledProblems());
  problems.push(...await viewProblems(), ...viewPackageProblems());
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log(`${ids.length} 个插件与纯 npm 包的清单都通过静态校验`);
}

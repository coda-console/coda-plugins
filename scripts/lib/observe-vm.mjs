// observe 托管的 VictoriaMetrics 三个平台子包（plugins/observe-vm-<平台>）共用：上游锁定表与包内容约定。
// 它们是纯 npm 包，不是 Coda 插件：没有 contributes，二进制不进仓，发布前由 scripts/stage-observe-vm.mjs 放入。
import { readFileSync } from 'node:fs';

export const LOCK = JSON.parse(readFileSync(new URL('../observe-vm-lock.json', import.meta.url), 'utf8'));
export const BINARY = 'bin/victoria-metrics';
export const packageId = platform => `observe-vm-${platform}`;
export const packageName = platform => `@coda-console/${packageId(platform)}`;
// 平台名就是 npm 的 `<os>-<cpu>`。
export const osCpu = platform => platform.split('-');

// 清单名属于哪个平台子包；不是则 undefined。
export const platformOf = (name, lock = LOCK) => Object.keys(lock.platforms).find(platform => packageName(platform) === name);

// 包里只能有这些文件：package.json 与 README.md、LICENSE 之外只有那个二进制。
export const expectedFiles = () => ['LICENSE', 'README.md', BINARY, 'package.json'];

// 清单对这个平台的子包有哪些问题：纯 npm 包不带 contributes、脚本与依赖。npm 版本是独立编号（与上游版本无关），是否递增由 check-versions 核对。
export function manifestProblems(platform, manifest) {
  const problems = [], [os, cpu] = osCpu(platform), only = (value, expected) => Array.isArray(value) && value.length === 1 && value[0] === expected;
  if (manifest.name !== packageName(platform)) problems.push(`name 须为 ${packageName(platform)}，实际 ${manifest.name}`);
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version ?? '')) problems.push(`version 须是 x.y.z，实际 ${manifest.version}`);
  if (!only(manifest.os, os)) problems.push(`os 须为 ["${os}"]，实际 ${JSON.stringify(manifest.os)}`);
  if (!only(manifest.cpu, cpu)) problems.push(`cpu 须为 ["${cpu}"]，实际 ${JSON.stringify(manifest.cpu)}`);
  if (manifest.license !== 'Apache-2.0') problems.push(`license 须为 Apache-2.0，实际 ${manifest.license}`);
  if (manifest.publishConfig?.access !== 'public') problems.push('publishConfig.access 须为 public');
  if (JSON.stringify(manifest.files) !== JSON.stringify([BINARY, 'LICENSE', 'README.md'])) problems.push(`files 须为 ${JSON.stringify([BINARY, 'LICENSE', 'README.md'])}，实际 ${JSON.stringify(manifest.files)}`);
  for (const key of ['contributes', 'scripts', 'dependencies', 'optionalDependencies', 'bin']) if (manifest[key] !== undefined) problems.push(`纯 npm 二进制包不应有 ${key}`);
  return problems;
}

// npm pack --json 给出的文件清单（含 mode）对这个平台的子包有哪些问题。
export function archiveProblems(platform, manifest, files) {
  const problems = manifestProblems(platform, manifest), paths = files.map(file => file.path);
  for (const path of expectedFiles()) if (!paths.includes(path)) problems.push(`包内缺少 ${path}${path === BINARY ? '（先运行 scripts/stage-observe-vm.mjs）' : ''}`);
  for (const path of paths) if (!expectedFiles().includes(path)) problems.push(`包内有多余文件 ${path}`);
  const binary = files.find(file => file.path === BINARY);
  if (binary && !(binary.mode & 0o111)) problems.push(`${BINARY} 没有可执行位（mode ${binary.mode?.toString(8)}）`);
  return problems;
}

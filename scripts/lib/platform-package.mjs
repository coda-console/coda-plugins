// 纯 npm 平台包在静态检查和发布时共用同一份白名单。
import { readFileSync } from 'node:fs';
import { BINARY, LOCK, osCpu, packageId, packageName } from './observe-vm.mjs';

// `pv`、`pvm` 是 Mac mirror 引擎的启动器和监视器。
export const NOCTURNE_PACKAGES = Object.entries({
  'darwin-arm64': ['nocturne', 'nocturne-lend', 'pv', 'pvm'],
  'linux-x64': ['nocturne', 'nocturne-lend'],
}).map(([platform, binaries]) => ({
  id: `nocturne-${platform}`, name: `@coda-console/nocturne-${platform}`, platform,
  license: 'SEE LICENSE IN LICENSE', assets: [...binaries, 'manifest.json'], stage: 'stage-nocturne.mjs',
}));
export const NOCTURNE_RELEASES = Object.fromEntries(NOCTURNE_PACKAGES.map(({ id }) => [
  id, JSON.parse(readFileSync(new URL(`../../plugins/${id}/release.json`, import.meta.url), 'utf8')),
]));
export const [LAYER] = NOCTURNE_PACKAGES;
export const RELEASE = NOCTURNE_RELEASES[LAYER.id];
export const platformPackages = [...NOCTURNE_PACKAGES, ...Object.keys(LOCK.platforms).map(platform => ({
  id: packageId(platform), name: packageName(platform), platform,
  license: 'Apache-2.0', assets: [BINARY], stage: 'stage-observe-vm.mjs',
}))];

// 清单对这个平台的子包有哪些问题：纯 npm 包不带 contributes、脚本与依赖。npm 版本是独立编号（与上游版本无关），是否递增由 check-versions 核对。
export function manifestProblems({ name, platform, license, assets }, manifest) {
  const problems = [], [os, cpu] = osCpu(platform), only = (value, expected) => Array.isArray(value) && value.length === 1 && value[0] === expected;
  if (manifest.name !== name) problems.push(`name 须为 ${name}，实际 ${manifest.name}`);
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version ?? '')) problems.push(`version 须是 x.y.z，实际 ${manifest.version}`);
  if (!only(manifest.os, os)) problems.push(`os 须为 ["${os}"]，实际 ${JSON.stringify(manifest.os)}`);
  if (!only(manifest.cpu, cpu)) problems.push(`cpu 须为 ["${cpu}"]，实际 ${JSON.stringify(manifest.cpu)}`);
  if (manifest.license !== license) problems.push(`license 须为 ${license}，实际 ${manifest.license}`);
  if (manifest.publishConfig?.access !== 'public') problems.push('publishConfig.access 须为 public');
  const files = [...assets, 'LICENSE', 'README.md'];
  if (JSON.stringify(manifest.files) !== JSON.stringify(files)) problems.push(`files 须为 ${JSON.stringify(files)}，实际 ${JSON.stringify(manifest.files)}`);
  for (const key of ['contributes', 'scripts', 'dependencies', 'optionalDependencies', 'bin']) if (manifest[key] !== undefined) problems.push(`纯 npm 二进制包不应有 ${key}`);
  return problems;
}

// npm pack --json 给出的文件清单（含 mode）。
export function archiveProblems(pkg, manifest, files) {
  const problems = manifestProblems(pkg, manifest), paths = files.map(file => file.path);
  const expected = [...pkg.assets, 'LICENSE', 'README.md', 'package.json'];
  for (const path of expected) if (!paths.includes(path)) problems.push(`包内缺少 ${path}${pkg.assets.includes(path) ? `（先运行 scripts/${pkg.stage}）` : ''}`);
  for (const path of paths) if (!expected.includes(path)) problems.push(`包内有多余文件 ${path}`);
  const release = NOCTURNE_RELEASES[pkg.id];
  for (const { path, mode, size } of files) {
    if (release && pkg.assets.includes(path)) {
      const entry = release.files[path];
      if (size !== entry.bytes) problems.push(`${path} 大小不符`);
      if (mode !== Number.parseInt(entry.mode, 8)) problems.push(`${path} 权限不符`);
    }
    if (path === BINARY && !(mode & 0o111)) problems.push(`${BINARY} 没有可执行位（mode ${mode?.toString(8)}）`);
  }
  return problems;
}

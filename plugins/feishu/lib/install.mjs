// The native `feishu-cli` (github.com/riba2534/feishu-cli) this plugin runs, at one fixed release: its archive for this platform
// is downloaded from the release, checked against the SHA-256 written here (taken from that release's checksums.txt, never
// trusted from the download itself), unpacked with `tar`, and put whole at `<state>/bin/feishu-cli` beside a file naming its
// version. One already there of this version is kept. `fetch`, `extract` and the archive (`asset`) can be given in place of the
// real ones (tests run without a network).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const VERSION = 'v1.44.0';
const RELEASE = `https://github.com/riba2534/feishu-cli/releases/download/${VERSION}`;
export const CHECKSUMS = {
  'darwin-arm64': 'fe857e614dffcb57a7feca01bd32b7be7bf52c9450eb91ea8babdcab952303df',
  'darwin-amd64': '28f8e88ded1ab5c91f7c8a4eea1346535115f4d956148e27f1c576a03cdc5920',
  'linux-arm64': 'c9a8a4255e5f4330007990dd55e9740e988d5e7625d87fdbf1607e47a4f543bc',
  'linux-amd64': 'e01baf2579904782da68773a26d899d0d9e764bc47e92cffcd1015c23d398184',
};
const ARCH = { arm64: 'arm64', x64: 'amd64' };

export const binaryPath = stateDir => join(stateDir, 'bin', 'feishu-cli');
const versionPath = stateDir => join(stateDir, 'bin', 'feishu-cli.version');

// The release's archive for a platform (Node's `process.platform`, `process.arch`): its name, the directory in it, its URL and SHA-256.
export function assetFor(platform = process.platform, arch = process.arch) {
  const target = `${platform}-${ARCH[arch] ?? arch}`, sha256 = CHECKSUMS[target];
  if (!sha256) throw new Error(`feishu-cli ${VERSION} 没有 ${target} 的版本：只支持 ${Object.keys(CHECKSUMS).join('、')}`);
  const dir = `feishu-cli_${VERSION}_${target}`;
  return { name: `${dir}.tar.gz`, dir, url: `${RELEASE}/${dir}.tar.gz`, sha256 };
}

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export function verify(bytes, expected) {
  const actual = sha256(bytes);
  if (actual !== expected) throw new Error(`feishu-cli 下载的文件校验不符（SHA-256 ${actual}，应为 ${expected}），没有安装`);
}

const executable = path => { try { accessSync(path, constants.X_OK); return lstatSync(path).isFile(); } catch { return false; } };
const tar = (archive, dir) => {
  const ran = spawnSync('tar', ['-xzf', archive, '-C', dir], { encoding: 'utf8' });
  if (ran.status !== 0) throw new Error(`解不开 feishu-cli 的压缩包：${(ran.stderr || ran.error?.message || '').trim().split('\n').at(-1)}`);
};

// Whether this version is there and runs: `{ path, installed }`, `installed` saying whether it was put there now.
export async function install({ stateDir = process.env.CODA_PLUGIN_STATE, platform, arch, asset, fetch = globalThis.fetch, extract = tar } = {}) {
  if (!stateDir) throw new Error('Coda 没有提供插件状态目录');
  const path = binaryPath(stateDir), marker = versionPath(stateDir);
  let kept = null;
  try { kept = readFileSync(marker, 'utf8').trim(); } catch {}
  if (kept === VERSION && executable(path)) return { path, installed: false };
  asset ??= assetFor(platform, arch);
  mkdirSync(join(stateDir, 'bin'), { recursive: true });
  const temp = mkdtempSync(join(stateDir, '.feishu-cli-'));
  try {
    const response = await fetch(asset.url);
    if (!response.ok) throw new Error(`下载 feishu-cli 失败（HTTP ${response.status}）：${asset.url}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    verify(bytes, asset.sha256);
    const archive = join(temp, asset.name);
    writeFileSync(archive, bytes);
    await extract(archive, temp);
    const unpacked = join(temp, asset.dir, 'feishu-cli');
    let stat = null;
    try { stat = lstatSync(unpacked); } catch {}
    if (!stat?.isFile()) throw new Error(`feishu-cli 的压缩包里没有 ${asset.dir}/feishu-cli`);
    chmodSync(unpacked, 0o755);
    renameSync(unpacked, path);
    const written = join(temp, 'version');
    writeFileSync(written, `${VERSION}\n`);
    renameSync(written, marker);
  } finally { rmSync(temp, { recursive: true, force: true }); }
  return { path, installed: true };
}

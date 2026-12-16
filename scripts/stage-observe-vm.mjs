#!/usr/bin/env node
// 把 VictoriaMetrics 单机版放进 plugins/observe-vm-<平台>/：按 scripts/observe-vm-lock.json 下载上游归档与 LICENSE，
// 核对字节数与 SHA-256，从归档解出二进制并设可执行位。任何一项不符就失败退出，且不写任何文件。
//   node scripts/stage-observe-vm.mjs [<平台> …]        默认锁定表里的全部平台
//   node scripts/stage-observe-vm.mjs --pending <JSON>  只放待发清单（publish-npm.mjs --plan 的输出）里有的平台；清单里没有子包就一个字节都不下载
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BINARY, LOCK, packageId, platformOf } from './lib/observe-vm.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

async function download(what, url, { bytes, sha256 }, fetch) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`下载 ${what} 失败：${url} 返回 ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length !== bytes) throw new Error(`${what} 大小不符：锁定表 ${bytes} 字节，实际 ${data.length} 字节`);
  const actual = createHash('sha256').update(data).digest('hex');
  if (actual !== sha256) throw new Error(`${what} 的 SHA-256 不符：锁定表 ${sha256}，实际 ${actual}`);
  return data;
}

function tar(args, what) {
  const result = spawnSync('tar', args, { encoding: 'utf8', maxBuffer: 1 << 20 });
  if (result.status !== 0) throw new Error(`${what}失败：${result.error?.message ?? result.stderr.trim()}`);
  return result.stdout;
}

// 归档里必须有锁定表写的那个成员，而且是普通文件；只解这一个成员。
function extract(archive, { asset, member }) {
  const temp = mkdtempSync(join(tmpdir(), 'observe-vm-'));
  try {
    const file = join(temp, 'archive.tar.gz');
    writeFileSync(file, archive);
    const members = tar(['-tzf', file], `读取 ${asset} 的成员表`).split('\n').filter(Boolean);
    if (!members.includes(member)) throw new Error(`${asset} 里没有成员 ${member}（有：${members.join('、') || '无'}）`);
    tar(['-xzf', file, '-C', temp, '--', member], `解出 ${asset} 的 ${member}`);
    if (!lstatSync(join(temp, member)).isFile()) throw new Error(`${asset} 的成员 ${member} 不是普通文件`);
    return readFileSync(join(temp, member));
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function place(path, data, mode) {
  const temp = `${path}.tmp`;
  writeFileSync(temp, data);
  chmodSync(temp, mode);
  renameSync(temp, path);
}

// 待发清单（publish-npm.mjs --plan 的输出）里属于 VictoriaMetrics 子包的平台。
export const pendingPlatforms = pending => pending.flatMap(({ name }) => platformOf(name) ?? []);

export async function stage(platforms = Object.keys(LOCK.platforms), { lock = LOCK, root = ROOT, fetch = globalThis.fetch } = {}) {
  if (!platforms.length) return console.log('没有待发的 VictoriaMetrics 子包，不下载');
  for (const platform of platforms) if (!lock.platforms[platform]) throw new Error(`锁定表里没有平台 ${platform}（有：${Object.keys(lock.platforms).join('、')}）`);
  const license = await download('LICENSE', lock.license.url, lock.license, fetch);
  const binaries = [];
  for (const platform of platforms) {
    const entry = lock.platforms[platform];
    const url = `https://github.com/VictoriaMetrics/VictoriaMetrics/releases/download/v${lock.version}/${entry.asset}`;
    binaries.push(extract(await download(entry.asset, url, entry, fetch), entry));
  }
  platforms.forEach((platform, index) => {
    const dir = join(root, 'plugins', packageId(platform));
    rmSync(join(dir, 'bin'), { recursive: true, force: true });
    mkdirSync(join(dir, 'bin'), { recursive: true });
    place(join(dir, BINARY), binaries[index], 0o755);
    place(join(dir, 'LICENSE'), license, 0o644);
    console.log(`${packageId(platform)}：${BINARY}（${binaries[index].length} 字节）与 LICENSE 已核对并放入`);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({ allowPositionals: true, options: { pending: { type: 'string' } } });
    await stage(values.pending === undefined ? positionals.length ? positionals : undefined
      : pendingPlatforms(JSON.parse(values.pending)));
  }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}

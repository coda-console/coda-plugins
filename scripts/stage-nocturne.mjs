#!/usr/bin/env node
// node scripts/stage-nocturne.mjs [--pending <publish-npm.mjs --emit-plan 的输出>]
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { LAYER, RELEASE } from './lib/platform-package.mjs';
import { generate } from './generate-nocturne-artifacts.mjs';

const DIR = fileURLToPath(new URL(`../plugins/${LAYER.id}`, import.meta.url));

function verify(name, data, { bytes, sha256 }) {
  if (data.length !== bytes) throw new Error(`${name} 大小不符：预期 ${bytes} 字节，实际 ${data.length} 字节`);
  const actual = createHash('sha256').update(data).digest('hex');
  if (actual !== sha256) throw new Error(`${name} SHA-256 不符：预期 ${sha256}，实际 ${actual}`);
}

export async function stage({ dir = DIR, release = RELEASE, fetch = globalThis.fetch } = {}) {
  if (dir === DIR) generate();
  const response = await fetch(release.url);
  if (!response.ok) throw new Error(`下载 ${release.url} 失败：${response.status}`);
  const input = Buffer.from(await response.arrayBuffer());
  verify('Nocturne 归档', input, release);
  const members = execFileSync('tar', ['-tf', '-'], { input, encoding: 'utf8' }).trimEnd().split('\n');
  if (members.sort().join('\n') !== [...LAYER.assets].sort().join('\n')) throw new Error(`Nocturne 归档成员不符：${members.join('、')}`);

  const temp = mkdtempSync(join(dir, '.stage-'));
  try {
    // -p 保留归档权限，避免 umask 掩盖错误。全部核对后才移动原文件。
    execFileSync('tar', ['-xpf', '-', '-C', temp], { input });
    for (const name of LAYER.assets) {
      const path = join(temp, name), stat = lstatSync(path), expected = release.files[name];
      if (!stat.isFile()) throw new Error(`${name} 不是普通文件`);
      if ((stat.mode & 0o7777) !== Number.parseInt(expected.mode, 8)) throw new Error(`${name} 权限不符：预期 ${expected.mode}，实际 ${(stat.mode & 0o7777).toString(8)}`);
      verify(name, readFileSync(path), expected);
    }
    for (const name of LAYER.assets) renameSync(join(temp, name), join(dir, name));
    console.log(`${LAYER.id}：归档与 ${LAYER.assets.join('、')} 已核对并放入`);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { pending: { type: 'string' } } });
  if (values.pending === undefined || JSON.parse(values.pending).some(({ name }) => name === LAYER.name)) await stage();
  else console.log('没有待发的 Nocturne 子包，不下载');
}

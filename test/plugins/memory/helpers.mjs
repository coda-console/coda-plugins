import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeCount } from './fs-fixture.mjs';

export function temporary(t, beforeRemove) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-test-')));
  t.after(async () => {
    try { await beforeRemove?.(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  });
  return root;
}

export function childEnv(overrides = {}) {
  const { PATH, TMPDIR, TMP, TEMP, SystemRoot } = process.env;
  return { PATH, TMPDIR, TMP, TEMP, SystemRoot, ...overrides };
}

export const fileHash = path => createHash('sha256').update(readFileSync(path)).digest('hex');

// 比较目录项、链接目标、文件内容与写入计数，包括空目录和原样重写。
export function snapshot(root) {
  const entries = new Map();
  function visit(rel) {
    const path = join(root, rel);
    const info = lstatSync(path);
    if (info.isDirectory()) {
      entries.set(rel, ['目录', writeCount(path)]);
      for (const name of readdirSync(path).sort()) visit(join(rel, name));
    } else {
      entries.set(rel, info.isSymbolicLink()
        ? ['链接', readlinkSync(path), writeCount(path)] : ['文件', fileHash(path), writeCount(path)]);
    }
  }
  visit('.');
  return entries;
}

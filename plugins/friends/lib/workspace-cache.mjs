import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { LIMITS } from '../agent-workspace/directory-mirror.mjs';
import { DIGEST, UUID, snapshot } from './workspace-transfer.mjs';

const TTL = 6 * 60 * 60 * 1000;
const CAP = 256 * 1024 * 1024;

export class WorkspaceCache {
  constructor(state, now = Date.now) {
    this.path = join(state, 'workspace-relay-v1');
    this.now = now;
    this.nextSweep = 0;
  }
  maintain() {
    if (this.now() < this.nextSweep) return;
    this.nextSweep = this.now() + 5 * 60 * 1000;
    this.sweep();
  }
  file(grant, project) {
    if (!UUID.test(grant) || !DIGEST.test(project)) throw new Error('无效的目录镜像缓存范围');
    return join(this.path, grant, project);
  }
  get(grant, project) {
    const path = this.file(grant, project);
    try {
      const { size, mtimeMs } = statSync(path);
      if (this.now() - mtimeMs > TTL || size > CAP) throw new Error('旧缓存');
      const text = gunzipSync(readFileSync(path), { maxOutputLength: LIMITS.text }).toString('utf8');
      return { ...snapshot(text), text };
    } catch (error) {
      if (error.code !== 'ENOENT') rmSync(path, { force: true });
      return null;
    }
  }
  put(grant, project, text) {
    const path = this.file(grant, project), dir = join(this.path, grant), packed = gzipSync(text, { level: 1 });
    this.sweep(Math.max(0, packed.length - (statSync(path, { throwIfNoEntry: false })?.size ?? 0)), path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = join(dir, '.' + randomUUID());
    try {
      writeFileSync(temp, packed, { mode: 0o600, flag: 'wx' });
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
  }
  forget(grant) {
    if (!UUID.test(grant)) throw new Error('无效的好友授权号');
    rmSync(join(this.path, grant), { recursive: true, force: true });
  }
  sweep(reserve = 0, keep = '') {
    const entries = [];
    let total = reserve;
    if (!existsSync(this.path)) return;
    for (const grant of readdirSync(this.path, { withFileTypes: true })) {
      if (!grant.isDirectory() || !UUID.test(grant.name)) continue;
      for (const item of readdirSync(join(this.path, grant.name), { withFileTypes: true })) {
        if (!item.isFile()) continue;
        const path = join(this.path, grant.name, item.name), { size, mtimeMs } = statSync(path);
        if (path !== keep && (!DIGEST.test(item.name) || this.now() - mtimeMs > TTL)) {
          rmSync(path, { force: true });
          continue;
        }
        total += size;
        if (path !== keep) entries.push({ path, size, mtimeMs });
      }
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const entry of entries) {
      if (total <= CAP) break;
      rmSync(entry.path, { force: true });
      total -= entry.size;
    }
  }
}

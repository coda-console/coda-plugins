import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { initial, prune } from './monitor.mjs';

// One configured target, one bounded checkpoint. Minute history belongs to metrics, not this file.
export function journal(dir) {
  const file = join(dir, 'watch.json');
  return {
    async clear() {
      await Promise.all([file, file + '.tmp'].map(path => rm(path, { force: true })));
    },
    async load(target, now) {
      let contents;
      try { contents = await readFile(file, 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') return initial(target); throw error; }
      const data = JSON.parse(contents);
      if (data?.v !== 1 || !['minutes', 'probes', 'versions', 'incidents', 'notices'].every(k => Array.isArray(data[k])))
        throw new Error('后端巡检存档异常');
      if (data.target !== target) {
        await this.clear();
        return initial(target);
      }
      prune(data, now);
      return data;
    },
    async save(state) {
      await mkdir(dir, { recursive: true });
      await writeFile(file + '.tmp', JSON.stringify(state), { mode: 0o600 });
      await rename(file + '.tmp', file);
    }
  };
}

// 插件自有存储：草稿正文，放在插件状态目录的一个 JSON 文件里，原子写入（临时文件 + rename）。
// 读改写由调用方串行；文件坏了照实抛出，不当成空的，免得下一次写入把草稿盖掉。
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const FILE = 'environments.json';

export function openStore(dir) {
  const path = join(dir, FILE);
  let state = null;
  return {
    async read() {
      if (state) return state;
      try { state = JSON.parse(await readFile(path, 'utf8')); }
      catch (e) { if (e?.code !== 'ENOENT') throw e; state = { drafts: {} }; }
      return state;
    },
    async write() {
      await mkdir(dir, { recursive: true });
      const temporary = `${path}.${process.pid}.tmp`;
      await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
      await rename(temporary, path);
    },
  };
}

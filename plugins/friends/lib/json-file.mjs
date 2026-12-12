// 插件状态目录里的 JSON 文件：不存在或不是合法 JSON 读成 null；其他读取错误（EACCES、EISDIR、EIO……）原样抛出，
// 免得读不出来的文件被当成空表绕过策略、覆盖队列。写入原子（临时文件 + rename）。调用方自己保证同一文件的读改写不交叉。
// `strict`：只有不存在读成 null；文件在却不是 JSON 对象（截断、坏了、顶层是数组或 null）抛 corrupt，不当成空的，免得下一次写入把它盖掉。
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export async function readJson(dir, name, { strict = false } = {}) {
  let text;
  try { text = await readFile(join(dir, name), 'utf8'); } catch (e) {
    if (e?.code === 'ENOENT') return null;
    throw e;
  }
  let value;
  try { value = JSON.parse(text); } catch { if (!strict) return null; }
  if (strict && (value === null || typeof value !== 'object' || Array.isArray(value)))
    throw Object.assign(new Error(`${name} 坏了（不是 JSON 对象），已停止使用`), { code: 'corrupt', effects: 'none' });
  return value;
}

let counter = 0;
// `beforeWrite` 在动第一个字节之前调用（它抛错就不写），前面只隔着建目录这一步。
export async function writeJson(dir, name, value, beforeWrite) {
  await mkdir(dir, { recursive: true });
  beforeWrite?.();
  const target = join(dir, name), temporary = join(dir, `${name}.${process.pid}.${++counter}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, target);
  } catch (e) { await rm(temporary, { force: true }).catch(() => {}); throw e; }
}

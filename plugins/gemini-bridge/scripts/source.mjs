import { createHash, randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const revision = '5b7acfd1de44d0e9719c67a3b89f3835803f414a';
const digest = '53548b4dffbe3b37da5edc9d0270901c11f491e555baec1fd37451626ed40ae0';
const url = 'https://raw.githubusercontent.com/ChuTM/gemini-bridge/' + revision + '/server.js';
const path = root => join(root, 'gateway-' + revision + '.cjs');

function verified(bytes) {
  if (createHash('sha256').update(bytes).digest('hex') !== digest)
    throw new Error('Gemini 网页桥文件校验不符，去「设置 › 环境」展开「Gemini Bridge」重试');
  return bytes.toString('utf8');
}

// 每次启动都验证实际将运行的字节。缓存与清单版本绑定，不依赖当前 Git 分支。
export async function loadSource(root) {
  return verified(await readFile(path(root)));
}

export async function prepare(root, get = fetch) {
  try { await loadSource(root); return; }
  catch (e) { if (e.code && e.code !== 'ENOENT') throw e; }
  const response = await get(url, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error('下载 Gemini 网页桥失败 (HTTP ' + response.status + ')');
  const bytes = Buffer.from(await response.arrayBuffer());
  verified(bytes);
  const dest = path(root), tmp = dest + '.' + randomUUID();
  try {
    await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' });
    await rename(tmp, dest);
  } finally {
    await rm(tmp, { force: true });
  }
}

// 旧版插件的真实模块：从本仓历史里取出那一版的 lib/ 放进临时目录再载入，协议包用本仓装的。要完整的 git 历史（ci.yml 的 fetch-depth: 0）。
// 0.8.0 与 npm 上的包逐字节一致；0.9.0 没有发到 npm，取升版并入主线的那次提交；0.10.0、0.12.0 取主线上最后一次改它的提交。
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// OLD_VERSIONS 不认得引用、撤回、回应；BEFORE_TYPING 另有认得它们、没有「正在输入」的 0.10.0。
export const OLD_VERSIONS = { '0.8.0': '4d5c0103', '0.9.0': '01780e44' }, BEFORE_TYPING = { ...OLD_VERSIONS, '0.10.0': '075ec851' };
// 另有只拿来测群同步回退的 0.12.0。
const COMMITS = { ...BEFORE_TYPING, '0.12.0': '889f46cf' };
const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** 那一版的 `{ startGroupEngine, startService, createGroupStore }`；整个给测试宿主的 `node({ lib })`。 */
export async function oldModules(version) {
  const dir = mkdtempSync(join(tmpdir(), `friend-chat-${version}-`));
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  // 经文件交给 tar：直接喂标准输入时，tar 读到结尾标记就关，偶尔报 EPIPE。
  const packed = join(dir, 'lib.tar');
  execFileSync('git', ['archive', '-o', packed, COMMITS[version], 'plugins/friend-chat/lib'], { cwd: ROOT });
  execFileSync('tar', ['-xf', packed, '-C', dir]);
  symlinkSync(join(ROOT, 'node_modules'), join(dir, 'node_modules'));
  const load = name => import(pathToFileURL(join(dir, 'plugins/friend-chat/lib', name)).href);
  const [{ startGroupEngine }, { startService }, { createGroupStore }] = await Promise.all(['group-engine.mjs', 'service.mjs', 'group-store.mjs'].map(load));
  return { startGroupEngine, startService, createGroupStore };
}

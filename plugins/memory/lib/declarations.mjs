// 工作区里的记忆声明（<仓>/.coda/memory.json）：发现与解析，scripts/instructions.mjs 与 main.mjs 共用。
// 只读，零重依赖：只用 Node 内置模块与 definitions.mjs 的 isName，不加载引擎。
//
// Level 71 的三行契约（根与成员来自宿主：开场脚本读 CODA_WORKSPACE 与 CODA_WORKSPACE_MEMBERS，运行期读 coda/thread@1 的 workspace）：
//   缺工作区根                → 没有声明；
//   有根、没有 members        → 只读 <根>/.coda/memory.json；
//   有根、有合规的 members    → 只按成员顺序读 <根>/<成员>/.coda/memory.json，不递归、不把容器根当作额外的仓；
//                               members 不合规就报错停下（invalid），不回退去遍历目录。
// 每个声明文件：成员目录、.coda 与 memory.json 都不得是符号链接，真实路径落在根内；memory.json 是不超过 16 KiB 的普通文件，
// 内容恰为 {"name":"<规范名>"}。缺文件静默跳过；坏文件记一条诊断（相对路径与原因），绝不带出文件内容。
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { isName } from './definitions.mjs';

const DECLARATION_MAX = 16 * 1024;
const MOUNT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
const inside = (root, path) => {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
};
const validMembers = members => Array.isArray(members) && members.length > 0
  && members.every(mount => typeof mount === 'string' && MOUNT.test(mount)) && new Set(members).size === members.length;

const same = (a, b) => a.dev === b.dev && a.ino === b.ino;

// 一个必须是真实目录的条目：不存在为 false（静默跳过），是目录为它的 lstat，别的（符号链接、文件）给出原因。
async function directory(path) {
  try {
    const info = await lstat(path);
    return info.isDirectory() ? info : info.isSymbolicLink() ? '是符号链接' : '不是目录';
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    return `读不了（${error.code ?? '未知错误'}）`;
  }
}

// 读一个仓的声明：没有声明为 null，有就是 { name }，坏了是 { problem }。
async function readOne(root, mount) {
  const base = mount ? join(root, mount) : root, dirs = [...mount ? [[base, '成员目录']] : [], [join(base, '.coda'), '.coda']], seen = [];
  for (const [path, what] of dirs) {
    const state = await directory(path);
    if (state === false) return null;
    if (typeof state === 'string') return { problem: `${what}${state}` };
    seen.push(state);
  }
  const file = join(base, '.coda', 'memory.json');
  let handle;
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink()) return { problem: '是符号链接' };
    if (!info.isFile()) return { problem: '不是普通文件' };
    if (info.size > DECLARATION_MAX) return { problem: `超过 ${DECLARATION_MAX / 1024} KiB` };
    if (!inside(root, await realpath(file))) return { problem: '真实路径在工作区之外' };
    // 没有 openat2，就在打开前后夹逼：句柄须是打开前 lstat 的那个文件，打开后成员目录与 .coda 仍是打开前的那两个真目录、
    // 真实路径仍在根内、路径上仍是这个文件（防止核查后并发替换父目录或文件本身）。至多读入上限加一字节，读满即拒绝。
    handle = await open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const opened = await handle.stat(), replaced = { problem: '打开时已不是边界核查过的那个普通文件' };
    if (!opened.isFile() || !same(opened, info)) return replaced;
    for (const [i, [path]] of dirs.entries()) {
      const now = await lstat(path);
      if (!now.isDirectory() || !same(now, seen[i])) return replaced;
    }
    if (!inside(root, await realpath(file)) || !same(await lstat(file), opened)) return replaced;
    const bytes = Buffer.alloc(DECLARATION_MAX + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > DECLARATION_MAX) return { problem: `超过 ${DECLARATION_MAX / 1024} KiB` };
    let value;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))); } catch { return { problem: '不是合法的 UTF-8 JSON' }; }
    if (value === null || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).join() !== 'name') {
      return { problem: '格式应为 {"name":"<名字>"}' };
    }
    if (!isName(value.name)) return { problem: '名字须为 1–64 字节的小写 slug（如 company-knowledge）' };
    return { name: value.name };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error.code === 'ELOOP') return { problem: '是符号链接' };
    return { problem: `读不了（${error.code ?? '未知错误'}）` };
  } finally {
    await handle?.close();
  }
}

/**
 * 读出工作区声明的记忆本。
 * @param {unknown} root       工作区根：不是非空绝对路径就当作没有工作区
 * @param {unknown} [members]  成员挂载名的数组；undefined 表示单仓
 * @returns {Promise<{names: string[], problems: string[], invalid?: true}>}
 *   names     声明的规范名，去重后按名字排序；
 *   problems  每个坏声明一条「<相对路径>：<原因>」，不含文件内容；
 *   invalid   members 不合规：什么都没读，problems 里说明。
 */
export async function readDeclarations(root, members) {
  if (typeof root !== 'string' || !isAbsolute(root)) return { names: [], problems: [] };
  if (members !== undefined && !validMembers(members)) {
    return { names: [], problems: ['工作区的成员清单不是由单级挂载名组成、互不重复的非空数组'], invalid: true };
  }
  let real;
  try { real = await realpath(root); } catch (error) { return { names: [], problems: [`工作区根读不了（${error.code ?? '未知错误'}）`] }; }
  const names = new Set(), problems = [];
  for (const mount of members ?? ['']) {
    const found = await readOne(real, mount);
    if (found?.name) names.add(found.name);
    else if (found) problems.push(`${mount ? `${mount}/` : ''}.coda/memory.json：${found.problem}`);
  }
  return { names: [...names].sort(), problems };
}

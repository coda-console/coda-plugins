// 按记忆本串行：进程内严格 FIFO 的 Promise 队列，加进程间的目录锁。
// 同一台机器上的多个会话、多个插件进程因此不会同时改同一本记忆的文件：日志的编号在锁内分配，不撞号、不错位。
// 锁目录在插件状态目录里（<stateDir>/locks/<名字>/.lock），与记忆目录（<stateDir>/memories/<名字>/）分开：
// 取锁不会提前建出记忆目录，认领旧库时可以把暂存目录整个改名发布过去。这个文件只碰锁目录。
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fail, isName } from './definitions.mjs';

// 0.5 及更早的项目 ID 编成的单层目录名（只给认领旧库找源目录用）：字母、数字、下划线、连字符原样保留，其余字符转 %XX
// （%XX 的 % 不在保留集里，所以不会撞名）；「.」也被转码，路径穿越进不来。
export function safeProjectId(projectId) {
  if (typeof projectId !== 'string' || !projectId) throw new Error(`projectId 必须是非空字符串：${JSON.stringify(projectId)}`);
  const safe = [...Buffer.from(projectId, 'utf8')].map(byte => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9_-]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }).join('');
  if (safe.length > 200) throw new Error(`projectId 太长：${projectId.length} 个字符`);
  return safe;
}

const checked = name => {
  if (!isName(name)) throw fail('invalid_argument', `记忆本的名字须为 1–64 字节的小写 slug（如 company-knowledge），不是 ${JSON.stringify(name)}`);
  return name;
};
// 记忆本相对状态目录的写法（供 openStore 用）、锁所在的目录，以及旧版项目记忆的位置（认领用）。
export const memoryRel = name => `memories/${checked(name)}`;
export const lockDir = (stateDir, name) => join(stateDir, 'locks', checked(name));
export const legacyRel = projectId => `projects/${safeProjectId(projectId)}/memory`;

const alive = pid => {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
};
async function readOwner(lockDir) {
  try { return JSON.parse(await readFile(join(lockDir, 'owner.json'), 'utf8')); } catch { return null; }
}

// 只在持有者进程确已退出（ESRCH）时才算过期：持有者还活着就一直等，绝不中途抢锁。
// 没有可用 pid 的锁（持有者刚 mkdir 还没写完，或 owner.json 坏了）才按目录的年龄判断。
async function isStale(lockDir, staleMs) {
  const owner = await readOwner(lockDir);
  if (Number.isInteger(owner?.pid) && owner.pid > 0) return !alive(owner.pid);
  const info = await stat(lockDir).catch(() => null);
  return !!info && Date.now() - info.mtimeMs > staleMs;
}

// 把过期的锁挪走再删。挪走之后核对挪走的确是刚判过期的那一把：别的等待者可能已经清掉它并建了新锁，
// 这时把新锁放回去，不能误删。
async function reap(lockDir, staleMs) {
  const before = await readOwner(lockDir);
  if (!await isStale(lockDir, staleMs)) return;
  const moved = `${lockDir}.stale-${randomBytes(4).toString('hex')}`;
  try { await rename(lockDir, moved); } catch { return; }
  const owner = await readOwner(moved);
  if (owner?.token === before?.token) { await rm(moved, { recursive: true, force: true }); return; }
  await rename(moved, lockDir).catch(() => rm(moved, { recursive: true, force: true }));
}

async function acquire(dir, { staleMs, timeoutMs }) {
  const lockDir = join(dir, '.lock'), token = randomBytes(8).toString('hex'), deadline = Date.now() + timeoutMs;
  await mkdir(dir, { recursive: true });
  for (let wait = 20; ; wait = Math.min(wait * 1.5, 250)) {
    try {
      await mkdir(lockDir);
      await writeFile(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }));
      return { lockDir, token };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    await reap(lockDir, staleMs);
    if (Date.now() > deadline) throw fail('lock_timeout', `等待记忆本的锁超时：${lockDir}`);
    await delay(wait);
  }
}

// 锁已被别人当过期清掉并重建时，不删别人的。
async function release({ lockDir, token }) {
  if ((await readOwner(lockDir))?.token === token) await rm(lockDir, { recursive: true, force: true });
}

const tails = new Map();

/**
 * 锁凭证：证明调用方此刻持有这本记忆的锁。held 只读，持锁期间为 true，回调结束（成功或抛错）后、目录锁释放之前变成 false。
 * 存储层的写函数第一行断言 lock?.held（不变式 I7），所以写路径只能从 withBookLock 的回调里走。
 * 凭证只在回调运行期间有效：不要存起来留到回调之后用，也不要自己造一个。
 * @typedef {{readonly held: boolean}} BookLock
 */

/**
 * 同一本记忆的 fn 一个接一个跑（FIFO，成功或抛错都放行下一个），并持有跨进程的目录锁；fn 收到锁凭证。
 * 返回 fn 的结果；fn 抛什么这里就抛什么。等锁超过 timeoutMs 抛 lock_timeout（fn 没有运行）。名字不合规抛 invalid_argument。
 * @template R
 * @param {string} stateDir  插件状态目录
 * @param {string} name      记忆本的规范名
 * @param {(lock: BookLock) => R | Promise<R>} fn
 * @param {{staleMs?: number, timeoutMs?: number}} [options]  staleMs：没有可用 pid 的锁多久算过期；timeoutMs：最多等多久
 * @returns {Promise<R>}
 */
export async function withBookLock(stateDir, name, fn, { staleMs = 10_000, timeoutMs = 10 * 60_000 } = {}) {
  const dir = lockDir(stateDir, name), key = resolve(dir);
  const run = (tails.get(key) ?? Promise.resolve()).then(async () => {
    const owned = await acquire(dir, { staleMs, timeoutMs });
    let held = true;
    const lock = Object.freeze({ get held() { return held; } });
    // 先作废凭证再放锁：任何时刻都不存在「锁已放开而凭证仍有效」。
    try { return await fn(lock); } finally { held = false; await release(owned); }
  });
  const tail = run.catch(() => {});
  tails.set(key, tail);
  tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
  return run;
}

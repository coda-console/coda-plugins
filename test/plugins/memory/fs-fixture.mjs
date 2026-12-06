import fs, { constants } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { isAbsolute, relative, sep } from 'node:path';

// 拦截目标操作，其他测试路径与未命中的调用仍经过原文件系统。
export function interceptFs(t, method, matches, intercept) {
  const original = fsp[method];
  const mock = t.mock.method(fsp, method, (...args) =>
    matches(...args) ? intercept(original, ...args) : original(...args));
  syncBuiltinESMExports();
  return () => { mock.mock.restore(); syncBuiltinESMExports(); };
}

const fixtureWrites = new WeakSet(), watchedRoots = new Map();
const inside = (root, path) => {
  if (typeof path !== 'string') return false;
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};

export const isWriteOpen = flags => typeof flags === 'string' ? /[wa+]/.test(flags)
  : Boolean(flags & (constants.O_WRONLY | constants.O_RDWR | constants.O_TRUNC));

export const writeCount = path => {
  for (const [root, counts] of watchedRoots) {
    if (inside(root, path)) return counts.get(path) ?? 0;
  }
  return 0;
};

// 记录真正触及数据的操作。快照可据此识别即使文件系统时间戳不变的原样重写。
export function trackWrites(t, root) {
  const counts = new Map();
  watchedRoots.set(root, counts);
  t.after(() => { watchedRoots.delete(root); });
  if (fixtureWrites.has(t)) return;
  const interested = path => [...watchedRoots.keys()].some(base => inside(base, path));
  const record = path => {
    for (const [base, changes] of watchedRoots) {
      if (inside(base, path)) changes.set(path, (changes.get(path) ?? 0) + 1);
    }
  };
  const operations = {
    writeFile: [0], appendFile: [0], truncate: [0], copyFile: [1],
    rename: [0, 1], rm: [0], rmdir: [0], unlink: [0],
  };
  const restore = [];
  for (const [method, paths] of Object.entries(operations)) {
    restore.push(interceptFs(t, method, (...args) => paths.some(i => interested(args[i])), async (run, ...args) => {
      const result = await run(...args);
      for (const i of paths) record(args[i]);
      return result;
    }));
    const sync = `${method}Sync`, runSync = fs[sync];
    const mock = t.mock.method(fs, sync, (...args) => {
      const result = runSync(...args);
      for (const i of paths) record(args[i]);
      return result;
    });
    restore.push(() => mock.mock.restore());
  }
  syncBuiltinESMExports();
  restore.push(interceptFs(t, 'open', interested, async (open, path, flags, ...args) => {
    const handle = await open(path, flags, ...args);
    if (!isWriteOpen(flags)) return handle;
    if (typeof flags === 'string' ? flags.startsWith('w') : flags & constants.O_TRUNC) record(path);
    for (const method of ['write', 'writeFile', 'appendFile', 'truncate', 'writev']) {
      const original = handle[method].bind(handle);
      handle[method] = async (...input) => {
        const result = await original(...input);
        record(path);
        return result;
      };
    }
    return handle;
  }));
  fixtureWrites.add(t);
  t.after(() => {
    for (const reset of restore.reverse()) reset();
    syncBuiltinESMExports();
    fixtureWrites.delete(t);
  });
}

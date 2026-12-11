// lib/queue.mjs：按记忆本 FIFO 的队列、进程间的目录锁，以及交给回调的锁凭证（不变式 I7 的来源）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import timers from 'node:timers/promises';
import { legacyRel, lockDir as bookLockDir, memoryRel, safeProjectId, withBookLock } from '../../../plugins/memory/lib/queue.mjs';

import { interceptFs } from './fs-fixture.mjs';
import { temporary } from './helpers.mjs';
import { withChildren } from './process-fixture.mjs';

const CHILD = fileURLToPath(new URL('./queue-child.mjs', import.meta.url));
test('记忆本按规范名放在 memories/ 与 locks/ 下；旧版项目目录沿用 safeProjectId，路径穿越进不来', () => {
  assert.equal(memoryRel('company-knowledge'), 'memories/company-knowledge');
  assert.equal(bookLockDir('/s', 'company-knowledge'), join('/s', 'locks', 'company-knowledge'));
  for (const bad of ['', 'A', 'a_b', 'a--b', '-a', 'a-', '../a', 'a/b', 'con', 'nul', 'com1', 'lpt9', 'a'.repeat(65), undefined]) {
    assert.throws(() => memoryRel(bad), { code: 'invalid_argument' }, JSON.stringify(bad));
    assert.throws(() => bookLockDir('/s', bad), { code: 'invalid_argument' });
  }
  assert.equal(memoryRel('a'.repeat(64)), `memories/${'a'.repeat(64)}`);
  assert.equal(memoryRel('com0'), 'memories/com0');
  assert.equal(safeProjectId('proj_1-a'), 'proj_1-a');
  assert.equal(safeProjectId('../a'), '%2E%2E%2Fa');
  assert.notEqual(safeProjectId('a/b'), safeProjectId('a%2Fb'));
  assert.equal(legacyRel('../a'), 'projects/%2E%2E%2Fa/memory');
  assert.throws(() => safeProjectId(''), /projectId/);
  assert.throws(() => safeProjectId('a'.repeat(201)), /太长/);
});

test('回调收到锁凭证：持锁期间 held 为 true，回调结束后为 false，凭证只读', async t => {
  const stateDir = temporary(t), lockDir = join(bookLockDir(stateDir, 'p'), '.lock');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const result = withBookLock(stateDir, 'p', async lock => {
    entered.resolve(lock);
    await release.promise;
    assert.equal(lock.held, true);
    return 'done';
  });
  const kept = await entered.promise;
  try {
    assert.equal(kept.held, true);
    assert.equal(existsSync(lockDir), true);
  } finally { release.resolve(); }
  assert.equal(await result, 'done');
  assert.equal(kept.held, false);
  assert.equal(existsSync(lockDir), false);
  // 凭证不能被改回去：过期的凭证再也通不过写函数的断言。
  assert.throws(() => { kept.held = true; }, TypeError);
  assert.equal(kept.held, false);
});

test('回调抛错时凭证同样作废，每次调用拿到的是新的凭证', async t => {
  const stateDir = temporary(t), seen = [];
  await assert.rejects(withBookLock(stateDir, 'p', async lock => { seen.push(lock); throw new Error('坏了'); }), /坏了/);
  await withBookLock(stateDir, 'p', lock => { seen.push(lock); assert.equal(seen[0].held, false); assert.equal(lock.held, true); });
  assert.notEqual(seen[0], seen[1]);
  assert.deepEqual(seen.map(lock => lock.held), [false, false]);
});

function lockClock(t, lock) {
  const at = 1_000;
  let now = at;
  const clock = t.mock.method(Date, 'now', () => now);
  const restoreStat = interceptFs(t, 'stat', path => path === lock, async (stat, ...args) => {
    await stat(...args);
    return { mtimeMs: at };
  });
  return {
    advance: delta => { now += delta; },
    restore() { restoreStat(); clock.mock.restore(); },
  };
}

// 让代码自然走到一次退避边界，再推进注入的时钟。
async function expectLockTimeout(t, stateDir, lock, options) {
  const retry = Promise.withResolvers(), proceed = Promise.withResolvers();
  const clock = lockClock(t, lock);
  const delay = t.mock.method(timers, 'setTimeout', () => {
    retry.resolve();
    t.signal.throwIfAborted();
    return proceed.promise;
  });
  syncBuiltinESMExports();
  let ran = false;
  const result = assert.rejects(withBookLock(stateDir, 'p', () => { ran = true; }, options), { code: 'lock_timeout' });
  try {
    await Promise.race([retry.promise, result.then(() => assert.fail('未经过预期的退避边界'))]);
    assert.equal(existsSync(lock), true);
    assert.equal(ran, false);
    clock.advance(options.timeoutMs + 1);
    proceed.resolve();
    await result;
    assert.equal(ran, false);
  } finally {
    proceed.resolve();
    await result.catch(() => {});
    delay.mock.restore();
    clock.restore();
  }
}

test('等锁超时的调用没有运行回调，也就拿不到凭证', { timeout: 15_000 }, async t => {
  const stateDir = temporary(t);
  const lock = plant(stateDir, { pid: process.pid, createdAt: 0 });
  await expectLockTimeout(t, stateDir, lock, { timeoutMs: 20 });
});

test('withBookLock 同一本严格 FIFO 且不重叠，出错也放行下一项', { timeout: 15_000 }, async t => {
  const stateDir = temporary(t), events = [];
  const lock = join(bookLockDir(stateDir, 'p'), '.lock');
  const failed = Promise.withResolvers();
  let attempts = 0, released = 0;
  const restore = interceptFs(t, 'mkdir', path => path === lock, (mkdir, ...args) => {
    if (attempts++ !== released) {
      const error = new Error('队首仍持锁时，后续同进程请求已尝试文件锁');
      failed.resolve(error);
      throw error;
    }
    return mkdir(...args);
  });
  const gates = ['a', 'b', 'c', 'd'].map(name => ({
    name, entered: Promise.withResolvers(), release: Promise.withResolvers(),
  }));
  const results = Promise.allSettled(gates.map(({ name, entered, release }) => withBookLock(stateDir, 'p', async () => {
    events.push(`start ${name}`);
    entered.resolve();
    await release.promise;
    events.push(`end ${name}`);
    if (name === 'b') throw new Error(name);
    return name;
  })));
  let settled;
  try {
    for (const { entered, release } of gates) {
      const error = await Promise.race([entered.promise, failed.promise]);
      if (error) throw error;
      released++;
      release.resolve();
    }
  } finally {
    for (const { release } of gates) release.resolve();
    settled = await results;
    restore();
  }
  assert.equal(attempts, gates.length);
  assert.deepEqual(settled.map(r => r.value ?? r.reason.message), ['a', 'b', 'c', 'd']);
  assert.deepEqual(events, ['start a', 'end a', 'start b', 'end b', 'start c', 'end c', 'start d', 'end d']);
  assert.equal(settled[1].status, 'rejected');
  assert.equal(existsSync(join(bookLockDir(stateDir, 'p'), '.lock')), false);
});

// 不同项目并行：两边都进了临界区才一起放行；若被串行化，永远凑不齐，测试超时失败。
test('withBookLock 不同的本互不等待', { timeout: 5000 }, async t => {
  const stateDir = temporary(t);
  let entered = 0, release;
  const both = new Promise(resolve => { release = resolve; });
  await Promise.all(['x', 'y'].map(id => withBookLock(stateDir, id, async () => {
    if (++entered === 2) release();
    await both;
  })));
  assert.equal(entered, 2);
});

test('withBookLock 跨进程互斥：几个进程的临界区一个接一个', { timeout: 15_000 }, async t => {
  const lines = await withChildren(t, async (start, stateDir) => {
    const log = join(stateDir, 'log.txt');
    const holder = start(CHILD, [stateDir, 'p', log]);
    await holder.receive('entered');
    const contenders = Array.from({ length: 3 }, () => start(CHILD, [stateDir, 'p', log]));
    const blocked = await Promise.all(contenders.map(child => child.receive('blocked')));
    assert.deepEqual(blocked.map(message => message.owner), contenders.map(() => holder.pid));
    assert.equal(readFileSync(log, 'utf8'), `enter ${holder.pid}
`);
    await holder.send('release');
    assert.deepEqual(await holder.closed, { code: 0, signal: null });
    for (const child of contenders) {
      await child.send('retry');
      await child.receive('entered');
      await child.send('release');
      assert.deepEqual(await child.closed, { code: 0, signal: null });
    }
    return readFileSync(log, 'utf8').trim().split('\n');
  });
  assert.equal(lines.length, 8);
  for (let i = 0; i < lines.length; i += 2) {
    const [enter, pid] = lines[i].split(' ');
    assert.deepEqual([enter, lines[i + 1]], ['enter', `exit ${pid}`]);
  }
});

test('争用中途失败先回收全部子进程，再交给夹具删除目录', { timeout: 15_000 }, async t => {
  let root, holder, contender;
  const expected = new Error('测试主动中断');
  await assert.rejects(withChildren(t, async (start, stateDir) => {
    root = stateDir;
    const log = join(root, 'log.txt');
    holder = start(CHILD, [root, 'p', log]);
    await holder.receive('entered');
    contender = start(CHILD, [root, 'p', log]);
    const blocked = await contender.receive('blocked');
    assert.equal(blocked.owner, holder.pid);
    throw expected;
  }), error => error === expected);
  assert.deepEqual(await holder.closed, { code: null, signal: 'SIGKILL' });
  assert.deepEqual(await contender.closed, { code: null, signal: 'SIGKILL' });
  assert.equal(existsSync(root), true);
});

const plant = (stateDir, owner) => {
  const lock = join(bookLockDir(stateDir, 'p'), '.lock');
  mkdirSync(lock, { recursive: true });
  if (owner) writeFileSync(join(lock, 'owner.json'), JSON.stringify({ token: 'old', ...owner }));
  return lock;
};

test('withBookLock 清理持有者已退出的锁，以及没有有效 pid 且过期的锁', { timeout: 15_000 }, async t => {
  const stateDir = temporary(t), gone = 43210, kill = process.kill;
  const delay = t.mock.method(timers, 'setTimeout', async () => {
    assert.equal(existsSync(lock), false, '重试前应已回收旧锁');
  });
  syncBuiltinESMExports();
  t.after(() => { delay.mock.restore(); syncBuiltinESMExports(); });
  const liveness = t.mock.method(process, 'kill', (pid, signal) => {
    if (pid === gone && signal === 0) throw Object.assign(new Error('进程已退出'), { code: 'ESRCH' });
    return kill(pid, signal);
  });
  const lock = plant(stateDir, { pid: gone, createdAt: 0 });
  try { assert.equal(await withBookLock(stateDir, 'p', () => 'dead'), 'dead'); }
  finally { liveness.mock.restore(); }

  // 没有有效 PID 时只按目录年龄判断。临界点前后读到的是同一把锁。
  plant(stateDir, { pid: 'x' });
  await expectLockTimeout(t, stateDir, lock, { timeoutMs: 20, staleMs: 40 });
  const clock = lockClock(t, lock);
  clock.advance(41);
  try {
    assert.equal(await withBookLock(stateDir, 'p', () => 'stale', { staleMs: 40 }), 'stale');
    plant(stateDir);
    assert.equal(await withBookLock(stateDir, 'p', () => 'ownerless', { staleMs: 40 }), 'ownerless');
    assert.equal(existsSync(lock), false);
  } finally {
    clock.restore();
  }
});

test('withBookLock 不按超时回收仍活着的持有者，等不到就超时', { timeout: 15_000 }, async t => {
  const stateDir = temporary(t), lock = plant(stateDir, { pid: process.pid, createdAt: 0 });
  await expectLockTimeout(t, stateDir, lock, { timeoutMs: 20, staleMs: 1 });
  assert.equal(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).token, 'old');
});

test('withBookLock 的锁被当过期清掉后，释放时不删别人新建的锁', async t => {
  const stateDir = temporary(t), lock = join(bookLockDir(stateDir, 'p'), '.lock');
  await withBookLock(stateDir, 'p', async () => {
    rmSync(lock, { recursive: true });
    plant(stateDir, { pid: process.pid, createdAt: 0, token: 'someone-else' });
  });
  assert.equal(JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8')).token, 'someone-else');
});

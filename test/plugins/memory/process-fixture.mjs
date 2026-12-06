import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import timers from 'node:timers/promises';
import { childEnv, temporary } from './helpers.mjs';

export async function withChildren(t, run) {
  const children = [];
  const start = (file, args) => {
    const child = fork(file, args, { env: childEnv(), execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const messages = [];
    let waiting, failure;
    child.on('message', message => {
      if (!waiting) messages.push(message);
      else {
        const listener = waiting;
        waiting = undefined;
        listener.resolve(message);
      }
    });
    child.on('error', error => { failure = error; });
    const closed = new Promise(resolve => child.once('close', (code, signal) => {
      failure ??= new Error(`子进程 ${child.pid ?? file} 已结束（${signal ?? code}）`);
      waiting?.reject(failure);
      resolve({ code, signal });
    }));
    const receive = async type => {
      if (!messages.length && failure) throw failure;
      assert.ok(!waiting, '同一子进程已有等待中的消息');
      let next = messages.shift();
      if (!next) {
        waiting = Promise.withResolvers();
        next = await waiting.promise;
      }
      assert.equal(next.type, type, `子进程 ${child.pid} 的消息顺序不符`);
      return next;
    };
    const send = type => new Promise((resolve, reject) => {
      child.send({ type }, error => error ? reject(error) : resolve());
    });
    children.push({ child, closed });
    return { pid: child.pid, receive, send, closed };
  };

  const stop = () => {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  };
  const cleanup = async () => {
    stop();
    await Promise.all(children.map(({ closed }) => closed));
  };
  const root = temporary(t, cleanup);
  t.signal.addEventListener('abort', stop, { once: true });
  try {
    const result = await run(start, root, cleanup);
    for (const { closed } of children) assert.deepEqual(await closed, { code: 0, signal: null });
    return result;
  } finally {
    await cleanup();
    t.signal.removeEventListener('abort', stop);
  }
}

export async function askParent(type, reply, fields = {}) {
  const answer = once(process, 'message');
  process.send({ type, ...fields });
  const [message] = await answer;
  assert.equal(message.type, reply);
}

// 只替换测试子进程里的退避等待。实际 mkdir 失败、持有者检查及下一次获取仍由锁实现处理。
export async function withLockRetrySignal(lock, run) {
  const delay = timers.setTimeout;
  timers.setTimeout = async () => {
    const { pid } = JSON.parse(readFileSync(join(lock, 'owner.json'), 'utf8'));
    await askParent('blocked', 'retry', { owner: pid });
  };
  syncBuiltinESMExports();
  try { return await run(); }
  finally {
    timers.setTimeout = delay;
    syncBuiltinESMExports();
  }
}

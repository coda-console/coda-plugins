import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

const GRACE = 200;
const MAX_BYTES = 1024 * 1024;

function signalGroup(pid, signal) {
  if (!pid) return false;
  try { process.kill(-pid, signal); return true; }
  catch (error) {
    // Darwin can return EPERM for a group whose leader has just exited.
    if (error.code === 'ESRCH' || error.code === 'EPERM') return false;
    throw error;
  }
}

// The group belongs to the check even after its leader has exited.
export class Processes {
  #groups = new Map();
  #closed = false;

  spawn(file, args, options) {
    if (this.#closed) throw new Error('检查已停止');
    const child = spawn(file, args, { ...options, detached: true });
    if (child.pid) this.#groups.set(child, null);
    return child;
  }

  async stop(child) {
    if (!this.#groups.has(child)) return;
    if (!this.#groups.get(child)) {
      const stopped = (async () => {
        if (signalGroup(child.pid, 'SIGTERM')) {
          for (let elapsed = 0; elapsed < GRACE && signalGroup(child.pid, 0); elapsed += 20) await delay(20);
          signalGroup(child.pid, 'SIGKILL');
        }
      })();
      this.#groups.set(child, stopped);
    }
    await this.#groups.get(child);
    this.#groups.delete(child);
  }

  async close() {
    this.#closed = true;
    await Promise.all([...this.#groups.keys()].map(child => this.stop(child)));
  }

  kill() {
    for (const child of this.#groups.keys()) signalGroup(child.pid, 'SIGKILL');
  }
}

export async function capture(processes, file, args, { input = '', timeoutMs, cwd, env }) {
  const child = processes.spawn(file, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [], err = [];
  let bytes = 0, problem, drain;
  function closePipes() {
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  }
  function stop(reason) {
    if (problem) return;
    problem = reason;
    void processes.stop(child).catch(() => {}).then(closePipes);
  }
  const timer = setTimeout(() => stop('超时'), timeoutMs);
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  for (const [stream, chunks] of [[child.stdout, out], [child.stderr, err]]) {
    stream.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_BYTES) stop('输出超过 1 MiB');
      else chunks.push(chunk);
    });
  }
  child.on('exit', () => {
    clearTimeout(timer);
    drain = setTimeout(closePipes, 1000);
    void processes.stop(child).catch(() => {});
  });
  child.on('error', error => { problem ??= `没有启动：${error.message}`; });
  try {
    const code = await new Promise(resolve => child.once('close', resolve));
    return { code, problem, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() };
  } finally {
    clearTimeout(timer);
    clearTimeout(drain);
    await processes.stop(child);
  }
}

export const lastLine = text => text.trim().split('\n').at(-1).slice(0, 300);

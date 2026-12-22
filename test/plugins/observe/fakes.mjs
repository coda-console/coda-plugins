// observe 测试共用：假时钟、假的 coda.spawn（起一个只做 Basic Auth 的假 VM HTTP 服务）与临时状态目录。
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ENGINE_VERSION } from '../../../plugins/observe/lib/engine.mjs';

// 只在测试里读：真实引擎测试可用它指定二进制。插件本身不读这个环境变量。
export const envBinary = process.env.CODA_OBSERVE_VM_BINARY;

export function stateDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'observe-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// 假的宿主句柄：起进程走 fake（fakeSpawn），协议的处理者记在 handlers 里。
export const fakeCoda = (dir, fake, handlers = new Map()) => ({
  plugin: { state: dir }, spawn: fake.spawn, handlers,
  settings: { get: async () => ({}), onChange: () => ({ dispose() {} }) },
  handle: (kind, operation, fn) => { handlers.set(`${kind} ${operation}`, fn); return { dispose: () => handlers.delete(`${kind} ${operation}`) }; },
  put: async () => ({ owner: 'machine-a', id: 'r1' }), delete: async () => {},
  error: (code, message, extra) => Object.assign(new Error(message), { code, ...extra }),
  views: { register: () => ({ dispose() {} }) },
});

// 定时器只在 advance 时触发，按到期先后。
export function fakeClock(start = 1_000_000) {
  let now = start, seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) { timers.set(++seq, { at: now + ms, fn }); return seq; },
    clearTimeout(id) { timers.delete(id); },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    pending: () => timers.size,
  };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 5));

// 等 cond 成立：每轮让真实 IO 走一步，再把假时钟拨 step 毫秒。
export async function until(cond, clock, step = 0, rounds = 400) {
  for (let i = 0; i < rounds; i++) {
    if (cond()) return;
    await tick();
    if (step) clock.advance(step);
  }
  throw new Error('等待超时');
}

// 假 VM：按参数在 -httpListenAddr 上监听，从 -httpAuth.password 的 file:// 路径读密码。
// mode（之后起的进程用 fake.mode）：ok 照鉴权回答；open 不鉴权（模拟鉴权还没生效）；hang 不回答。端口被占时同 VM 打一行 FATAL 后退出码 1。
// `-version` 同 VM 打一行带 version 的构建串后退出码 0，记在 versions 里，不算进 children；versionHangs 时一直不结束，直到被 kill，
// versionIgnoresKill 时被 kill 也不结束（退出通知始终不来）。versionHangs 给数字就只有前几次不结束；versionGate 是起探测进程之前要等的 Promise。
export function fakeSpawn({ mode = 'ok', crash = false, version = ENGINE_VERSION, versionHangs = false, versionIgnoresKill = false, versionGate = null } = {}) {
  const children = [], versions = [];
  const fake = { spawn, children, versions, mode, versionKills: [], probesLeft: 0 };
  return fake;
  async function spawn(program, args, options) {
    if (args[0] === '-version') {
      versions.push(program);
      const hangs = versionHangs === true || versions.length <= versionHangs;
      await versionGate;
      const stdout = new PassThrough(), stderr = new PassThrough(), kills = [];
      let end;
      const exited = new Promise(resolve => { end = result => { stdout.end(); stderr.end(); resolve(result); }; });
      fake.probesLeft++;
      exited.then(() => { fake.probesLeft--; });
      if (!hangs) {
        stdout.write(`victoria-metrics-20261204-140338-tags-v${version}-0-g6d5ff24883\n`);
        end({ code: 0, signal: null });
      }
      fake.versionKills = kills;
      return { pid: 3000 + versions.length, stdin: new PassThrough(), stdout, stderr, exited,
        kill(signal = 'SIGTERM') { kills.push(signal); if (!versionIgnoresKill) end({ code: null, signal }); } };
    }
    const flag = name => args.find(arg => arg.startsWith(`-${name}=`))?.slice(name.length + 2);
    const port = Number(flag('httpListenAddr').split(':')[1]);
    const password = readFileSync(new URL(flag('httpAuth.password')), 'utf8');
    const stdout = new PassThrough(), stderr = new PassThrough(), stdin = new PassThrough();
    let resolveExit, rejectExit;
    const child = {
      pid: 4000 + children.length, program, args, options, port, password, stdin, stdout, stderr, mode: fake.mode, kills: [], ignoreKill: false,
      exited: new Promise((resolve, reject) => { resolveExit = resolve; rejectExit = reject; }),
      exit(code, signal = null) {
        if (child.done) return;
        child.done = true;
        server.close();
        server.closeAllConnections();
        stdout.end();
        stderr.end();
        resolveExit({ code, signal });
      },
      kill(signal = 'SIGTERM') {
        child.kills.push(signal);
        if (!child.ignoreKill) signal === 'SIGTERM' ? child.exit(0) : child.exit(null, signal);
      },
      // 同宿主停用前中断进程通道：两路输出结束，exited 以 interrupted 失败，进程本身由宿主另行收掉。
      interrupt() {
        child.done = true;
        server.close();
        server.closeAllConnections();
        stdout.end();
        stderr.end();
        rejectExit(Object.assign(new Error('进程通道已中断'), { code: 'interrupted' }));
      },
    };
    children.push(child);
    const expected = 'Basic ' + Buffer.from('observe:' + password).toString('base64');
    const server = createServer((req, res) => {
      if (child.mode === 'hang') return;
      if (child.mode !== 'open' && req.headers.authorization !== expected) { res.writeHead(401); return res.end(); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"status":"success"}');
    });
    stderr.write('info\tstarting victoria-metrics\n');
    await new Promise(resolve => {
      server.once('error', () => {
        stderr.write(`fatal\tcannot start http server at http://127.0.0.1:${port}/: listen tcp4 127.0.0.1:${port}: bind: address already in use\n`);
        child.exit(1);
        resolve();
      });
      server.listen(port, '127.0.0.1', resolve);
    });
    if (crash && !child.done) child.exit(1);
    return child;
  }
}

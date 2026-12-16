// A lent session let go while idle is saved to disk by its Layer (agent-layer README, 存盘与跨进程恢复) instead of its agy being
// ended, and the next connection's Layer continues it from that snapshot (`-restore`): agy goes on in the same process state,
// with no cold start (and so no "server restart" notice of its own). Everything of it is under the lent session's private
// directory (`snapshots/`, 0700): the launcher key (`key`, 0600, 32 random bytes, made anew for each cold start), Layer's
// generation record (`generation`), at most one snapshot and `saved.json`, what the next start needs to restore it (the Layer
// session it belongs to, its generation, agy's answer to the first initialize, which the adapter gives in its place, and the SHA-256
// of the Layer artifact that dumped it: only the same artifact restores it).
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { privateDirectory } from './sealed-runtime.mjs';

export const KEY = 'key', GENERATION = 'generation';
const SAVED = 'saved.json';
// The session is saved while the connection rests, not as it goes: Core lets a lent connection go once the session has rested
// 5 s (backend service.mjs restDeadline), and its session host then gives the adapter's process group 800 ms from SIGTERM to
// SIGKILL (session-host.mjs, TERM_GRACE; an agent cannot ask for more), less than a dump of agy takes. After PARK_MS with no
// message either way and nothing unanswered (friend-runtime.mjs openRun), the Layer is saved, within CONTROL_MS from connecting
// to its control socket to the last answer (a resume after a refusal included): by 4.5 s, before Core lets go. The guest is
// given PAUSE_MS to reach a safe point (an idle agy reaches one at once). The 4.5 s are split by what was measured (README「空闲
// 存盘与恢复」): agy's last message after a turn's answer came at most 0.8 s after it, so 1 s at rest is rest; the dump is nearly all
// of a save (about 1.3 s at 150 MB on a quiet machine) and took up to 3.2 s, once 4 s, under heavy disk and CPU load.
export const PARK_MS = 1000;
const PAUSE_MS = 1000;
export const CONTROL_MS = 3500;
const RESTORE_MS = 120_000;

export const snapshotStore = directory => join(directory, 'snapshots');

// What `saved.json` says, null if there is none; one unreadable or not of this form is thrown.
export async function savedSession(store) {
  let saved;
  try { saved = JSON.parse(await readFile(join(store, SAVED), 'utf8')); } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (!(error instanceof SyntaxError)) throw error;
  }
  const named = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name);
  if (named(saved?.session) && named(saved.snapshot) && Number.isSafeInteger(saved.generation) && saved.initialize) return saved;
  throw new Error('saved.json 无效');
}

// A session opened by a friend through the direct route of older versions has no participant binding, and revoking its grant
// does not find its directory (Friends clears a grant's sessions by their bindings). Its isolated runtime marks the directory so
// (isolated-runtime.mjs, as it admits the connection), and a marked session is never saved: nothing of it would go with the grant.
export const UNBOUND = 'unbound-grant';

// The store let go: moved aside first, so that none of it is restored again even where it cannot be deleted (what is left aside
// is in the session's directory and goes with it), then deleted. Either failing is thrown.
export async function discardStore(store) {
  const aside = `${store}.${randomUUID()}`;
  try { await rename(store, aside); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  await rm(aside, { recursive: true, force: true });
}

// A new chain of snapshots: what an earlier one left goes, and a fresh key is made.
export async function freshStore(store) {
  await discardStore(store);
  await privateDirectory(store);
  await writeFile(join(store, KEY), randomBytes(32), { mode: 0o600, flag: 'wx' });
}

// The saved session was taken by a restore: its snapshot can never be restored again.
export async function consumed(store, saved) {
  await rm(join(store, saved.snapshot), { force: true });
  await rm(join(store, SAVED), { force: true });
}

// Whether the Layer `run.child` continued the session from generation `generation`: null once its audit (past byte `base`) has
// the restore record, or why not (it exited, refusing the snapshot, or did not restore in time). A failure to read the audit is
// thrown.
export async function restored(run, audit, base, generation, stderr) {
  let exit;
  run.closed.then(value => { exit = value; });
  const deadline = Date.now() + RESTORE_MS;
  for (;;) {
    const lines = (await text(createReadStream(audit, { start: base }))).split('\n').slice(0, -1);
    if (lines.some(line => { try { const event = JSON.parse(line); return event.op === 'restore' && event.generation === generation; } catch {} }))
      return null;
    if (exit) return `Layer 以 ${exit.code ?? exit.signal} 退出：${stderr()}`;
    if (Date.now() > deadline) return '恢复超时';
    await delay(50, undefined, { signal: run.signal });
  }
}

export const auditSize = audit => stat(audit).then(info => info.size);

// One connection to the Layer's control socket: each request a line, each answer a line, all within `budgetMs`, past which the
// socket is closed and what waits on it fails.
async function control(path, budgetMs) {
  const socket = createConnection(path);
  socket.on('error', () => {});
  const signal = AbortSignal.timeout(budgetMs);
  const expired = new Promise((_, reject) => signal.addEventListener('abort', () => {
    socket.destroy();
    reject(new Error(`控制通道 ${budgetMs} 毫秒内没有应答完`));
  }, { once: true }));
  expired.catch(() => {});
  await Promise.race([once(socket, 'connect'), expired]);
  const answers = createInterface({ input: socket })[Symbol.asyncIterator]();
  return {
    async ask(request) {
      socket.write(JSON.stringify(request) + '\n');
      const { value, done } = await Promise.race([answers.next(), expired]);
      if (done) throw new Error('Layer 关闭了控制通道');
      return JSON.parse(value);
    },
    close: () => socket.destroy(),
  };
}

// The resting session saved: pause, inventory, then a dump into `store` once the inventory finds it saveable. The Layer leaves as
// suspended on a committed dump; `saved.json` is written once it says the snapshot can be restored. Whether the Layer goes: true
// once it is dumped; false when a step is refused or fails and the guest runs on (not paused, or resumed), its reason logged.
// One that may be left paused (a resume not answered, the budget spent waiting) is ended at once (SIGTERM, which the Layer
// takes in pause), and goes too; the next request starts agy cold. All of it is over within `budgetMs`. How long each step took
// (connecting, each op until its answer or the budget's end) is logged with the outcome.
export async function suspend(run, store, budgetMs = CONTROL_MS) {
  let socket, paused = false;
  const spent = [], steps = () => spent.map(([step, ms]) => `${step} ${ms} ms`).join('，');
  const timed = async (step, promise) => {
    const began = Date.now();
    try { return await promise(); } finally { spent.push([step, Date.now() - began]); }
  };
  const ask = request => timed(request.op, () => socket.ask(request));
  // Only rest() parks the guest: no outstanding agy request, even if a keep-alive socket was read recently.
  // Each op checks afresh. Older Layers ignore waive, so their successful answer already used the ordinary rules.
  let waive = true;
  const askIdle = async request => {
    if (!waive) return ask(request);
    const answer = await ask({ ...request, waive: ['tcp-recent'] });
    const unsupported = answer.ok ? !answer.waived : /waive/i.test(answer.reason);
    if (!unsupported) return answer;
    waive = false;
    console.error(`Antigravity 空闲存盘：Layer 不支持 tcp-recent 豁免（${request.op} ${answer.ok ? '应答没有 waived' : answer.reason}），按原规则检查`);
    return answer.ok ? answer : ask(request);
  };
  try {
    if (!run.initialized) throw new Error('agy 还没有应答 initialize');
    socket = await timed('connect', () => control(run.control, budgetMs));
    paused = true;
    const asked = Date.now();
    const pausing = await ask({ op: 'pause', timeoutMs: PAUSE_MS });
    if (!pausing.ok) {
      paused = false;
      throw new Error(`暂停未成：${pausing.reason}`);
    }
    let dumped;
    try {
      const counted = await askIdle({ op: 'inventory' });
      if (!counted.ok) throw new Error(`盘点未成：${counted.reason}`);
      if (!counted.inventory?.saveable) throw new Error(`盘点有阻挡项：${(counted.inventory?.blockers ?? []).join('；').slice(0, 300)}`);
      const name = `${randomUUID()}.snap`;
      dumped = await askIdle({ op: 'dump', path: join(store, name) });
      if (!dumped.ok) throw new Error(`存盘被拒：${dumped.reason}`);
      dumped.name = name;
    } catch (error) {
      if ((await ask({ op: 'resume' }).catch(() => null))?.ok) paused = false;
      throw error;
    }
    // Committed: the Layer leaves as suspended whether or not the snapshot can be restored.
    const { snapshot } = dumped;
    if (!snapshot?.restorable) {
      await rm(join(store, dumped.name), { force: true });
      console.error(`Antigravity 空闲存盘的快照不可恢复，下次冷恢复：${snapshot?.problem ?? '未说明'}`);
      return true;
    }
    const staged = join(store, `${SAVED}.${randomUUID()}`);
    await writeFile(staged, JSON.stringify({ session: run.session, snapshot: dumped.name, generation: snapshot.generation,
      initialize: run.initialized, layerSha256: run.layerSha256 }), { mode: 0o600, flag: 'wx' });
    await rename(staged, join(store, SAVED));
    const waived = dumped.waived ? `，tcp-recent waived ${dumped.waived.length} 条连接` : '';
    console.error(`Antigravity 会话已空闲存盘（代次 ${snapshot.generation}，${snapshot.bytes} 字节${waived}，暂停到存好 ${Date.now() - asked} 毫秒；${steps()}）`);
    return true;
  } catch (error) {
    console.error(`Antigravity 空闲存盘未成，${paused ? '结束 Layer，下一请求冷启动' : 'Layer 照常运行'}：${error.message}${spent.length ? `（${steps()}）` : ''}`);
    if (paused) run.child.kill('SIGTERM');
    return paused;
  } finally {
    socket?.close();
  }
}

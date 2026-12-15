import { join } from 'node:path';
import { Budget, DEFAULTS } from './lib/budget.mjs';
import { Engine, locateEngine } from './lib/engine.mjs';
import { INBOX, Inbox } from './lib/inbox.mjs';
import { Journal, ObserveError } from './lib/journal.mjs';
import { nodeId } from './lib/nodes.mjs';
import { VmWriter } from './lib/vm.mjs';

const MiB = 2 ** 20;
const budgetBytes = settings => (settings['observe.storageBudgetMB'] ?? DEFAULTS.maxBytes / MiB) * MiB;

// 本机的 observe：托管引擎，按磁盘预算决定能不能入库，经 observe/inbox@1 的 report 收本机插件的上报，落账本后写进引擎。
// 查询与看板由后续模块接在这里暴露的接口上。
// binary 只供测试与开发入口显式指定引擎路径；正式激活不传，按平台子包定位。
export class Observe {
  constructor(coda, { stateDir = coda.plugin.state, binary = null, clock } = {}) {
    this.coda = coda;
    this.stateDir = stateDir;
    this.budget = new Budget({ dir: stateDir, clock });
    this.engine = new Engine({
      stateDir, clock,
      spawn: (program, args, options) => coda.spawn(program, args, options),
      locate: () => locateEngine({ override: binary }),
    });
    this.journal = new Journal({
      dir: join(stateDir, 'journal'), clock, engine: this.engine, gate: () => this.gate(),
      writer: new VmWriter(),
    });
    this.inbox = new Inbox({ journal: this.journal, clock });
  }
  async start() {
    let updated = false;
    this.subscription = this.coda.settings.onChange(settings => {
      updated = true;
      this.budget.configure({ maxBytes: budgetBytes(settings) });
    });
    const settings = await this.coda.settings.get();
    if (!updated) await this.budget.configure({ maxBytes: budgetBytes(settings) });
    this.budget.start();
    // 账本先读回，再起引擎：引擎第一次就绪的通知要交给读回之后的账本判断要不要重放。
    await this.journal.open();
    this.restarts = this.engine.onRestart(event => this.journal.onEngineRestart(event));
    this.journal.start();
    // 不等引擎就绪：激活不被拖住，进度看 status()。
    this.engine.start();
    this.handler = this.coda.handle(INBOX, 'report', async (input, ctx) => {
      try { return await this.inbox.report(input, ctx.caller); }
      catch (error) {
        throw error instanceof ObserveError ? this.coda.error(error.code, error.message, { effects: error.effects, retryAfterMs: error.retryAfterMs }) : error;
      }
    });
    // 本机的收件记录：生产方用 list({ scope: 'local' }) 找到它再调 report。它的持有方就是本机，ctx.caller.machine 与之比对。
    const entry = await this.coda.put({ kind: INBOX, key: 'local' }, { spec: {} });
    this.inbox.local = { machine: entry.owner, node: await nodeId(this.stateDir, entry.owner) };
  }
  async stop() {
    this.subscription?.dispose();
    this.handler?.dispose();
    this.restarts?.dispose();
    this.budget.stop();
    await this.journal.stop();
    return this.engine.stop();
  }
  // 能不能写引擎：引擎就绪且预算放行。不能时给出原因（reasonCode 进健康计数）。
  gate() {
    const engine = this.engine.status();
    if (engine.state !== 'ready') return { ok: false, reasonCode: 'engine', reason: `引擎不在就绪状态（${engine.state}${engine.reason ? '：' + engine.reason : ''}），暂不收新窗口` };
    if (!this.budget.canIngest()) {
      const budget = this.budget.status();
      return { ok: false, reasonCode: 'paused', reason: `已暂停入库：${budget.error?.reason ?? budget.reason ?? '磁盘预算还没统计出来'}` };
    }
    return { ok: true };
  }
  // 健康计数（入库、拒收按原因、重放、冲突）与账本状态，只在内存里。
  health() {
    const { reject, ...counts } = this.journal.health;
    return { ...counts, rejected: { ...counts.rejected }, journal: this.journal.status() };
  }
  // 引擎就绪而预算触顶或统计失败时对外是 paused（暂停入库），其余照引擎的状态。
  status() {
    const engine = this.engine.status(), budget = this.budget.status();
    const paused = engine.state === 'ready' && (budget.paused || budget.error !== null);
    return { state: paused ? 'paused' : engine.state, reason: paused ? budget.error?.reason ?? budget.reason : engine.reason,
      since: paused ? budget.error?.since ?? budget.since : engine.since, engine, budget };
  }
  canIngest() { return this.engine.status().state === 'ready' && this.budget.canIngest(); }
  engineAccess() { return this.engine.access(); }
  onEngineRestart(listener) { return this.engine.onRestart(listener); }
}

let observe;
export async function activate(coda) {
  observe = new Observe(coda);
  await observe.start();
}
export function deactivate() {
  const current = observe;
  observe = null;
  return current?.stop();
}

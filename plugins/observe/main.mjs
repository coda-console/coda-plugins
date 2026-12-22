import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Budget, DEFAULTS } from './lib/budget.mjs';
import { Engine, locateEngine, withError } from './lib/engine.mjs';
import { INBOX, Inbox } from './lib/inbox.mjs';
import { Journal, ObserveError } from './lib/journal.mjs';
import { StateLock } from './lib/lock.mjs';
import { nodeId } from './lib/nodes.mjs';
import { Outage, OUTAGE } from './lib/outage.mjs';
import { QUERY, Query } from './lib/query.mjs';
import { resultOf, SelfMetrics } from './lib/self-metrics.mjs';
import { VmWriter } from './lib/vm.mjs';

const MiB = 2 ** 20;
const STATUS_MAX_BYTES = 256 * 1024;
const budgetBytes = settings => (settings['observe.storageBudgetMB'] ?? DEFAULTS.maxBytes / MiB) * MiB;

// 本机的 observe：托管引擎，按磁盘预算决定能不能入库，经 observe/inbox@1 的 report 收本机插件和原生机主客户端的上报，落账本后写进引擎。
// 经 observe/query@1 查询（range、top-growth、status），看板读同一组操作。生产方辅助库在 producer/，observe 自己的健康指标用它经进程内传输上报（lib/self-metrics.mjs）。
// binary 只供测试与开发入口显式指定引擎路径；正式激活不传，按平台子包定位。
export class Observe {
  constructor(coda, { stateDir = coda.plugin.state, binary = null, clock, fetch } = {}) {
    this.coda = coda;
    this.stateDir = stateDir;
    this.lock = new StateLock({ dir: stateDir, clock });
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
    this.inbox = new Inbox({ journal: this.journal, stateDir, clock, blocked: () => this.blocked()?.reason ?? null });
    this.query = new Query({ access: () => this.engine.access(), unverified: () => this.journal.unverified(), clock });
    this.metrics = new SelfMetrics(this, { clock, fetch });
    this.outage = new Outage({
      clock, publish: outage => outage ? coda.put({ kind: OUTAGE, key: 'local' }, { spec: { name: '观测', ...outage } }) : coda.delete({ kind: OUTAGE, key: 'local' }),
      read: () => { const { state, summary } = this.blocked() ?? { state: this.engine.status().state, summary: this.engine.summary }; return { since: this.engine.downSince, state, summary }; },
    });
  }
  async start() {
    // 以当前设置准入。发现记录串行更新，避免旧的 put 后完成而覆盖新状态。
    const publish = accepting => this.coda.put({ kind: INBOX, key: 'local' }, { spec: { accepting } });
    let updated = false, publishing;
    const configure = settings => {
      updated = true;
      const accepting = settings['observe.acceptRemote'] === true;
      if (publishing && accepting !== this.inbox.accepting) {
        publishing = publishing.then(() => publish(accepting)).catch(error => console.error(`observe：发布接收状态失败：${error.message}`));
      }
      this.inbox.accepting = accepting;
      return this.budget.configure({ maxBytes: budgetBytes(settings) });
    };
    this.subscription = this.coda.settings.onChange(configure);
    const settings = await this.coda.settings.get();
    if (!updated) await configure(settings);
    if (this.stopping) return;
    this.budget.start();
    const guarded = fn => async (input, ctx) => {
      try { return await fn(input, ctx); }
      catch (error) {
        throw error instanceof ObserveError ? this.coda.error(error.code, error.message, { effects: error.effects, retryAfterMs: error.retryAfterMs }) : error;
      }
    };
    this.handlers = [
      this.coda.handle(INBOX, 'report', guarded((input, ctx) => this.ingest(input, ctx.caller))),
      this.coda.handle(QUERY, 'range', guarded((input, ctx) => this.query.range(input, ctx))),
      this.coda.handle(QUERY, 'top-growth', guarded((input, ctx) => this.query.topGrowth(input, ctx))),
      this.coda.handle(QUERY, 'status', guarded(() => this.report())),
    ];
    // 本机的查询记录：看板与 Agent 工具用 list({ scope: 'local' }) 找到它再查询。
    await this.coda.put({ kind: QUERY, key: 'local' }, { spec: { name: '观测' } });
    // 本机的收件记录：生产方用 list({ scope: 'local' }) 找到它再调 report。它的持有方就是本机，ctx.caller.machine 与之比对。
    publishing = publish(this.inbox.accepting);
    const { owner } = await publishing;
    if (this.stopping) return;
    this.outage.start();
    // 状态目录一次只归一个进程（lib/lock.mjs）。空着就当场打开；上一个进程还占着就在后台等，激活不被拖住，等到之前不收上报。
    // 哪种拿法打开失败都一样收拾：记下原因给状态查询，关掉已打开的，放锁让下一个实例接手。
    const failed = async error => {
      this.failure = { state: 'failed', ...withError('打开状态目录失败', error), since: this.engine.clock.now() };
      console.error(`observe：${this.failure.reason}`);
      await this.#close();
      throw error;
    };
    if (this.lock.tryAcquire()) return this.opening = this.#open(owner).catch(failed);
    this.opening = this.lock.acquire().then(held => held && this.#open(owner)).catch(failed);
    this.opening.catch(() => {}); // 激活早已返回，原因在状态与日志里
  }
  // 拿到状态目录之后才做的：读回账本、起引擎、认本机。
  async #open(owner) {
    // 账本先读回，再起引擎：引擎第一次就绪的通知要交给读回之后的账本判断要不要重放。
    await this.journal.open();
    const node = await nodeId(this.stateDir, owner);
    if (this.stopping) return;
    this.restarts = this.engine.onRestart(event => { this.outage.check(); return this.journal.onEngineRestart(event); });
    this.journal.start();
    // 不等引擎就绪：激活不被拖住，进度看 status()。
    this.engine.start();
    this.inbox.local = { machine: owner, node };
    this.metrics.start();
  }
  stop() { return this.stopping ??= this.#stop(); }
  async #stop() {
    // 先取消引擎后面的启动：下面每一步都可能要等，等的时候不能再起进程。
    this.engine.cancel();
    this.subscription?.dispose();
    const quiet = this.outage.stop();
    for (const handler of this.handlers ?? []) handler.dispose();
    try {
      if (this.lock.held) await this.opening?.catch(() => {});
      await this.#close();
    } finally { await quiet; }
  }
  // 先停接新任务与定时器，等在跑的重放、补写、压缩与引擎都结束，再关账本，最后放锁：放锁之后这个进程不再碰状态目录。
  async #close() {
    this.metrics.stop();
    this.budget.stop();
    // 没拿到锁或已放掉：不等了就完。引擎的 stop 会清凭据目录，那是占着锁的进程在用的，不能调。
    if (!this.lock.held) return this.lock.release();
    try {
      this.restarts?.dispose();
      this.inbox.local = null;
      await this.journal.halt();
      await this.inbox.allocating.catch(() => {});
      await this.engine.stop();
      await this.journal.stop();
    } finally { this.lock.release(); }
  }
  // 账本还没打开的原因：在等上一个进程放开状态目录，或打开失败。没有是 null。
  blocked() { return this.failure ?? this.lock?.waiting ?? null; }
  // report 的入口：收件之外按结果计数（收下、重放、拒收，见 resultOf），宿主调用与 observe 自己的上报都走这里。
  async ingest(input, caller) {
    try {
      const receipt = await this.inbox.report(input, caller);
      this.metrics.window(resultOf(receipt));
      return receipt;
    } catch (error) {
      this.metrics.window('rejected');
      throw error;
    }
  }
  // 能不能写引擎：引擎就绪且预算放行。不能时给出原因（reasonCode 进健康计数）。
  gate() {
    const blocked = this.blocked();
    if (blocked) return { ok: false, reasonCode: 'unavailable', reason: blocked.reason };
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
  // 账本还没打开时报它的原因；引擎就绪而预算触顶或统计失败时对外是 paused（暂停入库），其余照引擎的状态。
  status() {
    const engine = this.engine.status(), budget = this.budget.status(), blocked = this.blocked();
    if (blocked) return { state: blocked.state, reason: blocked.reason, since: blocked.since, engine, budget };
    const paused = engine.state === 'ready' && (budget.paused || budget.error !== null);
    return { state: paused ? 'paused' : engine.state, reason: paused ? budget.error?.reason ?? budget.reason : engine.reason,
      since: paused ? budget.error?.since ?? budget.since : engine.since, engine, budget };
  }
  // status 操作的结果：引擎、预算、账本的状态与原因，入库闸门，健康计数，以及各生产方当前目录里的指标摘要
  // （名称、类型、单位、标签键与各标签的枚举个数，不含枚举值）。不含引擎的地址与凭据。
  // 整份序列化后不超过 STATUS_MAX_BYTES：状态、预算、暂停原因这些固定部分始终保留，目录摘要放不下的部分截掉并标 truncated。
  report() {
    const gate = this.gate(), journal = this.journal.status();
    // 首轮重放没完之前不收新样本（Journal.accept），闸门放行也算没开。ok 只说能不能收：试过而没核对成的窗口不影响它，见 journal.pending、failing。
    const ingest = !gate.ok ? { ok: false, reason: gate.reason }
      : journal.replaying ? { ok: false, reason: `正在把账本重放进引擎，还剩 ${journal.replaying.left} 个窗口没试过，都试过一遍才收新样本` } : { ok: true };
    const head = { ...this.status(), ingest, journal, health: this.health(), outage: this.outage.current, catalog: [], truncated: false };
    let room = STATUS_MAX_BYTES - Buffer.byteLength(JSON.stringify(head));
    for (const versions of this.journal.catalogs.values()) {
      const latest = [...versions.values()].sort((a, b) => b.version - a.version)[0];
      for (const m of latest.metrics) {
        const labels = Object.fromEntries(Object.entries(m.labels ?? {}).map(([key, values]) => [key, values.length]));
        const entry = { producer: latest.producer, version: latest.version, name: m.name, type: m.type, unit: m.unit, labels };
        room -= Buffer.byteLength(JSON.stringify(entry)) + 1;
        if (room < 0) return { ...head, truncated: true };
        head.catalog.push(entry);
      }
    }
    return head;
  }
  canIngest() { return this.engine.status().state === 'ready' && this.budget.canIngest(); }
  engineAccess() { return this.engine.access(); }
  onEngineRestart(listener) { return this.engine.onRestart(listener); }
}

// 清单里 contributes.views 声明的视图 ID：宿主打开带 main 的插件视图时，只认模块经 coda.views.register 登记过的处理者，没登记就拒绝（view_failed）。
// 页面只走 window.coda 的授权桥（list、query），不靠处理者下发 message 或 collection，所以处理者的 open 是空的。
const viewIds = () => JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).contributes.views.map(view => view.id);

let observe;
let views = [];
const releaseViews = () => {
  for (const view of views) view.dispose();
  views = [];
};
export async function activate(coda) {
  await deactivate();
  views = viewIds().map(id => coda.views.register(id, { open() {} }));
  observe = new Observe(coda);
  // 起不来就整个停掉：放开视图与状态目录。
  try { await observe.start(); } catch (error) { await deactivate().catch(() => {}); throw error; }
}
export async function deactivate() {
  releaseViews();
  const current = observe;
  observe = null;
  await current?.stop();
}

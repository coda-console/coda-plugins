import { Budget, DEFAULTS } from './lib/budget.mjs';
import { Engine, locateEngine } from './lib/engine.mjs';

const MiB = 2 ** 20;
const budgetBytes = settings => (settings['observe.storageBudgetMB'] ?? DEFAULTS.maxBytes / MiB) * MiB;

// 本机的 observe：托管引擎并按磁盘预算决定能不能入库。上报、重放、查询与看板由后续模块接在这里暴露的接口上。
// binary 只供测试与开发入口显式指定引擎路径；正式激活不传，按平台子包定位。
export class Observe {
  constructor(coda, { stateDir = coda.plugin.state, binary = null, clock } = {}) {
    this.coda = coda;
    this.budget = new Budget({ dir: stateDir, clock });
    this.engine = new Engine({
      stateDir, clock,
      spawn: (program, args, options) => coda.spawn(program, args, options),
      locate: () => locateEngine({ override: binary }),
    });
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
    // 不等引擎就绪：激活不被拖住，进度看 status()。
    this.engine.start();
  }
  stop() {
    this.subscription?.dispose();
    this.budget.stop();
    return this.engine.stop();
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

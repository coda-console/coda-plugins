// 流程脚本经 `coda self <名字> <JSON>` 问宿主的只读桥（scripts/shared.mjs 的 self）：只读 coda/workflow-run@1 与 coda/thread@1 的记录，不碰数据库。
const RUN = 'coda/workflow-run@1', THREAD = 'coda/thread@1', ENDED = ['succeeded', 'failed', 'cancelled'], DEPTH = 16;
const isId = value => typeof value === 'string' && value !== '';
let handlers = [];

// 一次运行所为的需求（宿主的 requirement 查询，读不到是 null）；它的原文，截断过的写明。
const requirementOf = (coda, run) => coda.query({ kind: RUN, id: run }, 'requirement').catch(() => null);
const wordsOf = found => {
  const text = (typeof found === 'string' ? found : found?.message ?? '').trim();
  return text && found.truncated?.message ? `${text}\n…（需求原文过长，已截断）` : text;
};
// 交付（deliver）的整单目标：它的「准备交付」（init）输出的 goal。开工时没写全的，是主 Agent 在「写需求」卡上补的，不在 requirement 里；读不到是空串。
async function goalOf(coda, run) {
  const found = await coda.get({ kind: RUN, id: run }).catch(() => null), jobs = found?.status?.jobs ?? [];
  const init = (Array.isArray(jobs) ? jobs : Object.entries(jobs).map(([job, value]) => ({ job, ...value }))).findLast(({ job }) => job === 'init');
  return String(init?.outputs?.goal ?? '').trim();
}

// 根会话：沿父会话往上走，见过的不再走，最多 16 层。root 是走到的最后一个，第一个就读不到是 null；
// top 说它确实是没有上级的那个：读不到记录、成环或到了上限都不算，那时 root 只能当线索，不能用来认定同根。
// 会话记录里父会话是 spec.parent（coda/thread@1），交接来源宿主目前不给；另两个名字是日后记录里直接带时用的。
async function rootOf(coda, thread) {
  const seen = new Set();
  let root = null;
  for (let at = thread; isId(at) && !seen.has(at) && seen.size < DEPTH;) {
    seen.add(at);
    const found = await coda.get({ kind: THREAD, id: at }).catch(() => null);
    if (!found) break;
    root = at;
    at = found.spec.parent?.id ?? (found.spec.parentThreadId || found.spec.handoffSource);
    if (!at) return { root, top: true };
  }
  return { root, top: false };
}
const sameRoot = (a, b) => a.top && b.top && a.root === b.root;

// 发起一条运行的会话（coda/workflow-run@1 的 spec.origin.session）；定时等没有会话的是 null。
const sessionOf = found => found?.spec.origin?.session ?? null;
// 多棒意图确认（canon/intent）的需求原文。必须是成功结束的 canon/intent、由机主本人确认，且与 own（这次运行的根会话）同一根会话；不符就抛出原因。
async function intentOf(coda, intent, own) {
  const no = why => { throw new Error(`意图确认 ${intent} 不能用：${why}`); };
  const found = await coda.get({ kind: RUN, id: intent }).catch(() => null);
  if (!found) no('读不到这次运行');
  const { spec, status } = found;
  if (spec.plugin !== 'canon' || spec.workflow !== 'intent') no('不是 canon/intent 的运行');
  if (status.state !== 'succeeded' || status.outputs?.outcome !== 'confirmed') no(`还没有确认完成（${status.state}）`);
  if (status.outputs.startedBy !== 'user') no('不是机主本人点的「开工」，Agent 代答的不算');
  const from = await rootOf(coda, sessionOf(found));
  if (!own.top || !from.top) no('会话的上级没有读全，确认不了是不是同一根会话');
  if (!sameRoot(from, own)) no('它与这次运行不在同一根会话');
  return wordsOf(await requirementOf(coda, intent)) || String(spec.message ?? '').trim();
}

export async function activate(coda) {
  handlers = [
    // 一条运行：没有就是 { found: false }，由脚本写明。
    coda.self.handle('run', async ({ run } = {}) => {
      if (!isId(run)) throw new Error('需要 run');
      const found = await coda.get({ kind: RUN, id: run });
      if (!found) return { found: false };
      const { id, local, spec, status } = found;
      return { found: true, id, local, project: spec.project, plugin: spec.plugin ?? null, workflow: spec.workflow, state: status.state, spec, status, requirement: await requirementOf(coda, run) };
    }),
    // 核验要对照的机主原话在哪：根会话，以及本运行与所属交付各自的需求原文。deliveryRequirement 是机主发起交付时确认的原文，deliveryGoal 是交付用的整单目标（可能是「写需求」卡上补写的），两样分开给。
    // intentRequirement 是多棒意图确认的原文：这次运行的会话以它的运行记录为准，记录里没有才用 thread。intent 须与它同一根会话；没给而所属交付绑定了一个，就用交付的，这时交付也须同根。给了却不能用就报错，绝不当作没有。
    coda.self.handle('owner-context', async ({ thread, run, delivery, intent } = {}) => {
      if (!isId(run)) throw new Error('需要 run');
      const ran = await coda.get({ kind: RUN, id: run });
      const [at, own, parent, deliveryGoal] = await Promise.all([rootOf(coda, sessionOf(ran) ?? thread), requirementOf(coda, run), ...isId(delivery) ? [requirementOf(coda, delivery), goalOf(coda, delivery)] : [null, '']]);
      let intentRequirement = '';
      if (isId(intent)) intentRequirement = await intentOf(coda, intent, at);
      else if (isId(delivery)) {
        const found = await coda.get({ kind: RUN, id: delivery }).catch(() => null), bound = found?.spec.inputs?.intent;
        if (isId(bound)) {
          if (!sameRoot(await rootOf(coda, sessionOf(found)), at)) throw new Error(`意图确认 ${bound} 不能用：绑定它的交付 ${delivery} 与这次运行不在同一根会话，或会话的上级没有读全`);
          intentRequirement = await intentOf(coda, bound, at);
        }
      }
      const rootThreadId = at.root;
      return { rootThreadId, rootThreadRef: rootThreadId ? `coda://threads/${rootThreadId}` : null, requirement: wordsOf(own), deliveryRequirement: wordsOf(parent), deliveryGoal, intentRequirement };
    }),
    // 项目里还没结束、跟着这个 PR 的 pull-request 运行，不论谁提供、哪个会话发起：有就是 PR 已被接管。
    coda.self.handle('pull-request-runs', async ({ project, url } = {}) => {
      if (!isId(project) || !isId(url)) throw new Error('需要 project 与 url');
      const key = url.toLowerCase();
      return { runs: (await coda.list(RUN, { scope: 'local' }))
        .filter(({ spec, status }) => spec.project === project && spec.workflow === 'pull-request' && spec.key === key && !ENDED.includes(status.state))
        .map(({ id, spec, status }) => ({ id, plugin: spec.plugin ?? null, state: status.state })) };
    }),
    // 一个节点这一轮的实例，最新在最后：各自的 executionId、state、error 与 called 子运行。
    coda.self.handle('node-history', async ({ run, node } = {}) => {
      if (!isId(run) || !isId(node)) throw new Error('需要 run 与 node');
      return { instances: (await coda.query({ kind: RUN, id: run }, 'history', { node })).instances };
    }),
  ];
}

export async function deactivate() { for (const handler of handlers) await handler.dispose(); handlers = []; }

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

// 根会话：沿父会话往上走，见过的不再走，最多 16 层；第一个就读不到是 null。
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
  }
  return root;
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
    coda.self.handle('owner-context', async ({ thread, run, delivery } = {}) => {
      if (!isId(run)) throw new Error('需要 run');
      const [rootThreadId, own, parent, deliveryGoal] = await Promise.all([rootOf(coda, thread), requirementOf(coda, run), ...isId(delivery) ? [requirementOf(coda, delivery), goalOf(coda, delivery)] : [null, '']]);
      return { rootThreadId, rootThreadRef: rootThreadId ? `coda://threads/${rootThreadId}` : null, requirement: wordsOf(own), deliveryRequirement: wordsOf(parent), deliveryGoal };
    }),
    // 项目里还没结束、跟着这个 PR 的 pull-request 运行，不论谁提供、哪个会话发起：有就是 PR 已被接管。
    coda.self.handle('pull-request-runs', async ({ project, url } = {}) => {
      if (!isId(project) || !isId(url)) throw new Error('需要 project 与 url');
      const key = url.toLowerCase();
      return { runs: (await coda.list(RUN, { scope: 'local' }))
        .filter(({ spec, status }) => spec.project === project && spec.workflow === 'pull-request' && spec.key === key && !ENDED.includes(status.state))
        .map(({ id, spec, status }) => ({ id, plugin: spec.plugin ?? null, state: status.state })) };
    }),
    // 项目在这个提交上的本机运行（提交是发起时给的，或运行自己输出的）。哪些是发布流程、成没成由脚本判断。
    coda.self.handle('publish-runs', async ({ project, commit } = {}) => {
      if (!isId(project) || !isId(commit)) throw new Error('需要 project 与 commit');
      return { runs: (await coda.list(RUN, { scope: 'local' }))
        .filter(({ local, spec, status }) => local && spec.project === project && (spec.commit ?? status.outputs?.commit) === commit)
        .map(({ id, spec, status }) => ({ id, workflow: spec.workflow, state: status.state, startedAt: status.startedAt ?? null, finishedAt: status.finishedAt ?? null })) };
    }),
    // 一个节点这一轮的实例，最新在最后：各自的 executionId、state、error 与 called 子运行。
    coda.self.handle('node-history', async ({ run, node } = {}) => {
      if (!isId(run) || !isId(node)) throw new Error('需要 run 与 node');
      return { instances: (await coda.query({ kind: RUN, id: run }, 'history', { node })).instances };
    }),
  ];
}

export async function deactivate() { for (const handler of handlers) await handler.dispose(); handlers = []; }

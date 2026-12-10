// 受管泳道（README「受管泳道」）：需求交付（deliver.mjs）与独立监督开发（develop.mjs）共用的绑定核对与登记、受管设备验收卡的字段、owner 回收循环。
// 台账是调用方的 deliver.json / develop.json（形状见 deliver-lib 的泳道台账），这里原地改传入的台账，由调用方落盘。
import { canonical, environmentChangesProblem, fieldsProblem, laneBindingProblem, nextReclaim, recordReclaim, reconcileLane, registerLane, releaseLanes } from './deliver-lib.mjs';
import { lastFailure, trySelf } from './shared.mjs';

// 有没有 v1 泳道记录：需求交付按阶段判（deliver-lib 的 laneManaged），独立 develop 判本运行的整个台账（有就不再跑自己的 preview-lane-reclaim 挂点）。
export { lanesRecorded } from './deliver-lib.mjs';

const isTrue = value => value === true || value === 'true';
export const laneOf = (ledger, attemptId) => (ledger.lanes ?? []).find(lane => lane.binding?.attemptId === attemptId);
export const laneLabel = lane => `泳道 ${lane.binding?.attemptId ?? lane.attemptId ?? '（绑定缺失）'}`;
// 仓库标识统一成小写的 owner/repo：去掉 https://、.git 后缀，取去掉主机后的最后两段（后端 heads 写 owner/repo，composer 成员写 github.com/owner/repo 或企业主机 host/owner/repo）。
// 只用于比对，不改写台账与卡面上的原值；绑定本身的 repo 须是严格的 owner/repo。
export const repoKey = repo => repo.trim().toLowerCase().replace(/^https:\/\//, '').replace(/\.git$/, '').split('/').slice(-2).join('/');

// 安装卡上勾了「登记受管泳道」时填的绑定：LaneBinding v1，属主是 owner（原因里称作 who）、attemptId 是本轮签发的，
// 绑定 heads 里凡是能对应到 heads（本次验收的 [{ projectId, repo, commit }]，两边都按 repoKey 比对）的仓库，commit 都要一致（原因里称作 headName）；
// 对应到多个成员仓库（不同主机同名）分不清该比哪一个，拒收；
// backendProjectId 正是本次验收的项目时，backendCommit 也要是它的待验 head（后端部署的就是这次要验的版本）；不在本次验收里的后端项目不比对。
// 另有 composer 自己的登记规则：后端项目是本运行能运行回收的（mayRun，scope 写明哪些能）；要发入场卡（entry，「已装好」）时还要带 spaceName 与 network
// （客户端 space.join 三项必填），只为回收而登记时不要求这两项。返回 { binding } 或 { error }。
export function laneBindingOf(text, { who, owner, attemptId, entry, heads, headName, mayRun, scope }) {
  let binding;
  try { binding = JSON.parse(text); } catch { return { error: 'LaneBinding 不是 JSON' }; }
  const problem = laneBindingProblem(binding);
  if (problem) return { error: problem };
  if (binding.ownerRunId !== owner) return { error: `ownerRunId ${binding.ownerRunId} 不是${who} ${owner}` };
  if (binding.attemptId !== attemptId) return { error: `attemptId ${binding.attemptId} 不是本轮签发的 ${attemptId}（旧一轮的绑定不收，请用本轮的 attemptId 重新开泳道）` };
  if (entry && (binding.spaceName === undefined || binding.network === undefined)) return { error: '绑定缺 spaceName 或 network：客户端 space.join 要求 id、name、network 三项必填' };
  if (!mayRun(binding.backendProjectId)) return { error: `backendProjectId ${binding.backendProjectId} 不是${who}能运行回收的项目（${scope}）` };
  const backend = heads.find(h => h.projectId === binding.backendProjectId);
  if (backend && binding.backendCommit !== backend.commit)
    return { error: `backendCommit ${binding.backendCommit} 不是后端项目 ${binding.backendProjectId} 的${headName} ${backend.commit}（后端在本次验收中时，preview-lane-open 要传 commit=它的待验 head）` };
  const members = Map.groupBy(heads, h => repoKey(h.repo));
  for (const head of binding.heads) {
    const [expected, ...more] = members.get(repoKey(head.repo)) ?? [];
    if (more.length) return { error: `${head.repo} 对应多个成员仓库（${[expected, ...more].map(h => h.repo).join('、')}），按 owner/repo 分不清该核对哪一个的 commit` };
    if (expected && expected.commit !== head.commit) return { error: `${head.repo} 的 commit ${head.commit} 不是${headName} ${expected.commit}` };
  }
  return { binding };
}
// 勾了「登记受管泳道」的答复里的绑定文字与核对结果（{ binding } 或 { error }）。
const answerBinding = (answer, check) => {
  const text = String(answer.inputs?.laneBinding ?? '').trim();
  return { text, lane: text ? laneBindingOf(text, check) : { error: '勾了「登记受管泳道」却没有填绑定' } };
};
const pend = (ledger, stageId, check, reason, text) => reconcileLane(ledger, { attemptId: check.attemptId, stageId, ownerRunId: check.owner, reason, text });
// 安装卡答复里的绑定：勾了「登记受管泳道」就按 check（laneBindingOf 的参数）核对后登记到 stageId（同一份已登记过的是重放，不再登记）。
// 勾了却拒收（绑定缺失或不合法）时声明过开了泳道，在台账留一条本轮的待对账记录（reconcileLane）。调用方无论登记与否都要落盘。
// 合法的绑定登记或重放后，同属主同一轮先前留下的待对账记录就此消解：每个 attemptId 只留这一条登记（别一轮的不动）。
// 返回 { error }（拒收的原因），或 { released }（登记时同阶段转为待回收的旧泳道，调用方随即进回收循环；没勾或重放是空列表）。
export function registerAnswer(ledger, answer, stageId, check) {
  if (answer.options?.lane !== true) return { released: [] };
  const { text, lane } = answerBinding(answer, check);
  const known = lane.binding && laneOf(ledger, lane.binding.attemptId);
  const done = lane.error ? lane : known && canonical(known.binding) === canonical(lane.binding) ? { released: [] } : registerLane(ledger, lane.binding, stageId);
  if (done.error) pend(ledger, stageId, check, done.error, text);
  else {
    const { ownerRunId, attemptId } = lane.binding;
    ledger.lanes = ledger.lanes.filter(l => !(l.state === 'reconcile' && l.binding === null && l.attemptId === attemptId && l.ownerRunId === ownerRunId));
  }
  return done.error ? { error: done.error } : { released: done.released };
}
// 答复在核对绑定之前就被拒收（备注为空、「仓库 提交」不对等早退）：勾了「登记受管泳道」时照样按 registerAnswer 核对——合法的绑定（泳道已经开了）
// 持久登记为本轮 active，之后照常回收，重放同一份按幂等处理；缺失或不合法的留本轮的待对账记录。这次答复仍然拒收。勾了就返回 true（调用方落盘）。
export function pendAnswer(ledger, answer, stageId, check) {
  if (answer.options?.lane !== true) return false;
  registerAnswer(ledger, answer, stageId, check);
  return true;
}
export const laneRefusal = problem => `受管泳道绑定没有登记：${problem}。改正后重新答复；不需要泳道就不勾「登记受管泳道」。`;

// 未收完的泳道清单（需求交付与独立 develop 的各结束路径共用）：待对账（reconcile）、还没回收（reclaim-pending，含回收失败后「先保留待回收」、
// 结果待读或待核对的；收尾时不该还有 active，有也算）、实例已回收但空间待删除（spaceDeletionPending）或空间删除未确认（spaceDeleted 不为真：后端找不到泳道空间时两项都报 false，
// 而 v1 绑定一定带 space）。每项 { attemptId（绑定缺失又没记下时为 null）, stageId, space?（待对账记录取记下的已校验 space）, run?, reason }。
export function unfinishedLanes(ledger) {
  return (ledger.lanes ?? []).flatMap(lane => {
    const { reclaim, binding } = lane;
    const reason = lane.state === 'reconcile' ? `待对账：绑定缺失或不合法${lane.reason ? `（${lane.reason}）` : ''}，流程不会按猜出来的 ID 回收，须人工核对删除`
      : lane.state === 'reclaimed' ? reclaim.spaceDeletionPending ? '实例已回收，空间待删除' : reclaim.spaceDeleted !== true && '实例已回收，空间删除未确认'
        : `未回收（${lane.state}；已失败 ${reclaim.attempts} 次${reclaim.lastError ? `，最近：${reclaim.lastError}` : ''}${lane.deferred ? `；先保留的理由：${lane.deferred.reason}` : ''}）`;
    const space = binding?.space ?? lane.space;
    return reason ? [{ attemptId: binding?.attemptId ?? lane.attemptId ?? null, stageId: lane.stageId, ...space && { space }, ...reclaim?.run && { run: reclaim.run }, reason }] : [];
  });
}
// 清单的文字（每项一行，Markdown 列表）；没有未收完的是空串。
export const unfinishedText = ledger => unfinishedLanes(ledger).map(item => `- 泳道 ${item.attemptId ?? '（绑定缺失）'}（阶段 ${item.stageId}${item.space ? `，空间 ${item.space}` : ''}${
  item.run ? `，回收运行 coda://workflow-runs/${item.run}` : ''}）：${item.reason}`).join('\n');

// 读冻结环境（session-environment-changes）的共用判定，需求交付与独立 develop 都用这一份：
// 动作失败时，只有宿主明确说会话没有冻结环境（不是环境会话）才算「没有冻结环境」；读不到、越权、说不清原因都是读取失败，只能重新扫描或放弃。
export const noEnvironment = error => /运行所属的会话没有冻结的环境|没有本机会话/.test(error);
// 动作成功给出的改动清单（JSON 文字）：严格校验，返回 { snapshot } 或 { error }（不合规范是读取失败，不当作没有改动）。
export function environmentOf(text) {
  let snapshot;
  try { snapshot = JSON.parse(text); } catch { return { error: '环境改动清单不是 JSON' }; }
  const problem = environmentChangesProblem(snapshot);
  return problem ? { error: `环境改动清单不合规范：${problem}` } : { snapshot };
}

// 受管设备验收卡（device-lane）的字段：本轮（attemptId）登记了 active 且合法、能入场（带 spaceName 与 network，space.join 三项必填）的绑定时，
// 先「进入验收」（加入泳道空间、打开泳道机器）再给出规范化的绑定；本轮没登记、或只为回收而登记（缺这两项）就是空列表，走原来的普通设备验收卡，
// 泳道照样留在台账里等回收（上一轮还 active 的泳道同样不上卡）。
export function laneFields(ledger, attemptId) {
  const lane = (ledger.lanes ?? []).find(l => l.binding?.attemptId === attemptId && l.state === 'active' && !laneBindingProblem(l.binding)
    && l.binding.spaceName !== undefined && l.binding.network !== undefined);
  if (!lane) return [];
  const { space, spaceName, network, machine } = lane.binding;
  return [{ type: 'operations', id: 'lane-entry-v1', label: '进入验收', steps: [
    { op: 'space.join', args: { id: space, name: spaceName, network } },
    { op: 'machine.open', args: { id: machine } }] },
  { type: 'code', id: 'lane-binding-v1', label: '泳道绑定', text: canonical(lane.binding) }];
}
// 设备验收卡的输出：fields（JSON）与走哪张卡 route：有入场字段走受管卡 device-lane，否则走原来的普通卡 device；字段不合协议规范时 problem 是原因。
export function deviceCard(ledger, attemptId) {
  const fields = laneFields(ledger, attemptId);
  return { problem: fieldsProblem(fields, '设备验收'), fields: JSON.stringify(fields), route: fields.length ? 'device-lane' : 'device' };
}

// 回收点：先按 release（{ stageId?, reason }；null 是不放开，只收已待回收的）把 active 的泳道转为待回收，有要回收的就记下续接点（resume）进回收循环，返回 true；
// 台账里没有泳道时什么也不碰（不补出 lanes 字段），照原路线走。调用方落盘。
export function enterLanes(ledger, resume, release) {
  if (!ledger.lanes?.length) return false;
  if (release) releaseLanes(ledger, release);
  const pending = nextReclaim(ledger) !== null;
  if (pending) ledger.laneLoop = { resume, skipped: [] };
  return pending;
}

// 回收子运行 run 的结果：按 runId 读运行记录（coda self run）。读不到是「结果待读」，读到已成功但回执没报告实例已回收（instanceReclaimed 缺失或为假）是「待核对」：
// 两者都记 unread，重试时重读同一个子运行，不重新发起回收。只有子运行本身没成功才按失败记、重试时重新回收。绝不当作已收。返回 recordReclaim 的 outcome。
function reclaimOutcome(run) {
  const record = trySelf('run', { run }), found = record?.found === false ? null : record, outputs = found?.status?.outputs ?? {};
  const succeeded = found?.state === 'succeeded', ok = succeeded && isTrue(outputs.instanceReclaimed);
  return ok ? { ok, run, instanceReclaimed: true, spaceDeleted: isTrue(outputs.spaceDeleted), spaceDeletionPending: isTrue(outputs.spaceDeletionPending) }
    : !found ? { ok, run, unread: true, error: `读不到回收运行 ${run}（结果待读，重试时重读这个子运行）` }
      : succeeded ? { ok, run, unread: true, error: `回收运行 ${run} 没有报告实例已回收（instanceReclaimed=${outputs.instanceReclaimed ?? '无'}；子运行已成功，回执待核对，重试时重读这个子运行）` }
        : { ok, run, error: `回收运行 ${run} 没有成功（${found.state}），重试时重新回收` };
}

// 回收循环的各步（流程图上 lane-next、lane-done、lane-error、lane-ask、lane-stuck 节点，环境变量 ATTEMPT、RUNS、RESPONSE）：
// 逐条在泳道的后端项目、提交上跑 preview-lane-reclaim；成功照实记下，失败仍待回收、交主 Agent 重试或写明理由先保留（本轮跳过），没有要收的就按续接点回到原路线。
// where(lane) 是失败卡上泳道所在（如「阶段 1.0，」）。save() 落盘，output 写步骤输出。
export function laneStep(action, ledger, { save, output, where }) {
  const env = process.env, attempt = env.ATTEMPT, lane = laneOf(ledger, attempt);
  switch (action) {
    // 下一条待回收的泳道（本轮先保留的跳过），交给 run-workflows；没有了就续接记下的路线。
    // 结果待读的（子运行已起、上次没读到结果）先重读同一个子运行：读到就照实记下、接着看下一条，还读不到就记一次失败交回收失败卡（route failed）。
    case 'lane-next': {
      let next;
      while ((next = nextReclaim(ledger, ledger.laneLoop.skipped))?.lane.reclaim.unread) {
        recordReclaim(ledger, next.lane.binding.attemptId, reclaimOutcome(next.lane.reclaim.run));
        if (next.lane.state === 'reclaim-pending') break;
      }
      save();
      if (next?.lane.reclaim.unread) { output('route', 'failed'); output('attempt', next.lane.binding.attemptId); break; }
      if (!next) { output('route', ledger.laneLoop.resume); break; }
      output('route', 'reclaim');
      output('attempt', next.lane.binding.attemptId);
      output('project', next.project);
      output('commit', next.commit);
      output('inputs', JSON.stringify(next.inputs));
      break;
    }
    // run-workflows 成功：先把子运行 ID 落盘到 lane.reclaim.run，再读它的结果（读不到记为结果待读）。
    case 'lane-done': {
      if (lane.state !== 'reclaim-pending') { output('route', 'next'); break; }
      const run = JSON.parse(env.RUNS || '[]').find(r => r.workflow === 'preview-lane-reclaim')?.runId ?? null;
      if (run) { lane.reclaim.run = run; save(); }
      const outcome = run ? reclaimOutcome(run) : { ok: false, run, error: 'run-workflows 没有给出 preview-lane-reclaim 的子运行' };
      recordReclaim(ledger, attempt, outcome);
      save();
      output('route', outcome.ok ? 'next' : 'failed');
      break;
    }
    // run-workflows 失败：从节点历史读出这一次的原始错误与子运行，记一次失败（仍待回收）；同一次失败（同一个 executionId）重放只记一次。
    case 'lane-error': {
      const { executionId, error, called } = lastFailure(env.GITHUB_RUN_ID, 'lane-reclaim');
      if (!(executionId && lane.reclaim.execution === executionId)) {
        recordReclaim(ledger, attempt, { ok: false, error: error || '读不到失败原因', run: called[0]?.run ?? null });
        lane.reclaim.execution = executionId;
        save();
      }
      break;
    }
    case 'lane-ask': {
      const { binding, reclaim } = lane;
      output('body', [`${laneLabel(lane)}（${where(lane)}后端项目 ${binding.backendProjectId} @ ${binding.backendCommit}，空间 ${binding.space}）回收失败，第 ${reclaim.attempts} 次：${reclaim.lastError}`,
        reclaim.run ? `回收运行：coda://workflow-runs/${reclaim.run}` : '', '泳道仍记为待回收，不会当作已收。'].filter(Boolean).join('\n'));
      break;
    }
    // 「重试」回到回收循环再收这一条；「先保留待回收」写明理由，本轮跳过它续接原路线，下一个回收点再试。
    case 'lane-stuck': {
      const { choice, note = '' } = JSON.parse(env.RESPONSE || '{}');
      if (choice === 'keep') {
        if (!note.trim()) { output('feedback', '先保留待回收必须在备注中写理由。'); output('route', 'stuck'); break; }
        lane.deferred = { reason: note.trim(), at: new Date().toISOString() };
        if (!ledger.laneLoop.skipped.includes(attempt)) ledger.laneLoop.skipped.push(attempt);
        save();
      }
      output('feedback', '');
      output('route', 'next');
      break;
    }
  }
}

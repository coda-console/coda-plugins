// 受管泳道（README「受管泳道」）：需求交付（deliver.mjs）与独立监督开发（develop.mjs）共用的绑定核对与登记、合一设备验收卡的字段、owner 回收循环。
// 台账是调用方的 deliver.json / develop.json（形状见 deliver-lib 的泳道台账），这里原地改传入的台账，由调用方落盘。
import { canonical, fieldsProblem, laneBindingProblem, nextReclaim, recordReclaim, registerLane, releaseLanes } from './deliver-lib.mjs';
import { lastFailure, trySelf } from './shared.mjs';

const isTrue = value => value === true || value === 'true';
export const laneOf = (ledger, attemptId) => (ledger.lanes ?? []).find(lane => lane.binding?.attemptId === attemptId);
export const laneLabel = lane => `泳道 ${lane.binding?.attemptId ?? '（绑定缺失）'}`;

// 安装卡上勾了「登记受管泳道」时填的绑定：LaneBinding v1，属主是 owner（原因里称作 who）、attemptId 是本轮签发的，
// 绑定 heads 里凡是 heads（要验收的 [{ repo, commit }]，仓库不分大小写）列出的仓库，commit 都要一致（原因里称作 headName）；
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
  for (const head of binding.heads) {
    const expected = heads.find(h => h.repo.toLowerCase() === head.repo.toLowerCase());
    if (expected && expected.commit !== head.commit) return { error: `${head.repo} 的 commit ${head.commit} 不是${headName} ${expected.commit}` };
  }
  return { binding };
}
// 安装卡答复里的绑定：勾了「登记受管泳道」就按 check（laneBindingOf 的参数）核对后登记到 stageId（同一份已登记过的是重放，不再登记）。
// 返回拒收的原因，没勾或登记了是 null。
export function registerAnswer(ledger, answer, stageId, check) {
  if (answer.options?.lane !== true) return null;
  const text = String(answer.inputs?.laneBinding ?? '').trim();
  const lane = text ? laneBindingOf(text, check) : { error: '勾了「登记受管泳道」却没有填绑定' };
  if (lane.error) return lane.error;
  const known = laneOf(ledger, lane.binding.attemptId);
  return known && canonical(known.binding) === canonical(lane.binding) ? null : registerLane(ledger, lane.binding, stageId).error ?? null;
}
export const laneRefusal = problem => `受管泳道绑定没有登记：${problem}。改正后重新答复；不需要泳道就不勾「登记受管泳道」。`;

// 合一的「设备验收」卡：本轮（attemptId）登记了 active 且合法的绑定时，先「进入验收」（加入泳道空间、打开泳道机器）再给出规范化的绑定；
// 本轮没登记就是空列表，卡和原来一样（上一轮还 active 的泳道不上卡，留在台账里等回收）。
export function laneFields(ledger, attemptId) {
  const lane = (ledger.lanes ?? []).find(l => l.binding?.attemptId === attemptId && l.state === 'active' && !laneBindingProblem(l.binding));
  if (!lane) return [];
  const { space, spaceName, network, machine } = lane.binding;
  return [{ type: 'operations', id: 'lane-entry-v1', label: '进入验收', steps: [
    { op: 'space.join', args: { id: space, name: spaceName, network } },
    { op: 'machine.open', args: { id: machine } }] },
  { type: 'code', id: 'lane-binding-v1', label: '泳道绑定', text: canonical(lane.binding) }];
}
// 设备验收卡的输出：fields（JSON）与卡上的提示 note；字段不合协议规范时 problem 是原因。
export function deviceCard(ledger, attemptId) {
  const fields = laneFields(ledger, attemptId);
  return { problem: fieldsProblem(fields, '设备验收'), fields: JSON.stringify(fields),
    note: fields.length ? '点「进入验收」进泳道；验收完在本卡（或新版客户端悬浮球上）选「通过 / 不行」。' : '' };
}

// 回收点：先按 release（{ stageId?, reason }）把 active 的泳道转为待回收，有要回收的就记下续接点（resume）进回收循环，返回 true；
// 台账里没有泳道时什么也不碰（不补出 lanes 字段），照原路线走。调用方落盘。
export function enterLanes(ledger, resume, release) {
  if (!ledger.lanes?.length) return false;
  releaseLanes(ledger, release);
  const pending = nextReclaim(ledger) !== null;
  if (pending) ledger.laneLoop = { resume, skipped: [] };
  return pending;
}

// 回收运行成功结束后的结果：run-workflows 的 runs（JSON）只有 { workflow, runId, state }，子运行的输出按 runId 读运行记录；
// 读不到或没报告实例已回收按失败记，绝不当作已收。返回 recordReclaim 的 outcome。
function reclaimOutcome(runs) {
  const run = JSON.parse(runs || '[]').find(r => r.workflow === 'preview-lane-reclaim')?.runId ?? null;
  const record = run && trySelf('run', { run }), found = record?.found === false ? null : record, outputs = found?.status?.outputs ?? {};
  const ok = found?.state === 'succeeded' && isTrue(outputs.instanceReclaimed);
  return ok ? { ok, run, instanceReclaimed: true, spaceDeleted: isTrue(outputs.spaceDeleted), spaceDeletionPending: isTrue(outputs.spaceDeletionPending) }
    : { ok, run, error: !run ? 'run-workflows 没有给出 preview-lane-reclaim 的子运行' : !found ? `读不到回收运行 ${run}` : `回收运行 ${run} 没有报告实例已回收（instanceReclaimed=${outputs.instanceReclaimed ?? '无'}）` };
}

// 回收循环的各步（流程图上 lane-next、lane-done、lane-error、lane-ask、lane-stuck 节点，环境变量 ATTEMPT、RUNS、RESPONSE）：
// 逐条在泳道的后端项目、提交上跑 preview-lane-reclaim；成功照实记下，失败仍待回收、交主 Agent 重试或写明理由先保留（本轮跳过），没有要收的就按续接点回到原路线。
// where(lane) 是失败卡上泳道所在（如「阶段 1.0，」）。save() 落盘，output 写步骤输出。
export function laneStep(action, ledger, { save, output, where }) {
  const env = process.env, attempt = env.ATTEMPT, lane = laneOf(ledger, attempt);
  switch (action) {
    // 下一条待回收的泳道（本轮先保留的跳过），交给 run-workflows；没有了就续接记下的路线。
    case 'lane-next': {
      const next = nextReclaim(ledger, ledger.laneLoop.skipped);
      save();
      if (!next) { output('route', ledger.laneLoop.resume); break; }
      output('route', 'reclaim');
      output('attempt', next.lane.binding.attemptId);
      output('project', next.project);
      output('commit', next.commit);
      output('inputs', JSON.stringify(next.inputs));
      break;
    }
    case 'lane-done': {
      if (lane.state !== 'reclaim-pending') { output('route', 'next'); break; }
      const outcome = reclaimOutcome(env.RUNS);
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

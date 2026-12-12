// 持有机执行。运行产物只保留轮次引用、投影和核验过的提交，不保存原始计划或 CLI 输出。
import { initAcceptance, parseInstallNote, repoKey } from './acceptance.mjs';
import { down, prepare, projectCard, supportsConstructedRepo, up } from './constructed-acceptance.mjs';

const env = process.env;
const ref = ({ stageId, roundId }) => ({ ownerRunId: env.GITHUB_RUN_ID, stageId, roundId });

// 旧版本也用过空队列驱动独立 App 的回收。只在有旧泳道记录或未处理的队列时保护原运行。
export function checkAcceptanceRestart(state) {
  if (state?.lanes?.length || state?.laneLoop?.queue?.length) {
    throw new Error('已有旧验收记录，请在原版本中完成回收。未改动运行记录。');
  }
}

// 在安装卡决定去向，避免无可核验提交的计划作废旧验收或触发回收。
export function constructedRepoError(repos) {
  return repos.some(repo => supportsConstructedRepo(repoKey(repo))) ? ''
    : '构造式验收需要至少一个来自 coda-console/coda 或 coda-console/coda-client 的待验提交。请改用普通验收清单，或自行安装后选「已装好」。';
}

export async function prepareRound(state, members, stageId) {
  const { constructed, error } = parseInstallNote(JSON.parse(env.PREVIEW).note, { mode: 'manifest' });
  if (!constructed) throw new Error(error || '缺少构造式验收计划');
  const heads = members.map(({ repo, commit }) => ({ repo: repoKey(repo), sha: commit }));
  const input = { ...constructed, ownerRunId: env.GITHUB_RUN_ID, stageId, runAttempt: Number(env.GITHUB_RUN_ATTEMPT ?? 1), heads,
    targets: constructed.targets.map(t => ({ ...t, deviceGroup: env.DEVICE_GROUP || null })) };
  if (state.constructed && state.constructed.stageId !== stageId) await closeRound(state);
  let ledger = await prepare(input);
  if (ledger.needsReclaim) {
    state.constructed = ref(ledger.previous);
    await closeRound(state);
    ledger = await prepare(input);
    if (ledger.needsReclaim) throw new Error('旧轮次尚未回收');
  }
  // 同阶段能重新建账，说明旧轮已经由 down 或定时清理收完。
  for (const old of Object.values(state.rounds ?? {})) if (old.stageId === stageId) delete state.rounds[old.roundId];
  delete state.cleanup;
  state.constructed = ref(ledger);
}

export async function installRound(state, members, stage) {
  const key = ref(state.constructed);
  const { targets, heads: frozen } = await up(key);
  if (stage !== key.stageId || frozen.length !== members.length || !members.every(m => frozen.some(h => h.repo === repoKey(m.repo) && h.sha === m.commit))) {
    throw new Error('阶段或冻结提交已变');
  }
  const card = await projectCard(key);
  const installed = members.filter(m => card.installed.some(h => h.repo === repoKey(m.repo) && h.sha === m.commit));
  if (!installed.length) throw new Error('回执未证明安装了待验提交');
  const lines = card.markdown.split('\n');
  const items = card.items.map(({ itemId, targetLabel }, i) => ({ itemId, target: targetLabel, guide: lines[i] + '\n' + lines.at(-1) }));
  const installedText = installed.map(m => m.repo + ' ' + m.commit).join('\n');
  const heads = stage ? members.map(({ repo, commit }) => ({ repo, commit })) : [members[0].commit];
  state.acceptance = { ...initAcceptance({ heads, installedText, items }), stage, installed, roundId: card.roundId, planDigest: card.planDigest,
    receipts: targets.map(({ itemId, attemptId, bundleId, commits }) => ({ itemId, attemptId, bundleId, commits })) };
}

export async function closeRound(state, { all = false, retryPending = true } = {}) {
  const rounds = all ? { ...state.rounds } : {};
  if (state.constructed) rounds[state.constructed.roundId] = state.constructed;
  for (const round of Object.values(rounds)) {
    const key = ref(round);
    const result = await down(key, { ifPresent: true, retryPending });
    if (result.complete) {
      if (state.rounds) delete state.rounds[key.roundId];
    } else {
      const pending = result.targets.filter(t => t.state === 'pending_uninstall').map(t => t.targetLabel);
      const message = pending.length ? pending.join('、') + ' 待卸载（pending_uninstall），重连后自动重试' : '回收未完成，等待自动重试';
      (state.rounds ??= {})[key.roundId] = { ...key, message };
    }
  }
  delete state.constructed;
}

// 换计划由 prepareRound 按摘要复用或先收后建。其余出口只保存回收后的去向，和原决定一起落盘。
// 交付阶段最后一个成员合并时已经回收，完成时由 summary 报告仍待卸载的设备。
const closeAll = resume => ['abandon', 'stop', 'merged', 'cancel'].includes(resume);
export function cleanupRoute(state, resume, direct = resume) {
  if (!state.constructed && !(closeAll(resume) && Object.keys(state.rounds ?? {}).length)) return direct;
  if (state.cleanup?.resume !== resume) state.cleanup = { resume };
  return 'cleanup';
}

// 完成的是这一步的回收请求。待卸载记录仍由后续收尾或定时清理重试，重放本步不重复下发。
export async function finishCleanup(state) {
  const { cleanup } = state;
  if (!cleanup) throw new Error('没有待执行的验收回收步骤');
  if (!cleanup.finished) {
    await closeRound(state, { all: closeAll(cleanup.resume) });
    cleanup.finished = true;
  }
  return cleanup.resume;
}

// 失败边界补收本轮未处理的目标。取消是单独的收尾决定，连同其他阶段的未结记录一起处理。
export async function cleanupInterrupted(state, action) {
  if (action === 'acceptance-cancel') {
    if (cleanupRoute(state, 'cancel') !== 'cleanup') return false;
    await finishCleanup(state);
  } else {
    await closeRound(state, { retryPending: false });
  }
  return true;
}

export const cleanupText = state => Object.values(state.rounds ?? {}).map(r => '⚠️ 验收 ' + r.roundId + '：' + r.message).join('\n');

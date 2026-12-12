// 持有机执行。运行产物只保留轮次引用、投影和核验过的提交，不保存原始计划或 CLI 输出。
import { initAcceptance, parseInstallNote, repoKey } from './acceptance.mjs';
import { down, prepare, projectCard, supportsConstructedRepo, up } from './constructed-acceptance.mjs';

const env = process.env;
const ref = ({ stageId, roundId }) => ({ ownerRunId: env.GITHUB_RUN_ID, stageId, roundId });

// 在安装卡决定去向，避免无可核验提交的计划作废旧验收或触发回收。
export function constructedRepoError(repos) {
  return repos.some(repo => supportsConstructedRepo(repoKey(repo))) ? ''
    : '构造式验收需要至少一个来自 coda-console/coda 或 coda-console/coda-client 的待验提交。请改用普通验收清单，或自行安装后选「已装好」。';
}

export async function prepareRound(state, members, stageId) {
  const { constructed } = parseInstallNote(JSON.parse(env.PREVIEW).note, { mode: 'manifest' });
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
  const items = card.items.map(({ itemId, targetLabel }, i) => ({ itemId, target: targetLabel, guide: lines[i] + '\n' + lines.at(-1), lane: false }));
  const installedText = installed.map(m => m.repo + ' ' + m.commit).join('\n');
  const heads = stage ? members.map(({ repo, commit }) => ({ repo, commit })) : [members[0].commit];
  state.acceptance = { ...initAcceptance({ heads, installedText, items }), stage, installed, roundId: card.roundId, planDigest: card.planDigest,
    receipts: targets.map(({ itemId, attemptId, bundleId, commits }) => ({ itemId, attemptId, bundleId, commits })) };
}

export async function closeRound(state, all = false) {
  const rounds = all ? Object.values(state.rounds ?? {}) : [];
  if (state.constructed) rounds.push(state.constructed);
  for (const round of rounds) {
    const key = ref(round);
    const result = await down(key, { ifPresent: true });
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

export const needsCleanup = (state, resume) => resume !== 'prepare' && (state.constructed ||
  ['abandon', 'stop'].includes(resume) && Object.keys(state.rounds ?? {}).length);

export const cleanupText = state => Object.values(state.rounds ?? {}).map(r => '⚠️ 验收 ' + r.roundId + '：' + r.message).join('\n');

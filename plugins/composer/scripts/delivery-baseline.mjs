// 环境的冻结提交属于工作区。交付只在首次扫描时确认哪些差异已经进过目标分支。
import { execFileSync } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { ownEnv } from './shared.mjs';

const read = (file, args, env) => execFileSync(file, args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env, timeout: 10_000,
}).trim();

function workspaceOf(snapshot) {
  const id = process.env.CODA_THREAD_ID;
  if (!id) return null;
  try {
    const w = JSON.parse(read('coda', ['query', 'coda/thread@1', id, 'workspace']));
    if (w.state === 'ready' && w.project.id === snapshot.entryProjectId && isAbsolute(w.path) && Array.isArray(w.members)) return w;
  } catch { /* 没有 workspace 查询或读不到时保留原检查。 */ }
}

// 本地的 origin 只用来找候选。即使 squash 换了提交号，也能用整棵树在目标分支的主线上找到落点。
// 最后向 GitHub 核实候选仍是指定分支的祖先，不能仅凭一个本地引用就排除待交付改动。
function landed(workspace, m) {
  if (!workspace?.members.includes(m.mount) || m.mount === '.' || m.mount === '..' || /[/\\]/.test(m.mount)) return null;
  const parts = /^([a-z0-9][a-z0-9.-]*)\/([\w.-]+\/[\w.-]+)$/i.exec(m.repo);
  if (!parts || m.branch !== m.expectedBranch) return null;
  const [, host, repo] = parts;
  const env = { ...ownEnv(), GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' };
  const git = (...args) => read('git', ['-C', join(workspace.path, m.mount), ...args], env);
  const api = (path, jq) => read('gh', ['api', '--hostname', host, `repos/${repo}/${path}`, '--jq', jq], { ...env, GH_REPO: m.repo });
  try {
    const tip = git('rev-parse', '--verify', 'refs/remotes/origin/' + m.baseRef + '^{commit}');
    const fork = git('merge-base', m.head, tip);
    const [tree, forkTree] = git('rev-parse', m.head + '^{tree}', fork + '^{tree}').split('\n');
    // 同步主干产生的本地合并提交可以和共同祖先同树。不能往共同祖先之前找，否则会误吞主动回退的改动。
    let candidate = fork;
    if (tree !== forkTree) {
      const history = git('log', '--first-parent', '--format=%H %T', fork + '..' + tip, '--');
      const match = history.split('\n').find(line => line.endsWith(' ' + tree));
      candidate = match?.split(' ')[0];
      if (!candidate) {
        // squash 时主干还合了其他内容，整棵树对不上。只认已合并 PR 的最终 head，不能只看它包含过这个提交。
        const pulls = JSON.parse(api(`commits/${m.head}/pulls`,
          '[.[] | select(.merged_at != null) | {head: .head.sha, repo: .base.repo.full_name, base: .base.ref, commit: .merge_commit_sha}]'));
        candidate = pulls.find(p => p.head === m.head && p.repo.toLowerCase() === repo.toLowerCase() && p.base === m.baseRef)?.commit;
      }
    }
    if (!/^[a-f0-9]{40}$/.test(candidate)) return null;
    const target = encodeURIComponent('refs/heads/' + m.baseRef);
    const ancestor = api(`compare/${candidate}...${target}?per_page=1`, '.merge_base_commit.sha');
    return ancestor === candidate ? candidate : null;
  } catch { return null; }
}

export function scanBaseline(plan, snapshot) {
  const { members } = snapshot;
  if (!plan.initial) {
    const candidates = members.filter(m => m.disposition === 'ready');
    const workspace = candidates.length && workspaceOf(snapshot);
    plan.baseline = [];
    for (const m of candidates) {
      const commit = landed(workspace, m);
      if (!commit) continue;
      const { mount, repo, projectId, baseRef, frozenCommit, head } = m;
      plan.baseline.push({ mount, repo, projectId, baseRef, frozenCommit, head, commit });
    }
    plan.initial = members.filter(m => m.disposition === 'blocked' ||
      (m.disposition === 'ready' && !plan.baseline.some(b => b.mount === m.mount))).map(m => m.mount);
  }
  // 重扫不能把本轮的新提交吸收到起点里。见过变动或阻塞，之后即使切回同一提交也不再自动排除。
  for (const b of plan.baseline ?? []) {
    const m = members.find(m => m.mount === b.mount);
    if (m?.disposition !== 'ready' || m.repo !== b.repo || m.projectId !== b.projectId || m.baseRef !== b.baseRef ||
        m.frozenCommit !== b.frozenCommit || m.head !== b.head || m.branch !== m.expectedBranch) b.changed = true;
  }
}

// 原始快照原样留作核对。只在交付读到它时，统一换算展示、范围选择、成员交接和登记使用的状态。
export function deliveryMembers(plan, members) {
  if (!plan?.baseline?.length) return members;
  return members.map(m => {
    const b = plan.baseline.find(item => item.mount === m.mount);
    if (!b || m.disposition === 'blocked') return m;
    if (!b.changed) return { ...m, disposition: 'already-merged' };
    // 新提交恰好撤回到工作区创建时的内容，相对本次交付起点仍有改动。
    if (m.disposition === 'no-net-change') return { ...m, disposition: m.reasons.length ? 'blocked' : 'ready' };
    return m;
  });
}

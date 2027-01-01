// 会话的多仓改动清单（session-environment-changes）：校验、认成员、在本机找它的工作树。composer 与 canon 两份逐字节相同。
// 两种会话并存，各收各的清单，不互相换算：v1 是按目录开的多仓工作树（checkoutId，成员按目录与项目认，没有仓实例），v2 是环境的工作区（workspaceId，成员按仓实例认）。
// 环境的冻结提交属于工作区。交付只在首次扫描时确认哪些差异已经进过目标分支。
import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { ownEnv } from './shared.mjs';

const read = (file, args, env) => execFileSync(file, args, {
  encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env, timeout: 10_000,
}).trim();

// 按写明的版本校验：没写版本和不认识的版本都直接拒绝，不按别的格式猜。没有问题是空串。
async function snapshotProblem(snapshot) {
  const version = snapshot?.version;
  if (version !== 1 && version !== 2) return `环境改动清单须是 v1 或 v2，实际收到的${version === undefined ? '没有写版本' : `是 ${JSON.stringify(version)}`}。没有按别的格式去读`;
  const { environmentChangesProblem, environmentChangesV2Problem } = await import('@coda-console/protocol/workflow');
  const problem = (version === 1 ? environmentChangesProblem : environmentChangesV2Problem)(snapshot);
  return problem ? `环境改动清单不合规范：${problem}` : '';
}
// 刚从宿主读到的清单，原样给回，落盘的也是它。返回 { snapshot } 或 { error }。
export async function readSnapshot(text) {
  let snapshot;
  try { snapshot = JSON.parse(text); } catch { return { error: '环境改动清单不是 JSON' }; }
  const error = await snapshotProblem(snapshot);
  return error ? { error } : { snapshot };
}
// 上次扫描落盘、这一步又读回来的清单：坏了时返回给人看的原因，由调用方当作还没读到环境，不拿它往下算。
export async function restoredProblem(snapshot) {
  const problem = await snapshotProblem(snapshot);
  return problem && `上次扫描留下的清单不能接着用，请选「重新扫描」：${problem}`;
}
// 核对过的清单里的成员，换成两版共用的样子：交付资格都在 delivery 里。v1 的 mapping、candidates、disposition、reasons 原样留着，也不给它编仓实例。
export const boardOf = ({ version, members }) => version === 1 ? members.map(m => ({ ...m, delivery: { state: m.disposition, reasons: m.reasons } })) : members;

// —— 同一个工作区 ——
// 清单或台账说的是哪一个：v1 认 checkoutId，v2 认工作区与环境。认不出，或两种都写了，是空串。
const isId = value => typeof value === 'string' && value !== '';
export function placeOf(found) {
  const { checkoutId, workspaceId, environmentId } = found ?? {};
  if (isId(checkoutId)) return workspaceId || environmentId ? '' : `目录会话的工作树 ${checkoutId}`;
  return isId(workspaceId) && isId(environmentId) ? `工作区 ${workspaceId}（环境 ${environmentId}）` : '';
}
// 一次交付只认一个工作区，两种会话的台账也不混用：同一个的清单才能接着用。不同时返回原因。
export const movedWorkspace = (was, now) => placeOf(was) === placeOf(now) ? '' : `工作区变了：台账来自${placeOf(was) || '认不出的工作区'}，现在是${placeOf(now)}。台账不能换到另一个工作区接着用，请重新发起交付`;
// 登记任务开头写给人看的一句。
export const placeText = snapshot => snapshot.version === 1 ? `${placeOf(snapshot)}，入口项目 ${snapshot.entryProjectId}。目录名都是相对工作树根的路径。`
  : `工作区 ${snapshot.workspaceId}，环境 ${snapshot.environmentId}。目录名都是相对工作区根的路径，仓之间没有主次。`;
// 读清单失败时，宿主是不是明说了会话没有工作区。工作区记录丢了、还没准备好、没有 worktree 都不算。
export const withoutWorkspace = error => error.includes('运行所属的会话没有冻结的环境');

// —— 目录名 ——
// 目录名是相对工作区根的路径，层目录名里可以有空格：清单里有的先整段认（长的优先），引号里的也是整段，其余按空白、逗号、顿号切开。
export function mountNames(text, members = []) {
  const mounts = members.map(m => m.mount).sort((a, b) => b.length - a.length), found = [];
  for (let rest = String(text ?? ''); (rest = rest.replace(/^[\s,，、]+/, ''));) {
    const quoted = /^(["'`])(.+?)\1(?=[\s,，、]|$)/.exec(rest), whole = mounts.find(mount => rest.startsWith(mount) && /^(?:[\s,，、]|$)/.test(rest.slice(mount.length)));
    const [taken, name = taken] = quoted ? [quoted[0], quoted[2]] : [whole ?? /^[^\s,，、]+/.exec(rest)[0]];
    found.push(name);
    rest = rest.slice(taken.length);
  }
  return [...new Set(found)];
}
// 目录名说的是哪个成员：写全的，或只写末尾几段、恰好只对上一个的。返回 { member } 或 { error }。
export function mountNamed(members, name) {
  const whole = members.find(m => m.mount === name), tail = whole ? [whole] : members.filter(m => m.mount.endsWith(`/${name}`));
  return tail.length === 1 ? { member: tail[0] } : { error: tail.length ? `${name} 对得上多个目录（${tail.map(m => m.mount).join('、')}），请写全` : `工作区里没有目录 ${name}` };
}
// 同一个目录（清单的成员、开工起点、核对过的范围之间比）：有仓实例的只认仓实例，v1 没有，认清单里不重复的目录名。绝不能拿两个都没有的仓实例相等当作同一个。
export const sameMount = (a, b) => a.instanceId || b.instanceId ? a.instanceId === b.instanceId : Boolean(a.mount) && a.mount === b.mount;
// 台账里的成员是不是这个仓：同一个目录，v1 还要是同一个项目。没记目录的（不是多仓会话的成员、旧版 v1 台账）只能凭项目认。
const projectOf = ({ projectId, ready }) => projectId ?? ready?.projectId ?? null;
export function sameRepository(a, b) {
  const project = projectOf(a) !== null && projectOf(a) === projectOf(b);
  return a.mount && b.mount ? sameMount(a, b) && (project || Boolean(a.instanceId)) : project;
}
// 卡上的短名：目录的最后一段，重名就写全。
// v1 的清单写了项目名，没重名就用它：入口的目录名恒是 self，看不出是哪个仓。
const projectName = ({ projectId, candidates = [] }) => candidates.find(({ id }) => id === projectId)?.name;
export const shortMount = (members, m) => {
  const { mount } = m, name = projectName(m), last = mount.split('/').at(-1);
  if (name && members.filter(other => projectName(other) === name).length === 1) return name;
  return members.filter(m => m.mount.split('/').at(-1) === last).length > 1 ? mount : last;
};

// —— 成员运行是哪个仓实例的 ——
// 运行记录只写项目，不写仓实例与目录。项目只放进来一份时就是它；放了好几份时只认能证明的：交接来的提交、交出的提交恰好是其中一份工作树停的提交。
// 证明不了、或对上不止一份就拒绝，不取第一个。返回 { member }（工作区里没有这个项目是 null）或 { error }。
export function memberOf(members, { projectId, head }, inputs) {
  const same = members.filter(m => m.projectId === projectId);
  if (same.length < 2) return { member: same[0] ?? null };
  const proven = same.filter(m => m.head && [head, inputs?.handoffHead].includes(m.head));
  return proven.length === 1 ? { member: proven[0] } : { error: `项目 ${projectId} 在工作区里有 ${same.length} 份（${same.map(m => m.mount).join('、')}），${
    proven.length ? '交出的提交对得上不止一份' : '交出的提交与哪一份工作树都对不上'}，分不清是哪一份的改动。请让要交付的那一份停在独有的提交上，照交接指引发起成员流程` };
}
// 交给成员流程之前还缺什么：v2 只在有净改动时才说没有项目、没有远端，没改动的仓另外看。v1 对不上项目时总写明是没有还是有歧义，不再补一个。
// v1 的本地入口没有远端，repo 写成 local-project:<项目>。
const remoteless = repo => repo === null || repo.startsWith('local-project:');
export const obstacles = ({ projectId, repo, delivery: { reasons } }) => [...new Set([...reasons, ...projectId === null && !reasons.includes('AMBIGUOUS_PROJECT') ? ['NO_PROJECT'] : [], ...remoteless(repo) ? ['NO_REMOTE'] : []])];
const REASONS = { NO_PROJECT: '没有登记成项目', AMBIGUOUS_PROJECT: '对得上不止一个项目', NO_REMOTE: '没有远端仓库，推不出去' };
export const reasonsText = reasons => reasons.map(reason => REASONS[reason] ? `${reason}（${REASONS[reason]}）` : reason).join('、');
// 项目有歧义的（v1）列出候选：流程不替人选。
export const candidatesText = ({ candidates = [] }) => candidates.length > 1 ? `。候选项目：${candidates.map(({ id, name }) => `${name}（${id}）`).join('、')}，请交用户确定` : '';

// —— 本机的工作树 ——
// 会话的各个工作树在本机的哪个目录下。返回 { root, mounts }（mounts 是宿主列出的目录名，v2 没有这一项）或 { root: null, problem }：任何一项对不上都不猜，原因由调用方写给人看。
export const workspaceRoot = snapshot => (snapshot.version === 1 ? checkoutRoot : environmentRoot)(snapshot);
// v1：目录会话经 coda/thread@1 的 workspace 问宿主，入口项目须是清单说的那个。
function checkoutRoot({ entryProjectId }) {
  const thread = process.env.CODA_THREAD_ID, no = problem => ({ root: null, problem });
  if (!thread) return no('这次运行不属于会话，问不到它的工作树');
  let found;
  try { found = JSON.parse(read('coda', ['query', 'coda/thread@1', thread, 'workspace'])); } catch { return no('读不到会话的工作树在哪'); }
  if (found?.state !== 'ready' || !isAbsolute(found.path ?? '') || !Array.isArray(found.members)) return no(`会话的多仓工作树还没就绪或已不在（${found?.state ?? '状态不明'}）`);
  if (found.project?.id !== entryProjectId) return no(`会话的项目是 ${found.project?.id ?? '（没有）'}，与清单的入口项目 ${entryProjectId} 不同`);
  try { return { root: realpathSync(found.path), mounts: found.members }; } catch { return no(`读不到会话的工作树 ${found.path}`); }
}
// v2：工作区会话没有给插件的路径查询（coda/thread@1 的 workspace 只答目录会话），所以先由本次运行的记录证明它在这个工作区、这个环境里，
// 再按宿主的状态目录找；里面的每个工作树另由 located 核对。
// 这里依赖宿主状态目录的布局，它不是协议的一部分：插件状态在 <状态目录>/plugins/<插件>（CODA_PLUGIN_STATE），工作区在 <状态目录>/workspaces/<工作区 ID>/<目录>。
// 宿主改了布局就会找不到：只是少排除已合入的提交、少写绝对路径，不会把没合入的当成合入。宿主给出查询路径的协议后换掉这一段。
function environmentRoot({ workspaceId, environmentId }) {
  const state = process.env.CODA_PLUGIN_STATE ?? '', no = problem => ({ root: null, problem });
  if (!isAbsolute(state) || basename(dirname(state)) !== 'plugins') return no(`插件的状态目录不是认得的位置（${state || '没有 CODA_PLUGIN_STATE'}），推不出工作区在哪`);
  if (!/^\w[\w-]*$/.test(workspaceId)) return no(`工作区 ID ${JSON.stringify(workspaceId)} 不能当目录名`);
  let run;
  try { run = JSON.parse(read('coda', ['self', 'run', JSON.stringify({ run: process.env.GITHUB_RUN_ID })])); } catch { return no('读不到本次运行的记录，证明不了它在这个工作区里'); }
  if (run?.local !== true) return no('本次运行不是这台机器的，工作区不在本机');
  if (run.spec?.workspace !== workspaceId || run.spec.environment !== environmentId) return no(`运行记录写的是工作区 ${run.spec?.workspace ?? '（没有）'}、环境 ${run.spec?.environment ?? '（没有）'}，与清单的 ${workspaceId}、${environmentId} 不同`);
  // 状态目录本身可以经软链接到达；它下面的 workspaces 和工作区目录不行：指到别处的不能证明是宿主放的那一份。
  let root;
  try { root = join(realpathSync(dirname(dirname(state))), 'workspaces'); } catch { return no(`读不到状态目录 ${dirname(dirname(state))}`); }
  for (const path of [root, join(root, workspaceId)]) {
    let found;
    try { found = lstatSync(path); } catch { /* 往下按没有这个目录处理 */ }
    if (!found?.isDirectory()) return no(found?.isSymbolicLink() ? `${path} 是软链接，不能证明是宿主放的那一份` : `没有目录 ${path}，或读不到它`);
  }
  return { root: join(root, workspaceId) };
}
const gitEnv = () => ({ ...ownEnv(), GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1' });
// 这个成员的工作树在哪（workspace 是 workspaceRoot 给的）：在宿主列出的目录里，路径上没有软链接、不出工作区根，是工作树的顶层，停在它自己的分支与清单说的提交上。证实不了是 null。
export function located({ root, mounts }, { mount, expectedBranch, head }) {
  if (!root || mounts && !mounts.includes(mount) || !mount.split('/').every(part => part && part !== '.' && part !== '..' && !part.includes('\\'))) return null;
  const path = join(root, mount);
  try {
    if (realpathSync(path) !== path) return null;
    // 不在顶层时会多出一行前缀。
    return read('git', ['-C', path, 'rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD', '--show-prefix'], gitEnv()) === `${head}\nrefs/heads/${expectedBranch}` ? path : null;
  } catch { return null; }
}
// 写进命令的目录：在本机证实得了就写绝对路径，否则是相对工作区根的路径。
export const quotedPath = path => /["$`\\]/.test(path) ? `'${path.replaceAll("'", "'\\''")}'` : `"${path}"`;

// 本地的 origin 只用来找候选。即使 squash 换了提交号，也能用整棵树在目标分支的主线上找到落点。
// 最后向 GitHub 核实候选仍是指定分支的祖先，不能仅凭一个本地引用就排除待交付改动。
function landed(workspace, m) {
  const parts = /^([a-z0-9][a-z0-9.-]*)\/([\w.-]+\/[\w.-]+)$/i.exec(m.repo ?? '');
  if (!parts || m.branch !== m.expectedBranch) return null;
  const path = located(workspace, m);
  if (!path) return null;
  const [, host, repo] = parts, env = gitEnv();
  const git = (...args) => read('git', ['-C', path, ...args], env);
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

// 收集任务里的一行：首次扫描为什么没有排除已合入的提交。没有问题是空的。
export const baselineLines = plan => plan?.baselineProblem ? ['', `首次扫描没能在本机核对哪些提交已经合入，有改动的目录都按待交付处理：${plan.baselineProblem}。其中有早已合入的，先向用户澄清，不要重复交付。`] : [];
export function scanBaseline(plan, snapshot, merged) {
  const members = boardOf(snapshot);
  // 合并后见过工作树离开合并时停的提交，之后即使切回来也不再当作没动过。手动交付（没有 plan）也要记。
  for (const member of merged) {
    if (members.find(m => sameRepository(m, member))?.head !== member.merge.worktreeHead) member.merge.left = true;
  }
  if (!plan) return;
  if (!plan.initial) {
    const candidates = members.filter(m => m.delivery.state === 'ready');
    const workspace = candidates.length ? workspaceRoot(snapshot) : { root: null };
    plan.baseline = [];
    // 找不到工作区就核对不了哪些改动已经合入：照待交付处理，原因留给收集任务写出来。
    if (workspace.problem) plan.baselineProblem = workspace.problem;
    for (const m of candidates) {
      const commit = landed(workspace, m);
      if (!commit) continue;
      const { instanceId, mount, repo, projectId, baseRef, frozenCommit, head } = m;
      plan.baseline.push({ instanceId, mount, repo, projectId, baseRef, frozenCommit, head, commit });
    }
    plan.initial = members.filter(m => m.delivery.state === 'blocked' ||
      (m.delivery.state === 'ready' && !plan.baseline.some(b => sameMount(b, m)))).map(m => m.mount);
  }
  // 重扫不能把本轮的新提交吸收到起点里。见过变动或阻塞，之后即使切回同一提交也不再自动排除。
  for (const b of plan.baseline ?? []) {
    const m = members.find(m => sameMount(m, b));
    if (m?.delivery.state !== 'ready' || m.mount !== b.mount || m.repo !== b.repo || m.projectId !== b.projectId || m.baseRef !== b.baseRef ||
        m.frozenCommit !== b.frozenCommit || m.head !== b.head || m.branch !== m.expectedBranch) b.changed = true;
  }
}

// 原始快照原样留作核对。只在交付读到它时，统一换算展示、范围选择、成员交接和登记使用的状态（delivery.state 多一种 already-merged）。
// members 是 boardOf 给的；v1 自己的 disposition 不跟着改。merged 是本交付已合并的成员（按合并顺序）：工作树停在这个仓最新合并的那个成员交出的提交或合并提交上，就没有待交付的改动。
export function deliveryMembers(plan, members, merged) {
  return members.map(m => {
    const { state } = m.delivery;
    if (state === 'blocked') return m;
    const b = plan?.baseline?.find(item => sameMount(item, m)), last = merged.findLast(member => sameRepository(member, m));
    if (b && !b.changed || last && [last.ready.head, last.merge.oid].includes(m.head)) return { ...m, delivery: { state: 'already-merged', reasons: [] } };
    // 从独立分支合并时工作树就停在这个提交上，之后没离开过：保留宿主的判断，原有的同树提交不是新的撤回。
    if (last && !last.merge.left && m.head === last.merge.worktreeHead) return m;
    // 新提交恰好撤回到工作区创建时的内容，相对本次交付起点或已合并的改动仍有改动。
    if ((b || last) && state === 'no-net-change') { const reasons = obstacles(m); return { ...m, delivery: { state: reasons.length ? 'blocked' : 'ready', reasons } }; }
    return m;
  });
}

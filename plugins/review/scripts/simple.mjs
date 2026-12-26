// Git and delivery steps shared by simple.bpmn and develop-reflect.bpmn: the
// branch the lead agent hands its change in on, and what it hands in pushed from there to the run's own branch and opened as
// one pull request, updated by every later change. What the run has seen so far — the report, the head pushed, the review,
// how many times the agent reworked its change for a review (`reworks`, never reset), a decision to let open findings through,
// what the user accepted on a device, what the agent is to change next — stays in the run's artifacts, every step's
// checkout being its own.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { down, prepare, projectCard, up } from './constructed-acceptance.mjs';
import { closeFences, detailsBlock } from './details.mjs';
import { ownerDecisions } from './owner-decisions.mjs';
import { RELEASE_REASON_MISSING, json, output, overdue, parsePrUrl, releaseReason } from './step.mjs';

const env = process.env, action = process.argv[2];
const selfReview = env.SELF_REVIEW === 'true';
// Not empty: this run is a member of that delivery (composer/deliver), which merges; it only gets its pull request ready.
const delivery = env.DELIVERY ?? '';
const flow = selfReview ? 'develop-reflect' : 'simple';
const statePath = join(env.CODA_ARTIFACTS, 'simple.json');
const run = (command, args, commandEnv = env) => execFileSync(command, args, { env: commandEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const git = (...args) => run('git', args);
const tryGit = (...args) => { const done = spawnSync('git', args, { encoding: 'utf8' }); return done.status === 0 ? done.stdout.trim() : null; };
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
const save = value => writeFileSync(statePath, JSON.stringify(value));
// What a review of a version left, and a decision to let its open findings through: not the next version's.
const forget = ({ review: _review, reviewOverride: _override, ...rest }) => ({ ...rest, reviewed: false });
// A delivery's version is gone, its review and checks with it: the next push starts the gates again, from the same commit too.
// The reworks counted so far stay: they are the run's, not the version's.
const renew = state => ({ ...forget(state), head: '', deviceHead: '', gate: undefined, ready: undefined });
// How many times the agent reworked its change for a review: it chose 「已修改」 (`pendingRework`, the head then) and a new commit was
// pushed after it. Counted on, never reset (an older run's state has none). From the third on, every review still asking for changes
// reminds the agent, on its own card, that letting the open findings through with a reason is the default now (step.mjs `overdue`).
const reworksOf = state => Number(state.reworks) || 0;
// The decision to let the open findings through holds for the version it was made on only.
const overrideOf = state => state.reviewOverride && state.reviewOverride.head === state.head ? state.reviewOverride : null;
// memberReady's optional `reviewPass`: the version handed in was reviewed, at this very commit, and nothing the review asks for is open.
// `reviewed` does not say it: findings let through set it too.
const passedReview = ({ review }, head) => ['APPROVE', 'COMMENT'].includes(review?.decision) && review.head === head && !review.open.some(f => f.level === 'must');
const findingsText = list => list.map(f => `- ${f.id ? `${f.id} ` : ''}${f.title}${f.location ? `（\`${f.location}\`）` : ''}`).join('\n');
// What the agent is asked to change: kept for the next 「修改后答复」 (`problem`).
const ask = (value, text) => { save({ ...value, feedback: text }); output('feedback', text); };

// What this plugin's module answers (main.mjs), as the process may ask: Coda's records, never its database.
const self = (name, input) => JSON.parse(run('coda', ['self', name, JSON.stringify(input)]));
const fail = text => { console.error(text); process.exit(1); };
// The run's own pull request is its own: it is opened as no session's, so the PR watch starts no other run for it.
const { CODA_THREAD_ID: _thread, ...withoutThread } = env;
const ownEnv = selfReview || delivery ? withoutThread : env;
const ghOwn = (...args) => run('gh', args, ownEnv);
const viewPr = (url, fields) => JSON.parse(ghOwn('pr', 'view', url, '--json', fields));

// The delivery is an active composer/deliver run of this machine.
function checkDelivery() {
  const found = self('run', { run: delivery });
  if (!found.local || found.plugin !== 'composer' || found.workflow !== 'deliver' || !['waiting', 'running'].includes(found.state))
    fail(`交付 ${delivery} 不是本机进行中的 composer/deliver 运行`);
}
// The change the delivery hands in: both parts or none, the commit named by the ref it was pushed under.
function handoff() {
  const ref = env.HANDOFF_REF ?? '', head = env.HANDOFF_HEAD ?? '';
  if (!ref !== !head) fail('handoffRef 与 handoffHead 须同时给出或同时留空');
  if (!ref) return null;
  if (!/^[0-9a-f]{40}$/.test(head)) fail(`handoffHead 须是 40 位小写十六进制：${head}`);
  if (ref !== `refs/heads/delivery/${delivery}/${head}`) fail(`handoffRef 须是 refs/heads/delivery/${delivery}/${head}：${ref}`);
  return { ref, head };
}
// The pull request is not followed by a run of its own already (another session's, a manual one): that one is shown, never cancelled.
function checkFollowers(url) {
  const { project } = self('run', { run: env.GITHUB_RUN_ID });
  const { runs } = self('pull-request-runs', { project, url: parsePrUrl(url).url });
  if (runs.length) fail(`PR ${url} 已有进行中的 pull-request 运行：${runs.map(({ id }) => `coda://workflow-runs/${id}`).join('、')}。先处理它（流程不会替你取消），再重跑这一步。`);
}
// Where the pull request is not the one asked for: its repository, number, target branch and head.
function mismatches(now, { url, base, head }) {
  const was = parsePrUrl(now.url), want = parsePrUrl(url);
  return [!was || `${was.host}/${was.repo}`.toLowerCase() !== `${want.host}/${want.repo}`.toLowerCase() ? `仓库 ${now.url}` : '',
    now.number !== Number(want.number) ? `编号 ${now.number}` : '', now.baseRefName !== base ? `目标分支 ${now.baseRefName}` : '',
    now.headRefOid !== head ? `提交 ${now.headRefOid}` : ''].filter(Boolean);
}
const expected = ({ url, base, head }) => { const want = parsePrUrl(url); return `应是 ${want.host}/${want.repo}#${want.number}、目标分支 ${base}、提交 ${head}`; };
// A merged pull request is the one asked for, and says the commit it merged.
function mergedProblem(now, expect) {
  if (now.state !== 'MERGED') return `PR ${expect.url} 没有合并（${now.state}）`;
  const wrong = [...mismatches(now, expect), now.mergeCommit?.oid ? '' : '没有合并提交'].filter(Boolean);
  return wrong.length ? `PR ${expect.url} 已合并，但与要合并的不符（${expected(expect)}）：${wrong.join('；')}` : '';
}
// The pull request is still aimed at the branch it was made for: nothing is written to, nor merged into, another. Whether the
// step is to stop: a delivery's version is void with its target (nothing it was checked or reviewed as stays; back on the right
// branch, the next push starts the gates again), another run fails.
function offTarget(url, now, base) {
  if (now === base) return false;
  const wrong = `PR ${url} 的目标分支现在是 ${now}，应是 ${base}：先在 GitHub 上把这个 PR 的目标分支改回 ${base}（gh pr edit ${url} --base ${base}）；合入 ${base} 解决不了。`;
  if (!delivery) fail(wrong);
  ask(renew(state), `${wrong}改回后再答复：流程重新推送，重跑项目检查、评审、合并前检查和 GitHub 检查。`);
  output('route', 'drift');
  return true;
}
// Which repository a pull request is opened and looked up on, gh works out from the remotes (an SSH alias it expands
// itself). With several it takes upstream, or what `gh repo set-default` chose; here it is always origin: in this process's
// environment only, after what GIT_CONFIG_* already gives Git (Coda passes its credentials that way), origin is recorded as
// gh's default repository and any other remote's record is blanked, origin last: gh reads a remote's name there only up to its
// first dot, `origin.mirror` as origin. Nothing is written to the repository's configuration.
// GH_REPO would come before the remotes, and GH_HOST drops the remotes of other hosts (origin's too), so both go. Coda's gh
// chooses the account by the same record.
function originEnv(base) {
  const { GH_REPO: _repo, GH_HOST: _host, ...out } = base, count = Number(base.GIT_CONFIG_COUNT) || 0;
  const remotes = [...git('remote').split('\n').filter(name => name !== 'origin'), 'origin'];
  remotes.forEach((name, i) => Object.assign(out, { [`GIT_CONFIG_KEY_${count + i}`]: `remote.${name}.gh-resolved`, [`GIT_CONFIG_VALUE_${count + i}`]: name === 'origin' ? 'base' : '' }));
  return { ...out, GIT_CONFIG_COUNT: String(count + remotes.length) };
}
const ghOrigin = (...args) => run('gh', args, originEnv(ownEnv));
// The run's own pull request already made on origin (a fork's of the same branch name is another's): by this lane into this base.
function ownPr({ lane, base }) {
  const found = JSON.parse(ghOrigin('pr', 'list', '--head', lane, '--base', base, '--state', 'open', '--json', 'headRefName,baseRefName,isCrossRepository,url,number'))
    .find(pr => !pr.isCrossRepository && pr.headRefName === lane && pr.baseRefName === base);
  return found?.url ?? '';
}

// origin's default branch, asked of Git: with several remotes gh may answer with upstream's.
const originHead = () => /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(git('ls-remote', '--symref', 'origin', 'HEAD'))?.[1]
  ?? fail('读不到仓库默认分支：git ls-remote --symref origin HEAD 没有给出 HEAD 指向的分支');
const target = () => env.BASE || originHead();

// 轮次只属于本运行。计划不能指定归属、冻结提交或绕过解析另选设备。
const round = roundId => ({ ownerRunId: env.GITHUB_RUN_ID, roundId });
function unsupportedRepo(repo) {
  return ['coda-console/coda', 'coda-console/coda-client'].includes(repo) ? ''
    : `该仓库（${repo}）暂不支持构造式验收，仅支持 coda-console/coda 与 coda-console/coda-client。`;
}

function frozenHead() {
  const repo = parsePrUrl(state.pr).repo.toLowerCase();
  const error = unsupportedRepo(repo);
  if (error) throw new Error(error);
  if (env.HEAD !== state.head || !/^[a-f0-9]{40}$/.test(env.HEAD))
    throw new Error('构造式验收需要与 PR 一致的 40 位小写十六进制提交');
  return { repo, sha: env.HEAD };
}

function acceptanceTarget(t) {
  const device = json('RESOLVED');
  if (!env.DEVICE_ID) {
    if (t.platform !== 'mac' || t.sshHost) throw new Error('远端 Mac 和 iOS 须填写登记的设备名');
    return { ...t, deviceGroup: null };
  }
  if (!device?.group || device.platform !== t.platform || (t.platform === 'mac' ? !device.sshHost : !device.udid)
    || (t.sshHost && t.sshHost !== device.sshHost) || (t.udid && t.udid !== device.udid))
    throw new Error('计划目标与登记设备不一致');
  return { ...t, targetLabel: device.name, deviceGroup: device.group, udid: device.udid || null, sshHost: device.sshHost || null };
}

async function reclaim() {
  let message = '';
  if (state.roundId) {
    const result = await down(round(state.roundId), { ifPresent: true });
    if (result.complete) delete state.roundId;
    else {
      const pending = result.targets.filter(t => t.state === 'pending_uninstall').map(t => t.targetLabel);
      message = pending.length ? pending.join('、') + ' 待卸载（pending_uninstall），重连后自动重试' : '验收环境回收未完成，等待自动重试';
    }
  }
  if (env.MERGED !== 'true') {
    delete state.acceptance;
    delete state.answer;
    state.deviceHead = '';
  }
  return message;
}

switch (action) {
  case 'lane': {
    // The agent that started the run names its branch (or works on its session's); given none, one is cut here from the
    // latest target for it, kept as it is when the run goes over this again. Only the branch: the agent opens its own
    // worktree on it, in the repository this step's checkout shares its branches with.
    // A delivery's change is handed in as one commit, fetched by its ref and checked against the commit it says: the branch is cut
    // from exactly that, whatever the session is on.
    const given = delivery ? (checkDelivery(), handoff()) : null;
    if (env.BRANCH && !given) { output('branch', env.BRANCH); output('made', 'false'); break; }
    const base = target(), branch = given ? `simple/${env.GITHUB_RUN_ID}` : `agent/${flow}-${env.GITHUB_RUN_ID}`;
    if (given) {
      git('fetch', '--quiet', 'origin', given.ref);
      if (git('rev-parse', 'FETCH_HEAD') !== given.head) fail(`${given.ref} 的提交不是 handoffHead ${given.head}`);
    } else git('fetch', '--quiet', 'origin', base);
    if (!tryGit('rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)) git('branch', '--no-track', branch, 'FETCH_HEAD');
    output('branch', branch);
    output('made', 'true');
    output('base', base);
    output('repo', dirname(git('rev-parse', '--path-format=absolute', '--git-common-dir')));
    break;
  }
  case 'push': {
    // The first time, before a pull request: the report the agent wrote, which heads the pull request and the approval card.
    const now = state ?? { base: target(),
      lane: `${flow}/${env.GITHUB_RUN_ID}`, head: '', pr: '', reviewed: false, reworks: 0, deviceHead: '' };
    if (!now.pr) now.report = (json('REPORT', {}).note ?? '').trim();
    // 解除了终态 PR 绑定的（priorPrs）仍在修改：推不上去时交回「修改后答复」，不是重写汇报。
    const back = now.pr || now.priorPrs ? 'fix' : 'report', branch = env.BRANCH;
    git('fetch', '--quiet', 'origin', now.base);
    const baseOid = git('rev-parse', 'FETCH_HEAD');
    const head = tryGit('rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
    if (!head) { ask(now, `读不到分支 ${branch}：请把改动提交到这个分支再答复。`); output('route', back); break; }
    if (git('rev-list', '--count', `FETCH_HEAD..${head}`) === '0') { ask(now, `分支 ${branch} 上没有比 ${now.base} 新的提交：请把改动提交到这个分支再答复。`); output('route', back); break; }
    if (head === now.head) { ask(now, `分支 ${branch} 上没有新的提交（还是 ${head}）：请修改并提交后再答复。`); output('route', 'fix'); break; }
    const comparison = selfReview ? git('merge-base', 'FETCH_HEAD', head) : null;
    // The run's own branch: force, the agent may have rebased its branch onto the latest target.
    git('push', '--quiet', '--force', '--no-follow-tags', 'origin', `${head}:refs/heads/${now.lane}`);
    // The pull request is titled as the first commit of the change says.
    const title = now.title || git('log', '--reverse', '--format=%s', `FETCH_HEAD..${head}`).split('\n')[0];
    // A delivery's gates (checks, review, premerge, GitHub's checks) are of this version of the target branch and of the head;
    // `ready` reads it again after them.
    // A review, and a decision to let its open findings through, are of the version they were made on: a push is a new version, reviewed
    // again (only what came after the commit reviewed last, outside a delivery; a delivery's whole). The reworks counted stay; the agent's
    // 「已修改」 counts one only now, when a new commit is pushed after it.
    const gate = { baseRefName: now.base, baseRefOid: baseOid, headRefOid: head };
    const { pendingRework, ...pushed } = forget(now), reworked = pendingRework !== undefined && pendingRework !== head;
    const next = { ...pushed, ...reworked ? { reworks: reworksOf(now) + 1 } : pendingRework !== undefined && { pendingRework }, head, title, feedback: '' };
    save(delivery ? { ...next, gate } : next);
    output('route', 'checks');
    output('feedback', '');
    output('head', head);
    output('lane', now.lane);
    if (comparison) output('comparison', comparison);
    break;
  }
  case 'failed': {
    const lines = (env.LINES ?? '').trim();
    ask(state, `${env.STEP}没通过，提交 ${state.head}。运行：coda://workflow-runs/${env.GITHUB_RUN_ID}，用 workflow_status 查看「${env.STEP}」调用的流程、失败的步骤和日志，查明原因修好。${lines ? `\n${lines}` : ''}`);
    break;
  }
  case 'problem':
    output('text', state.feedback);
    break;
  case 'reviewed': {
    // Asked for changes, the agent decides on its card: fix it (reviewed again), or let the open findings through with a reason. However many
    // reworks there were, the card is the agent's; from the third on it carries the reminder (`notice`).
    const review = json('REVIEW', {}), changes = review.decision === 'REQUEST_CHANGES', reworks = reworksOf(state);
    let open = [];
    try { open = Array.isArray(review.open) ? review.open : JSON.parse(review.open || '[]'); } catch { open = []; }
    save({ ...state, reviewed: !changes, reworks, review: { decision: review.decision, head: review.head, line: review.line ?? '', report: review.report ?? '',
      open: open.filter(f => f && typeof f.title === 'string').map(({ id = '', level = 'must', title, location = '', detail = '' }) => ({ id, level, title, location, detail })) } });
    output('route', changes ? 'answer' : 'passed');
    output('reworks', reworks);
    output('notice', changes && reworks >= 3 ? overdue(reworks) : '');
    break;
  }
  // 「处理评审意见」的答复（「暂不合并」由流程直接结束）：「已修改」记下当时的提交（pendingRework），推送出新提交时才算一轮返工，推不上去或
  // 没有新提交再答复都不多算；「不改，带问题放行」要写明理由（step.mjs releaseReason），记下主 Agent 的放行（reviewOverride，绑定当前提交，
  // 唯一的事实来源），之后只重跑检查、不再评审，PR 与批准卡写明是主 Agent 带着未关闭的必须修放行的。
  case 'answered': {
    const answer = json('ANSWER', {});
    if (answer.choice === 'kept') {
      const reason = releaseReason(answer);
      if (!reason) { output('route', 'answer'); output('feedback', RELEASE_REASON_MISSING); break; }
      const review = state.review;
      const verified = answer.responder?.kind === 'agent' && review?.decision === 'REQUEST_CHANGES' && review.head === state.head
        && review.open.length > 0 && review.open.every(f => f.level === 'must');
      save({ ...state, reviewed: true, reviewOverride: { by: 'agent', head: state.head, reworks: reworksOf(state), reason,
        openFindings: review?.open ?? [], ...verified && { verified: true } } });
      output('route', 'pr');
      output('feedback', '');
      break;
    }
    save({ ...state, pendingRework: state.head });
    output('route', 'push');
    output('feedback', '');
    break;
  }
  case 'pr': {
    // 紧凑 Markdown，PR 描述与批准卡共用：汇报原样在前（不解析、不补标题），评审与不改的理由用加粗的标签。
    const reflection = selfReview ? (env.REFLECTION ?? '').trim() : '';
    if (selfReview && !reflection) throw new Error('请写明自审与反思结论再交付。');
    // 带问题放行的是主 Agent（绝不写成用户）：放行的标签、未关闭的必须修与理由都写进 PR 正文和批准卡。
    const override = overrideOf(state);
    // 先读主 Agent 的意见：整段放在汇总最前面（原样保留段落、换行与编号），冗长的未关闭必须修收进默认收起的顶层 <details>（details.mjs）。
    const approval = delivery ? '由需求交付按你的预授权或最终批准合并' : '不会自动合并，请你确认是否合并';
    const released = override && [`### ⚠ 评审要求修改 · 主 Agent 带问题放行（已返工 ${override.reworks} 轮）\n还有 ${override.openFindings.length} 条必须修未关闭，是主 Agent 决定带着放行的，${approval}。`,
      `**主 Agent 的意见**\n${closeFences(override.reason)}`,
      override.openFindings.length ? detailsBlock(`未关闭的必须修（${override.openFindings.length} 条）`, findingsText(override.openFindings)) : ''].filter(Boolean).join('\n\n');
    const summary = [released, state.report, reflection && `### 自审与反思\n\n${reflection}`, state.review ? `**评审**：${state.review.line}` : ''].filter(Boolean).join('\n\n');
    const path = join(env.RUNNER_TEMP, 'pr.md');
    writeFileSync(path, [summary, state.review?.report ? detailsBlock('评审意见', state.review.report) : ''].filter(Boolean).join('\n\n'));
    // Self-review and a delivery own the entire PR lifecycle (ghOwn: no thread, so PR observation starts no other workflow).
    // One made by an earlier try of this step and not yet written down is the run's own: it is taken, not made twice.
    if (state.pr && offTarget(state.pr, viewPr(state.pr, 'baseRefName').baseRefName, state.base)) break;
    const open = state.pr || ownPr(state);
    const pr = open ? (ghOwn('pr', 'edit', open, '--body-file', path), open)
      : ghOrigin('pr', 'create', '--base', state.base, '--head', state.lane, '--title', state.title, '--body-file', path);
    save({ ...state, pr });
    output('url', pr);
    output('head', state.head);
    output('review', String(!selfReview && !state.reviewed));
    output('device', String(env.DEVICES === 'true' && !delivery && state.deviceHead !== state.head));
    output('summary', summary);
    output('overridden', String(Boolean(override)));
    break;
  }
  case 'acceptance-prepare': {
    const { note } = json('PREVIEW', {});
    let manifest;
    try { manifest = JSON.parse(note); } catch {
      if (/^\s*\{[\s\S]*"constructed"\s*:/.test(note)) throw new Error('构造式计划须是合法 JSON');
    }
    if (!Object.hasOwn(manifest ?? {}, 'constructed')) {
      if (state.roundId) { await reclaim(); save(state); }
      output('roundId', '');
      break;
    }
    const plan = manifest.constructed;
    if (Object.keys(manifest).length !== 1 || Object.keys(plan).some(k => !['targets', 'network', 'egress'].includes(k)))
      throw new Error('constructed 须单独提交，不能同时使用 lane');
    const input = { ownerRunId: env.GITHUB_RUN_ID, runAttempt: Number(env.GITHUB_RUN_ATTEMPT ?? 1),
      heads: [frozenHead()], targets: plan.targets.map(acceptanceTarget), egress: plan.egress, network: plan.network };
    let ledger = await prepare(input);
    if (ledger.needsReclaim) {
      state.roundId = ledger.previous.roundId;
      save(state);
      if (!(await down(round(state.roundId), { ifPresent: true })).complete) throw new Error('旧轮次尚未回收');
      ledger = await prepare(input);
      if (ledger.needsReclaim) throw new Error('验收轮次已变');
    }
    save({ ...state, roundId: ledger.roundId, deviceHead: '', acceptance: undefined, answer: undefined });
    output('roundId', ledger.roundId);
    break;
  }
  case 'acceptance-up': {
    const { repo, sha } = frozenHead();
    if (state.roundId !== env.ROUND_ID) throw new Error('验收轮次已变');
    const ref = round(state.roundId);
    await up(ref);
    const card = await projectCard(ref);
    if (!card.installed.some(h => h.repo === repo && h.sha === sha)) throw new Error('回执未证明安装了待验提交');
    save({ ...state, acceptance: card });
    output('markdown', card.markdown);
    break;
  }
  case 'acceptance-down':
  case 'acceptance-failed': {
    if (action === 'acceptance-down' && !state?.roundId && !state?.deviceHead) { output('cleanup', ''); break; }
    const message = await reclaim();
    if (action === 'acceptance-failed') state.feedback = (unsupportedRepo(parsePrUrl(state.pr).repo.toLowerCase())
      || '构造式验收未完成，请核对计划、冻结提交与安装回执。') + message;
    save(state);
    output('cleanup', message);
    break;
  }
  case 'accepted': {
    let answer;
    if (env.ROUTE !== 'changed' && (env.ROUND_ID || state.acceptance)) {
      if (state.answer && state.answer.roundId === env.ROUND_ID) {
        output('route', state.answer.route);
        break;
      }
      if (!env.ROUND_ID || env.ROUND_ID !== state.acceptance?.roundId || !state.acceptance.installed.some(h => h.sha === state.head))
        throw new Error('设备答复不属于当前验收轮次');
      answer = { roundId: env.ROUND_ID, route: env.ROUTE === 'passed' ? 'premerge' : 'fix' };
    }
    if (env.ROUTE !== 'passed') await reclaim();
    if (answer) state.answer = answer;
    // 「已修改」 while installing: what changed is pushed again; 「不行」 on the device: the note and the files go back to the agent.
    if (env.ROUTE === 'changed') { save(state); output('route', 'push'); break; }
    if (env.ROUTE === 'failed') {
      const { note = '', attachments = [] } = json('DEVICE', {});
      const files = attachments.length ? `附件：\n${attachments.map(path => `- ${path}`).join('\n')}` : '';
      // 用户的卡不要求附言：没写意见也没附截图时只说不通过，不留空行和悬空的冒号。
      ask(state, [`设备验收不通过（提交 ${state.head}）${note.trim() || files ? '：' : '。'}`, note.trim() && note, files].filter(Boolean).join('\n'));
      output('route', 'fix');
      break;
    }
    save({ ...state, deviceHead: state.head });
    output('route', 'premerge');
    break;
  }
  case 'merge': {
    // The run's own branch goes with the merge; --repo keeps gh off the local branches of the step's checkout.
    const url = new URL(state.pr), repo = `${url.host}/${url.pathname.split('/').slice(1, 3).join('/')}`;
    // Merged: the next step (fast-forward-repo) is given the confirmed target branch, merge commit and repository (host/owner/name).
    const merged = commit => { output('route', 'merged'); output('commit', commit); output('branch', state.base); output('repo', repo); };
    const method = ['merge', 'rebase', 'squash'].includes(env.METHOD) ? env.METHOD : 'squash';
    // Before anything is written: merged already, it is read as merged; open, it is the one asked for, or it is left alone.
    const expect = { url: state.pr, base: state.base, head: state.head }, fields = 'state,mergeable,mergeCommit,number,url,baseRefName,headRefOid';
    const before = viewPr(state.pr, fields);
    if (before.state === 'MERGED') {
      const wrong = mergedProblem(before, expect);
      if (wrong) fail(wrong);
      merged(before.mergeCommit.oid); break;
    }
    if (before.state !== 'OPEN') fail(`PR ${state.pr} 是 ${before.state}，没有合并`);
    const off = mismatches(before, expect);
    if (off.length) fail(`PR ${state.pr} 与要合并的不符（${expected(expect)}），没有合并：${off.join('；')}`);
    const done = spawnSync('gh', ['pr', 'merge', state.pr, '--repo', repo, `--${method}`, '--match-head-commit', state.head, '--delete-branch'], { encoding: 'utf8' });
    process.stdout.write(done.stdout ?? ''); process.stderr.write(done.stderr ?? '');
    const now = viewPr(state.pr, fields);
    if (now.state === 'MERGED') {
      const wrong = mergedProblem(now, expect);
      if (wrong) fail(wrong);
      merged(now.mergeCommit.oid); break;
    }
    if (now.state === 'OPEN' && now.mergeable === 'CONFLICTING') {
      ask(state, `PR ${state.pr} 与目标分支 ${state.base} 有冲突，没有合并。把最新的 ${state.base} 合入分支 ${env.BRANCH}，解决冲突、跑相关检查后提交；之后重跑项目检查、合并前检查，再请用户批准。`);
      output('route', 'conflict');
      break;
    }
    console.error(`没有合并 ${state.pr}：${(done.stderr || done.stdout || '').trim().split('\n').at(-1) || now.state}`);
    process.exit(done.status || 1);
  }
  case 'ready': {
    // After the gates: the version they ran on is still the pull request's, and nothing else follows it. A delivery, not this run,
    // merges: what it is given is the version, the pull request and the checks.
    const parsed = parsePrUrl(state.pr), gate = state.gate;
    checkFollowers(state.pr);
    const now = viewPr(state.pr, 'state,baseRefName,baseRefOid,headRefOid');
    if (now.state !== 'OPEN') fail(`PR ${state.pr} 不是开着的（${now.state}）`);
    if (offTarget(state.pr, now.baseRefName, state.base)) break;
    const moved = [['目标分支的提交', gate.baseRefOid, now.baseRefOid], ['PR 的提交', gate.headRefOid, now.headRefOid]].filter(([, was, is]) => was !== is);
    if (moved.length) {
      ask(renew(state), `检查、评审期间版本变了，之前的检查和评审不算数：${moved.map(([what, was, is]) => `${what} ${was} → ${is}`).join('；')}。把最新的 ${state.base} 合入分支 ${env.BRANCH}（有冲突就解决）、跑相关检查后提交再答复；流程重新推送，重跑项目检查、评审、合并前检查和 GitHub 检查。`);
      output('route', 'drift');
      break;
    }
    const attempt = (state.attempt ?? 0) + 1;
    const ready = { v: 1, delivery, source: 'simple', runId: env.GITHUB_RUN_ID, attempt, projectId: self('run', { run: env.GITHUB_RUN_ID }).project,
      repo: `${parsed.host}/${parsed.repo}`, pr: { number: Number(parsed.number), url: parsed.url }, base: state.base, checkedBase: now.baseRefOid, head: now.headRefOid,
      method: ['merge', 'rebase', 'squash'].includes(env.METHOD) ? env.METHOD : 'squash',
      checks: { checkRuns: json('CHECK_RUNS', []), premergeRuns: json('PREMERGE_RUNS', []), githubHead: now.headRefOid } };
    ready.ownerDecisions = ownerDecisions(ready.head, [...ready.checks.checkRuns, ...ready.checks.premergeRuns], run => self('run', { run }));
    // 这一版是主 Agent 带着未关闭的必须修放行的：附上放行记录（可选字段，旧版交付不认也不影响 v1 的其余字段）。
    const override = overrideOf(state);
    if (override) ready.reviewOverride = { by: 'agent', reworks: override.reworks, reason: closeFences(override.reason), openFindings: override.openFindings };
    if (override?.verified && override.head === ready.head) ready.overrideReview = { head: ready.head, kind: 'simple' };
    if (passedReview(state, now.headRefOid)) ready.reviewPass = { head: now.headRefOid, kind: 'simple' };
    const { acknowledged: _acknowledged, ...current } = state;
    save({ ...current, attempt, ready });
    output('route', 'ready');
    output('memberReady', JSON.stringify(ready));
    break;
  }
  // The delivery asks for the version back: its note is what to change, and nothing of the review or the checks stays.
  case 'revise':
    ask(renew(state), `交付要求修改：${(json('REVISE', {}).note ?? '').trim()}`);
    break;
  // The delivery says the pull request is merged: it is only read, here, never merged, and the merged hook is not run.
  // Merged as handed in (repository, number, target branch, head, merge commit): done. Still open as handed in (target branch,
  // head; the target branch merely moving on does not count): not merged yet, back to waiting for the delivery (retry), the version
  // still the delivery's. Open but moved, closed, or merged as something else: the version is void with its review and checks,
  // back to the agent with why (revise).
  case 'acknowledged': {
    // Voided already (the version is gone with ready): a replay goes the same way.
    if (!state.ready && state.acknowledged === 'revise') { output('route', 'revise'); output('feedback', ''); break; }
    const { ready } = state, expect = { url: ready.pr.url, base: ready.base, head: ready.head };
    checkFollowers(state.pr);
    const now = viewPr(ready.pr.url, 'state,number,url,baseRefName,baseRefOid,headRefOid,mergeCommit');
    const off = now.state === 'OPEN' ? mismatches(now, expect) : [];
    const wrong = now.state === 'OPEN' ? off.length && `PR ${expect.url} 还开着，但与交付的版本不符（${expected(expect)}）：${off.join('；')}` : mergedProblem(now, expect);
    if (!wrong && now.state === 'MERGED') {
      output('route', 'done');
      output('feedback', '');
      output('commit', now.mergeCommit.oid);
    } else if (!wrong) {
      output('route', 'retry');
      output('feedback', `PR ${expect.url} 还没合并（OPEN）：等交付统一合并后再选「确认已合并」。`);
    } else {
      // 已合并或已关闭的 PR 改不了、也合不进修正版：解除绑定（原地址留在 priorPrs），修好后的 pr 步骤为修正版另开新 PR。开着的沿用。
      const ended = now.state === 'MERGED' || now.state === 'CLOSED';
      const unbound = ended ? { pr: null, priorPrs: [...state.priorPrs ?? [], state.pr] } : {};
      ask({ ...renew(state), ...unbound, acknowledged: 'revise' }, `确认已合并核对未通过：${wrong}。${ended ? `原 PR ${state.pr} 已${now.state === 'MERGED' ? '合并' : '关闭'}，不再沿用，修好后另开新 PR。` : ''}已作废这次检查和评审，修好后答复：流程重新推送，重跑项目检查、评审、合并前检查和 GitHub 检查，再交出新的 memberReady。`);
      output('route', 'revise');
    }
    break;
  }
  default: throw new Error(`未知的简易开发步骤：${action}`);
}

// 需求运行（README.md「监督开发」）：一个需求一条需求分支 req/<运行 ID>，主 Agent 在「需求进行中」派块（piece，本运行调用的子运行）往里提改动，提交验收后需求分支开 PR 进目标分支。
// 每步的工作区都会回收；反馈与汇报暂存在本次运行的产物里。进度以 GitHub 为准：需求分支、已合并的块和需求分支进目标分支的 PR，从头重跑也接得上。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { closeFences, detailsBlock, escapeDetails } from './details.mjs';
import { waitForGitHubChecks } from './github-checks.mjs';
import { heterogeneousCheck, workerCommits } from './lead-review.mjs';
import { saveAtomic } from './deliver-lib.mjs';
import { cleanupText, closeRound, constructedRepoError, installRound, needsCleanup, prepareRound } from './acceptance-run.mjs';
import { applyAcceptanceVerdict, BACKEND_REPO, cardKey, currentAcceptanceCard, initAcceptance, managesProject, matchesAcceptanceHeads, memberMergedHooks, parseInstallNote, pendingReclaims,
  reclaimRequest, reclaimSummary, recordReclaim, releaseAllLanes, repoKey, retireActiveLanes, summarizeAcceptance, trackLane, UNVERIFIED_WARNING,
  validateApprovalWithAcceptance } from './acceptance.mjs';
import { agentArgs, areasAt, autoApproval, changes, checksText, clipReviewNote, command, declinedIn, fail, gh, ghOwn, git, mergedProblem, mergePr, openPr, originRepo, output, outputFilled, outputPicked, ownEnv, ownPr, parsePrUrl, prExpected, prIdentityProblems, prProblems, readContract, resumeText, reviewIndex, scopeViolations, talk } from './shared.mjs';

const env = process.env, action = process.argv[2];
const statePath = join(env.CODA_ARTIFACTS, 'develop.json');
// 契约模式（契约开发流程 develop-contract，README.md「契约开发」）：流程图传了环境变量 CONTRACT（不看它的值，空串也算，会在开工校验里报契约不合规范）；监督开发（develop）不传，各步与没有契约时一样。契约的解析与校验只在 shared.mjs 的 readContract，各步从这里取。
const contracted = 'CONTRACT' in env;
const configuredLead = !contracted && env.LEAD_DIRECT_REVIEW === 'true';
const contractOf = () => {
  const { contract, error } = readContract(env.CONTRACT);
  if (error) { console.error(`契约不合规范：${error}`); process.exit(1); }
  return contract;
};

// 本插件模块（main.mjs）经 `coda self` 回答的只读运行记录：步骤不碰数据库。
const self = (name, input) => JSON.parse(command('coda', ['self', name, JSON.stringify(input)]));
const stop = text => { console.error(text); process.exit(1); };
// 读不到时为 null、不让步骤失败：核对泳道的本机项目与回收运行的输出都是「可得才用」。
const trySelf = (name, input) => {
  const done = spawnSync('coda', ['self', name, JSON.stringify(input)], { encoding: 'utf8' });
  try { return done.status === 0 ? JSON.parse(done.stdout) : null; } catch { return null; }
};

// 整体评审还没关的必须修，没被独立评审关掉就一直待复核（state.pendingMust { head, must }）：整体评审随版本作废（voidGates）、需求运行从头重跑
// （branch 重写 develop.json）都留下它们；有更早留下的就沿用。新 head 上的整体评审评完、给出新结论才清掉（overall-reviewed）。
// 函数声明：branch 在下面的常量初始化之前就用它。
function pendingMustOf(s) {
  const open = (s?.overall?.must ?? []).filter(f => f.status !== 'declined');
  return open.length ? { head: s.overall.head, must: open, ...s.overall.released && { released: true } } : s?.pendingMust;
}

// 用户开启时由主 Agent 写的需求：备注第一行是需求名，其后是目标与完成标准。
if (action === 'brief') {
  const [first = '', ...rest] = (JSON.parse(env.BRIEF).note ?? '').trim().split(/\r?\n/);
  const title = first.trim(), goal = rest.join('\n').trim();
  output('feedback', title && goal ? '' : '备注第一行写需求名，空一行后写目标与完成标准，两样都要有。');
  output('route', title && goal ? 'req' : 'brief');
  output('title', title);
  output('goal', goal);
  process.exit(0);
}

// 从目标分支最新提交建需求分支；运行从头重跑沿用已有分支，保留提交来源和仍待修改的直审版本。
if (action === 'branch') {
  // 所属需求交付：本机进行中的 composer/deliver 运行。
  if (env.DELIVERY) {
    const found = self('run', { run: env.DELIVERY });
    if (!found.local || found.plugin !== 'composer' || found.workflow !== 'deliver' || !['waiting', 'running'].includes(found.state)) stop(`交付 ${env.DELIVERY} 不是本机进行中的 composer/deliver 运行`);
  }
  if (contracted) {
    contractOf();
    if (env.REVIEWER !== 'true') { console.error('契约模式必须填整体评审者'); process.exit(1); }
  }
  const base = env.BASE || gh('repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name');
  const branch = `req/${env.GITHUB_RUN_ID}`;
  if (git('ls-remote', '--heads', 'origin', branch)) console.error(`远端已有需求分支 ${branch}，沿用`);
  else {
    git('fetch', 'origin', base);
    git('push', 'origin', `FETCH_HEAD:refs/heads/${branch}`);
  }
  // 块的合入结果（含带问题放行）是合进需求分支的事实，从头重跑也留着：按需求分支上还在的提交再认。
  // 待复核的必须修、没收到回执的跟上目标分支的块，同块回执一样是这条需求分支上的事实，从头重跑也留着。
  // 受管泳道台账（lanes）同样留着：没收的泳道还在，之后换轮、合并、放弃照台账回收。
  const old = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {}, { pushed, lead, sources, leadChangesRequested, pieceResults, lostSyncs } = old;
  const pendingMust = pendingMustOf(old);
  writeFileSync(statePath, JSON.stringify({ title: env.TITLE, goal: env.GOAL, base, branch, feedback: '', report: '', ...pushed && { pushed }, ...pieceResults && { pieceResults },
    ...pendingMust && { pendingMust }, ...old.overallReworks && { overallReworks: old.overallReworks }, ...lostSyncs && { lostSyncs }, ...old.lanes && { lanes: old.lanes },
    ...old.constructed && { constructed: old.constructed }, ...old.rounds && { rounds: old.rounds },
    ...configuredLead && { lead: lead ?? { threadId: env.CODA_THREAD_ID, selection: JSON.parse(env.LEAD_SESSION || 'null'), impl: env.LEAD_AGENT_IMPL || null },
      sources: sources ?? {}, leadChangesRequested } }));
  for (const [name, value] of Object.entries({ title: env.TITLE, goal: env.GOAL, base, branch })) output(name, value);
  process.exit(0);
}

if (action === 'acceptance-cancel' && !existsSync(statePath)) process.exit(0);
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const direct = !contracted && Boolean(state.lead);
// 监督开发（非契约）的每个版本都记目标分支与提交：门禁前后、交付、合并前核对，变了就作废这一轮的检查与评审。
// 契约流程的有些步骤没传 CONTRACT，所以开 PR 之后以状态里有没有记下目标分支的提交为准（契约模式的 pr 不记）。
const tracked = !contracted && (action === 'pr' || state.baseCommit !== undefined);
const save = () => saveAtomic(statePath, state);
// 回到「需求进行中」的原因，主 Agent 答复后清掉。
const back = reason => { state.feedback = reason; save(); };

const viewPr = (url, fields) => JSON.parse(ghOwn('pr', 'view', url, '--json', fields));
const prRevision = () => viewPr(state.pr, 'baseRefName,baseRefOid,headRefOid');
// 这一版（目标分支与 PR 提交）上做的检查、评审、签核都作废：下次提交验收重新跑。
// 作废的整体评审还有没关的必须修：单独留在 state.pendingMust { head, must }，它们没被独立评审关掉，在新 head 上待复核（overallCard），
// 直到新 head 上的整体评审评完、给出新结论才清掉。
const voidGates = () => {
  const pending = pendingMustOf(state);
  if (pending) state.pendingMust = pending;
  for (const key of ['checks', 'overall', 'outcome', 'settled', 'reviewedPieces', 'signoff', 'leadSnapshot', 'leadEscalation', 'overallOverride']) delete state[key];
};
// 本轮的设备验收与批准留痕（含 0 端实测确认）作废；PR 正文验收段待清理的标记 acceptanceSection 留着，由随后的清理（失败可重试）处理。
const voidAcceptance = () => { for (const key of ['acceptance', 'approvedAcceptance']) delete state[key]; };
// PR 现在还是记下的这一版：目标分支名、目标分支的提交、PR 的提交都没变。变了先作废（只改内存，调用方随后落盘），返回原因；没变返回空串。
// 目标分支被改成别的时要先在 GitHub 上改回去，改回后同样要重跑检查与评审。
const revisionDrift = (now = prRevision()) => {
  const { baseRefName, baseRefOid, headRefOid } = now;
  if (baseRefName === state.base && baseRefOid === state.baseCommit && headRefOid === state.head) return '';
  voidGates();
  voidAcceptance();
  return baseRefName !== state.base
    ? `PR 的目标分支现在是 ${baseRefName}，应是 ${state.base}：先在 GitHub 上把它改回 ${state.base}（gh pr edit ${state.pr} --base ${state.base}），合入 ${state.base} 解决不了。已作废这次检查与评审，改回后请重新提交验收。\n${state.pr}`
    : `PR 的 base 或 head 已变化。已作废这次检查和评审，请重新提交验收。\n预期：${state.base} ${state.baseCommit}…${state.head}\n当前：${baseRefName} ${baseRefOid}…${headRefOid}\n${state.pr}`;
};
// 变了就落盘并带着原因回到进行中，再移除写过的验收段（读到的正文直接用），返回 false。
const currentRevision = now => {
  const drift = revisionDrift(now);
  if (drift) { back(drift); clearPrAcceptance(now?.body); }
  return !drift;
};
// 设备验收（README.md「设备验收」，acceptance.mjs，与需求交付共用）：state.acceptance 是本轮验收，冻结安装时的需求分支 head；
// 每端都给了结论（passed）且需求分支 head 没变才是有效签署，换 head 自动失效。
const signedAcceptance = () => state.acceptance?.outcome === 'passed' && matchesAcceptanceHeads(state.acceptance, [state.head]) ? state.acceptance : null;
const acceptanceSummary = () => { const signed = signedAcceptance(); return signed ? summarizeAcceptance(signed) : null; };
// 批准卡（README.md「设备验收」）：每个答复至多 12 个勾选项（协议上限）。全部跳过（0 端实测）时「合并」下多一个默认不勾的确认项，与需求交付同名同义；
// 勾选项放不下一张卡时先按页选合并后流程（approve-list，每页至多 12 个），各页的答复按页号记在 state.approvalPages，最终批准卡只剩通知与确认项。
const PAGE = 12, CONFIRM = 'confirmUnverified';
const CONFIRM_OPTION = { id: CONFIRM, name: '确认按 0 端实测合并', detail: '本轮设备验收全部跳过，没有任何一端实测；勾上才能合并', default: false };
// 分页选好的合并后流程：各页勾的加入者与写的文字并在一起。
const pagedAnswer = () => Object.values(state.approvalPages ?? {})
  .reduce((all, page) => ({ options: { ...all.options, ...page.options }, inputs: { ...all.inputs, ...page.inputs } }), { options: {}, inputs: {} });
// PR 正文的设备验收段：固定的 HTML 注释边界，只认围栏代码块（``` 或 ~~~）之外独立成行的起止标记；验收完成、批准时确认 0 端实测后原地替换，没有就追加到末尾（文末有没闭合的围栏就插在它之前），正文其余部分不动。
// 逐端文本里的注释边界转义掉，伪造不了段尾。开 PR 或更新汇总（pr、overall）整段重写正文，所以换 head 后旧的验收段不会留下。
const SECTION = ['<!-- coda-acceptance:start -->', '<!-- coda-acceptance:end -->'];
const escapeComment = text => text.replaceAll('<!--', '&lt;!--').replaceAll('-->', '--&gt;');
const verdictLine = v => `- ${v.target}：${v.verdict === 'passed' ? '通过' : '跳过'}${v.note || v.reason ? `（${flat(v.note || v.reason)}）` : ''}`;
// 按行扫描正文（兼容 CRLF，行尾的 \r 不参与匹配）：range 是围栏代码块之外验收段的位置 [起, 止)，没有完整的一段为 null；
// open 是文末没闭合的围栏的起点（没有为 -1），首次写入插在它之前，免得验收段被吞进围栏。围栏按 CommonMark：反引号围栏的 info string 不能含反引号。
function scanBody(body) {
  let fence = '', from = -1, start = -1, at = 0;
  for (const raw of body.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    const [, mark, info] = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line) ?? [];
    if (fence) { if (mark?.[0] === fence[0] && mark.length >= fence.length && !info.trim()) fence = ''; }
    else if (mark && !(mark[0] === '`' && info.includes('`'))) { fence = mark; from = at; }
    else if (start < 0 && line === SECTION[0]) start = at;
    else if (start >= 0 && line === SECTION[1]) return { range: [start, at + line.length], open: -1 };
    at += raw.length + 1;
  }
  return { range: null, open: fence ? from : -1 };
}
// 验收段换成 section（空串即移除）之后的正文，换行沿用正文原来的（CRLF 或 LF）。
function withAcceptanceSection(body, section) {
  const eol = body.includes('\r\n') ? '\r\n' : '\n', gap = eol + eol, text = section.replaceAll('\n', eol), { range, open } = scanBody(body);
  if (range) {
    const before = body.slice(0, range[0]), after = body.slice(range[1]);
    if (text) return `${before}${text}${after}`;
    return after.trim() ? `${before}${after.startsWith(gap) ? after.slice(gap.length) : after}` : before.trimEnd();
  }
  if (!text) return body;
  if (open >= 0) return [body.slice(0, open).trimEnd(), text, body.slice(open)].filter(Boolean).join(gap);
  return [body.trimEnd(), text].filter(Boolean).join(gap);
}
// 把改好的正文写回 PR；正文没变就不改。run 是执行 gh 的方式。
function putAcceptanceSection(body, section, run = ghOwn) {
  const next = withAcceptanceSection(body, section);
  if (next === body) return;
  const path = join(env.RUNNER_TEMP, 'pr.md');
  writeFileSync(path, next);
  run('pr', 'edit', state.pr, '--body-file', path);
}
// 失败时抛错、不退出进程的 gh：清理验收段读写 GitHub 用。
const tryGh = (...args) => {
  const done = spawnSync('gh', args, { encoding: 'utf8', env: ownEnv() });
  if (done.status !== 0) throw new Error(done.stderr?.trim() || `gh 退出码 ${done.status}`);
  return done.stdout;
};
// 验收结论作废（补做、回到进行中、版本变了）时移除写过的验收段：state.acceptanceSection 记着写过（归属需求交付的成员从不写，也就从不改 PR 正文）。
// 调用方先落盘作废与退回原因再调它；GitHub 暂时读写失败只告警、不阻断退回，标记留着，下次清理或写入新验收段时再处理；清掉了才去掉标记。
function clearPrAcceptance(body) {
  if (!state.acceptanceSection) return;
  try { putAcceptanceSection(body ?? JSON.parse(tryGh('pr', 'view', state.pr, '--json', 'body')).body ?? '', '', tryGh); }
  catch (error) { console.error(`⚠️ 没能从 PR 正文移除作废的设备验收段，下次清理或写入新验收段时再处理：${error.message}`); return; }
  delete state.acceptanceSection;
  save();
}
// 写入前同一次读正文与这一版：PR 的提交已不是记下的 head 就不写旧提交的结论（旧段一并移除），按版本变化作废、回到进行中，返回 false。
// confirmed：本人已在批准卡上勾了「确认按 0 端实测合并」；onDrift：版本变了时怎么退回（返回它的结果）。
function writeAcceptanceSection(signed, confirmed = false, onDrift = currentRevision) {
  const now = viewPr(state.pr, 'body,baseRefName,baseRefOid,headRefOid');
  if (now.headRefOid !== state.head) return onDrift(now);
  const { passedCount, skippedCount, allSkipped } = summarizeAcceptance(signed);
  const section = [SECTION[0], '### 设备验收', `验收的需求分支 head：\`${signed.heads[0]}\``,
    allSkipped ? (confirmed ? '**0 端实测（已由本人确认）**：本轮设备验收全部跳过，没有任何一端实测。' : `**${UNVERIFIED_WARNING}**`) : `实测 ${passedCount} 端、跳过 ${skippedCount} 端。`,
    ...signed.verdicts.map(v => escapeComment(verdictLine(v))), SECTION[1]].join('\n');
  state.acceptanceSection = true;
  save();
  putAcceptanceSection(now.body ?? '', section);
  return true;
}
// 受管泳道：state.lanes 是台账，由本运行统一回收（换轮替换、合并完成、放弃）。回收点：release 为真时先放开全部 active 泳道，
// 待回收与先前失败的排进回收循环 state.laneLoop { resume, queue }，返回 true。换轮（release 为假）没有要收的不进循环；收尾（合并、放弃）有泳道就进，
// 好在结束汇总里写出各条泳道的结果。没有泳道什么也不碰。调用方落盘。
function enterReclaim(resume, release) {
  const close = needsCleanup(state, resume);
  if (!state.lanes?.length && !close) return false;
  if (release && state.lanes) state.lanes = releaseAllLanes(state).lanes;
  const queue = pendingReclaims(state).map(request => request.inputs.run);
  if (!queue.length && !release && !close) return false;
  state.laneLoop = { resume, queue };
  return true;
}
// 受管泳道的结束汇总：每条泳道一行，回收失败或空间未删的另起一行醒目提示；没有泳道是空串。
const lanesText = () => {
  const { lines, pending } = reclaimSummary(state);
  return [...lines.map(line => `- ${line}`),
    ...pending.length ? [`⚠️ 还有 ${pending.length} 条泳道没有收完（回收失败或空间未删除），须人工处理：${pending.map(p => `${p.attemptId}（${p.reason}）`).join('；')}`] : []].join('\n');
};
// 放弃：登记过受管泳道就先进回收循环收掉全部（lanes），收完续接放弃（abandon）；没有泳道照旧直接放弃。
const abandoning = () => { const reclaim = enterReclaim('abandon', true); if (reclaim) save(); return reclaim ? 'lanes' : 'abandon'; };
// 验收段退回进行中（「不行」或安装卡选「回到进行中」）：这一轮还 active 的泳道不再用，先在段内回收（续接点 progress）再回到进行中。落盘，返回去向。
const backToProgress = () => { const reclaim = enterReclaim('progress', true); save(); return reclaim ? 'lanes' : 'progress'; };
// 设备验收通过之后退回进行中（批准卡或分页配置卡「暂不合并」、合并前检查或 GitHub 检查失败、版本变了、合并冲突）都经这里，reason 是退回的原因：
// 本轮验收与批准留痕作废（泳道台账与 PR 正文验收段待清理的标记 acceptanceSection 留着），还 active 的受管泳道转为待回收，有待回收的就记下续接 progress 进回收循环（lanes），
// 收完再回进行中，没有就直接回去（route）；这个退回决定（state.retreat：哪一步、去向）与作废一起先落盘，再移除写过的验收段（只有独立运行写过；失败只告警、不阻断）。
// 回到进行中（resume）才清掉退回决定：这之前重放同一步照它走（retreated），不再核对、不会因为本地验收已清空而误走合并。
function retreat(route, reason, body) {
  state.feedback = reason;
  voidAcceptance();
  if (state.lanes) state.lanes = retireActiveLanes(state.lanes);
  state.retreat = { action, route: enterReclaim('progress', false) ? 'lanes' : route };
  save();
  clearPrAcceptance(body);
  return state.retreat.route;
}
// 重放已经退回过的这一步：照落盘的去向走，补做一次没成的验收段清理，返回 true。
const retreated = () => {
  if (state.retreat?.action !== action) return false;
  clearPrAcceptance();
  output('route', state.retreat.route);
  return true;
};
// 验收通过之后核对版本：变了就带着原因退回（retreat），返回去向；没变返回空串。now 是读到的 PR（不给就现读）。
const drifted = (route, now) => { const drift = revisionDrift(now); return drift ? retreat(route, drift, now?.body) : ''; };
// 本运行所在的项目（coda self run 的 project），读到就记进 state.projectId 沿用；读不到为 undefined。
const ownProject = () => state.projectId ??= trySelf('run', { run: env.GITHUB_RUN_ID })?.project || undefined;
// 本运行接管了当前项目自带的 preview-lane-reclaim：台账里有以当前项目为后端项目的泳道（只管着外部后端项目的泳道时不接管）。
// 有泳道却读不到本运行的项目时让步骤失败（可重跑），不猜。
const managesOwnProject = () => {
  if (!state.lanes?.length) return false;
  const project = ownProject();
  if (!project) stop(`读不到本运行 ${env.GITHUB_RUN_ID} 的项目（coda self run），判定不了要不要剔除项目自带的 preview-lane-reclaim`);
  return managesProject(state.lanes, project);
};
// 独立交付的泳道交接：lane 是后端 preview-lane-open（managed=true）的真实输出。宿主只许 run-workflows 调本运行自己的项目（独立运行不扫描冻结环境），
// 所以只接管本运行所属项目（每次都现问 coda self run 的 project，读不到或为空就退回）的泳道：本仓库须是提供 preview-lane-open / preview-lane-reclaim 的 coda-console/coda，
// lane 的 backendProjectId（可省略，流程补上）须是本运行的项目，属主须是本运行，后端提交须是需求分支 head；给了 openRunId 时它须是本机已成功、属于本运行项目的
// preview-lane-open，输出与 lane 逐字段一致。别的项目的泳道（非后端仓挂外部 coda 泳道、外部的 openRunId 或 backendProjectId）本运行回收不了：绝不登记，
// 带着它的 attemptId 退回。demo-repo 的 projectId 不能是后端项目。返回 { lane }（补上 backendProjectId）或 { error }。
const OPENED = ['attemptId', 'ownerRunId', 'host', 'space', 'spaceName', 'network', 'machine', 'backendCommit'];
function laneHandoff(lane) {
  // 每次交接都直接问 coda self run，不用记下的 state.projectId；读到了照常记下，供合并、放弃时剔除自带的 preview-lane-reclaim。
  const project = trySelf('run', { run: env.GITHUB_RUN_ID })?.project;
  if (!project) return { error: `读不到本运行 ${env.GITHUB_RUN_ID} 的项目（coda self run），定不了泳道是不是本运行所属项目的` };
  state.projectId = project;
  const open = lane.openRunId ? trySelf('run', { run: lane.openRunId }) : null;
  const backend = [lane.backendProjectId, open?.project].find(id => typeof id === 'string' && id.trim() !== '' && id !== project);
  const foreign = repoKey(parsePrUrl(state.pr).repo) !== BACKEND_REPO ? `本仓库不是 ${BACKEND_REPO}，泳道不属于本运行所属项目 ${project}`
    : backend ? `泳道属于别的项目 ${backend}，不是本运行所属项目 ${project}` : '';
  if (foreign) {
    const shown = backend ?? [lane.backendProjectId, open?.project].find(id => typeof id === 'string' && id.trim() !== '');
    return { error: `${foreign}：独立的监督开发受宿主 run-workflows 权限所限，只能回收本运行所属项目的泳道，没有登记这条泳道（attemptId ${lane.attemptId}，host ${lane.host}${shown ? `，backendProjectId ${shown}` : ''}）。`
      + `跨仓联调请在冻结环境下走需求交付（deliver），或直接在该后端项目运行 preview-lane-reclaim 回收它` };
  }
  if (lane.ownerRunId !== env.GITHUB_RUN_ID) return { error: `lane.ownerRunId ${lane.ownerRunId} 不是当前运行 ${env.GITHUB_RUN_ID}` };
  if (lane.backendCommit !== state.head) return { error: `lane.backendCommit ${lane.backendCommit} 不是需求分支 head ${state.head}` };
  if (lane.openRunId) {
    const outputs = open?.status?.outputs;
    if (!open || open.found === false) return { error: `读不到开泳道的运行 ${lane.openRunId}` };
    if (open.local !== true || open.workflow !== 'preview-lane-open' || open.state !== 'succeeded') {
      return { error: `开泳道的运行 ${lane.openRunId} 不是本机已成功的 preview-lane-open（${open.local === true ? '本机' : '不是本机'}，${open.workflow}，${open.state}）` };
    }
    if (open.project !== project) return { error: `开泳道的运行 ${lane.openRunId} 没有项目` };
    if (!outputs) return { error: `读不到开泳道的运行 ${lane.openRunId} 的输出` };
    const given = { ...lane, projectId: lane.demoProjectId };
    const off = [...OPENED, ...['environment', 'projectId', 'fixtureCommit'].filter(key => given[key] !== undefined)].find(key => outputs[key] !== given[key]);
    if (off) return { error: `lane.${off} 与开泳道的运行 ${lane.openRunId} 的输出不一致` };
  }
  if (lane.demoProjectId === project) return { error: `lane.projectId ${project} 是后端项目；projectId 应是泳道里 demo-repo 的项目` };
  return { lane: { ...lane, backendProjectId: project } };
}

// 所属需求交付的 PR 要独占：项目里（不限会话）还有别的进行中的 pull-request 运行跟着它时，写明是哪条，不取消它。
const checkFollowers = url => {
  const { project } = self('run', { run: env.GITHUB_RUN_ID });
  const { runs } = self('pull-request-runs', { project, url: parsePrUrl(url).url });
  if (runs.length) stop(`PR ${url} 已有进行中的 pull-request 运行：${runs.map(({ id }) => `coda://workflow-runs/${id}`).join('、')}。先处理它（流程不会替你取消），再重跑这一步。`);
  return project;
};

const leadReason = (auto, signoff) => {
  if (state.leadEscalation) return `主 Agent 选择交用户批准：${state.leadEscalation}`;
  if (auto !== 'true') return '未开启 autoMerge';
  if (!signoff || signoff.base !== state.baseCommit || signoff.head !== state.head) return '当前 PR 没有有效的直审签核';
  const { responder, heterogeneousCheck: checked } = signoff;
  if (!responder) return '宿主未提供认证的签核答复者';
  if (responder.kind !== 'agent' || !state.lead.threadId || responder.threadId !== state.lead.threadId
    || (responder.agent && responder.agent !== state.lead.impl)) return '签核答复者不是开工主会话';
  if (!checked.ok) return checked.reason;
  if (state.leadChangesRequested === signoff.head) return '签核退回的版本还有待修项';
  if ((state.overall && openMust(state.overall).length) || state.leadSnapshot.commits.some(sha => state.sources[sha]?.openMust)) return '还有未关闭的待修项';
  return '';
};

// 合进需求分支的块，从需求分支的历史读（目标分支最新提交到需求分支 head，按先后）：说明带 Coda-Piece: <运行 ID> 的块合入提交，
// 不论在哪条父链上（跟上目标分支的块把需求分支合进自己时，别的块在合并提交的第二父链上），附上那次运行；
// 再加上 first-parent 上没带它的提交（跟上目标分支的块的合并提交等）。流程直接推的另列，不算块。
// 汇总是紧凑 Markdown，批准卡与 PR 描述共用：短提交号写成行内代码，块的短提交号链到它的运行（GitHub 不认 coda:// 链接，只显示提交号）；
// 链接只包住提交号，标题原样跟在后面，标题里的行内代码、网址照常渲染，不用转义。
// 带 Coda-Piece 却没收到块正常结束的合入回执（state.pieceResults 里没有它：块推完需求分支后删临时分支失败、需求运行走了 piece-failed 等）的块，
// 那一行后面注明，批准的人不会当它已经评审干净（它也不算评成过，不跳过整体评审、不自动合并）。
const UNCONFIRMED = '（未收到正常合入回执，请核对块评审记录）';
const pieces = (base, head) => {
  const direct = new Set((state.pushed ?? []).map(p => p.commit)), range = `${base}..${head}`;
  const first = new Set(git('log', '--first-parent', '--format=%H', range).split('\n'));
  const lines = git('log', '--topo-order', '--reverse', '--format=%H%x09%s%x09%(trailers:key=Coda-Piece,valueonly,separator=%x2C)', range).split('\n').filter(Boolean);
  return lines.map(line => line.split('\t')).filter(([commit, , run]) => (run || first.has(commit)) && !direct.has(commit))
    .map(([commit, subject, run]) => `- ${run ? `[\`${commit.slice(0, 12)}\`](coda://workflow-runs/${run})` : `\`${commit.slice(0, 12)}\``} ${subject}${(run ? !state.pieceResults?.[run] : syncUnreceipted().includes(commit)) ? ` ${UNCONFIRMED}` : ''}`).join('\n') || '（还没有合进需求分支的块）';
};

// 这次提交验收的项目检查是否带契约：契约模式，且这次没勾「交用户批准」。
const withContract = () => contracted && state.escalate !== true;
// 范围门禁的违例清单，回到进行中的原因与交用户批准的说明共用；无法按 UTF-8 解码的路径注明原因。
const violationText = ({ outside, missing }) => [
  outside.length && `越界的改动（不在契约的 allowed 内）：\n${outside.map(file => `- ${file}${file.includes('\uFFFD') ? '（路径无法按 UTF-8 解码）' : ''}`).join('\n')}`,
  missing.length && `没改到的必改项（契约的 required）：\n${missing.map(entry => `- ${entry}`).join('\n')}`,
].filter(Boolean).join('\n');

const ancestor = (older, newer) => spawnSync('git', ['merge-base', '--is-ancestor', older, newer]).status === 0;
const fetched = ref => { git('fetch', 'origin', ref); return git('rev-parse', 'FETCH_HEAD'); };
// 流程自己往需求分支推（提交验收时跟上目标分支）：普通推送，不 force。被拒且需求分支已不是 from（别人推进了需求分支）时返回 false，
// 不重试、不覆盖，由调用方带着原因回到进行中；其余失败保留原退出码。
const pushBranch = (commit, from) => {
  const result = spawnSync('git', ['push', '--no-follow-tags', 'origin', `${commit}:refs/heads/${state.branch}`], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status === 0) return true;
  if (fetched(state.branch) === from) process.exit(result.status ?? 1);
  back(`推送 ${commit} 到需求分支 ${state.branch} 被拒：需求分支已不是 ${from}，有别的提交推进了它，流程没有覆盖。\n运行：coda://workflow-runs/${env.GITHUB_RUN_ID}\n请看需求分支最新的提交，处理好后重新提交验收。`);
  return false;
};
// 不经块、由流程直接推到需求分支的提交，PR 汇总里单独列出（块列表里去掉它们）：只数 first-parent，合并进来的目标分支提交不算。
const pushed = (from, to, why) => {
  const lines = git('log', '--first-parent', '--reverse', '--format=%H%x09%s', `${from}..${to}`).split('\n').filter(Boolean);
  state.pushed = [...state.pushed ?? [], ...lines.map(line => { const [commit, subject] = line.split('\t'); return { commit, subject, why }; })];
};
// 跟上目标分支有冲突时交开工执行者：只合并不变基（同 piece.mjs 的 syncText）。
const mergeText = ({ base, files }) => `把目标分支 ${state.base} 合并进需求分支 ${state.branch}，让需求分支跟上它，只做这件事。当前分支是需求分支 head，目标分支固定在提交 ${base}。
试合并发现冲突的文件：
${files.map(file => `- ${file}`).join('\n')}
先 git fetch origin ${state.base}，再 git merge ${base} 合并（merge）进当前分支，不要变基、不要压成一个提交：变基会改写已经审查过的需求分支提交，合并才保住需求分支与目标分支的祖先关系。
解决冲突；数据库迁移等版本号和目标分支撞号时，顺延需求分支这边的。
跑和冲突相关的测试后提交合并提交。回报冲突了哪些文件、各自怎么解决的、跑了什么。`;

// 整体评审（README.md「整体评审」）：state.overall 是这次运行最近一次评完的结果（有它就是评过了），state.outcome 是这次提交验收的评审结果（没评就没有），
// 非契约模式用 state.overallMust 记这次运行的整体评审出没出过必须修；state.landed 是合进的块，state.reviewedPieces 是最后一次交付评成了的块（这两样和 overall 在非契约模式定评不评、能不能自动合并）。
// 契约模式只看 state.overall 的 head 与当前 head：定评不评、能不能自动合并都不看这几样。
// 合进需求分支的块（至少一块）最后一次交付都评成过。
const piecesReviewed = () => state.landed.length > 0 && state.landed.every(run => state.reviewedPieces?.includes(run));
const flat = text => String(text ?? '').replace(/\s*[\r\n]+\s*/g, ' ');
const findingLine = f => `- ${f.id ? `${f.id} ` : ''}${flat(f.title)}${f.location ? `（${flat(f.location)}）` : ''}`;
// 「整体评审结论」卡上的一页结论：必须修每条一句加位置，小问题、原有问题只给条数，评审原文的路径；没评成的写原因。
// 契约模式的必须修带编号（#1、#2……），主 Agent 在卡上写「#编号 不改」关掉的（declined）不再算数。
const openMust = o => o.must.filter(f => f.status !== 'declined');
const overallText = o => o.lost ? `没评成：调用 review-commit 没有成功，原因见本运行 coda://workflow-runs/${env.GITHUB_RUN_ID} 的「评审整条需求分支」（workflow_status）。`
  : !o.report ? `没评成：${o.line}`
  : [o.line, `必须修 ${openMust(o).length} 条${openMust(o).length ? '：' : '。'}`, ...openMust(o).map(findingLine), `小问题 ${o.nit.length} 条，原有问题 ${o.existing.length} 条。`, `评审原文：${o.report}`].join('\n');
// 「整体评审结论」卡、继续验收的理由校验和回到进行中的说明共用同一份记录（绝不读不存在的评审）：
// - record：卡上那次评审，这次提交评的（outcome，评完或没评成）；这次没评（同一 head 再提交验收）就是当前 head 上评完的（overall）；
// - unresolved：还开着的必须修，这次评完的看它自己；这次没评完、或没评，看最近一次评完的（overall；它被版本作废了就是留下的 pendingMust）——
//   不是卡上那次评审本身时（在别的 head 上、或这次重评没评成），这些条目在当前 head 上没有重新核实（pending，待复核），照样算未关闭：
//   卡上列出，继续验收要写理由，写进放行记录。
const overallCard = () => {
  const o = state.outcome, done = state.overall;
  const kept = done ?? (state.pendingMust ? { head: state.pendingMust.head, must: state.pendingMust.must } : null);
  const record = o ?? (done?.head === state.head ? done : null);
  const unresolved = o?.report ? openMust(o) : kept ? openMust(kept) : [];
  const pending = !o?.report && kept && record !== kept ? openMust(kept) : [];
  const text = [record ? overallText(record) : '', pending.length
    ? `上一次评完的整体评审（需求分支 head ${kept.head.slice(0, 12)}）还没关的必须修，这一轮没有重新核实，在当前 head 上待复核：\n${pending.map(findingLine).join('\n')}` : ''].filter(Boolean).join('\n');
  return { record, unresolved, text };
};
// 带 Coda-Piece 合进需求分支、却没收到合入回执的块（pieceResults 里没有它）：它的评审没人知道。当前 head 上独立的整体评审没评清之前，
// 填了整体评审者就得重评，也不自动合并。
// 跟上目标分支的块以执行者的合并提交快进、不带 Coda-Piece：它没正常结束时（piece-failed）记下派它之前的需求分支 head（state.lostSyncs），
// 开 PR 时（pr，有检出）看需求分支是不是从那里推进了：推进来的 first-parent 提交里，不带 Coda-Piece、不是流程直接推的、也不是收到回执的块的，
// 就是它没回执的合入（state.syncUnreceipted，提交号）。
const syncUnreceipted = () => state.syncUnreceipted ?? [];
const unreceipted = () => [...(state.landed ?? []).filter(run => !state.pieceResults?.[run]), ...syncUnreceipted()];

// 带问题放行（README.md「带问题放行」）：块合入时带着未关闭的必须修（piece 的 overridden，记在 state.pieceResults，按块运行 ID），
// 或主 Agent 在「整体评审结论」带着未关闭的必须修选了「继续验收」（state.overallOverride { head, reason, openFindings }，绑定当时的需求分支 head，
// head 变了就作废）。state.livePieces 是 pr 步骤按需求分支目标分支提交..head 之间还在的提交认出的块（含跟上目标分支的块），只有它们的放行算数。
// 独立的整体评审在当前 head 上评完、本身就没报必须修（cleanPass；靠主 Agent「#编号 不改」关掉的不算）时整条需求分支不带未决问题，块的放行只作背景；
// 否则有放行就是这一版的 reviewOverride { by, reason, openFindings }：写进汇总与批准卡，禁止自动合并，随 memberReady 交出。
const compact = list => (Array.isArray(list) ? list : []).filter(f => f && typeof f.title === 'string')
  .map(({ id = '', level = 'must', title, location = '', detail = '' }) => ({ id, level, title, location, detail }));
const cleanPass = () => Boolean(state.overall?.report && state.overall.head === state.head && !state.overall.must.length);
const overallOverride = () => state.overallOverride?.head === state.head ? state.overallOverride : null;
const pieceOverrides = () => (state.livePieces ?? []).map(run => ({ run, ...state.pieceResults?.[run] })).filter(p => p.overridden);
const overrideEntries = () => [
  ...overallOverride() ? [{ kind: 'overall', head: state.overallOverride.head, reason: state.overallOverride.reason, openFindings: state.overallOverride.openFindings, reworks: state.overallOverride.reworks }] : [],
  ...pieceOverrides().map(p => ({ kind: 'piece', run: p.run, title: p.title, commit: p.commit, returns: p.returns, reason: p.reason, openFindings: p.open })),
];
const entryLabel = e => e.kind === 'overall' ? `整体评审（head ${e.head.slice(0, 12)}）` : `块「${e.title}」（运行 ${e.run}，已退回 ${e.returns} 轮）`;
function reviewOverride() {
  const entries = overrideEntries();
  if (cleanPass() || !entries.length) return null;
  return { by: 'agent', reason: entries.map(e => `${entryLabel(e)}：\n${closeFences(e.reason)}`).join('\n'), openFindings: entries.flatMap(e => e.openFindings) };
}
// 每块的退回轮数与理由写在 reason 里（entryLabel），交付的批准卡按成员原样列出。
// 汇总与批准卡最上面的醒目一段：用户在卡上先读到主 Agent 的意见（原样保留段落、换行与编号，不压成一行），冗长的未关闭必须修与块放行记录收进默认收起的顶层 <details>（details.mjs）。
// 整体评审已在当前 head 通过时，块的放行降为整体收起的背景说明。块只写块名与退回轮数，不带运行 ID、提交号。
const WARN = '### ⚠ 评审要求修改 · 主 Agent 带问题放行';
const opinion = text => escapeDetails(String(text ?? '').trim());
const pieceRecords = pieces => pieces.map(e => [`#### 块「${flat(e.title)}」（已退回 ${e.returns} 轮，${e.openFindings.length} 条未关闭）`, `**主 Agent 的意见**\n${opinion(e.reason)}`,
  ...e.openFindings.length ? [`未关闭的必须修：\n${e.openFindings.map(findingLine).join('\n')}`] : []].join('\n\n')).join('\n\n');
const overrideText = () => {
  const entries = overrideEntries();
  if (!entries.length) return '';
  const overall = entries.find(e => e.kind === 'overall'), pieces = entries.filter(e => e.kind === 'piece');
  const open = pieces.reduce((sum, e) => sum + e.openFindings.length, 0);
  if (cleanPass()) return pieces.length ? detailsBlock(`背景：块评审曾带问题放行（${pieces.length} 个块，整体评审已通过）`, `整体评审已在当前 head 通过，块的放行不再算未决。\n\n${pieceRecords(pieces)}`) : '';
  if (overall) return [`${WARN}（已返工 ${overall.reworks} 轮）\n整体评审还有 ${overall.openFindings.length} 条必须修未关闭，是主 Agent 决定带着放行的，不会自动合并，请你最终确认。`, `**主 Agent 的意见**\n${opinion(overall.reason)}`,
    ...overall.openFindings.length ? [detailsBlock(`未关闭的必须修（${overall.openFindings.length} 条）`, overall.openFindings.map(findingLine).join('\n'))] : [],
    ...pieces.length ? [detailsBlock(`块评审放行记录（${pieces.length} 个块，${open} 条未关闭）`, pieceRecords(pieces))] : []].join('\n\n');
  return [`${WARN}\n${pieces.length} 个块带着 ${open} 条未关闭的必须修合入，是主 Agent 决定带着放行的，不会自动合并，请你最终确认。`,
    ...pieces.map(e => `**主 Agent 的意见**（块「${flat(e.title)}」，已退回 ${e.returns} 轮）\n${opinion(e.reason)}`),
    ...open ? [detailsBlock(`未关闭的必须修（${open} 条）`, pieces.filter(e => e.openFindings.length)
      .map(e => `${pieces.length > 1 ? `**块「${flat(e.title)}」**\n\n` : ''}${e.openFindings.map(findingLine).join('\n')}`).join('\n\n'))] : []].join('\n\n');
};

// 「需求进行中」派块时备注最前面换人的行（README.md「派块」）：一行一个角色，冒号后先写 Agent 实例引用（coda://agents/<UUID>），再按需写「模型 …」「强度 …」「模式 …」，逗号隔开；
// 可带 Markdown 列表的「- 」。备用执行者和评审者写「无」表示这一块不用。没写的角色用开工值（流程里用 FEEL 拼成 agent 对象）。
const ROLES = { 执行者: 'executor', 备用执行者: 'executor2', 评审者: 'reviewer' };
const SETTINGS = { 模型: 'model', 强度: 'effort', 模式: 'mode' };
const ROLE_LINE = /^(?:[-*]\s+)?(执行者|备用执行者|评审者)\s*[:：]\s*(.*)$/;
// 解析出 { roles, rest }（rest 是换人行之后的文字），看不懂时 { error }。
const readRoles = note => {
  const lines = note.trim().split(/\r?\n/), roles = {};
  for (let m; lines.length && (m = ROLE_LINE.exec(lines[0].trim())); lines.shift()) {
    const [, label, value] = m, role = ROLES[label], [who, ...parts] = value.trim().split(/\s*[，,]\s*/);
    if (role in roles) return { error: `「${label}」写了两次。` };
    if (who === '无' && role !== 'executor' && !parts.length) { roles[role] = null; continue; }
    if (!/^coda:\/\/agents\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(who)) return { error: `「${label}」那一行冒号后要先写 Agent 实例引用（coda://agents/<UUID>，不带 ? 参数${role === 'executor' ? '' : '；不用就写「无」'}），写的是「${value.trim()}」。` };
    const chosen = { agent: who };
    for (const part of parts) {
      const [, name, setting] = /^(模型|强度|模式)\s+(\S+)$/.exec(part) ?? [];
      if (!name || SETTINGS[name] in chosen) return { error: `「${label}」那一行的「${part}」看不懂：实例引用之后只认「模型 …」「强度 …」「模式 …」，各写一次，逗号隔开。` };
      chosen[SETTINGS[name]] = setting;
    }
    roles[role] = chosen;
  }
  return { roles, rest: lines.join('\n').trim() };
};
// 派块的答复：「派一块」第一行是标题、其后是任务书；「跟上目标分支」是固定任务，备注附在后面。都先读最前面的换人行。
const pieceOf = (choice, note) => {
  const { roles, rest, error } = readRoles(note);
  if (error) return { error };
  if (!(roles.executor ?? env.FIXER === 'true')) return { error: '开工没填执行者：在备注最前面写「执行者：<Agent 实例引用>」，这一块才派得出去。' };
  if (choice === 'sync') {
    const task = `把目标分支 ${state.base} 最新的提交合并进需求分支 ${state.branch}，让需求分支跟上它：解冲突，数据库迁移等版本号和目标分支撞号时顺延需求分支这边的，跑和冲突相关的测试。`;
    return { roles, title: `跟上 ${state.base}`, task: rest ? `${task}\n\n${rest}` : task, sync: true };
  }
  const [first = '', ...body] = rest.split(/\r?\n/), title = first.trim(), task = body.join('\n').trim();
  if (!title || !task) return { error: '派一块的备注（换人的行之后）第一行写这一块的标题，其后写任务书（背景、范围、验收要求），两样都要有。' };
  return { roles, title, task, sync: false };
};

switch (action) {
  // 回到进行中：清掉上一次退回的决定（retreat），之后各步照常核对。
  case 'resume':
    if (state.retreat) { delete state.retreat; save(); }
    output('reason', state.feedback);
    break;
  case 'progress': {
    const { choice, note = '', options = {} } = JSON.parse(env.PROGRESS);
    const piece = choice === 'piece' || choice === 'sync' ? pieceOf(choice, note) : {};
    const missing = piece.error ? `${piece.error}这一块没有派出去。`
      : !note.trim() && { submit: '提交验收必须在备注中写给用户的改动汇报。', pause: '暂停必须在备注中写为什么暂停、等什么。' }[choice];
    if (!missing) {
      if (choice === 'submit') Object.assign(state, { report: note, again: options.again === true }, contracted && { escalate: options.escalate === true });
      state.feedback = '';
      save();
    }
    output('feedback', missing || '');
    output('route', missing ? 'progress' : piece.title ? 'piece' : choice === 'abandon' ? abandoning() : choice);
    // 派块的参数都是标量：角色写空是用开工值，「无」是不用，否则是 Agent 实例引用与没写就空的模型、强度、模式。
    output('title', piece.title ?? '');
    output('task', piece.task ?? '');
    output('sync', String(piece.sync ?? false));
    for (const role of Object.values(ROLES)) {
      const chosen = piece.roles?.[role];
      output(role, chosen === null ? '无' : chosen?.agent ?? '');
      for (const [setting, name] of [['model', 'Model'], ['effort', 'Effort'], ['mode', 'Mode']]) output(`${role}${name}`, chosen?.[setting] ?? '');
    }
    break;
  }
  // 块合进了需求分支：下一次「需求进行中」写上合入的提交和块的运行。最后一次交付评成了的块记进 reviewedPieces，整体评审与自动合并看它。
  case 'piece-landed': {
    delete state.dispatched;
    if (env.REVIEWED === 'true') (state.reviewedPieces ??= []).push(env.PIECE_RUN);
    if (direct && env.PIECE_SOURCE) {
      const source = JSON.parse(env.PIECE_SOURCE);
      if (source?.landed === env.COMMIT && source.commits.includes(source.landed)) {
        const { agent, openMust, note } = source;
        for (const sha of source.commits) state.sources[sha] ??= { agent, openMust, run: env.PIECE_RUN, ...sha === source.landed && { note } };
      }
    }
    // 块的合入结果按块运行记下，关联合入的提交：之后只认需求分支上还在的（state.livePieces）。
    let open = [];
    try { open = compact(JSON.parse(env.PIECE_OPEN || '[]')); } catch { open = []; }
    const overridden = env.PIECE_OVERRIDDEN === 'true', reason = (env.PIECE_REASON ?? '').trim();
    (state.pieceResults ??= {})[env.PIECE_RUN] = { commit: env.COMMIT, title: env.TITLE, overridden, reason, open, returns: Number(env.PIECE_RETURNS) || 0 };
    back(`块「${env.TITLE}」已合进需求分支 ${state.branch}：提交 ${env.COMMIT}，运行 coda://workflow-runs/${env.PIECE_RUN}。${overridden
      ? `\n这一块带着 ${open.length} 条未关闭的必须修合入（你写的放行理由：${flat(reason)}）：会写进最终汇总与合并批准卡，不会自动合并，由用户最终确认；填了整体评审者的不会因为只合进这一块而跳过整体评审。` : ''}`);
    break;
  }
  // 块没正常结束（失败、被取消，或主 Agent 在块里选了放弃）：引擎只把调用失败交给出错边界，不带被调运行的原因，所以指向本运行里调用的块。
  // 合入状态不能断言：piece.mjs 的 land 先推需求分支再删临时分支，删除失败时块失败但提交已经合进去了。
  // 派块之前记下需求分支当时的 head（这一步有检出）：跟上目标分支的块没正常结束时，据它认出它推进来的提交。
  case 'piece-dispatch':
    state.dispatched = { title: env.TITLE, sync: env.SYNC === 'true', before: fetched(state.branch) };
    save();
    break;
  case 'piece-failed':
    if (state.dispatched?.sync) (state.lostSyncs ??= []).push({ title: state.dispatched.title, before: state.dispatched.before });
    delete state.dispatched;
    save();
    back(`块「${env.TITLE}」没有正常结束：块运行失败、被取消，或你在块里选了放弃。它可能已经合进需求分支 ${state.branch}（比如合入后删临时分支失败），合入状态待核实。\n先核实再决定：看需求分支 ${state.branch} 最新的提交里有没有这一块（普通的块说明带 Coda-Piece: <块运行 ID>，跟上目标分支的块是执行者的合并提交），再用 workflow_status 查看本运行 coda://workflow-runs/${env.GITHUB_RUN_ID} 的步骤「块」调用的块运行，读它的结局、错误和日志；确认没合进才重新派这一块。`);
    break;
  case 'paused': {
    const { choice, note = '' } = JSON.parse(env.PAUSED);
    if (choice === 'continue') back(`用户在「需求已暂停」选了继续。${note.trim() ? `\n用户的话：\n${note}` : ''}`);
    output('route', choice === 'abandon' ? abandoning() : choice);
    break;
  }
  // 开或更新需求分支进目标分支的 PR：汇报、合进需求分支的块、改动区域。已开着的 PR 从 GitHub 找，不靠运行暂存。
  case 'pr': {
    git('fetch', 'origin', state.base);
    const base = git('rev-parse', 'FETCH_HEAD');
    git('fetch', 'origin', state.branch);
    const before = { baseCommit: state.baseCommit, head: state.head };
    state.head = git('rev-parse', 'FETCH_HEAD');
    // 已开的 PR 被改了目标分支：不再按目标分支找（找不到会另开一个），先作废这一版，改回后才往下走。
    const opened = tracked && state.pr ? prRevision() : null;
    if (opened && opened.baseRefName !== state.base) {
      currentRevision(opened);
      output('route', 'progress');
      break;
    }
    // 覆盖记下的版本之前先比：目标分支的提交变了，或交付的成员换了提交（交付的每一版都要重新过全部门禁和评审），旧的检查与整体评审先作废并落盘，
    // 否则退回进行中之后、重新提交验收之前发生的漂移会让旧评审签发新版本的 memberReady。
    if (tracked && before.baseCommit !== undefined && (base !== before.baseCommit || (env.DELIVERY && state.head !== before.head))) { voidGates(); save(); }
    if (tracked) state.baseCommit = base;
    // 合进过哪几块（块的运行 ID）：说明带 Coda-Piece 的提交，跟上目标分支的块（执行者的合并提交）和流程直接推的不算。整体评审按它定评不评。
    state.landed = git('log', '--format=%(trailers:key=Coda-Piece,valueonly)', `${base}..${state.head}`).split('\n').filter(Boolean);
    // 块的合入结果只认合入提交还在需求分支上（目标分支提交..head 之间）的：跟上目标分支的块（合并提交没有 trailer）也按提交认。
    const live = new Set(git('rev-list', `${base}..${state.head}`).split('\n').filter(Boolean));
    state.livePieces = Object.keys(state.pieceResults ?? {}).filter(run => live.has(state.pieceResults[run].commit));
    // 没正常结束的跟上目标分支的块：需求分支从派它之前的 head 推进了，推进来的 first-parent 提交里没法归到别处的，就是它没回执的合入。
    const receipted = new Set(Object.values(state.pieceResults ?? {}).map(p => p.commit)), flowPushed = new Set((state.pushed ?? []).map(p => p.commit));
    state.syncUnreceipted = [...new Set((state.lostSyncs ?? []).filter(({ before }) => before && before !== state.head && ancestor(before, state.head))
      .flatMap(({ before }) => git('log', '--first-parent', '--format=%H%x09%(trailers:key=Coda-Piece,valueonly)', `${before}..${state.head}`).split('\n').filter(Boolean)
        .map(line => line.split('\t')).filter(([commit, run]) => !run && !flowPushed.has(commit) && !receipted.has(commit) && live.has(commit)).map(([commit]) => commit)))];
    const pushedSummary = state.pushed?.length ? `\n\n### 流程直接推到需求分支的提交\n${state.pushed.map(p => `- \`${p.commit.slice(0, 12)}\` ${p.subject}（${p.why}）`).join('\n')}` : '';
    // 汇报原样放最前面，不解析也不补标题：主 Agent 写没写「###」都照样拼。
    const summary = `${state.report}\n\n### 块\n${pieces(base, state.head)}${pushedSummary}\n\n${changes(base, state.head)}`;
    const path = join(env.RUNNER_TEMP, 'pr.md');
    writeFileSync(path, summary);
    // 开着的 PR 只认 origin 这个仓库里同名分支进目标分支的那个，不认 fork 里同名分支的。
    const origin = originRepo();
    state.pr = ownPr(origin, { lane: state.branch, base: state.base });
    if (state.pr) ghOwn('pr', 'edit', state.pr, '--body-file', path);
    else state.pr = openPr('-R', origin.repo, '--base', state.base, '--head', state.branch, '--title', state.title, '--body-file', path);
    save();
    // 项目检查的结果带不带契约要和这次一致：同一个 head，不带契约通过的不能当作带契约通过，反过来也不行。
    output('checked', String(state.checks?.head === state.head && (!tracked || state.checks.base === base) && (!contracted || Boolean(state.checks.contract) === withContract())));
    if (tracked) output('route', 'pass');
    if (contracted) output('withContract', String(withContract()));
    output('url', state.pr);
    output('head', state.head);
    output('base', base);
    output('branch', state.branch);
    output('summary', summary);
    output('task', `需求：${state.title}\n\n目标与完成标准：\n${state.goal}\n\n主 Agent 的汇报：\n${state.report}`);
    break;
  }
  // 范围门禁（README.md「范围门禁」）：契约模式下，pr 固定的两端提交（三点 diff，改名拆成删加，只动子模块指针的提交也算，不理会 .gitmodules 里的 ignore）对照契约的 allowed、required，区域定义读 base 上的。
  // 通过或这次勾了「交用户批准」都往下走，结果记在 state.gate；没勾且有违例带着清单回到进行中，PR 不动。
  case 'gate': {
    const { allowed, required } = contractOf(), base = env.BASE_COMMIT, head = env.HEAD_COMMIT;
    git('fetch', 'origin', base, head);
    const files = [...new Set(git('diff', '--name-status', '--no-renames', '--ignore-submodules=none', '-z', `${base}...${head}`).split('\0').filter((_, i) => i % 2 === 1))];
    const { outside, missing } = scopeViolations({ required, allowed }, areasAt(base), files);
    state.gate = { head, outside, missing };
    const violated = outside.length > 0 || missing.length > 0;
    if (violated && state.escalate !== true) back(`范围门禁没过，需求分支 head ${head}。\n${violationText(state.gate)}\n处理：派块把越界的改动拿掉、把必改项补上，再提交验收；确实需要越界，提交验收时勾「交用户批准」，由用户在批准卡上决定。`);
    else save();
    output('route', violated && state.escalate !== true ? 'progress' : 'pass');
    break;
  }
  case 'checks-passed':
    state.checks = { head: state.head, runs: JSON.parse(env.RUNS), ...contracted && { contract: withContract() }, ...tracked && { base: state.baseCommit } };
    save();
    break;
  // 版本变了退回进行中（retreat：还 active 的泳道先回收，lanes）。
  case 'github-checks': {
    if (retreated()) break;
    const off = tracked && drifted('progress');
    if (off) { output('route', off); break; }
    const status = await waitForGitHubChecks(state.pr, state.head);
    if (status !== 0) process.exit(status);
    if (tracked) output('route', drifted('progress') || 'pass');
    break;
  }
  // 检查失败的出口也核对一次：失败的同时 PR 的版本变了，旧的整体评审与检查一并作废，重新提交验收要重跑。
  // 合并前检查、GitHub 检查在设备验收之后：同其他验收通过后的退回一样作废本轮验收，还 active 的泳道先回收（route lanes）再回进行中。
  case 'check-failed': {
    // GitHub 暂时读不到 PR 也要能回到进行中：核实不了就当版本变了，作废旧门禁与评审。
    const read = tracked && state.pr ? spawnSync('gh', ['pr', 'view', state.pr, '--json', 'baseRefName,baseRefOid,headRefOid'], { encoding: 'utf8', env: ownEnv() }) : null;
    const drift = !read ? '' : read.status === 0 ? revisionDrift(JSON.parse(read.stdout)) : (voidGates(), voidAcceptance(), '版本暂无法核实，已作废旧门禁与评审，请重新提交验收。');
    const route = retreat('progress', `${env.STEP}未通过，需求分支 head ${state.head}。\n运行：coda://workflow-runs/${env.GITHUB_RUN_ID}\n请用 workflow_status 查看本运行「${env.STEP}」及其调用的失败流程，读取错误和日志；派一块修好后再提交验收。${drift ? `\n同时：${drift}` : ''}`);
    if (tracked) output('route', route);
    break;
  }
  // 项目检查有了结论，定这次评不评：填了整体评审者，且这次勾了「重新整体评审」，或——契约模式——需求分支 head 与最近一次评完的整体评审的 head 不同，
  // ——非契约模式——既不是只合进了一块且它评成过、这次运行也还没评过。evidence 是交给评审者的已有验证。
  case 'overall-plan':
    // 评审之前先核对版本：变了就不评一个已经不是 PR 上的版本，作废后回到进行中。
    if (tracked && !currentRevision()) { output('route', 'progress'); break; }
    output('route', 'pass');
    delete state.outcome;
    delete state.settled;
    // 整体评审的带问题放行绑定当时的 head：head 变了就作废，不把旧 head 上的理由挂到新 head 上。
    const staleOverride = Boolean(state.overallOverride && state.overallOverride.head !== state.head);
    if (staleOverride) delete state.overallOverride;
    if (direct) {
      delete state.signoff;
      delete state.leadSnapshot;
      delete state.leadEscalation;
    }
    save();
    // 监督开发：这次运行还没评过时评（只合进了一块、它评成过且没有块带问题放行才跳过）；评过了，但那次评审有没关的必须修或在它上面带问题放行过、
    // 而 head 已经变了，也在新 head 上重评，不把旧结论与旧理由带过来。契约模式按 head 评。
    // 版本作废时留下的待复核必须修（pendingMust）、没收到合入回执的块：当前 head 上还没评过就要评。
    const stale = state.overall && state.overall.head !== state.head && (openMust(state.overall).length > 0 || staleOverride);
    const unvetted = state.overall?.head !== state.head && (Boolean(state.pendingMust) || unreceipted().length > 0);
    output('review', String(!direct && env.REVIEWER === 'true' && (state.again || unvetted || (contracted ? state.overall?.head !== state.head
      : state.overall ? stale : !(state.landed.length === 1 && piecesReviewed() && !pieceOverrides().length)))));
    output('evidence', `项目检查：\n${checksText(state.checks, state.head)}`);
    break;
  case 'lead-plan': {
    if (!currentRevision()) { output('route', 'progress'); break; }
    const { baseCommit: base, head, sources } = state;
    git('fetch', 'origin', base, head);
    if (!ancestor(base, head)) {
      delete state.checks;
      back(`需求分支 ${head} 还未包含 PR 的目标提交 ${base}，请重新提交验收以同步目标分支并重新检查、签核。`);
      output('route', 'progress');
      break;
    }
    const commits = git('rev-list', `${base}..${head}`).split('\n').filter(Boolean);
    const checked = heterogeneousCheck(state.lead, commits, sources);
    state.leadSnapshot = { base, head, commits, heterogeneousCheck: checked };
    save();
    const notes = [...new Set(commits.map(sha => sources[sha]?.note).filter(Boolean))].reverse().join('\n\n');
    output('route', 'signoff');
    output('index', reviewIndex(base, head));
    output('checks', checksText(state.checks, head));
    output('note', clipReviewNote(notes) || '没有已记录的执行者交付说明。');
    output('sources', checked.ok ? '已核对提交来源，执行者与开工主 Agent 异厂。' : `${checked.reason}。本次将交用户批准合并。`);
    break;
  }
  case 'lead-signoff': {
    const { choice, note, responder } = JSON.parse(env.LEAD_SIGNOFF);
    if (!currentRevision()) { output('route', 'progress'); break; }
    if (!note?.trim()) { output('route', 'signoff'); break; }
    if (choice === 'revise') {
      delete state.signoff;
      state.leadChangesRequested = state.head;
      back(`主 Agent 最终签核退回修改：\n${note}`);
      output('route', 'progress');
      break;
    }
    if (choice === 'approve') {
      const { base, head, heterogeneousCheck: checked } = state.leadSnapshot;
      state.signoff = { base, head, note, responder: responder ?? null, heterogeneousCheck: checked };
    } else if (choice === 'escalate') {
      delete state.signoff;
      state.leadEscalation = note;
    }
    else throw new Error(`未知的签核选项：${choice}`);
    save();
    output('route', 'overall');
    break;
  }
  // 调用 review-commit 本身没成（出错边界）：记为没评成。
  case 'overall-lost':
    state.outcome = { head: state.head, lost: true };
    save();
    break;
  // 评审结果入账：没评完（INCOMPLETE）只记没评成，不算评过；评完了按级别分开记，原文写进产物。
  case 'overall-reviewed': {
    if (env.DECISION === 'INCOMPLETE') state.outcome = { head: state.head, line: env.LINE };
    else {
      const findings = JSON.parse(env.FINDINGS), of = level => findings.filter(f => f.level === level);
      // 整体评审实际返工轮数：上一次评完的整体评审有没关的必须修，这次在不同 head 上重评就算返工一轮；同一 head 原地重评、
      // 主 Agent 已带着它们放行（released，随那条记录走：作废成待复核、从头重跑都留着，被新一次评完的整体评审替换）之后与评审无关的修复不算。
      const prev = pendingMustOf(state);
      if (prev && prev.head !== state.head && !prev.released) state.overallReworks = (state.overallReworks ?? 0) + 1;
      state.reviews = (state.reviews ?? 0) + 1;
      const report = join(env.CODA_ARTIFACTS, `overall-review-${state.reviews}.md`);
      writeFileSync(report, env.REPORT);
      state.overall = state.outcome = { head: state.head, line: env.LINE, report, must: of('must').map((f, i) => contracted ? { ...f, id: `#${i + 1}` } : f), nit: of('nit'), existing: of('existing') };
      if (state.overall.must.length) state.overallMust = true;
      // 新的整体评审结论替换旧的：之前在旧结论上带问题继续验收的理由、作废版本留下的待复核必须修都不再算数。
      delete state.overallOverride;
      delete state.pendingMust;
    }
    save();
    break;
  }
  // 评不评都经过这里：这次评了、有必须修或没评成交主 Agent（review），否则往下走（accept）。最近一次评完的小问题、原有问题写进汇总，
  // 有就更新 PR 描述；auto 是自动合并的唯一判定：开了 autoMerge，且——非契约模式——这次运行评成过（整体评审，或合进的每一块都评成过）、整体评审没出过必须修；
  // ——契约模式——没勾「交用户批准」，范围门禁是在当前 head 上算的且没有违例，最近一次评完的整体评审就是当前 head 且没有必须修（旧提交上出过的必须修不再粘住），且这次提交没有发起了却没评成的评审（o 存在且没评成）。
  case 'overall': {
    // 评审之后、往下走之前再核对一次：评审期间版本变了，刚评完的结果也作废。
    if (tracked && !currentRevision()) {
      output('route', 'progress');
      output('auto', 'false');
      break;
    }
    // 有效的带问题放行只判一次：直审与非直审都据此不自动合并。
    const released = overrideText(), override = reviewOverride(), held = override ? '有带着未关闭必须修的放行，须用户最终确认' : '';
    output('overridden', String(Boolean(override)));
    if (direct) {
      const reason = leadReason(env.AUTO, state.signoff) || held;
      output('route', 'accept');
      output('summary', [released, state.signoff && `主 Agent 签核结论：${state.signoff.note}`, reason && `人工合并批准：${reason}。`, env.SUMMARY].filter(Boolean).join('\n\n'));
      output('auto', String(!reason));
      output('review', '');
      output('note', state.signoff ? '，已记录直审签核结论' : '');
      break;
    }
    const o = state.outcome, done = state.overall;
    const at = done && done.head !== state.head ? `，评审时需求分支 head ${done.head.slice(0, 12)}` : '';
    const minor = done ? [[done.nit, `整体评审的小问题（${done.nit.length} 条，没有修${at}）`], [done.existing, `整体评审提到的原有问题（${done.existing.length} 条，不是这个需求引入的${at}）`]]
      .filter(([list]) => list.length).map(([list, summary]) => detailsBlock(summary, list.map(f => `${findingLine(f)}${f.detail ? `\n  ${f.detail.replace(/\n/g, '\n  ')}` : ''}`).join('\n'))) : [];
    // 契约模式主 Agent 在整体评审卡上关掉的必须修（state.declined，换 head 重评、修了别的条目也留着）：写进汇总让用户看到取舍，标明是在哪个 head 上关的。
    const declined = state.declined ?? [];
    if (declined.length) minor.unshift(['### 需要你知道：整体评审的必须修，主 Agent 定了不改', ...declined.map(f => `${findingLine(f)}${f.reason ? `：${flat(f.reason)}` : ''}（在 head ${f.head.slice(0, 12)} 上关掉）`)].join('\n'));
    const body = [released, env.SUMMARY, ...minor].filter(Boolean).join('\n\n');
    if (minor.length || released) {
      const path = join(env.RUNNER_TEMP, 'pr.md');
      writeFileSync(path, body);
      ghOwn('pr', 'edit', state.pr, '--body-file', path);
    }
    // 交用户批准的这次提交：批准卡和待交付卡先显示的汇总最前面写明，不进 PR 描述。
    const escalated = contracted && state.escalate === true;
    // 有带问题放行的警示时它排在最前，越界文件再多首屏也先看到主 Agent 的意见。
    const notice = () => `【交用户批准】这次提交是主 Agent 交给用户批准的，项目检查没有按契约校验，不自动合并。\n范围门禁的违例：${state.gate.outside.length || state.gate.missing.length ? `\n${violationText(state.gate)}` : '没有。'}`;
    const summary = !escalated ? body : (released && !cleanPass() ? [released, notice(), env.SUMMARY, ...minor] : [notice(), released, env.SUMMARY, ...minor]).filter(Boolean).join('\n\n');
    // 同一个 head 再提交验收（没重评，监督开发与契约开发都一样）：当前 head 上评完的整体评审还有没关的必须修，又没有针对这个 head 的放行，
    // 照样出「整体评审结论」，要么写理由带问题放行（契约模式可以「#编号 不改」关条目），要么回去修，不能绕过。
    const unanswered = !o && done?.head === state.head && openMust(done).length > 0 && !overallOverride();
    output('route', !state.settled && ((o && (o.lost || !o.report || openMust(o).length)) || unanswered) ? 'review' : 'accept');
    output('summary', summary);
    const gate = state.gate, scoped = gate?.head === state.head && !gate.outside.length && !gate.missing.length;
    // 带问题放行（reviewOverride）的一律不自动合并，交用户在批准卡上最终确认。
    // 没收到合入回执的块、当前 head 上独立的整体评审又没评清：不自动合并。
    const unvetted = unreceipted().length > 0 && !cleanPass();
    output('auto', String(!escalated && !held && !unvetted && env.AUTO === 'true' && (contracted ? scoped && done?.head === state.head && !openMust(done).length && !(o && (o.lost || !o.report)) : Boolean(done || piecesReviewed()) && !state.overallMust)));
    output('review', o || unanswered ? overallCard().text : '');
    output('note', !done ? '' : done.head === state.head ? '，整条需求分支已整体评审' : `，整条需求分支在 ${done.head.slice(0, 12)} 时整体评审过`);
    break;
  }
  case 'review': {
    const { choice, note = '' } = JSON.parse(env.REVIEW);
    // 选「继续验收」时还开着的必须修（overallCard 的 unresolved：这次评完的结论；这次没评完或没评就是最近一次评完的，含别的 head 上待复核的）。
    // 契约模式先扣掉这次备注里「#编号 不改」关掉的（只关这次评完、卡上列出的）。还有就是带问题放行：必须写明放行理由（契约模式不算「#编号 不改」那几行），
    // 空白的带着原因回到这张卡，什么都不记。
    // 「#编号 不改」只关卡上那次评完的评审（这次评完的，或同一 head 再提交时当前 head 上保存的那次）。
    const card = overallCard(), closable = card.record?.report ? card.record : null, closing = contracted && closable ? declinedIn(note).map(d => d.id) : [];
    const remaining = choice === 'continue' ? card.unresolved.filter(f => !closing.includes(f.id)) : [];
    const reason = (contracted ? note.replace(/^[^\S\n]*(?:[-*][^\S\n]*)?#\d+[^\S\n]*不改[^\S\n]*(?:$|[：:，,].*$)/gm, '') : note).trim();
    if (remaining.length && !reason) {
      output('route', 'review');
      output('feedback', `还有 ${remaining.length} 条未关闭的必须修，带着它们继续验收必须在备注写明放行理由（为什么现在不修、依据；次要问题可按需自行记录 issue 并附链接）${contracted ? '；单独一行的「#编号 不改」只关那一条，不算放行理由' : ''}。这次没有继续。`);
      break;
    }
    output('feedback', '');
    if (choice === 'continue') {
      if (remaining.length) {
        state.overallOverride = { head: state.head, reason, openFindings: compact(remaining), reworks: state.overallReworks ?? 0 };
        (state.overall && openMust(state.overall).length ? state.overall : state.pendingMust).released = true;
      }
      else delete state.overallOverride;
    }
    // 契约模式：备注里单独一行写「#编号 不改」（shared.mjs declinedIn）只关掉这张卡上列出的那次评完的评审的必须修（没评成的卡上没有可关的条目），不存在的编号不理；
    // 关掉的记在 overall 的条目上，并记进 state.declined 留到最后的汇总。选「继续验收」回到「整理整体评审」按关掉后的结果重算汇总与自动合并，不再出这张卡（settled，下次提交验收清掉）。
    // 监督开发同样回到「整理整体评审」，把带问题放行写进汇总与批准卡。
    if (choice === 'continue') state.settled = true;
    if (contracted) {
      for (const { id, reason } of closable ? declinedIn(note) : []) {
        const f = closable.must.find(f => f.id === id);
        if (!f || f.status === 'declined') continue;
        for (const record of [state.outcome, state.overall]) { const g = record?.head === closable.head && record.must.find(g => g.id === id); if (g) Object.assign(g, { status: 'declined', reason }); }
        // 同一 head 重评后又把同一条关掉，不重复记。
        if (!state.declined?.some(d => d.head === state.head && d.title === f.title && d.location === f.location)) (state.declined ??= []).push({ head: state.head, id, title: f.title, location: f.location, reason });
      }
    }
    save();
    if (choice === 'progress') back(`整体评审后主 Agent 选了回到进行中。${note.trim() ? `\n${note}` : ''}\n整体评审的结论：\n${overallCard().text}`);
    output('route', choice);
    break;
  }
  case 'acceptance-prepare':
  case 'acceptance-up': {
    const members = [{ repo: parsePrUrl(state.pr).repo, commit: state.head }];
    if (env.HEAD !== state.head) throw new Error('冻结的 PR 提交已变');
    if (action === 'acceptance-prepare') await prepareRound(state, members);
    else await installRound(state, members);
    save();
    break;
  }
  case 'acceptance-cancel':
  case 'acceptance-failed':
    if (action === 'acceptance-cancel' && !needsCleanup(state, 'stop')) break;
    await closeRound(state, action === 'acceptance-cancel');
    voidAcceptance();
    if (action === 'acceptance-failed') state.feedback = '构造式安装失败，请核对计划、冻结提交与 CLI 回执。' + cleanupText(state);
    save();
    break;

  // 安装预览：「已装好」的备注一般是纯文本的安装结果（原文保留，非清单的 JSON 如 {"status":"installed"} 也是），整段是合法验收清单时按清单读；
  // 「提交验收清单」的备注严格按 JSON（installed、items、lane，不认识的键拒收）。两者都见 acceptance.mjs parseInstallNote。
  // 给了 lane 先交接核对（laneHandoff，补上可信的后端项目）再登记进泳道台账；解析或核对失败带原因回到本卡，台账不动。
  // 新泳道替换了上一轮还没收的、或这一轮不带泳道而还有 active 的：先进回收循环收掉旧的（续接点 device），再出验收卡。
  // 「回到进行中」：还 active 的泳道同样先回收（续接点 progress）再回去。
  case 'preview': {
    const { choice, note = '' } = JSON.parse(env.PREVIEW);
    if (choice === 'progress') {
      const missing = !note.trim();
      if (!missing) back(`安装预览版需处理：\n${note}`);
      output('feedback', missing ? '回到进行中必须在备注中写具体意见。' : '');
      output('route', missing ? 'preview' : backToProgress());
      break;
    }
    const again = text => { output('feedback', text); output('route', 'preview'); process.exit(0); };
    const parsed = parseInstallNote(note, { mode: choice === 'manifest' ? 'manifest' : 'plain' });
    if (parsed.error) again(`备注没有通过：${parsed.error}。「提交验收清单」的 JSON 写法见上面的说明；纯文本的安装结果请选「已装好」。`);
    if (parsed.constructed) {
      const error = constructedRepoError([parsePrUrl(state.pr).repo]);
      if (error) again(error);
      voidAcceptance();
      const reclaim = enterReclaim('prepare', true);
      save();
      output('feedback', '');
      output('route', reclaim ? 'lanes' : 'prepare');
      break;
    }
    let { lane } = parsed;
    if (lane) {
      const handed = laneHandoff(lane);
      if (handed.error) again(`lane 没有通过：${handed.error}。`);
      lane = handed.lane;
      let tracked;
      try { tracked = trackLane(state, lane); } catch (error) { again(`lane 没有通过：${error.message}。`); }
      state.lanes = tracked.ledger.lanes;
    }
    state.acceptance = initAcceptance({ heads: [state.head], installedText: parsed.installedText, items: parsed.items, lane });
    // 看台账里还没排空的待回收，不只看这次换下的：落盘后中断重放同一答复时 trackLane 复用不再换下，旧泳道仍须先回收。这一轮不带泳道时还 active 的也不再用，一并回收。
    const reclaim = enterReclaim('device', !lane);
    save();
    output('feedback', '');
    output('route', reclaim ? 'lanes' : 'device');
    break;
  }
  // 验收游标的当前这一张卡：标题、安装结果、短指引；用泳道的走受管卡 device-lane（只带「进入泳道」操作字段），其余走普通卡 device。
  case 'device-card': {
    const card = currentAcceptanceCard(state.acceptance);
    output('index', cardKey(state.acceptance));
    output('heading', card.heading);
    output('installed', state.acceptance.installedText.trim());
    output('guide', card.guide);
    output('fields', JSON.stringify(card.fields));
    output('route', card.useLane ? 'device-lane' : 'device');
    break;
  }
  // 这一张卡的结论（yes 通过 / skip 跳过 / no 不行）：有下一端回到出卡（next）；不行立即停止后续出卡，这轮验收不再算签署，先回收这一轮的泳道（lanes）再带着意见回到进行中（progress）；
  // 每端都给了结论就是签署（passed，绑定冻结的需求分支 head），并写进 PR 正文的设备验收段。CARD 是答的那张卡的序号：已记过（落盘后中断的重放）就照记下的结论走，不行的照样先接着回收。
  // 用户侧的卡：选「不行」不要求附言；写了意见就带回主 Agent，没写就只说不通过。
  case 'device': {
    const { choice, note = '', attachments = [] } = JSON.parse(env.DEVICE), current = state.acceptance;
    // 落盘后中断的重放：这一轮已因版本变化作废（acceptance 已清空），照原路线回到进行中。
    if (!current) { output('feedback', ''); output('unverified', 'false'); output('route', backToProgress()); break; }
    // 已记过这张卡（CARD 不是游标上的这一张）就照记下的结论走；否则记下这张卡的结论。
    const { state: next, route } = env.CARD !== cardKey(current)
      ? { state: current, route: { passed: 'passed', returned: 'return' }[current.outcome] ?? 'next' } : applyAcceptanceVerdict(current, { choice, note });
    if (next !== current) {
      state.acceptance = next;
      if (route === 'return') {
        const files = attachments.length ? `附件：\n${attachments.map(path => `- ${path}`).join('\n')}` : '';
        const body = [note.trim() && note, files].filter(Boolean).join('\n');
        back(`设备验收不通过（${next.verdicts[0].target}）${body ? `：\n${body}` : '。'}`);
      } else save();
    }
    // 只有独立运行写 PR 正文的验收段；归属需求交付的成员不改 PR 正文。PR 的提交变了：作废、回到进行中（先回收泳道）。
    const signed = route === 'passed' && !env.DELIVERY && signedAcceptance();
    if (signed && !writeAcceptanceSection(signed)) { output('feedback', ''); output('unverified', 'false'); output('route', backToProgress()); break; }
    output('feedback', '');
    // unverified：签署了但每端都跳过（0 端实测），不自动合并，交用户本人在批准卡上勾确认项。
    output('unverified', String(route === 'passed' && summarizeAcceptance(next).allSkipped));
    output('route', route === 'return' ? backToProgress() : route);
    break;
  }
  // 交付：门禁都过了，版本（目标分支、PR 的提交）没变、也没有别的运行跟着这个 PR 才交出 memberReady；变了作废这一版、回到进行中。
  // 合并由交付做，本运行不写合并：memberReady 里的 head 就是交付批准、合并的那个提交。
  case 'ready': {
    const url = parsePrUrl(state.pr), project = checkFollowers(state.pr);
    const now = viewPr(state.pr, 'state,baseRefName,baseRefOid,headRefOid');
    if (now.state !== 'OPEN') stop(`PR ${state.pr} 不是开着的（${now.state}）`);
    if (!currentRevision(now)) { output('route', 'progress'); break; }
    const attempt = (state.attempt ?? 0) + 1;
    const ready = { v: 1, delivery: env.DELIVERY, source: 'develop', runId: env.GITHUB_RUN_ID, attempt, projectId: project,
      repo: `${url.host}/${url.repo}`, pr: { number: Number(url.number), url: url.url }, base: state.base, checkedBase: now.baseRefOid, head: now.headRefOid,
      lane: state.branch, method: 'merge',
      checks: { checkRuns: state.checks.runs, premergeRuns: JSON.parse(env.PREMERGE_RUNS), githubHead: now.headRefOid } };
    // 这一版带问题放行：附上放行记录（可选字段，v1 其余字段不变），交付在批准卡上写明、纳入签署内容。
    const override = reviewOverride();
    if (override) ready.reviewOverride = override;
    state.attempt = attempt;
    state.ready = ready;
    save();
    output('route', 'ready');
    output('memberReady', JSON.stringify(ready));
    break;
  }
  case 'delivery': {
    const { choice, note = '' } = JSON.parse(env.DELIVERY_RESULT);
    const missing = choice === 'revise' && !note.trim();
    // 退回修改：这一版的项目检查、整体评审、签核与块评审记录都作废并落盘，即使不改代码重新提交验收也要重跑，不能凭旧门禁签发新的 attempt。
    if (choice === 'revise' && !missing) { voidGates(); back(`所属需求退回修改：\n${note}`); }
    output('feedback', missing ? '退回修改必须在备注中写具体意见。' : '');
    output('route', missing ? 'delivery' : choice === 'revise' ? 'progress' : 'acknowledge');
    break;
  }
  // 交付说 PR 已合并：只读核对，绝不 gh pr merge、不运行合并后的流程。PR 要确是已合并的那一个（仓库、编号、目标分支、memberReady 里的提交、合并提交都对得上）。
  // 核对通过是 done；PR 还开着且仍是交出的版本（目标分支只是前进了也算）是 retry（说明回到待交付，等合并后再确认）；已关闭、或仓库、编号、目标分支、head、合并提交不符是 revise：
  // 作废这一版的检查与评审、落盘，带着原因回到进行中。别的运行跟着这个 PR 仍直接失败，不取消它。
  case 'acknowledged': {
    const { ready } = state, expect = { url: ready.pr.url, base: ready.base, head: ready.head };
    checkFollowers(ready.pr.url);
    const now = viewPr(ready.pr.url, 'state,number,url,baseRefName,baseRefOid,headRefOid,mergeCommit');
    // 还开着时不比目标分支的提交：门禁后目标分支合入别的 PR 只是前进，等交付合并即可。
    const off = now.state === 'OPEN' ? prProblems(now, expect) : [];
    const wrong = now.state === 'OPEN' ? off.length && `PR ${expect.url} 还开着，但与交付的版本不符（${prExpected(expect)}）：${off.join('；')}` : mergedProblem(now, expect);
    if (!wrong && now.state === 'MERGED') {
      output('route', 'done');
      output('feedback', '');
      output('commit', now.mergeCommit.oid);
    } else if (!wrong) {
      output('route', 'retry');
      output('feedback', `PR ${expect.url} 还没合并（OPEN）：等交付合并后再选「确认已合并」。`);
    } else {
      voidGates();
      back(`确认已合并核对未通过：${wrong}。已作废这次检查和评审，请重新提交验收。\n${expect.url}`);
      output('route', 'revise');
      output('feedback', '');
    }
    break;
  }
  // 批准卡：「暂不合并」带着原因回到进行中；「合并」记下勾了哪些合并后的流程（shared.mjs outputPicked）。
  // 契约模式的自动合并（env.AUTO 即 overall.auto，只按它判，不读批准卡的答复：早先的批准卡可能留着旧答复）不出卡，由 shared.mjs autoApproval 合成答复：
  // 只勾白名单（契约的 hooks）里的加入者；非契约模式一律读批准卡的答复；白名单里有不是当前 head 上挂点 merged 加入者的名字就不合并，带着原因回到进行中。
  // 批准卡（独立交付）：卡首是设备验收的分端汇总（全部跳过时醒目写明 0 端实测，合并须勾确认项）；勾选项是挂点 merged 的加入者，
  // 本运行接管了当前项目的泳道回收时剔除它自带的 preview-lane-reclaim（泳道由本运行按 attemptId 统一回收）。
  // 全部跳过时「合并」下多一个默认不勾的「确认按 0 端实测合并」（confirm）。加入者、「全部完成后通知 Agent」与确认项一共不超过 12 个就只出这一张卡（route approve，options 是加入者）；
  // 超了先按页选合并后流程（route list，见 approve-list-next），最终批准卡的 options 为空、只剩通知与确认项。joiners 总是剔除后的全部加入者（读批准、列结果用）。
  case 'approve-card': {
    const summary = acceptanceSummary(), joiners = memberMergedHooks(JSON.parse(env.JOINERS || '[]'), { laneManaged: managesOwnProject() });
    const confirm = summary?.allSkipped ? [CONFIRM_OPTION] : [], paged = joiners.length + 1 + confirm.length > PAGE;
    if (paged) state.approvalPages = {};
    else delete state.approvalPages;
    save();
    output('joiners', JSON.stringify(joiners));
    output('options', JSON.stringify(paged ? [] : joiners));
    output('confirm', JSON.stringify(confirm));
    output('route', paged ? 'list' : 'approve');
    output('acceptance', !summary ? '' : [...summary.allSkipped ? [`**${summary.warning}**`, '合并须勾选「确认按 0 端实测合并」；要补验就选「暂不合并」回到进行中，重新安装后再逐端验收。'] : [],
      `**设备验收**：实测 ${summary.passedCount} 端、跳过 ${summary.skippedCount} 端（${summary.text}）`].join('\n'));
    output('checks', `${summary && !summary.allSkipped ? '设备验收、' : ''}项目检查、合并前检查、GitHub 检查已通过${summary?.allSkipped ? '（设备验收全部跳过，0 端实测）' : ''}`);
    break;
  }
  // 分页选合并后流程：第一个还没答的页出一张配置卡 approve-list（route page，page 是页号，options 是这一页至多 12 个加入者）；都答完了交出选好的清单，去最终批准卡（route approve）。
  case 'approve-list-next': {
    const joiners = JSON.parse(env.JOINERS), pages = Math.ceil(joiners.length / PAGE);
    const k = Array.from({ length: pages }, (_, i) => i).find(i => !state.approvalPages[i]);
    if (k === undefined) {
      const { options } = pagedAnswer(), picked = joiners.filter(joiner => options[joiner.id] === true);
      output('route', 'approve');
      output('body', `已选的合并后流程（批准合并后运行）：${picked.map(joiner => joiner.name ?? joiner.id).join('、') || '不运行'}`);
      break;
    }
    output('route', 'page');
    output('page', String(k));
    output('options', JSON.stringify(joiners.slice(k * PAGE, (k + 1) * PAGE)));
    output('body', `合并后的流程一张卡放不下，先分页选（第 ${k + 1}/${pages} 页，每页至多 ${PAGE} 项），都选完后在最终的批准卡上决定合并。`);
    break;
  }
  // 分页配置卡的答复：按页号记下这一页勾了哪些加入者与卡上写的文字（重放同一页只覆盖这一页），再出下一页；「暂不合并」同批准卡一样退回。
  case 'approve-list': {
    const { choice, note = '', options = {}, inputs = {} } = JSON.parse(env.APPROVAL);
    if (choice === 'stop') {
      output('route', retreat('stop', String(note).trim() ? `用户选了暂不合并：\n${note}` : '用户选了暂不合并。'));
      break;
    }
    const k = Number(env.PAGE), page = JSON.parse(env.JOINERS).slice(k * PAGE, (k + 1) * PAGE);
    state.approvalPages[k] = { options: Object.fromEntries(page.map(joiner => [joiner.id, options[joiner.id] === true])), inputs };
    save();
    output('route', 'next');
    break;
  }
  case 'approval': {
    if (retreated()) break;
    const auto = contracted && env.AUTO === 'true' && autoApproval(contractOf().hooks, env.JOINERS);
    const card = auto ? null : JSON.parse(env.APPROVAL);
    // 分页选过合并后流程：要跑哪些、卡上写的文字只取各页的选择；最终批准卡的通知与确认项只看它自己的答复（card.options），不并进挂点选择。
    const answer = !card ? (auto.unknown.length ? { choice: 'stop' } : auto.answer) : state.approvalPages ? { ...card, ...pagedAnswer() } : card;
    // 「合并」时本轮设备验收全部跳过（0 端实测）：须勾上批准卡的「确认按 0 端实测合并」，否则不合并、带着提示打回批准卡。
    const signed = card && answer.choice === 'merge' ? signedAcceptance() : null, acceptance = signed && summarizeAcceptance(signed);
    const refusal = acceptance && validateApprovalWithAcceptance({ acceptanceSummary: acceptance, choice: 'merge', options: card.options ?? {} });
    if (refusal) {
      output('route', 'approve');
      output('feedback', `${refusal}（补验就选「暂不合并」回到进行中）。本次没有合并。`);
      break;
    }
    // 留痕：批准时的需求分支 head、设备验收汇总与逐端结论、是否确认按 0 端实测合并。确认了 0 端实测的再把 PR 正文的验收段改写为已由本人确认
    // （写入前核对 PR 的提交，变了就作废这一版、带着原因退回）。
    if (acceptance) {
      state.approvedAcceptance = { head: state.head, text: acceptance.text, verdicts: signed.verdicts, passedCount: acceptance.passedCount, skippedCount: acceptance.skippedCount,
        allSkipped: acceptance.allSkipped, confirmUnverified: acceptance.allSkipped };
      save();
      const written = !acceptance.allSkipped || writeAcceptanceSection(signed, true, now => drifted('stop', now));
      if (written !== true) { output('route', written); break; }
    }
    if (auto && answer.choice === 'stop') output('route', retreat('stop', `自动合并没有合并：契约的 hooks 里有名字不是需求分支 head 上挂点 merged 的加入者：${auto.unknown.join('、')}。\n当前 head 上挂点 merged 的加入者：${auto.known.join('、') || '没有'}。\n处理：让需求分支上有这些加入者（项目的流程加入挂点 merged）后再提交验收；契约开工时已锁定，写错了的名字只能由用户重新开工，或提交验收时勾「交用户批准」，由用户在批准卡上决定。`));
    // 「暂不合并」：本轮验收作废，还 active 的泳道先回收（lanes）再回进行中。
    else if (answer.choice === 'stop') output('route', retreat('stop', String(answer.note ?? '').trim() ? `用户选了暂不合并：\n${answer.note}` : '用户选了暂不合并。'));
    else output('route', 'merge');
    outputPicked(answer, env.JOINERS);
    break;
  }
  // 受管放弃按 attemptId 收完台账里的泳道之后、放弃后的流程之前：本运行接管了当前项目的泳道回收时剔除项目自带的 preview-lane-reclaim（已经收过），
  // 其余照跑（only），剔完一个不剩就不跑（none）；没接管（只管着外部后端项目的泳道）照旧全跑（all）。
  case 'abandon-plan': {
    if (!managesOwnProject()) { output('route', 'all'); output('only', ''); break; }
    const only = memberMergedHooks(JSON.parse(env.JOINERS || '[]'), { laneManaged: true }).map(joiner => joiner.id);
    output('route', only.length ? 'only' : 'none');
    output('only', JSON.stringify(only));
    break;
  }
  case 'inputs':
    outputFilled();
    break;
  // 合并后的流程都成功（run-workflows 有一项没成功就让运行失败）：结束时交给发起会话的一句话，各项用批准卡上勾选项的名字，拿不到用流程名。
  // 没跑任何合并后的流程的结束直接写在流程定义里，措辞同 review 插件的简易开发。
  case 'ran': {
    const names = new Map(JSON.parse(env.JOINERS).map(joiner => [joiner.id, joiner.name]));
    output('line', `合并后的流程已全部结束，不用再等：${JSON.parse(env.RUNS).map(run => `${names.get(run.workflow) ?? run.workflow}：成功`).join('；')}`);
    break;
  }
  // 用合并提交进目标分支：目标分支的 first-parent 历史里一个需求一个提交，需求分支里每个块一个提交。
  // 写入 GitHub 之前先读 PR：已合并的只读核对（必须是要合并的那一个）；已关闭、仓库或编号不对的拒绝；开着的，目标分支或提交变了就作废这一版、
  // 带着原因回到进行中（契约开发不记这一版，直接拒绝），不往别的分支合。
  case 'merge': {
    if (retreated()) break;
    const expect = { url: state.pr, base: state.base, head: state.head };
    const now = viewPr(state.pr, 'state,number,url,baseRefName,baseRefOid,headRefOid,mergeCommit');
    let commit;
    if (now.state === 'MERGED') {
      const wrong = mergedProblem(now, expect);
      if (wrong) stop(wrong);
      commit = now.mergeCommit.oid;
    } else {
      if (now.state !== 'OPEN') stop(`PR ${state.pr} 已关闭但未合并`);
      const wrong = tracked ? prIdentityProblems(now, state.pr) : prProblems(now, expect);
      if (wrong.length) stop(`PR ${state.pr} 与要合并的不符（${prExpected(expect)}），没有合并：${wrong.join('；')}`);
      // 版本变了、合并冲突都是验收通过后的退回：还 active 的泳道先回收（lanes）再回进行中。
      const off = tracked && drifted('conflict', now);
      if (off) { output('route', off); break; }
      commit = mergePr(state.pr, state.head, 'merge');
    }
    if (!commit) {
      output('route', retreat('conflict', `PR ${state.pr} 与目标分支 ${state.base} 存在合并冲突，需求分支 head ${state.head}。\n请选「跟上目标分支」派一块，让执行者把最新目标分支合进来、解冲突、顺延撞号的迁移版本；合进需求分支后再提交验收，重新跑检查、批准合并及合并后的流程。`));
      break;
    }
    // 紧随其后的 fast-forward-repo 用：确认合并的目标分支、合并提交与仓库（host/owner/name），宿主据此只快进本机托管克隆的默认分支。
    const { host, repo } = parsePrUrl(state.pr);
    // 合并完成：登记过受管泳道就在同步本机托管克隆之后进回收循环收掉全部（reclaim），收完续接合并后的流程。
    const reclaim = enterReclaim('merged', true);
    if (reclaim) save();
    output('reclaim', String(reclaim));
    output('route', 'merged');
    output('commit', commit);
    output('branch', state.base);
    output('repo', `${host}/${repo}`);
    break;
  }
  // 提交验收先跟上目标分支（README.md「跟上目标分支」），两端 SHA 在这里固定：需求分支已包含目标分支不动；需求分支是它的祖先就快进；
  // 分叉但能干净合并，就在步骤工作区做保留双亲的合并提交（需求分支在前）；有冲突交开工执行者（sync-resolve），没填就带着冲突文件回到进行中。
  case 'sync-base': {
    const base = fetched(state.base), head = fetched(state.branch);
    let route = 'pr';
    if (ancestor(base, head)) console.error(`需求分支 ${head} 已包含 ${state.base} ${base}`);
    else if (ancestor(head, base)) { if (!pushBranch(base, head)) route = 'progress'; }
    else {
      const merge = spawnSync('git', ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', head, base], { encoding: 'utf8' });
      if (merge.error) throw merge.error;
      if (merge.status !== 0 && merge.status !== 1) { process.stderr.write(merge.stderr); process.exit(merge.status ?? 1); }
      const [tree, ...files] = merge.stdout.split('\0');
      if (merge.status === 0) {
        const commit = git('commit-tree', tree, '-p', head, '-p', base, '-m', `合并 ${state.base} 到 ${state.branch}`);
        if (direct) { state.sources[commit] = { cleanSync: true }; save(); }
        if (pushBranch(commit, head)) pushed(head, commit, `跟上 ${state.base}`);
        else route = 'progress';
      } else {
        state.sync = { base, head, files: [...new Set(files.filter(Boolean))] };
        route = env.FIXER === 'true' ? 'resolve' : 'progress';
        if (route === 'progress') back(`需求分支 ${head} 与目标分支 ${state.base} ${base} 有冲突，冲突的文件：\n${state.sync.files.map(file => `- ${file}`).join('\n')}\n没填开工执行者，流程不能自己合并。请选「跟上目标分支」派一块（备注最前面写执行者），让执行者把最新目标分支合进来、解冲突、顺延撞号的迁移版本；合进需求分支后再提交验收。`);
      }
    }
    save();
    output('route', route);
    break;
  }
  // 冲突交开工执行者：从同步时固定的需求分支 head 开会话合并、解冲突、提交；它的 head 同时包含两端才普通推送到需求分支。
  // 上次失败留下了会话就接回它、先核对现场；接不回（回复里没有会话 ID）才从需求分支 head 新开一次。
  case 'sync-resolve': {
    const { base, head } = state.sync, task = mergeText(state.sync);
    const fresh = () => {
      const agent = JSON.parse(env.EXECUTOR);
      if (direct) state.sync.agent = agent;
      return talk(['--commit', head, '--title', `${state.title}：跟上 ${state.base}`, ...agentArgs(agent)], task);
    };
    let attempt = state.sync.session ? talk(['--continue', state.sync.session], `${resumeText}\n\n原任务：\n${task}`) : fresh();
    if (!attempt.reply?.session && state.sync.session) {
      console.error(`接回会话 ${state.sync.session} 失败（没有会话 ID），改为从需求分支 ${head} 新开会话。`);
      delete state.sync.session;
      save();
      attempt = fresh();
    }
    if (attempt.failed) {
      if (attempt.reply?.session) { state.sync.session = attempt.reply.session; save(); }
      fail(attempt);
    }
    const executor = attempt.reply;
    // 先落盘会话：随后推送需求分支因网络失败退出时，再跑接回这个会话，不另开；推送成功后清掉。
    state.sync.session = executor.session;
    save();
    let route = 'pr';
    if (!ancestor(base, executor.head) || !ancestor(head, executor.head)) {
      back(`跟上目标分支：执行者没有把 ${state.base} ${base} 合并进需求分支 ${head}（执行会话 ${executor.session}，head ${executor.head}）。执行者的回答：\n${executor.answer}\n请选「跟上目标分支」派一块处理冲突，合进需求分支后再提交验收。`);
      route = 'progress';
    } else {
      if (direct) {
        const commits = workerCommits(head, executor.head, base);
        for (const sha of commits ?? []) state.sources[sha] ??= { agent: state.sync.agent,
          ...sha === executor.head && { note: clipReviewNote(executor.answer ?? '') } };
        save();
      }
      if (pushBranch(executor.head, head)) {
        pushed(head, executor.head, `跟上 ${state.base}，执行者解冲突`);
        delete state.sync.session;
      } else route = 'progress';
    }
    save();
    output('route', route);
    break;
  }
  // 回收循环：先按轮次回收构造式验收环境，再把排着的下一条泳道交给 run-workflows 在它的后端项目、提交上跑 preview-lane-reclaim（run=attemptId、ownerRunId、host、strict）；
  // 排空了续接 resume（换轮是 device，收尾是 merged、abandon，退回进行中是 progress），并写出各条泳道的回收结果给结束输出。
  case 'lane-next': {
    const { resume, queue } = state.laneLoop;
    if (needsCleanup(state, resume)) {
      await closeRound(state, resume === 'abandon');
      save();
    }
    const entry = state.lanes?.find(e => e.lane.attemptId === queue[0]);
    if (!entry) { output('route', resume); output('summary', [lanesText(), cleanupText(state)].filter(Boolean).join('\n')); break; }
    const { project, commit, inputs } = reclaimRequest(entry.lane);
    output('route', 'reclaim');
    output('attempt', entry.lane.attemptId);
    output('project', project);
    output('commit', commit);
    output('inputs', JSON.stringify(inputs));
    break;
  }
  // 回收结果记进台账（acceptance.mjs 三态：已回收、空间待删、失败）并移出这一轮：成功读回收子运行的输出，出错读节点（NODE）历史里的原始错误与子运行。
  case 'lane-done': case 'lane-error': {
    // 重放：这条泳道已记下结果并移出本轮队列，照原落盘结果返回，不再读子运行、不覆盖。
    if (state.laneLoop.queue[0] !== env.ATTEMPT) break;
    let outcome;
    if (action === 'lane-done') {
      const run = JSON.parse(env.RUNS || '[]').find(r => r.workflow === 'preview-lane-reclaim')?.runId, outputs = run && trySelf('run', { run })?.status?.outputs;
      outcome = outputs ? { outputs } : { error: run ? `读不到回收运行 coda://workflow-runs/${run} 的输出` : 'run-workflows 没有给出 preview-lane-reclaim 的子运行' };
    } else {
      const instance = trySelf('node-history', { run: env.GITHUB_RUN_ID, node: env.NODE })?.instances?.at(-1), called = instance?.called?.[0]?.run;
      outcome = { error: `${instance?.error || '读不到失败原因'}${called ? `（回收运行 coda://workflow-runs/${called}）` : ''}` };
    }
    state.lanes = recordReclaim(state, env.ATTEMPT, outcome).lanes;
    state.laneLoop.queue = state.laneLoop.queue.filter(id => id !== env.ATTEMPT);
    save();
    break;
  }
  default: throw new Error(`未知开发步骤：${action}`);
}

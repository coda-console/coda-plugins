// Git and delivery steps shared by simple.bpmn and develop-reflect.bpmn: the
// branch the lead agent hands its change in on, and what it hands in pushed from there to the run's own branch and opened as
// one pull request, updated by every later change. What the run has seen so far — the report, the head pushed, the review
// and how many in a row asked for changes,
// what the user accepted on a device, what the agent is to change next — stays in the run's artifacts, every step's
// checkout being its own.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { json, output } from './step.mjs';

const env = process.env, action = process.argv[2];
const selfReview = env.SELF_REVIEW === 'true';
const flow = selfReview ? 'develop-reflect' : 'simple';
const statePath = join(env.CODA_ARTIFACTS, 'simple.json');
const run = (command, args, commandEnv = env) => execFileSync(command, args, { env: commandEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();
const git = (...args) => run('git', args), gh = (...args) => run('gh', args);
const tryGit = (...args) => { const done = spawnSync('git', args, { encoding: 'utf8' }); return done.status === 0 ? done.stdout.trim() : null; };
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : null;
const save = value => writeFileSync(statePath, JSON.stringify(value));
// What the agent is asked to change: kept for the next 「修改后答复」 (`problem`).
const ask = (value, text) => { save({ ...value, feedback: text }); output('feedback', text); };

const target = () => env.BASE || gh('repo', 'view', '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name');

switch (action) {
  case 'lane': {
    // The agent that started the run names its branch (or works on its session's); given none, one is cut here from the
    // latest target for it, kept as it is when the run goes over this again. Only the branch: the agent opens its own
    // worktree on it, in the repository this step's checkout shares its branches with.
    if (env.BRANCH) { output('branch', env.BRANCH); output('made', 'false'); break; }
    const base = target(), branch = `agent/${flow}-${env.GITHUB_RUN_ID}`;
    git('fetch', '--quiet', 'origin', base);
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
      lane: `${flow}/${env.GITHUB_RUN_ID}`, head: '', pr: '', reviewed: false, rounds: 0, deviceHead: '' };
    if (!now.pr) now.report = (json('REPORT', {}).note ?? '').trim();
    const back = now.pr ? 'fix' : 'report', branch = env.BRANCH;
    git('fetch', '--quiet', 'origin', now.base);
    const head = tryGit('rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`);
    if (!head) { ask(now, `读不到分支 ${branch}：请把改动提交到这个分支再答复。`); output('route', back); break; }
    if (git('rev-list', '--count', `FETCH_HEAD..${head}`) === '0') { ask(now, `分支 ${branch} 上没有比 ${now.base} 新的提交：请把改动提交到这个分支再答复。`); output('route', back); break; }
    if (head === now.head) { ask(now, `分支 ${branch} 上没有新的提交（还是 ${head}）：请修改并提交后再答复。`); output('route', 'fix'); break; }
    const comparison = selfReview ? git('merge-base', 'FETCH_HEAD', head) : null;
    // The run's own branch: force, the agent may have rebased its branch onto the latest target.
    git('push', '--quiet', '--force', '--no-follow-tags', 'origin', `${head}:refs/heads/${now.lane}`);
    // The pull request is titled as the first commit of the change says.
    const title = now.title || git('log', '--reverse', '--format=%s', `FETCH_HEAD..${head}`).split('\n')[0];
    save({ ...now, head, title, feedback: '' });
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
    // Asked for changes, the agent's fix is reviewed again (`reviewed` stays false); the third time in a row, the user decides.
    const review = json('REVIEW', {}), changes = review.decision === 'REQUEST_CHANGES';
    const rounds = changes ? state.rounds + 1 : 0;
    save({ ...state, reviewed: !changes, rounds, review: { line: review.line ?? '', report: review.report ?? '' } });
    output('route', !changes ? 'passed' : rounds >= 3 ? 'stuck' : 'answer');
    break;
  }
  case 'again':
    save({ ...state, rounds: 0 });
    break;
  // 不改的理由：主 Agent 在「处理评审意见」选的，或用户在「评审三轮没过」选的（BY 为 user），之后都只重跑检查、不再评审。
  case 'kept':
    save({ ...state, reviewed: true, kept: (json('ANSWER', {}).note ?? '').trim(), keptBy: env.BY });
    break;
  case 'pr': {
    // 紧凑 Markdown，PR 描述与批准卡共用：汇报原样在前（不解析、不补标题），评审与不改的理由用加粗的标签。
    const reflection = selfReview ? (env.REFLECTION ?? '').trim() : '';
    if (selfReview && !reflection) throw new Error('请写明自审与反思结论再交付。');
    const summary = [state.report, reflection && `### 自审与反思\n\n${reflection}`, state.review ? `**评审**：${state.review.line}` : '', state.kept ? `**${state.keptBy === 'user' ? '评审三轮没过，用户决定不改，放行的理由' : '没有照评审意见改的'}**：\n${state.kept}` : state.keptBy === 'user' ? '**评审三轮没过，用户决定不改，放行。**' : ''].filter(Boolean).join('\n\n');
    const path = join(env.RUNNER_TEMP, 'pr.md');
    writeFileSync(path, [summary, state.review?.report ? `<details><summary>评审意见</summary>\n\n${state.review.report}\n\n</details>` : ''].filter(Boolean).join('\n\n'));
    // Self-review owns the entire PR lifecycle. Opening its PR without a thread keeps PR observation from starting another workflow.
    const { CODA_THREAD_ID: _thread, ...withoutThread } = env;
    const pr = state.pr ? (gh('pr', 'edit', state.pr, '--body-file', path), state.pr)
      : run('gh', ['pr', 'create', '--base', state.base, '--head', state.lane, '--title', state.title, '--body-file', path],
        selfReview ? withoutThread : env);
    save({ ...state, pr });
    output('url', pr);
    output('head', state.head);
    output('review', String(!selfReview && !state.reviewed));
    output('device', String(env.DEVICES === 'true' && state.deviceHead !== state.head));
    output('summary', summary);
    break;
  }
  case 'accepted': {
    // 「已修改」 while installing: what changed is pushed again; 「不行」 on the device: the note and the files go back to the agent.
    if (env.ROUTE === 'changed') { output('route', 'push'); break; }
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
    const method = ['merge', 'rebase', 'squash'].includes(env.METHOD) ? env.METHOD : 'squash';
    const done = spawnSync('gh', ['pr', 'merge', state.pr, '--repo', repo, `--${method}`, '--match-head-commit', state.head, '--delete-branch'], { encoding: 'utf8' });
    process.stdout.write(done.stdout ?? ''); process.stderr.write(done.stderr ?? '');
    const now = JSON.parse(gh('pr', 'view', state.pr, '--json', 'state,mergeable,mergeCommit'));
    if (now.state === 'MERGED') { output('route', 'merged'); output('commit', now.mergeCommit.oid); break; }
    if (now.state === 'OPEN' && now.mergeable === 'CONFLICTING') {
      ask(state, `PR ${state.pr} 与目标分支 ${state.base} 有冲突，没有合并。把最新的 ${state.base} 合入分支 ${env.BRANCH}，解决冲突、跑相关检查后提交；之后重跑项目检查、合并前检查，再请用户批准。`);
      output('route', 'conflict');
      break;
    }
    console.error(`没有合并 ${state.pr}：${(done.stderr || done.stdout || '').trim().split('\n').at(-1) || now.state}`);
    process.exit(done.status || 1);
  }
  default: throw new Error(`未知的简易开发步骤：${action}`);
}
